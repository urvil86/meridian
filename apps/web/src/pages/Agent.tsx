import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { pick } from '@meridian/engine';
import { api, ApiError, type ProposalRow } from '../api';
import { useSession } from '../App';
import { STEPS, useWS } from './Workspace';
import { Pill, Status, Tabs, toast } from '../components/ui';
import { fmtDriver, money } from '../format';
import { Markdown } from '../components/Markdown';
import { coach, type Tip } from '../steps/flowModel';

interface Briefing { checks: { id: string; level: string; label: string; detail?: string }[]; issues: { level: string; where: string; message: string }[]; topDrivers: { id: string; label: string; swing: number }[]; open: { id: string; label: string; status: string; confidence?: string }[] }
interface Question { question: string; why?: string; options?: string[] }
type Att = { id: string; filename: string; kind: string; pages: number | null };
interface ChatInfo { id: string; title: string; count: number; updatedAt: string }
type Msg = { role: 'user' | 'assistant'; content: string; tools?: string[]; questions?: Question[]; files?: Att[]; proposals?: string[]; steps?: string[] };
const ATTACH_ACCEPT = '.pdf,.docx,.pptx,.xlsx,.xlsm,.csv,.tsv,.txt,.md,.json';
interface Done { reply: string; proposals: string[]; tools: string[]; questions?: Question[]; step?: string; steps?: string[] }
/** One Agent run as the panel shows it. */
interface RunView { label: string; activity: string[]; thought?: string; started: number }
type Tab = 'guide' | 'proposals' | 'chat' | 'checks';

/** Build steps the Agent drafts; the rest it reviews and explains. */
const DRAFTABLE = new Set(['setup', 'flow', 'assume', 'events', 'commercial', 'scenarios']);
const STEP_INTRO: Record<string, string> = {
  setup: 'Product, indication, horizon, markets, channels and valuation settings.',
  flow: 'The whole forecast: the patient funnel from population to treated patients and units, each step with its assumptions, then price, gross-to-net and net sales.',
  assume: 'Values by market for every input, with time paths, ranges, sources and confidence.',
  events: 'Dated market shocks: competitor launches, label and guideline changes, pricing, LOE.',
  commercial: 'Price, gross-to-net and channel per stream, and supply and sell-in if they matter.',
  forecast: 'Read the result: what drives it and whether it is plausible.',
  scenarios: 'Base, upside and downside with probabilities and narratives.',
  risk: 'Biggest sensitivities and weakly sourced inputs.',
  playground: 'Move assumptions and see net sales recalculate; the biggest sensitivities.',
  review: 'Open items and checks before submitting a version for approval.'
};
const MIN_W = 340, DEFAULT_W = 420;
const store = { get: <T,>(k: string, d: T): T => { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) as T : d; } catch { return d; } }, set: (k: string, v: unknown) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage off */ } } };

