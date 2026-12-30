import type { Driver, Model, RunOptions, RunResult } from './types.ts';
import { run } from './run.ts';
import { canonical, deepClone, mulberry32, quantile } from './util.ts';

export type Metric = 'cumNet' | 'cumNetRA' | 'peakNet' | 'npv' | 'peakVolume';
export const METRIC_LABEL: Record<Metric, string> = { cumNet: 'Cumulative net revenue', cumNetRA: 'Risk-adjusted cumulative net', peakNet: 'Peak net revenue', npv: 'NPV (risk-adjusted)', peakVolume: 'Peak volume' };
export const metricOf = (r: RunResult, which: Metric) => r.kpis[which];

/** Relative uncertainty of a driver: its own range, else by confidence (high ±10%, medium ±20%, low ±30%). */
export function rangeOf(d: Driver, fixed?: number | null): [number, number] {
  if (fixed != null) return [fixed, fixed];
  if (d.range) return [d.range.low, d.range.high];
  const w = ({ high: 0.1, medium: 0.2, low: 0.3 } as const)[d.confidence || 'medium'] ?? 0.2;
  return [w, w];
}

export interface TornadoRow { id: string; label: string; low: number; high: number; lowValue: number; highValue: number; swing: number; wLow: number; wHigh: number }
/** One-at-a-time sensitivity: each uncertain driver moved to the low and high end of its range. */
export function tornado(model: Model, opts: RunOptions = {}, which: Metric = 'cumNet', fixedWidth: number | null = null) {
  const base = metricOf(run(model, { ...opts, lite: true }), which);
  const rows: TornadoRow[] = [];
  for (const id of model.uncertain) {
    const d = model.drivers[id]; if (!d || d.kind === 'date') continue;
    const [wl, wh] = rangeOf(d, fixedWidth), m0 = (opts.multipliers && opts.multipliers[id]) || 1;
    const lo = metricOf(run(model, { ...opts, lite: true, multipliers: { ...opts.multipliers, [id]: m0 * (1 - wl) } }), which);
    const hi = metricOf(run(model, { ...opts, lite: true, multipliers: { ...opts.multipliers, [id]: m0 * (1 + wh) } }), which);
    rows.push({ id, label: d.label, low: lo - base, high: hi - base, lowValue: lo, highValue: hi, swing: Math.abs(hi - lo), wLow: wl, wHigh: wh });
  }
  rows.sort((a, b) => b.swing - a.swing);
  return { base, metric: which, rows };
}

function triInv(u: number, min: number, mode: number, max: number) {
  if (max - min <= 0) return mode;
  const fc = (mode - min) / (max - min);
  return u < fc ? min + Math.sqrt(u * (max - min) * (mode - min)) : max - Math.sqrt((1 - u) * (max - min) * (max - mode));
}

/** Monte Carlo with triangular multipliers per uncertain driver. Seeded, so the same seed always gives the same answer. */
export function monteCarlo(model: Model, opts: RunOptions = {}, draws = 500, seed = 20261015, which: Metric = 'cumNet') {
  const rnd = mulberry32(seed);
  const vals: number[] = [], ann: number[][] = [];
  let labels: string[] = [];
  for (let i = 0; i < draws; i++) {
    const mult: Record<string, number> = { ...(opts.multipliers || {}) };
    for (const id of model.uncertain) {
      const d = model.drivers[id]; if (!d || d.kind === 'date') continue;
      const [wl, wh] = rangeOf(d);
      mult[id] = (mult[id] ?? 1) * triInv(rnd(), 1 - wl, 1, 1 + wh);
    }
    const r = run(model, { ...opts, multipliers: mult, lite: true });
    vals.push(metricOf(r, which));
    ann.push(r.annual.map(x => x.net));
    labels = r.annual.map(x => x.label);
  }
  const sorted = [...vals].sort((a, b) => a - b);
  const bands = labels.map((label, y) => { const col = ann.map(r => r[y]).sort((a, b) => a - b); return { label, p10: quantile(col, 0.1), p50: quantile(col, 0.5), p90: quantile(col, 0.9) }; });
  const min = sorted[0] ?? 0, max = sorted[sorted.length - 1] ?? 0, bins = 24, hist = new Array(bins).fill(0);
  for (const v of vals) hist[Math.min(bins - 1, Math.floor((v - min) / ((max - min) || 1) * bins))]++;
  return { draws, seed, metric: which, p10: quantile(sorted, 0.1), p50: quantile(sorted, 0.5), p90: quantile(sorted, 0.9), mean: vals.reduce((s, v) => s + v, 0) / (draws || 1), min, max, hist, bands };
}

