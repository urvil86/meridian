/* Structural flow changes: the copilot's dry run, validation, the proposal, and acceptance under governance. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { walkNodes, type FlowNode, type Model } from '@meridian/engine';
import { openDb } from '../src/db.ts';
import { createApp } from '../src/app.ts';
import { seedIfEmpty } from '../src/seed.ts';
import { forecastTools } from '../src/agent.ts';
import { previewFlowOps, type FlowOp } from '../src/flow-ops.ts';

const db = openDb(':memory:');
seedIfEmpty(db, 'test-password-1', () => {});
const app = createApp(db, { dataDir: '/tmp' });
async function login(email: string) {
  const r = await app.request('/api/auth/login', { method: 'POST', headers: { 'x-meridian': '1', 'content-type': 'application/json' }, body: JSON.stringify({ email, password: 'test-password-1' }) });
  const cookie = r.headers.get('set-cookie')!.split(';')[0];
  return async (path: string, body?: unknown) => { const res = await app.request(path, { method: body ? 'POST' : 'GET', headers: { 'x-meridian': '1', 'content-type': 'application/json', cookie }, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: res.status, body: await res.json() as any }; };
}

test('copilot can dry-run, propose and (with the right role) apply a flow restructure', async () => {
  const fc = await login('forecaster@meridian.local'), brand = await login('brand@meridian.local');
  const list = (await fc('/api/forecasts')).body as any[];
  const fid = list[0].id;
  const model: Model = (await fc(`/api/forecasts/${fid}`)).body.model;
  // insert a new "switch share" conversion step directly above the first revenue leaf
  let leaf: FlowNode | null = null, parent: FlowNode | null = null;
  walkNodes(model, (n, p) => { if (!leaf && n.revenue && p) { leaf = n; parent = p; } });
  assert.ok(leaf && parent, 'template has a revenue leaf under a parent');
  const L = leaf as FlowNode, P = parent as FlowNode;
  const ops: FlowOp[] = [
    { op: 'add_driver', driver: { id: 'switch_sh', label: 'Switch share from daily', unit: 'pct', kind: 'rate', value: 0.5, tags: ['share'], source: 'Test analog', confidence: 'low' } },
    { op: 'replace_block', id: L.id, node: { id: 'switch_step', label: 'Switching to brand', type: 'multiply', factors: [{ driver: 'switch_sh' }], children: [L] } as never }
  ];

  const bad = previewFlowOps(model, [{ op: 'add_block', parent: P.id, node: { id: 'x1', label: 'Bad', type: 'multiply', factors: [{ driver: 'nope' }] } }]);
  assert.equal(bad.ok, false); assert.match(bad.errors.join(' '), /unknown driver "nope"/);
  assert.equal(previewFlowOps(model, [{ op: 'add_block', parent: P.id, node: { id: 'x2', label: 'Bad', type: 'magic' } }]).ok, false);

  const created: string[] = [];
  const T = new Map(forecastTools(db, fid, model, created).map(t => [t.def.name, t]));
  const pre = await T.get('preview_flow_change')!.run({ ops } as never) as any;
  assert.equal(pre.ok, true, JSON.stringify(pre.errors));
  assert.ok(pre.after.cumNet < pre.before.cumNet, 'a 50% switch step lowers revenue');
  const prop = await T.get('propose_flow_change')!.run({ summary: 'Add a switch step', rationale: 'Weekly products win switches, not new cases', ops } as never) as any;
  assert.ok(prop.proposal_id); assert.equal(created.length, 1);
  const rejected = await T.get('propose_flow_change')!.run({ summary: 'x', rationale: 'x', ops: [{ op: 'remove_driver', id: 'switch_missing' }] } as never) as any;
  assert.match(rejected.error, /does not validate/); assert.equal(created.length, 1, 'invalid changes never become proposals');

  const rows = (await fc(`/api/forecasts/${fid}/proposals`)).body as any[];
  const row = rows.find(r => r.id === prop.proposal_id);
  assert.equal(row.payload.kind, 'flow'); assert.equal(row.payload.steps.length, 2); assert.match(row.payload.steps[1], /Rebuild block/);

  const no = await brand(`/api/forecasts/${fid}/proposals/${prop.proposal_id}/accept`, {}); assert.equal(no.status, 403, 'brand leads cannot change the flow');
  const ok = await fc(`/api/forecasts/${fid}/proposals/${prop.proposal_id}/accept`, {});
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const after: Model = (await fc(`/api/forecasts/${fid}`)).body.model;
  assert.equal(after.drivers.switch_sh.value, 0.5);
  let found = false; walkNodes(after, (n, p) => { if (n.id === L.id && p?.id === 'switch_step') found = true; });
  assert.ok(found, 'leaf now sits under the new switch step');
  assert.ok(Math.abs(ok.body.kpis.cumNet - pre.after.cumNet) < 1, 'accepted KPIs match the preview');
});
