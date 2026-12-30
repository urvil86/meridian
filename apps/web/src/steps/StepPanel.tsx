/* The panel beside the flow: everything about the selected step in one place. Its assumptions (values by market, how they move,
 * source), the calculation behind its number, and the step's settings. Revenue lines (units, gross, gross-to-net, net,
 * ex-factory) are steps too, so price and deductions are edited here, in the flow. */
import { useMemo, useState, type ReactNode } from 'react';
import { run, pick, nodeDrivers, nodeFormula, priced, gtnIds, traceNode, traceRevenue, type Driver, type FlowNode, type Model, type Trace, type TraceLine, type RevenueRow } from '@meridian/engine';
import { useWS } from '../pages/Workspace';
import { useSession } from '../App';
import { Seg, toast } from '../components/ui';
import { DriverEditor, DriverSelect, ValueCell, pathText, useDriverPerm } from './common';
import { fmtDriver, money, num, pct, when } from '../format';
import * as F from './flowOps';
import { AssumptionEvents, StepEvents } from './EventMarks';
import { addDriver, clearAdjustments, isMissing, launchAndPeak, GTN_ITEMS } from './flowModel';

export const REVENUE_ROWS: [RevenueRow, string, string][] = [
  ['units', 'Units sold', 'The priced ends of the flow, added up'],
  ['gross', 'Gross sales', 'Units × price per unit'],
  ['gtn', 'Gross-to-net', 'Rebates, chargebacks, discounts, copay, returns'],
  ['net', 'Net sales', 'Gross − gross-to-net'],
  ['exf', 'Ex-factory', 'Demand + change in channel stock']
];
type Tab = 'assume' | 'calc' | 'settings';

/** One assumption, compact: values by market inline, how it moves, its source. Expands to the full editor. */
export function AssumptionCard({ id, onRemove, hint }: { id: string; onRemove?: () => void; hint?: string }) {
  const { model, cur, market } = useWS();
  const allowed = useDriverPerm();
  const [open, setOpen] = useState(false);
  const d = model.drivers[id];
  if (!d) return <div className="acard"><div className="small down">Missing assumption "{id}"</div></div>;
  const mks = model.markets.map(g => g.id), miss = isMissing(d, mks), focus = market === 'ALL' ? mks[0] : market;
  return <div className={'acard' + (miss ? ' miss' : '') + (open ? ' open' : '')}>
    <div className="row" style={{ gap: 6, alignItems: 'baseline' }}>
      <b className="grow" style={{ fontSize: 13 }}>{d.label}</b>
      {hint && <span className="tiny muted">{hint}</span>}
      <button className="btn sm ghost" onClick={() => setOpen(o => !o)} aria-expanded={open}>{open ? 'Close' : 'Details'}</button>
      {onRemove && allowed(d) && <button className="btn sm ghost danger" title="Remove from this step" aria-label={`Remove ${d.label} from this step`} onClick={onRemove}>✕</button>}
    </div>
    {!open && <>
      <div className="avals">{model.markets.map(g => <label key={g.id} className="aval"><span className="tiny muted">{g.id}</span><ValueCell d={d} market={g.id} disabled={!allowed(d)} /></label>)}</div>
      <div className="tiny muted row" style={{ gap: 8, marginTop: 4 }}>
        {d.kind !== 'date' && <span>{pathText(d, focus, cur)}{d.path && d.path.method !== 'flat' && mks.length > 1 ? ` (${focus})` : ''}</span>}
        <span className="grow" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={d.source || ''}>{d.source ? '· ' + d.source : <span className="down">· No source</span>}</span>
        {d.status && d.status !== 'confirmed' && <span className="sdot"><span style={{ background: d.status === 'needs' ? 'var(--bad)' : d.status === 'locked' ? 'var(--accent)' : 'var(--amber)' }} />{({ draft: 'To review', needs: 'Needs a value', locked: 'Locked' } as Record<string, string>)[d.status]}</span>}
      </div>
      {miss && <div className="tiny down mt8">No value in {mks.filter(g => pick(d.value as never, g) == null).join(', ')}: counted as zero.</div>}
    </>}
    <AssumptionEvents id={id} />
    {open && <div className="mt8"><DriverEditor id={id} inline onClose={() => setOpen(false)} /></div>}
  </div>;
}

