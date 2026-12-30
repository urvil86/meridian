/* Structural edits to a forecast, as a list of operations the copilot proposes and a person accepts.
 * Each list is applied to a copy of the model and checked with the engine's validation before it can become a
 * proposal, so an accepted change always leaves a forecast that runs. */
import { z } from 'zod';
import { deepClone, findNode, run, validateModel, NODE_TYPES, type Driver, type FlowNode, type Model } from '@meridian/engine';

const obj = z.record(z.string(), z.unknown());
export const flowOpSchema = z.object({
  op: z.enum(['set_field', 'add_driver', 'update_driver', 'remove_driver', 'add_block', 'update_block', 'replace_block', 'remove_block', 'move_block',
    'add_event', 'update_event', 'remove_event', 'upsert_scenario', 'remove_scenario', 'set_supply', 'set_timeline', 'set_meta', 'set_uncertain', 'from_workbook']),
  id: z.string().optional().describe('Driver or block id the op acts on'),
  driver: obj.optional().describe('add_driver: a full driver object'),
  node: obj.optional().describe('add_block / replace_block: a full block object, children included'),
  set: obj.optional().describe('update_driver / update_block / set_timeline: fields to overwrite; null deletes a field'),
  parent: z.string().nullable().optional().describe('add_block / move_block: parent block id, or null for a new starting population'),
  after: z.string().optional().describe('add_block / move_block: put it after this sibling (default: last)'),
  key: z.string().optional().describe('set_field: name, currency, volumeUnit, markets, channels, timeline.start|end|yearStartMonth, valuation.windowStart|windowEnd or meta.<field>; set_meta: a meta field name'),
  value: z.unknown().optional().describe('set_field / set_meta: the new value'),
  event: obj.optional().describe('add_event: a full event object'),
  scenario: obj.optional().describe('upsert_scenario: a scenario object (id, name, kind, probability, narrative, multipliers, overrides, events, launchShiftMonths); replaces one with the same id'),
  ids: z.array(z.string()).optional().describe('set_uncertain: driver ids used in sensitivity and Monte Carlo'),
  ref: z.string().optional().describe('from_workbook: the workbook row (Calculations!185) or cell (\'Scenario Manager\'!C13) whose values the assumption id takes'),
  scale: z.number().optional().describe('from_workbook: multiply the workbook values by this (e.g. 1e6 for $Mn)'),
  market: z.string().optional().describe('from_workbook: only this market (default: all markets)'),
  confidence: z.enum(['high', 'medium', 'low']).optional().describe('How sure you are of this line; low and medium are flagged for the reviewer to check')
});
export type FlowOp = z.infer<typeof flowOpSchema>;

function locate(roots: FlowNode[], id: string): { list: FlowNode[]; index: number; node: FlowNode } | null {
  for (let i = 0; i < roots.length; i++) {
    if (roots[i].id === id) return { list: roots, index: i, node: roots[i] };
    const r = locate(roots[i].children || [], id); if (r) return r;
  }
  return null;
}
function childList(m: Model, parent: string | null | undefined): FlowNode[] {
  if (parent == null) return m.flow.roots;
  const p = locate(m.flow.roots, parent); if (!p) throw new Error(`No block "${parent}"`);
  return (p.node.children = p.node.children || []);
}
function insert(list: FlowNode[], node: FlowNode, after?: string) {
  const i = after ? list.findIndex(n => n.id === after) : -1;
  if (after && i < 0) throw new Error(`No sibling "${after}"`);
  list.splice(after ? i + 1 : list.length, 0, node);
}
function patch<T extends object>(target: T, set: Record<string, unknown>) {
  for (const [k, v] of Object.entries(set)) { if (k === 'id' || k === 'children') continue; if (v === null) delete (target as Record<string, unknown>)[k]; else (target as Record<string, unknown>)[k] = v; }
}
function checkNode(n: Record<string, unknown>) {
  if (typeof n.id !== 'string' || !n.id) throw new Error('A block needs an id');
  if (typeof n.label !== 'string') throw new Error(`Block "${n.id}" needs a label`);
  if (!(String(n.type) in NODE_TYPES)) throw new Error(`Block "${n.id}" has unknown type "${String(n.type)}"; use ${Object.keys(NODE_TYPES).join(', ')}`);
  for (const c of (n.children as Record<string, unknown>[] | undefined) || []) checkNode(c);
}

