/* Forecast tools shared by the copilot chat, the workflows and the MCP server. They read the forecast only through
 * the deterministic engine, and can only *propose* changes: proposals wait for a person with the right role. */
import { z } from 'zod';
import { run, tornado, compareScenarios, validateModel, pick, walkNodes, findNode, type Model, type Metric } from '@meridian/engine';
import { BLOCK_REFERENCE, describeOp, dropNoOps, flowOpSchema, previewFlowOps, type FlowOp } from './flow-ops.ts';
import { attachmentBrief, attachmentTools } from './attachments.ts';
import { expandWorkbookOps, sourceOf, reconcileBrief, workbookTools, sourceBrief } from './source-model.ts';
import { createProposal } from './proposals.ts';
import type { DB } from './db.ts';
import { tool, type AgentTool, type Actor, startRun, workflows, runDetail } from './runtime.ts';
import { llmFor, type LlmMessage } from './llm.ts';
import { applicable, contextText, listSkills, skillsFor } from './context.ts';

export interface Question { question: string; why?: string; options?: string[] }
/** What a copilot turn hands back besides its reply: clarifying questions and the build step it was working on. */
export interface TurnSink { questions: Question[]; step?: string }

export function forecastTools(db: DB, forecastId: string, model: Model, created: string[], sink: TurnSink = { questions: [] }): AgentTool[] {
  const fmtRun = (sc?: string, mult?: Record<string, number>) => {
    const r = run(model, { scenarioId: sc, multipliers: mult, lite: true });
    return { scenario: r.scenarioId, kpis: r.kpis, annual: r.annual.map(a => ({ period: a.label, net: Math.round(a.net), volume: Math.round(a.volume), actualMonths: a.actualMonths })) };
  };
  const markets = model.markets.map(g => g.id);
  return [
    tool('forecast_summary', 'KPIs and annual net revenue and volume for a scenario (default base).', z.object({ scenario_id: z.string().optional() }), i => fmtRun(i.scenario_id)),
    tool('by_market', 'Annual net revenue by market for a scenario.', z.object({ scenario_id: z.string().optional() }), i => {
      const r = run(model, { scenarioId: i.scenario_id, lite: true });
      return Object.fromEntries(Object.entries(r.annualByMarket).map(([g, rows]) => [g, rows.map(x => [x.label, Math.round(x.net)])]));
    }),
    tool('list_assumptions', 'Assumptions with values by market, time path, source, confidence and status. Optional group filter.', z.object({ group: z.string().optional() }), i =>
      Object.values(model.drivers).filter(d => !i.group || (d.group || '').toLowerCase().includes(i.group.toLowerCase())).map(d => ({
        id: d.id, label: d.label, group: d.group, unit: d.unit, values: Object.fromEntries(markets.map(g => [g, pick(d.value as never, g)])), path: d.path?.method || 'flat',
        source: d.source, confidence: d.confidence, status: d.status, tags: d.tags }))),
    tool('describe_flow', 'The flow tree: blocks, their types and the assumptions each uses.', z.object({}), () => {
      const out: string[] = [];
      walkNodes(model, (n, _p, _r, depth) => { const ds = JSON.stringify({ ...n, children: undefined }).match(/"(driver|shareDriver|duration|price|gtn|capture|exitRate|entryRate|lateShare|retention|eligibility)":"([^"]+)"/g) || []; out.push(`${'  '.repeat(depth)}- [${n.type}] ${n.label} (${n.id}) ${[...new Set(ds.map(x => x.split(':')[1].replace(/"/g, '')))].join(', ')}`); });
      return out.join('\n');
    }),
    tool('block_values', 'Annual values of one flow block by market (average for stocks, totals for flows).', z.object({ node_id: z.string(), scenario_id: z.string().optional() }), i => {
      const r = run(model, { scenarioId: i.scenario_id });
      if (!r.nodeAnnual[i.node_id]) return { error: 'Unknown block id' };
      return { label: r.nodeMeta[i.node_id].label, measure: r.nodeMeta[i.node_id].measure, periods: r.periods.map(p => p.label), values: Object.fromEntries(Object.entries(r.nodeAnnual[i.node_id]).map(([g, v]) => [g, v.map(Math.round)])) };
    }),
    tool('actuals_vs_plan', 'For blocks with actuals: actual and plan by market for the last N months of actuals.', z.object({ months: z.number().int().min(1).max(24).optional() }), i => {
      if (!model.actuals) return { message: 'No actuals loaded' };
      const withA = run(model), plan = run(model, { ignoreActuals: true }), n = i.months || 3, b = withA.months.indexOf(model.actuals.boundary);
      const out: unknown[] = [];
      for (const id of Object.keys(model.actuals.nodes || {})) for (const g of markets) {
        let a = 0, p = 0; for (let m = Math.max(0, b - n + 1); m <= b; m++) { a += withA.nodes[id]?.[g]?.[m] || 0; p += plan.nodes[id]?.[g]?.[m] || 0; }
        if (a || p) out.push({ block: id, market: g, actual: Math.round(a), plan: Math.round(p), ratio: p ? +(a / p).toFixed(3) : null });
      }
      return { boundary: model.actuals.boundary, months: n, rows: out };
    }),
    tool('sensitivity', 'Tornado: which uncertain assumptions move a metric most, low and high.', z.object({ metric: z.enum(['cumNet', 'peakNet', 'cumNetRA']).optional() }), i => {
      const t = tornado(model, {}, (i.metric || 'cumNet') as Metric);
      return { base: Math.round(t.base), rows: t.rows.slice(0, 10).map(r => ({ id: r.id, label: r.label, low: Math.round(r.lowValue), high: Math.round(r.highValue), range: `-${(r.wLow * 100).toFixed(0)}% / +${(r.wHigh * 100).toFixed(0)}%`, source: model.drivers[r.id]?.source, confidence: model.drivers[r.id]?.confidence })) };
    }),
    tool('compare_scenarios', 'All scenarios side by side with probability-weighted KPIs.', z.object({}), () => {
      const c = compareScenarios(model);
      return { rows: c.rows.map(r => ({ id: r.id, name: r.name, probability: r.probability, cumNet: Math.round(r.kpis.cumNet), peakNet: Math.round(r.kpis.peakNet) })), weighted: c.weightedKpis && { cumNet: Math.round(c.weightedKpis.cumNet), peakNet: Math.round(c.weightedKpis.peakNet) }, narratives: Object.fromEntries(model.scenarios.map(s => [s.id, s.narrative])) };
    }),
    tool('list_events', 'Market events with dates, targets, effects and whether they are on.', z.object({}), () => model.events.map(e => ({ id: e.id, name: e.name, type: e.type, date: e.date, target: e.target, effect: e.effect, magnitude: e.magnitude, shape: e.shape, markets: e.markets, scenarios: e.scenarios, enabled: e.enabled, source: e.source }))),
    tool('quality_checks', 'Structural validation and run checks (reconciliation, negative values, splits, supply).', z.object({}), () => ({ validation: validateModel(model), checks: run(model).checks })),
    tool('what_if', 'Test assumption multipliers without saving, e.g. {"shareA": 1.1}. Returns KPIs before and after.', z.object({ multipliers: z.record(z.string(), z.number().positive()), scenario_id: z.string().optional() }), i => {
      const bad = Object.keys(i.multipliers).filter(k => !model.drivers[k]); if (bad.length) return { error: `Unknown assumptions: ${bad.join(', ')}` };
      return { before: fmtRun(i.scenario_id).kpis, after: fmtRun(i.scenario_id, i.multipliers).kpis };
    }),
    tool('propose_assumption_change', 'Propose a new value for one assumption in one market (use "all" for every market). A person reviews it; nothing changes until they accept.',
      z.object({ driver_id: z.string(), market: z.string(), value: z.number(), rationale: z.string(), source: z.string().optional() }), i => {
        const d = model.drivers[i.driver_id]; if (!d) return { error: 'Unknown assumption' };
        if (i.market !== 'all' && !markets.includes(i.market)) return { error: `Market must be one of ${markets.join(', ')} or all` };
        if (d.kind === 'rate' && (i.value < 0 || i.value > 1)) return { error: 'Rates are fractions between 0 and 1' };
        const id = createProposal(db, forecastId, 'agent', { kind: 'driver', driverId: i.driver_id, market: i.market, value: i.value, source: i.source }, i.rationale);
        created.push(id); return { proposal_id: id, status: 'pending review', current: pick(d.value as never, i.market) };
      }),
    tool('propose_event', 'Propose a dated market event (competitor launch, guideline, pricing, supply…). Target one assumption id or a tag such as share, price, gtn, coverage. A person reviews it.',
      z.object({ name: z.string(), type: z.string(), date: z.string().regex(/^\d{4}-\d{2}$/), target_driver: z.string().optional(), target_tag: z.string().optional(), effect: z.enum(['multiply', 'add', 'set']), magnitude: z.number(), shape: z.enum(['step', 'ramp', 'pulse']), months: z.number().int().positive().optional(), markets: z.array(z.string()).optional(), rationale: z.string() }), i => {
        if (!i.target_driver && !i.target_tag) return { error: 'Give target_driver or target_tag' };
        if (i.target_driver && !model.drivers[i.target_driver]) return { error: 'Unknown assumption' };
        const event = { id: '', name: i.name, type: i.type, date: i.date, target: i.target_driver ? { driver: i.target_driver } : { tag: i.target_tag }, effect: i.effect, magnitude: i.magnitude, shape: i.shape, rampMonths: i.shape === 'ramp' ? i.months : undefined, pulseMonths: i.shape === 'pulse' ? i.months : undefined, markets: i.markets, enabled: true, source: 'Agent proposal', confidence: 'medium' as const };
        const id = createProposal(db, forecastId, 'agent', { kind: 'event', event }, i.rationale);
        created.push(id); return { proposal_id: id, status: 'pending review' };
      }),
    tool('block_reference', 'Field reference for every flow block type and for assumptions. Read it before writing blocks.', z.object({}), () => BLOCK_REFERENCE),
    tool('get_block', 'Full JSON of one flow block and everything below it (use describe_flow for ids). Omit node_id for the whole flow.', z.object({ node_id: z.string().optional() }), i => {
      if (!i.node_id) return model.flow;
      const n = findNode(model, i.node_id); return n || { error: 'Unknown block id' };
    }),
    tool('get_assumption', 'Full JSON of one assumption, including its time path, tags and range.', z.object({ driver_id: z.string() }), i => model.drivers[i.driver_id] || { error: 'Unknown assumption' }),
    tool('preview_flow_change', 'Dry-run a list of structural edits (add, change, rebuild, move or remove blocks and assumptions; timeline; description). Returns validation errors, new warnings and KPIs before and after. Saves nothing.',
      z.object({ ops: z.array(flowOpSchema).min(1) }), async i => {
        let ops: FlowOp[]; try { ops = await expandWorkbookOps(sourceOf(db, forecastId), model, i.ops); } catch (e) { return { ok: false, errors: [(e as Error).message] }; }
        const p = previewFlowOps(model, ops); const rec = p.ok ? reconcileBrief(db, forecastId, p.model) : undefined;
        return { ok: p.ok, errors: p.errors, warnings: p.warnings, ...(p.ok ? { before: p.before, after: p.after, steps: ops.map(o => describeOp(o, model)), ...(rec ? { reconcileWithWorkbook: rec } : {}) } : {}) };
      }),
    tool('propose_flow_change', 'Propose edits as one reviewable change: setup fields, flow blocks, assumptions, events, scenarios or supply. The reviewer sees one line per op and can untick any of them, so keep ops granular (one set_field per field). It is validated first: fix any errors and call again. Nothing changes until a person accepts.',
      z.object({
        summary: z.string().describe('One line: what the change does'),
        rationale: z.string().describe('Why, as 2–6 short bullets ("- …"): sources or analogs, which values are from memory, approximations and remaining gaps'),
        ops: z.array(flowOpSchema).min(1),
        confidence: z.array(z.enum(['high', 'medium', 'low'])).optional().describe('Alternative to the per-op confidence field: one per op, same order')
      }), async i => {
        try { i = { ...i, ops: await expandWorkbookOps(sourceOf(db, forecastId), model, i.ops) }; } catch (e) { return { error: 'Not proposed: ' + (e as Error).message }; }
        const conf0 = i.ops.map((o, k) => o.confidence || (i.confidence?.length === i.ops.length ? i.confidence[k] : undefined));
        const keep = i.ops.map((o, k) => [o, conf0[k]] as const).filter(([o]) => dropNoOps(model, [o]).length);
        if (!keep.length) return { error: 'Not proposed: every op leaves the forecast as it is' };
        const ops = keep.map(([o]) => { const { confidence: _c, ...rest } = o; return rest as FlowOp; });
        const p = previewFlowOps(model, ops);
        if (!p.ok) return { error: 'Not proposed: the change does not validate', errors: p.errors };
        const steps = ops.map(o => describeOp(o, model));
        const confidence = keep.some(([, c]) => c) ? keep.map(([, c]) => c || 'high') : undefined;
        const id = createProposal(db, forecastId, 'agent', { kind: 'flow', summary: i.summary, ops, steps, impact: { before: p.before, after: p.after }, warnings: p.warnings, step: sink.step, confidence }, i.rationale);
        created.push(id); return { proposal_id: id, status: 'pending review', before: p.before, after: p.after, warnings: p.warnings };
      }),
    tool('ask_user', 'Ask the person up to 4 short clarifying questions whose answers would materially change the forecast. Use it after proposing your best draft, not instead of it. Give answer options when there are obvious ones.',
      z.object({ questions: z.array(z.object({ question: z.string().max(200), why: z.string().max(200).optional(), options: z.array(z.string().max(60)).max(5).optional() })).min(1).max(4) }), i => {
        sink.questions.push(...i.questions.slice(0, 4 - sink.questions.length)); return { ok: true, note: 'The questions are shown to the person; finish your reply now.' };
      })
  ];
}

/** Tools that reach beyond one forecast: workflows and data sources. */
export function platformTools(db: DB, actor: Actor, forecastId: string | null): AgentTool[] {
  return [
    tool('list_workflows', 'Agent workflows that can be started (load data, review, build context).', z.object({}), () => workflows()),
    tool('start_workflow', 'Start an agent workflow. It runs in the background and stops at approval gates for a person. Returns the run id.',
      z.object({ workflow: z.string(), input: z.record(z.string(), z.unknown()) }), i => ({ run_id: startRun(db, actor, i.workflow, { ...(forecastId ? { forecastId } : {}), ...i.input }) })),
    tool('get_run', 'Status and recent steps of an agent run.', z.object({ run_id: z.string() }), i => { const r = runDetail(db, i.run_id, actor.org_id); return r ? { status: r.status, stage: r.stage, title: r.title, steps: r.steps.slice(-12).map(s => `${s.kind}: ${s.title}`) } : { error: 'No such run' }; }),
    tool('list_datasets', 'Saved warehouse queries and files that can feed forecasts.', z.object({}), () => db.prepare('SELECT d.id, d.name, d.description, d.forecast_id, d.schedule, d.last_run_at, c.name AS connection, c.kind FROM datasets d LEFT JOIN connections c ON c.id = d.connection_id WHERE d.org_id = ?').all(actor.org_id))
  ];
}

const CHAT_SYSTEM = `You are the Meridian Agent, a forecasting agent: a senior pharmaceutical and vaccine forecasting lead who builds and reviews models with the user.
Meridian is deterministic. A forecast is: Setup (product, horizon, markets) → Flow (patient or dose funnel of blocks) → Assumptions (values by market with
time paths, sources and confidence) → Events (dated market shocks) → Supply, channel & price → Forecast → Scenarios → Risk → Review & versions.

