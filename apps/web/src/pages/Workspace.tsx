import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { run, canonical, validateModel, pick, type Model, type RunResult, type Issue } from '@meridian/engine';
import { fmtDriver, money as fmtMoney } from '../format';
import { api, ApiError, type ForecastDoc } from '../api';
import { Sidebar, useSession } from '../App';
import { toast } from '../components/ui';
import Agent from './Agent';
import Setup from '../steps/Setup';
import Flow from '../steps/Flow';
import Events from '../steps/Events';
import Forecast from '../steps/Forecast';
import Scenarios from '../steps/Scenarios';
import Playground from '../steps/Playground';
import Review from '../steps/Review';

export const STEPS: [string, string, React.FC][] = [
  ['setup', 'Setup', Setup], ['flow', 'Forecast flow', Flow], ['events', 'Events', Events],
  ['scenarios', 'Scenarios', Scenarios], ['forecast', 'Forecast', Forecast], ['playground', 'Playground', Playground], ['review', 'Review & versions', Review]
];
/** Pages folded into the forecast flow: assumptions, price and channel are edited on the step they belong to. */
const MERGED: Record<string, string> = { assume: 'flow', commercial: 'flow', risk: 'playground' };
const BUILD_STEPS = 3;

interface WS {
  id: string; doc: ForecastDoc; model: Model; result: RunResult; issues: Issue[]; dirty: boolean; saving: boolean;
  edit: (fn: (m: Model) => void) => void; replace: (m: Model) => void; save: (note?: string) => Promise<boolean>; discard: () => void; reload: () => Promise<void>;
  scenarioId: string; setScenarioId: (s: string) => void; market: string; setMarket: (g: string) => void; cur: string;
  /** a question queued for the Agent (from a challenge); the drawer sends it and clears it */
  copilotAsk: string | null; askCopilot: (text: string) => void; clearCopilotAsk: () => void;
  /** undo / redo of model edits (also ⌘Z / ⇧⌘Z) */
  undo: () => void; redo: () => void; canUndo: boolean; canRedo: boolean;
  /** a scenario being built by editing assumptions anywhere in the forecast; null when none */
  scenarioDraft: { name: string } | null; startScenario: () => void;
}

/** Edits big enough that the Agent should offer a second opinion. Deterministic and cheap; the Agent only runs if the person asks. */
export interface Challenge { id: string; text: string; prompt: string }
function challengeEdits(a: Model, b: Model): Challenge[] {
  const out: Challenge[] = [];
  for (const [id, d] of Object.entries(b.drivers)) {
    const o = a.drivers[id]; if (!o) continue;
    for (const g of b.markets.map(x => x.id)) {
      const x = pick(o.value as never, g) as unknown, y = pick(d.value as never, g) as unknown;
      if (x === y || x == null || y == null) continue;
      let big = false;
      if (typeof x === 'number' && typeof y === 'number') {
        if (d.kind === 'rate' || d.unit === 'pct') big = Math.abs(y - x) >= 0.2 || (x > 0 && (y / x >= 3 || y / x <= 1 / 3));
        else big = (x > 0 && (y / x >= 3 || y / x <= 1 / 3)) || (x > 0 && y === 0);
      } else if (typeof x === 'string' && typeof y === 'string' && /^\d{4}-\d{2}$/.test(x) && /^\d{4}-\d{2}$/.test(y)) {
        const m = (s2: string) => Number(s2.slice(0, 4)) * 12 + Number(s2.slice(5));
        big = Math.abs(m(y) - m(x)) >= 24;
      }
      if (!big) continue;
      const fa = fmtDriver(d, x as never, b.currency), fb = fmtDriver(d, y as never, b.currency);
      out.push({ id: `${id}:${g}:${String(y)}`, text: `${d.label} (${g}) changed from ${fa} to ${fb}.`,
        prompt: `I just changed "${d.label}" in ${g} from ${fa} to ${fb}. Is that plausible for ${b.name}? If it looks wrong, challenge me briefly with your reasoning and the likely range; if it is fine, say so in one line.` });
    }
  }
  return out.slice(0, 3);
}
const Ctx = createContext<WS | null>(null);
export const useWS = () => useContext(Ctx)!;

