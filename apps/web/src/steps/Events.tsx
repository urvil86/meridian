import { useMemo, useState } from 'react';
import { run, walkNodes, type ForecastEvent, type Model } from '@meridian/engine';
import { useNavigate } from 'react-router-dom';
import { eventActive, eventSteps, stepNames } from './flowModel';
import { REVENUE_ROWS } from './StepPanel';
import { useWS } from '../pages/Workspace';
import { useSession } from '../App';
import { Modal, PageHead, Pill, Status, toast } from '../components/ui';
import { DriverSelect } from './common';
import { fmtDriver, money, signed } from '../format';

const revName = (k: string) => REVENUE_ROWS.find(r => r[0] === k)?.[1] || k;
/** Switch an event on or off in the forecast, for the scenario shown: the flag, and any per-scenario override that would contradict it. */
function setApplied(m: Model, i: number, on: boolean, scenarioId: string) {
  const e = m.events[i]; e.enabled = on;
  const sc = m.scenarios.find(s => s.id === scenarioId);
  if (sc?.events && sc.events[e.id] !== undefined && sc.events[e.id] !== on) { delete sc.events[e.id]; if (!Object.keys(sc.events).length) delete sc.events; }
}
const TYPES = ['Competitor launch', 'Clinical readout', 'Guideline', 'Recommendation', 'Market access', 'Pricing', 'Contracting', 'Policy', 'Supply', 'Safety', 'Schedule change', 'Demand', 'Diagnostics', 'Other'];
const effectText = (e: ForecastEvent) => e.effect === 'multiply' ? `${e.magnitude >= 0 ? '+' : '−'}${Math.abs(+(e.magnitude * 100).toFixed(1))}%` : e.effect === 'add' ? `${e.magnitude >= 0 ? '+' : '−'}${Math.abs(e.magnitude)}` : e.effect === 'set' ? `set to ${e.magnitude.toLocaleString()}` : `−${(e.magnitude * 100).toFixed(0)}% of stock`;