/** Setup-page fields the copilot can fill, with the labels the reviewer sees. */
export const SETUP_FIELDS: Record<string, string> = {
  name: 'Forecast name', 'meta.brand': 'Brand', 'meta.generic': 'Molecule / generic name', 'meta.code': 'Asset code', 'meta.therapyArea': 'Therapy area',
  'meta.indication': 'Indication', 'meta.moa': 'Mechanism / platform', 'meta.lifecycle': 'Lifecycle stage', 'meta.archetype': 'Model archetype',
  'meta.question': 'Forecast question', 'meta.tpp': 'Target product profile', currency: 'Currency', volumeUnit: 'Volume unit', markets: 'Markets', channels: 'Channels',
  'timeline.start': 'Forecast start', 'timeline.end': 'Forecast end', 'timeline.yearStartMonth': 'Year starts in month',
  'valuation.margin': 'Operating margin', 'valuation.wacc': 'Discount rate (WACC)', 'valuation.baseYear': 'NPV base year', 'valuation.windowStart': 'Cumulative window from', 'valuation.windowEnd': 'Cumulative window to'
};
const YM = /^\d{4}-(0[1-9]|1[0-2])$/;
function setField(m: Model, key: string, v: unknown) {
  const [head, sub] = key.split('.', 2);
  const num = (x: unknown, lo: number, hi: number) => { const n = Number(x); if (!Number.isFinite(n) || n < lo || n > hi) throw new Error(`${key} must be a number from ${lo} to ${hi}`); return n; };
  switch (head) {
    case 'name': if (typeof v !== 'string' || !v.trim()) throw new Error('name must be text'); m.name = v.trim(); return;
    case 'currency': if (typeof v !== 'string' || !/^[A-Z]{3}$/.test(v)) throw new Error('currency must be a 3-letter code such as USD'); m.currency = v; return;
    case 'volumeUnit': if (typeof v !== 'string' || !v.trim()) throw new Error('volumeUnit must be text, e.g. doses'); m.volumeUnit = v.trim(); return;
    case 'markets': {
      if (!Array.isArray(v) || !v.length) throw new Error('markets must be a non-empty list of {id, name, note?}');
      const ids = new Set<string>();
      m.markets = v.map(x => {
        const g = x as Record<string, unknown>, id = String(g.id || '').replace(/\s/g, '');
        if (!id || ids.has(id)) throw new Error(`market ids must be unique and non-empty ("${id}")`); ids.add(id);
        return { id, name: String(g.name || id), ...(g.note ? { note: String(g.note) } : {}), ...(g.currency ? { currency: String(g.currency) } : {}), ...(g.fx ? { fx: Number(g.fx) } : {}) };
      });
      return;
    }
    case 'channels':
      if (!Array.isArray(v)) throw new Error('channels must be a list of {id, name}');
      m.channels = v.map(x => { const c = x as Record<string, unknown>, id = String(c.id || '').replace(/\s/g, ''); if (!id) throw new Error('every channel needs an id'); return { id, name: String(c.name || id) }; });
      return;
    case 'timeline':
      if (sub === 'start' || sub === 'end') { if (typeof v !== 'string' || !YM.test(v)) throw new Error(`${key} must be YYYY-MM`); m.timeline[sub] = v; return; }
      if (sub === 'yearStartMonth') { m.timeline.yearStartMonth = num(v, 1, 12); return; }
      break;
    case 'valuation':
      if (sub === 'margin' || sub === 'wacc') { m.valuation[sub] = num(v, 0, 1); return; }
      if (sub === 'baseYear' || sub === 'windowStart' || sub === 'windowEnd') { m.valuation[sub] = num(v, 1990, 2100); return; }
      break;
    case 'meta':
      if (!sub) break;
      if (sub === 'tpp') {
        if (!Array.isArray(v) || v.some(r => !Array.isArray(r) || r.length !== 2)) throw new Error('meta.tpp must be a list of [attribute, value] pairs');
        m.meta.tpp = (v as unknown[][]).map(r => [String(r[0]), String(r[1])]); return;
      }
      if (v === null) delete m.meta[sub]; else m.meta[sub] = typeof v === 'string' ? v : JSON.parse(JSON.stringify(v));
      return;
  }
  throw new Error(`unknown field "${key}"`);
}
function getField(m: Model, key: string): unknown {
  const [head, sub] = key.split('.', 2);
  const v = (m as unknown as Record<string, unknown>)[head];
  return sub ? (v as Record<string, unknown> | undefined)?.[sub] : v;
}
function checkEvent(e: Record<string, unknown>) {
  if (typeof e.name !== 'string' || !e.name) throw new Error('an event needs a name');
  if (typeof e.date !== 'string' || !YM.test(e.date)) throw new Error(`event "${e.name}" needs date YYYY-MM`);
  const t = e.target as Record<string, unknown> | undefined; if (!t || (!t.driver && !t.tag)) throw new Error(`event "${e.name}" needs target {driver} or {tag}`);
  if (!['multiply', 'add', 'set', 'stockShock'].includes(String(e.effect))) throw new Error(`event "${e.name}": effect must be multiply, add, set or stockShock`);
  if (typeof e.magnitude !== 'number') throw new Error(`event "${e.name}" needs a numeric magnitude`);
  if (!['step', 'ramp', 'pulse'].includes(String(e.shape))) throw new Error(`event "${e.name}": shape must be step, ramp or pulse`);
}