export default function Workspace() {
  const { id, step: rawStep = 'forecast' } = useParams();
  const step = MERGED[rawStep] || rawStep;
  const nav = useNavigate();
  const { can } = useSession();
  const [doc, setDoc] = useState<ForecastDoc | null>(null);
  const [model, setModel] = useState<Model | null>(null);
  const [scenarioId, setScenarioId] = useState('base'), [market, setMarket] = useState('ALL');
  const [saving, setSaving] = useState(false), [agentOpen, setAgentOpen] = useState(false), [viewAt, setViewAt] = useState<DOMRect | null>(null);
  const [saveState, setSaveState] = useState<'saved' | 'saving' | 'error' | 'conflict'>('saved');
  const [challenges, setChallenges] = useState<Challenge[]>([]), [copilotAsk, setCopilotAsk] = useState<string | null>(null);
  const saveRef = useRef<((note?: string, auto?: boolean) => Promise<boolean>) | null>(null);
  /* undo history of model edits, per forecast; a reload or a save never enters it */
  const hist = useRef<{ undo: Model[]; redo: Model[] }>({ undo: [], redo: [] }), [, setHistTick] = useState(0);
  const modelRef = useRef<Model | null>(null); modelRef.current = model;
  useEffect(() => { hist.current = { undo: [], redo: [] }; setHistTick(t => t + 1); }, [id]);
  const track = (next: Model) => { const cur = modelRef.current; if (cur && cur !== next) { hist.current.undo.push(cur); if (hist.current.undo.length > 80) hist.current.undo.shift(); hist.current.redo = []; setHistTick(t => t + 1); } setModel(next); };
  const undo = () => { const h = hist.current, cur = modelRef.current; if (!h.undo.length || !cur) { toast('Nothing to undo'); return; } h.redo.push(cur); setModel(h.undo.pop()!); setHistTick(t => t + 1); toast(`Undone${h.undo.length ? '' : ' (back to where you started)'}`); };
  const redo = () => { const h = hist.current, cur = modelRef.current; if (!h.redo.length || !cur) { toast('Nothing to redo'); return; } h.undo.push(cur); setModel(h.redo.pop()!); setHistTick(t => t + 1); toast('Redone'); };
  const undoRef = useRef({ undo, redo }); undoRef.current = { undo, redo };
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey)) return;
      const key = e.key.toLowerCase(); if (key !== 'z' && key !== 'y') return;
      if ((e.target as HTMLElement).closest?.('input, textarea, select, [contenteditable="true"]')) return; // the field's own undo
      e.preventDefault(); if (key === 'y' || e.shiftKey) undoRef.current.redo(); else undoRef.current.undo();
    };
    window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k);
  }, []);
  /* scenario draft: assumption edits made anywhere go into a new scenario instead of the base forecast */
  const [draft, setDraft] = useState<{ name: string; base: Model; prev: string } | null>(null);
  useEffect(() => { setDraft(null); }, [id]);
  const baseRun = useMemo(() => { if (!draft) return null; try { return run(draft.base, { scenarioId: draft.base.scenarios[0]?.id, lite: true }); } catch { return null; } }, [draft]);

  const reload = useCallback(async () => {
    try { const d = await api.get<ForecastDoc>(`/forecasts/${id}`); setDoc(d); setModel(d.model); }
    catch (e) { toast((e as Error).message, true); nav('/'); }
  }, [id, nav]);
  useEffect(() => { reload(); }, [reload]);
  // ⌘K / Ctrl+K opens and closes the Agent from anywhere in the forecast
  // a forecast just created from an Excel model opens with the Agent, which starts drafting Setup from the workbook
  const [sp] = useSearchParams();
  useEffect(() => { if (sp.get('build') === 'excel') setAgentOpen(true); }, [sp]);
  useEffect(() => { const k = (e: KeyboardEvent) => { if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setAgentOpen(o => !o); } }; window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k); }, []);
  useEffect(() => { if (!viewAt) return; const c = (e: Event) => { if (!(e.target as HTMLElement).closest?.('.menu, .viewbtn')) setViewAt(null); }; window.addEventListener('mousedown', c); return () => window.removeEventListener('mousedown', c); }, [viewAt]);

  const dirty = useMemo(() => !!doc && !!model && canonical(doc.model) !== canonical(model), [doc, model]);
  useEffect(() => { const h = (e: BeforeUnloadEvent) => { if (dirty) e.preventDefault(); }; window.addEventListener('beforeunload', h); return () => window.removeEventListener('beforeunload', h); }, [dirty]);
  const issues = useMemo(() => { try { return model ? validateModel(model) : []; } catch (e) { return [{ level: 'error' as const, where: 'model', message: (e as Error).message }]; } }, [model]);
  const blocking = issues.some(i => i.level === 'error');
  const lastGood = useMemo(() => ({ r: null as RunResult | null }), []);
  const result = useMemo(() => {
    if (!model) return null;
    if (blocking && lastGood.r) return lastGood.r;
    try { const sid = model.scenarios.some(s => s.id === scenarioId) ? scenarioId : model.scenarios[0].id; lastGood.r = run(model, { scenarioId: sid }); }
    catch (e) { console.warn(e); }
    return lastGood.r;
  }, [model, scenarioId, blocking, lastGood]);
  // auto-save: a moment after the last edit, as long as the model is valid and nobody else saved in between
  useEffect(() => {
    if (!dirty && saveState === 'error') { setSaveState('saved'); return; }
    if (!dirty || blocking || saving || saveState === 'conflict' || draft) return;
    const t = window.setTimeout(() => { saveRef.current?.('Auto-saved', true); }, 1200);
    return () => window.clearTimeout(t);
  }, [model, dirty, blocking, saving, saveState, draft]);

  if (!doc || !model || !result) return <div className="app"><Sidebar><div className="fsub">Loading…</div></Sidebar><div className="col"><div className="empty">Loading forecast…</div></div></div>;

  const ws: WS = {
    id: id!, doc, model, result, issues, dirty, saving, scenarioId, setScenarioId, market, setMarket, cur: model.currency,
    edit: fn => { const n = structuredClone(modelRef.current!); fn(n); track(n); },
    replace: m => track(m),
    discard: () => track(doc.model),
    undo, redo, canUndo: hist.current.undo.length > 0, canRedo: hist.current.redo.length > 0,
    scenarioDraft: draft ? { name: draft.name } : null,
    startScenario: () => { if (draft) return; setDraft({ name: `Scenario ${model.scenarios.length + 1}`, base: model, prev: scenarioId }); setScenarioId(model.scenarios[0]?.id || 'base'); },
    reload: async () => { setSaveState('saved'); await reload(); },
    copilotAsk, askCopilot: t => { setAgentOpen(true); setCopilotAsk(t); }, clearCopilotAsk: () => setCopilotAsk(null),
    save: note => saveRef.current!(note)
  };
  saveRef.current = async (note?: string, auto = false) => {
    if (!dirty) return true;
    if (blocking) { if (!auto) toast('Fix the errors flagged on this page before saving.', true); return false; }
    const sent = model;
    setSaving(true); setSaveState('saving');
    try {
      const r = await api.put<{ rev: number; kpis: ForecastDoc['kpis']; hash: string; changes: unknown[] }>(`/forecasts/${id}`, { model: sent, rev: doc.rev, note });
      setDoc(d => d && { ...d, model: sent, rev: r.rev, kpis: r.kpis, hash: r.hash });
      setSaveState('saved');
      const ch = challengeEdits(doc.model, sent);
      if (ch.length) setChallenges(c => [...c.filter(x => !ch.some(y => y.id === x.id)), ...ch].slice(-3));
      if (!auto) toast(r.changes.length ? `Saved ${r.changes.length} change${r.changes.length > 1 ? 's' : ''}` : 'Everything is saved');
      return true;
    } catch (e) {
      const er = e as ApiError;
      setSaveState(er.status === 409 ? 'conflict' : 'error');
      toast(er.status === 409 ? er.message + ' Your edits are kept on this page.' : `Not saved: ${er.message}`, true);
      return false;
    } finally { setSaving(false); }
  };
  const fallback = STEPS.find(s => s[0] === 'forecast')!;
  const Page = (STEPS.find(s => s[0] === step) || fallback)[2];
  const readOnly = !can('flow') && !can('inputs') && !can('price') && !can('events') && !can('scenarios');

  const stepName = (STEPS.find(s2 => s2[0] === step) || fallback)[1];
  const toReview = Object.values(model.drivers).filter(d => d.status === 'draft' || d.status === 'needs').length;
  const errs = issues.filter(i => i.level === 'error').length;
  const count: Record<string, [number, boolean] | undefined> = { flow: errs ? [errs, true] : toReview ? [toReview, false] : undefined };
  const scen = model.scenarios.find(s2 => s2.id === scenarioId) || model.scenarios[0];
  const mName = market === 'ALL' ? 'All markets' : model.markets.find(g => g.id === market)?.name || market;
  const saved = saving ? ['Saving…', 'busy'] : blocking && dirty ? ['Not saved: fix errors', 'err'] : saveState === 'conflict' ? ['Save conflict', 'err'] : saveState === 'error' ? ['Not saved', 'err'] : dirty ? ['Unsaved', 'dirty'] : ['Saved', ''];
  /* the scenario being drafted: which assumptions differ from the base forecast, and anything else that changed (not kept) */
  const dchg = draft ? Object.keys(model.drivers).filter(k => draft.base.drivers[k] && (canonical(model.drivers[k].value) !== canonical(draft.base.drivers[k].value) || canonical(model.drivers[k].path ?? null) !== canonical(draft.base.drivers[k].path ?? null))) : [];
  const dother = !!draft && (canonical({ ...model, drivers: Object.keys(model.drivers).sort() }) !== canonical({ ...draft.base, drivers: Object.keys(draft.base.drivers).sort() }));
  const saveDraft = () => {
    if (!draft) return;
    const n = structuredClone(draft.base), ids = new Set(n.scenarios.map(x => x.id));
    let sid = draft.name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 24) || 'scenario'; const root = sid; let i = 2; while (ids.has(sid)) sid = root + '_' + i++;
    n.scenarios.push({ id: sid, name: draft.name.trim() || sid, kind: 'custom', narrative: `Built in the forecast flow: ${dchg.map(k => model.drivers[k].label).join(', ')}.`,
      overrides: Object.fromEntries(dchg.map(k => [k, { value: structuredClone(model.drivers[k].value), path: structuredClone(model.drivers[k].path ?? { method: 'flat' }) }])) } as Model['scenarios'][number]);
    hist.current = { undo: [draft.base], redo: [] }; setModel(n); setScenarioId(sid); setDraft(null);
    toast(`Saved scenario ${draft.name}: ${dchg.length} assumption${dchg.length === 1 ? '' : 's'}. The base forecast is unchanged.`);
  };
  const discardDraft = () => { if (!draft) return; hist.current = { undo: [], redo: [] }; setModel(draft.base); setScenarioId(draft.prev); setDraft(null); toast('Scenario discarded'); };
  const navItem = ([k, l]: [string, string, React.FC], i: number) => <Link key={k} to={`/f/${id}/${k}`} className={'nv' + (step === k ? ' on' : '')} aria-current={step === k ? 'page' : undefined}>
    <span className="ic">{i + 1}</span>{l}{count[k] && <span className={'cnt' + (count[k]![1] ? ' bad' : '')} title={count[k]![1] ? 'Errors to fix' : 'To review'}>{count[k]![0]}</span>}</Link>;

  return (
    <Ctx.Provider value={ws}>
      <div className="app">
        <Sidebar>
          <Link to="/" className="back">← All forecasts</Link>
          <div className="fname">{model.name}</div>
          <div className="fsub">{model.markets.map(g => g.id).join(', ')}{readOnly ? ' · read-only' : ''}</div>
          <div className="sect">Build</div>
          {STEPS.slice(0, BUILD_STEPS).map((s2, i) => navItem(s2, i))}
          <div className="sect">Analyse & govern</div>
          {STEPS.slice(BUILD_STEPS).map((s2, i) => navItem(s2, i + BUILD_STEPS))}
        </Sidebar>
        <div className="col">
          <header className="topbar">
            <nav className="crumbs" aria-label="Breadcrumb"><Link to="/" className="hide-sm">Forecasts</Link><span className="sl hide-sm">/</span><Link to={`/f/${id}/forecast`} style={{ color: 'var(--ink-2)' }}>{model.name}</Link><span className="sl">/</span><b>{stepName}</b></nav>
            <span className={'saved ' + saved[1]} aria-live="polite"><span className="d" />{draft ? 'Drafting a scenario' : saved[0]}</span>
            <span className="undo hide-sm"><button className="tb" onClick={undo} disabled={!ws.canUndo} title="Undo (⌘Z)" aria-label="Undo">↶</button><button className="tb" onClick={redo} disabled={!ws.canRedo} title="Redo (⇧⌘Z)" aria-label="Redo">↷</button></span>
            <span className="grow" />
            <button className="viewbtn" aria-haspopup="menu" aria-expanded={!!viewAt} onClick={e => setViewAt(viewAt ? null : (e.currentTarget as HTMLElement).getBoundingClientRect())}><span className="lb hide-sm">View</span>{scen.name} · {mName}<span aria-hidden>▾</span></button>
            {viewAt && <div className="menu" role="menu" style={{ top: viewAt.bottom + 6, right: Math.max(8, window.innerWidth - viewAt.right) }}>
              <div className="hd">Scenario</div>
              {model.scenarios.map(s2 => <button key={s2.id} role="menuitemradio" aria-checked={s2.id === scen.id} onClick={() => { setScenarioId(s2.id); setViewAt(null); }}><span style={{ width: 14 }}>{s2.id === scen.id ? '✓' : ''}</span>{s2.name}</button>)}
              {!draft && can('scenarios') && <button role="menuitem" onClick={() => { setViewAt(null); ws.startScenario(); nav(`/f/${id}/flow`); }}><span style={{ width: 14 }}>+</span>New scenario from the flow</button>}
              <hr /><div className="hd" style={{ borderBottom: 0 }}>Market</div>
              {[{ id: 'ALL', name: 'All markets' }, ...model.markets].map(g => <button key={g.id} role="menuitemradio" aria-checked={g.id === market} onClick={() => { setMarket(g.id); setViewAt(null); }}><span style={{ width: 14 }}>{g.id === market ? '✓' : ''}</span>{g.name}</button>)}
            </div>}
            <button className={'btn sm' + (agentOpen ? ' on' : '')} style={agentOpen ? { borderColor: 'var(--accent)', color: 'var(--accent)' } : undefined} onClick={() => setAgentOpen(o => !o)} aria-pressed={agentOpen} title="Open the Agent (⌘K)">Agent <span className="kbd hide-sm">⌘K</span></button>
            {can('save') && <button className="btn sm pri hide-sm" onClick={() => nav(`/f/${id}/review`)}>Submit for review</button>}
          </header>
          <div className="body">
            <main id="main"><div className="page">
              <select className="inp steps-mobile" aria-label="Step" value={step} onChange={e => nav(`/f/${id}/${e.target.value}`)}>{STEPS.map(([k, l], i) => <option key={k} value={k}>{i + 1}. {l}</option>)}</select>
              {dirty && (blocking || saveState === 'conflict' || saveState === 'error') && <div className="savebar">
                <b>{saveState === 'conflict' ? 'Someone else saved this forecast' : 'Not saved yet'}</b>
                <span className="small muted">{blocking ? <span className="down">{(() => { const e = issues.filter(i => i.level === 'error'); return <>{e[0].message}{e.length > 1 ? ` (and ${e.length - 1} more)` : ''}. Changes save automatically once this is fixed.</>; })()}</span>
                  : saveState === 'conflict' ? 'Your edits are kept on this page. Reload to see their changes (your edits will be lost), or keep working and copy what you need.' : 'The last save failed.'}</span>
                <span className="grow" /><button className="btn sm" onClick={ws.discard}>Undo my edits</button>
                {saveState === 'conflict' ? <button className="btn sm pri" onClick={() => ws.reload()}>Reload</button> : !blocking && <button className="btn sm pri" disabled={saving} onClick={() => { setSaveState('saved'); ws.save(); }}>Try again</button>}
              </div>}
              {draft && <div className="scnbar" role="region" aria-label="Scenario being built">
                <div className="row wrap" style={{ gap: 10 }}>
                  <span className="scntag">New scenario</span>
                  <input className="inp sm" style={{ width: 220 }} value={draft.name} onChange={e => setDraft({ ...draft, name: e.target.value })} aria-label="Scenario name" />
                  <span className="small grow">{dchg.length ? <><b>{dchg.length} assumption{dchg.length > 1 ? 's' : ''} changed</b> <span className="muted" title={dchg.map(k => model.drivers[k].label).join('\n')}>({dchg.slice(0, 3).map(k => model.drivers[k].label).join(', ')}{dchg.length > 3 ? `, +${dchg.length - 3}` : ''})</span>
                    {baseRun && <> · net {result.kpis.window.join('–')} <b>{fmtMoney(result.kpis.cumNet, model.currency)}</b> vs Base {fmtMoney(baseRun.kpis.cumNet, model.currency)}</>}</> : <span className="muted">Edit any assumption in the flow, canvas or grid. Changes go into this scenario; the base forecast stays as it is.</span>}</span>
                  <button className="btn sm" onClick={discardDraft}>Discard</button>
                  <button className="btn sm pri" disabled={!dchg.length || !draft.name.trim()} onClick={saveDraft}>Save scenario</button>
                </div>
                {dother && <div className="tiny" style={{ marginTop: 6, color: 'var(--warn)' }}>Only assumption values go into a scenario. Other changes made while drafting (steps, events, new assumptions) are dropped when you save or discard.</div>}
              </div>}
              {challenges.map(c => <div key={c.id} className="challenge mb16" role="status">
                <div><b>Agent check:</b> {c.text} That is a big move.</div>
                <div className="row wrap"><button className="btn sm pri" onClick={() => { ws.askCopilot(c.prompt); setChallenges(x => x.filter(y => y.id !== c.id)); }}>Ask the Agent</button>
                  <button className="btn sm" onClick={() => setChallenges(x => x.filter(y => y.id !== c.id))}>It's right</button></div>
              </div>)}
              <Page />
            </div></main>
            {agentOpen && <Agent onClose={() => setAgentOpen(false)} />}
          </div>
        </div>
      </div>
    </Ctx.Provider>
  );
}