/** Add an assumption to a step: a new one (label + unit) or one that already exists. */
function AddAssumption({ onAdd, defUnit = 'pct' }: { onAdd: (make: (m: Model) => string) => void; defUnit?: Driver['unit'] }) {
  const [open, setOpen] = useState(false), [label, setLabel] = useState(''), [unit, setUnit] = useState<Driver['unit']>(defUnit), [existing, setExisting] = useState<string | undefined>();
  if (!open) return <button className="btn sm" onClick={() => setOpen(true)}>+ Add an assumption</button>;
  return <div className="acard stack" style={{ gap: 8 }}>
    <div className="row"><input className="inp sm grow" autoFocus placeholder="e.g. Genetic testing rate" value={label} onChange={e => setLabel(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && label.trim()) { onAdd(m => addDriver(m, { label: label.trim(), unit })); setOpen(false); setLabel(''); } }} />
      <select className="inp sm" style={{ width: 110 }} value={unit} onChange={e => setUnit(e.target.value as Driver['unit'])}><option value="pct">Rate %</option><option value="number">Number</option><option value="ratio">Ratio</option><option value="count">Count</option><option value="currency">Money</option></select>
      <button className="btn sm pri" disabled={!label.trim()} onClick={() => { onAdd(m => addDriver(m, { label: label.trim(), unit })); setOpen(false); setLabel(''); }}>Add</button></div>
    <div className="row"><span className="tiny muted">or reuse</span><div className="grow"><DriverSelect value={existing} kind="number" allowNone onChange={setExisting} /></div>
      <button className="btn sm" disabled={!existing} onClick={() => { const x = existing!; onAdd(() => x); setOpen(false); setExisting(undefined); }}>Use</button>
      <button className="btn sm ghost" onClick={() => setOpen(false)}>Cancel</button></div>
  </div>;
}