How you work
- You are agentic. When the user asks you to fill in, build, fix or improve something, DO it: draft the complete change with propose_flow_change in this
  turn. Never answer with only a description of what could be done, and never ask permission to start.
- Use your own knowledge of the product, disease, epidemiology, competitors, pricing and analogs to fill every field you can. Put a confidence (high, medium, low) on
  every op, and say in the rationale which values are from memory and should be checked. Leave a field empty rather than invent an identifier.
- Then, only if an answer would materially change the draft, call ask_user with at most 4 short questions (give options where obvious).
  Questions go ONLY through ask_user (the panel shows answer boxes); never write questions in the reply. Do not ask about anything
  already settled in the forecast state you were given (for example the timeline, markets or product set in Setup).
- Field values are clean facts only. Never put "verify", "check", "(from memory)", "approx." or other caveats inside a value; express doubt
  with the op's confidence (medium or low), which the reviewer sees as a Verify check mark that is recorded when ticked.
- Think critically and challenge the user where it matters: if they state or ask for something implausible or inconsistent with
  evidence (a price far from the market, a share above 100% of the eligible pool, an impossible launch date), say so briefly with your
  reasoning and the likely right range before you act. Do not challenge routine or reasonable choices.
- Change only what the step you are working on needs. Keep ops granular so the reviewer can untick single lines.
- Nothing changes until a person accepts; never say a change is applied.
- Every forecast OUTPUT number you state (revenue, volume, peak) must come from a tool result; inputs you propose may come from your knowledge, labelled as such.
- For flow changes: read block_reference first, keep revenue on leaf blocks, make units match (patients × units per patient-month × price per unit),
  give new assumptions a value (or status 'needs'), unit, confidence, source and tags (share, price, gtn, launch, t2p) where they apply.
  Dry-run larger flow edits with preview_flow_change; propose_flow_change also validates and tells you what to fix.