/** Long replies fold to their first lines so the panel stays scannable; "Show more" opens the rest. */
function Folded({ text }: { text: string }) {
  const [all, setAll] = useState(false);
  const long = text.length > 520 || text.split('\n').length > 9;
  return <>
    <div className={long && !all ? 'fold' : ''}><Markdown text={text} /></div>
    {long && <button className="linkish tiny" onClick={() => setAll(a => !a)}>{all ? 'Show less' : 'Show more'}</button>}
  </>;
}
export default function Agent({ onClose }: { onClose: () => void }) {
  const { meta, can } = useSession();
  const { id, doc, model, cur, dirty, reload, save, replace, copilotAsk, clearCopilotAsk } = useWS();
  const { step: rawStep = 'forecast' } = useParams();
  const step = rawStep === 'assume' || rawStep === 'commercial' ? 'flow' : rawStep;
  const nav = useNavigate();
  const stepIdx = Math.max(0, STEPS.findIndex(s => s[0] === step)), stepLabel = STEPS[stepIdx][1], next = STEPS[stepIdx + 1];

  /* ---- next best step: the app's deterministic checklist for the flow, shown under the conversation and given to the Agent */
  const tips = useMemo(() => coach(model, String(model.meta.brand || model.name)), [model]);
  const nextSteps = tips.slice(0, 6).map(t => `${t.title}: ${t.why}`);

  /* ---- layout: resizable width, remembered */
  const [width, setWidth] = useState(() => store.get('copilot-width', DEFAULT_W)), [wide, setWide] = useState(false);
  const maxW = () => Math.max(MIN_W, Math.min(960, window.innerWidth * 0.5));
  const drag = (e: React.PointerEvent) => {
    e.preventDefault(); const el = e.currentTarget as HTMLElement; el.setPointerCapture(e.pointerId); setWide(false);
    let w = width;
    const move = (ev: PointerEvent) => { w = Math.round(Math.min(maxW(), Math.max(MIN_W, window.innerWidth - ev.clientX))); setWidth(w); };
    const up = () => { el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', up); store.set('copilot-width', w); document.body.classList.remove('resizing'); };
    el.addEventListener('pointermove', move); el.addEventListener('pointerup', up); document.body.classList.add('resizing');
  };
  const nudge = (d: number) => setWidth(w => { const n = Math.min(maxW(), Math.max(MIN_W, w + d)); store.set('copilot-width', n); return n; });

  /* ---- data */
  const [tab, setTab] = useState<Tab>('guide');
  const [props, setProps] = useState<ProposalRow[]>([]), [brief, setBrief] = useState<Briefing | null>(null);
  const loadProps = useCallback(() => api.get<ProposalRow[]>(`/forecasts/${id}/proposals`).then(setProps).catch(() => {}), [id]);
  useEffect(() => { loadProps(); api.get<Briefing>(`/forecasts/${id}/briefing`).then(setBrief).catch(() => {}); }, [loadProps, id, doc.rev]);
  const pending = props.filter(p => p.status === 'pending');

  /* ---- build progress (per forecast, on this browser) */
  const [doneSteps, setDoneSteps] = useState<Record<string, boolean>>(() => store.get('build-' + id, {}));
  const markDone = (s: string, v = true) => setDoneSteps(d => { const n = { ...d, [s]: v }; store.set('build-' + id, n); return n; });

  /* ---- one Agent run at a time, streamed */
  const [run, setRun] = useState<RunView | null>(null), [, tick] = useState(0);
  const abort = useRef<AbortController | null>(null);
  useEffect(() => { if (!run) return; const t = window.setInterval(() => tick(x => x + 1), 1000); return () => window.clearInterval(t); }, [run]);
  const runCopilot = async (messages: Msg[], opts: { step?: string; mode?: 'chat' | 'draft'; label: string }): Promise<Done | null> => {
    const attachments = [...new Set(messages.flatMap(m => (m.files || []).map(f => f.id)))].slice(-10);
    const ctl = new AbortController(); abort.current = ctl;
    setRun({ label: opts.label, activity: [], started: Date.now() });
    let out: Done | null = null, err: string | null = null; const steps: string[] = [];
    try {
      await api.stream(`/forecasts/${id}/agent/stream`, { messages: messages.map(m => ({ role: m.role, content: m.content + (m.files?.length ? `\n\n[Attached: ${m.files.map(f => `${f.filename} (id ${f.id})`).join(', ')}]` : '') })), step: opts.step, mode: opts.mode, ...(attachments.length ? { attachments } : {}), ...(opts.mode === 'chat' && nextSteps.length ? { nextSteps } : {}) }, e => {
        if (e.type === 'tool' && e.label && steps[steps.length - 1] !== e.label) steps.push(String(e.label));
        if (e.type === 'tool' || e.type === 'status') {
          const line = String(e.label || e.text || '');
          setRun(r => !r || !line || r.activity[r.activity.length - 1] === line ? r : { ...r, activity: [...r.activity, line].slice(-8) });
        }
        else if (e.type === 'thought') setRun(r => r && { ...r, thought: String(e.text) });
        else if (e.type === 'done') out = e as unknown as Done;
        else if (e.type === 'error') err = String(e.message);
      }, ctl.signal);
    } catch (e) { err = ctl.signal.aborted ? 'Stopped' : (e as Error).message; }
    finally { setRun(null); abort.current = null; }
    if (err) { if (err !== 'Stopped') toast(err, true); return null; }
    const o = out as Done | null;
    if (o?.proposals.length) { await loadProps(); }
    return o && { ...o, steps };
  };
  const stop = () => abort.current?.abort();

  /* ---- Ask tab */
  const [msgs, setMsgs] = useState<Msg[]>(() => { try { return JSON.parse(sessionStorage.getItem('chat-' + id) || '[]'); } catch { return []; } });
  /* every conversation is saved on the server (per person and forecast) and can be reopened from the chat history */
  const newChatId = () => 'ch_' + Array.from(crypto.getRandomValues(new Uint8Array(9)), b => (b % 36).toString(36)).join('');
  const [chatId, setChatId] = useState<string>(() => sessionStorage.getItem('chatid-' + id) || newChatId());
  const [chats, setChats] = useState<ChatInfo[] | null>(null), [showChats, setShowChats] = useState(false);
  const loadChats = useCallback(() => api.get<ChatInfo[]>(`/forecasts/${id}/chats`).then(setChats).catch(() => setChats([])), [id]);
  useEffect(() => { try { sessionStorage.setItem('chatid-' + id, chatId); } catch { /* storage unavailable */ } }, [id, chatId]);
  useEffect(() => {
    if (!msgs.length) return;
    const t = window.setTimeout(() => api.put(`/forecasts/${id}/chats/${chatId}`, { messages: msgs }).then(() => { if (showChats) loadChats(); }).catch(() => {}), 400);
    return () => window.clearTimeout(t);
  }, [msgs, chatId, id]); // eslint-disable-line react-hooks/exhaustive-deps
  const newChat = () => { if (run) return; setMsgs([]); setChatId(newChatId()); setShowChats(false); };
  const openChat = async (cid: string) => { if (run) return; try { const c = await api.get<{ messages: Msg[] }>(`/forecasts/${id}/chats/${cid}`); setMsgs(c.messages); setChatId(cid); setShowChats(false); } catch (e) { toast((e as Error).message, true); } };
  const removeChat = async (cid: string) => { try { await api.del(`/forecasts/${id}/chats/${cid}`); if (cid === chatId) { setMsgs([]); setChatId(newChatId()); } loadChats(); } catch (e) { toast((e as Error).message, true); } };
  const [q, setQ] = useState('');
  /* documents attached to the next message: uploaded at once (text extracted on the server), sent with the message */
  const [files, setFiles] = useState<Att[]>([]), [uploading, setUploading] = useState(0), [dragOver, setDragOver] = useState(false);
  const fileIn = useRef<HTMLInputElement>(null);
  const attach = async (list: FileList | File[]) => {
    for (const file of Array.from(list).slice(0, 5)) {
      setUploading(n => n + 1);
      try {
        const fd = new FormData(); fd.append('file', file);
        const r = await fetch(`/api/forecasts/${id}/agent/attach`, { method: 'POST', body: fd, credentials: 'same-origin', headers: { 'x-meridian': '1' } });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(j.error || j.message || `Could not attach ${file.name}`);
        setFiles(f => [...f, j as Att]);
      } catch (e) { toast((e as Error).message, true); }
      finally { setUploading(n => n - 1); }
    }
  };
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => { try { sessionStorage.setItem('chat-' + id, JSON.stringify(msgs.slice(-30))); } catch { /* storage unavailable */ } end.current?.scrollIntoView({ block: 'end' }); }, [msgs, id, run]);
  const ask = async (text: string) => {
    if ((!text.trim() && !files.length) || run || uploading) return;
    const content = text.trim() || `Use the attached document${files.length > 1 ? 's' : ''} to update this forecast: propose the assumption changes it supports as one reviewable change.`;
    const nextMsgs: Msg[] = [...msgs, { role: 'user', content, ...(files.length ? { files } : {}) }];
    setMsgs(nextMsgs); setQ(''); setFiles([]);
    const r = await runCopilot(nextMsgs, { step, mode: 'chat', label: 'Answering' });
    setMsgs(r ? [...nextMsgs, { role: 'assistant', content: r.reply, tools: r.tools, questions: r.questions, proposals: r.proposals, steps: r.steps }] : [...nextMsgs, { role: 'assistant', content: '_No answer: the request was stopped or failed._' }]);
    if (r?.proposals.length) toast(`${r.proposals.length} change${r.proposals.length > 1 ? 's' : ''} ready: accept or reject it below`);
  };

  // a challenge on the page ("Ask the Agent") arrives here as a question
  useEffect(() => { if (copilotAsk && !run && meta.agent.enabled) { const t = copilotAsk; clearCopilotAsk(); setTab('chat'); ask(t); } }, [copilotAsk]); // eslint-disable-line react-hooks/exhaustive-deps

  /* ---- Guide tab: a conversation per step, so answers to questions redraft the same step */
  const [guide, setGuide] = useState<Record<string, Msg[]>>(() => { try { return JSON.parse(sessionStorage.getItem('guide-' + id) || '{}'); } catch { return {}; } });
  useEffect(() => { try { sessionStorage.setItem('guide-' + id, JSON.stringify(guide)); } catch { /* storage unavailable */ } }, [guide, id]);
  const [note, setNote] = useState(''), [answers, setAnswers] = useState<Record<number, string>>({}), [redo, setRedo] = useState(false);
  const [autoNext, setAutoNext] = useState(() => store.get('copilot-autonext', true));
  const pendingDraft = useRef<string | null>(null);
  const thread = guide[step] || [];
  const lastA = [...thread].reverse().find(m => m.role === 'assistant');
  const stepProps = pending.filter(p => p.payload.kind === 'flow' && p.payload.step === step);

  const draft = async (s: string, extra?: string) => {
    if (run) return;
    const label = STEPS.find(x => x[0] === s)?.[1] || s;
    const prior = guide[s] || [];
    const wb = model.meta.sourceWorkbook ? String(model.meta.sourceWorkbook) : '';
    const text = extra || (wb
      ? `Rebuild the ${label} step of ${model.name} from the Excel model ${wb}. Read the workbook first and mirror it: ${s === 'setup' ? 'product, indication, markets, currency, timeline and volume unit as the workbook has them' : s === 'flow' ? 'the same funnel from population to net sales, with every assumption linked to its workbook row, then check the reconciliation with the workbook revenue line' : s === 'events' ? 'the events and switches the workbook models (event ON/OFF tables, launches, LOE), with their dates and effects' : 'the scenarios in its scenario manager, as multipliers or overrides'}. Mark what you could not map exactly and ask me only what the workbook does not answer.`
      : `Draft the ${label} step for ${model.name}. Use your knowledge of the product and market; fill everything you reasonably can, mark what needs checking, and ask me only what you cannot infer.`) + (!extra && note.trim() ? `\nNotes from me: ${note.trim()}` : '');
    const msgsS: Msg[] = [...prior, { role: 'user', content: text }];
    setGuide(g => ({ ...g, [s]: msgsS })); setNote(''); setAnswers({});
    const before = pending.filter(p => p.payload.kind === 'flow' && p.payload.step === s).map(p => p.id);
    const r = await runCopilot(msgsS, { step: s, mode: DRAFTABLE.has(s) ? 'draft' : 'chat', label: `Drafting ${label}` });
    setGuide(g => ({ ...g, [s]: [...msgsS, { role: 'assistant', content: r ? r.reply : '_Stopped before finishing._', questions: r?.questions }] }));
    // a redraft supersedes the earlier draft of the same step
    if (r?.proposals.length && before.length) { await Promise.all(before.map(pid => api.post(`/forecasts/${id}/proposals/${pid}/reject`).catch(() => {}))); await loadProps(); }
  };
  // a forecast just created from an Excel model: start the guided rebuild on Setup
  const [sp, setSp] = useSearchParams();
  useEffect(() => { if (sp.get('build') !== 'excel' || run || !meta.agent.enabled) return; const p = new URLSearchParams(sp); p.delete('build'); setSp(p, { replace: true }); setTab('guide'); if (!(guide.setup || []).length) draft('setup'); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // after "Accept and continue", the next step drafts itself once its page is open
  useEffect(() => { if (pendingDraft.current === step) { pendingDraft.current = null; if (DRAFTABLE.has(step) && !(guide[step] || []).length) draft(step); } }, [step]); // eslint-disable-line react-hooks/exhaustive-deps
  const goNext = () => {
    markDone(step);
    if (!next) return;
    if (autoNext && DRAFTABLE.has(next[0])) pendingDraft.current = next[0];
    nav(`/f/${id}/${next[0]}`);
  };
  const answerQs = (qs: Question[]) => {
    const lines = qs.map((x, i) => answers[i]?.trim() ? `Q: ${x.question}\nA: ${answers[i].trim()}` : '').filter(Boolean);
    if (!lines.length) { toast('Answer at least one question, or accept the draft as it is.', true); return; }
    draft(step, `My answers:\n${lines.join('\n\n')}\n\nRevise your draft of this step to reflect them and propose the complete revised version.`);
  };

  /* ---- proposals */
  const decide = async (p: ProposalRow, d: 'accept' | 'reject', skip: number[] = []): Promise<boolean> => {
    try {
      if (d === 'accept' && dirty) { if (!(await save('Saved before accepting an Agent change'))) return false; }
      await api.post(`/forecasts/${id}/proposals/${p.id}/${d}`, skip.length ? { skip } : {});
      toast(d === 'accept' ? (skip.length ? `Accepted, ${skip.length} line${skip.length > 1 ? 's' : ''} left out` : 'Accepted and applied') : 'Rejected');
      await loadProps(); if (d === 'accept') await reload();
      return true;
    } catch (e) { toast((e as Error).message, true); return false; }
  };

  /* undo an accepted change from a chat answer: the forecast goes back to how it was just before it */
  const revert = async (p: ProposalRow) => {
    if (dirty && !confirm('You have unsaved edits. Reverting reloads the forecast and discards them. Continue?')) return;
    const go = (force?: boolean) => api.post(`/forecasts/${id}/proposals/${p.id}/revert`, force ? { force } : {});
    try { await go(); }
    catch (e) {
      const b = (e as ApiError).body as { needsConfirm?: boolean; message?: string } | undefined;
      if (!(e instanceof ApiError) || !b?.needsConfirm) { toast((e as Error).message, true); return; }
      if (!confirm(b.message + ' Revert anyway?')) return;
      try { await go(true); } catch (e2) { toast((e2 as Error).message, true); return; }
    }
    toast('Reverted: the forecast is back to how it was before this change'); await loadProps(); await reload();
  };

  const elapsed = run ? Math.floor((Date.now() - run.started) / 1000) : 0;
  const Running = () => run ? <div className="ag-run" role="status" aria-live="polite">
    <div className="row"><span className="spin" aria-hidden /><b>{run.label}</b><span className="tiny muted">{elapsed}s</span><span className="grow" /><button className="btn sm" onClick={stop}>Stop</button></div>
    <ul className="ag-act">{(run.activity.length ? run.activity : ['Starting']).map((a, i, arr) => <li key={i} className={i === arr.length - 1 ? 'now' : 'ok'}>{a}</li>)}</ul>
    {run.thought && <div className="tiny muted ag-thought">{run.thought}</div>}
    {elapsed > 25 && <div className="tiny muted">Drafting a whole step can take a minute or two.</div>}
  </div> : null;

  const SUGGEST = [`Fill in the ${stepLabel} page for me.`, 'What drives the forecast most, and which of those inputs are weakly sourced?', 'Are any assumptions implausible against analogs? Propose corrections.', 'Which market events are missing for this indication?'];
  const tabs: [Tab, string][] = [['guide', 'Build'], ['proposals', `Review${pending.length ? ` (${pending.length})` : ''}`], ['chat', 'Ask'], ['checks', 'Checks']];
  const style = { ['--agw' as string]: (wide ? maxW() : width) + 'px' } as React.CSSProperties;
  return (
    <aside className="agent" aria-label="Agent" style={style}>
      <div className="ag-resize" role="separator" aria-orientation="vertical" aria-label="Resize the Agent" tabIndex={0} title="Drag to resize · double-click to reset"
        onPointerDown={drag} onDoubleClick={() => { setWidth(DEFAULT_W); store.set('copilot-width', DEFAULT_W); setWide(false); }}
        onKeyDown={e => { if (e.key === 'ArrowLeft') nudge(24); if (e.key === 'ArrowRight') nudge(-24); }} />
      <div className="ag-h"><b>Agent</b>{pending.length > 0 && <Pill tone="warn">{pending.length} to review</Pill>}{run && <Pill tone="info">Working…</Pill>}<span className="grow" />
        <button className="btn sm ghost" onClick={() => setWide(w => !w)} aria-label={wide ? 'Narrow the Agent' : 'Widen the Agent'} title={wide ? 'Narrow' : 'Widen'}>{wide ? '⇥' : '⇤'}</button>
        <button className="btn sm ghost" onClick={onClose} aria-label="Close the Agent">✕</button></div>
      <div style={{ padding: '0 14px' }}><Tabs value={tab} onChange={setTab} options={tabs} /></div>
      <div className="ag-body">
        {!meta.agent.enabled && tab !== 'proposals' && tab !== 'checks' && <div className="banner warn">The Agent needs the company AI model. An administrator connects it under Settings → AI model. Review and Checks work without it.</div>}

        {tab === 'guide' && <>
          <ol className="ag-steps" aria-label="Build steps">{STEPS.map(([k, l], i) => {
            const has = pending.some(p => p.payload.kind === 'flow' && p.payload.step === k), on = k === step;
            return <li key={k} className={(on ? 'on ' : '') + (doneSteps[k] ? 'done' : has ? 'review' : '')}><button onClick={() => nav(`/f/${id}/${k}`)} title={l}>
              <span className="n">{doneSteps[k] ? '✓' : i + 1}</span><span className="l">{l}</span>{has && <span className="dot" aria-label="draft waiting" />}</button></li>;
          })}</ol>
          <div className="ag-card">
            <div className="row between"><h3>{stepIdx + 1}. {stepLabel}</h3>{doneSteps[step] ? <Pill tone="good">Reviewed</Pill> : stepProps.length ? <Pill tone="warn">Draft to review</Pill> : null}</div>
            <div className="small muted">{STEP_INTRO[step]}</div>
            {!run && meta.agent.enabled && (!stepProps.length || redo) && <>
              <textarea className="inp mt8" rows={2} value={note} onChange={e => setNote(e.target.value)} placeholder={stepProps.length ? 'What should change in the draft?' : step === 'setup' ? 'Anything I should know? e.g. "US and EU5, infants and toddlers, launched 2023"' : 'Anything to take into account? (optional)'} />
              <button className={'btn mt8' + (stepProps.length ? '' : ' pri')} onClick={() => { setRedo(false); draft(step); }}>{DRAFTABLE.has(step) ? (thread.length ? `Redraft ${stepLabel}` : `Draft ${stepLabel} with the Agent`) : `Review ${stepLabel} with the Agent`}</button>
            </>}
            {!run && meta.agent.enabled && stepProps.length > 0 && !redo && <button className="linkish small mt8" onClick={() => setRedo(true)}>Redraft with changes…</button>}
          </div>
          {thread.length > 0 && !run && lastA && <div className="msg a md-msg"><Folded text={lastA.content} /></div>}
          {!run && lastA?.questions?.length ? <div className="ag-card">
            <h3>Questions for you</h3>
            {lastA.questions.map((x, i) => <div key={i} className="mt8">
              <div className="small"><b>{x.question}</b></div>{x.why && <div className="tiny muted">{x.why}</div>}
              {x.options?.length ? <div className="row wrap mt4">{x.options.map(o => <button key={o} className={'chip' + (answers[i] === o ? ' on' : '')} onClick={() => setAnswers(a => ({ ...a, [i]: o }))}>{o}</button>)}</div> : null}
              <input className="inp sm mt4" value={answers[i] || ''} onChange={e => setAnswers(a => ({ ...a, [i]: e.target.value }))} placeholder="Your answer" />
            </div>)}
            <button className="btn mt8" onClick={() => answerQs(lastA.questions!)}>Send answers and redraft</button>
          </div> : null}
          <Running />
          {!run && stepProps.map(p => <ProposalCard key={p.id} p={p} dirty={dirty} cur={cur} model={model} onDecide={decide}
            nextLabel={next ? next[1] : undefined} onAcceptedNext={goNext} />)}
          {!run && !stepProps.length && (doneSteps[step] || thread.length > 0 || !DRAFTABLE.has(step)) && <div className="row wrap">
            {!doneSteps[step] && <button className="btn sm" onClick={() => markDone(step)}>Mark {stepLabel} as reviewed</button>}
            {next && <button className="btn sm pri" onClick={goNext}>Continue to {next[1]} →</button>}
          </div>}
          <label className="row tiny muted"><input type="checkbox" checked={autoNext} onChange={e => { setAutoNext(e.target.checked); store.set('copilot-autonext', e.target.checked); }} />Draft the next step automatically when I continue</label>
        </>}

        {tab === 'proposals' && <>
          <div className="tiny muted">Changes proposed by the Agent and by market-signal monitoring. Untick any line you do not want; nothing changes until someone with the right role accepts.</div>
          {!pending.length && <div className="empty small">Nothing waiting for review.</div>}
          {pending.map(p => <ProposalCard key={p.id} p={p} dirty={dirty} cur={cur} model={model} onDecide={decide} />)}
          {props.some(p => p.status !== 'pending') && <details><summary className="small muted">Decided ({props.filter(p => p.status !== 'pending').length})</summary>
            {props.filter(p => p.status !== 'pending').map(p => <div key={p.id} className="small mt8"><Status s={p.status} /> {summaryOf(p, model, cur)} <span className="tiny muted">· {p.decided_by_name}</span></div>)}</details>}
        </>}

        {tab === 'chat' && <>
          <div className="agchats"><button className="btn sm" onClick={() => { setShowChats(v => !v); if (!showChats) loadChats(); }} aria-expanded={showChats}>Chats ▾</button>
            <span className="tiny muted grow" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{msgs.length ? (msgs.find(m => m.role === 'user')?.content || '').slice(0, 60) : 'New chat'}</span>
            <button className="btn sm" onClick={newChat} disabled={!!run || !msgs.length}>New chat</button></div>
          {showChats && <div className="agchatlist">{chats == null ? <div className="tiny muted">Loading…</div> : !chats.length ? <div className="tiny muted">No saved chats yet. Every conversation is saved here automatically.</div>
            : chats.map(c => <div key={c.id} className={'agchat' + (c.id === chatId ? ' on' : '')}><button className="linkish grow" onClick={() => openChat(c.id)} disabled={!!run}><span className="small">{c.title}</span><span className="tiny muted"> · {new Date(c.updatedAt).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })} · {c.count} message{c.count === 1 ? '' : 's'}</span></button>
              <button className="linkbtn tiny down" aria-label={`Delete chat ${c.title}`} onClick={() => { if (confirm(`Delete the chat "${c.title}"?`)) removeChat(c.id); }}>Delete</button></div>)}</div>}
          {meta.agent.enabled && <div className="tiny muted">Ask anything, or ask it to fill in or fix the page you are on. Changes come back as proposals for you to accept. Model: {meta.agent.label || meta.agent.model}.</div>}
          {msgs.length === 0 && meta.agent.enabled && <div className="stack">{SUGGEST.map(s => <button key={s} className="btn sm" style={{ height: 'auto', padding: '6px 10px', whiteSpace: 'normal', textAlign: 'left' }} onClick={() => ask(s)}>{s}</button>)}</div>}
          {msgs.map((m, i) => <div key={i} className={'msg ' + (m.role === 'user' ? 'u' : 'a md-msg')}>{m.role === 'user' ? <>{m.files?.length ? <div className="attrow">{m.files.map(f => <span key={f.id} className="attchip" title={f.filename}><FileIcon />{f.filename}</span>)}</div> : null}{m.content}</> : <Folded text={m.content} />}
            {m.questions?.length ? <ul className="small mt8">{m.questions.map((x, k) => <li key={k}><button className="linkish" onClick={() => setQ(x.question + ' ')}>{x.question}</button></li>)}</ul> : null}
            {m.steps?.length ? <details className="agsteps mt8"><summary className="tiny muted">{m.steps.length} step{m.steps.length > 1 ? 's' : ''}</summary><ol className="tiny muted">{m.steps.map((x, k) => <li key={k}>{x}</li>)}</ol></details>
              : m.tools?.length ? <div className="tiny muted mt8">Used: {Array.from(new Set(m.tools)).join(', ').replace(/_/g, ' ')}</div> : null}
            {m.proposals?.map(pid => { const pr = props.find(x => x.id === pid); if (!pr) return null;
              return pr.status === 'pending' ? <div key={pid} className="mt8"><ProposalCard p={pr} dirty={dirty} cur={cur} model={model} onDecide={decide} /></div>
                : <div key={pid} className="agdone small mt8"><Status s={pr.status} /> <span className="grow">{summaryOf(pr, model, cur)}</span>{pr.status === 'accepted' && can('flow') && <button className="btn sm" title="Put the forecast back to how it was before this change" onClick={() => revert(pr)}>↶ Revert this change</button>}</div>; })}</div>)}
          <Running />
          {!run && msgs.length === 0 && <NextStep tips={tips} ro={!can('flow')} onDo={x => { const t = structuredClone(model); const r = x.act!.run(t); replace(t); nav(`/f/${id}/flow${typeof r === 'string' ? '?sel=' + encodeURIComponent(r) : ''}`); }} onShow={x => nav(`/f/${id}/flow?sel=${encodeURIComponent(x.select!)}`)} onAsk={x => ask(x.ask)} />}
          {!run && pending.filter(p => !msgs.some(m => m.proposals?.includes(p.id))).length > 0 && msgs.length > 0 && <button className="btn sm" style={{ alignSelf: 'flex-start' }} onClick={() => setTab('proposals')}>Open Review ({pending.length})</button>}
          <div ref={end} />
        </>}

        {tab === 'checks' && brief && <>
          <h3>Run checks</h3>{brief.checks.map(c => <div key={c.id} className="row small"><Status s={c.level} /><span>{c.label}</span></div>)}
          <h3 className="mt8">Biggest swing factors</h3>{brief.topDrivers.map(d => <div key={d.id} className="row small between"><span>{d.label}</span><span className="muted">{money(d.swing, cur)}</span></div>)}
          <h3 className="mt8">Open inputs ({brief.open.length})</h3>{brief.open.slice(0, 12).map(d => <div key={d.id} className="row small"><Status s={d.status} /><span>{d.label}</span></div>)}
          {brief.issues.length > 0 && <><h3 className="mt8">Model warnings</h3>{brief.issues.slice(0, 8).map((x, i) => <div key={i} className="tiny">{x.where}: {x.message}</div>)}</>}
          <div className="tiny muted">Checks reflect the saved forecast.</div>
        </>}
      </div>
      {tab === 'chat' && meta.agent.enabled && <form className={'ag-in' + (dragOver ? ' drop' : '')} onSubmit={e => { e.preventDefault(); ask(q); }}
        onDragOver={e => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); setDragOver(true); } }} onDragLeave={() => setDragOver(false)}
        onDrop={e => { if (e.dataTransfer.files.length) { e.preventDefault(); setDragOver(false); attach(e.dataTransfer.files); } }}>
        {(files.length > 0 || uploading > 0) && <div className="attrow">{files.map(f => <span key={f.id} className="attchip" title={f.filename}><FileIcon />{f.filename}<button type="button" onClick={() => setFiles(x => x.filter(y => y.id !== f.id))} aria-label={`Remove ${f.filename}`}>✕</button></span>)}
          {uploading > 0 && <span className="attchip muted">Reading {uploading} file{uploading > 1 ? 's' : ''}…</span>}</div>}
        <div className="row" style={{ gap: 6, alignItems: 'flex-end' }}>
          <button type="button" className="btn attbtn" onClick={() => fileIn.current?.click()} title="Attach documents: PDF, Word, PowerPoint, Excel, CSV or text" aria-label="Attach documents"><svg width="15" height="15" viewBox="0 0 16 16" aria-hidden><path d="M10.5 4.5 5.6 9.4a1.5 1.5 0 0 0 2.1 2.1l5.2-5.2a3 3 0 0 0-4.2-4.2L3.4 7.4a4.5 4.5 0 0 0 6.4 6.4l4.2-4.2" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" /></svg></button>
          <input ref={fileIn} type="file" multiple accept={ATTACH_ACCEPT} hidden onChange={e => { if (e.target.files?.length) attach(e.target.files); e.target.value = ''; }} />
          <textarea className="inp grow" rows={2} value={q} onChange={e => setQ(e.target.value)} placeholder={files.length ? 'What should I do with this? (optional)' : `Ask about ${stepLabel}, attach a document, or drop one here…`} onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); ask(q); } }} />
          {run ? <button type="button" className="btn" onClick={stop}>Stop</button> : <button className="btn pri" disabled={(!q.trim() && !files.length) || uploading > 0}>Send</button>}
        </div></form>}
    </aside>
  );
}

