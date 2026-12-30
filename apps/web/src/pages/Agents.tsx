import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, type ForecastSummary } from '../api';
import { Header, useSession } from '../App';
import { Modal, PageHead, Pill, toast } from '../components/ui';
import { num, when } from '../format';

export interface RunRow { id: string; forecast_id: string | null; forecast_name: string | null; workflow: string; title: string; status: string; stage: string | null; llm: string | null; started_by_name: string; created_at: string; updated_at: string; error: string | null; pending_gate: string | null; failed_checks: number }
interface Step { id: number; stage: string; kind: string; title: string; detail: any; status: string | null; at: string; decided_by_name: string | null }
interface RunDetail extends RunRow { input: Record<string, unknown>; stages: { id: string; name: string }[]; steps: Step[] }
interface Wf { id: string; name: string; description: string; stages: string[] }

export const RUN_TONE: Record<string, '' | 'good' | 'warn' | 'bad' | 'info'> = { running: 'info', awaiting_approval: 'warn', completed: 'good', failed: 'bad', rejected: 'bad', cancelled: '' };
export const RUN_TEXT: Record<string, string> = { running: 'Running', awaiting_approval: 'Needs approval', completed: 'Completed', failed: 'Failed', rejected: 'Rejected', cancelled: 'Cancelled' };
export const RunStatus = ({ s }: { s: string }) => <Pill tone={RUN_TONE[s] || ''}>{RUN_TEXT[s] || s}</Pill>;

export function RunsTable({ rows, compact }: { rows: RunRow[]; compact?: boolean }) {
  const nav = useNavigate();
  if (!rows.length) return <div className="empty small">No agent runs yet.</div>;
  return <table className="t"><thead><tr><th>Run</th>{!compact && <th>Forecast</th>}<th>Status</th><th>Stage</th>{!compact && <th>Model</th>}<th>Started</th></tr></thead>
    <tbody>{rows.map(r => <tr key={r.id} style={{ cursor: 'pointer' }} onClick={() => nav(`/agents/${r.id}`)}>
      <td><b>{r.title}</b>{r.pending_gate && <div className="tiny" style={{ color: 'var(--warn)' }}>⏸ {r.pending_gate}</div>}{r.error && <div className="tiny down">{r.error.slice(0, 120)}</div>}</td>
      {!compact && <td className="small">{r.forecast_name || '—'}</td>}
      <td><RunStatus s={r.status} />{r.failed_checks > 0 && <div className="tiny down">{r.failed_checks} failed check{r.failed_checks > 1 ? 's' : ''}</div>}</td>
      <td className="small muted">{r.stage || '—'}</td>
      {!compact && <td className="tiny muted mono">{r.llm || 'deterministic only'}</td>}
      <td className="small muted">{r.started_by_name}<div className="tiny">{when(r.created_at)}</div></td></tr>)}</tbody></table>;
}