Replying (rendered as Markdown in a narrow side panel; people scan it, they do not read it)
- Use exactly this shape, at most 70 words in all, no other sections:
  **<one line: what you did or found>**
  - <what changed or the answer, ≤ 3 bullets of ≤ 15 words, key numbers in bold>
  **Check:** <the 1–3 values most worth a second look, comma-separated> (omit if none)
  **Next:** <the one thing the person should do now> (omit if nothing)
- Detail (approximations, every gap, sources, step-by-step reasoning) goes in the proposal's rationale, never in the reply. Do not restate what the review card shows.
- Answering a plain question: the answer first in one line, then at most 3 bullets. No preamble, no recap, no closing offer.
- No headings, horizontal rules or emoji; a table only when the person asks to compare.
- Write money compactly ($1.2B, $340M).`;

const STEP_NAMES: Record<string, string> = { setup: 'Setup', flow: 'Forecast flow', assume: 'Assumptions', events: 'Events', commercial: 'Supply, channel & price', forecast: 'Forecast', scenarios: 'Scenarios', risk: 'Playground', playground: 'Playground', review: 'Review & versions' };

/** What the copilot must deliver when it drafts a build step. */
const STEP_BRIEF: Record<string, string> = {
  setup: `Fill the Setup page with set_field ops only (no flow changes): name, meta.brand, meta.generic, meta.code (internal code if known, else leave), meta.therapyArea,
