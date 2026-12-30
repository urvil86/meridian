import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDb } from '../src/db.ts';
import { createApp } from '../src/app.ts';
import { seedIfEmpty } from '../src/seed.ts';
import { seedContextDefaults } from '../src/context.ts';

const dir = mkdtempSync(join(tmpdir(), 'meridian-agentic-'));
const db = openDb(':memory:');
seedIfEmpty(db, 'test-password-1', () => {});
for (const o of db.prepare('SELECT id FROM orgs').all() as { id: string }[]) seedContextDefaults(db, o.id);
const app = createApp(db, { dataDir: dir });
const H = { 'x-meridian': '1' };

async function login(email: string) {
  const r = await app.request('/api/auth/login', { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify({ email, password: 'test-password-1' }) });
  const cookie = r.headers.get('set-cookie')!.split(';')[0];
  return async (path: string, init: { method?: string; body?: unknown; form?: FormData } = {}) => {
    const res = await app.request(path, { method: init.method || (init.body || init.form ? 'POST' : 'GET'), headers: { ...H, cookie, ...(init.form ? {} : { 'content-type': 'application/json' }) }, body: init.form ?? (init.body === undefined ? undefined : JSON.stringify(init.body)) });
    return { status: res.status, body: (res.headers.get('content-type') || '').includes('json') ? await res.json() : null } as { status: number; body: any };
  };
}
const until = async (f: () => Promise<boolean>, ms = 8000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await f()) return; await new Promise(r => setTimeout(r, 40)); } throw new Error('timed out'); };
async function waitRun(c: Awaited<ReturnType<typeof login>>, id: string, statuses = ['awaiting_approval', 'completed', 'failed', 'rejected']) {
  let r: any; await until(async () => { r = (await c(`/api/runs/${id}`)).body; return statuses.includes(r.status); }); return r;
}

/* ---------------------------------------------------------------- a fake company LLM (OpenAI-compatible) */
let llm: Server, llmUrl = ''; const seen: any[] = [];
before(async () => {
  llm = createServer((req, res) => {
    let body = ''; req.on('data', d => (body += d)); req.on('end', () => {
      const j = JSON.parse(body); seen.push({ auth: req.headers.authorization, path: req.url, body: j });
      const msgs = j.messages as any[], tools = (j.tools || []).map((t: any) => t.function.name), done = msgs.filter(m => m.role === 'tool').map((m: any) => m.tool_call_id);
      const call = (id: string, name: string, args: unknown) => ({ choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] });
      let out: unknown;
      if (tools.includes('ping')) out = call('p1', 'ping', { ok: true });
      else if (tools.includes('submit') && tools.includes('sensitivity')) {      // review workflow
        if (!done.includes('a')) out = call('a', 'sensitivity', {});
        else if (!done.includes('b')) out = call('b', 'propose_assumption_change', { driver_id: 'capture', market: 'US', value: 0.32, rationale: 'Season 2025/26 capture ran above plan', source: 'Claims 2025/26' });
        else out = call('c', 'submit', { findings: [{ severity: 'medium', finding: 'Capture is weakly sourced', recommendation: 'Calibrate to 2025/26' }], summary: 'One sourcing gap; one proposal.' });
      } else if (!tools.includes('submit')) {                                      // chat
        out = !done.includes('s') ? call('s', 'forecast_summary', {}) : { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'Cumulative net revenue is in the summary tool result.' } }] };
      } else out = { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'nothing to do' } }] };
      res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ ...out as object, usage: { prompt_tokens: 10, completion_tokens: 5 } }));
    });
  });
  await new Promise<void>(r => llm.listen(0, '127.0.0.1', () => r()));
  llmUrl = `http://127.0.0.1:${(llm.address() as { port: number }).port}/v1`;
});
after(() => llm.close());

