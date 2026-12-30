/* Playground: every assumption in the selected scenario as a tornado bar and a slider. Moving a slider recalculates the
 * forecast for real (the engine runs with that assumption scaled); the tornado shows how far each one can swing net sales.
 * Nothing changes in the forecast unless the result is saved as a scenario. */
import { useDeferredValue, useEffect, useMemo, useState } from 'react';
import { DriverBook, rangeOf, run, walkNodes, nodeDrivers, type Model, type RunResult } from '@meridian/engine';
import { useWS } from '../pages/Workspace';
import { useSession } from '../App';
import { PageHead, Seg, toast } from '../components/ui';
import { fmtDriver, money, signed } from '../format';
import { revenueDrivers } from './flowModel';

interface Row { id: string; label: string; where: string; lo: number; hi: number; wl: number; wh: number }

/** Numeric assumptions the forecast actually reads: flow steps, price, deductions, channel. */
function usedDrivers(model: Model): { id: string; where: string }[] {
  const where = new Map<string, string[]>();
  const add = (id: string | undefined, w: string) => { if (!id || !model.drivers[id] || model.drivers[id].kind === 'date') return; where.set(id, [...(where.get(id) || []), w]); };
  walkNodes(model, n => nodeDrivers(n).forEach(d => add(d, n.label)));
  for (const [row, w] of [['@gross', 'Gross sales'], ['@gtn', 'Gross-to-net'], ['@exf', 'Ex-factory']] as const) revenueDrivers(model, row).forEach(d => add(d, w));
  return [...where].map(([id, w]) => ({ id, where: [...new Set(w)].slice(0, 2).join(', ') + (new Set(w).size > 2 ? ` +${new Set(w).size - 2}` : '') }));
}