/* ------------------------------------------------------------------------------------------- calculation */
function fmtLine(l: TraceLine, model: Model, cur: string): string {
  if (l.value == null) return '';
  if (l.unit === 'driver' && l.driver && model.drivers[l.driver]) return fmtDriver(model.drivers[l.driver], l.value, cur);
  switch (l.unit) {
    case 'money': return money(l.value, cur);
    case 'rate': return pct(l.value, 2);
    case 'factor': return l.value.toLocaleString(undefined, { maximumFractionDigits: 4 });
    case 'months': return `${l.value} mo`;
    default: return l.value.toLocaleString(undefined, { maximumFractionDigits: Math.abs(l.value) < 10 ? 3 : 0 });
  }
}
export function TraceView({ t, onPick }: { t: Trace; onPick?: (id: string) => void }) {
  const { model, cur, edit } = useWS();
  const { can } = useSession();
  return <div className="stack" style={{ gap: 10 }}>
    <div className="formula">{t.formula}</div>
    <table className="t trace"><tbody>{t.lines.map((l, i) => <tr key={i} className={l.op === '=' ? 'tot' : ''}>
      <td className="op">{l.op}</td>
      <td>{l.node && onPick ? <a href="#" onClick={e => { e.preventDefault(); onPick(l.node!); }}>{l.label}</a> : l.label}{l.note && <div className="tiny muted">{l.note}</div>}</td>
      <td className="r mono">{fmtLine(l, model, cur)}</td></tr>)}</tbody></table>
    {t.check && <div className={'small ' + (t.check.ok ? 'up' : 'down')}>{t.check.ok ? '✓ ' : '! '}{t.check.text}</div>}
    {t.notes.map((n, i) => <div key={i} className="tiny muted">{n}</div>)}
    {t.adjusted.length > 0 && <div className="acard"><b className="small">Manual adjustments here</b>
      {t.adjusted.map(a => <div key={a.id} className="row small mt8" style={{ gap: 8 }}><span className="mono">{a.market} {a.period}</span><span className="mono">{num(a.value)}</span>
        <span className="grow tiny muted">{a.reason || <span className="down">no reason given</span>}{a.by ? ` · ${a.by}` : ''}{a.at ? ` · ${when(a.at)}` : ''}</span>
        {can('inputs') && <button className="btn sm ghost danger" onClick={() => edit(m => clearAdjustments(m, x => x.id === a.id))}>Remove</button>}</div>)}</div>}
  </div>;
}
function CalcTab({ sel, pi }: { sel: string; pi: number }) {
  const { model, result, market, scenarioId } = useWS();
  const [gran, setGran] = useState<'year' | 'month'>('year'), [mi, setMi] = useState(0);
  const p = result.periods[pi], mIdx = p ? Math.min(p.endMonth, p.startMonth + mi) : 0;
  const at = gran === 'year' ? { kind: 'year' as const, index: pi } : { kind: 'month' as const, index: mIdx };
  const hasAdj = (model.adjustments || []).some(a => a.node === sel);
  const calc = useMemo(() => hasAdj ? run(model, { scenarioId: result.scenarioId, ignoreAdjustments: true }) : undefined, [hasAdj, model, result.scenarioId, scenarioId]); // eslint-disable-line react-hooks/exhaustive-deps
  const t = sel.startsWith('@') ? traceRevenue(model, result, sel.slice(1) as RevenueRow, market, at) : traceNode(model, result, sel, market, at, calc);
  return <div className="stack" style={{ gap: 12 }}>
    <div className="row" style={{ gap: 8 }}><Seg value={gran} onChange={setGran} options={[['year', p?.label || 'Year'], ['month', 'One month']]} />
      {gran === 'month' && p && <select className="inp sm" style={{ width: 110 }} value={mIdx - p.startMonth} onChange={e => setMi(Number(e.target.value))}>{result.months.slice(p.startMonth, p.endMonth + 1).map((m2, i) => <option key={m2} value={i}>{m2}</option>)}</select>}
      <span className="grow" /><span className="tiny muted">{market === 'ALL' ? 'All markets' : market} · {result.hash.slice(4, 12)}</span></div>
    {t ? <TraceView t={t} /> : <div className="empty">No calculation for this step.</div>}
    <div className="tiny muted">Calculated by the same engine on every save; the run fingerprint changes whenever any input does. Export the workbook for the full calculation sheet.</div>
  </div>;
}