test('a messy upload with an ambiguous block stops for a person, then loads after two approvals (no LLM)', async () => {
  const fc = await login('forecaster@meridian.local');
  const fid = (await fc('/api/forecasts')).body.find((x: any) => x.templateId === 'respivia').id;
  const csv = 'Respivia dose report\n\nCountry,Product,Jan-27,Feb-27,Mar-27\nUnited States,Respivia,"410","300",250\nUSA,Other,1,1,1\nTotal,,411,301,251';
  const form = new FormData(); form.append('file', new File([csv], 'doses (000s).csv')); form.append('forecastId', fid);
  const up = await fc('/api/uploads', { form });
  assert.equal(up.status, 200); assert.equal(up.body.tables[0].columns.length, 4);
  const start = await fc('/api/runs', { body: { workflow: 'load_data', input: { forecastId: fid, uploadId: up.body.id } } });
  let r = await waitRun(fc, start.body.id);
  assert.equal(r.status, 'awaiting_approval', JSON.stringify(r.steps.filter((s: any) => s.kind === 'error').map((s: any) => s.title)));
  const gate = r.steps.filter((s: any) => s.kind === 'gate').pop();
  assert.match(gate.title, /Confirm how the data maps/);
  assert.ok(r.steps.some((s: any) => s.kind === 'note' && /No LLM configured/.test(s.title)));
  const mapping = { ...gate.detail.actions[0].payload.mapping, target: { kind: 'node', node: 'c75_doses' }, filter: { column: 'Product', equals: ['Respivia'] } };
  mapping.value.scale = 1000;
  assert.equal((await fc(`/api/runs/${r.id}/approve`, { body: { edits: { 0: { mapping } } } })).status, 200);
  r = await waitRun(fc, r.id);
  assert.equal(r.status, 'awaiting_approval');
  assert.match(r.steps.filter((s: any) => s.kind === 'gate').pop().title, /Load actuals/);
  const viewer = await login('viewer@meridian.local');
  assert.equal((await viewer(`/api/runs/${r.id}/approve`, { body: {} })).status, 403, 'viewers cannot load actuals');
  assert.equal((await fc(`/api/runs/${r.id}/approve`, { body: {} })).status, 200);
  r = await waitRun(fc, r.id, ['completed', 'failed']);
  assert.equal(r.status, 'completed', JSON.stringify(r.steps.filter((s: any) => s.kind === 'error')));
  const f = (await fc(`/api/forecasts/${fid}`)).body;
  assert.equal(f.model.actuals.nodes.c75_doses.US['2027-01'], 410_000);
  assert.ok((await fc(`/api/forecasts/${fid}/audit`)).body.some((a: any) => /agent run/.test(a.action)));
});

test('a warehouse dataset: admin-only connections, secrets never returned, mapping learned once and reused', async () => {
  const path = join(dir, 'warehouse.db'), w = new DatabaseSync(path);
  w.exec("CREATE TABLE fact_sales (month TEXT, country TEXT, net_sales_usd REAL); INSERT INTO fact_sales VALUES ('2027-08','United States',9000000),('2027-09','United States',12000000),('2027-09','Japan',0)"); w.close();
  const fc = await login('forecaster@meridian.local'), admin = await login('admin@meridian.local');
  assert.equal((await fc('/api/connections', { body: { name: 'WH', kind: 'sqlite', values: { path } } })).status, 403);
  const cn = await admin('/api/connections', { body: { name: 'Warehouse', kind: 'sqlite', values: { path } } });
  assert.equal((await admin(`/api/connections/${cn.body.id}/test`, { body: {} })).body.ok, true);
  assert.deepEqual((await fc(`/api/connections/${cn.body.id}/tables`)).body.map((t: any) => t.name), ['fact_sales']);
  assert.equal((await fc(`/api/connections/${cn.body.id}/query`, { body: { sql: 'drop table fact_sales' } })).status, 422);
  const sf = await admin('/api/connections', { body: { name: 'Snow', kind: 'snowflake', values: { account: 'a', warehouse: 'w', database: 'd', authType: 'pat', token: 'super-secret-token-123' } } });
  const list = JSON.stringify((await admin('/api/connections')).body);
  assert.ok(!list.includes('super-secret-token-123') && list.includes('••••-123'), 'only a hint of the secret is returned');
  const fid = (await fc('/api/forecasts')).body.find((x: any) => x.templateId === 'onc').id;
  const ds = await fc('/api/datasets', { body: { name: 'Orvanza net sales', connectionId: cn.body.id, sql: 'select * from fact_sales', forecastId: fid } });
  const go = async () => { const s = await fc('/api/runs', { body: { workflow: 'load_data', input: { forecastId: fid, datasetId: ds.body.id } } }); return waitRun(fc, s.body.id); };
  let r = await go();
  assert.match(r.steps.filter((s: any) => s.kind === 'gate').pop().title, /Load actuals/, JSON.stringify(r.steps.map((s: any) => s.title)));
  const actions = r.steps.filter((s: any) => s.kind === 'gate').pop().detail.actions.map((a: any) => a.type);
  assert.deepEqual(actions, ['load_actuals', 'save_mapping']);
  await fc(`/api/runs/${r.id}/approve`, { body: {} });
  r = await waitRun(fc, r.id, ['completed', 'failed']); assert.equal(r.status, 'completed');
  const again = await go();
  assert.ok(again.steps.some((s: any) => s.kind === 'check' && /Reused the mapping/.test(s.title)));
  void sf;
});

