/* Calculation trace: how each step's number is made, as a formula in words and as the numbers for one period.
 *
 * Everything here is read-only and deterministic: it re-derives each step from the same assumptions the engine uses, so a
 * forecaster (or an auditor) can follow any number back to the inputs that produced it. `calcSpec` lists the formula of every
 * step and revenue line (exported with the workbook); `traceNode` and `traceRevenue` show the arithmetic for one period. */
import type { Factor, FlowNode, Model, RunResult, Adjustment } from './types.ts';

/** A scale factor as people write it: × 1,000,000 or ÷ 1,200,000 (for 8.33e-7), never in e-notation. */
export function scaleText(x: number): string {
  const f = (v: number) => (Math.abs(v - Math.round(v)) < 1e-6 * Math.max(1, Math.abs(v)) ? Math.round(v).toLocaleString('en-US') : +v.toPrecision(6) + '');
  if (Math.abs(x) >= 1) return ` × ${f(x)}`;
  const inv = 1 / x; return Math.abs(inv - Math.round(inv)) < 1e-6 * Math.abs(inv) ? ` ÷ ${f(inv)}` : ` × ${+x.toPrecision(6)}`;
}
import { DriverBook } from './drivers.ts';
import { walkNodes, periodsOf } from './run.ts';
import { absMonth, clamp, uptake } from './util.ts';

export type TraceUnit = 'count' | 'rate' | 'factor' | 'money' | 'months' | 'driver';
export interface TraceLine { label: string; value: number | null; unit: TraceUnit; op: '' | '×' | '÷' | '+' | '−' | '='; driver?: string; node?: string; note?: string }
export interface Trace { id: string; label: string; formula: string; lines: TraceLine[]; value: number; measure: 'level' | 'flow'; notes: string[]; adjusted: Adjustment[]; check?: { ok: boolean; text: string } }
/** A reporting period (index into result.periods) or a single month (index into result.months). */
export interface At { kind: 'year' | 'month'; index: number }
export interface SpecRow { id: string; label: string; stage?: string; formula: string; drivers: string[]; kind: 'step' | 'revenue' }

const L = (m: Model, id?: string) => (id ? m.drivers[id]?.label || id : '?');

/* ------------------------------------------------------------------------------------------- formulas in words */
function factorText(m: Model, f: Factor): string {
  let t = f.invert ? `1 ÷ ${L(m, f.driver)}` : L(m, f.driver);
  if (f.uptake) t += ` × uptake curve (${f.uptake.curve || 's'}, from ${L(m, f.uptake.launch)}, ${L(m, f.uptake.t2p)} to peak)`;
  if (f.ramp) t += ` ramped in over ${typeof f.ramp.months === 'number' ? f.ramp.months + ' months' : L(m, f.ramp.months)} after ${L(m, f.ramp.launch)}${f.ramp.from ? ` from ${L(m, f.ramp.from)}` : ''}`;
  if (f.max != null) t = `min(${t}, ${f.max})`;
  return f.uptake || f.ramp || f.max != null ? `(${t})` : t;
}
export function factorsText(m: Model, fs: Factor[] | undefined): string { return (fs || []).map(f => factorText(m, f)).join(' × ') || '1'; }

function inputText(m: Model, n: FlowNode, parent: FlowNode | null): string {
  if (!parent) return '';
  if (parent.type !== 'split') return parent.label;
  return `${parent.label} × ${n.shareDriver ? L(m, n.shareDriver) : 'the share the other branches leave'}`;
}

