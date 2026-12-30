import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useSearchParams } from 'react-router-dom';
import { DriverBook, NODE_TYPES, nodeDrivers, priced, type FlowNode, type Model, type NodeType } from '@meridian/engine';
import { useWS } from '../pages/Workspace';
import { useSession } from '../App';
import { PageHead, Pill, Seg, toast } from '../components/ui';
import { DriverSelect, FactorList, DriverEditor } from './common';
import { fmtDriver, money, num, pct } from '../format';
import { StepPanel, REVENUE_ROWS, revenueValue } from './StepPanel';
import FlowGrid from './FlowGrid';
import { scaffold, isMissing } from './flowModel';
import { SourcePanel } from './SourceModel';
import { EvBadge, useStepEvents } from './EventMarks';
import * as F from './flowOps';

type Loc = F.Loc;
type View = 'list' | 'canvas' | 'grid';
const store = { get: (k: string, d: string) => { try { return localStorage.getItem(k) || d; } catch { return d; } }, set: (k: string, v: string) => { try { localStorage.setItem(k, v); } catch { /* storage off */ } } };

/** Everything both views need: selection, values, and the structural edits (run on a copy, then swapped in). */
function useFlow() {
  const { model, replace, result, market, scenarioId } = useWS();
  const { can } = useSession();
  const ro = !can('flow');
  const [sel, setSel] = useState<string>(model.flow.roots[0]?.id || '');
  const [pi, setPi] = useState(() => Math.max(0, result.periods.findIndex(p => p.year === model.valuation.windowStart + 4)));
  const mk = market === 'ALL' ? 'ALL' : market;
  const val = (id: string) => result.nodeAnnual[id]?.[mk]?.[pi] ?? 0;
  const op = (fn: (m: Model) => string | null | boolean | void, fail?: string) => {
    if (ro) return;
    const t = structuredClone(model); const r = fn(t);
    if (r === false) { if (fail) toast(fail, true); return; }
    replace(t); if (typeof r === 'string') setSel(r);
  };
  // assumption values for the period shown, as the engine evaluates them (path, scenario and events included)
  const book = useMemo(() => new DriverBook(model, { scenarioId: result.scenarioId }), [model, result.scenarioId, scenarioId]); // eslint-disable-line react-hooks/exhaustive-deps
  const bookOff = useMemo(() => new DriverBook(model, { scenarioId: result.scenarioId, eventsOn: Object.fromEntries(model.events.map(e => [e.id, false])) }), [model, result.scenarioId]);
  const avgIn = (b: DriverBook, id: string) => {
    const d = model.drivers[id]; if (!d || d.kind === 'date') return null;
    const p = result.periods[pi]; if (!p) return null;
    const g = mk === 'ALL' ? model.markets[0].id : mk; const s = b.series(id, g);
    let t = 0; for (let m = p.startMonth; m <= p.endMonth; m++) t += s[m]; return t / (p.endMonth - p.startMonth + 1);
  };
  const dval = (id: string) => avgIn(book, id);
  /** The entered value when applied events change this assumption in the period shown (else null). */
  const dentered = (id: string) => { const a = avgIn(book, id), b = avgIn(bookOff, id); return a != null && b != null && Math.abs(a - b) > 1e-12 ? b : null; };
  return { model, result, ro, sel, setSel, pi, setPi, mk, val, op, dval, dentered };
}
type FlowCtx = ReturnType<typeof useFlow>;

/* ------------------------------------------------------------------------------------------ the type picker */
function TypeMenu({ at, onPick, onClose, withPopulation }: { at: { x: number; y: number }; onPick: (t: NodeType) => void; onClose: () => void; withPopulation?: boolean }) {
  useEffect(() => { const c = (e: Event) => { if (!(e.target as HTMLElement).closest?.('.menu')) onClose(); }; const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('mousedown', c); window.addEventListener('keydown', k); return () => { window.removeEventListener('mousedown', c); window.removeEventListener('keydown', k); }; }, [onClose]);
  const types = withPopulation ? (['population', ...F.STEP_TYPES] as NodeType[]) : F.STEP_TYPES;
  return <div className="menu" role="menu" style={{ left: Math.min(at.x, window.innerWidth - 300), top: Math.min(at.y, window.innerHeight - 380), width: 290 }}>
    <div className="hd">Add a step</div>
    {types.map(t => <button key={t} role="menuitem" onClick={() => { onPick(t); onClose(); }} style={{ alignItems: 'flex-start' }}>
      <span className={'ty ty-' + t} style={{ marginTop: 1 }}>{F.SHORT[t]}</span><span><span style={{ display: 'block', color: 'var(--ink)' }}>{NODE_TYPES[t].name}</span><span className="tiny muted">{NODE_TYPES[t].does.split('. ')[0]}</span></span></button>)}
  </div>;
}

/* ------------------------------------------------------------------------------------- step actions (shared) */
function StepActions({ f, compact }: { f: FlowCtx; compact?: boolean }) {
  const { model, sel, op } = f;
  const [menu, setMenu] = useState<{ x: number; y: number; where: 'below' | 'above' } | null>(null);
  const [confirm, setConfirm] = useState(false);
  useEffect(() => setConfirm(false), [sel]);
  const l = F.locate(model, sel); if (!l) return null;
  const c = F.can(model, sel), n = l.node, scope = F.removeScope(model, sel);
  const below = (e: React.MouseEvent, where: 'below' | 'above' = 'below') => { const r = (e.currentTarget as HTMLElement).getBoundingClientRect(); setMenu({ x: r.left, y: r.bottom + 4, where }); };
  const kids = n.children?.length || 0;
  const what = scope === 'stream' ? `the whole stream "${n.label}" (${F.countNodes(n)} steps)` : scope === 'branches' ? `"${n.label}" and its ${kids} branches` : `"${n.label}"`;
  const B = (label: string, title: string, on: boolean, fn: (e: React.MouseEvent) => void, key?: string) => <button key={key} className="tb" title={title} aria-label={title} disabled={!on} onClick={e => { e.stopPropagation(); fn(e); }}>{label}</button>;
  return <div className={'stepbar' + (compact ? ' compact' : '')} onClick={e => e.stopPropagation()} onMouseDown={e => e.stopPropagation()}>
    {confirm ? <span className="row" style={{ gap: 6, padding: '0 4px' }}><span className="small">Delete {what}?{scope === 'step' && kids ? ' The steps below move up.' : ''}</span>
      <button className="btn sm danger" autoFocus onClick={() => { setConfirm(false); op(m => F.remove(m, sel)); }}>Delete</button><button className="btn sm ghost" onClick={() => setConfirm(false)}>Cancel</button></span> : <>
      {B('↑', 'Move up (⌥↑)', c.up, () => op(m => { F.moveUp(m, sel); return sel; }))}
      {B('↓', 'Move down (⌥↓)', c.down, () => op(m => { F.moveDown(m, sel); return sel; }))}
      {(c.left || c.right) && <>{B('‹', 'Move branch left (⌥←)', c.left, () => op(m => { F.moveSide(m, sel, -1); return sel; }))}{B('›', 'Move branch right (⌥→)', c.right, () => op(m => { F.moveSide(m, sel, 1); return sel; }))}</>}
      <span className="sepv" />
      {n.type === 'split' ? B('+ Branch', 'Add a branch to this split', true, () => op(m => F.addBranch(m, sel)))
        : B(compact ? '+' : '+ Step below', 'Insert a step below', c.below, e => below(e))}
      {!compact && l.parent && B('+ Above', 'Insert a step above', true, e => below(e, 'above'))}
      {c.split && B(compact ? '⑂' : '⑂ Split here', 'Split the flow after this step into branches', true, () => op(m => F.splitHere(m, sel)))}
      <span className="sepv" />
      {B(compact ? '⌫' : 'Delete', scope === 'step' ? 'Delete this step' : 'Delete ' + (scope === 'stream' ? 'this stream' : 'this split and its branches'), true, () => setConfirm(true))}
    </>}
    {menu && <TypeMenu at={menu} onClose={() => setMenu(null)} onPick={t => op(m => scaffold(m, menu.where === 'above' ? F.insertAbove(m, sel, t) : F.insertBelow(m, sel, t)))} />}
  </div>;
}

