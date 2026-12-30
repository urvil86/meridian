import type {
  Adjustment, AnnualRow, Check, CoverageGapNode, DepletionNode, Factor, FlowNode, Kpis, Model, NodeMeta, PersistenceNode,
  RunOptions, RunResult, ScheduleNode, Series
} from './types.ts';
import { DriverBook, timelineOf, type Timeline } from './drivers.ts';
import { absMonth, canonical, clamp, hash, uptake } from './util.ts';

const LN2 = Math.LN2;

interface Leaf { node: FlowNode; root: string; ptrs: number; channel: string | null; out: Float64Array }
interface MarketState {
  leaves: Leaf[];
  nodes: Map<string, Float64Array>;
  aux: Map<string, { starts: Float64Array; exits: Float64Array }>;
  actual: boolean[];
  splitIssues: string[];
}

/** Measure of each node's output: levels are stocks (averaged per year), flows are monthly quantities (summed per year). */
function measureOf(n: FlowNode, input: 'level' | 'flow'): 'level' | 'flow' {
  if (n.measure) return n.measure;
  switch (n.type) {
    case 'population': return n.mode === 'level' ? 'level' : 'flow';
    case 'persistence': return 'level';
    case 'depletion': case 'coverageGap': case 'schedule': return 'flow';
    default: return input;
  }
}

export function walkNodes(model: Model, fn: (n: FlowNode, parent: FlowNode | null, root: FlowNode, depth: number) => void) {
  const rec = (n: FlowNode, p: FlowNode | null, r: FlowNode, d: number) => { fn(n, p, r, d); for (const c of n.children || []) rec(c, n, r, d + 1); };
  for (const r of model.flow.roots) rec(r, null, r, 0);
}

export function periodsOf(tl: Timeline) {
  const { T0, M, ysm } = tl;
  const pIdx = (abs: number) => Math.floor((abs - (ysm - 1)) / 12);
  const p0 = pIdx(T0);
  const periods: { label: string; year: number; startMonth: number; endMonth: number }[] = [];
  const monthPeriod = new Int32Array(M);
  for (let m = 0; m < M; m++) {
    const p = pIdx(T0 + m) - p0;
    monthPeriod[m] = p;
    if (!periods[p]) {
      const startAbs = (pIdx(T0 + m)) * 12 + (ysm - 1), y = Math.floor(startAbs / 12);
      periods[p] = { label: ysm === 1 ? String(y) : `${y}/${String((y + 1) % 100).padStart(2, '0')}`, year: y, startMonth: m, endMonth: m };
    }
    periods[p].endMonth = m;
  }
  return { periods, monthPeriod };
}