/** Apply operations to a copy; throws with a readable message on the first bad op. */
export function applyFlowOps(model: Model, ops: FlowOp[]): Model {
  const m = deepClone(model);
  ops.forEach((o, i) => {
    const at = `Step ${i + 1} (${o.op}${o.id ? ' ' + o.id : ''})`;
    try {
      switch (o.op) {
        case 'add_driver': {
          const d = o.driver as unknown as Driver; if (!d?.id || !d.label || !d.unit) throw new Error('driver needs id, label, unit and value');
          if (m.drivers[d.id]) throw new Error(`"${d.id}" already exists; use update_driver`);
          m.drivers[d.id] = { status: 'draft', ...d }; break;
        }
        case 'update_driver': { const d = m.drivers[o.id || '']; if (!d) throw new Error('unknown driver'); patch(d, o.set || {}); break; }
        case 'remove_driver': if (!m.drivers[o.id || '']) throw new Error('unknown driver'); delete m.drivers[o.id!]; m.uncertain = m.uncertain.filter(x => x !== o.id); break;
        case 'add_block': { const n = o.node as Record<string, unknown>; if (!n) throw new Error('give node'); checkNode(n); insert(childList(m, o.parent), n as unknown as FlowNode, o.after); break; }
        case 'update_block': { const l = locate(m.flow.roots, o.id || ''); if (!l) throw new Error('unknown block'); patch(l.node, o.set || {}); if (o.set?.type) checkNode(l.node as never); break; }
        case 'replace_block': { const l = locate(m.flow.roots, o.id || ''); if (!l) throw new Error('unknown block'); const n = o.node as Record<string, unknown>; if (!n) throw new Error('give node'); checkNode(n); l.list[l.index] = n as unknown as FlowNode; break; }
        case 'remove_block': { const l = locate(m.flow.roots, o.id || ''); if (!l) throw new Error('unknown block'); l.list.splice(l.index, 1); break; }
        case 'move_block': {
          const l = locate(m.flow.roots, o.id || ''); if (!l) throw new Error('unknown block');
          if (o.parent && locate([l.node], o.parent)) throw new Error('cannot move a block under itself');
          l.list.splice(l.index, 1); insert(childList(m, o.parent), l.node, o.after); break;
        }
        case 'set_field': if (!o.key) throw new Error('give key'); setField(m, o.key, o.value); break;
        case 'add_event': {
          const e = { enabled: true, ...(o.event || {}) } as Record<string, unknown>; checkEvent(e);
          const td = (e.target as { driver?: string }).driver; if (td && !m.drivers[td]) throw new Error(`event "${String(e.name)}" targets unknown assumption ${td}`);
          if (!e.id || m.events.some(x => x.id === e.id)) e.id = 'ev_' + String(e.name).toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 24) + '_' + (m.events.length + 1);
          m.events.push(e as never); break;
        }
        case 'update_event': { const e = m.events.find(x => x.id === o.id); if (!e) throw new Error('unknown event'); patch(e, o.set || {}); checkEvent(e as never); break; }
        case 'remove_event': { const i = m.events.findIndex(x => x.id === o.id); if (i < 0) throw new Error('unknown event'); m.events.splice(i, 1); break; }
        case 'upsert_scenario': {
          const sc = o.scenario as Record<string, unknown> | undefined; if (!sc?.id || !sc.name) throw new Error('scenario needs id and name');
          for (const k of Object.keys((sc.multipliers as object) || {})) if (!m.drivers[k]) throw new Error(`scenario "${String(sc.id)}" multiplies unknown assumption ${k}`);
          const i = m.scenarios.findIndex(x => x.id === sc.id);
          if (i >= 0) m.scenarios[i] = { ...m.scenarios[i], ...sc } as never; else m.scenarios.push(sc as never);
          break;
        }
        case 'remove_scenario': { if (o.id === 'base') throw new Error('the base scenario cannot be removed'); const i = m.scenarios.findIndex(x => x.id === o.id); if (i < 0) throw new Error('unknown scenario'); m.scenarios.splice(i, 1); break; }
        case 'set_supply': m.supply = { enabled: false, recognition: 'sellOut', ...(m.supply || {}) }; patch(m.supply, o.set || {}); break;
        case 'set_timeline': patch(m.timeline, o.set || {}); break;
        case 'set_meta': if (!o.key) throw new Error('give key'); if (o.key === 'name') m.name = String(o.value); else m.meta[o.key] = o.value; break;
        case 'set_uncertain': m.uncertain = o.ids || []; break;
        case 'from_workbook': throw new Error('this forecast has no source workbook to link to');
      }
    } catch (e) { throw new Error(`${at}: ${(e as Error).message}`); }
  });
  // actuals tied to blocks that no longer exist would block saving; drop them with the block
  if (m.actuals?.nodes) { const ids = new Set<string>(); const walk = (ns: FlowNode[]) => ns.forEach(n => { ids.add(n.id); walk(n.children || []); }); walk(m.flow.roots); for (const k of Object.keys(m.actuals.nodes)) if (!ids.has(k)) delete m.actuals.nodes[k]; }
  return m;
}

