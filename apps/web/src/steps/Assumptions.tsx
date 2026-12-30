import { Fragment, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { plausibility, pick, pathAt, timelineOf } from '@meridian/engine';
import { useWS } from '../pages/Workspace';
import { useSession } from '../App';
import { PageHead, Pill, Modal } from '../components/ui';
import { DriverEditor, ValueCell, pathText, useDriverPerm, newDriverId, UNITS, type VerifyEntry } from './common';
import type { Driver, Model } from '@meridian/engine';

const STATUS: Record<string, [string, string]> = { confirmed: ['Confirmed', 'var(--good)'], draft: ['To review', 'var(--amber)'], needs: ['Needs a value', 'var(--bad)'], locked: ['Locked', 'var(--accent)'] };
const missingIn = (d: Driver, g: string) => d.kind !== 'date' && pick(d.value as never, g) == null;

/** A tiny line of the yearly path in one market, so the shape over time reads at a glance. */
function Spark({ d, m, g }: { d: Driver; m: Model; g: string }) {
  const tl = useMemo(() => timelineOf(m), [m]);
  if (d.kind === 'date' || !d.path || d.path.method === 'flat') return <svg width="64" height="18" aria-hidden><line x1="2" y1="9" x2="62" y2="9" stroke="var(--line-2)" strokeWidth="1.5" /></svg>;
  const base = Number(pick(d.value as never, g)) || 0, n = Math.min(12, Math.ceil(tl.M / 12));
  const ys = Array.from({ length: n }, (_, i) => pathAt(d.path, base, g, Math.min(tl.M - 1, i * 12 + 6), tl));
  const lo = Math.min(...ys), hi = Math.max(...ys), sp = hi - lo || 1;
  const pts = ys.map((y, i) => `${2 + (i / Math.max(1, n - 1)) * 60},${16 - ((y - lo) / sp) * 14}`).join(' ');
  return <svg width="64" height="18" aria-hidden><polyline points={pts} fill="none" stroke="var(--accent)" strokeWidth="1.5" strokeLinejoin="round" /></svg>;
}

export default function Assumptions() {
  const { model, doc, cur, edit, market, askCopilot } = useWS();
  const { can } = useSession();
  const allowed = useDriverPerm();
  const [params] = useSearchParams();
  const [q, setQ] = useState(''), [st, setSt] = useState(() => params.get('missing') ? 'miss:' + params.get('missing') : 'all'), [open, setOpen] = useState<string | null>(null), [adding, setAdding] = useState(false);
  const all = Object.values(model.drivers);
  const sparkMk = market === 'ALL' ? model.markets[0].id : market;
  const missing = model.markets.map(g => [g.id, all.filter(d => missingIn(d, g.id)).length] as const).filter(([, n]) => n > 0);
  const counts = all.reduce((a, d) => { a[d.status || 'confirmed'] = (a[d.status || 'confirmed'] || 0) + 1; return a; }, {} as Record<string, number>);
  const toReview = (counts.draft || 0) + (counts.needs || 0);
  const verify = Object.values((model.meta.verify as Record<string, VerifyEntry> | undefined) || {}).filter(v => !v.verifiedBy).length;
  const groups = useMemo(() => {
    const ds = all.filter(d => (st === 'all' || (st === 'open' ? d.status === 'draft' || d.status === 'needs' : st.startsWith('miss:') ? missingIn(d, st.slice(5)) : (d.status || 'confirmed') === st))
      && (!q || (d.label + d.id + (d.source || '')).toLowerCase().includes(q.toLowerCase())));
    const order = model.groups || [];
    const g = new Map<string, Driver[]>();
    for (const d of ds) { const k = d.group || 'Other'; if (!g.has(k)) g.set(k, []); g.get(k)!.push(d); }
    return [...g.entries()].sort((a, b) => ((order.indexOf(a[0]) + 1) || 99) - ((order.indexOf(b[0]) + 1) || 99));
  }, [model, q, st]); // eslint-disable-line react-hooks/exhaustive-deps
  const flags = (d: Driver) => model.markets.flatMap(g => { const before = doc.model.drivers[d.id] ? Number(pick(doc.model.drivers[d.id].value as never, g.id)) : null; return plausibility(model, d.id, g.id, before).map(w => `${g.id}: ${w}`); });
  const filters: [string, string][] = [['all', `All ${all.length}`], ['open', `Needs review ${toReview}`], ...missing.slice(0, 3).map(([g, n]) => [`miss:${g}`, `Missing ${g} ${n}`] as [string, string]), ['confirmed', `Confirmed ${counts.confirmed || 0}`], ...(counts.locked ? [['locked', `Locked ${counts.locked}`] as [string, string]] : [])];
  return <>
    <PageHead title="Assumptions" lede={<>{all.length} inputs across {model.markets.length} market{model.markets.length > 1 ? 's' : ''}. Edit values in the grid; select a row for its time path, source and governance.</>}
      right={<>{can('inputs') && <button className="btn" onClick={() => setAdding(true)}>Add assumption</button>}</>} />
    {(toReview > 0 || verify > 0) && <div className="agentbar mb16" role="status">
      <span className="ag-dot" aria-hidden />
      <span className="grow"><b>{toReview} assumption{toReview === 1 ? '' : 's'} need{toReview === 1 ? 's' : ''} review</b>{counts.draft ? <span className="muted"> · {counts.draft} drafted by the Agent</span> : null}{verify ? <span className="muted"> · {verify} value{verify > 1 ? 's' : ''} marked Verify</span> : null}</span>
      {st !== 'open' && toReview > 0 && <button className="btn sm" onClick={() => setSt('open')}>Show them</button>}
      {can('inputs') && (counts.draft || 0) > 0 && <button className="btn sm" onClick={() => edit(m => { Object.values(m.drivers).forEach(d => { if (d.status === 'draft' && allowed(d)) d.status = 'confirmed'; }); })}>Confirm all I can edit</button>}
      <button className="btn sm" onClick={() => askCopilot('Go through the assumptions that still need review in this forecast. For each, say whether the value looks right against analogs and sources, and propose corrections where it does not.')}>Ask the Agent</button>
    </div>}
    <div className="row wrap mb16" style={{ gap: 12 }}>
      <div className="seg" role="group" aria-label="Filter">{filters.map(([k, l]) => <button key={k} className={st === k ? 'on' : ''} onClick={() => setSt(k)}>{l}</button>)}</div>
      <span className="grow" />
      <input className="inp" style={{ maxWidth: 280 }} placeholder="Search label, id or source" value={q} onChange={e => setQ(e.target.value)} aria-label="Search assumptions" />
    </div>
    <div className={'agrid' + (open ? ' with-insp' : '')}>
      <div className="card flush tbl-wrap">
        {!groups.length ? <div className="empty">No assumptions match.</div> :
          <table className="t at">
            <thead><tr><th>Assumption</th>{model.markets.map(g => <th key={g.id} className="r">{g.id}</th>)}{!open && <th>Over time <span className="tiny muted">({sparkMk})</span></th>}{!open && <th>Source</th>}<th>Status</th></tr></thead>
            <tbody>{groups.map(([g, ds]) => <Fragment key={g}>
              <tr className="grp"><td colSpan={model.markets.length + (open ? 2 : 4)}>{g} <span className="muted">· {ds.length}</span></td></tr>
              {ds.map(d => { const f = flags(d), s = STATUS[d.status || 'confirmed'] || STATUS.confirmed; return <tr key={d.id} className={open === d.id ? 'sel' : ''} onClick={e => { if (!(e.target as HTMLElement).closest('input, button')) setOpen(d.id); }} style={{ cursor: 'pointer' }}>
                <td style={{ minWidth: 220, maxWidth: 320 }}><div className="alabel">{d.label}</div>
                  {f.length > 0 ? <div className="tiny" style={{ color: 'var(--warn)' }} title={f.join('\n')}>⚠ {f[0]}</div> : <div className="tiny muted mono">{d.id}</div>}</td>
                {model.markets.map(g2 => <td key={g2.id} className="r"><ValueCell d={d} market={g2.id} disabled={!allowed(d)} /></td>)}
                {!open && <td><div className="row" style={{ gap: 8 }}><Spark d={d} m={model} g={sparkMk} /><span className="small muted" style={{ whiteSpace: 'nowrap' }}>{d.kind === 'date' ? '–' : pathText(d, sparkMk, cur)}</span></div></td>}
                {!open && <td className="small muted asrc" title={d.source || ''}>{d.source || <span className="down">No source</span>}</td>}
                <td><span className="sdot"><span style={{ background: s[1] }} />{s[0]}</span></td>
              </tr>; })}
            </Fragment>)}</tbody>
          </table>}
      </div>
      {open && model.drivers[open] && <aside className="card flush ainsp" aria-label="Assumption details"><DriverEditor key={open} id={open} inline onClose={() => setOpen(null)} /></aside>}
    </div>
    {adding && <AddDriver onClose={() => setAdding(false)} onMade={id => { setAdding(false); setOpen(id); }} />}
  </>;
}

function AddDriver({ onClose, onMade }: { onClose: () => void; onMade: (id: string) => void }) {
  const { model, edit } = useWS();
  const [f, setF] = useState({ label: '', id: '', unit: 'pct' as Driver['unit'], group: model.groups?.[0] || '' });
  const id = f.id || newDriverId(model, f.label.toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 24));
  return <Modal title="Add assumption" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn pri" disabled={!f.label || !!model.drivers[id]} onClick={() => { edit(m => { m.drivers[id] = { id, label: f.label, unit: f.unit, kind: f.unit === 'pct' ? 'rate' : f.unit === 'date' ? 'date' : 'value', group: f.group, value: Object.fromEntries(m.markets.map(g => [g.id, null])), status: 'needs', confidence: 'low' }; }); onMade(id); }}>Add</button></>}>
    <div className="grid g2">
      <label className="f">Label<input className="inp" value={f.label} onChange={e => setF({ ...f, label: e.target.value })} autoFocus /></label>
      <label className="f">Id (used in the flow)<input className="inp mono" value={f.id} placeholder={id} onChange={e => setF({ ...f, id: e.target.value.replace(/[^\w]/g, '') })} /></label>
      <label className="f">Unit<select className="inp" value={f.unit} onChange={e => setF({ ...f, unit: e.target.value as Driver['unit'] })}>{UNITS.map(u => <option key={u}>{u}</option>)}</select></label>
      <label className="f">Group<input className="inp" list="groups2" value={f.group} onChange={e => setF({ ...f, group: e.target.value })} /><datalist id="groups2">{(model.groups || []).map(g => <option key={g} value={g} />)}</datalist></label>
    </div>
    {model.drivers[id] && <Pill tone="bad">That id already exists</Pill>}
  </Modal>;
}
