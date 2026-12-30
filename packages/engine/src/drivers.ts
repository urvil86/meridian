import type { Driver, ForecastEvent, Model, RunOptions, Scenario, TimePath } from './types.ts';
import { absMonth, clamp, pick, PATH_CURVES, isDateStr, diffusion, diffusionYears, DIFFUSION_TYPE, type DiffusionSpeed } from './util.ts';

/** Month of an end date for a path key: "2030" means December 2030; "2030-06" means June 2030. */
const endMonth = (key: string) => (/^\d{4}$/.test(key) ? absMonth(key) + 11 : absMonth(key));

export interface Timeline { T0: number; M: number; ysm: number; months: string[] }

export function timelineOf(model: Model): Timeline {
  const T0 = absMonth(model.timeline.start), T1 = absMonth(model.timeline.end);
  if (T1 < T0) throw new Error('Timeline end is before its start');
  const M = T1 - T0 + 1;
  const months: string[] = [];
  for (let m = 0; m < M; m++) { const a = T0 + m; months.push(`${Math.floor(a / 12)}-${String((a % 12) + 1).padStart(2, '0')}`); }
  return { T0, M, ysm: model.timeline.yearStartMonth || 1, months };
}

/** Value of a time path at relative month m, starting from `v`. Pure; exported for the assumption editor. */
export function pathAt(t: TimePath | undefined, v: number, market: string, m: number, tl: Timeline): number {
  if (!t || t.method === 'flat') return v;
  if (t.granularity === 'year') {
    const abs = tl.T0 + m, off = (((abs - (tl.ysm - 1)) % 12) + 12) % 12;
    m = Math.max(0, m - off);
  }
  const fromS = pick(t.from, market);
  const s = fromS ? absMonth(fromS) - tl.T0 : 0;
  const abs = tl.T0 + m;
  switch (t.method) {
    case 'growth': {
      const g = pick(t.growth, market) || 0;
      if (m < s) return v;
      if (t.step === 'continuous') return v * Math.pow(1 + g, (m - s) / 12);
      const py = (a: number) => Math.floor((a - (tl.ysm - 1)) / 12);
      return v * Math.pow(1 + g, py(abs) - py(tl.T0 + s));
    }
    case 'target': {
      const to = pick(t.to, market);
      if (to == null || m < s) return v;
      const by = pick(t.by, market);
      const e = by ? endMonth(by) - tl.T0 : s + (pick(t.months, market) || 36);
      if (m >= e) return to;
      return v + (to - v) * (PATH_CURVES[t.curve || 's'] || PATH_CURVES.s)((m - s) / Math.max(1, e - s));
    }
    case 'diffusion': {
      // monthly average of the workbook's Diffusion curve, moving from the base value to the peak
      const to = pick(t.to, market);
      if (to == null || m < s) return v;
      const mo = pick(t.months, market) ?? 24, sp = (pick(t.speed, market) as DiffusionSpeed) || 'slow';
      // time to peak in years exactly as the workbook converts it: (months − 1) / 15 (24 months → 1.533 years)
      return v + (to - v) * diffusion(DIFFUSION_TYPE[sp] ?? 1, (m - s) / 12, diffusionYears(mo), 1 / 12);
    }
    case 'points':
    case 'steps': {
      const P = t.points && (t.points[market] || t.points.all);
      if (!P) return v;
      const pts = Object.keys(P).filter(k => P[k] != null && Number.isFinite(+P[k]))
        .map(k => [endMonthFor(t.method, k) - tl.T0, +P[k]] as [number, number]).sort((x, y) => x[0] - y[0]);
      if (!pts.length) return v;
      if (t.method === 'steps') {
        let val = v;
        for (const [pm, pv] of pts) if (m >= pm) val = pv;
        return val;
      }
      const all: [number, number][] = [[s, v], ...pts.filter(p => p[0] > s)];
      if (m <= all[0][0]) return v;
      for (let i = 1; i < all.length; i++) if (m <= all[i][0]) {
        const [m0, v0] = all[i - 1], [m1, v1] = all[i];
        return v0 + (v1 - v0) * (m - m0) / (m1 - m0);
      }
      return all[all.length - 1][1];
    }
    case 'monthly': {
      const arr = t.series && (t.series[market] || t.series.all);
      if (!arr || !arr.length) return v;
      const i = Math.min(arr.length - 1, Math.max(0, m));
      return Number.isFinite(arr[i]) ? arr[i] : v;
    }
  }
  return v;
}
/** steps start at the first month of the key (a year key starts in January); points land at the end (a year key = December). */
const endMonthFor = (method: string, key: string) => (method === 'steps' ? absMonth(key) : endMonth(key));

export function eventFraction(ev: ForecastEvent, m: number, T0: number): number {
  const s = absMonth(ev.date) - T0;
  if (m < s) return 0;
  const off = m - s;
  if (ev.shape === 'ramp') return Math.min(1, (off + 1) / (ev.rampMonths || 12));
  if (ev.shape === 'pulse') return off < (ev.pulseMonths || 6) ? 1 : 0;
  return 1;
}

