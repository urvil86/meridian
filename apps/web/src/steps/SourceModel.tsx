/* The Excel model a forecast was rebuilt from, and how closely the forecast matches its revenue line, year by year. */
import { useEffect, useState } from 'react';
import { api } from '../api';
import { useSession } from '../App';
import { useWS } from '../pages/Workspace';
import { toast } from '../components/ui';
import { money } from '../format';

interface Output { ref: string; label: string; scale: number; agg: 'sum' | 'avg' | 'end'; compare: 'net' | 'gross' | 'volume'; why: string }
interface Rec { target: Output; years: { year: number; excel: number; meridian: number; diff: number; pct: number | null }[]; total: { excel: number; meridian: number; pct: number | null }; maxAbsPct: number | null; worst?: number; within: 'close' | 'near' | 'far' | 'empty'; note?: string }
interface Use { sheet: string; row: number; label: string; value: string; captured: boolean; usedBy: string[]; via?: string }
interface Src { filename: string; timeline: string | null; sheets: string[]; candidates: Output[]; target: Output | null; reconciliation: Rec | null; coverage?: { total: number; captured: number; inputs: Use[] } }

const pctTxt = (p: number | null | undefined, dp = 1) => (p == null ? '–' : `${p > 0 ? '+' : ''}${(p * 100).toFixed(dp)}%`);

