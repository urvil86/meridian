/* Scenarios, side by side: net sales by year, the headline numbers, and every assumption that differs between them.
 * Scenarios are built on the forecast flow page ("New scenario"); this page compares them. */
import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { DriverBook, compareScenarios, nodeDrivers, walkNodes, type Model } from '@meridian/engine';
import { useWS } from '../pages/Workspace';
import { useSession } from '../App';
import { PageHead, Pill, toast } from '../components/ui';
import { LineChart } from '../components/charts';
import { fmtDriver, money, signed } from '../format';

interface DiffRow { key: string; label: string; where?: string; cells: string[]; differs: boolean[] }

export default function Scenarios() {
  const { id, model, edit, cur, result, setScenarioId } = useWS();
  const { can } = useSession();
  const nav = useNavigate();
  const ro = !can('scenarios');
  const c = useMemo(() => compareScenarios(model), [model]);
  const periods = result.periods;
  const [pi, setPi] = useState(() => Math.max(0, periods.findIndex(p => p.year === model.valuation.windowStart + 4)));
  const [mk, setMk] = useState(model.markets[0]?.id);
  const base = c.rows[0];
  const diffs = useMemo(() => scenarioDiffs(model, mk, periods[pi] ? [periods[pi].startMonth, periods[pi].endMonth] : [0, 0], cur), [model, mk, pi, periods, cur]);
  const yearNet = (i: number) => c.rows[i].annualNet[pi] ?? 0;

  return <>
    <PageHead title="Scenarios" lede={<>Every scenario side by side, and the assumptions that make them differ. Build new scenarios on the forecast flow page.</>} />

    <div className="card"><h2 className="mb8">Net sales by year</h2>
      <LineChart cur={cur} labels={c.labels} sets={c.rows.map(r => ({ label: r.name, data: r.annualNet, dashed: r.kind === 'downside' }))} /></div>

    <div className="card flush mt16 tbl-wrap"><table className="t sccmp">
      <thead><tr><th />{c.rows.map((r, i) => <th key={r.id} className="r">
        <div className="sch"><b>{r.name}</b>{r.kind && r.kind !== 'custom' && r.kind !== r.name.toLowerCase() && <Pill>{r.kind}</Pill>}</div>
        <div className="sca"><button className="linkbtn tiny" onClick={() => { setScenarioId(r.id); nav(`/f/${id}/flow`); }}>Open in flow</button>
          {!ro && i > 0 && <button className="linkbtn tiny down" onClick={() => { if (confirm(`Delete the scenario "${r.name}"? ⌘Z undoes it.`)) { edit(m => { m.scenarios = m.scenarios.filter(s => s.id !== r.id); }); setScenarioId(model.scenarios[0].id); toast(`Deleted ${r.name}`); } }}>Delete</button>}</div>
      </th>)}</tr></thead>
      <tbody>
        <tr><td>Cumulative net {result.kpis.window.join('–')}</td>{c.rows.map(r => <td key={r.id} className="r"><b>{money(r.kpis.cumNet, cur)}</b></td>)}</tr>
        <tr><td className="muted">vs {base.name}</td>{c.rows.map((r, i) => <td key={r.id} className={'r ' + (i === 0 ? 'muted' : r.kpis.cumNet - base.kpis.cumNet < 0 ? 'down' : 'up')}>{i === 0 ? '–' : `${signed(r.kpis.cumNet - base.kpis.cumNet, cur)} (${base.kpis.cumNet ? ((r.kpis.cumNet / base.kpis.cumNet - 1) * 100).toFixed(1) : '0'}%)`}</td>)}</tr>
        <tr><td>Peak net sales</td>{c.rows.map(r => <td key={r.id} className="r">{money(r.kpis.peakNet, cur)} <span className="tiny muted">{r.kpis.peakYear ?? ''}</span></td>)}</tr>
        <tr><td>Net sales in <select className="inp sm" style={{ width: 90, display: 'inline-block' }} value={pi} onChange={e => setPi(Number(e.target.value))} aria-label="Year">{periods.map((p, i) => <option key={p.label} value={i}>{p.label}</option>)}</select></td>
          {c.rows.map((r, i) => <td key={r.id} className="r">{money(yearNet(i), cur)}</td>)}</tr>
      </tbody></table></div>

    <div className="card flush mt16">
      <div className="row wrap" style={{ gap: 10, padding: '12px 14px' }}>
        <h2 className="grow" style={{ margin: 0 }}>What differs</h2>
        {model.markets.length > 1 && <select className="inp sm" style={{ width: 160 }} value={mk} onChange={e => setMk(e.target.value)} aria-label="Market">{model.markets.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}</select>}
        <span className="tiny muted">Values in {periods[pi]?.label}{model.markets.length > 1 ? `, ${model.markets.find(g => g.id === mk)?.name}` : ''}</span>
      </div>
      {c.rows.length < 2 ? <div className="empty">Only one scenario so far. Build another on the forecast flow page (<b>New scenario</b>) and compare it here.</div>
        : !diffs.length ? <div className="empty">The scenarios use the same assumptions{model.markets.length > 1 ? ' in this market' : ''}.</div>
          : <div className="tbl-wrap"><table className="t sccmp"><thead><tr><th>Assumption</th>{c.rows.map(r => <th key={r.id} className="r">{r.name}</th>)}</tr></thead>
            <tbody>{diffs.map(d => <tr key={d.key}><td><div>{d.label}</div>{d.where && <div className="tiny muted">{d.where}</div>}</td>
              {d.cells.map((v, i) => <td key={i} className={'r' + (d.differs[i] ? ' scdiff' : '')}>{v}</td>)}</tr>)}</tbody></table></div>}
    </div>
  </>;
}