/** Evaluates every assumption as a monthly series per market under one scenario. Series are computed once and cached. */
export class DriverBook {
  readonly tl: Timeline;
  readonly scenario: Scenario;
  private cache = new Map<string, Float64Array>();
  private dcache = new Map<string, number | null>();
  private mult: Record<string, number>;
  private events: ForecastEvent[];

  constructor(readonly model: Model, readonly opts: RunOptions = {}) {
    this.tl = timelineOf(model);
    const sid = opts.scenarioId || 'base';
    this.scenario = model.scenarios.find(s => s.id === sid) || model.scenarios[0] || { id: 'base', name: 'Base' };
    this.mult = {};
    const sm = this.scenario.multipliers || {}, om = opts.multipliers || {};
    for (const k of new Set([...Object.keys(sm), ...Object.keys(om)])) this.mult[k] = (sm[k] ?? 1) * (om[k] ?? 1);
    this.events = model.events.filter(ev => this.eventOn(ev));
  }

  eventOn(ev: ForecastEvent): boolean {
    let on = ev.enabled !== false;
    const se = this.scenario.events;
    if (se && se[ev.id] !== undefined) on = se[ev.id];
    if (this.opts.eventsOn && this.opts.eventsOn[ev.id] !== undefined) on = this.opts.eventsOn[ev.id];
    if (on && ev.scenarios && ev.scenarios.length && !ev.scenarios.includes(this.scenario.id)) on = false;
    return on;
  }
  activeEvents(): ForecastEvent[] { return this.events; }

  driver(id: string): Driver {
    const d = this.model.drivers[id];
    if (!d) throw new Error(`Unknown driver "${id}"`);
    return d;
  }
  private rawValue(d: Driver, market: string): number | string | null | undefined {
    const ov = this.scenario.overrides && this.scenario.overrides[d.id];
    if (ov && ov.value !== undefined) { const v = pick(ov.value, market); if (v !== undefined) return v; }
    return pick(d.value, market);
  }
  private pathOf(d: Driver): TimePath | undefined {
    const ov = this.scenario.overrides && this.scenario.overrides[d.id];
    return ov && ov.path ? ov.path : d.path;
  }

  /** Launch-type date as a month index relative to the timeline start, or null when not applicable in this market. */
  date(id: string, market: string): number | null {
    const key = id + '|' + market;
    if (this.dcache.has(key)) return this.dcache.get(key)!;
    const d = this.driver(id), v = this.rawValue(d, market);
    let out: number | null = null;
    if (isDateStr(v)) {
      out = absMonth(v) - this.tl.T0;
      if (d.tags && d.tags.includes('launch')) out += this.scenario.launchShiftMonths || 0;
    } else if (typeof v === 'number' && Number.isFinite(v)) out = v; // a numeric date is a month index
    this.dcache.set(key, out);
    return out;
  }

  /** Monthly series of a numeric driver in one market, including path, scenario, sensitivity multipliers and events. */
  series(id: string, market: string): Float64Array {
    const key = id + '|' + market;
    const hit = this.cache.get(key);
    if (hit) return hit;
    const d = this.driver(id), { M } = this.tl, out = new Float64Array(M);
    const raw = this.rawValue(d, market);
    const base = typeof raw === 'number' ? raw : raw == null || raw === '' ? null : Number(raw);
    if (base == null || !Number.isFinite(base)) { this.cache.set(key, out); return out; }
    const path = this.pathOf(d), mult = this.mult[id] ?? 1;
    const evs = this.events.filter(ev => ev.effect !== 'stockShock'
      && (ev.target.driver === id || (ev.target.tag && d.tags && d.tags.includes(ev.target.tag)))
      && (!ev.markets || !ev.markets.length || ev.markets.includes(market)));
    const shift = d.tags && d.tags.includes('t2p') ? (this.scenario.t2pShiftYears || 0) : 0;
    const isRate = d.kind === 'rate';
    for (let m = 0; m < M; m++) {
      let v = pathAt(path, base, market, m, this.tl) * mult;
      if (evs.length) {
        let f = 1;
        for (const ev of evs) if (ev.effect === 'multiply') { const fr = eventFraction(ev, m, this.tl.T0); if (fr) f *= 1 + ev.magnitude * fr; }
        v *= f;
        for (const ev of evs) if (ev.effect === 'add') v += ev.magnitude * eventFraction(ev, m, this.tl.T0);
        for (const ev of evs) if (ev.effect === 'set') { const fr = eventFraction(ev, m, this.tl.T0); if (fr) v = v + (ev.magnitude - v) * fr; }
      }
      v += shift;
      out[m] = isRate ? clamp(v, 0, 1) : v;
    }
    this.cache.set(key, out);
    return out;
  }
  at(id: string, market: string, m: number): number { return this.series(id, market)[m]; }
}
