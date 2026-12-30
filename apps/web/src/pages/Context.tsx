import { useEffect, useMemo, useState } from 'react';
import { api, type ForecastSummary } from '../api';
import { Header, useSession } from '../App';
import { ConfirmButton, Modal, PageHead, Pill, Tabs, toast } from '../components/ui';
import { StartRun } from './Agents';
import { when } from '../format';

interface Item { id: string; level: 'enterprise' | 'domain' | 'project'; scope: string | null; kind: 'term' | 'alias' | 'mapping' | 'rule'; key: string; value: Record<string, any>; status: string; source: string | null; created_by_name: string | null; created_at: string }
interface Skill { id: string; name: string; description: string; body: string; workflows: string; enabled: number; version: number; updated_by_name: string; updated_at: string }
const KIND: Record<Item['kind'], string> = { term: 'Glossary', alias: 'Names & aliases', mapping: 'Data mappings', rule: 'Rules' };
const describe = (i: Item) => i.kind === 'term' ? i.value.meaning : i.kind === 'alias' ? `${i.value.entity || 'market'} ${i.value.target} ← ${(i.value.aliases || []).join(', ')}` : i.kind === 'mapping' ? `→ ${i.value.concept}` : i.value.text;

export default function ContextPage() {
  const { can } = useSession();
  const [tab, setTab] = useState<'ontology' | 'skills'>('ontology');
  const [items, setItems] = useState<Item[]>([]), [skills, setSkills] = useState<Skill[]>([]), [fs, setFs] = useState<ForecastSummary[]>([]);
  const [level, setLevel] = useState('all'), [kind, setKind] = useState('all'), [q, setQ] = useState('');
  const [add, setAdd] = useState(false), [build, setBuild] = useState(false), [skill, setSkill] = useState<Skill | 'new' | null>(null);
  const load = () => { api.get<Item[]>('/context').then(setItems); api.get<Skill[]>('/skills').then(setSkills); };
  useEffect(() => { load(); api.get<ForecastSummary[]>('/forecasts').then(setFs); }, []);
  const fname = (id: string | null) => fs.find(f => f.id === id)?.name || id;
  const list = useMemo(() => items.filter(i => (level === 'all' || i.level === level) && (kind === 'all' || i.kind === kind) && (!q || (i.key + JSON.stringify(i.value)).toLowerCase().includes(q.toLowerCase()))), [items, level, kind, q]);
  const del = async (i: Item) => { await api.post(`/context/${i.id}/delete`); load(); };
  return <div className="app"><Header crumb="Context" />
    <main>
      <PageHead title="Context" lede="What your company's words and data mean, and the playbooks agents follow. Enterprise items apply everywhere; domain items to one therapy area; project items to one forecast — the narrower one wins. Agents read only approved items."
        right={can('context') && <>{tab === 'ontology' ? <><button className="btn" onClick={() => setBuild(true)}>Build from a source</button><button className="btn amber" onClick={() => setAdd(true)}>Add item</button></> : <button className="btn amber" onClick={() => setSkill('new')}>Add playbook</button>}</>} />
      <Tabs value={tab} onChange={setTab} options={[['ontology', `Ontology (${items.length})`], ['skills', `Playbooks (${skills.length})`]]} />
      {tab === 'ontology' && <>
        <div className="row wrap">
          <input className="inp" style={{ maxWidth: 260 }} placeholder="Search" value={q} onChange={e => setQ(e.target.value)} />
          <div className="seg">{[['all', 'All levels'], ['enterprise', 'Enterprise'], ['domain', 'Domain'], ['project', 'Project']].map(([k, l]) => <button key={k} className={level === k ? 'on' : ''} onClick={() => setLevel(k)}>{l}</button>)}</div>
          <div className="seg">{[['all', 'All kinds'], ...Object.entries(KIND)].map(([k, l]) => <button key={k} className={kind === k ? 'on' : ''} onClick={() => setKind(k)}>{l}</button>)}</div>
        </div>
        <div className="card flush mt16 tbl-wrap"><table className="t"><thead><tr><th>Kind</th><th>Key</th><th>Meaning</th><th>Applies to</th><th>Source</th><th /></tr></thead>
          <tbody>{list.map(i => <tr key={i.id}><td><Pill tone={i.kind === 'rule' ? 'warn' : i.kind === 'alias' ? 'info' : ''}>{KIND[i.kind]}</Pill></td><td><b>{i.key}</b></td><td className="small">{describe(i)}</td>
            <td className="small">{i.level === 'enterprise' ? 'Enterprise' : i.level === 'domain' ? `Domain: ${i.scope}` : `Forecast: ${fname(i.scope)}`}</td>
            <td className="tiny muted">{i.source}<div>{i.created_by_name} · {when(i.created_at)}</div></td>
            <td>{can('context') && <ConfirmButton className="btn sm ghost danger" label="Remove" question={<>Remove “{i.key}”?</>} onConfirm={() => del(i)} />}</td></tr>)}</tbody></table></div>
      </>}
      {tab === 'skills' && <div className="grid g2">{skills.map(s => <div key={s.id} className="card stack">
        <div className="row between"><b>{s.name}</b>{s.enabled ? <Pill tone="good">On</Pill> : <Pill>Off</Pill>}</div>
        <div className="small muted">{s.description}</div>
        <div className="row wrap">{s.workflows.split(',').filter(Boolean).map(w => <Pill key={w} tone="info">{w.trim()}</Pill>)}</div>
        <pre className="tiny" style={{ whiteSpace: 'pre-wrap', maxHeight: 140, overflow: 'auto', background: 'var(--surface-2)', padding: 8, borderRadius: 6, margin: 0 }}>{s.body}</pre>
        <div className="row between"><span className="tiny muted">v{s.version} · {s.updated_by_name} · {when(s.updated_at)}</span>{can('context') && <button className="btn sm" onClick={() => setSkill(s)}>Edit</button>}</div>
      </div>)}</div>}
    </main>
    {add && <AddItem forecasts={fs} onClose={() => setAdd(false)} onDone={() => { setAdd(false); load(); }} />}
    {build && <StartRun preset="build_context" onClose={() => setBuild(false)} />}
    {skill && <SkillEditor skill={skill === 'new' ? null : skill} onClose={() => setSkill(null)} onDone={() => { setSkill(null); load(); }} />}
  </div>;
}