/** Finds the multiplier on one driver that hits a target metric (bisection between 0.1× and 5×). */
export function goalSeek(model: Model, opts: RunOptions, driverId: string, target: number, which: Metric = 'peakNet') {
  const f = (k: number) => metricOf(run(model, { ...opts, lite: true, multipliers: { ...opts.multipliers, [driverId]: ((opts.multipliers && opts.multipliers[driverId]) || 1) * k } }), which);
  let lo = 0.1, hi = 5;
  const fLo = f(lo), fHi = f(hi), increasing = fHi >= fLo;
  if (target < Math.min(fLo, fHi) || target > Math.max(fLo, fHi)) return { ok: false as const, fLo, fHi, reason: 'Target is outside what this driver can reach between 0.1× and 5×.' };
  for (let i = 0; i < 60; i++) { const mid = (lo + hi) / 2, v = f(mid); if ((v < target) === increasing) lo = mid; else hi = mid; }
  const k = (lo + hi) / 2;
  return { ok: true as const, multiplier: k, achieved: f(k) };
}

/** Sequential bridge from an earlier model (a saved version) to the current one, by driver group, then events, then structure. */
export function bridge(prev: Model, cur: Model, opts: RunOptions = {}, which: Metric = 'cumNet') {
  const m = (x: Model) => metricOf(run(x, { ...opts, lite: true }), which);
  const start = m(prev);
  const work = deepClone(prev);
  const groups = cur.groups && cur.groups.length ? cur.groups : Array.from(new Set(Object.values(cur.drivers).map(d => d.group || 'Other')));
  const steps: { label: string; delta: number; value: number }[] = [];
  let last = start;
  const push = (label: string) => { const v = m(work); steps.push({ label, delta: v - last, value: v }); last = v; };
  for (const g of groups) {
    const ids = Object.keys(cur.drivers).filter(id => (cur.drivers[id].group || 'Other') === g);
    let changed = false;
    for (const id of ids) if (canonical(work.drivers[id]) !== canonical(cur.drivers[id])) { work.drivers[id] = deepClone(cur.drivers[id]); changed = true; }
    if (changed) push(g);
  }
  if (canonical(work.events) !== canonical(cur.events)) { work.events = deepClone(cur.events); push('Market events'); }
  if (canonical(work.scenarios) !== canonical(cur.scenarios)) { work.scenarios = deepClone(cur.scenarios); push('Scenario settings'); }
  if (canonical(work.actuals) !== canonical(cur.actuals)) { work.actuals = deepClone(cur.actuals); push('Actuals & re-anchoring'); }
  const end = m(cur);
  if (Math.abs(end - last) > 1e-6 || canonical({ ...work, drivers: 0 }) !== canonical({ ...cur, drivers: 0 })) steps.push({ label: 'Flow structure & settings', delta: end - last, value: end });
  return { start, end, steps, metric: which };
}

/** Every scenario side by side, plus the probability-weighted expectation. */
export function compareScenarios(model: Model, opts: RunOptions = {}) {
  const runs = model.scenarios.map(s => ({ scenario: s, result: run(model, { ...opts, scenarioId: s.id, lite: true }) }));
  const totalP = model.scenarios.reduce((s, x) => s + (x.probability || 0), 0);
  const labels = runs[0]?.result.annual.map(r => r.label) || [];
  const weighted = totalP > 0 ? labels.map((_, i) => runs.reduce((s, x) => s + (x.scenario.probability || 0) / totalP * x.result.annual[i].net, 0)) : null;
  return {
    labels,
    rows: runs.map(x => ({ id: x.scenario.id, name: x.scenario.name, kind: x.scenario.kind, probability: x.scenario.probability ?? null, kpis: x.result.kpis, annualNet: x.result.annual.map(r => r.net), hash: x.result.hash })),
    weighted,
    weightedKpis: totalP > 0 ? {
      cumNet: runs.reduce((s, x) => s + (x.scenario.probability || 0) / totalP * x.result.kpis.cumNet, 0),
      npv: runs.reduce((s, x) => s + (x.scenario.probability || 0) / totalP * x.result.kpis.npv, 0),
      peakNet: weighted ? Math.max(...weighted) : 0
    } : null
  };
}