export default function Playground() {
  const { model, edit, scenarioId, setScenarioId, result, cur } = useWS();
  const { can } = useSession();
  const sc = model.scenarios.find(s => s.id === scenarioId) || model.scenarios[0];
  const periods = result.periods, win = result.kpis.window;
  const [mode, setMode] = useState<'window' | 'year'>('window');
  const [yi, setYi] = useState(() => Math.max(0, periods.findIndex(p => p.year === model.valuation.windowStart + 4)));
  const [width, setWidth] = useState('own');
  const [moves, setMoves] = useState<Record<string, number>>({});
  const [showAll, setShowAll] = useState(false);
  const measure = (r: RunResult) => mode === 'window' ? r.kpis.cumNet : r.annual[yi]?.net ?? 0;
  const mLabel = mode === 'window' ? `cumulative net sales ${win.join('–')}` : `net sales in ${periods[yi]?.label}`;
  const drivers = useMemo(() => usedDrivers(model), [model]);
  const base = useMemo(() => measure(run(model, { scenarioId: sc.id, lite: true })), [model, sc.id, mode, yi]); // eslint-disable-line react-hooks/exhaustive-deps

  /* the tornado: each assumption moved alone to −w and +w, computed in small batches so the page stays responsive */
  const [rows, setRows] = useState<Row[]>([]), [done, setDone] = useState(0);
  useEffect(() => {
    let alive = true, i = 0; const acc: Row[] = []; setRows([]); setDone(0);
    const step = () => {
      if (!alive) return;
      for (const end = Math.min(drivers.length, i + 4); i < end; i++) {
        const { id, where } = drivers[i];
        const [wl, wh] = rangeOf(model.drivers[id], width === 'own' ? null : Number(width));
        const lo = measure(run(model, { scenarioId: sc.id, lite: true, multipliers: { [id]: 1 - wl } })) - base;
        const hi = measure(run(model, { scenarioId: sc.id, lite: true, multipliers: { [id]: 1 + wh } })) - base;
        acc.push({ id, label: model.drivers[id].label, where, lo, hi, wl, wh });
      }
      setRows([...acc].sort((a, b) => Math.abs(b.hi - b.lo) - Math.abs(a.hi - a.lo))); setDone(i);
      if (i < drivers.length) window.setTimeout(step, 0);
    };
    const t = window.setTimeout(step, 30);
    return () => { alive = false; window.clearTimeout(t); };
  }, [model, sc.id, drivers, width, base]); // eslint-disable-line react-hooks/exhaustive-deps

  /* the playground forecast: every slider applied together, run for real */
  const dMoves = useDeferredValue(moves);
  const active = Object.entries(dMoves).filter(([, p]) => p !== 0);
  const play = useMemo(() => active.length ? measure(run(model, { scenarioId: sc.id, lite: true, multipliers: Object.fromEntries(active.map(([id, p]) => [id, 1 + p])) })) : base,
    [dMoves, model, sc.id, base, mode, yi]); // eslint-disable-line react-hooks/exhaustive-deps

  /* where each moved slider sits on its tornado bar: that assumption alone, at the slider's position */
  const own = useMemo(() => Object.fromEntries(active.map(([id, p]) => [id, measure(run(model, { scenarioId: sc.id, lite: true, multipliers: { [id]: 1 + p } })) - base])),
    [dMoves, model, sc.id, base, mode, yi]); // eslint-disable-line react-hooks/exhaustive-deps

  /* goal seek: how far one assumption must move (on top of the other sliders) for the measure to reach a target */
  const [gsId, setGsId] = useState(''), [gsTarget, setGsTarget] = useState(''), [gs, setGs] = useState<{ id: string; k?: number; msg?: string } | null>(null);
  const seek = () => {
    const id = gsId || rows[0]?.id, tgt = Number(gsTarget.replace(/[^0-9.\-]/g, '')) * (/b/i.test(gsTarget) ? 1e9 : /m/i.test(gsTarget) ? 1e6 : /k/i.test(gsTarget) ? 1e3 : 1);
    if (!id || !isFinite(tgt) || !gsTarget.trim()) return;
    const others = Object.fromEntries(Object.entries(moves).filter(([x, p]) => p && x !== id).map(([x, p]) => [x, 1 + p]));
    const f = (k: number) => measure(run(model, { scenarioId: sc.id, lite: true, multipliers: { ...others, [id]: k } }));
    let lo = 0, hi = 4; const fLo = f(lo), fHi = f(hi), inc = fHi >= fLo;
    if (tgt < Math.min(fLo, fHi) || tgt > Math.max(fLo, fHi)) { setGs({ id, msg: `Out of reach: moving ${model.drivers[id].label} alone gives ${money(Math.min(fLo, fHi), cur)} to ${money(Math.max(fLo, fHi), cur)}.` }); return; }
    for (let i = 0; i < 40; i++) { const mid = (lo + hi) / 2; if ((f(mid) < tgt) === inc) lo = mid; else hi = mid; }
    setGs({ id, k: (lo + hi) / 2 });
  };

  /* each assumption's value in the measured period, to show what a slider position means */
  const book = useMemo(() => new DriverBook(model, { scenarioId: sc.id }), [model, sc.id]);
  const [a, b] = mode === 'window' ? [periods.find(p => p.year === win[0])?.startMonth ?? 0, periods.find(p => p.year === win[1])?.endMonth ?? 0] : [periods[yi]?.startMonth ?? 0, periods[yi]?.endMonth ?? 0];
  const valueAt = (id: string) => { try { const s = book.series(id, model.markets[0].id); let t = 0; for (let m = a; m <= b; m++) t += s[m]; return t / (b - a + 1); } catch { return null; } };

  const moving = rows.filter(r => Math.abs(r.hi - r.lo) > Math.max(1, Math.abs(base) * 1e-6)), still = rows.length - moving.length;
  const shown = showAll ? moving : moving.slice(0, 15);
  const max = Math.max(1, ...moving.map(r => Math.max(Math.abs(r.lo), Math.abs(r.hi), Math.abs(own[r.id] ?? 0))));
  const diff = play - base;

  const saveScenario = () => {
    const name = prompt('Name the new scenario', `${sc.name} – playground`); if (!name) return;
    const sid = 'pg_' + Date.now().toString(36);
    edit(m => { const s0 = m.scenarios.find(s => s.id === sc.id)!; const n = structuredClone(s0); n.id = sid; n.name = name; n.kind = 'custom'; n.probability = 0;
      n.multipliers = { ...(s0.multipliers || {}) }; for (const [id, p] of Object.entries(moves)) if (p) n.multipliers[id] = +((n.multipliers[id] ?? 1) * (1 + p)).toFixed(6);
      n.narrative = `From the playground on ${sc.name}: ${Object.entries(moves).filter(([, p]) => p).map(([id, p]) => `${m.drivers[id]?.label} ${p > 0 ? '+' : ''}${Math.round(p * 100)}%`).join(', ')}.`; m.scenarios.push(n); });
    setScenarioId(sid); setMoves({}); toast(`Saved scenario ${name}`);
  };

  return <>
    <PageHead title="Playground" lede={<>Move any assumption and net sales recalculate. The tornado shows how far each one can swing the answer in <b>{sc.name}</b> (change the scenario with View). Nothing here changes the forecast unless you save it as a scenario.</>} />
    <div className="pgbar card">
      <div className="row wrap" style={{ gap: 12 }}>
        <Seg value={mode} onChange={v => setMode(v as 'window' | 'year')} options={[['window', `All years (${win.join('–')})`], ['year', 'One year']]} />
        {mode === 'year' && <select className="inp sm" style={{ width: 100 }} value={yi} onChange={e => setYi(Number(e.target.value))} aria-label="Year">{periods.map((p, i) => <option key={p.label} value={i}>{p.label}</option>)}</select>}
        <span className="grow" />
        <span className="small muted">Tornado range</span><Seg value={width} onChange={setWidth} options={[['own', 'Each one’s own range'], ['0.1', '±10%'], ['0.2', '±20%']]} />
      </div>
      <div className="pgsum">
        <div><span className="tiny muted">{sc.name}: {mLabel}</span><b>{money(base, cur)}</b></div>
        <div><span className="tiny muted">Playground</span><b>{money(play, cur)}</b></div>
        <div><span className="tiny muted">Change</span><b className={diff < 0 ? 'down' : diff > 0 ? 'up' : ''}>{signed(diff, cur)}{base ? <span className="small"> ({(diff / base * 100).toFixed(1)}%)</span> : null}</b></div>
        <span className="grow" />
        {active.length > 0 && <><button className="btn sm" onClick={() => setMoves({})}>Reset all</button>
          {can('scenarios') && <button className="btn sm pri" onClick={saveScenario}>Save as scenario</button>}</>}
      </div>
    </div>

    <div className="card flush mt16">
      <div className="pghead"><span>Assumption</span><span className="pgaxis"><span className="down">lower {money(-max, cur).replace('-', '−')}</span><span>{width === 'own' ? 'own range' : `±${Number(width) * 100}%`}</span><span className="up">higher +{money(max, cur)}</span></span><span>Move it</span></div>
      {shown.map(r => { const d = model.drivers[r.id], p = moves[r.id] || 0, v = valueAt(r.id), nv = v == null ? null : d.kind === 'rate' ? Math.min(1, Math.max(0, v * (1 + p))) : v * (1 + p);
        const pos = (x: number) => `${50 + (x / max) * 50}%`;
        return <div key={r.id} className={'pgrow' + (p ? ' moved' : '')}>
          <div className="pglab"><div>{r.label}</div><div className="tiny muted">{r.where} · ±{Math.round(Math.max(r.wl, r.wh) * 100)}%</div></div>
          <div className="pgbarcell" title={`${r.label}: −${Math.round(r.wl * 100)}% → ${signed(r.lo, cur)}; +${Math.round(r.wh * 100)}% → ${signed(r.hi, cur)}`}>
            <span className="pgmid" />
            {[r.lo, r.hi].map((x, k) => <span key={k} className={'pgb ' + (x < 0 ? 'neg' : 'pos')} style={{ left: x < 0 ? pos(x) : '50%', width: `${(Math.abs(x) / max) * 50}%` }} />)}
            {own[r.id] != null && <span className="pgdot" style={{ left: pos(own[r.id]) }} title={`Your slider (${p > 0 ? '+' : ''}${Math.round(p * 100)}%) on its own: ${signed(own[r.id], cur)}`} />}
            <span className="pgval l">{signed(Math.min(r.lo, r.hi), cur)}</span><span className="pgval r">{signed(Math.max(r.lo, r.hi), cur)}</span>
          </div>
          <div className="pgslide">
            <input type="range" min={Math.min(-50, Math.round(p * 100))} max={Math.max(50, Math.round(p * 100))} step={1} value={Math.round(p * 100)} onChange={e => setMoves(mv => ({ ...mv, [r.id]: Number(e.target.value) / 100 }))} aria-label={`Move ${r.label}`} onDoubleClick={() => setMoves(mv => ({ ...mv, [r.id]: 0 }))} />
            <div className="tiny"><b className={p ? '' : 'muted'}>{p > 0 ? '+' : ''}{Math.round(p * 100)}%</b>{v != null && <span className="muted"> · {fmtDriver(d, v, cur)}{p ? <> → <b style={{ color: 'var(--ink)' }}>{fmtDriver(d, nv, cur)}</b></> : null}{model.markets.length > 1 ? ` (${model.markets[0].id})` : ''}</span>}</div>
          </div>
        </div>; })}
      {done < drivers.length && <div className="empty small">Calculating {done} of {drivers.length} assumptions…</div>}
      {done >= drivers.length && moving.length > 15 && <div style={{ padding: '8px 14px' }}><button className="linkbtn small" onClick={() => setShowAll(s => !s)}>{showAll ? 'Show the top 15' : `Show all ${moving.length} assumptions`}</button></div>}
      {done >= drivers.length && still > 0 && <div className="tiny muted" style={{ padding: '0 14px 12px' }}>{still} assumption{still > 1 ? 's do' : ' does'} not move {mLabel} (for example, used only outside these years).</div>}
    </div>
    <div className="card mt16"><h2 className="mb8">Goal seek</h2>
      <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
        <span className="small">What would</span>
        <select className="inp sm" style={{ width: 240 }} value={gsId || rows[0]?.id || ''} onChange={e => { setGsId(e.target.value); setGs(null); }} aria-label="Assumption to solve for">{[...rows].sort((x, y) => x.label.localeCompare(y.label)).map(r => <option key={r.id} value={r.id}>{r.label}</option>)}</select>
        <span className="small">need to be for {mLabel} to reach</span>
        <input className="inp sm" style={{ width: 110 }} placeholder={money(base * 1.1, cur)} value={gsTarget} onChange={e => { setGsTarget(e.target.value); setGs(null); }} onKeyDown={e => e.key === 'Enter' && seek()} aria-label="Target" />
        <button className="btn sm" onClick={seek} disabled={!gsTarget.trim() || !rows.length}>Solve</button>
      </div>
      {gs && <div className="small mt8">{gs.msg ? <span className="down">{gs.msg}</span> : (() => { const d = model.drivers[gs.id], v = valueAt(gs.id), pct = gs.k! - 1;
        return <>{d.label} needs <b>{pct >= 0 ? '+' : ''}{(pct * 100).toFixed(1)}%</b>{v != null && <> ({fmtDriver(d, v, cur)} → <b>{fmtDriver(d, v * gs.k!, cur)}</b>{model.markets.length > 1 ? ` in ${model.markets[0].id}` : ''})</>}{Object.values(moves).some(Boolean) ? ', with your other sliders as they are' : ''}.
          {' '}<button className="linkbtn small" onClick={() => { setMoves(mv => ({ ...mv, [gs.id]: +pct.toFixed(4) })); setShowAll(true); }}>Set the slider</button></>; })()}</div>}
    </div>
    <div className="tiny muted mt8">The tornado moves each assumption alone across its own range (the low/high set on the assumption, else ±10%, ±20% or ±30% by confidence). Each slider scales that assumption in every market and year by the percentage shown (rates stay between 0 and 100%); all sliders apply together. The dot on a bar is where that slider alone puts net sales; the bars stay fixed because they show the scenario’s own range. Double-click a slider to reset it.</div>
  </>;
}
