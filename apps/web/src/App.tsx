import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { BrowserRouter, Link, NavLink, Navigate, Route, Routes, useNavigate } from 'react-router-dom';
import { api, type Me, type MetaInfo } from './api';
import { Toaster } from './components/ui';
import Login from './pages/Login';
import Portfolio from './pages/Portfolio';
import Users from './pages/Users';
import Workspace from './pages/Workspace';
import { Agents, RunPage } from './pages/Agents';
import Data from './pages/Data';
import ContextPage from './pages/Context';
import Settings from './pages/Settings';

interface Session { me: Me; meta: MetaInfo; can: (p: string) => boolean; signOut: () => void }
const Ctx = createContext<Session | null>(null);
export const useSession = () => useContext(Ctx)!;

/** Light by default; dark only when the person picks it. Remembered per browser. */
export const getTheme = () => (localStorage.getItem('meridian-theme') === 'dark' ? 'dark' : 'light');
export function setTheme(t: 'light' | 'dark') { localStorage.setItem('meridian-theme', t); if (t === 'dark') document.documentElement.dataset.theme = 'dark'; else delete document.documentElement.dataset.theme; }
setTheme(getTheme());

const initials = (n: string) => n.split(" ").map(x => x[0]).join("").slice(0, 2).toUpperCase();
const Mark = () => <span className="mk" aria-hidden><svg width="14" height="14" viewBox="0 0 14 14"><path d="M2 11 L7 3 L12 11" strokeWidth="1.8" fill="none" strokeLinecap="round" /></svg></span>;

/** Account button at the foot of the sidebar: theme, settings, users and sign out live here, not in a top bar. */
function Account() {
  const { me, signOut, can } = useSession();
  const nav = useNavigate();
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  const [t, setT] = useState(getTheme);
  useEffect(() => { if (!at) return; const close = (e: Event) => { if (!(e.target as HTMLElement).closest?.(".menu")) setAt(null); }; const k = (e: KeyboardEvent) => e.key === "Escape" && setAt(null);
    window.addEventListener("mousedown", close); window.addEventListener("keydown", k); return () => { window.removeEventListener("mousedown", close); window.removeEventListener("keydown", k); }; }, [at]);
  const go = (p: string) => { setAt(null); nav(p); };
  return <>
    <button className="acct" aria-haspopup="menu" aria-expanded={!!at} onClick={e => { const r = (e.currentTarget as HTMLElement).getBoundingClientRect(); setAt(at ? null : { x: r.left + 6, y: r.top - 6 }); }}>
      <span className="avatar">{initials(me.name)}</span><span style={{ lineHeight: 1.2, minWidth: 0 }}><span className="nm" style={{ fontSize: 13, fontWeight: 550, display: "block" }}>{me.name}</span><span className="tiny muted">{me.roleName}</span></span>
    </button>
    {at && <div className="menu" role="menu" style={{ left: at.x, bottom: window.innerHeight - at.y }}>
      <div className="hd">{me.org.name}</div>
      <button role="menuitem" onClick={() => { const n = t === "dark" ? "light" : "dark"; setTheme(n); setT(n); }}>{t === "dark" ? "Light theme" : "Dark theme"}</button>
      <button role="menuitem" onClick={() => go("/settings")}>Settings</button>
      {can("users") && <button role="menuitem" onClick={() => go("/admin/users")}>Users & roles</button>}
      <hr /><button role="menuitem" onClick={() => { setAt(null); signOut(); }}>Sign out</button>
    </div>}
  </>;
}

/** The left sidebar. On the home screens it is the product navigation; inside a forecast the page passes its own steps as children. */
export function Sidebar({ children }: { children?: React.ReactNode }) {
  const { me } = useSession();
  return <nav className="side" aria-label="Main">
    <Link to="/" className="brandrow"><Mark /><span style={{ fontWeight: 650 }}>Meridian</span><span className="org" title={me.org.name}>{me.org.name}</span></Link>
    {children ?? <>
      {([["/", "Forecasts"], ["/agents", "Agents"], ["/data", "Data"], ["/context", "Context & playbooks"]] as const).map(([to, l]) => <NavLink key={to} to={to} end={to === "/"} className="nv">{l}</NavLink>)}
      <div className="fill" />
      <NavLink to="/settings" className="nv">Settings</NavLink>
    </>}
    {children && <div className="fill" />}
    <Account />
  </nav>;
}
/** Home-screen pages call this; it is the sidebar now (the breadcrumb lives in each page heading). */
export function Header(_: { crumb?: React.ReactNode; children?: React.ReactNode }) { return <Sidebar />; }

export default function App() {
  const [s, setS] = useState<{ me: Me; meta: MetaInfo } | null | undefined>(undefined);
  const load = useCallback(async () => {
    try { const [me, meta] = await Promise.all([api.get<Me>('/auth/me'), api.get<MetaInfo>('/meta')]); setS({ me, meta }); }
    catch { setS(null); }
  }, []);
  useEffect(() => { load(); const f = () => setS(null); window.addEventListener('meridian:signedout', f); return () => window.removeEventListener('meridian:signedout', f); }, [load]);
  if (s === undefined) return <div className="empty">Loading…</div>;
  if (!s) return <><Login onIn={load} /><Toaster /></>;
  const session: Session = { ...s, can: p => s.me.perms.includes(p), signOut: async () => { await api.post('/auth/logout').catch(() => {}); setS(null); } };
  return (
    <Ctx.Provider value={session}>
      <BrowserRouter>
        <Routes>
          <Route path="/" element={<Portfolio />} />
          <Route path="/admin/users" element={<Users />} />
          <Route path="/agents" element={<Agents />} />
          <Route path="/agents/:id" element={<RunPage />} />
          <Route path="/data" element={<Data />} />
          <Route path="/context" element={<ContextPage />} />
          <Route path="/settings" element={<Settings />} />
          <Route path="/f/:id" element={<Navigate to="forecast" replace />} />
          <Route path="/f/:id/:step" element={<Workspace />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </BrowserRouter>
      <Toaster />
    </Ctx.Provider>
  );
}