/** Assumptions (and launch shifts, events) whose value differs between scenarios in one market, shown for one period. */
function scenarioDiffs(model: Model, mk: string, [a, b]: [number, number], cur: string): DiffRow[] {
  const scs = model.scenarios; if (scs.length < 2 || !mk) return [];
  const books = scs.map(s => new DriverBook(model, { scenarioId: s.id }));
  const where = new Map<string, string[]>();
  walkNodes(model, n => nodeDrivers(n).forEach(d => where.set(d, [...(where.get(d) || []), n.label])));
  const out: DiffRow[] = [];
  for (const [id, d] of Object.entries(model.drivers)) {
    if (d.kind === 'date') {
      const ds = books.map(bk => { try { return bk.date(id, mk); } catch { return null; } });
      if (ds.every(x => x === ds[0])) continue;
      const tl = books[0].tl, txt = (x: number | null) => x == null ? '–' : tl.months[Math.max(0, Math.min(tl.M - 1, x))] || String(x);
      out.push({ key: id, label: d.label, where: (where.get(id) || []).slice(0, 2).join(', '), cells: ds.map(txt), differs: ds.map(x => x !== ds[0]) });
      continue;
    }
    let series: Float64Array[];
    try { series = books.map(bk => bk.series(id, mk)); } catch { continue; }
    const anyDiff = series.some(s => s.some((v, m) => Math.abs(v - series[0][m]) > 1e-9 * Math.max(1, Math.abs(series[0][m]))));
    if (!anyDiff) continue;
    const at = series.map(s => { let t = 0; for (let m = a; m <= b; m++) t += s[m]; return t / (b - a + 1); });
    out.push({ key: id, label: d.label, where: (where.get(id) || []).slice(0, 2).join(', '), cells: at.map(v => fmtDriver(d, v, cur)), differs: at.map(v => Math.abs(v - at[0]) > 1e-9 * Math.max(1, Math.abs(at[0]))) });
  }
  const shift = (label: string, f: (s: Model['scenarios'][number]) => number) => { const v = scs.map(f); if (v.some(x => x !== v[0])) out.push({ key: label, label, cells: v.map(x => x ? `${x > 0 ? '+' : ''}${x}` : '0'), differs: v.map(x => x !== v[0]) }); };
  shift('Launch shift (months)', s => s.launchShiftMonths || 0);
  shift('Years-to-peak shift', s => s.t2pShiftYears || 0);
  for (const e of model.events) {
    const on = scs.map(s => (!e.scenarios?.length || e.scenarios.includes(s.id)) && (s.events?.[e.id] ?? e.enabled));
    if (on.some(x => x !== on[0])) out.push({ key: 'ev:' + e.id, label: `Event: ${e.name}`, where: e.date, cells: on.map(x => x ? 'Applied' : '–'), differs: on.map(x => x !== on[0]) });
  }
  return out;
}