export function SourcePanel() {
  const { id, doc, cur, askCopilot } = useWS();
  const { can } = useSession();
  const [src, setSrc] = useState<Src | null | undefined>(undefined), [open, setOpen] = useState(false), [covOpen, setCovOpen] = useState(false), [tick, setTick] = useState(0);
  useEffect(() => { api.get<Src | null>(`/forecasts/${id}/source`).then(setSrc).catch(() => setSrc(null)); }, [id, doc.rev, tick]);
  if (!src) return null;
  const r = src.reconciliation, t = src.target;
  const fmtV = (v: number) => (t?.compare === 'volume' ? Math.round(v).toLocaleString() : money(v, cur));
  const tone = !r || r.within === 'empty' ? 'var(--ink-4)' : r.within === 'close' ? 'var(--good)' : r.within === 'near' ? 'var(--amber)' : 'var(--bad)';
  const verdict = !r || r.within === 'empty'
    ? (r?.note || 'nothing to compare yet: the forecast has no revenue in those years')
    : r.within === 'close' ? `matches within ${pctTxt(r.maxAbsPct).replace('+', '')} in every year` : `off by up to ${pctTxt(r.maxAbsPct, 0).replace('+', '')} (worst ${r.worst})`;
  const setTarget = async (o: Output) => {
    try { await api.put(`/forecasts/${id}/source/target`, { ref: o.ref, label: o.label, scale: o.scale, agg: o.agg, compare: o.compare }); setTick(x => x + 1); toast(`Reconciling with ${o.label}`); }
    catch (e) { toast((e as Error).message, true); }
  };
  const material = (r?.years || []).filter(y => Math.abs(y.excel) > 0 || Math.abs(y.meridian) > 0);
  const cov = src.coverage, missing = cov ? cov.inputs.filter(i => !i.captured) : [];
  return <section className="srcbar card mb16" aria-label="Source workbook">
    <div className="row wrap" style={{ gap: 10 }}>
      <span className="sdot"><span style={{ background: tone }} /></span>
      <span className="grow small">Rebuilt from <b>{src.filename}</b>{t ? <> · {t.compare === 'volume' ? 'Volume' : t.compare === 'gross' ? 'Gross sales' : 'Net sales'} vs the workbook's <i>{t.label}</i>: <b style={{ color: tone }}>{verdict}</b></> : <> · no revenue line found to reconcile with</>}</span>
      {r && r.within !== 'empty' && <span className="tiny muted">Total {pctTxt(r.total.pct)}</span>}
      {cov && cov.total > 0 && <button className={'btn sm' + (covOpen ? ' on' : '')} onClick={() => setCovOpen(o => !o)} aria-expanded={covOpen} title="Numbers the workbook's calculations read from its input sheets, and whether the forecast has each one as an assumption">Inputs {cov.captured}/{cov.total}</button>}
      <button className="btn sm" onClick={() => setOpen(o => !o)} aria-expanded={open}>{open ? 'Hide' : 'Year by year'}</button>
      {r && r.within !== 'close' && r.within !== 'empty' && <button className="btn sm" onClick={() => askCopilot(`The forecast differs from the Excel model ${src.filename}: ${verdict} against "${t?.label}". Find where the gap comes from step by step (compare each funnel step with the workbook row it mirrors, using workbook_rows, workbook_cell and workbook_reconcile), then propose the changes that close it. Say which gaps are structural and cannot be closed exactly.`)}>Ask the Agent to close the gap</button>}
    </div>
    {covOpen && cov && <div className="mt8">
      <div className="row wrap small" style={{ gap: 8 }}><span className="grow">{missing.length ? <><b>{missing.length} workbook input{missing.length > 1 ? 's are' : ' is'} not in the forecast yet.</b> Each should be an assumption you can edit here.</> : <b>Every workbook input is captured.</b>}</span>
        {missing.length > 0 && <button className="btn sm" onClick={() => askCopilot(`Bring the ${missing.length} missing workbook inputs into the forecast as editable assumptions linked to their cells (use workbook_coverage, then propose one change): ${missing.slice(0, 30).map(i => `${i.sheet}!${i.row || ''} ${i.label}`).join('; ')}. Rebuild the steps that use them from these inputs rather than linking calculated rows, for every market.`)}>Ask the Agent to add them</button>}</div>
      <div className="tbl-wrap mt8" style={{ maxHeight: 280 }}><table className="t srct"><thead><tr><th>Workbook input</th><th className="r">Value</th><th>Where</th><th>In the forecast</th></tr></thead>
        <tbody>{[...missing, ...cov.inputs.filter(i => i.captured)].map(i => <tr key={i.sheet + i.row + i.label}><td className="small">{i.label}</td><td className="r small mono">{i.value}</td><td className="tiny muted">{i.sheet}{i.row ? '!' + i.row : ''}</td>
          <td className="small" style={{ color: i.captured ? 'var(--good)' : 'var(--bad)' }}>{i.captured ? (i.via ? `via linked row ${i.via}` : 'Yes') : 'Missing'}</td></tr>)}</tbody></table></div>
    </div>}
    {open && <div className="mt8">
      <div className="row wrap small" style={{ gap: 8 }}>
        <label className="row" style={{ gap: 6 }}>Compare with
          <select className="inp sm" value={t?.ref || ''} disabled={!can('flow')} onChange={e => { const o = src.candidates.find(x => x.ref === e.target.value); if (o) setTarget(o); }}>
            {[...(t && !src.candidates.some(c => c.ref === t.ref) ? [t] : []), ...src.candidates].map(o => <option key={o.ref} value={o.ref}>{o.label} · {o.ref}</option>)}
          </select></label>
        {t && <span className="tiny muted">{t.agg === 'sum' ? 'sum of months' : t.agg === 'avg' ? 'average of months' : 'last month'}{t.scale !== 1 ? `, × ${t.scale.toLocaleString()}` : ''} · against Meridian {t.compare}</span>}
      </div>
      {material.length ? <div className="tbl-wrap mt8"><table className="t srct">
        <thead><tr><th>Year</th>{material.map(y => <th key={y.year} className="r">{y.year}</th>)}</tr></thead>
        <tbody>
          <tr><td className="small">Excel</td>{material.map(y => <td key={y.year} className="r small">{fmtV(y.excel)}</td>)}</tr>
          <tr><td className="small">Meridian</td>{material.map(y => <td key={y.year} className="r small">{fmtV(y.meridian)}</td>)}</tr>
          <tr><td className="small">Difference</td>{material.map(y => { const off = y.pct != null && Math.abs(y.pct) > 0.01 && Math.abs(y.excel) > 0; return <td key={y.year} className="r small" style={off ? { color: Math.abs(y.pct!) > 0.05 ? 'var(--bad)' : 'var(--amber)', fontWeight: 600 } : { color: 'var(--ink-4)' }}>{pctTxt(y.pct)}</td>; })}</tr>
        </tbody></table></div> : <div className="tiny muted mt8">No values to compare yet.</div>}
      <div className="tiny muted mt8">Sheets: {src.sheets.join(' · ')}{src.timeline ? ` · timeline ${src.timeline}` : ''}. Each year compares the forecast as saved with the cached values Excel stored in the file.</div>
    </div>}
  </section>;
}