export default function Events() {
  const { id, model, edit, scenarioId, cur, result } = useWS();
  const nav = useNavigate();
  const { can } = useSession();
  const ro = !can('events');
  const [open, setOpen] = useState<number | 'new' | null>(null);
  const sc = model.scenarios.find(s => s.id === scenarioId) || model.scenarios[0];
  /* impact of each event: the forecast with the event switched off vs on, in the selected scenario */
  const impact = useMemo(() => model.events.map(e => {
    const inScenario = !e.scenarios?.length || e.scenarios.includes(sc.id), active = inScenario && (sc.events?.[e.id] ?? e.enabled);
    if (!inScenario) return { delta: 0, active: false, inScenario };
    const on = run(model, { scenarioId: sc.id, lite: true, eventsOn: { [e.id]: true } }).kpis.cumNet, off = run(model, { scenarioId: sc.id, lite: true, eventsOn: { [e.id]: false } }).kpis.cumNet;
    return { delta: on - off, active, inScenario };
  }), [model, sc]);
  const order = model.events.map((e, i) => i).sort((a, b) => model.events[a].date.localeCompare(model.events[b].date));
  const applied = impact.filter(x => x.active), win = result.kpis.window.join('–');
  const shapeText = (e: ForecastEvent) => e.shape === 'ramp' ? `ramps in over ${e.rampMonths || 12} months` : e.shape === 'pulse' ? `lasts ${e.pulseMonths || 6} months` : 'full effect at once';
  return <>
    <PageHead title="Market events" lede={`Dated changes to assumptions: launches, readouts, guidelines, pricing, supply. Apply an event to put it in the ${sc.name} forecast; impact is on cumulative net revenue ${win}.`}
      right={!ro && <button className="btn amber" onClick={() => setOpen('new')}>Add event</button>} />
    {model.events.length > 0 && <div className="evsum">
      <div><span className="tiny muted">Events</span><b>{model.events.length}</b></div>
      <div><span className="tiny muted">Applied in {sc.name}</span><b>{applied.length}</b></div>
      <div><span className="tiny muted">Impact of applied events</span><b className={applied.reduce((s, x) => s + x.delta, 0) < 0 ? 'down' : 'up'}>{signed(applied.reduce((s, x) => s + x.delta, 0), cur)}</b><span className="tiny muted">one at a time; events compound</span></div>
    </div>}
    {model.events.length === 0 && <div className="card empty">No events yet. Add one for a competitor launch, a guideline change or a price change, then apply it to see what it does.</div>}
    <div className="evcards">{order.map(i => { const e = model.events[i], im = impact[i], st = eventSteps(model, e), nm = stepNames(model, st, revName);
      return <article key={e.id} className={'evcard' + (im?.active ? ' on' : '')}>
        <div className="evdate"><b>{e.date.slice(0, 4)}</b><span>{new Date(e.date + '-01T00:00:00').toLocaleString(undefined, { month: 'short' })}</span></div>
        <div className="evmain">
          <div className="row wrap" style={{ gap: 8, alignItems: 'baseline' }}>
            <h3 className="evtitle">{e.name}</h3>
            {!im?.inScenario ? <Pill>Only in {e.scenarios!.map(x => model.scenarios.find(s => s.id === x)?.name || x).join(', ')}</Pill> : im.active ? <Pill tone="good">Applied</Pill> : <Pill>Not applied</Pill>}
          </div>
          <div className="tiny muted">{[e.type, e.markets?.length ? e.markets.join(', ') : 'All markets', e.source || 'No source', e.confidence ? e.confidence + ' confidence' : ''].filter(Boolean).join(' · ')}</div>
          <div className="evwhat"><span className="evd" aria-hidden /> <b>{target(e)}</b> {e.effect === 'set' && e.target.driver && model.drivers[e.target.driver] ? 'set to ' + fmtDriver(model.drivers[e.target.driver], e.magnitude, cur) : effectText(e)} <span className="muted">· {shapeText(e)}</span></div>
          <div className="evlands"><span className="tiny muted">Lands on</span>{st.length ? st.map((s, k) => <a key={s} href="#" className="evstep" onClick={x => { x.preventDefault(); nav(`/f/${id}/flow?sel=${encodeURIComponent(s)}`); }}>{nm[k]}</a>) : <span className="tiny down">no step reads this assumption, so it has no effect</span>}</div>
        </div>
        <div className="evimp">{im?.inScenario ? <><b className={im.delta < 0 ? 'down' : 'up'}>{signed(im.delta, cur)}</b><span className="tiny muted">{im.active ? 'cumulative net' : 'if applied'}</span></> : <span className="tiny muted">not in {sc.name}</span>}</div>
        <div className="evact">
          {!ro && im?.inScenario && (im.active ? <button className="btn sm" onClick={() => { edit(m => setApplied(m, i, false, scenarioId)); toast(`Removed ${e.name} from the forecast`); }}>Remove</button>
            : <button className="btn sm pri" onClick={() => { edit(m => setApplied(m, i, true, scenarioId)); toast(`Applied ${e.name}: ${signed(im.delta, cur)} cumulative net`); }}>Apply</button>)}
          <button className="btn sm ghost" onClick={() => setOpen(i)}>{ro ? 'View' : 'Edit'}</button>
        </div>
      </article>; })}</div>
    {open !== null && <EventEditor index={open} onClose={() => setOpen(null)} ro={ro} />}
  </>;
  function target(e: ForecastEvent) { return e.effect === 'stockShock' ? (e.nodes || []).join(', ') : e.target.driver ? model.drivers[e.target.driver]?.label || e.target.driver : `every #${e.target.tag} assumption`; }
}