/* ------------------------------------------------------------------------------------------- the panel */
export function StepPanel({ sel, setSel, pi, settings, onClose }: { sel: string; setSel: (id: string) => void; pi: number; settings?: ReactNode; onClose?: () => void }) {
  const { model, result, market, cur, askCopilot } = useWS();
  const [tab, setTab] = useState<Tab>('assume');
  const rev = sel.startsWith('@') ? sel.slice(1) as RevenueRow : null;
  const loc = rev ? null : F.locate(model, sel);
  const mk = market === 'ALL' ? 'ALL' : market;
  if (!rev && !loc) return <div className="empty">Select a step to see its assumptions and how its number is calculated.</div>;
  const product = String(model.meta.brand || model.name);
  const label = rev ? REVENUE_ROWS.find(r => r[0] === rev)![1] : loc!.node.label;
  const value = rev ? revenueValue(result, rev, mk, pi) : result.nodeAnnual[sel]?.[mk]?.[pi] ?? 0;
  const isMoney = rev === 'gross' || rev === 'gtn' || rev === 'net';
  const tabs: [Tab, string][] = [['assume', 'Assumptions'], ['calc', 'Calculation'], ...(!rev && settings ? [['settings', 'Settings'] as [Tab, string]] : [])];
  const t = tabs.some(x => x[0] === tab) ? tab : 'assume';
  return <div className="spanel">
    <div className="sp-h">
      <div className="row" style={{ alignItems: 'baseline', gap: 8 }}><h2 className="grow" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label}</h2>
        <span className="mono small">{isMoney ? money(value, cur) : num(value)}</span><span className="tiny muted">{result.periods[pi]?.label}{loc && result.nodeMeta[sel]?.measure === 'level' ? ' avg' : ''}</span>{onClose && <button className="btn ghost sm" style={{ marginLeft: 4 }} onClick={onClose} aria-label="Close" title="Close (Esc)">✕</button>}</div>
      <div className="tiny muted mt8" style={{ lineHeight: 1.45 }}>{rev ? REVENUE_ROWS.find(r => r[0] === rev)![2] : nodeFormula(model, loc!.node, loc!.parent)}</div>
      <div className="sp-tabs" role="tablist">{tabs.map(([k, l]) => <button key={k} role="tab" aria-selected={t === k} className={t === k ? 'on' : ''} onClick={() => setTab(k)}>{l}</button>)}
        <span className="grow" /><button className="btn sm ghost" onClick={() => askCopilot(rev ? `Look at the ${label.toLowerCase()} step of ${product}: are the assumptions behind it right for each market? Use our institutional context and any uploaded forecast model first, then analogs, and propose corrections as a reviewable change.` : `Look at the "${label}" step of ${product} (${nodeFormula(model, loc!.node, loc!.parent)}). Is this the right gate at this point of the patient journey, and are its assumptions right for each market? Use our institutional context and any uploaded forecast model first, then analogs; label anything from your own knowledge. Propose corrections as a reviewable change.`)}>Ask the Agent</button></div>
    </div>
    <div className="sp-b">
      <StepEvents sel={sel} pi={pi} />
      {t === 'assume' && (rev ? <RevenueAssumptions row={rev} setSel={setSel} /> : <NodeAssumptions node={loc!.node} parent={loc!.parent} />)}
      {t === 'calc' && <CalcTab sel={sel} pi={pi} />}
      {t === 'settings' && settings}
    </div>
  </div>;
}
export function revenueValue(result: ReturnType<typeof useWS>['result'], row: RevenueRow, mk: string, pi: number): number {
  const a = mk === 'ALL' ? result.annual : result.annualByMarket[mk]; const r = a?.[pi]; if (!r) return 0;
  return row === 'units' ? r.volume : row === 'gross' ? r.gross : row === 'gtn' ? r.gtn : row === 'net' ? r.net : r.shipments;
}

