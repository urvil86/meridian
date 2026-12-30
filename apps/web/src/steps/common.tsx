import { useMemo, useState } from 'react';
import { pick, pathAt, timelineOf, type Driver, type Factor, type Model, type TimePath, type AnnualRow, type Series } from '@meridian/engine';
import { useWS } from '../pages/Workspace';
import { useSession } from '../App';
import { fmtDriver, fromInput, toInput } from '../format';
import { Modal, Status, toast } from '../components/ui';
import { LineChart } from '../components/charts';

/** Rows and monthly series for the market picked in the header. */
export function useView() {
  const { result, market } = useWS();
  const all = market === 'ALL' || !result.byMarket[market];
  return { annual: (all ? result.annual : result.annualByMarket[market]) as AnnualRow[], series: (all ? result.total : result.byMarket[market]) as Series, mk: all ? 'ALL' : market };
}

/** Which permission editing this driver needs, mirroring the server's rule. */
export function useDriverPerm() {
  const { can } = useSession();
  return (d: Driver) => d.status === 'locked' ? can('unlock') : (d.tags || []).some(t => t === 'price' || t === 'gtn' || t.startsWith('price')) || /^price/i.test(d.group || '') ? can('price') : can('inputs');
}

export const UNITS: Driver['unit'][] = ['pct', 'number', 'currency', 'count', 'millions', 'per100k', 'months', 'years', 'weeks', 'date', 'ratio'];
export const newDriverId = (m: Model, base: string) => { let id = base.replace(/[^\w]/g, '_') || 'd', i = 1; while (m.drivers[id]) id = `${base}_${++i}`; return id; };

export function DriverSelect({ value, onChange, kind, allowNone, disabled }: { value?: string; onChange: (v: string | undefined) => void; kind?: 'date' | 'number'; allowNone?: boolean; disabled?: boolean }) {
  const { model } = useWS();
  const opts = Object.values(model.drivers).filter(d => !kind || (kind === 'date' ? d.kind === 'date' : d.kind !== 'date')).sort((a, b) => (a.group || '').localeCompare(b.group || '') || a.label.localeCompare(b.label));
  return <select className="inp sm" value={value || ''} disabled={disabled} onChange={e => onChange(e.target.value || undefined)}>
    {(allowNone || !value) && <option value="">{allowNone ? '— none —' : 'Choose…'}</option>}
    {opts.map(d => <option key={d.id} value={d.id}>{d.label} ({d.id})</option>)}
  </select>;
}

/** Inline value cell for one driver in one market. */
export function ValueCell({ d, market, disabled }: { d: Driver; market: string; disabled?: boolean }) {
  const { edit, doc } = useWS();
  const v = pick(d.value as never, market) as unknown;
  const saved = doc.model.drivers[d.id] ? pick(doc.model.drivers[d.id].value as never, market) : undefined;
  const [txt, setTxt] = useState<string | null>(null);
  const commit = (s: string) => {
    setTxt(null);
    const nv = fromInput(d, s);
    if (s.trim() !== '' && nv == null) { toast(`"${s}" is not a valid ${d.unit === 'date' ? 'YYYY-MM date' : 'number'}`, true); return; }
    edit(m => setValue(m.drivers[d.id], market, nv, m));
  };
  return <input className={'inp sm num' + (saved !== v ? ' changed' : '')} style={{ width: d.unit === 'date' ? 92 : 90 }} disabled={disabled} aria-label={`${d.label} ${market}`}
    value={txt ?? toInput(d, v)} onChange={e => setTxt(e.target.value)} onBlur={e => txt != null && commit(e.target.value)} onKeyDown={e => e.key === 'Enter' && (e.target as HTMLInputElement).blur()} />;
}
export function setValue(d: Driver, market: string, v: number | string | null, m: Model) {
  const cur = d.value;
  if (cur !== null && typeof cur === 'object' && !Array.isArray(cur)) { (cur as Record<string, unknown>)[market] = v; return; }
  if (m.markets.length === 1) { d.value = v; return; }
  const o: Record<string, unknown> = {}; for (const g of m.markets) o[g.id] = cur; o[market] = v; d.value = o as never;
}