function summaryOf(p: ProposalRow, model: ReturnType<typeof useWS>['model'], cur: string) {
  if (p.payload.kind === 'driver') {
    const d = model.drivers[p.payload.driverId];
    return d ? <><b>{d.label}</b> · {p.payload.market}: {fmtDriver(d, pick(d.value as never, p.payload.market), cur)} → <b>{fmtDriver(d, p.payload.value, cur)}</b></> : <>Unknown assumption {p.payload.driverId}</>;
  }
  if (p.payload.kind === 'flow') return <b>{p.payload.summary}</b>;
  const e = p.payload.event;
  return <><b>{e.name}</b> · {e.date} · {e.effect === 'multiply' ? `${e.magnitude >= 0 ? '+' : ''}${(e.magnitude * 100).toFixed(0)}%` : e.magnitude} on {e.target.driver || '#' + e.target.tag}{e.markets?.length ? ` (${e.markets.join(', ')})` : ''}</>;
}

/** A proposal to review: every line can be left out before accepting. */
function ProposalCard({ p, dirty, cur, model, onDecide, nextLabel, onAcceptedNext }: {
  p: ProposalRow; dirty: boolean; cur: string; model: ReturnType<typeof useWS>['model'];
  onDecide: (p: ProposalRow, d: 'accept' | 'reject', skip?: number[]) => Promise<boolean>; nextLabel?: string; onAcceptedNext?: () => void;
}) {
  const [off, setOff] = useState<Set<number>>(new Set()), [busy, setBusy] = useState(false), [why, setWhy] = useState(false);
  const f = p.payload.kind === 'flow' ? p.payload : null;
  const n = f ? f.steps.length : 1, kept = n - off.size;
  const toggle = (i: number) => setOff(s => { const x = new Set(s); if (x.has(i)) x.delete(i); else x.add(i); return x; });
  const act = async (d: 'accept' | 'reject', thenNext = false) => { setBusy(true); const ok = await onDecide(p, d, [...off]); setBusy(false); if (ok && thenNext) onAcceptedNext?.(); };
  const delta = f?.impact ? f.impact.after.cumNet - f.impact.before.cumNet : null;
  return <div className="prop">
    <div className="row between"><Pill tone={p.source === 'signal' ? 'info' : 'warn'}>{p.source === 'signal' ? 'Market signal' : 'Agent draft'}</Pill><span className="tiny muted">{p.kind === 'event' ? 'New event' : f?.step ? `${STEPS.find(s => s[0] === f.step)?.[1] || f.step}` : p.kind === 'flow' ? 'Model change' : 'Assumption'}</span></div>
    <div className="small mt8">{summaryOf(p, model, cur)}</div>
    {f && <>
      <div className="row between mt8 tiny muted"><span>{kept} of {n} change{n > 1 ? 's' : ''} selected</span>
        <span><button className="linkish" onClick={() => setOff(new Set())}>All</button> · <button className="linkish" onClick={() => setOff(new Set(f.steps.map((_, i) => i)))}>None</button></span></div>
      <ul className="ag-lines">{f.steps.map((s, i) => { const c = f.confidence?.[i]; return <li key={i} className={off.has(i) ? 'off' : ''}>
        <label><input type="checkbox" checked={!off.has(i)} onChange={() => toggle(i)} /><span>{s}</span>{c && c !== 'high' && <Pill tone={c === 'low' ? 'bad' : 'warn'}>{c === 'low' ? 'check' : 'medium'}</Pill>}</label></li>; })}</ul>
      {f.impact && f.step !== 'setup' && <div className="impact"><span>Cumulative net {money(f.impact.before.cumNet, cur)} → <b>{money(f.impact.after.cumNet, cur)}</b>{delta ? <span className={delta > 0 ? 'pos' : 'neg'}> ({delta > 0 ? '+' : ''}{money(delta, cur)})</span> : null}</span>{off.size > 0 && <span className="tiny muted">for all lines</span>}</div>}
      {f.warnings?.length ? <div className="tiny mt8 warns">{f.warnings.slice(0, 4).join(' · ')}</div> : null}
    </>}
    {p.rationale && <div className="tiny muted mt8">{why ? <div className="md-msg"><Markdown text={p.rationale} /></div> : p.rationale.length < 220 ? p.rationale.replace(/^- /gm, '· ') : <>{p.rationale.replace(/^- /gm, '· ').slice(0, 200)}… <button className="linkish" onClick={() => setWhy(true)}>Why, in full</button></>}</div>}
    <div className="row wrap mt8">
      {onAcceptedNext && nextLabel ? <button className="btn sm pri" disabled={busy || !kept} onClick={() => act('accept', true)}>{off.size ? `Accept ${kept} & continue` : 'Accept & continue'} → {nextLabel}</button> : null}
      <button className={'btn sm' + (onAcceptedNext && nextLabel ? '' : ' pri')} disabled={busy || !kept} onClick={() => act('accept')}>{off.size ? `Accept ${kept} of ${n}` : 'Accept'}</button>
      <button className="btn sm" disabled={busy} onClick={() => act('reject')}>Reject</button>
    </div>
  </div>;
}