export function run(model: Model, opts: RunOptions = {}): RunResult {
  const book = new DriverBook(model, opts);
  const tl = book.tl, { M, T0 } = tl;
  const markets = (opts.markets && opts.markets.length ? model.markets.filter(g => opts.markets!.includes(g.id)) : model.markets).map(g => g.id);
  const useActuals = !!model.actuals && !opts.ignoreActuals;
  const Mb = useActuals ? absMonth(model.actuals!.boundary) - T0 : -1;
  const tau = model.actuals?.decayMonths ?? 9, win = model.actuals?.anchorWindow ?? 3;
  const calMonth = (m: number) => (T0 + m) % 12;
  const factorCache = new Map<string, Float64Array>();
  const shocks = book.activeEvents().filter(e => e.effect === 'stockShock');
  const { periods, monthPeriod } = periodsOf(tl);
  /* manual adjustments by node and market: whole periods first, then single months, each in the order they were made */
  const adjMap = new Map<string, Adjustment[]>();
  if (!opts.ignoreAdjustments) for (const a of model.adjustments || []) {
    if (!Number.isFinite(a.value)) continue;
    const k = a.node + '|' + a.market; if (!adjMap.has(k)) adjMap.set(k, []); adjMap.get(k)!.push(a);
  }
  for (const list of adjMap.values()) list.sort((x, y) => (x.period.length === 4 ? 0 : 1) - (y.period.length === 4 ? 0 : 1));
  let adjustedCells = 0;

  /* ---------------------------------------------------------------- factor series */
  function factorSeries(f: Factor, g: string): Float64Array {
    const key = g + '|' + canonical(f);
    const hit = factorCache.get(key); if (hit) return hit;
    const base = book.series(f.driver, g), out = new Float64Array(M);
    for (let m = 0; m < M; m++) out[m] = f.invert ? (base[m] ? 1 / base[m] : 0) : base[m];
    if (f.uptake) {
      const L = book.date(f.uptake.launch, g), t2p = book.series(f.uptake.t2p, g);
      for (let m = 0; m < M; m++) out[m] *= L == null || m < L ? 0 : uptake(f.uptake.curve || 's', (m - L + 1) / 12, t2p[m], f.uptake.points);
    }
    if (f.ramp) {
      const L = book.date(f.ramp.launch, g), from = f.ramp.from ? book.series(f.ramp.from, g) : null;
      const mo = typeof f.ramp.months === 'number' ? null : book.series(f.ramp.months, g), off = f.ramp.offset || 0;
      for (let m = 0; m < M; m++) {
        if (L == null || m < L) { out[m] = 0; continue; }
        const n = Math.max(1, mo ? mo[m] : (f.ramp.months as number)), st = from ? from[m] : 0;
        out[m] = st + (out[m] - st) * clamp((m - L + off) / n, 0, 1);
      }
    }
    if (f.max != null) for (let m = 0; m < M; m++) if (out[m] > f.max) out[m] = f.max;
    factorCache.set(key, out);
    return out;
  }
  function product(fs: Factor[] | undefined, g: string): Float64Array {
    const out = new Float64Array(M).fill(1);
    for (const f of fs || []) { const s = factorSeries(f, g); for (let m = 0; m < M; m++) out[m] *= s[m]; }
    return out;
  }
  const actualMap = (nodeId: string, g: string) => (useActuals && model.actuals!.nodes && model.actuals!.nodes[nodeId] && model.actuals!.nodes[nodeId][g]) || null;

  /* ---------------------------------------------------------------- stateful blocks */
  function persistence(n: PersistenceNode, inp: Float64Array, g: string, st: MarketState): Float64Array {
    const out = new Float64Array(M), starts = inp, exits = new Float64Array(M);
    const act = actualMap(n.id, g);
    const dot = n.duration ? book.series(n.duration, g) : null;
    if (n.survival && n.survival.length) {
      const S = n.survival;
      for (let m = 0; m < M; m++) {
        let v = 0;
        for (let k = 0; k <= m; k++) { const s = starts[m - k]; if (s) v += s * S[Math.min(k, S.length - 1)]; }
        out[m] = v;
        exits[m] = (m ? out[m - 1] : 0) + starts[m] - v;
      }
      return out;
    }
    let stock = 0;
    for (let m = 0; m < M; m++) {
      const ret = Math.exp(-LN2 / Math.max(0.5, dot ? dot[m] : 12));
      const prev = stock;
      const a = act && m <= Mb ? act[monthKey(m)] : undefined;
      if (a != null) { stock = a; st.actual[m] = true; exits[m] = Math.max(0, prev + starts[m] - stock); }
      else { stock = stock * ret + starts[m]; exits[m] = prev * (1 - ret); }
      out[m] = stock;
    }
    st.aux.set(n.id, { starts, exits });
    return out;
  }
  function depletion(n: DepletionNode, inp: Float64Array, g: string): Float64Array {
    const out = new Float64Array(M), L = book.date(n.launch, g);
    if (L == null) return out;
    const inflow = n.inflowRate ? book.series(n.inflowRate, g) : null;
    const hz = product(n.hazard, g), sh = n.share && n.share.length ? product(n.share, g) : null, cap = n.capacity && n.capacity.length ? product(n.capacity, g) : null;
    let treated = 0, incident = 0;
    for (let m = 0; m < M; m++) {
      if (m < L) continue;
      if (inflow) incident += inp[m] * inflow[m] / 12;
      const remaining = Math.max(0, inp[m] + incident - treated);
      const demand = remaining * hz[m], s = sh ? sh[m] : 1;
      const brand = Math.min(demand * s, cap ? cap[m] : Infinity);
      treated += brand + demand * (1 - s);
      out[m] = brand;
    }
    return out;
  }
  function coverageGap(n: CoverageGapNode, inp: Float64Array, g: string): Float64Array {
    const out = new Float64Array(M), L = book.date(n.launch, g);
    const ceil = product(n.ceiling, g), exit = book.series(n.exitRate, g);
    const entry = n.entryRate ? book.series(n.entryRate, g) : null, ef = product(n.entryFactors, g);
    const cap = book.series(n.capture, g), cap1 = n.firstSeasonCapture ? book.series(n.firstSeasonCapture, g) : cap;
    const rs = n.recommendation ? book.date(n.recommendation.start, g) : null, rf = n.recommendation ? book.date(n.recommendation.full, g) : null;
    const part = n.recommendation ? book.series(n.recommendation.partial, g) : null;
    const nodeShocks = shocks.filter(e => (e.nodes || []).includes(n.id) && (!e.markets || !e.markets.length || e.markets.includes(g)));
    const shockAt = nodeShocks.map(e => absMonth(e.date) - T0);
    let V = n.initialCoverage ? book.series(n.initialCoverage, g)[0] * inp[0] : 0, seasonGap = 0;
    const sm = (n.seasonStartMonth || 1) - 1;
    for (let m = 0; m < M; m++) {
      const month = calMonth(m);
      const recF = !n.recommendation ? 1 : rs == null || m < rs ? 0 : rf != null && m < rf ? part![m] : 1;
      V *= 1 - exit[m] / 12;
      if (entry) V += inp[m] * entry[m] / 12 * ef[m] * (recF > 0 ? 1 : 0);
      nodeShocks.forEach((e, i) => { if (m === shockAt[i]) V *= 1 - e.magnitude; });
      const gap = Math.max(0, inp[m] * ceil[m] * recF - V);
      if (month === sm || m === rs) seasonGap = gap;
      let d = 0;
      if (L != null && m >= L) {
        const c = m < L + 12 ? cap1[m] : cap[m];
        d = Math.min(gap, seasonGap * c * (n.phase[month] ?? 0));
      }
      V += d;
      out[m] = d;
    }
    return out;
  }
  function schedule(n: ScheduleNode, inp: Float64Array, g: string): Float64Array {
    const out = new Float64Array(M);
    const late = n.lateShare ? book.series(n.lateShare, g) : null;
    const explicit = n.variants.map(v => (v.share ? book.series(v.share, g) : null));
    const nRes = explicit.filter(x => !x).length || 1;
    for (let tb = 0; tb < M; tb++) {
      const x = inp[tb]; if (x <= 0) continue;
      const lp = late ? clamp(late[tb], 0, 0.8) : 0, pd = [1 - lp, lp * 0.7, lp * 0.3];
      let exSum = 0; for (const e of explicit) if (e) exSum += clamp(e[tb], 0, 1);
      n.variants.forEach((v, i) => {
        const w = explicit[i] ? clamp(explicit[i]![tb], 0, 1) : Math.max(0, 1 - exSum) / nRes;
        if (w <= 0) return;
        let cum = 1;
        v.doses.forEach((ds, k) => {
          if (k > 0 && ds.retention) cum *= clamp(book.at(ds.retention, g, tb), 0, 1);
          const el = ds.eligibility ? book.at(ds.eligibility, g, tb) : 1;
          for (let d = 0; d < 3; d++) { const t = tb + ds.ageMonths + d; if (t < M) out[t] += x * w * cum * pd[d] * el; }
        });
      });
    }
    return out;
  }
  const monthKey = (m: number) => tl.months[m];

  /* ---------------------------------------------------------------- walk the flow per market */
  const MS: Record<string, MarketState> = {};
  const meta: Record<string, NodeMeta> = {};
  for (const g of markets) {
    const st: MarketState = { leaves: [], nodes: new Map(), aux: new Map(), actual: new Array(M).fill(false), splitIssues: [] };
    MS[g] = st;
    const walk = (n: FlowNode, inp: Float64Array, inMeasure: 'level' | 'flow', parent: FlowNode | null, root: FlowNode, depth: number, channel: string | null) => {
      let o: Float64Array;
      switch (n.type) {
        case 'population': {
          const base = book.series(n.driver, g), sc = n.scale ?? 1;
          o = new Float64Array(M);
          for (let m = 0; m < M; m++) o[m] = base[m] * sc * (n.mode === 'annual' ? (n.shape ? n.shape[calMonth(m)] ?? 0 : 1 / 12) : 1);
          break;
        }
        case 'multiply': {
          const r = product(n.factors, g), sc = n.scale ?? 1;
          o = new Float64Array(M);
          for (let m = 0; m < M; m++) {
            let rate = r[m] * sc;
            if (n.min != null && rate < n.min) rate = n.min;
            if (n.max != null && rate > n.max) rate = n.max;
            o[m] = n.round ? Math.round(inp[m] * rate) : inp[m] * rate;
          }
          break;
        }
        case 'persistence': o = persistence(n, inp, g, st); break;
        case 'depletion': o = depletion(n, inp, g); break;
        case 'coverageGap': o = coverageGap(n, inp, g); break;
        case 'schedule': o = schedule(n, inp, g); break;
        case 'delay': {
          const k = Math.max(0, Math.round(typeof n.months === 'number' ? n.months : book.at(n.months, g, 0)));
          o = new Float64Array(M); for (let m = k; m < M; m++) o[m] = inp[m - k];
          break;
        }
        default: o = Float64Array.from(inp);
      }
      /* actuals replace the output up to the boundary, then re-anchor the plan by actual ÷ model */
      const act = n.type !== 'persistence' ? actualMap(n.id, g) : null;
      if (act) {
        const plan = Float64Array.from(o);
        let sa = 0, sp = 0;
        for (let m = 0; m <= Math.min(Mb, M - 1); m++) {
          const a = act[monthKey(m)];
          if (a == null) continue;
          o[m] = a; st.actual[m] = true;
          if (m > Mb - win) { sa += a; sp += plan[m]; }
        }
        const r = sp > 0 ? sa / sp : 1;
        if (!opts.ignoreAnchoring) for (let m = Mb + 1; m < M; m++) o[m] = plan[m] * (1 + (r - 1) * Math.exp(-(m - Mb) / tau));
      }
      const measure = measureOf(n, inMeasure);
      /* manual adjustments replace the output for their period; the steps below take the adjusted values */
      const adj = adjMap.get(n.id + '|' + g);
      if (adj) for (const a of adj) {
        if (/^\d{4}$/.test(a.period)) {
          const p = periods.findIndex(x => x.year === Number(a.period)); if (p < 0) continue;
          const s0 = periods[p].startMonth, s1 = periods[p].endMonth, len = s1 - s0 + 1;
          const target = measure === 'level' ? a.value * len : a.value;
          let cur = 0; for (let m = s0; m <= s1; m++) cur += o[m];
          if (Math.abs(cur) > 1e-12) { const f = target / cur; for (let m = s0; m <= s1; m++) o[m] *= f; }
          else for (let m = s0; m <= s1; m++) o[m] = target / len;
          adjustedCells++;
        } else {
          let m: number; try { m = absMonth(a.period) - T0; } catch { continue; }
          if (m >= 0 && m < M) { o[m] = a.value; adjustedCells++; }
        }
      }
      st.nodes.set(n.id, o);
      const ch = n.revenue?.channel || n.channel || channel;
      if (!meta[n.id]) meta[n.id] = { id: n.id, label: n.label, type: n.type, measure, depth, parent: parent ? parent.id : null, root: root.id, leaf: !(n.children && n.children.length), channel: ch };
      const kids = n.children || [];
      if (!kids.length) { st.leaves.push({ node: n, root: root.id, ptrs: root.ptrs ?? 1, channel: ch, out: o }); return; }
      if (n.type === 'split') {
        const ex = kids.map(c => (c.shareDriver ? book.series(c.shareDriver, g) : null));
        const nRes = ex.filter(x => !x).length;
        const sum = new Float64Array(M);
        ex.forEach(s => { if (s) for (let m = 0; m < M; m++) sum[m] += clamp(s[m], 0, 1); });
        for (let m = 0; m < M; m++) if (sum[m] > 1 + 1e-9) { st.splitIssues.push(`${n.label} (${g}, ${tl.months[m]}): shares add to ${(sum[m] * 100).toFixed(1)}%`); break; }
        kids.forEach((c, i) => {
          const ci = new Float64Array(M);
          for (let m = 0; m < M; m++) {
            const share = ex[i] ? clamp(ex[i]![m], 0, 1) : nRes ? Math.max(0, 1 - sum[m]) / nRes : 0;
            ci[m] = o[m] * share;
          }
          walk(c, ci, measure, n, root, depth + 1, ch);
        });
      } else for (const c of kids) walk(c, o, measure, n, root, depth + 1, ch);
    };
    for (const r of model.flow.roots) walk(r, new Float64Array(M), 'flow', null, r, 0, null);
  }

  /* ---------------------------------------------------------------- demand, supply and sell-in */
  const P = periods.length;
  const sup = model.supply && model.supply.enabled ? model.supply : null;
  const demand: Record<string, Float64Array> = {}, volumeOnly: Record<string, Float64Array> = {};
  for (const g of markets) {
    const d = new Float64Array(M), v = new Float64Array(M);
    for (const l of MS[g].leaves) {
      if (l.node.revenue) for (let m = 0; m < M; m++) d[m] += l.out[m];
      else if (l.node.countVolume) for (let m = 0; m < M; m++) v[m] += l.out[m];
    }
    demand[g] = d; volumeOnly[g] = v;
  }
  const ship0: Record<string, Float64Array> = {}, retR: Record<string, Float64Array> = {};
  for (const g of markets) {
    const d = demand[g], s = new Float64Array(M), u = new Float64Array(M);
    if (sup) {
      const woc = sup.inventoryWeeks ? book.series(sup.inventoryWeeks, g) : null, rr = sup.returnsRate ? book.series(sup.returnsRate, g) : null;
      const stock = new Float64Array(M);
      for (let m = 0; m < M; m++) {
        u[m] = rr ? clamp(rr[m], 0, 0.5) : 0;
        const c = woc ? woc[m] / 4.345 : 0, nxt = m + 1 < M ? d[m + 1] : d[m];
        stock[m] = c * (0.5 * d[m] + 0.5 * nxt);
      }
      for (let m = 0; m < M; m++) s[m] = Math.max(0, (d[m] + stock[m] - (m ? stock[m - 1] : stock[m])) / (1 - u[m]));
    } else s.set(d);
    ship0[g] = s; retR[g] = u;
  }
  const capacity = new Array<number>(P).fill(0), k = new Array<number>(P).fill(1);
  if (sup && sup.capacity && sup.capacity.length) {
    const cs = product(sup.capacity, 'all'), Rq = new Array<number>(P).fill(0);
    for (const g of markets) for (let m = 0; m < M; m++) Rq[monthPeriod[m]] += ship0[g][m];
    for (let p = 0; p < P; p++) {
      capacity[p] = cs[periods[p].startMonth];
      const allActual = periods[p].endMonth <= Mb;
      k[p] = allActual || Rq[p] <= 0 ? 1 : Math.min(1, capacity[p] / Rq[p]);
    }
  }

  /* ---------------------------------------------------------------- revenue */
  const zeros = () => new Array<number>(M).fill(0);
  const newSeries = (): Series => ({ volume: zeros(), gross: zeros(), gtn: zeros(), returns: zeros(), net: zeros(), netRA: zeros(), demand: zeros(), administered: zeros(), shipments: zeros(), lost: zeros(), actual: new Array(M).fill(false) });
  const total = newSeries(), byMarket: Record<string, Series> = {};
  const byRoot: RunResult['byRoot'] = {}, byChannel: Record<string, number[]> = {};
  const streams: RunResult['streams'] = {};
  for (const r of model.flow.roots) byRoot[r.id] = { net: zeros(), netRA: zeros(), volume: zeros() };
  const escYears = (m: number, L: number | null) => (L == null ? 0 : Math.max(0, Math.floor((T0 + m) / 12) - Math.floor((T0 + L) / 12)));
  for (const g of markets) {
    const S = newSeries(); byMarket[g] = S;
    const st = MS[g], d = demand[g], u = retR[g];
    const credit = sup && sup.returnsCredit ? book.series(sup.returnsCredit, g) : null;
    const leaves = st.leaves.filter(l => l.node.revenue);
    const prices = leaves.map(l => {
      const rv = l.node.revenue!, p = book.series(rv.price, g), out = new Float64Array(M);
      const esc = rv.escalation ? book.series(rv.escalation, g) : null, L = rv.escalationLaunch ? book.date(rv.escalationLaunch, g) : null;
      for (let m = 0; m < M; m++) out[m] = p[m] * (esc ? Math.pow(1 + esc[m], escYears(m, L)) : 1);
      return out;
    });
    // gross-to-net: the single-line rate plus any line items, each a share of gross
    const gtns = leaves.map(l => {
      const rv = l.node.revenue!, ids = [rv.gtn, ...(rv.gtnItems || [])].filter((x): x is string => !!x);
      if (!ids.length) return null;
      if (ids.length === 1) return book.series(ids[0], g);
      const out = new Float64Array(M);
      for (const id of ids) { const s = book.series(id, g); for (let m = 0; m < M; m++) out[m] += s[m]; }
      return out;
    });
    const SS = opts.lite ? null : leaves.map(() => ({ units: zeros(), price: zeros(), gross: zeros(), gtn: zeros(), net: zeros() }));
    if (SS) leaves.forEach((l, i) => { (streams[l.node.id] = streams[l.node.id] || {})[g] = SS[i]; });
    const netAct = useActuals && model.actuals!.net ? model.actuals!.net[g] : null;
    for (let m = 0; m < M; m++) {
      const kk = k[monthPeriod[m]], adm = d[m] * kk, shp = ship0[g][m] * kk, ret = sup ? shp * u[m] : 0;
      const basis = sup && sup.recognition === 'sellIn' ? shp : adm;
      let gross = 0, gtnA = 0;
      const leafNet = new Array<number>(leaves.length);
      leaves.forEach((l, i) => {
        const q = d[m] > 0 ? basis * l.out[m] / d[m] : 0, gr = q * prices[i][m], gt = gtns[i] ? clamp(gtns[i]![m], 0, 0.95) : 0;
        gross += gr; gtnA += gr * gt; leafNet[i] = gr * (1 - gt);
        if (SS) { SS[i].units[m] = q; SS[i].price[m] = prices[i][m]; SS[i].gross[m] = gr; SS[i].gtn[m] = gr * gt; }
      });
      const avgNet = basis > 0 ? (gross - gtnA) / basis : 0;
      const retAmt = sup && sup.recognition === 'sellIn' ? ret * (credit ? clamp(credit[m], 0, 1) : 1) * avgNet : 0;
      let net = gross - gtnA - retAmt;
      let scale = gross - gtnA > 0 ? net / (gross - gtnA) : 1;
      let isAct = st.actual[m];
      if (netAct && m <= Mb) {
        const a = netAct[monthKey(m)];
        if (a != null) {
          isAct = true;
          const f = net > 0 ? a / net : 0;
          if (net > 0) { gross *= f; gtnA *= f; } else { gross = a; gtnA = 0; }
          scale *= net > 0 ? f : 0;
          net = a;
        }
      }
      S.demand[m] = d[m]; S.administered[m] = adm; S.shipments[m] = shp; S.lost[m] = d[m] - adm;
      S.volume[m] = basis + volumeOnly[g][m];
      S.gross[m] = gross; S.gtn[m] = gtnA; S.returns[m] = gross - gtnA - net; S.net[m] = net; S.actual[m] = isAct;
      let ra = 0;
      leaves.forEach((l, i) => {
        const ln = leafNet[i] * scale, lv = d[m] > 0 ? basis * l.out[m] / d[m] : 0;
        ra += ln * l.ptrs;
        if (SS) SS[i].net[m] = ln;
        const R = byRoot[l.root]; R.net[m] += ln; R.netRA[m] += ln * l.ptrs; R.volume[m] += lv;
        const ch = l.channel || '_';
        (byChannel[ch] = byChannel[ch] || zeros())[m] += ln;
      });
      if (!leaves.length && netAct) ra = net;
      S.netRA[m] = leaves.length ? ra : net;
    }
    for (const key of ['volume', 'gross', 'gtn', 'returns', 'net', 'netRA', 'demand', 'administered', 'shipments', 'lost'] as const)
      for (let m = 0; m < M; m++) total[key][m] += S[key][m];
    for (let m = 0; m < M; m++) if (S.actual[m]) total.actual[m] = true;
  }

  /* ---------------------------------------------------------------- annual */
  const annualize = (S: Series): AnnualRow[] => periods.map((p, i) => {
    const r: AnnualRow = { label: p.label, year: p.year, months: p.endMonth - p.startMonth + 1, actualMonths: 0, volume: 0, gross: 0, gtn: 0, returns: 0, net: 0, netRA: 0, demand: 0, administered: 0, shipments: 0, lost: 0, gtnPct: 0 };
    for (let m = p.startMonth; m <= p.endMonth; m++) {
      r.volume += S.volume[m]; r.gross += S.gross[m]; r.gtn += S.gtn[m]; r.returns += S.returns[m]; r.net += S.net[m]; r.netRA += S.netRA[m];
      r.demand += S.demand[m]; r.administered += S.administered[m]; r.shipments += S.shipments[m]; r.lost += S.lost[m];
      if (S.actual[m]) r.actualMonths++;
    }
    r.gtnPct = r.gross > 0 ? r.gtn / r.gross : 0;
    void i; return r;
  });
  const sumP = (arr: ArrayLike<number>, level = false) => periods.map(p => { let s = 0; for (let m = p.startMonth; m <= p.endMonth; m++) s += arr[m]; return level ? s / (p.endMonth - p.startMonth + 1) : s; });
  const annual = annualize(total), annualByMarket: Record<string, AnnualRow[]> = {};
  for (const g of markets) annualByMarket[g] = annualize(byMarket[g]);
  const annualByRoot: RunResult['annualByRoot'] = {};
  for (const [id, R] of Object.entries(byRoot)) annualByRoot[id] = { net: sumP(R.net), netRA: sumP(R.netRA), volume: sumP(R.volume) };
  const annualByChannel: Record<string, number[]> = {};
  for (const [id, s] of Object.entries(byChannel)) annualByChannel[id] = sumP(s);

  const nodes: RunResult['nodes'] = {}, nodeAnnual: RunResult['nodeAnnual'] = {};
  const patientsAnnual = new Array<number>(P).fill(0);
  const tagOf = new Map<string, string[]>(); walkNodes(model, n => tagOf.set(n.id, n.tags || []));
  for (const id of Object.keys(meta)) {
    const lvl = meta[id].measure === 'level';
    const tagged = (tagOf.get(id) || []).includes('patients');
    const allM = new Float64Array(M);
    const per: Record<string, number[]> = {};
    for (const g of markets) { const s = MS[g].nodes.get(id); if (!s) continue; for (let m = 0; m < M; m++) allM[m] += s[m]; if (!opts.lite) { per[g] = Array.from(s); } }
    const ann = sumP(allM, lvl);
    if (tagged) ann.forEach((v, i) => { patientsAnnual[i] += v; });
    if (!opts.lite) {
      nodes[id] = Object.assign(per, { ALL: Array.from(allM) });
      nodeAnnual[id] = { ALL: ann };
      for (const g of markets) if (per[g]) nodeAnnual[id][g] = sumP(per[g], lvl);
    }
  }

  /* ---------------------------------------------------------------- KPIs */
  const V = model.valuation;
  let peakNet = 0, peakYear: number | null = null, cumNet = 0, cumNetRA = 0, npv = 0, peakVolume = 0, lostUnits = 0;
  const constrainedYears: string[] = [];
  annual.forEach((r, i) => {
    if (r.net > peakNet) { peakNet = r.net; peakYear = r.year; }
    if (r.volume > peakVolume) peakVolume = r.volume;
    if (r.year >= V.windowStart && r.year <= V.windowEnd) {
      cumNet += r.net; cumNetRA += r.netRA; lostUnits += r.lost;
      if (sup && k[i] < 0.9995) constrainedYears.push(r.label);
    }
    if (r.year >= V.baseYear) npv += r.netRA * V.margin / Math.pow(1 + V.wacc, r.year - V.baseYear + 0.5);
  });
  const kpis: Kpis = { peakNet, peakYear, cumNet, cumNetRA, npv, peakVolume, peakPatients: Math.max(0, ...patientsAnnual), lostUnits, constrainedYears, window: [V.windowStart, V.windowEnd] };

  const checks = opts.lite ? [] : runChecks(model, MS, total, markets, tl, kpis, meta);
  if (!opts.lite && (model.adjustments || []).length) {
    const adj = model.adjustments!, noReason = adj.filter(a => !a.reason || !a.reason.trim()).length, steps = new Set(adj.map(a => a.node)).size;
    checks.push({ id: 'adjustments', level: noReason ? 'warn' : 'pass', label: 'Manual adjustments are documented',
      detail: `${adjustedCells} adjusted value${adjustedCells === 1 ? '' : 's'} on ${steps} step${steps === 1 ? '' : 's'}${noReason ? ` · ${noReason} without a reason` : ''}` });
  }
  const runHash = hash(canonical({ m: { ...model, id: undefined, name: undefined, meta: undefined }, s: book.scenario.id, o: { ...opts, scenarioId: undefined, lite: undefined } }));
  return {
    modelId: model.id, scenarioId: book.scenario.id, hash: 'RUN-' + runHash, months: tl.months, periods, markets,
    total, byMarket, byRoot, byChannel, annual, annualByMarket, annualByRoot, annualByChannel,
    nodes, nodeAnnual, nodeMeta: meta, streams, capacity, kpis, checks
  };
}