/* ------------------------------------------------------------------------------------------- a flow step */
function NodeAssumptions({ node: n, parent }: { node: FlowNode; parent: FlowNode | null }) {
  const { model, edit } = useWS();
  const { can } = useSession();
  const ro = !can('flow');
  const upd = (fn: (x: FlowNode, m: Model) => void) => edit(m => { const l = F.locate(m, n.id); if (l) fn(l.node, m); });
  const ids = nodeDrivers(n).filter(id => model.drivers[id]);
  const factorOf = (id: string) => n.type === 'multiply' ? n.factors.findIndex(f => f.driver === id) : -1;
  const roleOf = (id: string): string | undefined => {
    if (n.shareDriver === id) return 'share of the split';
    if (n.type === 'multiply') { const f = n.factors.find(x => x.driver === id); if (f?.uptake) return 'peak, reached on the uptake curve'; if (f?.ramp) return 'ramped in after launch'; if (f?.invert) return 'divided by'; if (n.factors.some(x => x.uptake?.launch === id || x.ramp?.launch === id)) return 'uptake starts'; if (n.factors.some(x => x.uptake?.t2p === id)) return 'uptake curve'; }
    return undefined;
  };
  const blank: ReactNode[] = [];
  if (parent?.type === 'split' && n.shareDriver === '') blank.push(<button key="share" className="btn sm" disabled={ro} onClick={() => upd((x, m) => { x.shareDriver = addDriver(m, { label: `${n.label} share`, unit: 'pct' }); })}>Create the share this branch takes</button>);
  if (n.type === 'population' && !n.driver) blank.push(<button key="pop" className="btn sm" disabled={ro} onClick={() => upd((x, m) => { (x as typeof n).driver = addDriver(m, { label: n.label, unit: 'count', group: 'Epidemiology' }); })}>Create the population size</button>);
  if (n.type === 'persistence' && !n.duration && !(n.survival || []).length) blank.push(<button key="dur" className="btn sm" disabled={ro} onClick={() => upd((x, m) => { (x as typeof n).duration = addDriver(m, { label: 'Median months on therapy', unit: 'months', group: 'Dosing & volume' }); })}>Create median months on therapy</button>);
  return <div className="stack" style={{ gap: 10 }}>
    {!ids.length && !blank.length && n.type !== 'split' && n.type !== 'multiply' && <div className="small muted">This step has no assumptions of its own.</div>}
    {n.type === 'split' && <div className="small muted">A split divides what flows in among its branches. Each branch carries its share; select a branch to set it.</div>}
    {n.type === 'multiply' && !n.factors.length && <div className="small muted">This step passes its input through unchanged until you give it a rate.</div>}
    {ids.map(id => <AssumptionCard key={id} id={id} hint={roleOf(id)} onRemove={!ro && factorOf(id) >= 0 && n.type === 'multiply' ? () => upd(x => { (x as typeof n).factors = (x as typeof n).factors.filter(f => f.driver !== id); }) : undefined} />)}
    {blank}
    {n.type === 'multiply' && !ro && <AddAssumption onAdd={make => upd((x, m) => { const id = make(m); (x as typeof n).factors.push({ driver: id }); })} />}
    {n.type === 'multiply' && !ro && !n.factors.some(f => f.uptake) && n.factors.length > 0 && <button className="btn sm ghost" style={{ alignSelf: 'flex-start' }} onClick={() => upd((x, m) => { const f = (x as typeof n).factors[0]; f.uptake = { ...launchAndPeak(m), curve: 's' }; })}>Reach "{model.drivers[n.factors[0].driver]?.label}" on an uptake curve from launch</button>}
  </div>;
}