/** Drop setup fields that would not change anything, so the reviewer only sees real changes. */
export function dropNoOps(model: Model, ops: FlowOp[]): FlowOp[] {
  const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  return ops.filter(o => !(o.op === 'set_field' && o.key && same(getField(model, o.key), o.value)) && !(o.op === 'set_meta' && o.key && same(o.key === 'name' ? model.name : model.meta[o.key], o.value)));
}

/** Apply, validate and measure: what the copilot sees before it proposes, and what the reviewer sees. */
export function previewFlowOps(model: Model, ops: FlowOp[]) {
  let next: Model;
  try { next = applyFlowOps(model, ops); } catch (e) { return { ok: false as const, errors: [(e as Error).message], warnings: [] as string[] }; }
  const issues = validateModel(next), errors = issues.filter(i => i.level === 'error').map(i => `${i.where}: ${i.message}`);
  const before = validateModel(model).filter(i => i.level === 'warning').map(i => `${i.where}: ${i.message}`);
  const warnings = issues.filter(i => i.level === 'warning').map(i => `${i.where}: ${i.message}`).filter(w => !before.includes(w));
  const used = new Set(JSON.stringify(next.flow).match(/"[A-Za-z_][\w.-]*"/g)?.map(s => s.slice(1, -1)) || []);
  for (const e of next.events) { if (e.target.driver) used.add(e.target.driver); }
  for (const s of next.scenarios) for (const k of [...Object.keys(s.multipliers || {}), ...Object.keys(s.overrides || {})]) used.add(k);
  for (const k of Object.keys(next.drivers)) if (!model.drivers[k] && !used.has(k)) warnings.push(`driver ${k}: added but no block uses it`);
  if (errors.length) return { ok: false as const, errors, warnings };
  const k0 = run(model, { lite: true }).kpis, k1 = run(next, { lite: true }).kpis;
  const kpi = (k: typeof k0) => ({ cumNet: Math.round(k.cumNet), peakNet: Math.round(k.peakNet), peakYear: k.peakYear, npv: Math.round(k.npv) });
  return { ok: true as const, errors, warnings, before: kpi(k0), after: kpi(k1), model: next };
}