/* -------------------------------------------------------------------------------------------- drag and drop */
function useDnd(f: FlowCtx) {
  const [drag, setDrag] = useState<string | null>(null), [over, setOver] = useState<{ id: string; where: 'above' | 'below' } | null>(null);
  const props = (n: FlowNode) => f.ro ? {} : {
    draggable: true,
    onDragStart: (e: React.DragEvent) => { e.stopPropagation(); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', n.id); setDrag(n.id); },
    onDragEnd: () => { setDrag(null); setOver(null); },
    onDragOver: (e: React.DragEvent) => { if (!drag || drag === n.id) return; e.preventDefault(); const r = (e.currentTarget as HTMLElement).getBoundingClientRect(); const where = e.clientY < r.top + r.height / 2 ? 'above' : 'below'; if (over?.id !== n.id || over.where !== where) setOver({ id: n.id, where }); },
    onDragLeave: (e: React.DragEvent) => { if (!(e.currentTarget as HTMLElement).contains(e.relatedTarget as Node)) setOver(o => o?.id === n.id ? null : o); },
    onDrop: (e: React.DragEvent) => { e.preventDefault(); const d = drag, o = over; setDrag(null); setOver(null); if (d && o) f.op(m => F.relocate(m, d, o.id, o.where) ? d : false, 'A split moves with its branches, so it can only go at the end of a step or onto another split.'); }
  };
  const cls = (n: FlowNode) => (drag === n.id ? ' dragging' : '') + (over?.id === n.id ? ' drop-' + over.where : '');
  return { props, cls };
}

/* ------------------------------------------------------------------------------------------------- the page */
export default function Flow() {
  const f0 = useFlow();
  // picking a step opens its assumptions in a pop-up over the page, in every view; closing keeps the step selected
  const [open, setOpen] = useState(false);
  const f: FlowCtx = { ...f0, setSel: ((v: string | ((p: string) => string)) => { const id = typeof v === "function" ? v(f0.sel) : v; f0.setSel(id); setOpen(!!id); }) as FlowCtx["setSel"] };
  const { model, result, ro, sel, setSel, pi, setPi, op } = f;
  const { market, setMarket, cur, issues, scenarioDraft, startScenario } = useWS();
  const { can } = useSession();
  const flowWarn = issues.filter(i => i.level === 'warning' && /^(node|flow)/.test(i.where));
  const [view, setView] = useState<View>(() => store.get('flow-view', 'list') as View);
  const [stream, setStream] = useState('all');
  const [drv, setDrv] = useState<string | null>(null);
  const [addAt, setAddAt] = useState<{ x: number; y: number } | null>(null);
  const roots = stream === 'all' ? model.flow.roots : model.flow.roots.filter(r => r.id === stream);
  useEffect(() => { if (stream !== 'all' && !model.flow.roots.some(r => r.id === stream)) setStream('all'); }, [model, stream]);
  const loc = sel ? F.locate(model, sel) : null;
  const upd = (fn: (n: FlowNode) => void) => op(m => { const l = F.locate(m, sel); if (l) fn(l.node); return sel; });
  // ⌥↑ ⌥↓ ⌥← ⌥→ move the selected step, from anywhere on the page except text fields
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (!e.altKey || ro || !sel || (e.target as HTMLElement).closest?.('input, textarea, select')) return;
      const fn = { ArrowUp: F.moveUp, ArrowDown: F.moveDown, ArrowLeft: (m: Model, id: string) => F.moveSide(m, id, -1), ArrowRight: (m: Model, id: string) => F.moveSide(m, id, 1) }[e.key];
      if (fn) { e.preventDefault(); op(m => { fn(m, sel); return sel; }); }
    };
    window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k);
  });
  const [params, setParams] = useSearchParams();
  useEffect(() => { const g = params.get('missing'); if (g && model.markets.some(x => x.id === g)) setMarket(g); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const product = String(model.meta.brand || model.name);
  const pick = (id?: string) => { if (!id) return; if (id === '@grid') { setView('grid'); return; } setSel(id); };
  // the Agent's "Show me" opens a step here: /flow?sel=<step>
  const want = params.get('sel');
  useEffect(() => { if (!want) return; pick(want); setStream('all'); const p = new URLSearchParams(params); p.delete('sel'); setParams(p, { replace: true }); window.setTimeout(() => document.querySelector('.fstep.on')?.scrollIntoView({ block: 'center', behavior: 'smooth' }), 80); }, [want]); // eslint-disable-line react-hooks/exhaustive-deps

  return <>
    <PageHead title="Forecast flow" lede={<>The whole forecast on one page, from {model.flow.roots[0]?.label.toLowerCase() || 'the population'} to net sales. Select any step to set its assumptions and see how its number is calculated; the grid shows every number by year or month.</>}
      right={<>
        <Seg value={view} onChange={v => { setView(v); store.set('flow-view', v); }} options={[['list', 'Flow'], ['canvas', 'Canvas'], ['grid', 'Grid']]} />
        {!ro && view !== 'grid' && <button className="btn" onClick={e => { const r = (e.currentTarget as HTMLElement).getBoundingClientRect(); setAddAt({ x: r.left - 120, y: r.bottom + 4 }); }}>New stream</button>}
        {can('scenarios') && !scenarioDraft && <button className="btn" onClick={startScenario} title="Change several assumptions here and save them as a scenario; the base forecast stays as it is">New scenario</button>}
      </>} />
    <SourcePanel />
    {view !== 'grid' && <div className="ftools">
      {model.flow.roots.length > 1 && <div className="stabs" role="tablist" aria-label="Streams">
        <button role="tab" aria-selected={stream === 'all'} className={stream === 'all' ? 'on' : ''} onClick={() => setStream('all')}>All streams</button>
        {model.flow.roots.map(r => <button key={r.id} role="tab" aria-selected={stream === r.id} className={stream === r.id ? 'on' : ''} onClick={() => { setStream(r.id); f0.setSel(r.id); }} title={r.notes || r.label}>{streamName(model, r)}</button>)}
      </div>}
      <span className="grow" />
      <Seg value={market} onChange={setMarket} options={[['ALL', 'All markets'], ...model.markets.map(g => [g.id, g.id] as [string, string])]} />
      <select className="inp sm" style={{ width: 110 }} aria-label="Values for period" value={pi} onChange={e => setPi(Number(e.target.value))}>{result.periods.map((p, i) => <option key={i} value={i}>{p.label}</option>)}</select>
    </div>}
    {flowWarn.length > 0 && <div className="agentbar mb16" role="status"><span className="grow small"><b>{flowWarn.length} thing{flowWarn.length > 1 ? 's' : ''} to check in the flow:</b> {flowWarn.slice(0, 3).map(i => i.message).join(' · ')}{flowWarn.length > 3 ? ' …' : ''}</span></div>}
    {view === 'grid' ? <FlowGrid roots={model.flow.roots} onSelect={pick} /> :
      <div className="fmain">{view === 'list' ? <ListView f={f} roots={roots} /> : <CanvasView f={f} roots={roots} />}</div>}
    {open && sel && (loc || sel.startsWith('@')) && !drv && <StepSheet onClose={() => setOpen(false)}>
      <StepPanel key={sel} sel={sel} setSel={setSel} pi={pi} onClose={() => setOpen(false)} settings={loc ? <div className="stack" style={{ gap: 0 }}>{!ro && <StepActions key={sel} f={f} />}<div style={{ paddingTop: 12 }}><Inspector loc={loc} upd={upd} ro={ro} openDriver={setDrv} money={(v: number) => money(v, cur)} /></div></div> : undefined} />
    </StepSheet>}
    {view !== 'grid' && <details className="card mt16"><summary><b>Building blocks</b> <span className="small muted">what each kind of step does</span></summary>
      <div className="grid g4 mt8">{Object.entries(NODE_TYPES).map(([k, t]) => <div key={k}><span className={'pill ty-' + k}>{t.name}</span><div className="small mt8">{t.does}</div><div className="tiny muted mt8">{t.examples}</div></div>)}</div></details>}
    {drv && <DriverEditor id={drv} onClose={() => setDrv(null)} />}
    {addAt && <TypeMenu at={addAt} withPopulation onClose={() => setAddAt(null)} onPick={t => op(m => { const id = F.addStream(m); if (t !== 'population') { const l = F.locate(m, id)!; const n = F.makeNode(m, t); l.list[l.index] = n; } setStream('all'); return scaffold(m, m.flow.roots[m.flow.roots.length - 1].id); })} />}
  </>;
}

/** A step's assumptions, calculation and settings as a pop-up over the page; Esc or ✕ closes it. */
function StepSheet({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  useEffect(() => { const k = (e: KeyboardEvent) => { if (e.key === 'Escape' && !(e.target as HTMLElement).closest?.('input, textarea, select')) onClose(); }; window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k); }, [onClose]);
  return createPortal(<div className="scrim sheet" onMouseDown={e => e.target === e.currentTarget && onClose()}>
    <div className="modal stepsheet finsp" role="dialog" aria-label="Step assumptions">{children}</div>
  </div>, document.body);
}

/* --------------------------------------------------------------------------------------------- list view */
/** Streams are named by their starting step; when two share a name (two "Total population" roots), their notes tell them apart. */
function streamName(model: Model, r: FlowNode) { const i = model.flow.roots.indexOf(r); return model.flow.roots.filter(x => x.label === r.label).length > 1 ? (r.notes || `${r.label} ${i + 1}`) : r.label; }
function shareText(model: Model, n: FlowNode) { return n.shareDriver ? (model.drivers[n.shareDriver]?.label || n.shareDriver) : n.shareDriver === '' ? 'choose a share' : 'remainder'; }

function Gap({ f, after }: { f: FlowCtx; after: FlowNode }) {
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  return <div className="flink">{!f.ro && <button className="add" title="Insert a step here" aria-label={`Insert a step after ${after.label}`} onClick={e => { const r = (e.currentTarget as HTMLElement).getBoundingClientRect(); setAt({ x: r.left, y: r.bottom + 4 }); }}>+</button>}
    {at && <TypeMenu at={at} onClose={() => setAt(null)} onPick={t => f.op(m => scaffold(m, F.insertBelow(m, after.id, t)))} />}</div>;
}

function ListView({ f, roots }: { f: FlowCtx; roots: FlowNode[] }) {
  const { model, val, sel, setSel, result } = f;
  const dnd = useDnd(f), evm = useStepEvents();
  const [folded, setFolded] = useState<Set<string>>(new Set());
  const toggle = (id: string) => setFolded(s => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const card = (n: FlowNode, parent: FlowNode | null, top: number) => {
    const v = val(n.id), leaf = F.isLeaf(n);
    return <div key={n.id} data-id={n.id} className={'fstep' + (sel === n.id ? ' on' : '') + dnd.cls(n)} {...dnd.props(n)} onClick={() => setSel(n.id)} role="button" tabIndex={0} aria-pressed={sel === n.id}
      onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSel(n.id); } }} title={n.label}>
      {!f.ro && <span className="grip" aria-hidden title="Drag to move">⋮⋮</span>}
      <span className={'ty ty-' + n.type}>{F.SHORT[n.type]}</span>
      <span className="lbl">{n.label}{parent?.type === 'split' && <span className={'tiny ' + (n.shareDriver === '' ? 'down' : 'muted')}> · {shareText(model, n)}</span>}</span>
      {leaf && n.revenue && <span className="money-leaf" title="Priced stream">$</span>}
      <span className="val">{num(v)}{result.nodeMeta[n.id]?.measure === 'level' ? <span className="tiny muted"> avg</span> : ''}</span>
      <span className="bar" style={{ width: `${Math.min(100, (v / Math.max(1, top)) * 100)}%` }} />
      <EvBadge step={n.id} map={evm} />
      <Chips f={f} n={n} />
    </div>;
  };
  const stageSteps = (n: FlowNode) => { let c = 0, x: FlowNode | undefined = n; while (x) { c++; const k: FlowNode[] = x.children || []; if (k.length !== 1 || k[0].stage) break; x = k[0]; } return c; };
  /** A straight run of steps, then its branches side by side. Render functions, not components, so focus survives edits. */
  const chain = (start: FlowNode, parent: FlowNode | null, top: number): React.ReactNode => {
    const out: React.ReactNode[] = []; let cur: FlowNode | undefined = start, p = parent, fold: string | null = null, hidden = 0;
    const flush = () => { if (hidden) { out.push(<div key={'h' + out.length} className="ffold small muted">{hidden} step{hidden > 1 ? 's' : ''} folded</div>); hidden = 0; } };
    while (cur) {
      if (cur.stage) { flush(); const id = cur.id; fold = folded.has(id) ? id : null;
        out.push(<button key={'s' + id} className="fstage" onClick={() => toggle(id)} aria-expanded={!fold}><span className="car">{fold ? '▸' : '▾'}</span><b>{cur.stage}</b><span className="tiny muted">{stageSteps(cur)} step{stageSteps(cur) > 1 ? 's' : ''}</span></button>); }
      if (fold) hidden++; else { if (out.length && !(out[out.length - 1] as { key?: string })?.key?.startsWith('s')) out.push(<Gap key={'g' + cur.id} f={f} after={p!} />); out.push(card(cur, p, top)); }
      const k: FlowNode[] = cur.children || [];
      if (k.length === 1) { p = cur; cur = k[0]; continue; }
      flush();
      if (!k.length && !fold) out.push(<Gap key={'ge' + cur.id} f={f} after={cur} />);
      if (k.length > 1) { const sp = cur; out.push(<Gap key={'gb' + sp.id} f={f} after={sp} />, <div key={'b' + sp.id} className="fbranches">{k.map(c => <div key={c.id} className="fbranch">{chain(c, sp, top)}</div>)}</div>); }
      break;
    }
    return out;
  };
  if (!roots.length) return <div className="card empty">No streams yet. Use <b>New stream</b> to start one with a population.</div>;
  return <div className="flist">{roots.map(r => <section key={r.id} className="fstream" aria-label={r.label}>
    {roots.length > 1 && <div className="fsh"><b>{streamName(model, r)}</b><span className="tiny muted">{F.countNodes(r)} steps{r.ptrs != null && r.ptrs < 1 ? ` · ${Math.round(r.ptrs * 100)}% probability of success` : ''}</span></div>}
    {chain(r, null, val(r.id))}
  </section>)}
  <RevenueChain f={f} /></div>;
}

