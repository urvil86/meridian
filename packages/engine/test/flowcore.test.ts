/* The forecast-flow core: manual adjustments, gross-to-net line items, per-stream revenue, and the calculation trace. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { run, validateModel, calcSpec, traceNode, traceRevenue, type Model } from '../src/index.ts';

/** A small Brand-X style funnel: prevalent pool → diagnosed → treated → brand share → doses, priced with WAC and two GtN lines. */
function brandX(): Model {
  return {
    id: 'bx', name: 'Brand-X', meta: {}, timeline: { start: '2026-01', end: '2030-12' }, currency: 'USD', volumeUnit: 'vials',
    markets: [{ id: 'US', name: 'United States' }, { id: 'DE', name: 'Germany' }], channels: [],
    drivers: {
      prev: { id: 'prev', label: 'Prevalent patients', unit: 'count', value: { US: 576000, DE: 100000 } },
      dx: { id: 'dx', label: 'Diagnosis rate', unit: 'pct', kind: 'rate', value: 0.62, path: { method: 'target', to: 0.72, by: '2030', curve: 'linear' } },
      tx: { id: 'tx', label: 'Treatment rate', unit: 'pct', kind: 'rate', value: 0.8 },
      share: { id: 'share', label: 'Peak brand share', unit: 'pct', kind: 'rate', value: 0.28, tags: ['share'] },
      launch: { id: 'launch', label: 'Launch', unit: 'date', kind: 'date', value: '2026-01', tags: ['launch'] },
      t2p: { id: 't2p', label: 'Years to peak', unit: 'years', value: 4, tags: ['t2p'] },
      vials: { id: 'vials', label: 'Vials per patient-month', unit: 'number', value: 2.17 },
      wac: { id: 'wac', label: 'WAC per vial', unit: 'currency', value: 1450, tags: ['price'] },
      reb: { id: 'reb', label: 'Commercial rebates', unit: 'pct', kind: 'rate', value: 0.18, tags: ['gtn'] },
      mcd: { id: 'mcd', label: 'Medicaid rebates', unit: 'pct', kind: 'rate', value: 0.08, tags: ['gtn'] }
    },
    flow: { roots: [{ id: 'pop', type: 'population', label: 'Prevalent', driver: 'prev', mode: 'level', children: [
      { id: 'dxd', type: 'multiply', label: 'Diagnosed', factors: [{ driver: 'dx' }], children: [
        { id: 'txd', type: 'multiply', label: 'Treated', factors: [{ driver: 'tx' }], children: [
          { id: 'brand', type: 'multiply', label: 'Brand patients', factors: [{ driver: 'share', uptake: { launch: 'launch', t2p: 't2p', curve: 's' } }], children: [
            { id: 'units', type: 'multiply', label: 'Vials', measure: 'flow', factors: [{ driver: 'vials' }], revenue: { price: 'wac', gtn: 'reb', gtnItems: ['mcd'] } }
          ] }] }] }] }] },
    events: [], scenarios: [{ id: 'base', name: 'Base' }],
    valuation: { margin: 0.8, wacc: 0.1, baseYear: 2026, windowStart: 2026, windowEnd: 2030 }, uncertain: []
  } as Model;
}

test('gross-to-net line items add up and every stream reconciles', () => {
  const m = brandX(), r = run(m);
  assert.deepEqual(validateModel(m).filter(i => i.level === 'error'), []);
  const st = r.streams.units.US;
  for (let i = 0; i < r.months.length; i++) {
    assert.ok(Math.abs(st.gross[i] - st.units[i] * 1450) < 1e-6);
    assert.ok(Math.abs(st.gtn[i] - st.gross[i] * 0.26) < 1e-6, 'GtN = gross × (18% + 8%)');
    assert.ok(Math.abs(st.net[i] - (st.gross[i] - st.gtn[i])) < 1e-6);
  }
  assert.ok(Math.abs(r.annual[2].gtnPct - 0.26) < 1e-9);
});

test('a yearly adjustment hits its value and flows to every step below; a monthly one replaces one month', () => {
  const m = brandX(), base = run(m), y = 2028, p = base.periods.findIndex(x => x.year === y);
  const before = base.nodeAnnual.txd.US[p];
  m.adjustments = [{ id: 'a1', node: 'txd', market: 'US', period: String(y), value: before * 1.1, reason: 'Claims show more treated patients' }];
  const r = run(m);
  assert.ok(Math.abs(r.nodeAnnual.txd.US[p] - before * 1.1) < 1e-6, 'a stock is adjusted to its yearly average');
  assert.ok(Math.abs(r.nodeAnnual.brand.US[p] / base.nodeAnnual.brand.US[p] - 1.1) < 1e-9, 'the step below moves by the same 10%');
  assert.equal(r.nodeAnnual.txd.DE[p], base.nodeAnnual.txd.DE[p], 'other markets are untouched');
  assert.equal(r.nodeAnnual.txd.US[p + 1], base.nodeAnnual.txd.US[p + 1], 'other years are untouched');
  assert.equal(r.checks.find(c => c.id === 'adjustments')?.level, 'pass');
  // a month typed after a yearly edit wins for that month
  m.adjustments.push({ id: 'a2', node: 'units', market: 'US', period: '2028-03', value: 1234 });
  const r2 = run(m);
  assert.equal(r2.nodes.units.US[r2.months.indexOf('2028-03')], 1234);
  assert.equal(r2.checks.find(c => c.id === 'adjustments')?.level, 'warn', 'an adjustment without a reason is flagged');
  assert.ok(run(m, { ignoreAdjustments: true }).nodes.units.US[r2.months.indexOf('2028-03')] !== 1234);
  m.adjustments.push({ id: 'bad', node: 'nope', market: 'XX', period: '28', value: 1 });
  assert.equal(validateModel(m).filter(i => i.where === 'adjustments').length, 3);
});

test('the trace reproduces a month exactly and explains a year', () => {
  const m = brandX(), r = run(m), mo = r.months.indexOf('2027-06');
  const t = traceNode(m, r, 'brand', 'US', { kind: 'month', index: mo })!;
  assert.equal(t.check?.ok, true, t.check?.text);
  assert.match(t.formula, /Brand patients = Treated × \(Peak brand share × uptake curve/);
  const ty = traceNode(m, r, 'dxd', 'US', { kind: 'year', index: 1 })!;
  assert.equal(ty.value, r.nodeAnnual.dxd.US[1]);
  assert.ok(ty.lines.some(l => l.driver === 'dx'));
  const all = traceNode(m, r, 'dxd', 'ALL', { kind: 'year', index: 1 })!;
  assert.ok(Math.abs(all.value - r.nodeAnnual.dxd.ALL[1]) < 1e-6);
  const g = traceRevenue(m, r, 'gtn', 'US', { kind: 'year', index: 2 });
  assert.equal(g.lines.filter(l => l.driver).length, 2, 'one line per deduction');
  assert.ok(Math.abs(g.lines[0].value! + g.lines[1].value! - g.value) < 1e-6);
  const n = traceRevenue(m, r, 'net', 'ALL', { kind: 'year', index: 2 });
  assert.equal(n.check?.ok, true);
});

test('the calculation spec names every step and revenue line', () => {
  const spec = calcSpec(brandX());
  assert.deepEqual(spec.map(s => s.id), ['pop', 'dxd', 'txd', 'brand', 'units', '@units', '@gross:units', '@gtn:units', '@net']);
  assert.match(spec.find(s => s.id === '@gtn:units')!.formula, /Commercial rebates \+ Medicaid rebates/);
});
