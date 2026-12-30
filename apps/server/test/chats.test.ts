/* Agent chat: saved conversations per person, and reverting an accepted Agent change. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Model } from '@meridian/engine';
import { openDb } from '../src/db.ts';
import { createApp } from '../src/app.ts';
import { seedIfEmpty } from '../src/seed.ts';
import { forecastTools, type TurnSink } from '../src/agent.ts';

const db = openDb(':memory:');
seedIfEmpty(db, 'test-password-1', () => {});
const app = createApp(db, { dataDir: '/tmp' });
async function login(email: string) {
  const r = await app.request('/api/auth/login', { method: 'POST', headers: { 'x-meridian': '1', 'content-type': 'application/json' }, body: JSON.stringify({ email, password: 'test-password-1' }) });
  const cookie = r.headers.get('set-cookie')!.split(';')[0];
  return async (method: string, path: string, body?: unknown) => { const res = await app.request(path, { method, headers: { 'x-meridian': '1', 'content-type': 'application/json', cookie }, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: res.status, body: await res.json() as any }; };
}

test('chats are saved, listed, reopened and deleted per person', async () => {
  const fc = await login('forecaster@meridian.local');
  const fid = ((await fc('GET', '/api/forecasts')).body as any[])[0].id;
  const msgs = [{ role: 'user', content: 'Add an upside scenario with share at 68%' }, { role: 'assistant', content: 'Drafted it.', proposals: ['p_x'], steps: ['Reading Peak share'] }];
  assert.equal((await fc('PUT', `/api/forecasts/${fid}/chats/ch_abc123def`, { messages: msgs })).status, 200);
  const list = (await fc('GET', `/api/forecasts/${fid}/chats`)).body as any[];
  assert.equal(list.length, 1); assert.equal(list[0].title, 'Add an upside scenario with share at 68%'); assert.equal(list[0].count, 2);
  const one = (await fc('GET', `/api/forecasts/${fid}/chats/ch_abc123def`)).body;
  assert.deepEqual(one.messages[1].steps, ['Reading Peak share'], 'extra message fields are kept');
  // someone else does not see it
  const other = await login('admin@meridian.local');
  assert.equal(((await other('GET', `/api/forecasts/${fid}/chats`)).body as any[]).length, 0);
  assert.equal((await other('PUT', `/api/forecasts/${fid}/chats/ch_abc123def`, { messages: msgs })).status, 409, 'cannot overwrite another person\'s chat');
  assert.equal((await fc('DELETE', `/api/forecasts/${fid}/chats/ch_abc123def`)).status, 200);
  assert.equal(((await fc('GET', `/api/forecasts/${fid}/chats`)).body as any[]).length, 0);
});

test('an accepted Agent change can be reverted, with a warning when later edits exist', async () => {
  const fc = await login('forecaster@meridian.local');
  const fid = ((await fc('GET', '/api/forecasts')).body as any[])[0].id;
  const before: Model = (await fc('GET', `/api/forecasts/${fid}`)).body.model;
  const propose = async (generic: string) => {
    const cur: Model = (await fc('GET', `/api/forecasts/${fid}`)).body.model;
    const T = new Map(forecastTools(db, fid, cur, [], { questions: [] } as TurnSink).map(t => [t.def.name, t]));
    const p = await T.get('propose_flow_change')!.run({ summary: 'Set generic', rationale: '- test', ops: [{ op: 'set_field', key: 'meta.generic', value: generic }] } as never) as any;
    assert.ok(p.proposal_id, JSON.stringify(p)); return p.proposal_id as string;
  };
  const p1 = await propose('first-name');
  assert.equal((await fc('POST', `/api/forecasts/${fid}/proposals/${p1}/accept`, {})).status, 200);
  assert.equal((await fc('GET', `/api/forecasts/${fid}`)).body.model.meta.generic, 'first-name');
  const r = await fc('POST', `/api/forecasts/${fid}/proposals/${p1}/revert`, {});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual((await fc('GET', `/api/forecasts/${fid}`)).body.model, before, 'back exactly as before');
  assert.equal(((await fc('GET', `/api/forecasts/${fid}/proposals`)).body as any[]).find(p => p.id === p1).status, 'reverted');
  assert.equal((await fc('POST', `/api/forecasts/${fid}/proposals/${p1}/revert`, {})).status, 409, 'only once');

  // a later edit: revert asks first, then undoes both
  const p2 = await propose('second-name');
  await fc('POST', `/api/forecasts/${fid}/proposals/${p2}/accept`, {});
  const p3 = await propose('third-name');
  await fc('POST', `/api/forecasts/${fid}/proposals/${p3}/accept`, {});
  const ask = await fc('POST', `/api/forecasts/${fid}/proposals/${p2}/revert`, {});
  assert.equal(ask.status, 409); assert.equal(ask.body.needsConfirm, true); assert.equal(ask.body.later, 1);
  assert.equal((await fc('POST', `/api/forecasts/${fid}/proposals/${p2}/revert`, { force: true })).status, 200);
  assert.equal((await fc('GET', `/api/forecasts/${fid}`)).body.model.meta.generic, before.meta.generic);
  assert.ok(!('before_json' in ((await fc('GET', `/api/forecasts/${fid}/proposals`)).body as any[])[0]), 'model copies are not sent to the browser');
});
