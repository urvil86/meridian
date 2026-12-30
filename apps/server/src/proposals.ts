import type { ForecastEvent, Model } from '@meridian/engine';
import { deepClone, pick } from '@meridian/engine';
import type { DB } from './db.ts';
import { now, uid } from './db.ts';
import { applyFlowOps, type FlowOp } from './flow-ops.ts';

export type Proposal =
  | { kind: 'driver'; driverId: string; market: string; value: number | string; source?: string }
  | { kind: 'event'; event: ForecastEvent }
  | { kind: 'flow'; summary: string; ops: FlowOp[]; steps: string[]; impact?: { before: Record<string, unknown>; after: Record<string, unknown> }; warnings?: string[]; /** build step it fills, e.g. setup */ step?: string; /** per op: how sure the copilot is */ confidence?: ('high' | 'medium' | 'low')[] };

export function createProposal(db: DB, forecastId: string, source: 'agent' | 'signal' | 'guardrail', p: Proposal, rationale: string) {
  const id = uid('p_');
  db.prepare('INSERT INTO proposals (id, forecast_id, source, kind, payload_json, rationale, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, forecastId, source, p.kind, JSON.stringify(p), rationale, 'pending', now());
  return id;
}

/** Returns a new model with the proposal applied (the caller checks permissions on the diff and saves). */
export function applyProposal(model: Model, p: Proposal, who: string, skip: number[] = []): Model {
  const m = deepClone(model);
  if (p.kind === 'driver') {
    const d = m.drivers[p.driverId];
    if (!d) throw new Error(`Unknown driver ${p.driverId}`);
    const cur = d.value;
    if (cur !== null && typeof cur === 'object' && !Array.isArray(cur)) d.value = { ...(cur as object), [p.market]: p.value } as never;
    else if (p.market === 'all' || m.markets.length === 1) d.value = p.value;
    else { const o: Record<string, unknown> = {}; for (const g of m.markets) o[g.id] = pick(cur as never, g.id); o[p.market] = p.value; d.value = o as never; }
    if (p.source) d.source = p.source;
    d.status = 'confirmed'; d.owner = who;
  } else if (p.kind === 'flow') {
    const keep = p.ops.map((o, i) => ({ o, c: p.confidence?.[i] })).filter((_, i) => !skip.includes(i));
    if (!keep.length) throw new Error('Every change was unticked; reject the proposal instead');
    const out = applyFlowOps(m, keep.map(k => k.o));
    // values the copilot was not sure of are recorded as "to verify", so a person can tick them off and the check is documented
    const at = new Date().toISOString(), verify = { ...((out.meta.verify as Record<string, unknown>) || {}) } as Record<string, unknown>;
    for (const { o, c } of keep) {
      if (!c || c === 'high') continue;
      const key = o.op === 'set_field' ? o.key : o.op === 'set_meta' ? `meta.${o.key}` : (o.op === 'add_driver' || o.op === 'update_driver') ? `driver.${o.id || (o.driver as { id?: string } | undefined)?.id}` : o.op === 'add_event' ? `event.${String(o.event?.name)}` : null;
      if (!key) continue;
      verify[key] = { confidence: c, by: 'Agent', at, accepted: who };
      if (key.startsWith('driver.')) { const d = out.drivers[key.slice(7)]; if (d && d.status !== 'locked' && d.status !== 'needs') d.status = 'draft'; }
    }
    if (Object.keys(verify).length) out.meta.verify = verify;
    return out;
  } else {
    const ev = { ...p.event, id: p.event.id && !m.events.some(e => e.id === p.event.id) ? p.event.id : uid('ev_') };
    m.events.push(ev);
  }
  return m;
}

export function seedSignalProposals(db: DB, forecastId: string, model: Model) {
  const sig = (model.meta.signals as { head: string; detail: string; source: string; event: ForecastEvent }[] | undefined) || [];
  for (const s of sig) createProposal(db, forecastId, 'signal', { kind: 'event', event: s.event }, `${s.head}. ${s.detail} (${s.source})`);
}
