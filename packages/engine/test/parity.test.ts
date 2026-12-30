/* Parity: the generic flow engine reproduces the original demo's four hand-coded archetype engines
 * (incidence patient-flow, prevalence new-to-brand, one-time backlog depletion, vaccine cohort stock-flow)
 * for every scenario, monthly and annually, plus tornado and Monte Carlo. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadDemo, convert } from './demo.ts';
import { run, tornado, monteCarlo, validateModel } from '../src/index.ts';

const { E, assets } = loadDemo();
const rel = (a: number, b: number) => Math.abs(a - b) / Math.max(1, Math.abs(a), Math.abs(b));

for (const a of assets) {
  const model = convert(a);
  test(`${a.name} (${a.archetype}) converts to a valid generic model`, () => {
    const errs = validateModel(model).filter(i => i.level === 'error');
    assert.deepEqual(errs, []);
  });
  for (const sc of a.scenarios) {
    test(`${a.name} · ${sc.name}: monthly net revenue matches the demo engine`, () => {
      const demo = E.run(a, { scenId: sc.id, noActuals: true });
      const mine = run(model, { scenarioId: sc.id, ignoreActuals: true });
      let worst = 0, at = -1;
      for (let m = 0; m < E.M; m++) { const r = rel(demo.tot.net[m], mine.total.net[m]); if (r > worst) { worst = r; at = m; } }
      assert.ok(worst < 1e-9, `max relative diff ${worst} at month ${at} (${E.mLabel(at)}): demo ${demo.tot.net[at]} vs ${mine.total.net[at]}`);
      demo.annual.forEach((r: { net: number; year: number }, i: number) => assert.ok(rel(r.net, mine.annual[i].net) < 1e-9, `${r.year}`));
      const dk = E.kpis(a, demo), mk = mine.kpis;
      assert.ok(rel(dk.cum10, mk.cumNet) < 1e-9, 'cum10');
      assert.ok(rel(dk.npv, mk.npv) < 1e-9, 'npv');
      assert.equal(dk.peakYear, mk.peakYear);
      assert.ok(rel(dk.peakPts, mk.peakPatients) < 1e-9, `peak patients ${dk.peakPts} vs ${mk.peakPatients}`);
    });
  }
  test(`${a.name}: tornado matches the demo`, () => {
    const d = E.tornado(a, { scenId: 'base', noActuals: true }, 'cum10');
    const m = tornado(model, { scenarioId: 'base', ignoreActuals: true }, 'cumNet');
    assert.ok(rel(d.base, m.base) < 1e-9);
    const byId = new Map(m.rows.map(r => [r.id, r]));
    for (const r of d.rows) { const x = byId.get(r.id)!; assert.ok(rel(r.loV, x.lowValue) < 1e-9 && rel(r.hiV, x.highValue) < 1e-9, r.id); }
  });
}

test('Monte Carlo is seeded and matches the demo draw-for-draw', () => {
  const a = assets.find((x: { id: string }) => x.id === 'onc');
  const model = convert(a);
  const d = E.monteCarlo(a, { scenId: 'base', noActuals: true }, 60, 99);
  const m = monteCarlo(model, { scenarioId: 'base', ignoreActuals: true }, 60, 99);
  assert.ok(rel(d.p10, m.p10) < 1e-9 && rel(d.p50, m.p50) < 1e-9 && rel(d.p90, m.p90) < 1e-9);
  const again = monteCarlo(model, { scenarioId: 'base', ignoreActuals: true }, 60, 99);
  assert.equal(again.p50, m.p50);
});