/** A plain-English line per op, for the review card and the audit trail. */
export function describeOp(o: FlowOp, model: Model): string {
  const lbl = (n?: Record<string, unknown>) => (n?.label ? `"${String(n.label)}"` : '');
  const cut = (s: string, n = 70) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
  const num = (v: unknown, unit?: unknown) => typeof v !== 'number' ? String(v)
    : unit === 'pct' ? `${+(v * 100).toFixed(2)}%` : unit === 'currency' ? `${model.currency} ${v.toLocaleString('en-US', { maximumFractionDigits: 2 })}` : v.toLocaleString('en-US', { maximumFractionDigits: 3 });
  const val = (v: unknown, unit?: unknown) => v !== null && typeof v === 'object' && !Array.isArray(v)
    ? Object.entries(v as Record<string, unknown>).map(([g, x]) => `${g} ${num(x, unit)}`).join(', ') : num(v, unit);
  const field = (k: string, v: unknown, unit?: unknown) => k === 'value' ? val(v, unit)
    : v === null ? `${k} removed` : typeof v === 'object' ? `new ${k}` : `${k} "${cut(String(v), 50)}"`;
  const show = (k: string, v: unknown): string => {
    if (v == null || v === '') return '—';
    if (k === 'markets' || k === 'channels') return (v as { id: string; name: string }[]).map(g => g.name && g.name !== g.id ? `${g.id} (${g.name})` : g.id).join(', ');
    if (k === 'meta.tpp') return cut((v as string[][]).map(r => `${r[0]}: ${r[1]}`).join('; '), 160);
    if (k === 'valuation.margin' || k === 'valuation.wacc') return typeof v === 'number' ? `${+(v * 100).toFixed(2)}%` : String(v);
    return cut(typeof v === 'object' ? JSON.stringify(v) : String(v), 120);
  };
  switch (o.op) {
    case 'set_field': { const k = o.key || '', b = show(k, getField(model, k)), a = show(k, o.value); return `${SETUP_FIELDS[k] || k}: ${b === a ? a + ' (unchanged)' : `${b} → ${a}`}`; }
    case 'add_event': {
      const e = o.event || {}, t = e.target as { driver?: string; tag?: string } | undefined;
      const mag = e.effect === 'multiply' && typeof e.magnitude === 'number' ? `${e.magnitude >= 0 ? '+' : ''}${+(e.magnitude * 100).toFixed(1)}%` : `${String(e.effect)} ${String(e.magnitude)}`;
      return `Add event "${String(e.name)}" ${String(e.date)}: ${mag} on ${t?.driver ? (model.drivers[t.driver]?.label || t.driver) : '#' + t?.tag}${Array.isArray(e.markets) && e.markets.length ? ` (${(e.markets as string[]).join(', ')})` : ''}`;
    }
    case 'update_event': return cut(`Change event "${model.events.find(e => e.id === o.id)?.name || o.id}": ${Object.entries(o.set || {}).map(([k, v]) => field(k, v)).join('; ')}`, 200);
    case 'remove_event': return `Remove event "${model.events.find(e => e.id === o.id)?.name || o.id}"`;
    case 'upsert_scenario': {
      const sc = o.scenario || {}, mult = Object.entries((sc.multipliers as Record<string, number>) || {}).map(([k, v]) => `${model.drivers[k]?.label || k} ×${v}`).join(', ');
      return cut(`${model.scenarios.some(x => x.id === sc.id) ? 'Update' : 'Add'} scenario "${String(sc.name)}"${typeof sc.probability === 'number' ? ` (${Math.round(sc.probability * 100)}%)` : ''}${mult ? ': ' + mult : ''}`, 200);
    }
    case 'remove_scenario': return `Remove scenario ${o.id}`;
    case 'set_supply': return cut(`Supply & sell-in: ${Object.entries(o.set || {}).map(([k, v]) => field(k, v)).join('; ')}`, 200);
    case 'add_driver': return `Add assumption ${lbl(o.driver)} = ${val(o.driver?.value, o.driver?.unit)}`;
    case 'update_driver': {
      if (typeof o.set?.source === 'string' && o.set.source.startsWith('Workbook: ')) { const d = model.drivers[o.id || '']; return `Link ${d ? `"${d.label}"` : o.id} to ${o.set.source.slice(10)}`; }
      const d = model.drivers[o.id || ''], s = o.set || {}, unit = s.unit ?? d?.unit, name = d ? `"${d.label}"` : o.id;
      const parts = Object.entries(s).filter(([k]) => k !== 'label').map(([k, v]) => k === 'value' ? `${val(d?.value, d?.unit)} → ${val(v, unit)}` : field(k, v, unit));
      const ren = typeof s.label === 'string' && s.label !== d?.label ? `Rename ${name} to "${s.label}"` : `Change ${name}`;
      return cut(parts.length ? `${ren}: ${parts.join('; ')}` : ren, 200);
    }
    case 'remove_driver': return `Remove assumption ${o.id}`;
    case 'add_block': { const n = o.node || {}; const kids = ((n.children as unknown[]) || []).length; return `Add ${NODE_TYPES[n.type as keyof typeof NODE_TYPES]?.name || String(n.type)} block ${lbl(n)} ${o.parent ? `under ${o.parent}` : 'as a starting population'}${kids ? ` with ${kids} branch${kids > 1 ? 'es' : ''}` : ''}`; }
    case 'update_block': { const n = (o.id ? findNode(model, o.id) : null) as Record<string, unknown> | null; return cut(`Change block ${n?.label ? `"${String(n.label)}"` : o.id}: ${Object.entries(o.set || {}).map(([k, v]) => field(k, v)).join('; ')}`, 200); }
    case 'replace_block': return `Rebuild block ${(o.id && findNode(model, o.id)?.label) ? `"${findNode(model, o.id)!.label}"` : o.id} as ${lbl(o.node)} (${String(o.node?.type)})`;
    case 'remove_block': { const n = (o.id ? findNode(model, o.id) : null) as { label?: string } | null; return `Remove block ${n?.label ? `"${n.label}"` : o.id} and everything below it`; }
    case 'move_block': return `Move block ${o.id} ${o.parent ? `under ${o.parent}` : 'to the top level'}`;
    case 'set_timeline': return `Set timeline ${Object.entries(o.set || {}).map(([k, v]) => `${k} ${String(v)}`).join(', ')}`;
    case 'set_meta': return `Set ${o.key} to "${String(o.value)}"`;
    case 'set_uncertain': return `Set sensitivity inputs to ${(o.ids || []).join(', ')}`;
    case 'from_workbook': return `Link assumption ${o.id} to ${o.ref}`;
  }
}