/** The formula of one step in words, e.g. "Diagnosed = Prevalent patients × Diagnosis rate". */
export function nodeFormula(m: Model, n: FlowNode, parent: FlowNode | null): string {
  const inp = inputText(m, n, parent), sc = (x?: number) => (x == null || x === 1 ? '' : scaleText(x));
  switch (n.type) {
    case 'population': return n.mode === 'annual'
      ? `${n.label} per month = ${L(m, n.driver)}${sc(n.scale)} × ${n.shape ? 'the month\'s phasing weight' : '1/12'}`
      : `${n.label} = ${L(m, n.driver)}${sc(n.scale)}`;
    case 'multiply': return `${n.label} = ${inp || '0'} × ${factorsText(m, n.factors)}${sc(n.scale)}${n.min != null || n.max != null ? ` (rate held between ${n.min ?? 0} and ${n.max ?? '∞'})` : ''}${n.round ? ', rounded to whole numbers' : ''}`;
    case 'split': return `${n.label} = ${inp || '0'}, shared out among its ${n.children?.length || 0} branches`;
    case 'persistence': return n.survival && n.survival.length
      ? `${n.label}(t) = Σ over past months k of ${inp}(t − k) × share still on therapy after k months (survival curve)`
      : `${n.label}(t) = ${n.label}(t − 1) × ½^(1 ÷ ${L(m, n.duration)}) + ${inp}(t)   [half of patients stop after the median months]`;
    case 'depletion': return `${n.label}(t) = remaining pool(t) × ${factorsText(m, n.hazard)}${n.share && n.share.length ? ` × ${factorsText(m, n.share)}` : ''}${n.capacity && n.capacity.length ? `, capped at ${factorsText(m, n.capacity)}` : ''}; remaining pool = ${inp}${n.inflowRate ? ` + new eligible (${L(m, n.inflowRate)})` : ''} − already treated; from ${L(m, n.launch)}`;
    case 'coverageGap': return `${n.label}(t) = season gap × ${L(m, n.capture)} × phasing(month); gap = ${inp} × ${factorsText(m, n.ceiling)} − already protected; protected stock leaves at ${L(m, n.exitRate)} a year`;
    case 'schedule': return `${n.label}(t) = Σ cohorts of ${inp} started at t − age × share on each schedule (${n.variants.map(v => `${v.label}: ${v.doses.length} doses`).join('; ')}) × retention to each dose`;
    case 'delay': return `${n.label}(t) = ${inp}(t − ${typeof n.months === 'number' ? n.months : L(m, n.months)} months)`;
  }
  return (n as FlowNode).label;
}

/** Drivers a step reads, in the order they appear in its formula. */
export function nodeDrivers(n: FlowNode): string[] {
  const out: string[] = [];
  const add = (id?: string) => { if (id && !out.includes(id)) out.push(id); };
  const F = (fs?: Factor[]) => (fs || []).forEach(f => { add(f.driver); if (f.uptake) { add(f.uptake.launch); add(f.uptake.t2p); } if (f.ramp) { add(f.ramp.launch); add(f.ramp.from); if (typeof f.ramp.months === 'string') add(f.ramp.months); } });
  add(n.shareDriver);
  switch (n.type) {
    case 'population': add(n.driver); break;
    case 'multiply': F(n.factors); break;
    case 'persistence': add(n.duration); break;
    case 'depletion': add(n.launch); add(n.inflowRate); F(n.hazard); F(n.share); F(n.capacity); break;
    case 'coverageGap': add(n.launch); F(n.ceiling); add(n.exitRate); add(n.entryRate); F(n.entryFactors); add(n.capture); add(n.firstSeasonCapture); add(n.initialCoverage); if (n.recommendation) { add(n.recommendation.start); add(n.recommendation.full); add(n.recommendation.partial); } break;
    case 'schedule': add(n.lateShare); n.variants.forEach(v => { add(v.share); v.doses.forEach(d => { add(d.retention); add(d.eligibility); }); }); break;
    case 'delay': if (typeof n.months === 'string') add(n.months); break;
  }
  return out;
}

export const priced = (m: Model) => { const out: FlowNode[] = []; walkNodes(m, n => { if (!(n.children && n.children.length) && n.revenue) out.push(n); }); return out; };
export const gtnIds = (n: FlowNode) => n.revenue ? [n.revenue.gtn, ...(n.revenue.gtnItems || [])].filter((x): x is string => !!x) : [];

