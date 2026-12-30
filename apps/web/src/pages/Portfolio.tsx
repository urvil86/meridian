import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api, type ForecastSummary, type Template } from '../api';
import { Header, useSession } from '../App';
import { Kpi, Modal, PageHead, Pill, toast } from '../components/ui';
import { money, when } from '../format';

export default function Portfolio() {
  const { me, can } = useSession();
  const nav = useNavigate();
  const [rows, setRows] = useState<ForecastSummary[] | null>(null);
  const [q, setQ] = useState(''), [ta, setTa] = useState('all'), [newOpen, setNewOpen] = useState(false), [xlOpen, setXlOpen] = useState(false);
  const [showDeleted, setShowDeleted] = useState(false), [deleted, setDeleted] = useState<ForecastSummary[]>([]);
  const [picked, setPicked] = useState<Set<string>>(new Set()), [erase, setErase] = useState<ForecastSummary[] | null>(null);
  const load = useCallback(() => Promise.all([
    api.get<ForecastSummary[]>('/forecasts').then(setRows),
    api.get<ForecastSummary[]>('/forecasts?deleted=1').then(setDeleted)
  ]).catch(e => toast(e.message, true)), []);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { setPicked(new Set()); }, [showDeleted]);
  const canDelete = can('flow');
  /** Delete moves forecasts to the deleted list (recoverable); erasing for good happens only from there. */
  const setArchived = async (ids: string[], archived: boolean) => {
    const res = await Promise.allSettled(ids.map(id => api.patch(`/forecasts/${id}`, { archived })));
    const bad = res.filter(r => r.status === 'rejected') as PromiseRejectedResult[];
    setPicked(new Set()); await load();
    if (bad.length) { toast((bad[0].reason as Error).message, true); return; }
    const n = ids.length, what = n === 1 ? `"${[...(rows || []), ...deleted].find(r => r.id === ids[0])?.name || 'Forecast'}"` : `${n} forecasts`;
    if (archived) toast(`Deleted ${what}. You can restore ${n === 1 ? 'it' : 'them'} from Deleted.`, false, { label: 'Undo', run: () => setArchived(ids, false) });
    else toast(`Restored ${what}`);
  };
  const eraseNow = async (list: ForecastSummary[]) => {
    const res = await Promise.allSettled(list.map(r => api.del(`/forecasts/${r.id}`)));
    const bad = res.filter(r => r.status === 'rejected') as PromiseRejectedResult[];
    setErase(null); setPicked(new Set()); await load();
    const ok = list.length - bad.length;
    if (bad.length) toast(`${ok ? `Erased ${ok}. ` : ''}${(bad[0].reason as Error).message}`, true);
    else toast(`Permanently deleted ${ok === 1 ? `"${list[0].name}"` : `${ok} forecasts`}`);
  };
  const toggle = (id: string) => setPicked(p => { const n = new Set(p); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const tas = useMemo(() => Array.from(new Set([...(rows || []), ...deleted].map(r => r.meta.therapyArea || 'Other'))), [rows, deleted]);
  const source = showDeleted ? deleted : (rows || []);
  const list = source.filter(r => (ta === 'all' || (r.meta.therapyArea || 'Other') === ta) && (!q || (r.name + ' ' + (r.meta.generic || '') + ' ' + (r.meta.indication || '')).toLowerCase().includes(q.toLowerCase())));
  const active = (rows || []).filter(r => (ta === 'all' || (r.meta.therapyArea || 'Other') === ta) && (!q || (r.name + ' ' + (r.meta.generic || '') + ' ' + (r.meta.indication || '')).toLowerCase().includes(q.toLowerCase())));
  const usd = active.filter(r => r.currency === 'USD' && r.kpis);
  const tot = usd.reduce((s, r) => s + (r.kpis!.cumNet || 0), 0);
  const importFile = async (f: File) => {
    try { const model = JSON.parse(await f.text()); const r = await api.post<{ id: string }>('/forecasts/import', { model }); toast('Imported'); nav(`/f/${r.id}/setup`); }
    catch (e) { toast((e as Error).message, true); }
  };
  const maxCum = Math.max(1, ...active.map(r => r.kpis?.cumNet || 0));
  const published = active.filter(r => r.latestVersion?.status === 'published').length;
  const waiting = (rows || []).flatMap(r => [
    ...(r.pending > 0 ? [{ key: r.id + 'p', to: `/f/${r.id}/forecast`, name: r.name, text: `${r.pending} change${r.pending > 1 ? 's' : ''} from the Agent and market signals to review`, go: 'Review' }] : []),
    ...(r.latestVersion?.status === 'submitted' && can('approve') ? [{ key: r.id + 's', to: `/f/${r.id}/review`, name: r.name, text: `${r.latestVersion.label} submitted for approval`, go: 'Open' }] : [])
  ]);
  const STATUS: Record<string, [string, string]> = { published: ['Published', 'var(--good)'], submitted: ['In review', 'var(--amber)'], approved: ['Approved', 'var(--accent)'], rejected: ['Rejected', 'var(--bad)'] };
  return (
    <div className="app">
      <Header />
      <main><div className="page">
        <PageHead title="Forecasts" lede={`${(rows || []).length} forecasts on one engine. Figures are each forecast's base case.`}
          right={<>
            {can('flow') && <button className="btn" onClick={() => setXlOpen(true)}>New from Excel</button>}
            {can('flow') && <label className="btn" title="A Meridian model exported as JSON">Import JSON<input type="file" accept=".json" hidden onChange={e => e.target.files?.[0] && importFile(e.target.files[0])} /></label>}
            {can('flow') && <button className="btn pri" onClick={() => setNewOpen(true)}>New forecast</button>}
          </>} />
        <div className="grid g2">
          <Kpi label="Cumulative net revenue" value={money(tot)} delta="USD forecasts, each one's 10-year window" />
          <Kpi label="Published" value={`${published} of ${active.length}`} delta={`${active.length - published} still in draft`} />
        </div>
        {waiting.length > 0 && <section className="card flush waiting mt16" aria-label="Waiting on you"><h2>Waiting on you</h2>
          {waiting.slice(0, 6).map(w => <Link key={w.key} to={w.to}><span className="dot" style={{ background: 'var(--amber)' }} /><span className="grow"><b style={{ fontWeight: 600 }}>{w.name}</b> · {w.text}</span><span className="go">{w.go}</span></Link>)}
        </section>}
        <div className="card flush mt16">
          <div className="row wrap" style={{ padding: '12px 16px', gap: 12 }}>
            <div className="seg">{['all', ...tas].map(t => <button key={t} className={ta === t ? 'on' : ''} onClick={() => setTa(t)}>{t === 'all' ? 'All' : t}</button>)}</div>
            <span className="grow" />
            <input className="inp sm" style={{ maxWidth: 260 }} placeholder="Search forecasts" value={q} onChange={e => setQ(e.target.value)} aria-label="Search forecasts" />
            {(deleted.length > 0 || showDeleted) && <button className={'btn sm' + (showDeleted ? ' on' : '')} onClick={() => setShowDeleted(v => !v)}>{showDeleted ? '← Back to forecasts' : `Deleted (${deleted.length})`}</button>}
          </div>
          {showDeleted && <div className="selbar"><span className="muted">Deleted forecasts are hidden from the list, the portfolio totals and the Agent. Restore one to bring it back. Forecasts with an approved or published version can't be erased: they're part of the audit record.</span></div>}
          {canDelete && picked.size > 0 && <div className="selbar"><b>{picked.size} selected</b><span className="grow" />
            <button className="btn sm" onClick={() => setPicked(new Set())}>Clear</button>
            {showDeleted ? <>
              <button className="btn sm" onClick={() => setArchived([...picked], false)}>Restore</button>
              <button className="btn sm danger" onClick={() => setErase(deleted.filter(r => picked.has(r.id)))}>Delete permanently</button>
            </> : <button className="btn sm danger" onClick={() => setArchived([...picked], true)}>Delete</button>}
          </div>}
          <div className="tbl-wrap">
          {!rows ? <div className="empty">Loading…</div> : !list.length ? <div className="empty">{showDeleted ? 'No deleted forecasts.' : 'No forecasts match.'}</div> :
            <table className="t">
              <thead><tr>{canDelete && <th className="pick"><input type="checkbox" aria-label="Select all" checked={list.length > 0 && list.every(r => picked.has(r.id))} onChange={e => setPicked(e.target.checked ? new Set(list.map(r => r.id)) : new Set())} /></th>}<th>Forecast</th><th>Area</th><th>Markets</th><th style={{ minWidth: 220 }}>Cumulative net revenue</th><th>Status</th><th>Updated</th>{canDelete && <th />}</tr></thead>
              <tbody>{list.map(r => { const st = STATUS[r.latestVersion?.status || ''] || ['Draft', 'var(--ink-4)']; return (
                <tr key={r.id} style={{ cursor: 'pointer' }} onClick={() => nav(`/f/${r.id}/forecast`)}>
                  {canDelete && <td className="pick" onClick={e => e.stopPropagation()}><input type="checkbox" aria-label={`Select ${r.name}`} checked={picked.has(r.id)} onChange={() => toggle(r.id)} /></td>}
                  <td style={{ maxWidth: 320 }}><b style={{ fontWeight: 600 }}>{r.name}</b>{r.pending > 0 && <> <Pill tone="warn">{r.pending} to review</Pill></>}<div className="tiny muted" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{[r.meta.generic, r.meta.indication].filter(Boolean).join(' · ')}</div></td>
                  <td className="small">{r.meta.therapyArea || '–'}</td>
                  <td className="small">{r.markets.join(', ')}</td>
                  <td><div className="row" style={{ gap: 10 }}><span className="ibar"><span style={{ width: `${((r.kpis?.cumNet || 0) / maxCum) * 100}%` }} /></span><span className="num small" style={{ width: 64, textAlign: 'right', fontWeight: 550 }}>{money(r.kpis?.cumNet, r.currency)}</span></div></td>

                  <td><span className="sdot"><span style={{ background: st[1] }} />{st[0]}</span>{r.latestVersion ? <div className="tiny muted">{r.latestVersion.label}</div> : null}</td>
                  <td className="tiny muted" style={{ whiteSpace: 'nowrap' }}>{when(r.updatedAt)}<div>{r.owner}</div></td>
                  {canDelete && <td className="r" onClick={e => e.stopPropagation()} style={{ whiteSpace: 'nowrap' }}>{showDeleted
                    ? <><button className="btn sm" onClick={() => setArchived([r.id], false)}>Restore</button> <button className="btn sm danger" onClick={() => setErase([r])}>Delete permanently</button></>
                    : <button className="btn sm ghost rowdel" title={`Delete ${r.name}`} aria-label={`Delete ${r.name}`} onClick={() => setArchived([r.id], true)}>Delete</button>}</td>}
                </tr>); })}</tbody>
            </table>}
          </div>
        </div>
      </div></main>
      {erase && <Modal title={erase.length === 1 ? `Permanently delete "${erase[0].name}"?` : `Permanently delete ${erase.length} forecasts?`} onClose={() => setErase(null)}
        footer={<><button className="btn" onClick={() => setErase(null)}>Cancel</button><button className="btn danger pri" onClick={() => eraseNow(erase)}>Delete permanently</button></>}>
        <p style={{ marginTop: 0 }}>This erases the model, its saved versions, comments and pending Agent changes. <b>It can't be undone.</b> The audit log keeps a record that it existed and who deleted it.</p>
        {erase.length > 1 && <ul className="small">{erase.map(r => <li key={r.id}>{r.name}</li>)}</ul>}
      </Modal>}
      {xlOpen && <FromExcel onClose={() => setXlOpen(false)} onMade={id => nav(`/f/${id}/setup?build=excel`)} />}
      {newOpen && <NewForecast onClose={() => setNewOpen(false)} onMade={id => nav(`/f/${id}/setup`)} />}
    </div>
  );
}

function NewForecast({ onClose, onMade }: { onClose: () => void; onMade: (id: string) => void }) {
  const [ts, setTs] = useState<Template[]>([]), [pick, setPick] = useState('blank'), [name, setName] = useState(''), [busy, setBusy] = useState(false);
  useEffect(() => { api.get<Template[]>('/templates').then(setTs).catch(e => toast(e.message, true)); }, []);
  const make = async () => {
    setBusy(true);
    try { const r = await api.post<{ id: string }>('/forecasts', { templateId: pick, name: name || ts.find(t => t.id === pick)?.name.split(' · ')[0] || 'New forecast' }); onMade(r.id); }
    catch (e) { toast((e as Error).message, true); setBusy(false); }
  };
  return (
    <Modal title="New forecast" onClose={onClose} wide footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn pri" disabled={busy} onClick={make}>Create forecast</button></>}>
      <p className="muted small" style={{ marginTop: 0 }}>A template only chooses which building blocks you start with. Every block, assumption, market and event can be edited afterwards; the engine is the same for every template.</p>
      <label className="f" style={{ maxWidth: 360 }}>Forecast name<input className="inp" value={name} onChange={e => setName(e.target.value)} placeholder="e.g. Brand X · 2L NSCLC · LRP27" /></label>
      <div className="grid g3 mt16">{ts.map(t => (
        <button key={t.id} className="card" style={{ textAlign: 'left', cursor: 'pointer', borderColor: pick === t.id ? 'var(--link)' : undefined, boxShadow: pick === t.id ? '0 0 0 2px color-mix(in srgb, var(--link) 25%, transparent)' : undefined }} onClick={() => setPick(t.id)}>
          <div className="row between"><b>{t.name.split(' · ')[0]}</b><Pill tone={t.kind === 'vaccine' ? 'info' : t.kind === 'blank' ? 'warn' : ''}>{t.therapyArea}</Pill></div>
          <div className="small mt8" style={{ fontWeight: 600 }}>{t.family}</div>
          <div className="tiny muted mt8">{t.description}</div>
          <div className="tiny muted mt8">{t.markets.join(', ')} · {t.blocks} blocks</div>
        </button>))}</div>
    </Modal>
  );
}

/** Start a forecast from an Excel model: the workbook is read here, kept as the source, and the Agent rebuilds it step by step. */
function FromExcel({ onClose, onMade }: { onClose: () => void; onMade: (id: string) => void }) {
  const [file, setFile] = useState<File | null>(null), [name, setName] = useState(''), [busy, setBusy] = useState(false), [err, setErr] = useState('');
  const make = async () => {
    if (!file) return;
    setBusy(true); setErr('');
    try {
      const fd = new FormData(); fd.append('file', file); if (name.trim()) fd.append('name', name.trim());
      const r = await fetch('/api/forecasts/from-excel', { method: 'POST', body: fd, credentials: 'same-origin', headers: { 'x-meridian': '1' } });
      const j = await r.json().catch(() => null);
      if (!r.ok) throw new Error(j?.error || r.statusText);
      toast(`Read ${j.sheets} sheets and ${j.rows} rows${j.timeline ? ` (${j.timeline})` : ''}. The Agent is starting on Setup.`);
      onMade(j.id);
    } catch (e) { setErr((e as Error).message); setBusy(false); }
  };
  return (
    <Modal title="New forecast from an Excel model" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn pri" disabled={!file || busy} onClick={make}>{busy ? 'Reading the workbook…' : 'Read it and start building'}</button></>}>
      <p className="muted small" style={{ marginTop: 0 }}>Meridian reads every sheet, formula and value (macros are never run), keeps the workbook attached as the source, and the Agent rebuilds it with you one step at a time: Setup, then the forecast flow with its assumptions, then events and scenarios. Each step comes to you as a draft to review, and assumptions are linked to the workbook's own rows, so the numbers are copied, not retyped. At the end the forecast is reconciled with the workbook's revenue line year by year.</p>
      <label className="f">Excel model (.xlsx or .xlsm)<input className="inp" type="file" accept=".xlsx,.xlsm" onChange={e => { const f = e.target.files?.[0] || null; setFile(f); if (f && !name) setName(f.name.replace(/\.(xlsx|xlsm)$/i, '').replace(/_+/g, ' ')); }} style={{ paddingTop: 5 }} /></label>
      <label className="f mt8">Forecast name<input className="inp" value={name} onChange={e => setName(e.target.value)} placeholder="Taken from the file name" /></label>
      {err && <div className="small mt8" style={{ color: 'var(--bad)' }}>{err}</div>}
      <div className="tiny muted mt8">Binary workbooks (.xlsb) and old .xls files: save them as .xlsx in Excel first.</div>
    </Modal>
  );
}
