import { useEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

let pushToast: ((t: { text: string; err?: boolean; action?: { label: string; run: () => void } }) => void) | null = null;
export const toast = (text: string, err = false, action?: { label: string; run: () => void }) => pushToast?.({ text, err, action });
export function Toaster() {
  const [t, setT] = useState<{ text: string; err?: boolean; action?: { label: string; run: () => void } } | null>(null);
  useEffect(() => { pushToast = x => { setT(x); window.setTimeout(() => setT(cur => (cur === x ? null : cur)), x.err || x.action ? 7000 : 3500); }; return () => { pushToast = null; }; }, []);
  return t ? <div className={'toast' + (t.err ? ' err' : '')} role="status" onClick={() => setT(null)}>{t.text}{t.action && <button className="toast-act" onClick={e => { e.stopPropagation(); const a = t.action!; setT(null); a.run(); }}>{t.action.label}</button>}</div> : null;
}

export function Modal({ title, children, onClose, wide, footer }: { title: string; children: ReactNode; onClose: () => void; wide?: boolean; footer?: ReactNode }) {
  useEffect(() => { const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose(); window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k); }, [onClose]);
  return createPortal(
    <div className="scrim" onMouseDown={e => e.target === e.currentTarget && onClose()}>
      <div className={'modal framed' + (wide ? ' wide' : '')} role="dialog" aria-label={title}>
        <div className="modal-h row between"><h2>{title}</h2><button className="btn ghost sm" onClick={onClose} aria-label="Close">✕</button></div>
        <div className="modal-b">{children}</div>
        {footer && <div className="modal-f row end">{footer}</div>}
      </div>
    </div>, document.body);
}

export const Pill = ({ tone = '', children }: { tone?: '' | 'good' | 'warn' | 'bad' | 'info'; children: ReactNode }) => <span className={'pill ' + tone}>{children}</span>;
export function Seg<T extends string>({ value, options, onChange }: { value: T; options: [T, string][]; onChange: (v: T) => void }) {
  return <div className="seg" role="group">{options.map(([v, l]) => <button key={v} className={v === value ? 'on' : ''} onClick={() => onChange(v)}>{l}</button>)}</div>;
}
export function Tabs<T extends string>({ value, options, onChange }: { value: T; options: [T, string][]; onChange: (v: T) => void }) {
  return <div className="tabs" role="tablist">{options.map(([v, l]) => <button key={v} role="tab" aria-selected={v === value} className={v === value ? 'on' : ''} onClick={() => onChange(v)}>{l}</button>)}</div>;
}
export const Kpi = ({ label, value, delta, tone }: { label: string; value: ReactNode; delta?: ReactNode; tone?: 'up' | 'down' | '' }) =>
  <div className="kpi"><div className="l">{label}</div><div className="v">{value}</div>{delta != null && <div className={'d ' + (tone || 'muted')}>{delta}</div>}</div>;
export const PageHead = ({ title, lede, right }: { title: string; lede?: ReactNode; right?: ReactNode }) =>
  <div className="page-h"><div><h1>{title}</h1>{lede && <p>{lede}</p>}</div>{right && <div className="row wrap">{right}</div>}</div>;

export const STATUS_TONE: Record<string, '' | 'good' | 'warn' | 'bad' | 'info'> = {
  confirmed: 'good', locked: 'info', draft: 'warn', needs: 'bad', published: 'good', approved: 'info', submitted: 'warn', saved: '', rejected: 'bad', superseded: '',
  in_review: 'warn', pass: 'good', warn: 'warn', fail: 'bad', high: 'good', medium: 'warn', low: 'bad', pending: 'warn', accepted: 'good', reverted: ''
};
export const STATUS_TEXT: Record<string, string> = { confirmed: 'Confirmed', locked: 'Locked baseline', draft: 'To review', needs: 'Needs a value', in_review: 'In review', pass: 'Pass', warn: 'Review', fail: 'Fail' };
export const Status = ({ s }: { s?: string }) => s ? <Pill tone={STATUS_TONE[s] || ''}>{STATUS_TEXT[s] || s[0].toUpperCase() + s.slice(1)}</Pill> : null;

/** Two-step delete/replace button: asks inside the page instead of window.confirm (which some browsers auto-cancel). */
export function ConfirmButton({ label, question, onConfirm, className = 'btn sm danger', confirmLabel }: { label: ReactNode; question: ReactNode; onConfirm: () => void; className?: string; confirmLabel?: ReactNode }) {
  const [open, setOpen] = useState(false);
  if (!open) return <button className={className} onClick={e => { e.stopPropagation(); setOpen(true); }}>{label}</button>;
  return <span className="confirm-inline" onClick={e => e.stopPropagation()}>
    <span className="small">{question}</span>
    <button className="btn sm danger" autoFocus onClick={() => { setOpen(false); onConfirm(); }}>{confirmLabel ?? label}</button>
    <button className="btn sm ghost" onClick={() => setOpen(false)}>Cancel</button>
  </span>;
}