/** Every step and revenue line with its formula: the model's calculation specification, deterministic for a given model. */
export function calcSpec(m: Model): SpecRow[] {
  const rows: SpecRow[] = [], stage: Record<string, string | undefined> = {};
  walkNodes(m, (n, p) => {
    stage[n.id] = n.stage || (p ? stage[p.id] : undefined);
    rows.push({ id: n.id, label: n.label, stage: stage[n.id], formula: nodeFormula(m, n, p), drivers: nodeDrivers(n), kind: 'step' });
  });
  const leaves = priced(m);
  if (leaves.length) {
    rows.push({ id: '@units', label: 'Units sold', stage: 'Revenue', formula: `Units sold = ${leaves.map(l => l.label).join(' + ')}${m.supply?.enabled && m.supply.recognition === 'sellIn' ? ' (shipped: demand + change in channel stock, grossed up for returns)' : ''}`, drivers: [], kind: 'revenue' });
    for (const l of leaves) {
      const r = l.revenue!;
      rows.push({ id: '@gross:' + l.id, label: `Gross sales · ${l.label}`, stage: 'Revenue', formula: `Gross sales = ${l.label} units × ${L(m, r.price)}${r.escalation ? ` × (1 + ${L(m, r.escalation)})^(whole years since ${L(m, r.escalationLaunch)})` : ''}`, drivers: [r.price, r.escalation, r.escalationLaunch].filter((x): x is string => !!x), kind: 'revenue' });
      const g = gtnIds(l);
      rows.push({ id: '@gtn:' + l.id, label: `Gross-to-net · ${l.label}`, stage: 'Revenue', formula: g.length ? `Gross-to-net = gross sales × (${g.map(id => L(m, id)).join(' + ')})` : 'Gross-to-net = 0 (no deduction set)', drivers: g, kind: 'revenue' });
    }
    rows.push({ id: '@net', label: 'Net sales', stage: 'Revenue', formula: `Net sales = gross sales − gross-to-net${m.supply?.enabled ? ' − returns credit' : ''}`, drivers: [], kind: 'revenue' });
    if (m.supply?.enabled) rows.push({ id: '@exf', label: 'Ex-factory units', stage: 'Revenue', formula: `Ex-factory units = demand units + change in channel stock (${L(m, m.supply.inventoryWeeks)} of cover)${m.supply.returnsRate ? `, grossed up by ${L(m, m.supply.returnsRate)} returns` : ''}`, drivers: [m.supply.inventoryWeeks, m.supply.returnsRate, m.supply.returnsCredit].filter((x): x is string => !!x), kind: 'revenue' });
  }
  return rows;
}

/* ------------------------------------------------------------------------------------------- numbers for a period */
function rangeOf(result: RunResult, at: At): [number, number] {
  if (at.kind === 'month') return [at.index, at.index];
  const p = result.periods[at.index]; return p ? [p.startMonth, p.endMonth] : [0, -1];
}
const agg = (s: ArrayLike<number> | undefined, a: number, b: number, level: boolean) => { if (!s) return 0; let t = 0; for (let m = a; m <= b; m++) t += s[m] || 0; return level && b >= a ? t / (b - a + 1) : t; };
const avg = (s: ArrayLike<number>, a: number, b: number) => agg(s, a, b, true);