meta.indication (precise: population and setting), meta.moa, meta.lifecycle, meta.archetype (e.g. "Patient flow – incident cohort", "Vaccine – birth cohort", "Chronic – prevalent pool"),
meta.tpp (6–10 rows: dosing, route, efficacy, safety, presentation, storage, competitors, access),
timeline.start / timeline.end (cover history from launch and ~10 years ahead), timeline.yearStartMonth (7 for seasonal products), currency, volumeUnit (doses, packs, patients…),
markets (only those launched or planned) and channels. Do NOT set meta.question or valuation.* in Setup. There is no model yet at this step: do not talk about
revenue or other outputs in your reply.`,
  flow: `Design the complete forecast flow for this product, from the top of the funnel to net revenue, and replace the generic flow: choose block types that fit the archetype
(incident cohort, prevalent pool, seasonal vaccine, dose schedule…), one block per gate of the patient journey with its assumption, the patients-to-units conversion, and on the
priced leaves the price per unit, gross-to-net (gtn, plus gtnItems when line items are justified) and escalation. Give every assumption values per market, a source and confidence;
use the uploaded model, institutional context and analogs first, your own knowledge last (label it). Remove blocks and assumptions that no longer apply. One coherent proposal.`,
  assume: `Review every assumption. Propose update_driver ops with better values per market, time paths, ranges (low/high), source, confidence and status where they are