function AddItem({ forecasts, onClose, onDone }: { forecasts: ForecastSummary[]; onClose: () => void; onDone: () => void }) {
  const [f, setF] = useState({ level: 'enterprise', scope: '', kind: 'term', key: '', a: '', b: '' });
  const value = f.kind === 'term' ? { meaning: f.a } : f.kind === 'alias' ? { entity: 'market', target: f.key, aliases: f.a.split(',').map(s => s.trim()).filter(Boolean) } : f.kind === 'mapping' ? { concept: f.a, notes: f.b } : { text: f.a };
  const save = async () => { try { await api.post('/context', { level: f.level, scope: f.level === 'enterprise' ? null : f.scope, kind: f.kind, key: f.key, value }); onDone(); } catch (e) { toast((e as Error).message, true); } };
  const L: Record<string, [string, string]> = { term: ['Term', 'Meaning'], alias: ['Market id (e.g. US)', 'Other names, comma-separated'], mapping: ['Source column (table.column)', 'Business concept'], rule: ['Rule name', 'Rule'] };
  return <Modal title="Add a context item" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn pri" disabled={!f.key || !f.a} onClick={save}>Add</button></>}>
    <div className="grid g2">
      <label className="f">Kind<select className="inp" value={f.kind} onChange={e => setF({ ...f, kind: e.target.value })}>{Object.entries(KIND).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></label>
      <label className="f">Level<select className="inp" value={f.level} onChange={e => setF({ ...f, level: e.target.value })}><option value="enterprise">Enterprise</option><option value="domain">Domain (therapy area)</option><option value="project">Project (one forecast)</option></select></label>
      {f.level === 'domain' && <label className="f">Domain<input className="inp" value={f.scope} onChange={e => setF({ ...f, scope: e.target.value })} placeholder="Vaccines" /></label>}
      {f.level === 'project' && <label className="f">Forecast<select className="inp" value={f.scope} onChange={e => setF({ ...f, scope: e.target.value })}><option value="">Choose…</option>{forecasts.map(x => <option key={x.id} value={x.id}>{x.name}</option>)}</select></label>}
      <label className="f">{L[f.kind][0]}<input className="inp" value={f.key} onChange={e => setF({ ...f, key: e.target.value })} /></label>
      <label className="f" style={{ gridColumn: 'span 2' }}>{L[f.kind][1]}<textarea className="inp" rows={2} value={f.a} onChange={e => setF({ ...f, a: e.target.value })} /></label>
    </div>
  </Modal>;
}

function SkillEditor({ skill, onClose, onDone }: { skill: Skill | null; onClose: () => void; onDone: () => void }) {
  const [s, setS] = useState({ name: skill?.name || '', description: skill?.description || '', body: skill?.body || '', workflows: skill?.workflows || 'chat', enabled: skill ? !!skill.enabled : true });
  const save = async () => { try { skill ? await api.put(`/skills/${skill.id}`, s) : await api.post('/skills', s); onDone(); } catch (e) { toast((e as Error).message, true); } };
  const WF = ['load_data', 'review', 'build_context', 'chat'];
  return <Modal title={skill ? `Edit ${skill.name}` : 'New playbook'} onClose={onClose} wide footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn pri" disabled={!s.name || !s.body} onClick={save}>Save</button></>}>
    <div className="grid g2">
      <label className="f">Name<input className="inp" value={s.name} onChange={e => setS({ ...s, name: e.target.value })} /></label>
      <label className="f">One-line description<input className="inp" value={s.description} onChange={e => setS({ ...s, description: e.target.value })} /></label>
    </div>
    <div className="row wrap mt8"><span className="small">Loaded automatically in:</span>{WF.map(w => <label key={w} className="row small"><input type="checkbox" checked={s.workflows.split(',').includes(w)} onChange={e => setS({ ...s, workflows: (e.target.checked ? [...s.workflows.split(','), w] : s.workflows.split(',').filter(x => x !== w)).filter(Boolean).join(',') })} />{w}</label>)}
      <label className="row small"><input type="checkbox" checked={s.enabled} onChange={e => setS({ ...s, enabled: e.target.checked })} />Enabled</label></div>
    <label className="f mt8">Playbook (the agent follows this text; write it like an SOP)<textarea className="inp" rows={14} value={s.body} onChange={e => setS({ ...s, body: e.target.value })} /></label>
    <p className="tiny muted">Playbooks not loaded automatically are still listed to agents, which can open them when relevant.</p>
  </Modal>;
}
