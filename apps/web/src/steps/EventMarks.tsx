/* Events, shown where they land: a badge on each flow step an event changes, and in the step pop-up the events behind it with
 * the step's value with and without them. An event moves an assumption; every step that reads it (and everything below) moves. */
import { useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import { run, DriverBook, type ForecastEvent, type Model, type RevenueRow } from '@meridian/engine';
import { useWS } from '../pages/Workspace';
import { fmtDriver, money, num, signed } from '../format';
import { driverEvents, eventActive, eventDrivers, eventEffectText, eventsByStep } from './flowModel';
import { revenueValue } from './StepPanel';

export function useStepEvents(): Map<string, ForecastEvent[]> {
  const { model } = useWS();
  return useMemo(() => eventsByStep(model), [model]);
}

/** Small marker on a flow step or assumption that an event changes. Hover or focus it for which events and what they do. Muted when none is on in the scenario shown. */
export function EvBadge({ step, map, events, compact }: { step?: string; map?: Map<string, ForecastEvent[]>; events?: ForecastEvent[]; compact?: boolean }) {
  const { model, scenarioId } = useWS();
  const [tip, setTip] = useState<DOMRect | null>(null);
  const evs = events || (step && map ? map.get(step) : undefined);
  if (!evs?.length) return null;
  const on = evs.filter(e => eventActive(model, e, scenarioId));
  const show = (x: React.SyntheticEvent<HTMLElement>) => setTip(x.currentTarget.getBoundingClientRect());
  return <span className={'evb' + (on.length ? '' : ' off')} tabIndex={0} role="note" aria-label={`${evs.length} event${evs.length > 1 ? 's' : ''}: ${evs.map(e => e.name).join('; ')}`}
    onMouseEnter={show} onMouseLeave={() => setTip(null)} onFocus={show} onBlur={() => setTip(null)} onClick={x => x.stopPropagation()}>
    <span className="evd" aria-hidden />{compact ? evs.length : evs.length > 1 ? `${evs.length} events` : 'Event'}
    {tip && createPortal(<div className="evtip" role="tooltip" style={{ left: Math.min(tip.left, window.innerWidth - 330), top: tip.bottom + 6 > window.innerHeight - 160 ? undefined : tip.bottom + 6, bottom: tip.bottom + 6 > window.innerHeight - 160 ? window.innerHeight - tip.top + 6 : undefined }}>
      {evs.map(e => { const act = eventActive(model, e, scenarioId); return <div key={e.id} className="evtrow">
        <div className="row" style={{ gap: 6, alignItems: 'baseline' }}><b className="grow">{e.name}</b><span className={'tiny ' + (act ? 'up' : 'muted')}>{act ? 'Applied' : e.scenarios?.length && !e.scenarios.includes(scenarioId) ? 'Other scenario' : 'Not applied'}</span></div>
        <div className="tiny muted">{e.type ? e.type + ' · ' : ''}{eventEffectText(model, e)}</div>
        <TipChanges e={e} /></div>; })}
    </div>, document.body)}
  </span>;
}

/** Month index on the forecast timeline where an event reaches full effect. */
function fullMonth(tlMonths: string[], ev: ForecastEvent): number {
  const s = tlMonths.indexOf(ev.date), start = s < 0 ? (ev.date < tlMonths[0] ? 0 : tlMonths.length - 1) : s;
  return Math.min(tlMonths.length - 1, ev.shape === 'ramp' ? start + (ev.rampMonths || 12) - 1 : start);
}

/** What one event does to the assumptions it moves, at full effect, in each market it touches (scenario shown). */
function eventChanges(model: Model, scenarioId: string, e: ForecastEvent, only?: string) {
  const ids = only ? [only] : eventDrivers(model, e);
  if (!ids.length) return { when: undefined as string | undefined, items: [] as { id: string; g: string; before: number; after: number }[] };
  const off = new DriverBook(model, { scenarioId, eventsOn: { [e.id]: false } }), onB = new DriverBook(model, { scenarioId, eventsOn: { [e.id]: true } });
  const m = fullMonth(onB.tl.months, e);
  const mks = model.markets.map(g => g.id).filter(g => !e.markets?.length || e.markets.includes(g));
  const items = ids.filter(id => model.drivers[id] && model.drivers[id].kind !== 'date').flatMap(id => mks.map(g => ({ id, g, before: off.at(id, g, m), after: onB.at(id, g, m) }))).filter(v => Math.abs(v.after - v.before) > 1e-12);
  return { when: onB.tl.months[m], items };
}

/** Under an assumption: each event that changes it, and its value before and after the event in every market it touches. */
export function AssumptionEvents({ id }: { id: string }) {
  const { model, scenarioId, cur } = useWS();
  const d = model.drivers[id];
  const evs = useMemo(() => driverEvents(model, id), [model, id]);
  const rows = useMemo(() => {
    if (!d || d.kind === 'date' || !evs.length) return [];
    return evs.map(e => {
      const ch = eventChanges(model, scenarioId, e, id);
      return { e, when: ch.when, act: eventActive(model, e, scenarioId), vals: ch.items };
    });
  }, [model, scenarioId, id, evs, d]);
  if (!rows.length) return null;
  return <div className="aevs">{rows.map(({ e, when, act, vals }) => <div key={e.id} className={'aev' + (act ? '' : ' off')}>
    <EvBadge events={[e]} compact />
    <span className="tiny"><b>{e.name}</b>{act ? '' : ' (not applied)'}: {vals.length ? vals.map((v, i) => <span key={v.g}>{i ? ', ' : ' '}{v.g} {fmtDriver(d, v.before, cur)} → <b>{fmtDriver(d, v.after, cur)}</b></span>) : ' no change in these markets'}{when ? <span className="muted"> {e.shape === 'ramp' ? 'at full effect' : 'from'} {when}</span> : null}</span>
  </div>)}</div>;
}

/** In the step pop-up: which events change this step, and what they do to its number in the period shown. */
export function StepEvents({ sel, pi }: { sel: string; pi: number }) {
  const { id, model, scenarioId, market, result, cur } = useWS();
  const nav = useNavigate();
  const map = useStepEvents(), evs = map.get(sel) || [];
  const rev = sel.startsWith('@') ? sel.slice(1) as RevenueRow : null, mk = market === 'ALL' ? 'ALL' : market;
  const active = evs.filter(e => eventActive(model, e, scenarioId));
  const without = useMemo(() => {
    if (!active.length) return null;
    try { return run(model, { scenarioId, eventsOn: Object.fromEntries(active.map(e => [e.id, false])) }); } catch { return null; }
  }, [model, scenarioId, active.map(e => e.id).join()]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!evs.length) return null;
  const val = (r: typeof result) => rev ? revenueValue(r, rev, mk, pi) : r.nodeAnnual[sel]?.[mk]?.[pi] ?? 0;
  const isMoney = rev === 'gross' || rev === 'gtn' || rev === 'net';
  const fmt = (v: number) => isMoney ? money(v, cur) : num(v);
  const withV = val(result), offV = without ? val(without) : null;
  return <div className="evbox">
    <div className="row" style={{ gap: 8, alignItems: 'baseline' }}>
      <b className="small grow"><span className="evd" aria-hidden /> {evs.length > 1 ? `${evs.length} events change this step` : 'An event changes this step'}</b>
      <button className="linkbtn tiny" onClick={() => nav(`/f/${id}/events`)}>Edit in Events</button>
    </div>
    <ul className="evlist">{evs.map(e => <li key={e.id} className={eventActive(model, e, scenarioId) ? '' : 'muted'}>
      <b>{e.name}</b>: {eventEffectText(model, e)}{eventActive(model, e, scenarioId) ? '' : ' · off in this scenario'}</li>)}</ul>
    {offV != null && <div className="tiny muted">{result.periods[pi]?.label}: <b className="mono">{fmt(withV)}</b> with {active.length > 1 ? 'these events' : 'the event'}, {fmt(offV)} without ({isMoney ? signed(withV - offV, cur) : `${withV - offV >= 0 ? '+' : '−'}${num(Math.abs(withV - offV))}`}). Every step below moves with it.</div>}
  </div>;
}

/** In a badge's hover card: the assumption values the event changes. */
function TipChanges({ e }: { e: ForecastEvent }) {
  const { model, scenarioId, cur } = useWS();
  const ch = useMemo(() => eventChanges(model, scenarioId, e), [model, scenarioId, e]);
  if (!ch.items.length) return null;
  return <div className="tiny" style={{ marginTop: 4 }}>{ch.items.slice(0, 6).map(v => { const d = model.drivers[v.id]; return <div key={v.id + v.g}>{d.label}, {v.g}: {fmtDriver(d, v.before, cur)} → <b>{fmtDriver(d, v.after, cur)}</b></div>; })}
    {ch.items.length > 6 && <div className="muted">and {ch.items.length - 6} more</div>}
    <div className="muted">{e.shape === 'ramp' ? 'At full effect, ' : 'From '}{ch.when}</div></div>;
}