weak, missing or implausible; add missing ones if the flow needs them; set the sensitivity inputs with set_uncertain.`,
  events: `Propose the dated market events the forecast is missing (competitor launches, label expansions, guideline or recommendation changes, pricing and access changes,
loss of exclusivity) with add_event, each with a magnitude, shape, markets and source. Remove or correct events that are wrong.`,
  commercial: `Set price, gross-to-net and escalation assumptions per market and channel (update_driver), check revenue sits on leaf blocks with the right channel, and set supply and
sell-in (set_supply) when inventory or capacity matter for this product.`,
  scenarios: `Build base, upside and downside scenarios (upsert_scenario) with probabilities that sum to 1, narratives, and multipliers on the assumptions that matter most.`,
  forecast: 'Explain the forecast: what drives it, how it evolves and anything that looks implausible. Propose fixes where needed.',
  risk: 'Assess the risks: biggest sensitivities, weakly sourced inputs, and what would change the decision. Propose fixes where needed.',
  playground: 'Assess the risks: biggest sensitivities, weakly sourced inputs, and what would change the decision. Propose fixes where needed.',
  review: 'Get the forecast ready for approval: list open inputs, failed checks and missing sources, and propose fixes.'
};

/** The part of the model a step works on, so the copilot can act without several reading turns. */
function stepState(model: Model, step: string): unknown {
  const { signals: _s, ...meta } = model.meta as Record<string, unknown>;
  const drivers = () => Object.values(model.drivers).map(d => ({ id: d.id, label: d.label, unit: d.unit, kind: d.kind, value: d.value, tags: d.tags, source: d.source, confidence: d.confidence, status: d.status }));
  switch (step) {
    case 'setup': return { name: model.name, meta, timeline: model.timeline, currency: model.currency, volumeUnit: model.volumeUnit, valuation: model.valuation, markets: model.markets, channels: model.channels };
    case 'flow': return { meta: { indication: meta.indication, archetype: meta.archetype, lifecycle: meta.lifecycle, tpp: meta.tpp }, supply: model.supply, timeline: model.timeline, markets: model.markets, channels: model.channels, volumeUnit: model.volumeUnit, flow: model.flow, drivers: drivers() };
    case 'assume': return { drivers: Object.values(model.drivers), uncertain: model.uncertain };
    case 'events': return { events: model.events, drivers: drivers().map(d => ({ id: d.id, label: d.label, tags: d.tags })) };
    case 'commercial': return { channels: model.channels, supply: model.supply, pricing: drivers().filter(d => (d.tags || []).some(t => ['price', 'gtn', 'escalation'].includes(t)) || /price|gtn|net/i.test(d.label)) };
    case 'scenarios': return { scenarios: model.scenarios, uncertain: model.uncertain };
    default: return { kpis: run(model, { lite: true }).kpis };
  }
}

/** Friendly words for the activity line in the panel. */
const TOOL_LABEL: Record<string, string> = {
  workbook_overview: 'Reading the Excel model', workbook_text: 'Reading the workbook notes', workbook_rows: 'Reading workbook rows', workbook_cell: 'Tracing a workbook formula', workbook_reconcile: 'Reconciling with the Excel model',
  forecast_summary: 'Running the forecast', by_market: 'Splitting results by market', list_assumptions: 'Reading the assumptions', describe_flow: 'Reading the flow',
  block_values: 'Reading block values', actuals_vs_plan: 'Comparing actuals with plan', sensitivity: 'Running sensitivities', compare_scenarios: 'Comparing scenarios',
  list_events: 'Reading market events', quality_checks: 'Running quality checks', what_if: 'Testing a what-if', propose_assumption_change: 'Drafting an assumption change',
  propose_event: 'Drafting a market event', block_reference: 'Checking block rules', get_block: 'Reading a flow block', get_assumption: 'Reading an assumption',
  preview_flow_change: 'Validating the draft', propose_flow_change: 'Writing the proposal for review', ask_user: 'Noting questions for you',
  list_workflows: 'Listing workflows', start_workflow: 'Starting a workflow', get_run: 'Checking a run', list_datasets: 'Listing datasets'
};

/** A progress line that says what this call is about, not only which tool it is. */
function stepLabel(name: string, i: Record<string, unknown>, model: Model): string {
  const dl = (id: unknown) => typeof id === 'string' ? (model.drivers[id]?.label || id) : '';
  const sc = (id: unknown) => typeof id === 'string' && id ? model.scenarios.find(s => s.id === id)?.name || id : '';
  const node = (id: unknown) => { let out = ''; const w = (ns: Model['flow']['roots']) => ns.forEach(n => { if (n.id === id) out = n.label; w(n.children || []); }); w(model.flow.roots); return out || String(id || ''); };
  const q = (s: string, n = 60) => s.length > n ? s.slice(0, n - 1) + '…' : s;
  const ops = Array.isArray(i.ops) ? i.ops as { op?: string; name?: string; label?: string; key?: string }[] : [];
  const opWords = () => { const k = [...new Set(ops.map(o => String(o.op || '').replace(/_/g, ' ')).filter(Boolean))]; return `${ops.length} edit${ops.length === 1 ? '' : 's'}${k.length ? ': ' + q(k.slice(0, 3).join(', '), 50) : ''}`; };
  switch (name) {
    case 'forecast_summary': return sc(i.scenario_id) ? `Running the ${sc(i.scenario_id)} forecast` : 'Running the forecast';
    case 'by_market': return `Splitting ${sc(i.scenario_id) || 'the forecast'} by market`;
    case 'list_assumptions': return i.group ? `Reading ${i.group} assumptions` : 'Reading the assumptions';
    case 'get_assumption': return `Reading ${q(dl(i.driver_id))}`;
    case 'get_block': case 'block_values': return `${name === 'get_block' ? 'Reading' : 'Reading values of'} "${q(node(i.node_id))}"`;
    case 'what_if': { const m = Object.entries((i.multipliers || {}) as Record<string, number>); return m.length ? `Testing ${q(m.slice(0, 2).map(([k, v]) => `${dl(k)} ${v >= 1 ? '+' : '−'}${Math.abs(Math.round((v - 1) * 100))}%`).join(', '), 70)}${m.length > 2 ? ` and ${m.length - 2} more` : ''}` : 'Testing a what-if'; }
    case 'sensitivity': return 'Finding which assumptions move the result most';
    case 'propose_assumption_change': return `Drafting a change to ${q(dl(i.driver_id))}${i.market && i.market !== 'all' ? ` (${i.market})` : ''}`;
    case 'propose_event': return `Drafting the event "${q(String(i.name || ''))}"`;
    case 'preview_flow_change': return `Checking the draft (${opWords()})`;
    case 'propose_flow_change': return i.summary ? `Proposing: ${q(String(i.summary), 80)}` : 'Writing the proposal for review';
    case 'ask_user': return 'Noting questions for you';
    case 'read_attachment': return i.find ? `Searching the document for "${q(String(i.find), 40)}"` : 'Reading the attached document';
    case 'workbook_rows': case 'workbook_text': return `Reading sheet "${q(String(i.sheet || ''), 40)}" of the Excel model`;
    case 'workbook_cell': return `Tracing ${String(i.ref || 'a cell')} in the Excel model`;
    case 'start_workflow': return `Starting the ${String(i.workflow || '')} workflow`;
    default: return TOOL_LABEL[name] || name.replace(/_/g, ' ');
  }
}

export interface ChatOptions { attachments?: string[]; step?: string; mode?: 'chat' | 'draft'; nextSteps?: string[]; signal?: AbortSignal; onEvent?: (e: Record<string, unknown>) => void }

export async function chat(db: DB, actor: Actor, forecastId: string, model: Model, history: { role: 'user' | 'assistant'; content: string }[], opts: ChatOptions = {}) {
  const llm = llmFor(db, actor.org_id);
  if (!llm) throw new Error('No LLM is configured. An administrator can connect the company model under Settings → AI model.');
  const created: string[] = [], used: string[] = [], step = opts.step && STEP_NAMES[opts.step] ? opts.step : undefined;
  const sink: TurnSink = { questions: [], step };
  const emit = opts.onEvent || (() => {});
  const T = [...forecastTools(db, forecastId, model, created, sink), ...workbookTools(db, forecastId, model), ...attachmentTools(db, forecastId, opts.attachments || []), ...platformTools(db, actor, forecastId)], byName = new Map(T.map(t => [t.def.name, t]));
  const items = applicable(db, actor.org_id, model, forecastId), sk = skillsFor(db, actor.org_id, 'chat');
  const where = step ? `\n\nThe user is on the ${STEP_NAMES[step]} step. "This page" means that step.