/** The assumptions a step applies, with their value in the period shown: the flow reads as the forecast's logic. */
function Chips({ f, n }: { f: FlowCtx; n: FlowNode }) {
  const { model, dval, dentered, mk } = f;
  const mks = model.markets.map(g => g.id), sfx = mk === 'ALL' && mks.length > 1 ? ' (' + mks[0] + ')' : '';
  const ids = nodeDrivers(n).filter(id => model.drivers[id] && model.drivers[id].kind !== 'date' && !(model.drivers[id].tags || []).includes('t2p'));
  const adj = (model.adjustments || []).filter(a => a.node === n.id).length;
  if (!ids.length && !adj) return null;
  return <span className="fchips">{ids.slice(0, 3).map(id => { const d = model.drivers[id], miss = isMissing(d, mks), v = dval(id);
    const was = dentered(id);
    return <span key={id} className={'chip' + (miss ? ' miss' : '') + (was != null ? ' ev' : '')} title={miss ? `${d.label}: no value in some markets` : was != null ? `${d.label}: entered ${fmtDriver(d, was, model.currency)}, ${fmtDriver(d, v, model.currency)} after events` : d.source || d.label}>{was != null && <><span className="evd" aria-hidden />{' '}</>}{d.label}{miss ? ' · no value' : v != null ? ' ' + fmtDriver(d, v, model.currency) + sfx : ''}</span>; })}
    {ids.length > 3 && <span className="chip more">+{ids.length - 3}</span>}
    {adj > 0 && <span className="chip adj" title="Manually adjusted in the grid">✎ {adj} adjusted</span>}</span>;
}