/** Field reference for each block type, so the model writes valid blocks. */
export const BLOCK_REFERENCE = `Blocks form a tree under flow.roots. Every block: {id, label, type, children?, measure?: 'level'|'flow', shareDriver? (when parent is a split), channel?, revenue? (leaf only: {price, gtn?, gtnItems? (further gross-to-net line items, driver ids, each a share of gross, added to gtn: e.g. commercial rebates, Medicaid, chargebacks/340B, copay, fees, returns), escalation?, escalationLaunch?}), countVolume?, ptrs?, notes?}.
Driver references are driver ids (strings). A Factor is {driver, invert?, uptake?: {launch: <date driver>, t2p: <months driver>, curve?: 's'|'bass'|'gompertz'|'fast'|'linear'|'slow'}, ramp?: {launch, from?, months}, max?}.
- population: {driver, mode: 'level'|'annual', scale? (e.g. 1e6 when the driver is in millions), shape? (12 monthly weights)}. Starts every flow.
- multiply: {factors: Factor[], scale? (1e-5 for per-100k, 1/12 to make an annual rate monthly), min?, max?, round? (true rounds each month to whole numbers, e.g. whole new patients)}. Rates, diagnosis, treatment, share x uptake, access.
- split: {} with children that each carry shareDriver; one child without shareDriver takes the remainder.
- persistence: {duration: <median months driver>} or {survival: number[]}. Turns monthly starts into patients on therapy (a level). With measure 'flow' and survival = doses in month k of therapy (e.g. [1,1,0,0,0.9,0,0,0.9,…]) it turns starts into doses given on a dosing calendar (loading then maintenance); put revenue on it.
- depletion: {launch, inflowRate?, hazard: Factor[], share?: Factor[], capacity?: Factor[]}. One-time treatments drawing down a prevalent pool.
- coverageGap: {launch, ceiling: Factor[], exitRate, entryRate?, entryFactors?, seasonStartMonth, phase: 12 weights, capture, firstSeasonCapture?, recommendation?, initialCoverage?}. Adult vaccines.
- schedule: {variants: [{label, share?, doses: [{label, ageMonths, retention?, eligibility?}]}], lateShare?}. Dose series per cohort.
- delay: {months: number | driver}.
Drivers: {id, label, group?, unit: 'pct'|'number'|'currency'|'count'|'millions'|'per100k'|'months'|'years'|'date'|'ratio'|'weeks', kind?: 'rate'|'value'|'date', value: number | {<market>: number} | 'YYYY-MM' for dates, tags? (e.g. ['share'], ['price'], ['gtn'], ['launch']), source?, confidence?: 'high'|'medium'|'low', status?: 'draft'|'confirmed'|'needs', range?: {low, high}, path?}. path = how a value moves over time: {method:'growth', growth, from?} | {method:'target', to, by|months, curve?} | {method:'diffusion', to (peak), months (time to peak; converted to years as (months−1)/15, matching the workbook), speed:'slow'|'medium'|'fast', from (start YYYY-MM)} (the company's Excel Diffusion curve: slow = S-curve, fast = quick start, medium = blend; use it for share or conversion ramps) | {method:'points', points:{<market>:{YYYY:value}}}.
Setup fields use set_field, ONE op per field: name, currency, volumeUnit, markets [{id, name, note?}], channels [{id, name}], timeline.start / timeline.end (YYYY-MM), timeline.yearStartMonth,
valuation.windowStart / windowEnd (years summed for cumulative net), meta.brand, meta.generic, meta.code, meta.therapyArea, meta.indication, meta.moa,
meta.lifecycle (e.g. Marketed, Phase 3, Filed), meta.archetype, meta.question (the decision the forecast informs), meta.tpp ([[attribute, value], …]).
Events (add_event, one per event): {name, type (competitor|label|guideline|pricing|access|supply|loe), date YYYY-MM, target {driver} or {tag}, effect multiply|add|set, magnitude (multiply: -0.2 = -20%), shape step|ramp|pulse, rampMonths?, markets?, source?, confidence?}.
Scenarios (upsert_scenario): {id, name, kind base|upside|downside|custom, probability, narrative, multipliers {driverId: factor}, launchShiftMonths?}. Supply (set_supply): {enabled, recognition sellIn|sellOut, inventoryWeeks?, returnsRate?, returnsCredit? (driver ids)}.
Rates are fractions (0.25, not 25) with kind 'rate'. Units must match: a units-per-patient-month factor times patients on therapy gives units; price is per unit. Revenue sits on leaf blocks only.
A forecaster's canonical chain (adapt to the product): population (prevalence pool or incidence flow) → symptomatic/presenting → diagnosed → treated → drug-class/eligible (the addressable pool) → brand share (peak share × uptake curve from launch, events layered on top) → persistence (stock) and compliance → patients → units (doses per patient-month × dose ÷ unit strength; split new starts with loading doses from continuing patients when it matters) → price per unit (WAC) → gross-to-net (single rate pre-launch; line items once contracts/claims exist) → net sales → optional channel inventory (set_supply) to ex-factory.
Each gate is ONE block with ONE clearly labelled assumption (label blocks in the clinician's terms, set stage on the first block of each stage: Epidemiology, Diagnosis & treatment, Brand uptake, Dosing & volume). Mechanical levers (dose, schedule, strength) come from the TPP; behavioural levers (share, uptake, persistence, compliance) from analogs; say which in each driver's source.`;