function EventEditor({ index, onClose, ro }: { index: number | 'new'; onClose: () => void; ro: boolean }) {
  const { model, edit, scenarioId } = useWS();
  const [e, setE] = useState<ForecastEvent>(() => index === 'new' ? { id: 'ev' + Date.now().toString(36), name: '', type: 'Competitor launch', date: `${model.valuation.windowStart + 1}-01`, target: { tag: 'share' }, effect: 'multiply', magnitude: -0.1, shape: 'ramp', rampMonths: 12, enabled: false, confidence: 'medium' } : structuredClone(model.events[index]));
  const tags = Array.from(new Set(Object.values(model.drivers).flatMap(d => d.tags || []))).sort();
  const stocks: { id: string; label: string }[] = []; walkNodes(model, n => { if (n.type === 'coverageGap') stocks.push({ id: n.id, label: n.label }); });
  const ok = e.name && /^\d{4}-\d{2}$/.test(e.date) && (e.effect === 'stockShock' ? (e.nodes || []).length : (e.target.driver || e.target.tag));
  const save = (apply?: boolean) => { edit(m => { if (index === 'new') m.events.push(e); else m.events[index] = e; if (apply) setApplied(m, index === 'new' ? m.events.length - 1 : index, true, scenarioId); }); toast(apply ? `Applied ${e.name} to the forecast` : index === 'new' ? 'Event saved, not applied yet' : 'Event saved'); onClose(); };
  const applied = index !== 'new' && eventActive(model, model.events[index], scenarioId);
  const restricted = !!e.scenarios?.length && !e.scenarios.includes(scenarioId);
  const pctMode = e.effect === 'multiply' || e.effect === 'stockShock';
  return <Modal title={index === 'new' ? 'Add event' : e.name} onClose={onClose} wide footer={<>
    {index !== 'new' && !ro && <button className="btn danger" onClick={() => { edit(m => { m.events.splice(index, 1); }); onClose(); }}>Delete</button>}<span className="grow" />
    <button className="btn" onClick={onClose}>Cancel</button>{!ro && <button className={'btn' + (applied || restricted ? ' pri' : '')} disabled={!ok} onClick={() => save()}>{applied ? 'Save' : index === 'new' ? 'Save, don’t apply' : 'Save'}</button>}{!ro && !applied && !restricted && <button className="btn pri" disabled={!ok} onClick={() => save(true)}>Save &amp; apply</button>}</>}>
    <fieldset disabled={ro} style={{ border: 0, padding: 0, margin: 0 }}>
      <div className="grid g3">
        <label className="f" style={{ gridColumn: 'span 2' }}>Event<input className="inp" value={e.name} onChange={x => setE({ ...e, name: x.target.value })} placeholder="e.g. Competitor launches in 2L" /></label>
        <label className="f">Type<select className="inp" value={e.type} onChange={x => setE({ ...e, type: x.target.value })}>{TYPES.map(t => <option key={t}>{t}</option>)}</select></label>
        <label className="f">Starts (YYYY-MM)<input className="inp" value={e.date} onChange={x => setE({ ...e, date: x.target.value })} /></label>
        <label className="f">What it does<select className="inp" value={e.effect} onChange={x => setE({ ...e, effect: x.target.value as ForecastEvent['effect'] })}><option value="multiply">Changes an assumption by %</option><option value="add">Adds points to an assumption</option><option value="set">Moves an assumption to a value</option><option value="stockShock">Removes part of a protected stock (revaccination)</option></select></label>
        <label className="f">{pctMode ? 'Change %' : 'Amount'}<input className="inp num" value={pctMode ? +(e.magnitude * 100).toFixed(4) : e.magnitude} onChange={x => setE({ ...e, magnitude: pctMode ? Number(x.target.value) / 100 : Number(x.target.value) })} /></label>
        {e.effect !== 'stockShock' ? <>
          <label className="f">Target<select className="inp" value={e.target.driver ? 'driver' : 'tag'} onChange={x => setE({ ...e, target: x.target.value === 'driver' ? { driver: Object.keys(model.drivers)[0] } : { tag: tags[0] } })}><option value="driver">One assumption</option><option value="tag">Every assumption with a tag</option></select></label>
          <label className="f" style={{ gridColumn: 'span 2' }}>{e.target.driver ? 'Assumption' : 'Tag'}{e.target.driver !== undefined ? <DriverSelect value={e.target.driver} onChange={v => setE({ ...e, target: { driver: v } })} /> : <select className="inp sm" value={e.target.tag} onChange={x => setE({ ...e, target: { tag: x.target.value } })}>{tags.map(t => <option key={t}>{t}</option>)}</select>}</label>
        </> : <label className="f" style={{ gridColumn: 'span 3' }}>Stocks hit<div className="row wrap">{stocks.map(s => <label key={s.id} className="row small"><input type="checkbox" checked={(e.nodes || []).includes(s.id)} onChange={x => setE({ ...e, nodes: x.target.checked ? [...(e.nodes || []), s.id] : (e.nodes || []).filter(y => y !== s.id) })} />{s.label} ({s.id})</label>)}{!stocks.length && <span className="muted small">This flow has no coverage-gap stocks.</span>}</div></label>}
        <label className="f">Shape<select className="inp" value={e.shape} onChange={x => setE({ ...e, shape: x.target.value as 'step' })}><option value="step">Step (full from the start date)</option><option value="ramp">Ramp in</option><option value="pulse">Pulse (temporary)</option></select></label>
        {e.shape === 'ramp' && <label className="f">Months to full effect<input className="inp num" value={e.rampMonths || 12} onChange={x => setE({ ...e, rampMonths: Number(x.target.value) || 12 })} /></label>}
        {e.shape === 'pulse' && <label className="f">Lasts (months)<input className="inp num" value={e.pulseMonths || 6} onChange={x => setE({ ...e, pulseMonths: Number(x.target.value) || 6 })} /></label>}
      </div>
      <LandsOn e={e} index={index} />
      <div className="grid g2 mt16">
        <div><div className="small" style={{ fontWeight: 500 }}>Markets (none = all)</div><div className="row wrap mt8">{model.markets.map(g => <label key={g.id} className="row small"><input type="checkbox" checked={(e.markets || []).includes(g.id)} onChange={x => setE({ ...e, markets: x.target.checked ? [...(e.markets || []), g.id] : (e.markets || []).filter(y => y !== g.id) })} />{g.name}</label>)}</div></div>
        <div><div className="small" style={{ fontWeight: 500 }}>Only in scenarios (none = all)</div><div className="row wrap mt8">{model.scenarios.map(s => <label key={s.id} className="row small"><input type="checkbox" checked={(e.scenarios || []).includes(s.id)} onChange={x => setE({ ...e, scenarios: x.target.checked ? [...(e.scenarios || []), s.id] : (e.scenarios || []).filter(y => y !== s.id) })} />{s.name}</label>)}</div></div>
        <label className="f">Source<input className="inp" value={e.source || ''} onChange={x => setE({ ...e, source: x.target.value })} /></label>
        <label className="f">Confidence<select className="inp" value={e.confidence || 'medium'} onChange={x => setE({ ...e, confidence: x.target.value as 'high' })}><option>high</option><option>medium</option><option>low</option></select></label>
      </div>
    </fieldset>
  </Modal>;
}