export function findNode(model: Model, id: string): FlowNode | null {
  let hit: FlowNode | null = null;
  walkNodes(model, n => { if (n.id === id) hit = n; });
  return hit;
}

function runChecks(model: Model, MS: Record<string, MarketState>, total: Series, markets: string[], tl: Timeline, kpis: Kpis, meta: Record<string, NodeMeta>): Check[] {
  const out: Check[] = [];
  /* stock identity: patients(t) = patients(t−1) + starts − exits */
  let maxErr = 0, nStock = 0;
  for (const g of markets) for (const [id, aux] of MS[g].aux) {
    nStock++;
    const s = MS[g].nodes.get(id)!;
    for (let m = 1; m < tl.M; m++) { if (MS[g].actual[m]) continue; maxErr = Math.max(maxErr, Math.abs(s[m - 1] + aux.starts[m] - aux.exits[m] - s[m])); }
  }
  if (nStock) out.push({ id: 'stock', level: maxErr < 1e-6 ? 'pass' : 'fail', label: 'Stock reconciles: on therapy(t) = on therapy(t−1) + starts − exits', detail: `max error ${maxErr.toExponential(2)}` });
  /* revenue identity */
  let revErr = 0;
  for (let m = 0; m < tl.M; m++) revErr = Math.max(revErr, Math.abs(total.gross[m] - total.gtn[m] - total.returns[m] - total.net[m]));
  out.push({ id: 'revenue', level: revErr < 1e-3 ? 'pass' : 'fail', label: 'Net = gross − gross-to-net − returns, every month', detail: `max error ${revErr.toExponential(2)}` });
  /* no negative flows */
  const neg: string[] = [];
  for (const g of markets) for (const [id, s] of MS[g].nodes) { for (let m = 0; m < tl.M; m++) if (s[m] < -1e-9) { neg.push(`${meta[id]?.label || id} (${g})`); break; } }
  out.push({ id: 'negative', level: neg.length ? 'fail' : 'pass', label: 'No negative patients, doses or units', detail: neg.slice(0, 5).join('; ') });
  /* splits */
  const sp = markets.flatMap(g => MS[g].splitIssues);
  out.push({ id: 'split', level: sp.length ? 'warn' : 'pass', label: 'Split shares add to 100% or less', detail: sp.slice(0, 5).join('; ') });
  /* monetised streams */
  const unpriced: string[] = [];
  walkNodes(model, n => { if (!(n.children && n.children.length) && !n.revenue && !n.countVolume) unpriced.push(n.label); });
  out.push({ id: 'leaves', level: unpriced.length ? 'warn' : 'pass', label: 'Every end of the flow has a price or counts as volume', detail: unpriced.join('; ') });
  /* markets with no revenue */
  const dead = markets.filter(g => !MS[g].leaves.some(l => l.out.some(v => v > 0)));
  out.push({ id: 'launch', level: dead.length ? 'warn' : 'pass', label: 'Every market launches within the horizon', detail: dead.join(', ') });
  if (model.supply && model.supply.enabled) out.push({ id: 'supply', level: kpis.constrainedYears.length ? 'warn' : 'pass', label: 'Demand fits within supply capacity', detail: kpis.constrainedYears.length ? `Constrained: ${kpis.constrainedYears.join(', ')}` : '' });
  return out;
}

export { timelineOf };
