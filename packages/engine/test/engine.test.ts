import { test } from 'node:test';
import assert from 'node:assert/strict';
import { run, tornado, monteCarlo, goalSeek, bridge, compareScenarios, validateModel, pathAt, timelineOf, deepClone, type Model, type FlowNode } from '../src/index.ts';

/** A tiny closed-form model: 1,000,000 people × 10% × price 100, no uptake curve. */
function tiny(extra: Partial<Model> = {}, leaf: Partial<FlowNode> = {}): Model {
  return {
    id: 't', name: 'Tiny', meta: {}, timeline: { start: '2025-01', end: '2027-12' }, currency: 'USD', volumeUnit: 'units',
    markets: [{ id: 'A', name: 'A' }, { id: 'B', name: 'B' }], channels: [{ id: 'c1', name: 'One' }, { id: 'c2', name: 'Two' }],
    drivers: {
      pop: { id: 'pop', label: 'Pop', unit: 'millions', value: { A: 1, B: 2 } },
      rate: { id: 'rate', label: 'Rate', unit: 'pct', kind: 'rate', value: 0.1, tags: ['share'] },
      price: { id: 'price', label: 'Price', unit: 'currency', value: 100, tags: ['price'] },
      gtn: { id: 'gtn', label: 'GTN', unit: 'pct', kind: 'rate', value: 0.2 }
    },
    flow: { roots: [{ id: 'p', type: 'population', label: 'Pop', driver: 'pop', scale: 1e6, mode: 'level', children: [
      { id: 'r', type: 'multiply', label: 'Rate', factors: [{ driver: 'rate' }], measure: 'flow', revenue: { price: 'price', gtn: 'gtn' }, ...leaf } as FlowNode] }] },
    events: [], scenarios: [{ id: 'base', name: 'Base', probability: 1 }],
    valuation: { margin: 0.5, wacc: 0.1, baseYear: 2025, windowStart: 2025, windowEnd: 2027 }, uncertain: ['rate', 'price'],
    ...extra
  };
}

test('closed form: units × price × (1 − GTN)', () => {
  const r = run(tiny());
  assert.equal(r.total.volume[0], 300_000);
  assert.equal(r.annual[0].net, 300_000 * 12 * 100 * 0.8);
  assert.equal(r.annualByMarket.B[0].net, 2 * r.annualByMarket.A[0].net);
  assert.ok(r.checks.every(c => c.level !== 'fail'));
});

test('events: multiply, add and set, with step, ramp and pulse shapes', () => {
  const m = tiny({ events: [{ id: 'e', name: 'x', date: '2026-01', target: { tag: 'share' }, effect: 'multiply', magnitude: -0.5, shape: 'ramp', rampMonths: 4, enabled: true }] });
  const r = run(m);
  assert.equal(r.total.volume[11], 300_000);
  assert.ok(Math.abs(r.total.volume[12] - 300_000 * (1 - 0.5 * 0.25)) < 1e-6);
  assert.equal(r.total.volume[15], 150_000);
  m.events[0] = { ...m.events[0], effect: 'set', magnitude: 0.3, shape: 'pulse', pulseMonths: 2 };
  const r2 = run(m);
  assert.equal(r2.total.volume[12], 900_000); assert.equal(r2.total.volume[14], 300_000);
  m.events[0] = { ...m.events[0], effect: 'add', magnitude: 0.05, shape: 'step', markets: ['A'] };
  const r3 = run(m);
  assert.ok(Math.abs(r3.byMarket.A.volume[12] - 150_000) < 1e-6); assert.equal(r3.byMarket.B.volume[12], 200_000);
  m.scenarios[0].events = { e: false };
  assert.equal(run(m).total.volume[12], 300_000);
});

test('time paths: growth, target, points, steps, monthly, yearly granularity', () => {
  const m = tiny(); const tl = timelineOf(m);
  assert.equal(pathAt({ method: 'growth', growth: 0.1, step: 'annual' }, 100, 'A', 13, tl), 110.00000000000001);
  assert.equal(pathAt({ method: 'target', to: 200, months: 10, curve: 'linear' }, 100, 'A', 5, tl), 150);
  assert.equal(pathAt({ method: 'points', points: { all: { '2025-12': 200 } } }, 100, 'A', 11, tl), 200);
  assert.equal(pathAt({ method: 'points', points: { all: { '2025-12': 200 } } }, 100, 'A', 30, tl), 200);
  assert.equal(pathAt({ method: 'steps', points: { A: { '2026': 7 } } }, 100, 'A', 11, tl), 100);
  assert.equal(pathAt({ method: 'steps', points: { A: { '2026': 7 } } }, 100, 'A', 12, tl), 7);
  assert.equal(pathAt({ method: 'monthly', series: { all: [1, 2, 3] } }, 100, 'A', 9, tl), 3);
  assert.equal(pathAt({ method: 'target', to: 200, months: 12, curve: 'linear', granularity: 'year' }, 100, 'A', 17, tl), 200);
});