/** Price, gross-to-net, net and ex-factory as steps at the bottom of the funnel. */
function RevenueChain({ f }: { f: FlowCtx }) {
  const { model, result, sel, setSel, pi, mk, dval, dentered } = f;
  const { cur } = useWS(), evm = useStepEvents();
  const leaves = priced(model);
  const A = mk === 'ALL' ? result.annual[pi] : result.annualByMarket[mk]?.[pi];
  const rows = REVENUE_ROWS.filter(r => r[0] !== 'exf' || model.supply?.enabled);
  const note = (k: string) => {
    if (!leaves.length) return k === 'gross' ? <span className="chip miss">not priced yet</span> : null;
    if (k === 'gross') return [...new Set(leaves.map(l => l.revenue!.price))].slice(0, 2).map(id => { const d = model.drivers[id], v = id ? dval(id) : null, was = id ? dentered(id) : null; return <span key={id} className={'chip' + (!d || isMissing(d, model.markets.map(g => g.id)) ? ' miss' : '') + (was != null ? ' ev' : '')} title={d && was != null ? `${d.label}: entered ${fmtDriver(d, was, cur)}, ${fmtDriver(d, v, cur)} after events` : undefined}>{was != null && <><span className="evd" aria-hidden />{' '}</>}{d ? `${d.label}${v != null ? ' ' + fmtDriver(d, v, cur) : ''}` : 'no price'}</span>; });
    if (k === 'gtn') return A ? <span className="chip">{pct(A.gtnPct)} of gross{leaves.some(l => (l.revenue!.gtnItems || []).length) ? ` · ${new Set(leaves.flatMap(l => [l.revenue!.gtn, ...(l.revenue!.gtnItems || [])].filter(Boolean))).size} line items` : ''}</span> : null;
    if (k === 'net') return A && A.gross ? <span className="chip">{pct(A.net / A.gross)} of gross</span> : null;
    if (k === 'exf' && model.supply?.inventoryWeeks) { const d = model.drivers[model.supply.inventoryWeeks], v = dval(model.supply.inventoryWeeks); return d ? <span className="chip">{d.label} {v != null ? fmtDriver(d, v, cur) : ''}</span> : null; }
    return null;
  };
  return <section className="fstream frev" aria-label="Revenue">
    <div className="fstage static"><b>Revenue</b><span className="tiny muted">price and deductions, in the flow</span></div>
    {rows.map(([k, label], i) => { const v = revenueValue(result, k, mk, pi), money_ = k !== 'units' && k !== 'exf';
      return <div key={k}>{i > 0 && <div className="flink" />}
        <div className={'fstep rev' + (sel === '@' + k ? ' on' : '')} role="button" tabIndex={0} aria-pressed={sel === '@' + k} onClick={() => setSel('@' + k)} onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSel('@' + k); } }}>
          <span className={'ty ty-rev'}>{k === 'units' ? 'Volume' : k === 'exf' ? 'Channel' : '$'}</span>
          <span className="lbl">{label}{k === 'units' ? <span className="tiny muted"> · {model.volumeUnit}</span> : null}</span>
          <span className="val">{money_ ? money(v, cur) : num(v)}</span>
          <EvBadge step={'@' + k} map={evm} />
          <span className="fchips">{note(k)}</span>
        </div></div>; })}
    {!model.supply?.enabled && leaves.length > 0 && <button className="linkbtn tiny" style={{ marginTop: 8 }} onClick={() => setSel('@exf')}>+ Channel inventory to ex-factory</button>}
  </section>;
}

