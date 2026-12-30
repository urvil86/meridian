import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { createApp } from '../src/app.ts';
import { seedIfEmpty } from '../src/seed.ts';

const db = openDb(':memory:');
seedIfEmpty(db, 'test-password-1', () => {});
const app = createApp(db);
const H = { 'content-type': 'application/json', 'x-meridian': '1' };

async function login(email: string) {
  const r = await app.request('/api/auth/login', { method: 'POST', headers: H, body: JSON.stringify({ email, password: 'test-password-1' }) });
  assert.equal(r.status, 200, await r.clone().text());
  const cookie = r.headers.get('set-cookie')!.split(';')[0];
  return async (path: string, init: { method?: string; body?: unknown } = {}) => {
    const res = await app.request(path, { method: init.method || 'GET', headers: { ...H, cookie }, body: init.body === undefined ? undefined : JSON.stringify(init.body) });
    const ct = res.headers.get('content-type') || '';
    return { status: res.status, body: ct.includes('json') ? await res.json() : await res.arrayBuffer() } as { status: number; body: any };
  };
}

test('requires sign-in and the CSRF header', async () => {
  assert.equal((await app.request('/api/forecasts')).status, 401);
  assert.equal((await app.request('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 403);
  const bad = await app.request('/api/auth/login', { method: 'POST', headers: H, body: JSON.stringify({ email: 'forecaster@meridian.local', password: 'nope' }) });
  assert.equal(bad.status, 401);
});

test('portfolio lists seeded forecasts with KPIs', async () => {
  const f = await login('forecaster@meridian.local');
  const r = await f('/api/forecasts');
  assert.equal(r.status, 200);
  assert.equal(r.body.length, 10);
  assert.ok(r.body.every((x: any) => x.kpis && typeof x.kpis.cumNet === 'number'));
});

test('governance: who may change what is enforced on the server', async () => {
  const fc = await login('forecaster@meridian.local'), brand = await login('brand@meridian.local'), fin = await login('finance@meridian.local'), lead = await login('lead@meridian.local');
  const id = (await fc('/api/forecasts')).body.find((x: any) => x.templateId === 'onc').id;
  const get = async () => (await fc(`/api/forecasts/${id}`)).body;

  let f = await get(); let m = structuredClone(f.model);
  m.drivers.price.value.US = 12000;
  assert.equal((await brand(`/api/forecasts/${id}`, { method: 'PUT', body: { model: m, rev: f.rev } })).status, 403);
  const ok = await fin(`/api/forecasts/${id}`, { method: 'PUT', body: { model: m, rev: f.rev } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body)); assert.ok(ok.body.changes.length === 1);

  // forecasters edit everything, price included
  f = await get(); m = structuredClone(f.model); m.drivers.price.value.US = 12500;
  assert.equal((await fc(`/api/forecasts/${id}`, { method: 'PUT', body: { model: m, rev: f.rev } })).status, 200, 'forecaster can edit price');

  f = await get(); m = structuredClone(f.model);
  m.drivers.pop.value.US = 340; // locked baseline
  assert.equal((await brand(`/api/forecasts/${id}`, { method: 'PUT', body: { model: m, rev: f.rev } })).status, 403);
  assert.equal((await lead(`/api/forecasts/${id}`, { method: 'PUT', body: { model: m, rev: f.rev } })).status, 200);

  // stale revision is refused
  m.drivers.cmet.value = 0.18;
  assert.equal((await fc(`/api/forecasts/${id}`, { method: 'PUT', body: { model: m, rev: f.rev } })).status, 409);
  // an invalid model is refused
  f = await get(); m = structuredClone(f.model); m.drivers.cmet.value = 3;
  assert.equal((await fc(`/api/forecasts/${id}`, { method: 'PUT', body: { model: m, rev: f.rev } })).status, 422);

  const audit = (await fc(`/api/forecasts/${id}/audit`)).body;
  assert.ok(audit.some((a: any) => a.user_name === 'Jessica Chen' && a.detail.changes[0].id === 'price'));
});

test('version workflow: save → submit → approve (not by the author) → publish', async () => {
  const fc = await login('forecaster@meridian.local'), fin = await login('finance@meridian.local'), lead = await login('lead@meridian.local');
  const id = (await fc('/api/forecasts')).body.find((x: any) => x.templateId === 'hexara').id;
  const v = await fc(`/api/forecasts/${id}/versions`, { method: 'POST', body: { label: 'LRP27 draft', note: 'first pass' } });
  assert.equal(v.status, 200);
  assert.equal((await fc(`/api/forecasts/${id}/versions/${v.body.id}/approve`, { method: 'POST', body: {} })).status, 403);
  assert.equal((await fc(`/api/forecasts/${id}/versions/${v.body.id}/submit`, { method: 'POST', body: {} })).status, 200);
  assert.equal((await lead(`/api/forecasts/${id}/versions/${v.body.id}/publish`, { method: 'POST', body: {} })).status, 409, 'must be approved first');
  assert.equal((await fin(`/api/forecasts/${id}/versions/${v.body.id}/approve`, { method: 'POST', body: { note: 'GTN agreed' } })).status, 200);
  assert.equal((await fin(`/api/forecasts/${id}/versions/${v.body.id}/publish`, { method: 'POST', body: {} })).status, 403);
  assert.equal((await lead(`/api/forecasts/${id}/versions/${v.body.id}/publish`, { method: 'POST', body: {} })).status, 200);
  const list = (await fc(`/api/forecasts/${id}/versions`)).body;
  assert.equal(list[0].status, 'published');
  const br = await fc(`/api/forecasts/${id}/analyze`, { method: 'POST', body: { type: 'bridge' } });
  assert.equal(br.status, 200); assert.equal(br.body.start, br.body.end);
});

test('signal proposals: accept applies the event under the accepting user’s permissions', async () => {
  const fc = await login('forecaster@meridian.local');
  const id = (await fc('/api/forecasts')).body.find((x: any) => x.templateId === 'aerovia').id;
  const props = (await fc(`/api/forecasts/${id}/proposals`)).body;
  assert.ok(props.length >= 3);
  const before = (await fc(`/api/forecasts/${id}`)).body;
  const r = await fc(`/api/forecasts/${id}/proposals/${props.find((p: any) => p.payload.event.name.includes('earlier')).id}/accept`, { method: 'POST' });
  assert.equal(r.status, 200);
  const after = (await fc(`/api/forecasts/${id}`)).body;
  assert.equal(after.model.events.length, before.model.events.length + 1);
  assert.ok(after.kpis.cumNet < before.kpis.cumNet);
});

test('actuals CSV upload validates rows and re-anchors the forecast', async () => {
  const fc = await login('forecaster@meridian.local');
  const id = (await fc('/api/forecasts')).body.find((x: any) => x.templateId === 'onc').id;
  const bad = await fc(`/api/forecasts/${id}/actuals`, { method: 'POST', body: { csv: 'target,market,month,value\nA_access,XX,2027-08,5' } });
  assert.equal(bad.status, 422);
  const csv = 'target,market,month,value\n' + ['2027-07', '2027-08', '2027-09'].map(m => `A_access,US,${m},90`).join('\n');
  const r = await fc(`/api/forecasts/${id}/actuals`, { method: 'POST', body: { csv } });
  assert.equal(r.status, 200); assert.equal(r.body.boundary, '2027-09'); assert.equal(r.body.rows, 3);
  const run = await fc(`/api/forecasts/${id}/run`, { method: 'POST', body: {} });
  const i = run.body.months.indexOf('2027-08');
  assert.equal(run.body.nodes.A_access.US[i], 90);
  assert.equal(run.body.byMarket.US.actual[i], true);
});

test('analytics and exports', async () => {
  const v = await login('viewer@meridian.local');
  const id = (await v('/api/forecasts')).body.find((x: any) => x.templateId === 'rare').id;
  const t = await v(`/api/forecasts/${id}/analyze`, { method: 'POST', body: { type: 'tornado' } });
  assert.equal(t.status, 200); assert.ok(t.body.rows.length > 5);
  const mc = await v(`/api/forecasts/${id}/analyze`, { method: 'POST', body: { type: 'montecarlo', draws: 50, seed: 3 } });
  assert.ok(mc.body.p10 <= mc.body.p50 && mc.body.p50 <= mc.body.p90);
  const x = await v(`/api/forecasts/${id}/export.xlsx`);
  assert.equal(x.status, 200); assert.ok((x.body as ArrayBuffer).byteLength > 10_000);
  const m = await v(`/api/forecasts/${id}`);
  const put = await v(`/api/forecasts/${id}`, { method: 'PUT', body: { model: { ...m.body.model, name: 'x' }, rev: m.body.rev } });
  assert.equal(put.status, 403, 'viewers are read-only');
});

test('create from template and import a model JSON', async () => {
  const fc = await login('forecaster@meridian.local');
  const c = await fc('/api/forecasts', { method: 'POST', body: { templateId: 'blank', name: 'My new brand' } });
  assert.equal(c.status, 200);
  const m = (await fc(`/api/forecasts/${c.body.id}`)).body.model;
  const imp = await fc('/api/forecasts/import', { method: 'POST', body: { model: m, name: 'Imported copy' } });
  assert.equal(imp.status, 200);
  const broken = await fc('/api/forecasts/import', { method: 'POST', body: { model: { ...m, drivers: {} } } });
  assert.equal(broken.status, 422);
});

test('delete: recoverable first, erased only from the deleted list, never with a published version', async () => {
  const fc = await login('forecaster@meridian.local'), brand = await login('brand@meridian.local');
  const id = (await fc('/api/forecasts', { method: 'POST', body: { templateId: 'blank', name: 'Throwaway' } })).body.id;
  await fc(`/api/forecasts/${id}/versions`, { method: 'POST', body: { label: 'draft v1' } });
  assert.equal((await fc(`/api/forecasts/${id}`, { method: 'DELETE' })).status, 409, 'must be deleted (archived) first');
  assert.equal((await fc(`/api/forecasts/${id}`, { method: 'PATCH', body: { archived: true } })).status, 200);
  assert.ok(!(await fc('/api/forecasts')).body.some((x: any) => x.id === id), 'hidden from the list');
  assert.ok((await fc('/api/forecasts?deleted=1')).body.some((x: any) => x.id === id), 'shown in the deleted list');
  assert.equal((await brand(`/api/forecasts/${id}`, { method: 'DELETE' })).status, 403, 'needs the flow permission');
  assert.equal((await fc(`/api/forecasts/${id}`, { method: 'DELETE' })).status, 200);
  assert.equal((await fc(`/api/forecasts/${id}`)).status, 404);
  // a published forecast can be hidden but not erased
  const pub = (await fc('/api/forecasts')).body.find((x: any) => x.latestVersion?.status === 'published');
  assert.ok(pub, 'the version workflow test published one');
  {
    assert.equal((await fc(`/api/forecasts/${pub.id}`, { method: 'PATCH', body: { archived: true } })).status, 200);
    const r = await fc(`/api/forecasts/${pub.id}`, { method: 'DELETE' });
    assert.equal(r.status, 409); assert.match(r.body.error, /audit record/);
    await fc(`/api/forecasts/${pub.id}`, { method: 'PATCH', body: { archived: false } });
  }
});
