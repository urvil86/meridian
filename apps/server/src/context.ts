/* Context layer: what the company's words and data mean, at three levels.
 *   enterprise (whole company) → domain (a therapy area or business unit, e.g. "Vaccines") → project (one forecast)
 * A narrower level overrides a wider one for the same key. Items:
 *   term     glossary entry           DNA → Director of National Accounts
 *   alias    names for an entity      "United States", "USA", "U.S." → market US
 *   mapping  what a source column is  SALES.FACT_SHIP.QTY_DOSES → administered doses
 *   rule     a constraint or policy   "Never load actuals more than 3× the plan without a note"
 * Agents read approved items; items they discover are saved as "proposed" until a person approves them.
 * Skills are playbooks/SOPs the agent follows, written and versioned by the company. */
import type { DB } from './db.ts';
import { now, uid } from './db.ts';
import type { Model } from '@meridian/engine';
import type { Aliases } from './ingest.ts';

export type Level = 'enterprise' | 'domain' | 'project';
export interface ContextItem { id: string; level: Level; scope: string | null; kind: 'term' | 'alias' | 'mapping' | 'rule'; key: string; value: Record<string, unknown>; status: 'approved' | 'proposed' | 'rejected'; source: string | null; created_by_name: string | null; created_at: string; decided_by_name: string | null }