/* ------------------------------------------------------------------------------------------- canvas view */
const W = 224, H = 68, GX = 28, GY = 46;
type Pos = { n: FlowNode; x: number; y: number; d: number; parent: FlowNode | null; hidden: number };
/** Tidy top-down layout: each subtree is as wide as its visible children, parents centre over them. */
function layout(roots: FlowNode[], collapsed: Set<string>, maxDepth: number) {
  const pos: Pos[] = [], edges: [Pos, Pos][] = [], wcache = new Map<string, number>();
  const vis = (n: FlowNode, d: number) => collapsed.has(n.id) || d + 1 >= maxDepth ? [] : n.children || [];
  const width = (n: FlowNode, d: number): number => { const c = wcache.get(n.id); if (c != null) return c; const k = vis(n, d); const w = !k.length ? W : Math.max(W, k.reduce((s, x) => s + width(x, d + 1), 0) + GX * (k.length - 1)); wcache.set(n.id, w); return w; };
  const place = (n: FlowNode, left: number, d: number, parent: FlowNode | null, pp: Pos | null) => {
    const w = width(n, d), k = vis(n, d);
    const p: Pos = { n, x: left + w / 2 - W / 2, y: d * (H + GY), d, parent, hidden: (n.children?.length && !k.length) ? F.countNodes(n) - 1 : 0 };
    pos.push(p); if (pp) edges.push([pp, p]);
    let cx = left; for (const c of k) { place(c, cx, d + 1, n, p); cx += width(c, d + 1) + GX; }
  };
  let left = 0; for (const r of roots) { place(r, left, 0, null, null); left += width(r, 0) + GX * 3; }
  const bw = Math.max(W, ...pos.map(p => p.x + W)), bh = Math.max(H, ...pos.map(p => p.y + H));
  return { pos, edges, bw, bh };
}

