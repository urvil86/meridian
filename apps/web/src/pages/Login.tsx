import { useEffect, useState } from 'react';
import { api, ApiError } from '../api';

const DEMO = [['forecaster@meridian.local', 'Forecaster'], ['brand@meridian.local', 'Brand lead'], ['finance@meridian.local', 'Finance reviewer'], ['lead@meridian.local', 'Forecast lead'], ['admin@meridian.local', 'Administrator'], ['viewer@meridian.local', 'Viewer']];

export default function Login({ onIn }: { onIn: () => void }) {
  const [email, setEmail] = useState('forecaster@meridian.local'), [pw, setPw] = useState(''), [err, setErr] = useState(''), [busy, setBusy] = useState(false);
  const [mode, setMode] = useState<'in' | 'up'>('in'), [org, setOrg] = useState(''), [name, setName] = useState(''), [signup, setSignup] = useState(false);
  useEffect(() => { api.get<{ allowSignup: boolean }>('/auth/config').then(c => setSignup(c.allowSignup)).catch(() => {}); }, []);
  const go = async (e: React.FormEvent) => {
    e.preventDefault(); setBusy(true); setErr('');
    try { mode === 'in' ? await api.post('/auth/login', { email, password: pw }) : await api.post('/auth/register', { org, name, email, password: pw }); onIn(); }
    catch (x) { setErr(x instanceof ApiError ? x.message : 'Could not reach the server'); } finally { setBusy(false); }
  };
  return (
    <div className="login">
      <form className="lg-card stack gap16" onSubmit={go}>
        <div className="logo"><span className="mark" /><b style={{ letterSpacing: '0.04em' }}>MERIDIAN</b><span className="muted small">· deterministic forecasting</span></div>
        <div><h1>{mode === 'in' ? 'Sign in' : 'Create your organisation'}</h1><p className="muted small" style={{ margin: '4px 0 0' }}>What you can change depends on your role. Every change is stamped with your name and role.</p></div>
        {mode === 'up' && <><label className="f">Organisation<input className="inp" value={org} onChange={e => setOrg(e.target.value)} required /></label>
          <label className="f">Your name<input className="inp" value={name} onChange={e => setName(e.target.value)} required /></label></>}
        <label className="f">Work email<input className="inp" type="email" list="demo-users" value={email} onChange={e => setEmail(e.target.value)} autoComplete="username" required /></label>
        <datalist id="demo-users">{DEMO.map(([e, r]) => <option key={e} value={e}>{r}</option>)}</datalist>
        {mode === 'in' && <div className="row wrap tiny muted">Demo roles: {DEMO.map(([e, r]) => <button type="button" key={e} className="btn sm ghost" onClick={() => setEmail(e)}>{r}</button>)}</div>}
        <label className="f">Password<input className="inp" type="password" value={pw} onChange={e => setPw(e.target.value)} autoComplete="current-password" required placeholder={mode === 'in' ? '' : 'At least 10 characters'} /></label>
        {err && <div className="banner bad">{err}</div>}
        <button className="btn amber" disabled={busy} style={{ justifyContent: 'center' }}>{busy ? 'Signing in…' : mode === 'in' ? 'Sign in' : 'Create organisation'}</button>
        {signup && <button type="button" className="btn ghost sm" onClick={() => setMode(mode === 'in' ? 'up' : 'in')}>{mode === 'in' ? 'New company? Create an organisation' : 'Back to sign in'}</button>}
      </form>
    </div>
  );
}