export const PATH_LABEL: Record<string, string> = { flat: 'Flat', growth: 'Growth rate', target: 'Target by date', diffusion: 'Diffusion curve', points: 'Values by year', steps: 'Steps by date', monthly: 'Monthly series' };
export function pathText(d: Driver, market: string, cur: string): string {
  const p = d.path; if (!p || p.method === 'flat') return 'Flat';
  if (p.method === 'growth') return `${(((pick(p.growth, market) as number) || 0) * 100).toFixed(1)}%/yr`;
  if (p.method === 'target') { const to = pick(p.to, market); return to == null ? 'Target' : `→ ${fmtDriver(d, to, cur)} by ${pick(p.by, market) || `+${pick(p.months, market) || 36} mo`}`; }
  if (p.method === 'diffusion') { const to = pick(p.to, market); const sp = (pick(p.speed, market) as string) || 'slow'; return to == null ? 'Diffusion' : `${sp[0].toUpperCase() + sp.slice(1)} → ${fmtDriver(d, to, cur)} in ${pick(p.months, market) ?? 24} mo`; }
  return PATH_LABEL[p.method];
}

/** Full editor for one assumption: values by market, time path with preview, source and governance fields. */
export function DriverEditor({ id, onClose, inline }: { id: string; onClose: () => void; inline?: boolean }) {
  const { model, edit, cur } = useWS();
  const allowed = useDriverPerm();
  const d = model.drivers[id];
  const [mk, setMk] = useState(model.markets[0].id);
  const tl = useMemo(() => timelineOf(model), [model]);
  if (!d) return null;
  const ok = allowed(d);
  const up = (fn: (x: Driver) => void) => edit(m => fn(m.drivers[id]));
  const p: TimePath = d.path || { method: 'flat' };
  const setPath = (np: TimePath | undefined) => up(x => { x.path = np && np.method !== 'flat' ? np : undefined; });
  const mv = <T,>(o: unknown, val: T) => { const base = o && typeof o === 'object' ? { ...(o as object) } : (o != null ? Object.fromEntries(model.markets.map(g => [g.id, o])) : {}); return { ...base, [mk]: val }; };
  const years = Array.from({ length: Math.ceil(tl.M / 12) }, (_, i) => Math.floor(tl.T0 / 12) + i);
  const monthly = p.method === 'diffusion';
  const mLabels = monthly ? tl.months : [];
  const preview = d.kind === 'date' ? null : monthly ? model.markets.map(g => { const base = Number(pick(d.value as never, g.id)) || 0; return { label: g.name, data: tl.months.map((_, i) => pathAt(d.path, base, g.id, i, tl)) }; }) : model.markets.map(g => {
    const base = Number(pick(d.value as never, g.id)) || 0;
    return { label: g.name, data: years.map(y => pathAt(d.path, base, g.id, Math.min(tl.M - 1, (y * 12 + 6) - tl.T0), tl)) };
  });
  const body = <>
      {!ok && <div className="banner warn">Your role can view but not change this assumption{d.status === 'locked' ? ' (locked baseline)' : ''}.</div>}
      <fieldset disabled={!ok} style={{ border: 0, padding: 0, margin: 0 }}>
        <div className="grid g3">
          <label className="f">Label<input className="inp" value={d.label} onChange={e => up(x => { x.label = e.target.value; })} /></label>
          <label className="f">Group<input className="inp" list="groups" value={d.group || ''} onChange={e => up(x => { x.group = e.target.value; })} /><datalist id="groups">{(model.groups || []).map(g => <option key={g} value={g} />)}</datalist></label>
          <label className="f">Unit<select className="inp" value={d.unit} onChange={e => up(x => { x.unit = e.target.value as Driver['unit']; x.kind = x.unit === 'date' ? 'date' : x.unit === 'pct' ? 'rate' : 'value'; })}>{UNITS.map(u => <option key={u}>{u}</option>)}</select></label>
        </div>
        <h3 className="mt16">Value by market</h3>
        <div className="row wrap mt8">{model.markets.map(g => <label key={g.id} className="f">{g.name}<ValueCell d={d} market={g.id} disabled={!ok} /></label>)}
          <span className="tiny muted">{d.unit === 'pct' ? 'Enter percentages (e.g. 35 for 35%).' : d.unit === 'date' ? 'YYYY-MM; leave empty where it does not apply.' : ''}</span></div>
        {d.kind !== 'date' && <>
          <h3 className="mt16">How it moves over time</h3>
          <div className="row wrap mt8">
            <select className="inp sm" style={{ width: 190 }} value={p.method} onChange={e => setPath({ method: e.target.value as TimePath['method'] })}>{Object.entries(PATH_LABEL).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
            {p.method !== 'flat' && <><span className="small muted">Editing market</span><select className="inp sm" style={{ width: 140 }} value={mk} onChange={e => setMk(e.target.value)}>{model.markets.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}</select>
              <label className="row small">From <input className="inp sm" style={{ width: 90 }} placeholder={model.timeline.start} value={(pick(p.from, mk) as string) || ''} onChange={e => setPath({ ...p, from: mv(p.from, e.target.value || undefined) as never })} /></label>
              <label className="row small"><input type="checkbox" checked={p.granularity === 'year'} onChange={e => setPath({ ...p, granularity: e.target.checked ? 'year' : undefined })} />Change once per year</label></>}
          </div>
          {p.method === 'growth' && <div className="row wrap mt8"><label className="f">Annual growth % ({mk})<input className="inp sm num" style={{ width: 100 }} value={((pick(p.growth, mk) as number) ?? 0) * 100} onChange={e => setPath({ ...p, growth: mv(p.growth, Number(e.target.value) / 100) as never })} /></label>
            <label className="f">Compounding<select className="inp sm" value={p.step || 'annual'} onChange={e => setPath({ ...p, step: e.target.value as 'annual' })}><option value="annual">Each year</option><option value="continuous">Monthly</option></select></label></div>}
          {p.method === 'target' && <div className="row wrap mt8">
            <label className="f">Target ({mk}){<input className="inp sm num" style={{ width: 100 }} value={toInput(d, pick(p.to, mk))} onChange={e => setPath({ ...p, to: mv(p.to, fromInput(d, e.target.value)) as never })} />}</label>
            <label className="f">Reached by (YYYY or YYYY-MM)<input className="inp sm" style={{ width: 110 }} value={(pick(p.by, mk) as string) || ''} onChange={e => setPath({ ...p, by: mv(p.by, e.target.value || undefined) as never })} /></label>
            <label className="f">Shape<select className="inp sm" value={p.curve || 's'} onChange={e => setPath({ ...p, curve: e.target.value as 's' })}><option value="s">S-curve</option><option value="linear">Linear</option><option value="fast">Fast, then flattening</option><option value="slow">Slow, then accelerating</option></select></label></div>}
          {p.method === 'diffusion' && <><div className="row wrap mt8">
            <label className="f">Peak ({mk})<input className="inp sm num" style={{ width: 100 }} value={toInput(d, pick(p.to, mk))} onChange={e => setPath({ ...p, to: mv(p.to, fromInput(d, e.target.value)) as never })} /></label>
            <label className="f">Time to peak (months)<input className="inp sm num" style={{ width: 110 }} value={(pick(p.months, mk) as number) ?? 24} onChange={e => setPath({ ...p, months: mv(p.months, e.target.value === '' ? undefined : Math.max(0, Number(e.target.value) || 0)) as never })} /></label>
            <label className="f">Uptake speed<select className="inp sm" value={(pick(p.speed, mk) as string) || 'slow'} onChange={e => setPath({ ...p, speed: mv(p.speed, e.target.value) as never })}><option value="slow">Slow (S-curve)</option><option value="medium">Medium (blend)</option><option value="fast">Fast (quick start)</option></select></label></div>
            <div className="tiny muted mt8">Moves from the value above to the peak, starting at <b>From</b>. Slow is an S-curve at 15% of peak a quarter of the way to time to peak; Fast rises quickly from the start; Medium averages the two. Both reach 97% of peak at time to peak. Each month uses that month's average, and time to peak converts to years as (months − 1) ÷ 15 (24 months = 1.53 years), both as in the Excel <span className="mono">Diffusion()</span> sheet.</div></>}
          {(p.method === 'points' || p.method === 'steps') && <div className="row wrap mt8">{years.filter((_, i) => i < 16).map(y => {
            const P = (p.points && (p.points[mk] || p.points.all)) || {};
            return <label key={y} className="f" style={{ width: 74 }}>{y}<input className="inp sm num" value={P[y] != null ? toInput(d, P[y]) : ''} onChange={e => { const v = fromInput(d, e.target.value); const np = { ...(p.points || {}) }; const row = { ...(np[mk] || np.all || {}) }; if (v == null) delete row[y]; else row[y] = v as number; np[mk] = row; setPath({ ...p, points: np }); }} /></label>;
          })}</div>}
          {p.method === 'monthly' && <label className="f mt8">Monthly values for {mk}, comma-separated from {model.timeline.start}
            <textarea className="inp mono" rows={3} defaultValue={((p.series && (p.series[mk] || p.series.all)) || []).join(', ')} onBlur={e => setPath({ ...p, series: { ...(p.series || {}), [mk]: e.target.value.split(/[,\s]+/).filter(Boolean).map(Number) } })} /></label>}
          {preview && <div className="mt16"><LineChart size="sm" labels={monthly ? mLabels : years.map(String)} sets={preview} fmt={d.unit === 'pct' ? 'pct' : 'num'} /></div>}
        </>}
        <h3 className="mt16">Evidence & governance</h3>
        <div className="grid g3 mt8">
          <label className="f" style={{ gridColumn: 'span 2' }}>Source<input className="inp" value={d.source || ''} onChange={e => up(x => { x.source = e.target.value; })} /></label>
          <label className="f">Owner<input className="inp" value={d.owner || ''} onChange={e => up(x => { x.owner = e.target.value; })} /></label>
          <label className="f">Confidence<select className="inp" value={d.confidence || 'medium'} onChange={e => up(x => { x.confidence = e.target.value as 'high'; })}><option>high</option><option>medium</option><option>low</option></select></label>
          <label className="f">Status<select className="inp" value={d.status || 'confirmed'} onChange={e => up(x => { x.status = e.target.value as 'confirmed'; })}><option value="confirmed">Confirmed</option><option value="draft">To review</option><option value="needs">Needs a value</option><option value="locked">Locked baseline</option></select></label>
          <label className="f">Tags (comma-separated)<input className="inp" value={(d.tags || []).join(', ')} onChange={e => up(x => { x.tags = e.target.value.split(',').map(s => s.trim()).filter(Boolean); })} /></label>
          <label className="f">Uncertainty low %<input className="inp num" value={d.range ? d.range.low * 100 : ''} placeholder={({ high: '10', medium: '20', low: '30' } as Record<string, string>)[d.confidence || 'medium']} onChange={e => up(x => { const v = Number(e.target.value); x.range = e.target.value === '' ? undefined : { low: v / 100, high: x.range?.high ?? v / 100 }; })} /></label>
          <label className="f">Uncertainty high %<input className="inp num" value={d.range ? d.range.high * 100 : ''} onChange={e => up(x => { const v = Number(e.target.value); x.range = e.target.value === '' ? undefined : { low: x.range?.low ?? v / 100, high: v / 100 }; })} /></label>
          <label className="row small" style={{ alignSelf: 'end' }}><input type="checkbox" checked={model.uncertain.includes(id)} onChange={e => edit(m => { m.uncertain = e.target.checked ? [...m.uncertain, id] : m.uncertain.filter(x => x !== id); })} />Include in tornado and Monte Carlo</label>
        </div>
        <label className="f mt8">Notes<textarea className="inp" rows={2} value={d.notes || ''} onChange={e => up(x => { x.notes = e.target.value; })} /></label>
      </fieldset>
      <div className="row mt8"><Status s={d.status} /><span className="tiny muted">id <span className="mono">{d.id}</span></span></div>
  </>;
  if (inline) return <div className="dinsp"><div className="row between dinsp-h"><h2 style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{d.label}</h2><button className="btn sm ghost" onClick={onClose} aria-label="Close">✕</button></div><div className="dinsp-b">{body}</div></div>;
  return <Modal title={d.label} onClose={onClose} wide footer={<button className="btn pri" onClick={onClose}>Done</button>}>{body}</Modal>;
}

/** Editor for a list of multiplicative factors (driver × optional uptake curve or launch ramp). */
export function FactorList({ value, onChange, disabled }: { value: Factor[]; onChange: (f: Factor[]) => void; disabled?: boolean }) {
  const set = (i: number, f: Factor) => onChange(value.map((x, j) => (j === i ? f : x)));
  return <div className="stack">
    {value.map((f, i) => <div key={i} className="card" style={{ padding: 10 }}>
      <div className="row"><span className="small muted">×</span><div className="grow"><DriverSelect value={f.driver} onChange={v => v && set(i, { ...f, driver: v })} kind="number" disabled={disabled} /></div>
        <button className="btn sm ghost danger" disabled={disabled} onClick={() => onChange(value.filter((_, j) => j !== i))} aria-label="Remove factor">✕</button></div>
      <div className="row wrap mt8 small">
        <label className="row"><input type="checkbox" disabled={disabled} checked={!!f.uptake} onChange={e => set(i, { ...f, uptake: e.target.checked ? { launch: '', t2p: '', curve: 's' } : undefined })} />Uptake curve from launch</label>
        <label className="row"><input type="checkbox" disabled={disabled} checked={!!f.ramp} onChange={e => set(i, { ...f, ramp: e.target.checked ? { launch: '', months: 12 } : undefined })} />Linear ramp after launch</label>
        <label className="row"><input type="checkbox" disabled={disabled} checked={!!f.invert} onChange={e => set(i, { ...f, invert: e.target.checked || undefined })} />Divide by</label>
        <label className="row">Cap<input className="inp sm num" style={{ width: 64 }} disabled={disabled} value={f.max ?? ''} onChange={e => set(i, { ...f, max: e.target.value === '' ? undefined : Number(e.target.value) })} /></label>
      </div>
      {f.uptake && <div className="grid g3 mt8">
        <label className="f">Launch date<DriverSelect kind="date" value={f.uptake.launch} disabled={disabled} onChange={v => set(i, { ...f, uptake: { ...f.uptake!, launch: v || '' } })} /></label>
        <label className="f">Years to peak<DriverSelect kind="number" value={f.uptake.t2p} disabled={disabled} onChange={v => set(i, { ...f, uptake: { ...f.uptake!, t2p: v || '' } })} /></label>
        <label className="f">Curve<select className="inp sm" disabled={disabled} value={f.uptake.curve || 's'} onChange={e => set(i, { ...f, uptake: { ...f.uptake!, curve: e.target.value as 's' } })}>{['s', 'bass', 'gompertz', 'fast', 'linear', 'slow', 'custom'].map(c => <option key={c}>{c}</option>)}</select></label>
        {f.uptake.curve === 'custom' && <label className="f" style={{ gridColumn: 'span 3' }}>Analog: share of peak at launch, year 1, 2, … (comma-separated)<input className="inp sm" disabled={disabled} defaultValue={(f.uptake.points || []).join(', ')} onBlur={e => set(i, { ...f, uptake: { ...f.uptake!, points: e.target.value.split(/[,\s]+/).filter(Boolean).map(Number) } })} /></label>}
      </div>}
      {f.ramp && <div className="grid g3 mt8">
        <label className="f">Launch date<DriverSelect kind="date" value={f.ramp.launch} disabled={disabled} onChange={v => set(i, { ...f, ramp: { ...f.ramp!, launch: v || '' } })} /></label>
        <label className="f">Starting value<DriverSelect allowNone kind="number" value={f.ramp.from} disabled={disabled} onChange={v => set(i, { ...f, ramp: { ...f.ramp!, from: v } })} /></label>
        <label className="f">Months to full<input className="inp sm num" disabled={disabled} value={typeof f.ramp.months === 'number' ? f.ramp.months : ''} placeholder={typeof f.ramp.months === 'string' ? f.ramp.months : ''} onChange={e => set(i, { ...f, ramp: { ...f.ramp!, months: Number(e.target.value) || 12 } })} /></label>
      </div>}
    </div>)}
    <button className="btn sm" disabled={disabled} onClick={() => onChange([...value, { driver: '' }])}>Add factor</button>
  </div>;
}

/** Values the copilot was not sure of carry a Verify mark. Ticking it records who checked it and when (saved and audited). */
export interface VerifyEntry { confidence: 'low' | 'medium'; by: string; at: string; accepted?: string; verifiedBy?: string; verifiedAt?: string }
export function VerifyMark({ k }: { k: string }) {
  const { model, edit } = useWS();
  const { me, can } = useSession();
  const v = (model.meta.verify as Record<string, VerifyEntry> | undefined)?.[k];
  if (!v) return null;
  const done = !!v.verifiedBy;
  const toggle = (e: React.MouseEvent) => {
    e.preventDefault(); e.stopPropagation();
    edit(m => { const x = (m.meta.verify as Record<string, VerifyEntry>)[k]; if (done) { delete x.verifiedBy; delete x.verifiedAt; } else { x.verifiedBy = me.name; x.verifiedAt = new Date().toISOString(); } });
  };
  const when = (s?: string) => s ? new Date(s).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '';
  return <button type="button" className={'vmark ' + (done ? 'ok' : v.confidence)} disabled={!can('inputs')} onClick={toggle}
    title={done ? `Verified by ${v.verifiedBy} on ${when(v.verifiedAt)}. Click to mark as needing verification again.` : `Filled by the ${v.by} (${v.confidence} confidence)${v.accepted ? `, accepted by ${v.accepted}` : ''}. Check it, then tick to record that it is verified.`}
    aria-label={done ? 'Verified' : 'Needs verification'}>
    <span className="box" aria-hidden>{done ? '✓' : ''}</span>{done ? 'Verified' : 'Verify'}</button>;
}