function CanvasView({ f, roots }: { f: FlowCtx; roots: FlowNode[] }) {
  const { model, val, sel, setSel, result } = f;
  const dnd = useDnd(f), evm = useStepEvents();
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [depth, setDepth] = useState<number>(Infinity);
  const [cam, setCam] = useState({ x: 24, y: 24, k: 1 });
  const [q, setQ] = useState(''), [hit, setHit] = useState(0), [focus, setFocus] = useState<string | null>(null);
  const vp = useRef<HTMLDivElement>(null);
  const { cur } = useWS();
  const revRows = REVENUE_ROWS.filter(r => r[0] !== 'exf' || model.supply?.enabled);
  const L = useMemo(() => {
    const t = layout(roots, collapsed, depth);
    // the revenue steps (units sold → gross → gross-to-net → net) continue the flow below its priced ends
    const x = t.bw / 2 - W / 2, y0 = t.bh + GY + 18;
    const rev = priced(model).length ? revRows.map(([k, label], i) => ({ k, label, x, y: y0 + i * (H + GY) })) : [];
    const leaves = t.pos.filter(p => !p.hidden && F.isLeaf(p.n) && p.n.revenue);
    return { ...t, rev, leaves, bh: rev.length ? rev[rev.length - 1].y + H : t.bh };
  }, [roots, collapsed, depth, model]); // eslint-disable-line react-hooks/exhaustive-deps
  const byId = useMemo(() => new Map(L.pos.map(p => [p.n.id, p])), [L]);
  const size = () => { const r = vp.current?.getBoundingClientRect(); return { w: r?.width || 800, h: r?.height || 600 }; };
  // fit the whole flow, but never below a readable zoom: a very tall flow starts at the top and the wheel pans down
  const fit = (all = false) => { const { w, h } = size(); const k = Math.max(0.2, Math.min(1, (w - 48) / L.bw, all ? (h - 96) / L.bh : Math.max(0.5, (h - 96) / L.bh))); setCam({ k, x: (w - L.bw * k) / 2, y: 64 }); };
  const center = (id: string) => { const p = byId.get(id); if (!p) return; const { w, h } = size(); setCam(c => ({ ...c, x: w / 2 - (p.x + W / 2) * c.k, y: h / 2.6 - (p.y + H / 2) * c.k })); };
  const zoom = (f2: number, ax?: number, ay?: number) => setCam(c => { const { w, h } = size(); const k = Math.max(0.2, Math.min(2, c.k * f2)); const px = ax ?? w / 2, py = ay ?? h / 2; return { k, x: px - (px - c.x) * (k / c.k), y: py - (py - c.y) * (k / c.k) }; });
  const rootKey = roots.map(r => r.id).join();
  useLayoutEffect(() => { fit(); }, [rootKey, L.rev.length]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { const el = vp.current; if (!el || typeof ResizeObserver === 'undefined') return; let w0 = el.clientWidth; const ro = new ResizeObserver(() => { if (Math.abs(el.clientWidth - w0) > 40) { w0 = el.clientWidth; fit(); } }); ro.observe(el); return () => ro.disconnect(); }); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (focus && byId.has(focus)) { center(focus); setFocus(null); } }, [focus, byId]); // eslint-disable-line react-hooks/exhaustive-deps
  // wheel pans, ⌘/Ctrl + wheel (or pinch) zooms around the pointer
  useEffect(() => {
    const el = vp.current; if (!el) return;
    const h = (e: WheelEvent) => { e.preventDefault(); const r = el.getBoundingClientRect(); if (e.ctrlKey || e.metaKey) zoom(Math.exp(-e.deltaY / 300), e.clientX - r.left, e.clientY - r.top); else setCam(c => ({ ...c, x: c.x - e.deltaX, y: c.y - e.deltaY })); };
    el.addEventListener('wheel', h, { passive: false }); return () => el.removeEventListener('wheel', h);
  }); // eslint-disable-line react-hooks/exhaustive-deps
  const pan = (e: React.PointerEvent) => {
    if ((e.target as HTMLElement).closest('.cnode, .cbar, .cctl, .cmini, .menu')) return;
    const el = e.currentTarget as HTMLElement; el.setPointerCapture(e.pointerId); const sx = e.clientX, sy = e.clientY, c0 = cam; let moved = false;
    const mv = (ev: PointerEvent) => { moved = moved || Math.abs(ev.clientX - sx) + Math.abs(ev.clientY - sy) > 3; setCam({ ...c0, x: c0.x + ev.clientX - sx, y: c0.y + ev.clientY - sy }); };
    const up = () => { el.removeEventListener('pointermove', mv); el.removeEventListener('pointerup', up); el.classList.remove('panning'); if (!moved) setSel(''); };
    el.addEventListener('pointermove', mv); el.addEventListener('pointerup', up); el.classList.add('panning');
  };
  const toggle = (id: string) => setCollapsed(s => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  // find: every step whose label matches, across the visible streams; Enter goes to the next one and unfolds what hides it
  const matches = useMemo(() => { if (!q.trim()) return [] as string[]; const out: string[] = []; const rec = (n: FlowNode) => { if (n.label.toLowerCase().includes(q.toLowerCase())) out.push(n.id); (n.children || []).forEach(rec); }; roots.forEach(rec); return out; }, [q, roots]);
  const go = (i: number) => {
    if (!matches.length) return; const id = matches[(i + matches.length) % matches.length]; setHit((i + matches.length) % matches.length);
    const path: string[] = []; const rec = (n: FlowNode, acc: string[]): boolean => { if (n.id === id) { path.push(...acc); return true; } return (n.children || []).some(c => rec(c, [...acc, n.id])); }; roots.some(r => rec(r, []));
    setCollapsed(s => { const n = new Set(s); path.forEach(p => n.delete(p)); return n; }); if (path.length + 1 > depth) setDepth(Infinity);
    setSel(id); setFocus(id);
  };
  const sp = sel ? byId.get(sel) : undefined;
  const { w: vw, h: vh } = size();
  const ms = Math.min(180 / L.bw, 120 / L.bh);
  return <div className="cv" ref={vp} onPointerDown={pan} tabIndex={-1} aria-label="Flow canvas">
    <div className="cworld" style={{ transform: `translate(${cam.x}px, ${cam.y}px) scale(${cam.k})`, width: L.bw, height: L.bh }}>
      <svg className="cedges" width={L.bw} height={L.bh} aria-hidden>{L.edges.map(([a, b]) => { const x1 = a.x + W / 2, y1 = a.y + H, x2 = b.x + W / 2, y2 = b.y, my = y1 + GY / 2;
        return <path key={a.n.id + '-' + b.n.id} d={`M${x1},${y1} C${x1},${my} ${x2},${my} ${x2},${y2}`} />; })}
        {L.rev.length > 0 && L.leaves.map(a => { const b = L.rev[0], x1 = a.x + W / 2, y1 = a.y + H, x2 = b.x + W / 2, y2 = b.y, my = y2 - GY / 2; return <path key={'rev-' + a.n.id} d={`M${x1},${y1} L${x1},${my} L${x2},${my} L${x2},${y2}`} />; })}
        {L.rev.slice(1).map((b, i) => { const a = L.rev[i]; return <path key={'rv' + i} d={`M${a.x + W / 2},${a.y + H} L${b.x + W / 2},${b.y}`} />; })}</svg>
      {L.pos.map(p => { const n = p.n, v = val(n.id), leaf = F.isLeaf(n), kids = n.children?.length || 0, isHit = matches.includes(n.id);
        return <div key={n.id} data-id={n.id} className={'cnode' + (sel === n.id ? ' on' : '') + (isHit ? ' hit' : '') + dnd.cls(n)} style={{ left: p.x, top: p.y, width: W, height: H }} {...dnd.props(n)}
          onClick={() => setSel(n.id)} role="button" tabIndex={0} aria-pressed={sel === n.id} onKeyDown={e => { if (e.key === 'Enter') setSel(n.id); }} title={n.label}>
          {n.stage && <span className="cstage">{n.stage}</span>}
          <div className="row" style={{ gap: 6, minWidth: 0 }}><span className={'ty ty-' + n.type}>{F.SHORT[n.type]}</span><span className="lbl">{n.label}</span>{leaf && n.revenue && <span className="money-leaf">$</span>}</div>
          <div className="row" style={{ gap: 6, marginTop: 4 }}><span className="val">{num(v)}{result.nodeMeta[n.id]?.measure === 'level' ? <span className="tiny muted"> avg</span> : ''}</span>
            {p.parent?.type === 'split' && <span className={'tiny ' + (n.shareDriver === '' ? 'down' : 'muted')} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{shareText(model, n)}</span>}
            <span className="grow" />
            <EvBadge step={n.id} map={evm} />
            {kids > 0 && <button className="cfold" onClick={e => { e.stopPropagation(); if (p.hidden && !collapsed.has(n.id)) setDepth(Infinity); else toggle(n.id); }} title={p.hidden ? 'Show the steps below' : 'Fold the steps below'} aria-label={p.hidden ? `Show ${p.hidden} steps below ${n.label}` : `Fold steps below ${n.label}`}>{p.hidden ? `▸ ${p.hidden}` : '▾'}</button>}
          </div>
        </div>; })}
      {L.rev.map(r => { const v = revenueValue(result, r.k, f.mk, f.pi), m = r.k !== 'units' && r.k !== 'exf';
        return <div key={r.k} className={'cnode crev' + (sel === '@' + r.k ? ' on' : '')} style={{ left: r.x, top: r.y, width: W, height: H }} role="button" tabIndex={0} aria-pressed={sel === '@' + r.k}
          onClick={() => setSel('@' + r.k)} onKeyDown={e => { if (e.key === 'Enter') setSel('@' + r.k); }} title={r.label}>
          {r.k === 'units' && <span className="cstage">Revenue</span>}
          <div className="row" style={{ gap: 6, minWidth: 0 }}><span className="ty ty-rev">{r.k === 'units' ? 'Volume' : r.k === 'exf' ? 'Channel' : '$' }</span><span className="lbl">{r.label}</span></div>
          <div className="row" style={{ gap: 6, marginTop: 4 }}><span className="val">{m ? money(v, cur) : num(v)}</span><span className="grow" /><EvBadge step={'@' + r.k} map={evm} /></div>
        </div>; })}
    </div>
    {sp && !f.ro && <div className="cbar" style={{ left: Math.max(8, cam.x + (sp.x + W / 2) * cam.k), top: Math.max(8, cam.y + sp.y * cam.k - 44) }}><StepActions key={sel} f={f} compact /></div>}
    <div className="cctl cfind"><input className="inp sm" placeholder="Find a step" value={q} onChange={e => { setQ(e.target.value); setHit(0); }} onKeyDown={e => { if (e.key === 'Enter') go(e.shiftKey ? hit - 1 : (sel && matches[hit] === sel ? hit + 1 : hit)); if (e.key === 'Escape') setQ(''); }} aria-label="Find a step" />
      {q && <span className="tiny muted" style={{ whiteSpace: 'nowrap' }}>{matches.length ? `${hit + 1} of ${matches.length}` : 'No match'}</span>}</div>
    <div className="cctl czoom"><button className="tb" onClick={() => zoom(1 / 1.2)} aria-label="Zoom out">−</button><span className="tiny muted" style={{ width: 38, textAlign: 'center' }}>{Math.round(cam.k * 100)}%</span><button className="tb" onClick={() => zoom(1.2)} aria-label="Zoom in">+</button><button className="tb" onClick={() => fit(true)} title="Show the whole flow" style={{ width: 'auto', padding: '0 8px' }}>Fit</button></div>
    <svg className="cmini" width={L.bw * ms + 12} height={L.bh * ms + 12} aria-label="Minimap" onPointerDown={e => { const r = (e.currentTarget as SVGElement).getBoundingClientRect(); const wx = (e.clientX - r.left - 6) / ms, wy = (e.clientY - r.top - 6) / ms; setCam(c => ({ ...c, x: vw / 2 - wx * c.k, y: vh / 2 - wy * c.k })); }}>
      <g transform="translate(6,6)">{L.pos.map(p => <rect key={p.n.id} x={p.x * ms} y={p.y * ms} width={W * ms} height={H * ms} rx={1.5} className={p.n.id === sel ? 'on' : ''} />)}
        <rect className="vpr" x={-cam.x / cam.k * ms} y={-cam.y / cam.k * ms} width={vw / cam.k * ms} height={vh / cam.k * ms} /></g>
    </svg>
  </div>;
}