test('the company LLM (OpenAI-compatible) drives a review: tool calls traced, proposals created, never applied', async () => {
  const admin = await login('admin@meridian.local'), fc = await login('forecaster@meridian.local');
  assert.equal((await fc('/api/ai/settings', { method: 'PUT', body: { provider: 'openai', model: 'x' } })).status, 403);
  const s = await admin('/api/ai/settings', { method: 'PUT', body: { provider: 'openai', model: 'company-llm-70b', baseUrl: llmUrl, apiKey: 'sk-company-key-9876', label: 'Company gateway' } });
  assert.equal(s.body.secret.apiKey, '••••9876');
  const t = await admin('/api/ai/test', { body: {} });
  assert.equal(t.body.ok, true); assert.equal(t.body.toolCalling, true);
  assert.equal(seen[seen.length - 1].auth, 'Bearer sk-company-key-9876'); assert.equal(seen[seen.length - 1].path, '/v1/chat/completions');
  const fid = (await fc('/api/forecasts')).body.find((x: any) => x.templateId === 'respivia').id;
  const before = (await fc(`/api/forecasts/${fid}`)).body.model.drivers.capture.value;
  const st = await fc('/api/runs', { body: { workflow: 'review', input: { forecastId: fid } } });
  const r = await waitRun(fc, st.body.id, ['completed', 'failed']);
  assert.equal(r.status, 'completed', JSON.stringify(r.steps.filter((x: any) => x.kind === 'error')));
  assert.equal(r.llm, 'openai:company-llm-70b');
  assert.ok(r.steps.some((x: any) => x.kind === 'tool' && x.title === 'sensitivity'));
  assert.ok(r.steps.some((x: any) => x.kind === 'check' && /Rubric|validates/.test(x.title)) && r.steps.some((x: any) => x.kind === 'note' && /Capture is weakly sourced/.test(x.title)));
  const req = seen.find(x => x.body.tools?.some((t: any) => t.function.name === 'sensitivity'));
  assert.match(req.body.messages[0].content, /Forecast review rubric/, 'the playbook is in the system prompt');
  assert.match(req.body.messages[0].content, /Director of National Accounts/, 'the glossary is in the system prompt');
  const props = (await fc(`/api/forecasts/${fid}/proposals`)).body.filter((p: any) => p.source === 'agent');
  assert.equal(props.length, 1); assert.equal(props[0].payload.value, 0.32);
  assert.deepEqual((await fc(`/api/forecasts/${fid}`)).body.model.drivers.capture.value, before, 'nothing changes until a person accepts');
  const chat = await fc(`/api/forecasts/${fid}/agent`, { body: { messages: [{ role: 'user', content: 'How big is it?' }] } });
  assert.equal(chat.status, 200); assert.deepEqual(chat.body.tools, ['forecast_summary']);
});

test('MCP endpoint: token auth, tools/list, tools/call as the token’s user', async () => {
  const fc = await login('forecaster@meridian.local');
  const tok = (await fc('/api/tokens', { body: { name: 'Claude Desktop' } })).body.token;
  const rpc = (body: unknown, auth = `Bearer ${tok}`) => app.request('/mcp', { method: 'POST', headers: { 'content-type': 'application/json', authorization: auth }, body: JSON.stringify(body) });
  assert.equal((await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'Bearer nope')).status, 401);
  const init = await (await (await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } })).json() as any);
  assert.equal(init.result.serverInfo.name, 'meridian');
  assert.equal((await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
  const tools = (await (await (await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).json() as any)).result.tools;
  assert.ok(tools.some((t: any) => t.name === 'list_forecasts') && tools.find((t: any) => t.name === 'forecast_summary').inputSchema.required.includes('forecast_id'));
  const lf = JSON.parse((await (await (await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_forecasts', arguments: {} } })).json() as any)).result.content[0].text);
  const sum = await (await (await rpc({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'forecast_summary', arguments: { forecast_id: lf[0].id } } })).json() as any);
  assert.ok(JSON.parse(sum.result.content[0].text).kpis.cumNet > 0);
  const bad = await (await (await rpc({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'forecast_summary', arguments: { forecast_id: 'nope' } } })).json() as any);
  assert.equal(bad.result.isError, true);
});
