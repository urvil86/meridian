import { useEffect, useState } from 'react';
import { api } from '../api';
import { Header, useSession } from '../App';
import { Modal, PageHead, Pill, toast } from '../components/ui';
import { when } from '../format';

interface U { id: string; email: string; name: string; role: string; active: number; created_at: string }
export default function Users() {
  const { meta, me, can } = useSession();
  const [rows, setRows] = useState<U[]>([]), [add, setAdd] = useState(false);
  const load = () => api.get<U[]>('/users').then(setRows).catch(e => toast(e.message, true));
  useEffect(() => { load(); }, []);
  const patch = async (id: string, b: object) => { try { await api.patch(`/users/${id}`, b); toast('Saved'); load(); } catch (e) { toast((e as Error).message, true); } };
  if (!can('users')) return <div className="app"><Header /><main><div className="empty">Only administrators manage users.</div></main></div>;
  return (
    <div className="app"><Header crumb="Users & roles" />
      <main>
        <PageHead title="Users & roles" lede="Roles decide what each person can change. The server enforces them on every save, version decision and proposal." right={<button className="btn amber" onClick={() => setAdd(true)}>Add user</button>} />
        <div className="grid g3">{Object.entries(meta.roles).map(([k, r]) => <div key={k} className="card"><b>{r.name}</b><div className="small muted mt8">{r.desc}</div><div className="row wrap mt8">{r.perms.map(p => <Pill key={p}>{p}</Pill>)}</div></div>)}</div>
        <div className="card flush mt16 tbl-wrap"><table className="t"><thead><tr><th>Name</th><th>Email</th><th>Role</th><th>Status</th><th>Added</th><th></th></tr></thead>
          <tbody>{rows.map(u => <tr key={u.id}><td>{u.name}</td><td className="small">{u.email}</td>
            <td><select className="inp sm" style={{ width: 180 }} value={u.role} disabled={u.id === me.id} onChange={e => patch(u.id, { role: e.target.value })}>{Object.entries(meta.roles).map(([k, r]) => <option key={k} value={k}>{r.name}</option>)}</select></td>
            <td>{u.active ? <Pill tone="good">Active</Pill> : <Pill>Deactivated</Pill>}</td><td className="small muted">{when(u.created_at)}</td>
            <td className="r">{u.id !== me.id && <button className="btn sm" onClick={() => patch(u.id, { active: !u.active })}>{u.active ? 'Deactivate' : 'Reactivate'}</button>}</td></tr>)}</tbody></table></div>
      </main>
      {add && <AddUser roles={meta.roles} onClose={() => setAdd(false)} onDone={() => { setAdd(false); load(); }} />}
    </div>
  );
}
function AddUser({ roles, onClose, onDone }: { roles: Record<string, { name: string }>; onClose: () => void; onDone: () => void }) {
  const [f, setF] = useState({ name: '', email: '', role: 'forecaster', password: '' });
  const go = async () => { try { await api.post('/users', f); toast('User added'); onDone(); } catch (e) { toast((e as Error).message, true); } };
  return <Modal title="Add user" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn pri" onClick={go}>Add</button></>}>
    <div className="grid g2">
      <label className="f">Name<input className="inp" value={f.name} onChange={e => setF({ ...f, name: e.target.value })} /></label>
      <label className="f">Email<input className="inp" type="email" value={f.email} onChange={e => setF({ ...f, email: e.target.value })} /></label>
      <label className="f">Role<select className="inp" value={f.role} onChange={e => setF({ ...f, role: e.target.value })}>{Object.entries(roles).map(([k, r]) => <option key={k} value={k}>{r.name}</option>)}</select></label>
      <label className="f">Initial password (10+ characters)<input className="inp" type="password" autoComplete="new-password" value={f.password} onChange={e => setF({ ...f, password: e.target.value })} /></label>
    </div>
  </Modal>;
}
