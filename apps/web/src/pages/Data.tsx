import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api, type ForecastSummary } from '../api';
import { Header, useSession } from '../App';
import { ConfirmButton, Modal, PageHead, Pill, Tabs, toast } from '../components/ui';
import { when } from '../format';

interface Field { key: string; label: string; secret?: boolean; optional?: boolean; placeholder?: string; type?: 'select'; options?: string[] }
type Kinds = Record<string, { name: string; note: string; fields: Field[] }>;
interface Conn { id: string; name: string; kind: string; kindName: string; config: Record<string, string>; secrets: Record<string, string>; status: string; statusDetail: string | null; createdBy: string; testedAt: string | null }
interface Dataset { id: string; name: string; connection_id: string; connection_name: string; kind: string; sql: string; forecast_id: string | null; forecast_name: string | null; schedule: string; mapping: unknown; last_run_at: string | null; description: string | null }

export default function Data() {
  const { can } = useSession();
  const [tab, setTab] = useState<'connections' | 'datasets'>('connections');
  const [kinds, setKinds] = useState<Kinds>({}), [conns, setConns] = useState<Conn[]>([]), [ds, setDs] = useState<Dataset[]>([]), [fs, setFs] = useState<ForecastSummary[]>([]);
  const [edit, setEdit] = useState<Conn | 'new' | null>(null), [browse, setBrowse] = useState<Conn | null>(null);
  const load = () => { api.get<Conn[]>('/connections').then(setConns); api.get<Dataset[]>('/datasets').then(setDs); };
  useEffect(() => { api.get<Kinds>('/connectors').then(setKinds); api.get<ForecastSummary[]>('/forecasts').then(setFs); load(); }, []);
  const test = async (c: Conn) => { const r = await api.post<{ ok: boolean; message: string }>(`/connections/${c.id}/test`); toast(r.message, !r.ok); load(); };
  const nav = useNavigate();
  const refresh = async (d: Dataset) => { try { const r = await api.post<{ id: string }>('/runs', { workflow: 'load_data', input: { forecastId: d.forecast_id, datasetId: d.id } }); nav(`/agents/${r.id}`); } catch (e) { toast((e as Error).message, true); } };
  return <div className="app"><Header crumb="Data" />
    <main>
      <PageHead title="Data" lede="Connect the company's warehouses and lakehouses, save the queries that feed forecasts, and refresh them on a schedule. Credentials are encrypted at rest and never sent to the browser; queries are read-only."
        right={can('data') && <button className="btn amber" onClick={() => setEdit('new')}>Add connection</button>} />
      <Tabs value={tab} onChange={setTab} options={[['connections', `Connections (${conns.length})`], ['datasets', `Datasets (${ds.length})`]]} />
      {tab === 'connections' && <>
        {!conns.length && <div className="card empty">No connections yet. {can('data') ? 'Add Databricks, Snowflake, BigQuery, Postgres/Redshift, SQL Server/Synapse, a SQLite extract or a CSV URL.' : 'An administrator or forecast lead can add one.'}</div>}
        <div className="grid g3">{conns.map(c => <div key={c.id} className="card stack">
          <div className="row between"><b>{c.name}</b><Pill tone={c.status === 'ok' ? 'good' : c.status === 'error' ? 'bad' : ''}>{c.status === 'ok' ? 'Connected' : c.status === 'error' ? 'Error' : 'Not tested'}</Pill></div>
          <div className="small muted">{c.kindName} · {Object.entries(c.config).filter(([k]) => !['authType'].includes(k)).map(([, v]) => v).slice(0, 3).join(' · ')}</div>
          {c.statusDetail && <div className={'tiny ' + (c.status === 'error' ? 'down' : 'muted')}>{c.statusDetail}</div>}
          <div className="tiny muted">Added by {c.createdBy}{c.testedAt ? ` · tested ${when(c.testedAt)}` : ''}</div>
          <div className="row wrap"><button className="btn sm" onClick={() => test(c)}>Test</button><button className="btn sm" onClick={() => setBrowse(c)}>Browse & query</button>{can('data') && <button className="btn sm ghost" onClick={() => setEdit(c)}>Edit</button>}</div>
        </div>)}</div>
        <div className="card mt16"><h3>Supported sources</h3><div className="grid g3 mt8">{Object.entries(kinds).map(([k, v]) => <div key={k}><b className="small">{v.name}</b><div className="tiny muted">{v.note}</div></div>)}</div></div>
      </>}
      {tab === 'datasets' && <div className="card flush tbl-wrap">{!ds.length ? <div className="empty">No datasets. Open a connection, write a query and save it as a dataset linked to a forecast.</div> :
        <table className="t"><thead><tr><th>Dataset</th><th>Source</th><th>Feeds forecast</th><th>Mapping</th><th>Refresh</th><th>Last run</th><th /></tr></thead>
          <tbody>{ds.map(d => <tr key={d.id}><td><b>{d.name}</b><div className="tiny muted mono" style={{ maxWidth: 380, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{d.sql}</div></td>
            <td className="small">{d.connection_name || <span className="down">connection removed</span>}</td>
            <td><select className="inp sm" style={{ width: 170 }} value={d.forecast_id || ''} onChange={async e => { await api.put(`/datasets/${d.id}`, { forecastId: e.target.value || null }); load(); }}><option value="">—</option>{fs.map(f => <option key={f.id} value={f.id}>{f.name}</option>)}</select></td>
            <td>{d.mapping ? <Pill tone="good">Approved, reused</Pill> : <Pill>Learned on first run</Pill>}</td>
            <td><select className="inp sm" style={{ width: 110 }} value={d.schedule} onChange={async e => { await api.put(`/datasets/${d.id}`, { schedule: e.target.value }); load(); }}>{['off', 'daily', 'weekly', 'monthly'].map(s => <option key={s}>{s}</option>)}</select></td>
            <td className="small muted">{d.last_run_at ? when(d.last_run_at) : '—'}</td>
            <td><button className="btn sm pri" disabled={!d.forecast_id || !d.connection_id} onClick={() => refresh(d)}>Refresh now</button></td></tr>)}</tbody></table>}</div>}
    </main>
    {edit && <ConnEditor kinds={kinds} conn={edit === 'new' ? null : edit} onClose={() => setEdit(null)} onDone={() => { setEdit(null); load(); }} />}
    {browse && <Browser conn={browse} forecasts={fs} onClose={() => setBrowse(null)} onSaved={() => { setBrowse(null); setTab('datasets'); load(); }} />}
  </div>;
}

function ConnEditor({ kinds, conn, onClose, onDone }: { kinds: Kinds; conn: Conn | null; onClose: () => void; onDone: () => void }) {
  const [kind, setKind] = useState(conn?.kind || 'databricks'), [name, setName] = useState(conn?.name || ''), [vals, setVals] = useState<Record<string, string>>(conn?.config || {});
  const spec = kinds[kind];
  const save = async () => {
    try {
      if (conn) await api.put(`/connections/${conn.id}`, { name, values: vals }); else { const r = await api.post<{ id: string }>('/connections', { name, kind, values: vals }); const t = await api.post<{ ok: boolean; message: string }>(`/connections/${r.id}/test`); toast(t.message, !t.ok); }
      onDone();
    } catch (e) { toast((e as Error).message, true); }
  };
  return <Modal title={conn ? `Edit ${conn.name}` : 'Add a data connection'} onClose={onClose} wide footer={<>{conn && <ConfirmButton className="btn danger" label="Remove" question={<>Remove {conn.name}? Datasets that use it stop refreshing.</>} onConfirm={async () => { await api.post(`/connections/${conn.id}/delete`); onDone(); }} />}<span className="grow" /><button className="btn" onClick={onClose}>Cancel</button><button className="btn pri" disabled={!name} onClick={save}>{conn ? 'Save' : 'Add and test'}</button></>}>
    <div className="grid g2">
      <label className="f">Name<input className="inp" value={name} onChange={e => setName(e.target.value)} placeholder="e.g. Commercial lakehouse" /></label>
      <label className="f">Type<select className="inp" value={kind} disabled={!!conn} onChange={e => { setKind(e.target.value); setVals({}); }}>{Object.entries(kinds).map(([k, v]) => <option key={k} value={k}>{v.name}</option>)}</select></label>
    </div>
    {spec && <><p className="small muted">{spec.note}</p>
      <div className="grid g2">{spec.fields.map(f => <label key={f.key} className="f">{f.label}{f.optional ? ' (optional)' : ''}{f.secret && conn?.secrets[f.key] ? <span className="tiny muted"> · saved {conn.secrets[f.key]}; leave blank to keep</span> : null}
        {f.type === 'select' ? <select className="inp" value={vals[f.key] || f.options![0]} onChange={e => setVals({ ...vals, [f.key]: e.target.value })}>{f.options!.map(o => <option key={o}>{o}</option>)}</select>
          : /privateKey|serviceAccountJson/.test(f.key) ? <textarea className="inp mono" rows={4} value={vals[f.key] || ''} onChange={e => setVals({ ...vals, [f.key]: e.target.value })} autoComplete="off" />
          : <input className="inp" type={f.secret ? 'password' : 'text'} autoComplete="off" value={vals[f.key] || ''} placeholder={f.placeholder} onChange={e => setVals({ ...vals, [f.key]: e.target.value })} />}</label>)}</div></>}
    <p className="tiny muted mt8">Use a read-only service account. Meridian also only runs single SELECT statements, inside a read-only transaction where the database supports it.</p>
  </Modal>;
}

function Browser({ conn, forecasts, onClose, onSaved }: { conn: Conn; forecasts: ForecastSummary[]; onClose: () => void; onSaved: () => void }) {
  const { can } = useSession();
  const [tables, setTables] = useState<{ schema: string; name: string; type: string }[] | null>(null), [err, setErr] = useState('');
  const [sql, setSql] = useState(''), [res, setRes] = useState<{ columns: string[]; rows: unknown[][]; ms: number; profile: { name: string; type: string }[] } | null>(null), [busy, setBusy] = useState(false);
  const [dsName, setDsName] = useState(''), [fid, setFid] = useState('');
  useEffect(() => { api.get<typeof tables>(`/connections/${conn.id}/tables`).then(setTables).catch(e => setErr(e.message)); }, [conn.id]);
  const runQ = async (q = sql) => { setBusy(true); try { setRes(await api.post(`/connections/${conn.id}/query`, { sql: q, limit: 200 })); } catch (e) { toast((e as Error).message, true); } finally { setBusy(false); } };
  const pickT = (t: { schema: string; name: string }) => { const q = `SELECT * FROM ${conn.kind === 'sqlite' || conn.kind === 'csv_url' ? t.name : `${t.schema}.${t.name}`}`; setSql(q); runQ(q); if (!dsName) setDsName(t.name); };
  const save = async () => { try { await api.post('/datasets', { name: dsName, connectionId: conn.id, sql, forecastId: fid || null }); toast('Dataset saved'); onSaved(); } catch (e) { toast((e as Error).message, true); } };
  return <Modal title={`${conn.name} · ${conn.kindName}`} onClose={onClose} wide>
    <div className="grid" style={{ gridTemplateColumns: '240px minmax(0,1fr)' }}>
      <div className="card" style={{ padding: 8, maxHeight: 420, overflow: 'auto' }}>{err ? <div className="small down">{err}</div> : !tables ? <div className="small muted">Loading tables…</div> : tables.map(t => <div key={t.schema + t.name}><a href="#" className="small" onClick={e => { e.preventDefault(); pickT(t); }}>{t.schema !== 'main' && t.schema !== 'file' ? t.schema + '.' : ''}{t.name}</a></div>)}</div>
      <div className="stack">
        <textarea className="inp mono" rows={5} value={sql} onChange={e => setSql(e.target.value)} placeholder="SELECT month, country, units FROM sales.fact_shipments WHERE product = 'Respivia'" />
        <div className="row"><button className="btn pri" disabled={!sql || busy} onClick={() => runQ()}>{busy ? 'Running…' : 'Run (first 200 rows)'}</button>{res && <span className="small muted">{res.rows.length} rows · {res.ms} ms · {res.profile.map(p => `${p.name}: ${p.type}`).join(', ')}</span>}</div>
        {res && <div className="tbl-wrap" style={{ maxHeight: 260 }}><table className="t"><thead><tr>{res.columns.map(c => <th key={c}>{c}</th>)}</tr></thead><tbody>{res.rows.slice(0, 50).map((r, i) => <tr key={i}>{r.map((v, j) => <td key={j} className="small">{String(v ?? '')}</td>)}</tr>)}</tbody></table></div>}
        {res && can('actuals') && <div className="card row wrap"><b className="small">Save as dataset</b><input className="inp sm" style={{ width: 200 }} placeholder="Name" value={dsName} onChange={e => setDsName(e.target.value)} />
          <select className="inp sm" style={{ width: 200 }} value={fid} onChange={e => setFid(e.target.value)}><option value="">Feeds forecast…</option>{forecasts.map(f => <option key={f.id} value={f.id}>{f.name}</option>)}</select>
          <button className="btn sm pri" disabled={!dsName} onClick={save}>Save</button><span className="tiny muted">The first refresh asks the agent to map it; once approved, the mapping is reused.</span></div>}
      </div>
    </div>
  </Modal>;
}