/** The next best step for the forecast flow, under the conversation: do it, see it on the page, or ask about it. */
function NextStep({ tips, ro, onDo, onShow, onAsk }: { tips: Tip[]; ro: boolean; onDo: (t: Tip) => void; onShow: (t: Tip) => void; onAsk: (t: Tip) => void }) {
  const [more, setMore] = useState(false);
  if (!tips.length) return <div className="coach done small"><span className="ag-dot" aria-hidden /><span><b>The funnel is complete.</b> <span className="muted">Every gate from population to net sales is in place and valued.</span></span></div>;
  const row = (x: Tip, main: boolean) => <div key={x.id} className="stack" style={{ gap: 6 }}>
    <div>{main && <div className="tiny muted" style={{ textTransform: 'uppercase', letterSpacing: '.04em' }}>Next best step</div>}<b className={main ? '' : 'small'}>{x.title}</b><div className="tiny muted" style={{ marginTop: 2 }}>{x.why}</div></div>
    <div className="row wrap" style={{ gap: 6 }}>
      {x.act && !ro && <button className={'btn sm' + (main ? ' pri' : '')} onClick={() => onDo(x)}>{x.act.label}</button>}
      {x.select && <button className="btn sm" onClick={() => onShow(x)}>Show me</button>}
      <button className="btn sm ghost" onClick={() => onAsk(x)}>Help me with this</button>
    </div>
  </div>;
  const [t, ...rest] = tips;
  return <div className="coach" role="status"><span className="ag-dot" aria-hidden />
    <div className="grow stack" style={{ gap: 12 }}>{row(t, true)}
      {more && rest.map(x => row(x, false))}
      {rest.length > 0 && <button className="linkbtn tiny" style={{ alignSelf: 'flex-start' }} onClick={() => setMore(m => !m)}>{more ? 'Show less' : `${rest.length} more step${rest.length > 1 ? 's' : ''}`}</button>}</div>
  </div>;
}

function FileIcon() { return <svg width="11" height="11" viewBox="0 0 12 12" aria-hidden style={{ flex: 'none' }}><path d="M3 1h4l3 3v7H3z M7 1v3h3" fill="none" stroke="currentColor" strokeWidth="1.1" /></svg>; }