/* ------------------------------------------------------------------------------------------- inspector */
function Inspector({ loc, upd, ro, openDriver }: { loc: Loc; upd: (fn: (n: FlowNode) => void) => void; ro: boolean; openDriver: (id: string) => void; money: (v: number) => string }) {
  const { model } = useWS();
  const n = loc.node, leaf = !(n.children && n.children.length);
  const D = (label: string, key: string, kind?: 'date', none = false) => <label className="f">{label}<div className="row"><div className="grow"><DriverSelect value={(n as never)[key]} kind={kind || 'number'} allowNone={none} disabled={ro} onChange={v => upd(x => { (x as never as Record<string, unknown>)[key] = v; })} /></div>{(n as never)[key] && <button className="btn sm ghost" onClick={() => openDriver((n as never)[key])}>Edit</button>}</div></label>;
  const weights = (key: 'shape' | 'phase', label: string) => <label className="f">{label} (Jan → Dec)<div className="row wrap">{Array.from({ length: 12 }, (_, i) => <input key={i} className="inp sm num" style={{ width: 52 }} disabled={ro} value={((n as never as Record<string, number[]>)[key]?.[i]) ?? ''} placeholder={key === 'shape' ? (1 / 12).toFixed(3) : '0'}
    onChange={e => upd(x => { const r = x as never as Record<string, number[]>; const arr = r[key] ? [...r[key]] : new Array(12).fill(key === 'shape' ? 1 / 12 : 0); arr[i] = Number(e.target.value) || 0; r[key] = arr; })} />)}</div>
    <span className="tiny muted">Sum: {(((n as never as Record<string, number[]>)[key]) || []).reduce((a, b) => a + b, 0).toFixed(3)}</span></label>;
  return <div className="stack gap16">
    <div className="row between"><div><span className={'pill ty-' + n.type}>{NODE_TYPES[n.type].name}</span> <span className="tiny muted mono">{n.id}</span></div></div>
    <div className="small muted">{NODE_TYPES[n.type].does}</div>
    <fieldset disabled={ro} style={{ border: 0, padding: 0, margin: 0 }} className="stack gap16">
      <div className="grid" style={{ gridTemplateColumns: 'minmax(0, 1.4fr) minmax(0, 1fr)', gap: 10 }}>
        <label className="f">Label<input className="inp" value={n.label} onChange={e => upd(x => { x.label = e.target.value; })} /></label>
        <label className="f">Stage<input className="inp" list="flow-stages" value={n.stage || ''} placeholder="Starts a stage…" onChange={e => upd(x => { x.stage = e.target.value || undefined; })} /><datalist id="flow-stages">{F.allStages(model).map(s => <option key={s} value={s} />)}</datalist></label>
      </div>
      {loc.parent?.type === 'split' && <label className="f">Share of the split<div className="row"><div className="grow"><DriverSelect value={n.shareDriver} allowNone onChange={v => upd(x => { x.shareDriver = v; })} /></div></div><span className="tiny muted">No driver = takes whatever the other branches leave.</span></label>}
      {n.type === 'population' && <>
        {D('Size', 'driver')}
        <div className="grid g2"><label className="f">Multiply by<select className="inp sm" value={String(n.scale ?? 1)} onChange={e => upd(x => { (x as typeof n).scale = Number(e.target.value); })}>{[[1, '1 (as entered)'], [1e3, '1,000 (thousands)'], [1e6, '1,000,000 (millions)']].map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>
          <label className="f">Kind<select className="inp sm" value={n.mode} onChange={e => upd(x => { (x as typeof n).mode = e.target.value as 'level'; })}><option value="level">Standing population (level)</option><option value="annual">Yearly count spread over months</option></select></label></div>
        {n.mode === 'annual' && weights('shape', 'Monthly phasing')}
      </>}
      {n.type === 'multiply' && <>
        <FactorList value={n.factors} disabled={ro} onChange={f => upd(x => { (x as typeof n).factors = f; })} />
        <div className="grid g3"><label className="f">Constant ×<input className="inp sm num" value={n.scale ?? 1} onChange={e => upd(x => { (x as typeof n).scale = Number(e.target.value); })} /></label>
          <label className="f">Rate floor<input className="inp sm num" value={n.min ?? ''} onChange={e => upd(x => { (x as typeof n).min = e.target.value === '' ? undefined : Number(e.target.value); })} /></label>
          <label className="f">Rate cap<input className="inp sm num" value={n.max ?? ''} onChange={e => upd(x => { (x as typeof n).max = e.target.value === '' ? undefined : Number(e.target.value); })} /></label></div>
        <span className="tiny muted">Constant examples: 0.00001 for a per-100k rate; 0.0833 (1/12) to turn a yearly rate into a monthly flow.</span>
      </>}
      {n.type === 'persistence' && <>{D('Median months on therapy', 'duration', undefined, true)}
        <label className="f">Or a survival curve: share still on therapy after 0, 1, 2… months<input className="inp sm" defaultValue={(n.survival || []).join(', ')} onBlur={e => upd(x => { const s = e.target.value.split(/[,\s]+/).filter(Boolean).map(Number); (x as typeof n).survival = s.length ? s : undefined; })} /></label></>}
      {n.type === 'depletion' && <>
        {D('Treatment starts (launch)', 'launch', 'date')}{D('Yearly newly eligible (share of pool)', 'inflowRate', undefined, true)}
        <div><h3>Monthly treatment rate</h3><FactorList value={n.hazard} disabled={ro} onChange={f => upd(x => { (x as typeof n).hazard = f; })} /></div>
        <div><h3>Brand share</h3><FactorList value={n.share || []} disabled={ro} onChange={f => upd(x => { (x as typeof n).share = f; })} /></div>
        <div><h3>Monthly capacity</h3><FactorList value={n.capacity || []} disabled={ro} onChange={f => upd(x => { (x as typeof n).capacity = f; })} /></div></>}
      {n.type === 'coverageGap' && <>
        {D('Vaccination starts', 'launch', 'date')}
        <div><h3>Coverage ceiling</h3><FactorList value={n.ceiling} disabled={ro} onChange={f => upd(x => { (x as typeof n).ceiling = f; })} /></div>
        <div className="grid g2">{D('Yearly exit (mortality, waning)', 'exitRate')}{D('Yearly ageing-in', 'entryRate', undefined, true)}{D('Season capture of the gap', 'capture')}{D('First-season capture', 'firstSeasonCapture', undefined, true)}</div>
        <div><h3>Ageing-in already protected</h3><FactorList value={n.entryFactors || []} disabled={ro} onChange={f => upd(x => { (x as typeof n).entryFactors = f; })} /></div>
        <label className="f">Gap measured in month<select className="inp sm" value={n.seasonStartMonth} onChange={e => upd(x => { (x as typeof n).seasonStartMonth = Number(e.target.value); })}>{Array.from({ length: 12 }, (_, i) => <option key={i} value={i + 1}>{new Date(2000, i).toLocaleString(undefined, { month: 'long' })}</option>)}</select></label>
        {weights('phase', 'Season phasing of capture')}</>}
      {n.type === 'schedule' && <>
        {D('Share of doses given 1–2 months late', 'lateShare', undefined, true)}
        {n.variants.map((v, vi) => <div key={vi} className="card" style={{ padding: 10 }}>
          <div className="row"><input className="inp sm grow" value={v.label} onChange={e => upd(x => { (x as typeof n).variants[vi].label = e.target.value; })} />
            <div style={{ width: 180 }}><DriverSelect value={v.share} allowNone onChange={s => upd(x => { (x as typeof n).variants[vi].share = s; })} /></div>
            <button className="btn sm ghost danger" onClick={() => upd(x => { (x as typeof n).variants.splice(vi, 1); })}>✕</button></div>
          <table className="t mt8"><thead><tr><th>Dose</th><th>Age (months after start)</th><th>Retention from previous</th><th>Eligible share</th><th /></tr></thead><tbody>
            {v.doses.map((d, di) => <tr key={di}><td><input className="inp sm" value={d.label} onChange={e => upd(x => { (x as typeof n).variants[vi].doses[di].label = e.target.value; })} /></td>
              <td><input className="inp sm num" style={{ width: 70 }} value={d.ageMonths} onChange={e => upd(x => { (x as typeof n).variants[vi].doses[di].ageMonths = Math.max(0, Math.round(Number(e.target.value) || 0)); })} /></td>
              <td>{di === 0 ? <span className="tiny muted">start</span> : <DriverSelect value={d.retention} allowNone onChange={s => upd(x => { (x as typeof n).variants[vi].doses[di].retention = s; })} />}</td>
              <td><DriverSelect value={d.eligibility} allowNone onChange={s => upd(x => { (x as typeof n).variants[vi].doses[di].eligibility = s; })} /></td>
              <td><button className="btn sm ghost danger" onClick={() => upd(x => { (x as typeof n).variants[vi].doses.splice(di, 1); })}>✕</button></td></tr>)}
          </tbody></table>
          <button className="btn sm mt8" onClick={() => upd(x => { const ds = (x as typeof n).variants[vi].doses; ds.push({ label: `Dose ${ds.length + 1}`, ageMonths: (ds[ds.length - 1]?.ageMonths ?? 0) + 2 }); })}>Add dose</button>
        </div>)}
        <button className="btn sm" onClick={() => upd(x => { (x as typeof n).variants.push({ label: 'Alternative schedule', share: undefined, doses: [{ label: 'Dose 1', ageMonths: 0 }] }); })}>Add schedule variant</button>
        <span className="tiny muted">Variants with a share driver take that share of each cohort; the variant without one takes the rest.</span></>}
      {n.type === 'delay' && <label className="f">Months later<input className="inp sm num" value={typeof n.months === 'number' ? n.months : ''} onChange={e => upd(x => { (x as typeof n).months = Math.max(0, Math.round(Number(e.target.value) || 0)); })} /></label>}
      <div className="grid g2">
        <label className="f">Counts as<select className="inp sm" value={n.measure || ''} onChange={e => upd(x => { x.measure = (e.target.value || undefined) as 'level'; })}><option value="">Automatic</option><option value="level">A stock (average per year)</option><option value="flow">A flow (total per year)</option></select></label>
        <label className="f">Channel<select className="inp sm" value={n.channel || ''} onChange={e => upd(x => { x.channel = e.target.value || undefined; })}><option value="">Inherit</option>{model.channels.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
        <label className="f">Tags<input className="inp sm" value={(n.tags || []).join(', ')} placeholder="e.g. patients" onChange={e => upd(x => { x.tags = e.target.value.split(',').map(s => s.trim()).filter(Boolean); })} /></label>
        {!loc.parent && <label className="f">Probability of success (risk adjustment)<input className="inp sm num" value={n.ptrs ?? 1} onChange={e => upd(x => { x.ptrs = Math.min(1, Math.max(0, Number(e.target.value))); })} /></label>}
      </div>
      {leaf && <div className="card" style={{ padding: 12, background: 'var(--surface-2)' }}>
        <div className="row between"><h3>Revenue</h3><label className="row small"><input type="checkbox" checked={!!n.revenue} onChange={e => upd(x => { x.revenue = e.target.checked ? { price: '', gtn: undefined } : undefined; })} />Priced stream</label></div>
        {n.revenue ? <div className="grid g2 mt8">
          <label className="f">Price per unit<DriverSelect value={n.revenue.price} onChange={v => upd(x => { x.revenue!.price = v || ''; })} /></label>
          <label className="f">Gross-to-net<DriverSelect value={n.revenue.gtn} allowNone onChange={v => upd(x => { x.revenue!.gtn = v; })} /></label>
          <label className="f">Yearly price change since launch<DriverSelect value={n.revenue.escalation} allowNone onChange={v => upd(x => { x.revenue!.escalation = v; })} /></label>
          <label className="f">Launch for price changes<DriverSelect kind="date" value={n.revenue.escalationLaunch} allowNone onChange={v => upd(x => { x.revenue!.escalationLaunch = v; })} /></label>
          <label className="f">Channel<select className="inp sm" value={n.revenue.channel || ''} onChange={e => upd(x => { x.revenue!.channel = e.target.value || undefined; })}><option value="">Inherit</option>{model.channels.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
        </div> : <label className="row small mt8"><input type="checkbox" checked={!!n.countVolume} onChange={e => upd(x => { x.countVolume = e.target.checked || undefined; })} />Count in reported volume without revenue</label>}
      </div>}
      {!leaf && n.revenue && <Pill tone="warn">Revenue only applies at the end of the flow</Pill>}
    </fieldset>
  </div>;
}
