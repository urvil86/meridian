import { useCallback, useEffect, useState } from 'react';
import { bridge, type Model } from '@meridian/engine';
import { useWS } from '../pages/Workspace';
import { useSession } from '../App';
import { api, type AuditRow, type Version } from '../api';
import { ConfirmButton, Modal, PageHead, Status, Tabs, toast } from '../components/ui';
import { money, signed, when } from '../format';
import { RunsTable, StartRun, type RunRow } from '../pages/Agents';

export default function Review() {
  const { model, id, doc, dirty, cur, scenarioId, reload } = useWS();
  const { can, me } = useSession();
  const [tab, setTab] = useState<'versions' | 'bridge' | 'audit' | 'actuals' | 'export'>('versions');
  const [versions, setVersions] = useState<Version[]>([]), [audit, setAudit] = useState<AuditRow[]>([]);
  const [saveOpen, setSaveOpen] = useState(false), [label, setLabel] = useState(''), [note, setNote] = useState('');
  const load = useCallback(() => { api.get<Version[]>(`/forecasts/${id}/versions`).then(setVersions).catch(() => {}); api.get<AuditRow[]>(`/forecasts/${id}/audit`).then(setAudit).catch(() => {}); }, [id]);
  useEffect(load, [load, doc.rev]);
  // approve / reject take a note in a small dialog (reject needs a reason); the browser's prompt() is not used
  const [decide, setDecide] = useState<{ v: Version; a: 'approve' | 'reject' } | null>(null), [why, setWhy] = useState('');
  const act = async (v: Version, a: string, n?: string) => {
    try { await api.post(`/forecasts/${id}/versions/${v.id}/${a}`, { note: n || undefined }); toast(`${v.label}: ${a} done`); if (a === 'restore') await reload(); load(); } catch (e) { toast((e as Error).message, true); }
  };
  const saveVersion = async () => {
    try { await api.post(`/forecasts/${id}/versions`, { label, note, scenarioId }); toast('Version saved'); setSaveOpen(false); setLabel(''); setNote(''); load(); } catch (e) { toast((e as Error).message, true); }
  };
  /* bridge from a version to the working model, computed in the browser with the same engine */
  const [bv, setBv] = useState(''), [br, setBr] = useState<ReturnType<typeof bridge> | null>(null);
  useEffect(() => { if (!bv) { setBr(null); return; } api.get<Version & { model: Model }>(`/forecasts/${id}/versions/${bv}`).then(v => setBr(bridge(v.model, model, { scenarioId }, 'cumNet'))).catch(e => toast(e.message, true)); }, [bv, id, model, scenarioId]);
  useEffect(() => { if (!bv && versions.length) setBv((versions.find(v => v.status === 'published') || versions[0]).id); }, [versions, bv]);
  const [csv, setCsv] = useState(''), [boundary, setBoundary] = useState('');
  const [runs, setRuns] = useState<RunRow[]>([]), [agentLoad, setAgentLoad] = useState(false);
  useEffect(() => { if (tab === 'actuals') api.get<RunRow[]>(`/runs?forecastId=${id}`).then(setRuns).catch(() => {}); }, [tab, id]);
  const upload = async () => {
    if (dirty) { toast('Save or discard your edits before loading actuals.', true); return; }
    try { const r = await api.post<{ rows: number; boundary: string }>(`/forecasts/${id}/actuals`, { csv, boundary: boundary || undefined }); toast(`Loaded ${r.rows} rows through ${r.boundary}`); setCsv(''); await reload(); }
    catch (e) { const er = e as Error & { body?: { errors?: string[] } }; toast(er.message + (er.body?.errors ? ': ' + er.body.errors.slice(0, 3).join('; ') : ''), true); }
  };
  const maxAbs = br ? Math.max(1, br.start, br.end, ...br.steps.map(s => s.value)) : 1;
  return <>
    <PageHead title="Review & versions" lede="Save immutable versions, take them through submit → approve → publish, explain what moved since the last version, load actuals and export."
      right={can('save') && <button className="btn amber" disabled={dirty} title={dirty ? 'Save your edits first' : ''} onClick={() => setSaveOpen(true)}>Save version</button>} />
    <Tabs value={tab} onChange={setTab} options={[['versions', 'Versions'], ['bridge', 'Bridge'], ['audit', 'Audit trail'], ['actuals', 'Actuals'], ['export', 'Export']]} />
    {tab === 'versions' && <div className="card flush tbl-wrap"><table className="t">
      <thead><tr><th>#</th><th>Version</th><th>Status</th><th className="r">Cumulative net</th><th>Saved</th><th>Decision</th><th>Hash</th><th /></tr></thead>
      <tbody>{versions.length === 0 && <tr><td colSpan={9} className="empty">No versions yet. Save one to start the approval workflow.</td></tr>}
        {versions.map(v => <tr key={v.id}><td>{v.number}</td><td><b>{v.label}</b><div className="tiny muted">{v.note}</div></td><td><Status s={v.status} /></td>
          <td className="r">{money(v.kpis?.cumNet, cur)}</td>
          <td className="small">{v.createdBy}<div className="tiny muted">{when(v.createdAt)}</div></td>
          <td className="small">{v.decidedBy ? <>{v.decidedBy}<div className="tiny muted">{v.decidedAt && when(v.decidedAt)}{v.decisionNote ? ` · ${v.decisionNote}` : ''}</div></> : '–'}</td>
          <td className="mono tiny">{v.runHash}</td>
          <td><div className="row" style={{ justifyContent: 'flex-end' }}>
            {can('save') && ['saved', 'rejected'].includes(v.status) && <button className="btn sm" onClick={() => act(v, 'submit')}>Submit</button>}
            {can('approve') && v.status === 'submitted' && v.createdBy !== me.name && <button className="btn sm pri" onClick={() => { setWhy(''); setDecide({ v, a: 'approve' }); }}>Approve</button>}
            {can('approve') && ['submitted', 'approved'].includes(v.status) && <button className="btn sm danger" onClick={() => { setWhy(''); setDecide({ v, a: 'reject' }); }}>Reject</button>}
            {can('publish') && v.status === 'approved' && <button className="btn sm amber" onClick={() => act(v, 'publish')}>Publish</button>}
            <a className="btn sm ghost" href={`/api/forecasts/${id}/export.xlsx?version=${v.id}`}>Excel</a>
            {can('flow') && <ConfirmButton className="btn sm ghost" label="Restore" question={<>Replace the working draft with {v.label}? The current draft stays in the audit trail.</>} onConfirm={() => act(v, 'restore')} />}
          </div></td></tr>)}</tbody></table></div>}
    {tab === 'bridge' && <div className="card">
      <div className="row"><span className="small">From</span><select className="inp sm" style={{ width: 260 }} value={bv} onChange={e => setBv(e.target.value)}>{versions.map(v => <option key={v.id} value={v.id}>{v.label} ({v.status})</option>)}</select><span className="small">to the working draft{dirty ? ' (with unsaved edits)' : ''} · cumulative net</span></div>
      {!br ? <div className="empty">{versions.length ? 'Computing…' : 'Save a version first.'}</div> : <>
        <div className="wf mt16">{[{ label: 'Start', value: br.start, delta: 0, total: true }, ...br.steps.map(s => ({ ...s, total: false })), { label: 'Now', value: br.end, delta: 0, total: true }].map((s, i, arr) => {
          const prev = i ? arr[i - 1].value : 0, lo = s.total ? 0 : Math.min(prev, s.value), hi = s.total ? s.value : Math.max(prev, s.value);
          return <div key={i} className="stack" style={{ flex: 1, alignItems: 'center', height: '100%', justifyContent: 'flex-end', gap: 4 }}>
            <div className="tiny">{s.total ? money(s.value, cur) : signed(s.delta, cur)}</div>
            <div style={{ width: '70%', height: `${((hi - lo) / maxAbs) * 170 + 2}px`, marginBottom: `${(lo / maxAbs) * 170}px`, background: s.total ? 'var(--s1)' : s.delta >= 0 ? 'var(--good)' : 'var(--bad)', borderRadius: 3 }} />
            <div className="tiny muted" style={{ textAlign: 'center', minHeight: 30 }}>{s.label}</div></div>;
        })}</div>
        <div className="tiny muted">Changes are applied in order (assumption groups, then events, scenarios, actuals, structure); each bar is the change in cumulative net from that step.</div></>}
    </div>}
    {tab === 'audit' && <div className="card flush tbl-wrap"><table className="t"><thead><tr><th>When</th><th>Who</th><th>What</th><th>Detail</th></tr></thead>
      <tbody>{audit.map(a => <tr key={a.id}><td className="small muted" style={{ whiteSpace: 'nowrap' }}>{when(a.at)}</td><td className="small">{a.user_name}<div className="tiny muted">{a.role}</div></td><td>{a.action}</td>
        <td className="tiny">{a.detail?.changes?.slice(0, 4).map((c, i) => <div key={i}>{c.what}</div>)}{a.detail?.changes && a.detail.changes.length > 4 && <div className="muted">+{a.detail.changes.length - 4} more</div>}
          {typeof a.detail?.after === 'number' && <div className="muted">cumulative net {typeof a.detail.before === 'number' ? `${money(a.detail.before, cur)} → ` : ''}{money(a.detail.after, cur)}</div>}</td></tr>)}</tbody></table></div>}
    {tab === 'actuals' && <div className="card stack gap16" style={{ marginBottom: 16 }}><div className="row between"><div><h3>Load any file or dataset with the agent</h3><p className="small muted" style={{ margin: '4px 0 0' }}>Upload an extract in any layout (title rows, months as columns, country names, units in thousands) or pick a warehouse dataset. The agent profiles it, maps it to this forecast, checks it against the plan and asks you to approve before anything loads.</p></div>{can('actuals') && <button className="btn amber" onClick={() => setAgentLoad(true)}>Load with the agent</button>}</div><RunsTable rows={runs} compact /></div>}
    {agentLoad && <StartRun preset="load_data" forecastId={id} onClose={() => setAgentLoad(false)} />}
    {tab === 'actuals' && <div className="card stack gap16">
      <div><h3>Load actuals</h3><p className="small muted" style={{ marginTop: 4 }}>CSV with columns <span className="mono">target, market, month, value</span>. <span className="mono">target</span> is a flow block id (its output is replaced up to the boundary and the plan after it is re-anchored to actual ÷ model, decaying over {model.actuals?.decayMonths ?? 9} months) or <span className="mono">net</span> for net revenue.</p></div>
      {model.actuals && <div className="banner">Actuals loaded through <b>{model.actuals.boundary}</b> for {Object.keys(model.actuals.nodes || {}).join(', ') || 'net revenue'}.</div>}
      <div className="row wrap"><label className="btn">Choose CSV file<input type="file" accept=".csv,text/csv" hidden onChange={async e => { const f = e.target.files?.[0]; if (f) setCsv(await f.text()); }} /></label>
        <label className="row small">Boundary (optional) <input className="inp sm" style={{ width: 100 }} placeholder="YYYY-MM" value={boundary} onChange={e => setBoundary(e.target.value)} /></label></div>
      <textarea className="inp mono" rows={6} placeholder={`target,market,month,value\n${model.flow.roots[0]?.children?.[0]?.id || 'block_id'},${model.markets[0].id},2026-09,1234`} value={csv} onChange={e => setCsv(e.target.value)} />
      <div><button className="btn pri" disabled={!csv.trim() || !can('actuals')} onClick={upload}>Load actuals</button></div>
    </div>}
    {tab === 'export' && <div className="grid g3">
      <div className="card"><h3>Excel workbook</h3><p className="small muted">Summary, annual and monthly by market, flow blocks, assumptions, events, scenarios and checks.</p><a className="btn pri mt8" href={`/api/forecasts/${id}/export.xlsx?scenario=${scenarioId}`}>Download .xlsx</a></div>
      <div className="card"><h3>Model file</h3><p className="small muted">The complete model as JSON. Import it into any Meridian workspace to reproduce every number.</p><a className="btn mt8" href={`/api/forecasts/${id}/export.json`}>Download model</a></div>
      <div className="card"><h3>API</h3><p className="small muted">Run this forecast from other systems:</p><code className="mono tiny" style={{ display: 'block', whiteSpace: 'pre-wrap' }}>POST /api/forecasts/{id}/run{'\n'}{'{ "scenarioId": "base" }'}</code></div>
    </div>}
    {decide && <Modal title={(decide.a === 'reject' ? 'Reject ' : 'Approve ') + decide.v.label} onClose={() => setDecide(null)} footer={<><button className="btn" onClick={() => setDecide(null)}>Cancel</button><button className={'btn ' + (decide.a === 'reject' ? 'danger' : 'pri')} disabled={decide.a === 'reject' && !why.trim()} onClick={async () => { const d = decide; setDecide(null); await act(d.v, d.a, why.trim()); }}>{decide.a === 'reject' ? 'Reject' : 'Approve'}</button></>}>
      <label className="f">{decide.a === 'reject' ? 'Why is it rejected?' : 'Approval note (optional)'}<textarea className="inp" rows={3} value={why} onChange={e => setWhy(e.target.value)} autoFocus placeholder={decide.a === 'reject' ? 'What needs to change before it can be approved' : ''} /></label>
      <p className="tiny muted">{decide.a === 'reject' ? 'The reason goes to the audit trail and the author can resubmit after changes.' : 'The note is kept with the approval in the audit trail.'}</p>
    </Modal>}
    {saveOpen && <Modal title="Save version" onClose={() => setSaveOpen(false)} footer={<><button className="btn" onClick={() => setSaveOpen(false)}>Cancel</button><button className="btn pri" disabled={!label} onClick={saveVersion}>Save</button></>}>
      <label className="f">Label<input className="inp" value={label} onChange={e => setLabel(e.target.value)} placeholder="e.g. LRP27 · v1" autoFocus /></label>
      <label className="f mt8">Note<textarea className="inp" rows={3} value={note} onChange={e => setNote(e.target.value)} /></label>
      <p className="tiny muted">A version is an immutable snapshot of the whole model with its run hash. Hash now: <span className="mono">{doc.hash}</span></p>
    </Modal>}
  </>;
}