/** Where the event enters the flow, live while it is edited, so the forecaster sees which steps (and everything below them) it changes. */
function LandsOn({ e, index }: { e: ForecastEvent; index: number | 'new' }) {
  const { model, scenarioId, cur, result } = useWS();
  const st = eventSteps(model, e);
  /* what it would do to cumulative net, with the event as typed: the forecast with it on vs off */
  const delta = useMemo(() => {
    if (!st.length || !/^\d{4}-\d{2}$/.test(e.date) || !Number.isFinite(e.magnitude)) return null;
    try { const m = structuredClone(model); if (index === 'new') m.events.push(e); else m.events[index] = e;
      const k = (on: boolean) => run(m, { scenarioId, lite: true, eventsOn: { [e.id]: on } }).kpis.cumNet; return k(true) - k(false); } catch { return null; }
  }, [model, e, index, scenarioId, st.length]);
  return <div className="evnote mt16 small">
    {st.length ? <><b>Lands on:</b> {stepNames(model, st, revName).join('; ')}. The change flows down from there to units, gross and net sales.{delta != null && <> <b>Impact:</b> {signed(delta, cur)} cumulative net {result.kpis.window.join('–')}.</>}</> : <span className="down"><b>Lands on no step.</b> No step in the flow reads {e.target.driver ? 'this assumption' : `an assumption tagged #${e.target.tag || '…'}`}, so the event would not change the forecast.</span>}
  </div>;
}