test('split: explicit shares and a residual branch; warns when shares exceed 100%', () => {
  const m = tiny();
  m.drivers.s1 = { id: 's1', label: 's1', unit: 'pct', kind: 'rate', value: 0.3 };
  const leaf = (id: string, ch: string, share?: string): FlowNode => ({ id, type: 'multiply', label: id, factors: [], shareDriver: share, channel: ch, revenue: { price: 'price' } });
  m.flow.roots[0].children = [{ id: 'sp', type: 'split', label: 'Split', children: [leaf('x', 'c1', 's1'), leaf('y', 'c2')] }];
  const r = run(m);
  assert.ok(Math.abs(r.nodes.x.A[0] - 300_000) < 1e-6 && Math.abs(r.nodes.y.A[0] - 700_000) < 1e-6);
  assert.ok(Math.abs(r.annualByChannel.c1[0] / r.annual[0].net - 0.3) < 1e-12);
  m.drivers.s1.value = 1; m.drivers.s2 = { id: 's2', label: 's2', unit: 'pct', kind: 'rate', value: 0.2 };
  (m.flow.roots[0].children![0].children![1] as FlowNode).shareDriver = 's2';
  assert.equal(run(m).checks.find(c => c.id === 'split')!.level, 'warn');
});

test('dose schedule with retention, eligibility and late dosing conserves doses', () => {
  const m = tiny();
  m.drivers.ret = { id: 'ret', label: 'ret', unit: 'pct', kind: 'rate', value: 0.5 };
  m.drivers.late = { id: 'late', label: 'late', unit: 'pct', kind: 'rate', value: 0.2 };
  m.flow.roots[0] = { id: 'b', type: 'population', label: 'Births', driver: 'pop', scale: 1e6, mode: 'annual', children: [
    { id: 'sc', type: 'schedule', label: 'Doses', lateShare: 'late', variants: [{ label: 'v', doses: [{ label: 'd1', ageMonths: 0 }, { label: 'd2', ageMonths: 2, retention: 'ret' }] }], revenue: { price: 'price' } }] };
  const r = run(m);
  const births = 1e6 / 12;
  assert.ok(Math.abs(r.nodes.sc.A[0] - births * 0.8) < 1e-6);                      // on time
  assert.ok(Math.abs(r.nodes.sc.A[1] - births * (0.8 + 0.2 * 0.7)) < 1e-6);        // month-1 cohort on time + month-0 cohort late
  assert.ok(Math.abs(r.nodes.sc.A[20] - births * 1.5) < 1e-6);                      // steady state: 1 + 0.5 doses per birth
});

test('persistence stock reconciles, and survival curves work', () => {
  const m = tiny();
  m.drivers.dot = { id: 'dot', label: 'dot', unit: 'months', value: 6 };
  m.flow.roots[0].children = [{ id: 'st', type: 'multiply', label: 'starts', factors: [{ driver: 'rate' }], measure: 'flow', scale: 0.01, children: [
    { id: 'ot', type: 'persistence', label: 'On therapy', duration: 'dot', tags: ['patients'], children: [{ id: 'u', type: 'multiply', label: 'u', factors: [], measure: 'flow', revenue: { price: 'price' } }] }] }];
  const r = run(m);
  assert.equal(r.checks.find(c => c.id === 'stock')!.level, 'pass');
  const ret = Math.exp(-Math.LN2 / 6), s = 1000;
  assert.ok(Math.abs(r.nodes.ot.A[35] - s * (1 - Math.pow(ret, 36)) / (1 - ret)) < 1e-6);
  (m.flow.roots[0].children![0].children![0] as { survival?: number[]; duration?: string }).survival = [1, 0.5, 0];
  delete (m.flow.roots[0].children![0].children![0] as { duration?: string }).duration;
  assert.ok(Math.abs(run(m).nodes.ot.A[10] - 1500) < 1e-6);
});

test('supply: capacity rations shipments pro rata; sell-in recognises returns credit', () => {
  const m = tiny();
  m.drivers.cap = { id: 'cap', label: 'cap', unit: 'count', value: { all: 1.8e6 } };
  m.drivers.ret = { id: 'ret', label: 'ret', unit: 'pct', kind: 'rate', value: 0.1 };
  m.supply = { enabled: true, capacity: [{ driver: 'cap' }], returnsRate: 'ret', recognition: 'sellIn' };
  const r = run(m);
  const demandYr = 300_000 * 12, shipNeed = demandYr / 0.9, k = 1.8e6 / shipNeed;
  assert.ok(Math.abs(r.annual[0].administered - demandYr * k) < 1e-3);
  assert.ok(Math.abs(r.annual[0].lost - demandYr * (1 - k)) < 1e-3);
  assert.ok(Math.abs(r.annual[0].shipments - 1.8e6) < 1e-3);
  assert.ok(r.annual[0].returns > 0 && r.checks.find(c => c.id === 'revenue')!.level === 'pass');
  assert.deepEqual(r.kpis.constrainedYears, ['2025', '2026', '2027']);
});