/* ------------------------------------------------------------------------------------------- revenue steps */
function RevenueAssumptions({ row, setSel }: { row: RevenueRow; setSel: (id: string) => void }) {
  const { model, edit, cur } = useWS();
  const { can } = useSession();
  const ro = !can('price');
  const leaves = priced(model);
  const ends: FlowNode[] = []; (function rec(ns: FlowNode[]) { ns.forEach(n => { if (!(n.children && n.children.length)) ends.push(n); else rec(n.children); }); })(model.flow.roots);
  const updLeaf = (id: string, fn: (n: FlowNode, m: Model) => void) => edit(m => { const l = F.locate(m, id); if (l) fn(l.node, m); });
  const [item, setItem] = useState('');
  if (row === 'units') return <div className="stack" style={{ gap: 10 }}>
    <div className="small muted">Units are what the ends of the flow count. Each priced end sells at its own price; ends marked as volume only are reported but not priced.</div>
    {ends.map(n => <div key={n.id} className="acard row" style={{ gap: 8 }}><a href="#" className="grow" onClick={e => { e.preventDefault(); setSel(n.id); }}>{n.label}</a>
      {n.revenue ? <span className="tiny muted">priced at {model.drivers[n.revenue.price]?.label || '—'}</span> : n.countVolume ? <span className="tiny muted">volume only</span> : <span className="tiny down">not counted</span>}
      {!n.revenue && !ro && <button className="btn sm" onClick={() => updLeaf(n.id, (x, m) => { const p = priced(m)[0]?.revenue; x.revenue = p ? { ...p } : { price: addDriver(m, { label: 'Price per unit (WAC)', unit: 'currency', group: 'Price & GtN', tags: ['price'] }) }; delete x.countVolume; })}>Price it</button>}</div>)}
  </div>;
  if (row === 'gross') {
    if (!leaves.length) return <div className="stack"><div className="small muted">Nothing is priced yet. Gross sales are units × price per unit (WAC in the US).</div>
      {!ro && <button className="btn sm pri" style={{ alignSelf: 'flex-start' }} onClick={() => edit(m => { const id = addDriver(m, { label: 'Price per unit (WAC)', unit: 'currency', group: 'Price & GtN', tags: ['price'] }); const es: FlowNode[] = []; (function rec(ns: FlowNode[]) { ns.forEach(n => { if (!(n.children && n.children.length)) es.push(n); else rec(n.children); }); })(m.flow.roots); es.filter(n => !n.countVolume).forEach(n => { n.revenue = { price: id }; }); })}>Price every end of the flow</button>}</div>;
    const groups = new Map<string, FlowNode[]>(); leaves.forEach(l => { const k = l.revenue!.price || '_'; if (!groups.has(k)) groups.set(k, []); groups.get(k)!.push(l); });
    return <div className="stack" style={{ gap: 12 }}>
      <div className="small muted">List price per unit before any deduction. {leaves.length > 1 ? 'Ends of the flow that share a price share one assumption.' : ''}</div>
      {[...groups.entries()].map(([pid, ls]) => { const r = ls[0].revenue!; return <div key={pid} className="stack" style={{ gap: 8 }}>
        {leaves.length > 1 && <div className="tiny muted">{ls.map(l => l.label).join(', ')}</div>}
        {pid !== '_' ? <AssumptionCard id={pid} hint="price per unit" /> : !ro && <button className="btn sm" onClick={() => edit(m => { const id = addDriver(m, { label: 'Price per unit (WAC)', unit: 'currency', group: 'Price & GtN', tags: ['price'] }); ls.forEach(l => { const x = F.locate(m, l.id)!.node; x.revenue!.price = id; }); })}>Create the price</button>}
        {r.escalation ? <AssumptionCard id={r.escalation} hint="each year since launch" onRemove={ro ? undefined : () => edit(m => ls.forEach(l => { const x = F.locate(m, l.id)!.node; delete x.revenue!.escalation; delete x.revenue!.escalationLaunch; }))} />
          : !ro && <button className="btn sm ghost" style={{ alignSelf: 'flex-start' }} onClick={() => edit(m => { const id = addDriver(m, { label: 'Yearly price change', unit: 'pct', group: 'Price & GtN', tags: ['price'] }); const { launch } = launchAndPeak(m); ls.forEach(l => { const x = F.locate(m, l.id)!.node; x.revenue!.escalation = id; x.revenue!.escalationLaunch = launch; }); })}>+ Yearly price change</button>}
      </div>; })}
    </div>;
  }
  if (row === 'gtn') {
    const ids = [...new Set(leaves.flatMap(gtnIds))];
    const addItem = (label: string) => edit(m => { const id = addDriver(m, { label, unit: 'pct', group: 'Price & GtN', tags: ['gtn'] }); priced(m).forEach(l => { const r = l.revenue!; if (!r.gtn) r.gtn = id; else r.gtnItems = [...(r.gtnItems || []), id]; }); });
    const removeItem = (id: string) => edit(m => priced(m).forEach(l => { const r = l.revenue!; if (r.gtn === id) { r.gtn = r.gtnItems?.[0]; r.gtnItems = r.gtnItems?.slice(1); } else r.gtnItems = (r.gtnItems || []).filter(x => x !== id); if (!r.gtnItems?.length) delete r.gtnItems; if (!r.gtn) delete r.gtn; }));
    return <div className="stack" style={{ gap: 10 }}>
      <div className="small muted">{ids.length > 1 ? 'Line items, each a share of gross; they add up to the gross-to-net.' : 'One rate on gross is the honest choice before contracts and claims exist. Break it into line items once each can move on its own driver.'}</div>
      {!leaves.length && <div className="small down">Price the volume first.</div>}
      {ids.map(id => <AssumptionCard key={id} id={id} hint="% of gross" onRemove={ro ? undefined : () => removeItem(id)} />)}
      {leaves.length > 0 && !ro && <div className="row" style={{ gap: 6 }}>
        <select className="inp sm grow" value={item} onChange={e => setItem(e.target.value)} aria-label="Line item to add"><option value="">{ids.length ? 'Add a line item…' : 'Add gross-to-net…'}</option>{!ids.length && <option value="Gross-to-net">Gross-to-net (one rate)</option>}{GTN_ITEMS.map(x => <option key={x}>{x}</option>)}</select>
        <button className="btn sm" disabled={!item} onClick={() => { addItem(item); setItem(''); }}>Add</button></div>}
      {leaves.length > 1 && <div className="tiny muted">Line items apply to every priced end of the flow.</div>}
    </div>;
  }
  if (row === 'net') {
    const r = (model.supply?.enabled) ? 'gross − gross-to-net − returns credit' : 'gross − gross-to-net';
    return <div className="stack" style={{ gap: 10 }}><div className="small muted">Net sales = {r}. It has no assumptions of its own: change price or gross-to-net above it. Open Calculation for the bridge.</div>
      <div className="small">Risk-adjusted net multiplies each stream by its probability of success, set on the stream's first step.</div>
      <div className="row" style={{ gap: 6 }}><button className="btn sm" onClick={() => setSel('@gross')}>Price</button><button className="btn sm" onClick={() => setSel('@gtn')}>Gross-to-net</button></div>
      <div className="tiny muted">Currency {cur}.</div></div>;
  }
  // ex-factory
  const sup = model.supply;
  const set = (fn: (s: NonNullable<Model['supply']>, m: Model) => void) => edit(m => { m.supply = m.supply || { enabled: false, recognition: 'sellOut' }; fn(m.supply, m); });
  return <div className="stack" style={{ gap: 10 }}>
    <div className="small muted">Ex-factory is what leaves the plant: demand plus the change in channel stock. Launch stocking runs ahead of demand; destocking before loss of exclusivity runs behind it.</div>
    <label className="row small"><input type="checkbox" disabled={ro} checked={!!sup?.enabled} onChange={e => set((s, m) => { s.enabled = e.target.checked; if (s.enabled && !s.inventoryWeeks) s.inventoryWeeks = addDriver(m, { label: 'Channel inventory (weeks of cover)', unit: 'weeks', group: 'Price & GtN', value: 4 }); })} />Model channel inventory</label>
    {sup?.enabled && <>
      {sup.inventoryWeeks && <AssumptionCard id={sup.inventoryWeeks} hint="weeks of demand held" />}
      {sup.returnsRate ? <AssumptionCard id={sup.returnsRate} hint="share of shipments" onRemove={ro ? undefined : () => set(s => { delete s.returnsRate; delete s.returnsCredit; })} />
        : !ro && <button className="btn sm ghost" style={{ alignSelf: 'flex-start' }} onClick={() => set((s, m) => { s.returnsRate = addDriver(m, { label: 'Returns rate', unit: 'pct', group: 'Price & GtN', value: 0.01 }); })}>+ Returns</button>}
      <label className="f">Recognise revenue on<select className="inp sm" disabled={ro} value={sup.recognition} onChange={e => set(s => { s.recognition = e.target.value as 'sellIn'; })}><option value="sellOut">Demand (what patients use)</option><option value="sellIn">Shipments (ex-factory, as finance books it)</option></select></label>
    </>}
  </div>;
}