/** One factor's monthly values, exactly as the engine evaluates it. */
export function factorSeries(book: DriverBook, f: Factor, g: string): Float64Array {
  const M = book.tl.M, base = book.series(f.driver, g), out = new Float64Array(M);
  for (let m = 0; m < M; m++) out[m] = f.invert ? (base[m] ? 1 / base[m] : 0) : base[m];
  if (f.uptake) {
    const Lm = book.date(f.uptake.launch, g), t2p = book.series(f.uptake.t2p, g);
    for (let m = 0; m < M; m++) out[m] *= Lm == null || m < Lm ? 0 : uptake(f.uptake.curve || 's', (m - Lm + 1) / 12, t2p[m], f.uptake.points);
  }
  if (f.ramp) {
    const Lm = book.date(f.ramp.launch, g), from = f.ramp.from ? book.series(f.ramp.from, g) : null;
    const mo = typeof f.ramp.months === 'number' ? null : book.series(f.ramp.months, g), off = f.ramp.offset || 0;
    for (let m = 0; m < M; m++) {
      if (Lm == null || m < Lm) { out[m] = 0; continue; }
      const k = Math.max(1, mo ? mo[m] : (f.ramp.months as number)), st = from ? from[m] : 0;
      out[m] = st + (out[m] - st) * clamp((m - Lm + off) / k, 0, 1);
    }
  }
  if (f.max != null) for (let m = 0; m < M; m++) if (out[m] > f.max) out[m] = f.max;
  return out;
}

function locate(m: Model, id: string): { n: FlowNode; parent: FlowNode | null } | null {
  let hit: { n: FlowNode; parent: FlowNode | null } | null = null;
  walkNodes(m, (n, p) => { if (!hit && n.id === id) hit = { n, parent: p }; });
  return hit;
}

/** The share of its split parent a branch takes each month (explicit driver, or an equal part of what the others leave). */
function shareSeries(book: DriverBook, parent: FlowNode, n: FlowNode, g: string): Float64Array {
  const M = book.tl.M, kids = parent.children || [];
  if (n.shareDriver) { const s = book.series(n.shareDriver, g), o = new Float64Array(M); for (let m = 0; m < M; m++) o[m] = clamp(s[m], 0, 1); return o; }
  const ex = kids.filter(c => c.shareDriver).map(c => book.series(c.shareDriver!, g)), nRes = kids.filter(c => !c.shareDriver).length || 1, o = new Float64Array(M);
  for (let m = 0; m < M; m++) { let s = 0; for (const e of ex) s += clamp(e[m], 0, 1); o[m] = Math.max(0, 1 - s) / nRes; }
  return o;
}