test('actuals replace history and re-anchor the plan with a decaying ratio', () => {
  const m = tiny();
  m.actuals = { boundary: '2025-06', anchorWindow: 3, decayMonths: 6, nodes: { r: { A: { '2025-04': 120_000, '2025-05': 120_000, '2025-06': 120_000 } } } };
  const r = run(m);
  assert.equal(r.nodes.r.A[5], 120_000); assert.equal(r.byMarket.A.actual[5], true);
  assert.ok(Math.abs(r.nodes.r.A[6] - 100_000 * (1 + 0.2 * Math.exp(-1 / 6))) < 1e-6);
  assert.ok(r.nodes.r.A[35] < 100_200);
  assert.equal(run(m, { ignoreActuals: true }).nodes.r.A[5], 100_000);
});

test('uptake curve from launch, launch shift scenario and PTRS risk adjustment', () => {
  const m = tiny();
  m.drivers.launch = { id: 'launch', label: 'L', unit: 'date', kind: 'date', value: { A: '2026-01', B: null }, tags: ['launch'] };
  m.drivers.t2p = { id: 't2p', label: 't2p', unit: 'years', value: 1, tags: ['t2p'] };
  (m.flow.roots[0].children![0] as { factors: unknown[] }).factors = [{ driver: 'rate', uptake: { launch: 'launch', t2p: 't2p', curve: 'linear' } }];
  m.flow.roots[0].ptrs = 0.5;
  m.scenarios.push({ id: 'late', name: 'Late', launchShiftMonths: 6 });
  const r = run(m);
  assert.equal(r.annualByMarket.B[2].net, 0);
  assert.equal(r.total.volume[11], 0);
  assert.ok(Math.abs(r.total.volume[17] - 100_000 * 0.5) < 1e-6);
  assert.equal(r.annual[2].netRA, r.annual[2].net * 0.5);
  assert.equal(run(m, { scenarioId: 'late' }).total.volume[17], 0);
});

test('analytics: tornado, seeded Monte Carlo, goal seek, bridge and scenario weighting', () => {
  const m = tiny();
  const t = tornado(m, {}, 'cumNet');
  assert.equal(t.rows.length, 2);
  assert.ok(Math.abs(t.rows[0].high - t.base * 0.2) < 1e-3);
  const a = monteCarlo(m, {}, 50, 5), b = monteCarlo(m, {}, 50, 5);
  assert.deepEqual(a, b);
  const g = goalSeek(m, {}, 'price', 2 * run(m).kpis.peakNet, 'peakNet');
  assert.ok(g.ok && Math.abs(g.multiplier - 2) < 1e-6);
  const prev = deepClone(m); prev.drivers.price.value = 50;
  const br = bridge(prev, m, {}, 'cumNet');
  assert.ok(Math.abs(br.start - br.end / 2) < 1e-3);
  assert.ok(Math.abs(br.steps.reduce((s, x) => s + x.delta, 0) - (br.end - br.start)) < 1e-3);
  m.scenarios = [{ id: 'base', name: 'Base', probability: 0.5 }, { id: 'up', name: 'Up', probability: 0.5, multipliers: { rate: 2 } }];
  const c = compareScenarios(m);
  assert.ok(Math.abs(c.weightedKpis!.cumNet - 1.5 * run(m).kpis.cumNet) < 1e-3);
});

test('determinism: identical inputs give identical hashes; any change alters it', () => {
  const m = tiny();
  assert.equal(run(m).hash, run(deepClone(m)).hash);
  const m2 = deepClone(m); m2.drivers.rate.value = 0.11;
  assert.notEqual(run(m).hash, run(m2).hash);
});

test('validation catches broken references, bad dates and rates out of range', () => {
  const m = tiny();
  m.drivers.rate.value = 1.4;
  (m.flow.roots[0].children![0] as { factors: { driver: string }[] }).factors.push({ driver: 'nope' });
  m.events.push({ id: 'e', name: 'e', date: '20x6', target: { driver: 'price' }, effect: 'multiply', magnitude: 0, shape: 'step', enabled: true });
  const msgs = validateModel(m).filter(i => i.level === 'error').map(i => i.message).join(' | ');
  assert.match(msgs, /outside 0–1/); assert.match(msgs, /unknown driver "nope"/); assert.match(msgs, /Bad date/);
});

test('the lite fast path gives the same hash and KPIs as a full run', () => {
  const m = tiny();
  const a = run(m), b = run(m, { lite: true });
  assert.equal(a.hash, b.hash); assert.deepEqual(a.kpis, b.kpis);
});
