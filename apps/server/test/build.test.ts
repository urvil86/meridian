/* Guided build: the copilot fills a whole step (setup fields, events, scenarios) as one reviewable proposal,
 * asks clarifying questions, and the reviewer can leave single lines out when accepting. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Model } from '@meridian/engine';
import { openDb } from '../src/db.ts';
import { createApp } from '../src/app.ts';
import { seedIfEmpty } from '../src/seed.ts';
import { forecastTools, type TurnSink } from '../src/agent.ts';
import { previewFlowOps, describeOp, type FlowOp } from '../src/flow-ops.ts';

const db = openDb(':memory:');
seedIfEmpty(db, 'test-password-1', () => {});
const app = createApp(db, { dataDir: '/tmp' });
async function cookieOf(email: string) {
  const r = await app.request('/api/auth/login', { method: 'POST', headers: { 'x-meridian': '1', 'content-type': 'application/json' }, body: JSON.stringify({ email, password: 'test-password-1' }) });
  return r.headers.get('set-cookie')!.split(';')[0];
}
async function login(email: string) {
  const r = await app.request('/api/auth/login', { method: 'POST', headers: { 'x-meridian': '1', 'content-type': 'application/json' }, body: JSON.stringify({ email, password: 'test-password-1' }) });
  const cookie = r.headers.get('set-cookie')!.split(';')[0];
  return async (path: string, body?: unknown) => { const res = await app.request(path, { method: body ? 'POST' : 'GET', headers: { 'x-meridian': '1', 'content-type': 'application/json', cookie }, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: res.status, body: await res.json() as any }; };
}

test('setup fields: validated, described for review, partially accepted', async () => {
  const fc = await login('forecaster@meridian.local');
  const fid = ((await fc('/api/forecasts')).body as any[])[0].id;
  const model: Model = (await fc(`/api/forecasts/${fid}`)).body.model;
  const ops: FlowOp[] = [
    { op: 'set_field', key: 'meta.indication', value: 'RSV prevention in infants' },
    { op: 'set_field', key: 'meta.generic', value: 'nirsevimab' },
    { op: 'set_field', key: 'valuation.wacc', value: 0.085 },
    { op: 'set_field', key: 'meta.tpp', value: [['Dosing', 'Single IM dose per season'], ['Route', 'Intramuscular']] },
    { op: 'set_field', key: 'timeline.yearStartMonth', value: 7 }
  ];
  // bad values are refused with a readable reason
  assert.match(previewFlowOps(model, [{ op: 'set_field', key: 'timeline.start', value: '2025/01' }]).errors.join(), /YYYY-MM/);
  assert.match(previewFlowOps(model, [{ op: 'set_field', key: 'valuation.wacc', value: 9 }]).errors.join(), /from 0 to 1/);
  assert.match(previewFlowOps(model, [{ op: 'set_field', key: 'flow', value: {} }]).errors.join(), /unknown field/);
  assert.match(describeOp(ops[0], model), /^Indication: .* → RSV prevention in infants$/);
  assert.match(describeOp(ops[2], model), /Discount rate \(WACC\): 9% → 8.5%/);

  const created: string[] = [], sink: TurnSink = { questions: [], step: 'setup' };
  const T = new Map(forecastTools(db, fid, model, created, sink).map(t => [t.def.name, t]));
  const prop = await T.get('propose_flow_change')!.run({ summary: 'Fill setup', rationale: 'From memory', ops, confidence: ['high', 'high', 'medium', 'medium', 'low'] } as never) as any;
  assert.ok(prop.proposal_id, JSON.stringify(prop));
  await T.get('ask_user')!.run({ questions: [{ question: 'Which markets?', options: ['US only', 'US + EU5'] }] } as never);
  assert.equal(sink.questions.length, 1);

  const row = ((await fc(`/api/forecasts/${fid}/proposals`)).body as any[]).find(r => r.id === prop.proposal_id);
  assert.equal(row.payload.step, 'setup'); assert.equal(row.payload.steps.length, 5); assert.deepEqual(row.payload.confidence, ['high', 'high', 'medium', 'medium', 'low']);

  // leave out the WACC line (index 2) when accepting
  const ok = await fc(`/api/forecasts/${fid}/proposals/${prop.proposal_id}/accept`, { skip: [2] });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const after: Model = (await fc(`/api/forecasts/${fid}`)).body.model;
  assert.equal(after.meta.indication, 'RSV prevention in infants');
  assert.equal(after.meta.generic, 'nirsevimab');
  assert.equal(after.valuation.wacc, model.valuation.wacc, 'unticked line was not applied');
  assert.equal(after.timeline.yearStartMonth, 7);
  assert.deepEqual(after.meta.tpp, [['Dosing', 'Single IM dose per season'], ['Route', 'Intramuscular']]);
  // medium/low-confidence lines are recorded to verify; the unticked one is not
  const v = after.meta.verify as any;
  assert.ok(v['meta.tpp'] && v['timeline.yearStartMonth'], JSON.stringify(v));
  assert.equal(v['timeline.yearStartMonth'].confidence, 'low'); assert.ok(!v['valuation.wacc']); assert.ok(!v['meta.indication']);
  // ticking the check mark is saved and audited
  const cur = (await fc(`/api/forecasts/${fid}`)).body; const m2 = structuredClone(cur.model);
  m2.meta.verify['meta.tpp'].verifiedBy = 'Emily Carter'; m2.meta.verify['meta.tpp'].verifiedAt = new Date().toISOString();
  const put = await app.request(`/api/forecasts/${fid}`, { method: 'PUT', headers: { 'x-meridian': '1', 'content-type': 'application/json', cookie: (await cookieOf('forecaster@meridian.local')) }, body: JSON.stringify({ model: m2, rev: cur.rev }) });
  const pb = await put.json() as any; assert.equal(put.status, 200, JSON.stringify(pb));
  assert.ok(pb.changes.some((c: any) => c.area === 'verify' && /Verified meta.tpp/.test(c.what)));
  assert.ok(!pb.changes.some((c: any) => c.area === 'meta'), 'a tick alone is not a description change');
  const audit = (await fc(`/api/forecasts/${fid}/audit`)).body as any[];
  if (Array.isArray(audit)) assert.ok(audit.some(a => /1 item\(s\) left out/.test(a.action)));
});

test('events and scenarios can be drafted as ops', async () => {
  const fc = await login('forecaster@meridian.local');
  const fid = ((await fc('/api/forecasts')).body as any[])[0].id;
  const model: Model = (await fc(`/api/forecasts/${fid}`)).body.model;
  const shareTag = Object.values(model.drivers).find(d => (d.tags || []).includes('share'));
  assert.ok(shareTag, 'template has a share assumption');
  const ops: FlowOp[] = [
    { op: 'add_event', event: { name: 'Competitor mAb launch', type: 'competitor', date: '2027-09', target: { tag: 'share' }, effect: 'multiply', magnitude: -0.15, shape: 'ramp', rampMonths: 12, source: 'test' } },
    { op: 'upsert_scenario', scenario: { id: 'downside', name: 'Downside', kind: 'downside', probability: 0.25, multipliers: { [shareTag!.id]: 0.8 } } }
  ];
  const p = previewFlowOps(model, ops);
  assert.equal(p.ok, true, JSON.stringify(p.errors));
  assert.ok(p.model!.events.some(e => e.name === 'Competitor mAb launch' && e.id.startsWith('ev_')));
  assert.equal(p.model!.scenarios.find(s => s.id === 'downside')!.probability, 0.25);
  assert.match(describeOp(ops[0], model), /Add event "Competitor mAb launch" 2027-09: -15% on #share/);
  assert.equal(previewFlowOps(model, [{ op: 'add_event', event: { name: 'x', date: '2027-01', target: { driver: 'nope' }, effect: 'multiply', magnitude: 0.1, shape: 'step' } }]).ok, false);
  assert.equal(previewFlowOps(model, [{ op: 'remove_scenario', id: 'base' }]).ok, false);
});

test('streaming copilot endpoint refuses without a model and needs a user message', async () => {
  const fc = await login('forecaster@meridian.local');
  const fid = ((await fc('/api/forecasts')).body as any[])[0].id;
  const r = await fc(`/api/forecasts/${fid}/agent/stream`, { messages: [{ role: 'user', content: 'Fill in setup' }], step: 'setup', mode: 'draft' });
  assert.equal(r.status, 503);
});

test('unchanged setup fields are dropped and per-op confidence is kept', async () => {
  const fc = await login('forecaster@meridian.local');
  const fid = ((await fc('/api/forecasts')).body as any[])[0].id;
  const model: Model = (await fc(`/api/forecasts/${fid}`)).body.model;
  const created: string[] = [];
  const T = new Map(forecastTools(db, fid, model, created, { questions: [], step: 'setup' }).map(t => [t.def.name, t]));
  const r = await T.get('propose_flow_change')!.run({ summary: 's', rationale: 'r', ops: [
    { op: 'set_field', key: 'currency', value: model.currency, confidence: 'high' },
    { op: 'set_field', key: 'meta.code', value: 'MEDI8897', confidence: 'low' }
  ] } as never) as any;
  assert.ok(r.proposal_id, JSON.stringify(r));
  const row = ((await fc(`/api/forecasts/${fid}/proposals`)).body as any[]).find(x => x.id === r.proposal_id);
  assert.equal(row.payload.steps.length, 1); assert.match(row.payload.steps[0], /Asset code/); assert.deepEqual(row.payload.confidence, ['low']);
  const none = await T.get('propose_flow_change')!.run({ summary: 's', rationale: 'r', ops: [{ op: 'set_field', key: 'currency', value: model.currency }] } as never) as any;
  assert.match(none.error, /leaves the forecast as it is/);
});