/** The arithmetic of one step for one period. With `calculated` (a run without adjustments) it also shows what a manual adjustment replaced. */
export function traceNode(model: Model, result: RunResult, id: string, market: string, at: At, calculated?: RunResult): Trace | null {
  const loc = locate(model, id); if (!loc) return null;
  const { n, parent } = loc, meta = result.nodeMeta[id];
  const level = meta?.measure === 'level', [a, b] = rangeOf(result, at);
  const book = new DriverBook(model, { scenarioId: result.scenarioId });
  const mk = market === 'ALL' ? result.markets : [market];
  const one = mk.length === 1 ? mk[0] : null;
  const outOf = (r: RunResult, g: string) => agg(r.nodes[id]?.[g], a, b, level);
  const value = mk.reduce((s, g) => s + outOf(result, g), 0);
  const tr: Trace = { id, label: n.label, formula: nodeFormula(model, n, parent), lines: [], value, measure: level ? 'level' : 'flow', notes: [], adjusted: [] };
  const inLevel = parent ? result.nodeMeta[parent.id]?.measure === 'level' : false;
  const inputSeries = (g: string): Float64Array | null => {
    if (!parent) return null;
    const p = result.nodes[parent.id]?.[g]; if (!p) return null;
    const o = Float64Array.from(p);
    if (parent.type === 'split') { const s = shareSeries(book, parent, n, g); for (let m = 0; m < o.length; m++) o[m] *= s[m]; }
    return o;
  };
  const push = (l: TraceLine) => tr.lines.push(l);

  if (!one) {
    // every market: show the step market by market; assumptions differ by market, so pick one to see them
    for (const g of mk) {
      const inp = inputSeries(g), iv = inp ? agg(inp, a, b, inLevel) : null, ov = outOf(result, g);
      push({ label: `${g}${iv != null ? ` · from ${num(iv)}` : ''}`, value: ov, unit: 'count', op: '', note: iv ? `effective rate ${(ov / iv * 100).toFixed(2)}%` : undefined });
    }
    push({ label: `${n.label}, all markets`, value, unit: 'count', op: '=' });
    tr.notes.push('Pick one market to see each assumption behind this step.');
  } else {
    const g = one, inp = inputSeries(g), single = a === b;
    const inVal = inp ? agg(inp, a, b, inLevel) : null;
    const drv = (id2: string, label?: string, op: TraceLine['op'] = '×') => push({ label: label || L(model, id2), value: avg(book.series(id2, g), a, b), unit: 'driver', op, driver: id2 });
    if (parent && inp) push({ label: parent.type === 'split' ? `${parent.label} × ${n.shareDriver ? L(model, n.shareDriver) : 'remaining share'}` : parent.label, value: inVal, unit: 'count', op: '', node: parent.id });
    switch (n.type) {
      case 'population': {
        drv(n.driver, undefined, '');
        if ((n.scale ?? 1) !== 1) push({ label: 'Scale', value: n.scale!, unit: 'factor', op: '×' });
        if (n.mode === 'annual') push({ label: n.shape ? 'Monthly phasing weights (summed over the period)' : 'Spread evenly: 1/12 a month', value: n.shape ? (() => { let s = 0; for (let m = a; m <= b; m++) s += n.shape![(absMonth(result.months[m])) % 12] ?? 0; return s; })() : (b - a + 1) / 12, unit: 'factor', op: '×' });
        break;
      }
      case 'multiply': {
        for (const f of n.factors) {
          const s = factorSeries(book, f, g), d = model.drivers[f.driver];
          push({ label: factorText(model, f), value: avg(s, a, b), unit: f.uptake || f.ramp || f.invert ? 'factor' : 'driver', op: '×', driver: f.driver, note: f.uptake || f.ramp ? `${d ? L(model, f.driver) : f.driver} at full value: ${fmtRaw(avg(book.series(f.driver, g), a, b))}` : undefined });
        }
        if ((n.scale ?? 1) !== 1) push({ label: 'Constant', value: n.scale!, unit: 'factor', op: '×' });
        if (!single && inVal) push({ label: 'Effective rate this period (output ÷ input)', value: value / inVal, unit: 'rate', op: '', note: 'Each month is multiplied on its own and the months are then added up, so the period rate is the ratio of the totals.' });
        break;
      }
      case 'split': push({ label: 'Passed on to the branches', value: 1, unit: 'factor', op: '×' }); break;
      case 'persistence': {
        const o = result.nodes[id][g];
        push({ label: 'Starting the period on therapy', value: a > 0 ? o[a - 1] : 0, unit: 'count', op: '' });
        if (inp) push({ label: `New starts (${parent?.label})`, value: agg(inp, a, b, false), unit: 'count', op: '+' });
        if (n.duration) { const dur = avg(book.series(n.duration, g), a, b); push({ label: L(model, n.duration), value: dur, unit: 'driver', op: '', driver: n.duration }); push({ label: 'Still on therapy after each month: ½^(1 ÷ median)', value: Math.exp(-Math.LN2 / Math.max(0.5, dur)), unit: 'rate', op: '' }); }
        else push({ label: 'Survival curve (share still on therapy after k months)', value: null, unit: 'rate', op: '', note: (n.survival || []).slice(0, 8).join(', ') + ((n.survival || []).length > 8 ? '…' : '') });
        push({ label: 'On therapy at the end of the period', value: o[b], unit: 'count', op: '' });
        if (!single) tr.notes.push('A stock is reported as its average over the months of the period.');
        break;
      }
      case 'delay': push({ label: `Shifted by ${typeof n.months === 'number' ? n.months : L(model, n.months)} months`, value: null, unit: 'months', op: '' }); break;
      default: {
        for (const d of nodeDrivers(n).filter(x => model.drivers[x]?.kind !== 'date').slice(0, 8)) drv(d, undefined, '');
        tr.notes.push('This block carries state from month to month (a pool, a season or dose cohorts), so its output is not a single product of the numbers above; the formula shows how each month is built.');
      }
    }
    push({ label: n.label + (level && !single ? ' (average)' : ''), value, unit: 'count', op: '=' });
    // exact identity for a single month of a plain rate step
    if (n.type === 'multiply' && single && inp) {
      const r = n.factors.reduce((p, f) => p * factorSeries(book, f, g)[a], 1) * (n.scale ?? 1);
      const rr = n.min != null && r < n.min ? n.min : n.max != null && r > n.max ? n.max : r;
      const calc = inp[a] * rr, ok = Math.abs(calc - value) <= 1e-6 * Math.max(1, Math.abs(value));
      tr.check = { ok, text: ok ? 'Input × each assumption reproduces this value exactly.' : `Input × assumptions gives ${num(calc)}; the step shows ${num(value)} (actuals or an adjustment replace it).` };
    }
  }
  // actuals and manual adjustments in range
  const months = new Set(result.months.slice(a, b + 1)), yr = at.kind === 'year' ? result.periods[at.index]?.year : null;
  for (const adj of model.adjustments || []) if (adj.node === id && mk.includes(adj.market) && (months.has(adj.period) || String(yr) === adj.period || (adj.period.length === 4 && [...months].some(x => periodYearOf(result, x) === Number(adj.period))))) tr.adjusted.push(adj);
  if (tr.adjusted.length) {
    const before = calculated ? mk.reduce((s, g) => s + outOf(calculated, g), 0) : null;
    tr.notes.unshift(`Manually adjusted${before != null ? `: the model calculates ${num(before)}, the adjusted value is ${num(value)}` : ''}. Steps below use the adjusted value.`);
  }
  const act = model.actuals?.nodes?.[id];
  if (act && mk.some(g => act[g] && [...months].some(x => act[g][x] != null))) tr.notes.unshift('Includes actuals for months up to ' + model.actuals!.boundary + '.');
  return tr;
}
function periodYearOf(result: RunResult, month: string) { const i = result.months.indexOf(month); const p = result.periods.find(x => i >= x.startMonth && i <= x.endMonth); return p ? p.year : null; }