export function StartRun({ onClose, forecastId, preset }: { onClose: () => void; forecastId?: string; preset?: string }) {
  const nav = useNavigate();
  const [wfs, setWfs] = useState<Wf[]>([]), [fs, setFs] = useState<ForecastSummary[]>([]), [ds, setDs] = useState<{ id: string; name: string; forecast_id: string | null; connection_name: string }[]>([]);
  const [wf, setWf] = useState(preset || 'load_data'), [fid, setFid] = useState(forecastId || ''), [src, setSrc] = useState<'file' | 'dataset'>('file'), [dsid, setDsid] = useState(''), [file, setFile] = useState<File | null>(null), [busy, setBusy] = useState(false);
  const [conns, setConns] = useState<{ id: string; name: string }[]>([]), [cid, setCid] = useState(''), [tables, setTables] = useState(''), [level, setLevel] = useState('enterprise'), [scope, setScope] = useState('');
  useEffect(() => { api.get<Wf[]>('/workflows').then(setWfs); api.get<ForecastSummary[]>('/forecasts').then(f => { setFs(f); if (!fid && f[0]) setFid(f[0].id); }); api.get<typeof ds>('/datasets').then(setDs); api.get<typeof conns>('/connections').then(setConns); }, []); // eslint-disable-line
  const go = async () => {
    setBusy(true);
    try {
      let input: Record<string, unknown> = { forecastId: fid };
      if (wf === 'load_data' || (wf === 'build_context' && src === 'file')) {
        if (src === 'file' || wf === 'build_context') {
          if (!file) throw new Error('Choose a file');
          const fd = new FormData(); fd.append('file', file); if (fid) fd.append('forecastId', fid);
          const r = await fetch('/api/uploads', { method: 'POST', body: fd, headers: { 'x-meridian': '1' } }); const j = await r.json(); if (!r.ok) throw new Error(j.error);
          input = { ...input, uploadId: j.id };
        } else input = { ...input, datasetId: dsid };
      }
      if (wf === 'build_context') input = { ...(src === 'file' ? { uploadId: input.uploadId } : { connectionId: cid, tables: tables.split(/[,\s]+/).filter(Boolean) }), level, ...(level === 'domain' ? { scope } : level === 'project' ? { forecastId: fid, scope: fid } : {}) };
      const r = await api.post<{ id: string }>('/runs', { workflow: wf, input });
      nav(`/agents/${r.id}`);
    } catch (e) { toast((e as Error).message, true); setBusy(false); }
  };
  const cur = wfs.find(w => w.id === wf);
  return <Modal title="Start an agent" onClose={onClose} wide footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn pri" disabled={busy} onClick={go}>{busy ? 'Starting…' : 'Start'}</button></>}>
    <div className="grid g3">{wfs.map(w => <button key={w.id} className="card" style={{ textAlign: 'left', cursor: 'pointer', borderColor: wf === w.id ? 'var(--link)' : undefined }} onClick={() => setWf(w.id)}><b>{w.name}</b><div className="tiny muted mt8">{w.description}</div></button>)}</div>
    {cur && <div className="stages mt16">{cur.stages.map(s => <span key={s}>{s}</span>)}</div>}
    <div className="grid g2 mt16">
      {wf !== 'build_context' || level === 'project' ? <label className="f">Forecast<select className="inp" value={fid} onChange={e => setFid(e.target.value)} disabled={!!forecastId}>{fs.map(f => <option key={f.id} value={f.id}>{f.name}</option>)}</select></label> : null}
      {wf !== 'review' && <label className="f">Source<select className="inp" value={src} onChange={e => setSrc(e.target.value as 'file')}><option value="file">Upload a file (CSV, Excel)</option><option value="dataset">{wf === 'build_context' ? 'Tables in a connection' : 'A saved dataset'}</option></select></label>}
      {wf !== 'review' && src === 'file' && <label className="f">File<input className="inp" type="file" accept=".csv,.tsv,.txt,.xlsx" onChange={e => setFile(e.target.files?.[0] || null)} style={{ paddingTop: 5 }} /></label>}
      {wf === 'load_data' && src === 'dataset' && <label className="f">Dataset<select className="inp" value={dsid} onChange={e => setDsid(e.target.value)}><option value="">Choose…</option>{ds.map(d => <option key={d.id} value={d.id}>{d.name} · {d.connection_name}</option>)}</select></label>}
      {wf === 'build_context' && src === 'dataset' && <><label className="f">Connection<select className="inp" value={cid} onChange={e => setCid(e.target.value)}><option value="">Choose…</option>{conns.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
        <label className="f">Tables (comma-separated)<input className="inp" value={tables} onChange={e => setTables(e.target.value)} placeholder="sales.fact_shipments, ref.accounts" /></label></>}
      {wf === 'build_context' && <><label className="f">Context level<select className="inp" value={level} onChange={e => setLevel(e.target.value)}><option value="enterprise">Enterprise (whole company)</option><option value="domain">Domain (therapy area)</option><option value="project">Project (one forecast)</option></select></label>
        {level === 'domain' && <label className="f">Domain<input className="inp" value={scope} onChange={e => setScope(e.target.value)} placeholder="Vaccines" /></label>}</>}
    </div>
  </Modal>;
}

export function Agents() {
  const [rows, setRows] = useState<RunRow[]>([]), [f, setF] = useState('all'), [start, setStart] = useState(false);
  const { meta } = useSession();
  useEffect(() => { const load = () => api.get<RunRow[]>('/runs').then(setRows).catch(() => {}); load(); const t = setInterval(load, 4000); return () => clearInterval(t); }, []);
  const n = (s: string) => rows.filter(r => r.status === s).length;
  const list = rows.filter(r => f === 'all' || r.status === f);
  return <div className="app"><Header crumb="Agents" />
    <main>
      <PageHead title="Agents" lede="Every agent run, its stage and what is waiting for a person. Agents work in stages, use tools, check their work against your playbooks, and stop at approval gates before anything changes."
        right={<button className="btn amber" onClick={() => setStart(true)}>Start an agent</button>} />
      {!meta.agent.enabled && <div className="banner warn" style={{ marginBottom: 16 }}>No AI model is connected, so agents run their deterministic steps only (profiling, mapping guesses, validation, rubric checks). Connect your company model in <Link to="/settings">Settings</Link> for the reasoning steps.</div>}
      <div className="grid g4">
        {[['awaiting_approval', 'Need approval'], ['running', 'Running'], ['completed', 'Completed'], ['failed', 'Failed']].map(([s, l]) => <button key={s} className="kpi" style={{ textAlign: 'left', cursor: 'pointer', borderColor: f === s ? 'var(--link)' : undefined }} onClick={() => setF(f === s ? 'all' : s)}><div className="l">{l}</div><div className="v">{n(s)}</div></button>)}
      </div>
      <div className="card flush mt16 tbl-wrap"><RunsTable rows={list} /></div>
    </main>
    {start && <StartRun onClose={() => setStart(false)} />}
  </div>;
}

const ICON: Record<string, string> = { stage: '▸', thought: '…', tool: '⚙', check: '✓', gate: '⏸', action: '✔', output: '◆', error: '!', note: 'i' };
export function RunPage() {
  const { id } = useParams();
  const [r, setR] = useState<RunDetail | null>(null), [open, setOpen] = useState<Record<number, boolean>>({});
  const load = useCallback(() => api.get<RunDetail>(`/runs/${id}`).then(setR).catch(e => toast(e.message, true)), [id]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { if (!r || !['running'].includes(r.status)) return; const t = setTimeout(load, 900); return () => clearTimeout(t); }, [r, load]);
  if (!r) return <div className="app"><Header crumb="Agents" /><div className="empty">Loading…</div></div>;
  const gate = r.status === 'awaiting_approval' ? [...r.steps].reverse().find(s => s.kind === 'gate' && s.status === 'pending') : null;
  const doneStages = new Set(r.steps.filter(s => s.kind === 'stage').map(s => s.stage));
  return <div className="app"><Header crumb={<><Link to="/agents" style={{ color: 'inherit' }}>Agents</Link> / <b style={{ color: '#fff' }}>{r.title}</b></>} />
    <main>
      <PageHead title={r.title} lede={<>{r.forecast_name && <>Forecast <Link to={`/f/${r.forecast_id}/review`}>{r.forecast_name}</Link> · </>}started by {r.started_by_name} {when(r.created_at)} · model <span className="mono">{r.llm || 'none (deterministic steps only)'}</span></>}
        right={<><RunStatus s={r.status} />{['running', 'awaiting_approval'].includes(r.status) && <button className="btn sm" onClick={async () => { await api.post(`/runs/${r.id}/cancel`); load(); }}>Cancel run</button>}</>} />
      <div className="stages">{r.stages.map(s => <span key={s.id} className={s.id === r.stage && r.status !== 'completed' ? 'now' : doneStages.has(s.id) ? 'done' : ''}>{s.name}</span>)}</div>
      {gate && <Gate key={gate.id} run={r} step={gate} onDone={load} />}
      {r.status === 'failed' && <div className="banner bad mt16">{r.error}</div>}
      <div className="card mt16"><h2>Trace</h2><p className="small muted">Every stage, thought, tool call, check and decision, in order.</p>
        <div className="timeline mt8">{r.steps.map(s => <div key={s.id} className={`step ${s.kind} ${s.status || ''}`}>
          <span className="ic" title={s.kind}>{ICON[s.kind] || '·'}</span>
          <div style={{ minWidth: 0 }}><div className="t small">{s.kind === 'tool' ? <><span className="mono">{s.title}</span></> : s.title}{s.decided_by_name && <span className="tiny muted"> · {s.status} by {s.decided_by_name}</span>}</div>
            {s.detail && s.kind !== 'stage' && <button className="btn sm ghost" style={{ height: 20, padding: '0 6px', fontSize: 11 }} onClick={() => setOpen(o => ({ ...o, [s.id]: !o[s.id] }))}>{open[s.id] ? 'hide' : 'details'}</button>}
            {open[s.id] && <pre>{JSON.stringify(s.detail, null, 2)}</pre>}</div>
          <span className="tiny muted">{new Date(s.at).toLocaleTimeString()}</span>
        </div>)}{r.status === 'running' && <div className="small muted">Working…</div>}</div>
      </div>
    </main>
  </div>;
}

function Gate({ run, step, onDone }: { run: RunDetail; step: Step; onDone: () => void }) {
  const { can } = useSession();
  const g = step.detail as { title: string; summary: string; actions: { type: string; label: string; perm: string; payload: any }[]; preview?: any };
  const [sel, setSel] = useState<number[]>(g.actions.map((_, i) => i)), [note, setNote] = useState(''), [busy, setBusy] = useState(false);
  const mapAct = g.actions.findIndex(a => a.type === 'set_mapping');
  const [mapping, setMapping] = useState<any>(mapAct >= 0 ? structuredClone(g.actions[mapAct].payload.mapping) : null);
  const decide = async (d: 'approve' | 'reject') => {
    setBusy(true);
    try { await api.post(`/runs/${run.id}/${d}`, { note: note || undefined, actions: sel, edits: mapAct >= 0 ? { [mapAct]: { mapping } } : undefined }); toast(d === 'approve' ? 'Approved; the agent continues' : 'Rejected'); onDone(); }
    catch (e) { toast((e as Error).message, true); } finally { setBusy(false); }
  };
  const allowed = g.actions.every((a, i) => !sel.includes(i) || can(a.perm));
  return <div className="gatebox mt16">
    <div className="row between"><h2>⏸ {g.title}</h2><span className="tiny muted">Waiting for a person</span></div>
    <p className="small" style={{ margin: '6px 0 0' }}>{g.summary}</p>
    {mapping && mapAct >= 0 && <MappingEditor value={mapping} onChange={setMapping} payload={g.actions[mapAct].payload} />}
    {g.preview?.compare && <table className="t mt16"><thead><tr><th>Block / net</th><th>Market</th><th className="r">Actual</th><th className="r">Plan, same months</th><th className="r">Actual ÷ plan</th></tr></thead>
      <tbody>{g.preview.compare.map((c: any, i: number) => <tr key={i}><td className="mono small">{c.target}</td><td>{c.market}</td><td className="r">{num(c.actual)}</td><td className="r">{num(c.plan)}</td><td className={'r ' + (c.ratio > 1.5 || c.ratio < 0.67 ? 'down' : '')}>{c.ratio ? c.ratio.toFixed(2) + '×' : '—'}</td></tr>)}</tbody></table>}
    {g.preview?.issues?.length > 0 && <div className="stack mt8">{g.preview.issues.map((i: any, k: number) => <div key={k} className="small"><Pill tone={i.level === 'error' ? 'bad' : 'warn'}>{i.level}</Pill> {i.message}</div>)}</div>}
    <div className="stack mt16">{g.actions.map((a, i) => a.type !== 'set_mapping' && <label key={i} className="row small" style={{ alignItems: 'flex-start' }}><input type="checkbox" checked={sel.includes(i)} onChange={e => setSel(e.target.checked ? [...sel, i] : sel.filter(x => x !== i))} /><span>{a.label}{!can(a.perm) && <span className="down"> (your role cannot approve this)</span>}</span></label>)}</div>
    <div className="row wrap mt16"><input className="inp" style={{ maxWidth: 420 }} placeholder="Note (optional, kept in the trace)" value={note} onChange={e => setNote(e.target.value)} />
      <button className="btn pri" disabled={busy || !sel.length || !allowed} onClick={() => decide('approve')}>Approve{sel.length < g.actions.length ? ` ${sel.length} of ${g.actions.length}` : ''}</button>
      <button className="btn danger" disabled={busy} onClick={() => decide('reject')}>Reject</button></div>
  </div>;
}

function MappingEditor({ value, onChange, payload }: { value: any; onChange: (v: any) => void; payload: { columns: { name: string; type: string; samples: string[] }[]; blocks: { id: string; path: string; leaf: boolean }[]; markets: { id: string; name: string }[] } }) {
  const cols = payload.columns, set = (fn: (m: any) => void) => { const m = structuredClone(value); fn(m); onChange(m); };
  const colSel = (v: string | undefined, f: (s: string) => void, filter?: string[], none = false) => <select className="inp sm" value={v || ''} onChange={e => f(e.target.value)}>{(none || !v) && <option value="">{none ? '— none —' : 'Choose…'}</option>}{cols.filter(c => !filter || filter.includes(c.type)).map(c => <option key={c.name} value={c.name}>{c.name} ({c.type}) e.g. {c.samples.slice(0, 2).join(', ')}</option>)}</select>;
  const filterCol = cols.find(c => c.name === value.filter?.column);
  return <div className="card mt16"><h3>Mapping</h3><div className="grid g2 mt8">
    <label className="f">Period column{colSel(value.period.column, s => set(m => { m.period.column = s; }))}</label>
    <label className="f">Value column{colSel(value.value.column, s => set(m => { m.value.column = s; }), ['number'])}</label>
    <label className="f">Values are in<select className="inp sm" value={value.value.scale || 1} onChange={e => set(m => { m.value.scale = Number(e.target.value); })}><option value={1}>units as written</option><option value={1000}>thousands</option><option value={1000000}>millions</option></select></label>
    <label className="f">Market<select className="inp sm" value={value.market.fixed ? 'fixed:' + value.market.fixed : 'col:' + (value.market.column || '')} onChange={e => set(m => { const [k, v] = e.target.value.split(':'); m.market = k === 'fixed' ? { fixed: v } : { column: v, valueMap: m.market.valueMap }; })}>
      <option value="col:">Choose…</option>{cols.filter(c => c.type !== 'number').map(c => <option key={c.name} value={'col:' + c.name}>Column: {c.name}</option>)}{payload.markets.map(g => <option key={g.id} value={'fixed:' + g.id}>All rows are {g.name}</option>)}</select></label>
    <label className="f" style={{ gridColumn: 'span 2' }}>Values belong to<select className="inp sm" value={value.target.kind === 'net' ? 'net' : value.target.node || ''} onChange={e => set(m => { m.target = e.target.value === 'net' ? { kind: 'net' } : { kind: 'node', node: e.target.value }; })}>
      <option value="">Choose…</option><option value="net">Net revenue</option>{payload.blocks.map(b => <option key={b.id} value={b.id}>{b.path}{b.leaf ? '' : ' (intermediate)'}</option>)}</select></label>
    <label className="f">Only rows where{colSel(value.filter?.column, s => set(m => { m.filter = s ? { column: s, equals: [] } : undefined; }), ['category', 'text'], true)}</label>
    {value.filter && <label className="f">equals<select className="inp sm" multiple style={{ height: 70 }} value={value.filter.equals} onChange={e => set(m => { m.filter.equals = [...e.target.selectedOptions].map(o => o.value); })}>{(filterCol?.samples || []).map(s => <option key={s} value={s}>{s}</option>)}</select></label>}
  </div></div>;
}