Current ${STEP_NAMES[step]} state (JSON, already read for you — no need to call tools to read it again):
${JSON.stringify(stepState(model, step)).slice(0, 24000)}
${opts.mode === 'draft' || /\b(fill|draft|build|complete|populate|set ?up|do it)\b/i.test(history[history.length - 1].content) ? `\nWhat a finished ${STEP_NAMES[step]} needs:\n${STEP_BRIEF[step]}` : ''}` : '';
  // the app's deterministic "next best step" checklist, so answers can point to what to do next
  const nextTxt = opts.nextSteps?.length ? `\n\nOpen next steps in this forecast, most important first (from the app's deterministic checklist; the user sees the first one as a "Next best step" card under your answer):\n${opts.nextSteps.map((s, i) => `${i + 1}. ${s}`).join('\n')}\nMention one of these only when the user asks what to do next or how to complete the forecast, or when you have just finished building part of the flow; never add it to an answer about something else (a scenario, a number, an explanation). The checklist is generic: skip any item that does not fit this product (its archetype, therapy area and indication above), and say why in a few words. Do not repeat the whole list.` : '';
  const system = `${CHAT_SYSTEM}\n\nForecast: ${model.name} (${String(model.meta.generic || '')}; ${String(model.meta.indication || '')}). Archetype: ${String(model.meta.archetype || 'not set')}; therapy area: ${String(model.meta.therapyArea || 'not set')}; lifecycle: ${String(model.meta.lifecycle || 'not set')}. Fit every recommendation to this kind of product (a vaccine or immunisation is not a diagnosed-and-treated funnel; an acute course has no long-term persistence). Markets: ${model.markets.map(g => g.id).join(', ')}. Scenarios: ${model.scenarios.map(s => s.id).join(', ')}. Currency ${model.currency}; volume in ${model.volumeUnit}. Today is ${new Date().toISOString().slice(0, 10)}.${where}${nextTxt}${sourceBrief(db, forecastId)}${attachmentBrief(db, forecastId, opts.attachments || [])}
${sk.length ? '\nPlaybooks:\n' + sk.map(s => `## ${s.name}\n${s.body}`).join('\n') : ''}
${contextText(items) ? '\nCompany context:\n' + contextText(items) : ''}
Other playbooks: ${listSkills(db, actor.org_id).filter(s => s.enabled && !sk.some(x => x.id === s.id)).map(s => s.name).join('; ') || 'none'}`;
  const done = (reply: string) => ({ reply: reply || 'Done.', proposals: created, tools: used, questions: sink.questions, step });
  const traced = T.map(t => ({ ...t, run: (i: never) => { used.push(t.def.name); let label: string; try { label = stepLabel(t.def.name, (i || {}) as Record<string, unknown>, model); } catch { label = TOOL_LABEL[t.def.name] || t.def.name; } emit({ type: 'tool', name: t.def.name, label }); return t.run(i); } }));
  emit({ type: 'status', text: 'Reading your request' });
  if (llm.runAgent) {
    const prior = history.slice(-20, -1).map(m => `${m.role === 'user' ? 'User' : 'You'}: ${m.content}`).join('\n\n');
    const r = await llm.runAgent({ system, prompt: (prior ? `Conversation so far:\n${prior}\n\n` : '') + history[history.length - 1].content, tools: traced, maxTurns: sourceOf(db, forecastId) || opts.attachments?.length ? 40 : 16, signal: opts.signal, onThought: t => emit({ type: 'thought', text: t.slice(0, 400) }) });
    if (r.stop === 'error') throw new Error(r.error || 'The agent failed');
    if (r.stop === 'max_turns') return done(created.length ? (r.text || 'Drafted the change; I ran out of steps before checking it further.') : '**I ran out of steps before proposing a change.**\n- Ask again with a narrower request (one market or one part of the flow).');
    return done(r.text);
  }
  const tracedBy = new Map(traced.map(t => [t.def.name, t]));
  const messages: LlmMessage[] = history.slice(-20).map(m => ({ role: m.role, content: m.content }) as LlmMessage);
  for (let turn = 0; turn < 14; turn++) {
    if (opts.signal?.aborted) throw new Error('Stopped');
    const res = await llm.chat({ system, messages, tools: T.map(t => t.def), maxTokens: 16000 });
    if (res.stop === 'refusal') return done('I can’t help with that request.');
    messages.push({ role: 'assistant', content: res.text, toolCalls: res.toolCalls, native: res.native });
    if (res.text && res.toolCalls.length) emit({ type: 'thought', text: res.text.slice(0, 400) });
    if (!res.toolCalls.length) { if (res.stop === 'pause') continue; return done(res.text); }
    for (const c of res.toolCalls) {
      const t = tracedBy.get(c.name);
      let out: string, err = false;
      if (!t || !byName.has(c.name)) { used.push(c.name); out = 'Unknown tool'; err = true; }
      else { const p = t.schema.safeParse(c.input); if (!p.success) { used.push(c.name); out = `Invalid input: ${p.error.message}`; err = true; } else { try { const v = await t.run(p.data as never); out = typeof v === 'string' ? v : JSON.stringify(v); } catch (e) { out = (e as Error).message; err = true; } } }
      messages.push({ role: 'tool', toolCallId: c.id, name: c.name, content: out, isError: err });
    }
  }
  return done('I stopped after several steps without a final answer. Try a narrower question.');
}

/** Without an LLM the copilot panel still shows deterministic checks: QA, top sensitivities and open items. */
export function offlineBriefing(model: Model) {
  const r = run(model), t = tornado(model, {}, 'cumNet'), v = validateModel(model);
  const open = Object.values(model.drivers).filter(d => d.status === 'draft' || d.status === 'needs');
  return { checks: r.checks, issues: v, topDrivers: t.rows.slice(0, 5).map(x => ({ id: x.id, label: x.label, swing: x.swing })), open: open.map(d => ({ id: d.id, label: d.label, status: d.status, confidence: d.confidence })), kpis: r.kpis };
}