export type RevenueRow = 'units' | 'gross' | 'gtn' | 'net' | 'exf';
/** The arithmetic of a revenue line for one period: per priced stream, then the total. */
export function traceRevenue(model: Model, result: RunResult, row: RevenueRow, market: string, at: At): Trace {
  const [a, b] = rangeOf(result, at), mk = market === 'ALL' ? result.markets : [market];
  const leaves = priced(model), book = new DriverBook(model, { scenarioId: result.scenarioId });
  const S = (leaf: string, k: 'units' | 'gross' | 'gtn' | 'net') => mk.reduce((s, g) => s + agg(result.streams[leaf]?.[g]?.[k], a, b, false), 0);
  const tot = (k: 'volume' | 'gross' | 'gtn' | 'returns' | 'net' | 'demand' | 'shipments') => mk.reduce((s, g) => s + agg(result.byMarket[g]?.[k], a, b, false), 0);
  const spec = calcSpec(model);
  const tr: Trace = { id: '@' + row, label: '', formula: '', lines: [], value: 0, measure: 'flow', notes: [], adjusted: [] };
  const push = (l: TraceLine) => tr.lines.push(l);
  switch (row) {
    case 'units':
      tr.label = 'Units sold'; tr.formula = spec.find(r => r.id === '@units')?.formula || 'Units sold = Σ priced ends';
      leaves.forEach((l, i) => push({ label: l.label, value: S(l.id, 'units'), unit: 'count', op: i ? '+' : '', node: l.id }));
      tr.value = leaves.reduce((s, l) => s + S(l.id, 'units'), 0); push({ label: 'Units sold', value: tr.value, unit: 'count', op: '=' });
      break;
    case 'gross':
      tr.label = 'Gross sales'; tr.formula = 'Gross sales = Σ units × price per unit (list price / WAC, with yearly price changes)';
      for (const l of leaves) { const u = S(l.id, 'units'), gr = S(l.id, 'gross'); push({ label: `${l.label}: ${num(u)} units × ${L(model, l.revenue!.price)}`, value: gr, unit: 'money', op: '+', driver: l.revenue!.price, note: u ? `average price ${fmtRaw(gr / u)} per unit` : undefined }); }
      tr.value = tot('gross'); push({ label: 'Gross sales', value: tr.value, unit: 'money', op: '=' });
      break;
    case 'gtn': {
      tr.label = 'Gross-to-net'; tr.formula = 'Gross-to-net = Σ gross sales × each deduction (% of gross)';
      for (const l of leaves) for (const id of gtnIds(l)) {
        const gr = mk.reduce((s, g) => { const st = result.streams[l.id]?.[g]; if (!st) return s; const d = book.series(id, g); let t = 0; for (let m = a; m <= b; m++) t += st.gross[m] * d[m]; return s + t; }, 0);
        push({ label: `${L(model, id)}${leaves.length > 1 ? ` · ${l.label}` : ''}`, value: gr, unit: 'money', op: '+', driver: id, note: `${((S(l.id, 'gross') ? gr / S(l.id, 'gross') : 0) * 100).toFixed(1)}% of gross` });
      }
      tr.value = tot('gtn'); push({ label: 'Gross-to-net', value: tr.value, unit: 'money', op: '=', note: tot('gross') ? `${(tr.value / tot('gross') * 100).toFixed(1)}% of gross` : undefined });
      if (tr.lines.length > 1 && tr.lines.reduce((s, x) => s + (x.op === '+' ? x.value || 0 : 0), 0) > 0) tr.notes.push('Deductions above 95% of gross in a month are capped at 95%.');
      break;
    }
    case 'net': {
      tr.label = 'Net sales'; tr.formula = spec.find(r => r.id === '@net')?.formula || 'Net sales = gross − gross-to-net';
      push({ label: 'Gross sales', value: tot('gross'), unit: 'money', op: '' });
      push({ label: 'Gross-to-net', value: tot('gtn'), unit: 'money', op: '−' });
      if (model.supply?.enabled) push({ label: 'Returns credit', value: tot('returns'), unit: 'money', op: '−' });
      tr.value = tot('net'); push({ label: 'Net sales', value: tr.value, unit: 'money', op: '=' });
      const ok = Math.abs(tot('gross') - tot('gtn') - tot('returns') - tr.value) < 1e-3 * Math.max(1, Math.abs(tr.value));
      tr.check = { ok, text: ok ? 'Gross − gross-to-net − returns reproduces net exactly.' : 'Net differs from gross − deductions (net actuals replace it).' };
      if (model.actuals?.net) tr.notes.push(`Net actuals replace the forecast up to ${model.actuals.boundary}.`);
      break;
    }
    case 'exf':
      tr.label = 'Ex-factory units'; tr.formula = spec.find(r => r.id === '@exf')?.formula || 'Ex-factory = demand + change in channel stock';
      push({ label: 'Demand (units patients use)', value: tot('demand'), unit: 'count', op: '' });
      push({ label: 'Change in channel stock and returns', value: tot('shipments') - tot('demand'), unit: 'count', op: '+' });
      tr.value = tot('shipments'); push({ label: 'Ex-factory units', value: tr.value, unit: 'count', op: '=' });
      break;
  }
  return tr;
}

function num(v: number): string { const x = Math.abs(v); return x >= 1e6 ? (v / 1e6).toFixed(2) + 'M' : x >= 1e4 ? (v / 1e3).toFixed(1) + 'K' : v.toLocaleString('en-US', { maximumFractionDigits: x < 10 ? 3 : 0 }); }
function fmtRaw(v: number): string { return Math.abs(v) < 1 ? v.toPrecision(3) : num(v); }
export { periodsOf };
