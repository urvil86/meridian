/* The Claude-subscription provider, with the Agent SDK mocked: proves the harness gets Meridian's tools only, runs
 * isolated from the host's settings and credentials, traces tool calls, and that workflows and chat use it. */
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

const calls: any[] = [];
mock.module('@anthropic-ai/claude-agent-sdk', {
  namedExports: {
    tool: (name: string, description: string, shape: unknown, handler: (a: unknown) => Promise<any>) => ({ name, description, shape, handler }),
    createSdkMcpServer: (o: { name: string; tools: { name: string; handler: (a: unknown) => Promise<any> }[] }) => ({ type: 'sdk', name: o.name, tools: o.tools }),
    query: ({ prompt, options }: any) => (async function* () {
      for await (const _ of prompt) { /* drain the single streamed user message */ }
      calls.push(options);
      const tools = options.mcpServers.meridian.tools as { name: string; handler: (a: unknown) => Promise<any> }[];
      const call = async (n: string, a: unknown) => (await tools.find(t => t.name === n)!.handler(a)).content[0].text;
      yield { type: 'system', subtype: 'init', apiKeySource: 'none' };
      yield { type: 'assistant', message: { content: [{ type: 'text', text: 'Looking at the drivers first.' }] } };
      if (tools.some(t => t.name === 'ping')) { await call('ping', { ok: true }); yield { type: 'result', subtype: 'success', result: 'ready', num_turns: 2, total_cost_usd: 0.001 }; return; }
      if (tools.some(t => t.name === 'submit')) {
        await call('sensitivity', {});
        await call('submit', { findings: [{ severity: 'low', finding: 'Fine', recommendation: 'None' }], summary: 'Looks sound.' });
        yield { type: 'result', subtype: 'success', result: 'done', num_turns: 3, total_cost_usd: 0.02 }; return;
      }
      const s = JSON.parse(await call('forecast_summary', {}));
      yield { type: 'result', subtype: 'success', result: `Cumulative net is ${Math.round(s.kpis.cumNet / 1e6)}M.`, num_turns: 2, total_cost_usd: 0.01 };
    })()
  }
});

const { openDb } = await import('../src/db.ts');
const { createApp } = await import('../src/app.ts');
const { seedIfEmpty } = await import('../src/seed.ts');
const { seedContextDefaults } = await import('../src/context.ts');
const db = openDb(':memory:');
seedIfEmpty(db, 'test-password-1', () => {});
for (const o of db.prepare('SELECT id FROM orgs').all() as { id: string }[]) seedContextDefaults(db, o.id);
const app = createApp(db, { dataDir: '/tmp' });
async function login(email: string) {
  const r = await app.request('/api/auth/login', { method: 'POST', headers: { 'x-meridian': '1', 'content-type': 'application/json' }, body: JSON.stringify({ email, password: 'test-password-1' }) });
  const cookie = r.headers.get('set-cookie')!.split(';')[0];
  return async (path: string, body?: unknown, method?: string) => { const res = await app.request(path, { method: method || (body ? 'POST' : 'GET'), headers: { 'x-meridian': '1', 'content-type': 'application/json', cookie }, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: res.status, body: await res.json() as any }; };
}

test('Claude subscription: isolated harness, Meridian tools only, traced workflow, chat', async () => {
  process.env.ANTHROPIC_BASE_URL = 'https://host-session.example';     // must not leak into the subprocess
  const admin = await login('admin@meridian.local'), fc = await login('forecaster@meridian.local');
  const s = await admin('/api/ai/settings', { provider: 'claude-subscription', model: '', oauthToken: 'sk-ant-oat01-abcdefgh1234', label: 'My Claude' }, 'PUT');
  assert.equal(s.status, 200); assert.equal(s.body.secret.oauthToken, '••••1234');
  const t = await admin('/api/ai/test', {});
  assert.equal(t.body.ok, true); assert.equal(t.body.toolCalling, true); assert.equal(t.body.auth, 'subscription');
  const o = calls[0];
  assert.deepEqual(o.tools, [], 'no built-in tools'); assert.equal(o.permissionMode, 'dontAsk'); assert.deepEqual(o.settingSources, []);
  assert.deepEqual(o.allowedTools, ['mcp__meridian__ping']);
  assert.equal(o.env.CLAUDE_CODE_OAUTH_TOKEN, 'sk-ant-oat01-abcdefgh1234');
  assert.ok(!('ANTHROPIC_BASE_URL' in o.env) && !('ANTHROPIC_API_KEY' in o.env) && !Object.keys(o.env).some(k => k.startsWith('CLAUDE_CODE_') && k !== 'CLAUDE_CODE_OAUTH_TOKEN' && k !== 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC'));

  const fid = (await fc('/api/forecasts')).body.find((x: any) => x.templateId === 'rare').id;
  const run = await fc('/api/runs', { workflow: 'review', input: { forecastId: fid } });
  let r: any; for (let i = 0; i < 200; i++) { r = (await fc(`/api/runs/${run.body.id}`)).body; if (['completed', 'failed'].includes(r.status)) break; await new Promise(x => setTimeout(x, 30)); }
  assert.equal(r.status, 'completed', JSON.stringify(r.steps.filter((x: any) => x.kind === 'error')));
  assert.equal(r.llm, 'claude-subscription:');
  assert.ok(r.steps.some((x: any) => x.kind === 'tool' && x.title === 'sensitivity'), 'tool calls are traced');
  assert.ok(r.steps.some((x: any) => x.kind === 'thought' && /drivers first/.test(x.title)));
  assert.ok(r.steps.some((x: any) => x.kind === 'output' && /Looks sound/.test(x.title)));
  const reviewTools = calls[calls.length - 1].allowedTools as string[];
  assert.ok(reviewTools.includes('mcp__meridian__propose_assumption_change') && reviewTools.includes('mcp__meridian__submit') && reviewTools.every(n => n.startsWith('mcp__meridian__')));

  const chat = await fc(`/api/forecasts/${fid}/agent`, { messages: [{ role: 'user', content: 'How big is it?' }] });
  assert.equal(chat.status, 200, JSON.stringify(chat.body)); assert.match(chat.body.reply, /Cumulative net is \d+M/); assert.deepEqual(chat.body.tools, ['forecast_summary']);
});