const rowOut = (r: Record<string, unknown>): ContextItem => ({ ...(r as unknown as ContextItem), value: JSON.parse(String(r.value_json)) });
export function listContext(db: DB, orgId: string, f: { level?: string; scope?: string; status?: string } = {}): ContextItem[] {
  const w = ['org_id = ?'], a: string[] = [orgId];
  if (f.level) { w.push('level = ?'); a.push(f.level); }
  if (f.scope) { w.push('scope = ?'); a.push(f.scope); }
  if (f.status) { w.push('status = ?'); a.push(f.status); }
  return (db.prepare(`SELECT * FROM context_items WHERE ${w.join(' AND ')} ORDER BY level, kind, key`).all(...a) as Record<string, unknown>[]).map(rowOut);
}
export function addContext(db: DB, orgId: string, items: Omit<ContextItem, 'id' | 'created_at' | 'decided_by_name' | 'created_by_name'>[], by: string) {
  const st = db.prepare('INSERT INTO context_items (id, org_id, level, scope, kind, key, value_json, status, source, created_by_name, created_at, decided_by_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  return items.map(i => { const id = uid('cx_'); st.run(id, orgId, i.level, i.scope ?? null, i.kind, i.key, JSON.stringify(i.value), i.status, i.source ?? null, by, now(), i.status === 'approved' ? by : null); return id; });
}

/** Items that apply to a forecast: enterprise, its therapy area, and the forecast itself; narrower wins per kind+key. */
export function applicable(db: DB, orgId: string, model: Model | null, forecastId?: string | null): ContextItem[] {
  const all = listContext(db, orgId, { status: 'approved' });
  const domain = model ? String(model.meta.therapyArea || '') : '';
  const rank = (i: ContextItem) => i.level === 'project' ? 3 : i.level === 'domain' ? 2 : 1;
  const ok = all.filter(i => i.level === 'enterprise' || (i.level === 'domain' && domain && (i.scope || '').toLowerCase() === domain.toLowerCase()) || (i.level === 'project' && forecastId && i.scope === forecastId));
  const best = new Map<string, ContextItem>();
  for (const i of ok) { const k = i.kind + '|' + i.key.toLowerCase(); const cur = best.get(k); if (!cur || rank(i) > rank(cur)) best.set(k, i); }
  return [...best.values()];
}

export function aliasesFor(items: ContextItem[]): Aliases {
  const out: Aliases = { market: {}, node: {} };
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  for (const i of items) if (i.kind === 'alias') {
    const entity = String(i.value.entity || 'market') as 'market' | 'node', target = String(i.value.target || i.key);
    for (const a of (i.value.aliases as string[]) || []) if (out[entity]) out[entity][norm(a)] = target;
  }
  return out;
}

/** Context as compact text for an agent's system prompt. */
export function contextText(items: ContextItem[]): string {
  const by = (k: string) => items.filter(i => i.kind === k);
  const lines: string[] = [];
  if (by('term').length) lines.push('Glossary:', ...by('term').map(i => `- ${i.key}: ${i.value.meaning}${i.value.notes ? ` (${i.value.notes})` : ''}`));
  if (by('alias').length) lines.push('Names for things:', ...by('alias').map(i => `- ${i.value.entity || 'market'} ${i.value.target || i.key} is also called: ${((i.value.aliases as string[]) || []).join(', ')}`));
  if (by('mapping').length) lines.push('Data mappings:', ...by('mapping').map(i => `- ${i.key} → ${i.value.concept}${i.value.notes ? ` (${i.value.notes})` : ''}`));
  if (by('rule').length) lines.push('Rules you must follow:', ...by('rule').map(i => `- ${i.key}: ${i.value.text}`));
  return lines.join('\n');
}

/* ---------------------------------------------------------------- skills */
export interface Skill { id: string; name: string; description: string; body: string; workflows: string; enabled: number; version: number; updated_by_name: string | null; updated_at: string }
export const listSkills = (db: DB, orgId: string) => db.prepare('SELECT * FROM skills WHERE org_id = ? ORDER BY name').all(orgId) as unknown as Skill[];
export const skillsFor = (db: DB, orgId: string, workflow: string) => listSkills(db, orgId).filter(s => s.enabled && s.workflows.split(',').map(x => x.trim()).includes(workflow));

/* ---------------------------------------------------------------- defaults for a new organisation */
const SKILLS: [string, string, string, string][] = [
  ['Actuals refresh SOP', 'How to load actuals from a file or a warehouse and re-anchor the forecast.', 'load_data,chat', `
1. Confirm what the data is: source, measure (units, doses, patients, net revenue), grain (month, quarter, year), unit scale and the period covered.
2. Map every column explicitly: period, market, value and which flow block the values belong to. Prefer an approved mapping saved on the dataset. If two blocks are equally plausible, ask; do not guess.
3. Market names must resolve through the glossary aliases. Report unknown markets; never drop them silently.
4. Compare actuals with the plan for the same months. More than 3× or less than ⅓ of plan almost always means the wrong block, unit or scale: stop and explain. Between 1.5× and 3×, load only with a note.
5. Quarterly or yearly values may be spread evenly over their months; say so in the summary.
6. After loading, summarise by market: months loaded, actual ÷ plan, and the change to cumulative net revenue.
7. Propose assumption changes only when the gap has persisted for at least three months and you can name the assumption that explains it.`],
  ['Assumption sourcing standard', 'Evidence and plausibility rules every assumption must meet.', 'review,chat', `
- Every assumption needs a source: a study, registry, claims analysis, analog or named expert input. "Agent estimate" alone is not a source.
- Confidence: high = measured in the target market; medium = measured in a comparable market or analog; low = expert judgement or a single analog.
- Plausible ranges (challenge anything outside): peak share 5–60% unless first and alone in class; years to peak 1–8; gross-to-net 0–75%; population growth −2% to +3% a year; any funnel step above 97% probably duplicates another step.
- Locked baselines (population, epidemiology from registries, finance GTN) change only with a forecast lead.
- When you propose a value, state the source, the analog if any, and the confidence.`],
  ['Forecast review rubric', 'The checklist a forecast must pass before submission.', 'review', `
Score each item pass / review / fail:
1. Model validates with no errors, and every run check passes (stock reconciliation, revenue identity, no negatives).
2. No assumption marked "needs a value"; drafts are below 20% of inputs.
3. Every assumption that moves cumulative net by more than 5% in the tornado has a source and medium or high confidence.
4. Scenario probabilities add to 100% and every scenario has a narrative.
5. Events have dates, sources and a market scope; competitor launches have a ramp, not a step.
6. If actuals exist, the last three months of plan are within ±15% of actuals, or the gap is explained.
7. Peak year, peak sales and the shape of the curve are consistent with the analogs named in the model.`],
  ['Vaccine forecasting conventions', 'How vaccine forecasts are built and read in this company.', 'load_data,review,chat,build_context', `
- Report seasonal vaccines by season (July–June) and others by calendar year.
- Demand is administrations; revenue is recognised on shipments (sell-in) unless the contract says otherwise. Channel stock is built ahead of the season and returns come back after it.
- Coverage is bounded by a ceiling from the best comparable programme; recommendation changes (ACIP, STIKO, JCVI, NITAG) are events, not assumption edits.
- Supply is a hard constraint: when demand exceeds released capacity, administrations are capped and the lost doses are reported.
- Tender awards are discrete: model a lost tender as a pulse on share, not a smooth decline.`],
  ['Communication standard', 'How the agent writes for forecasters and leaders.', 'load_data,review,build_context,chat', `
- Lead with the answer, then the evidence. Keep it short.
- Every number must come from a tool result; never estimate forecast outputs.
- Write money compactly ($1.2B, $340M) and say which scenario and window it refers to.
- Say plainly what you changed, what you only proposed, and what needs a person's decision.`]
];
const TERMS: [string, string][] = [
  ['DNA', 'Director of National Accounts (not deoxyribonucleic acid)'], ['KAM', 'Key account manager'], ['NBRx', 'New-to-brand prescriptions'], ['TRx', 'Total prescriptions'],
  ['GTN', 'Gross-to-net: discounts, rebates, chargebacks and fees as a share of gross sales'], ['WAC', 'Wholesale acquisition cost (list price)'], ['PTRS', 'Probability of technical and regulatory success'],
  ['LoE', 'Loss of exclusivity'], ['LRP', 'Long-range plan'], ['OP', 'Operating plan (annual budget)'], ['ACIP', 'US Advisory Committee on Immunization Practices'],
  ['NITAG', 'National immunisation technical advisory group'], ['CMO', 'Contract manufacturing organisation'], ['STO', 'Stock transport order'], ['Sell-in', 'Shipments to the channel'], ['Sell-out', 'Administrations or dispenses to patients']
];
export function seedContextDefaults(db: DB, orgId: string) {
  if ((db.prepare('SELECT COUNT(*) AS n FROM skills WHERE org_id = ?').get(orgId) as { n: number }).n) return;
  const st = db.prepare('INSERT INTO skills (id, org_id, name, description, body, workflows, enabled, version, updated_by_name, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, 1, ?, ?)');
  for (const [name, desc, wf, body] of SKILLS) st.run(uid('sk_'), orgId, name, desc, body.trim(), wf, 'Meridian defaults', now());
  addContext(db, orgId, [
    ...TERMS.map(([k, m]) => ({ level: 'enterprise' as Level, scope: null, kind: 'term' as const, key: k, value: { meaning: m }, status: 'approved' as const, source: 'Meridian defaults' })),
    { level: 'enterprise', scope: null, kind: 'alias', key: 'US', value: { entity: 'market', target: 'US', aliases: ['United States', 'USA', 'U.S.', 'US Market', 'United States of America'] }, status: 'approved', source: 'Meridian defaults' },
    { level: 'enterprise', scope: null, kind: 'alias', key: 'EU5', value: { entity: 'market', target: 'EU5', aliases: ['EU 5', 'Big 5 Europe', 'Germany', 'France', 'Italy', 'Spain', 'United Kingdom', 'UK'] }, status: 'approved', source: 'Meridian defaults' },
    { level: 'enterprise', scope: null, kind: 'alias', key: 'JP', value: { entity: 'market', target: 'JP', aliases: ['Japan', 'JPN'] }, status: 'approved', source: 'Meridian defaults' },
    { level: 'enterprise', scope: null, kind: 'rule', key: 'Human approval', value: { text: 'Agents never change a forecast, load data or approve a version on their own; they propose and a person with the right role approves.' }, status: 'approved', source: 'Meridian defaults' },
    { level: 'domain', scope: 'Vaccines', kind: 'term', key: 'Season', value: { meaning: 'July to June; "2026/27" is July 2026 – June 2027' }, status: 'approved', source: 'Meridian defaults' }
  ], 'Meridian defaults');
}
