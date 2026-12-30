/* Agent workflows.
 *  load_data     a file or a warehouse dataset → profile → map columns → validate against the plan → approval →
 *                load actuals → variance and recommendations → summary. Approved mappings are saved and reused.
 *  review        a forecast → rubric checks → agent review against the playbooks → proposals → summary
 *  build_context a data source → profile tables → propose glossary, aliases, mappings and rules → approval → saved */
import { z } from 'zod';
import { readFileSync } from 'node:fs';
import { run, tornado, validateModel, type Model } from '@meridian/engine';
import type { DB } from './db.ts';
import { now } from './db.ts';
import { registerWorkflow, tool, type Ctx, type Actor, type GateAction } from './runtime.ts';
import { parseFlatFile, shapeTable, profile, autoMap, validate, mergeActuals, nodeChoices, type Mapping, type Table } from './ingest.ts';
import { connect, type Kind } from './connectors.ts';
import { open } from './secrets.ts';
import { applicable, aliasesFor, addContext, type Level } from './context.ts';
import { forecastTools } from './agent.ts';
import { diffModels, missingPerms, denyMessage } from './governance.ts';

/* ---------------------------------------------------------------- shared helpers */
function loadForecast(db: DB, orgId: string, id: string) {
  const f = db.prepare('SELECT id, name, model_json, rev FROM forecasts WHERE id = ? AND org_id = ?').get(id, orgId) as { id: string; name: string; model_json: string; rev: number } | undefined;
  if (!f) throw new Error('Forecast not found');
  return { ...f, model: JSON.parse(f.model_json) as Model };
}
/** Same rules as a person's save: governance on the diff, validation, KPIs, audit. */
export function saveModel(db: DB, actor: Actor, forecastId: string, next: Model, action: string, detail: Record<string, unknown> = {}) {
  const f = loadForecast(db, actor.org_id, forecastId);
  const d = diffModels(f.model, next), miss = missingPerms(actor.role, d.perms);
  if (miss.length) throw new Error(denyMessage(actor.role, miss));
  const errs = validateModel(next).filter(i => i.level === 'error'); if (errs.length) throw new Error(errs.slice(0, 3).map(e => e.message).join('; '));
  const r = run(next, { lite: true });
  db.prepare('UPDATE forecasts SET model_json = ?, rev = rev + 1, kpis_json = ?, run_hash = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(next), JSON.stringify(r.kpis), r.hash, now(), forecastId);
  db.prepare('INSERT INTO audit (org_id, forecast_id, user_id, user_name, role, action, detail_json, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(actor.org_id, forecastId, actor.id, actor.name, actor.role, action, JSON.stringify({ ...detail, changes: d.changes, after: r.kpis.cumNet }), now());
  return r.kpis;
}
function connectorFor(db: DB, orgId: string, connectionId: string) {
  const c = db.prepare('SELECT * FROM connections WHERE id = ? AND org_id = ?').get(connectionId, orgId) as { kind: Kind; config_json: string; secret_enc: string | null; name: string } | undefined;
  if (!c) throw new Error('Connection not found');
  return { name: c.name, kind: c.kind, conn: connect(c.kind, JSON.parse(c.config_json), open(c.secret_enc)) };
}
const money = (v: number) => { const a = Math.abs(v); return (v < 0 ? '−' : '') + (a >= 1e9 ? `$${(a / 1e9).toFixed(2)}B` : a >= 1e6 ? `$${(a / 1e6).toFixed(1)}M` : `$${Math.round(a).toLocaleString()}`); };

const mappingSchema = z.object({
  target: z.object({ kind: z.enum(['node', 'net']), node: z.string().optional(), column: z.string().optional(), valueMap: z.record(z.string(), z.string()).optional() }),
  market: z.object({ column: z.string().optional(), fixed: z.string().optional(), valueMap: z.record(z.string(), z.string()).optional() }),
  period: z.object({ column: z.string(), grain: z.enum(['month', 'quarter', 'year']).optional() }),
  value: z.object({ column: z.string(), scale: z.number().positive().optional() }),
  filter: z.object({ column: z.string(), equals: z.array(z.string()) }).optional()
});

/* ================================================================ load_data */
function mappingTools(ctx: Ctx, t: Table, model: Model) {
  const aliases = aliasesFor(applicable(ctx.db, ctx.run.org_id, model, ctx.run.forecast_id));
  const plan = run(model, { ignoreActuals: true }), yr = plan.periods.findIndex(p => p.year === new Date().getFullYear());
  return [
    tool('profile_columns', 'Each column: inferred type, fill, distinct values and samples.', z.object({}), () => ({ table: t.name, rows: t.rows.length, notes: t.notes, columns: profile(t) })),
    tool('sample_rows', 'Rows from the table, optionally where a column equals a value.', z.object({ n: z.number().int().min(1).max(50).optional(), column: z.string().optional(), equals: z.string().optional() }), i => {
      const c = i.column ? t.columns.indexOf(i.column) : -1;
      return { columns: t.columns, rows: t.rows.filter(r => c < 0 || String(r[c]) === i.equals).slice(0, i.n || 15) };
    }),
    tool('list_blocks', 'Flow blocks the values could belong to, with their plan values this year by market (to compare magnitudes).', z.object({}), () =>
      nodeChoices(model).map(n => ({ id: n.id, path: n.path, type: n.type, end_of_flow: n.leaf, tags: n.tags, measure: plan.nodeMeta[n.id]?.measure, plan_this_year: Object.fromEntries(model.markets.map(g => [g.id, Math.round(plan.nodeAnnual[n.id]?.[g.id]?.[Math.max(0, yr)] || 0)])) }))),
    tool('list_markets', 'Markets in the forecast and known aliases.', z.object({}), () => ({ markets: model.markets, aliases: aliases.market })),
    tool('try_mapping', 'Validate a candidate mapping without loading anything: issues, rows, months and actual ÷ plan.', mappingSchema, m => {
      const v = validate(t, m as Mapping, model, aliases);
      return { issues: v.issues, records: v.records.length, months: v.months, compare: v.compare.slice(0, 20) };
    })
  ];
}

registerWorkflow({
  id: 'load_data', name: 'Load data into a forecast', description: 'Read a file or a warehouse dataset, map it to the forecast, check it against the plan, and load it as actuals after approval.',
  input: z.object({ forecastId: z.string(), uploadId: z.string().optional(), datasetId: z.string().optional(), sheet: z.string().optional() }).refine(i => i.uploadId || i.datasetId, 'Give an upload or a dataset'),
  title: i => i.datasetId ? 'Refresh actuals from a dataset' : 'Load an uploaded file',
  forecastOf: i => i.forecastId,
  stages: [
    { id: 'intake', name: 'Intake: read and profile the data', async run(ctx) {
      let tables: Table[], source: string;
      if (ctx.input.uploadId) {
        const u = ctx.db.prepare('SELECT * FROM uploads WHERE id = ? AND org_id = ?').get(ctx.input.uploadId, ctx.run.org_id) as { path: string; filename: string } | undefined;
        if (!u) throw new Error('Upload not found');
        tables = await parseFlatFile(readFileSync(u.path), u.filename); source = u.filename;
      } else {
        const d = ctx.db.prepare('SELECT * FROM datasets WHERE id = ? AND org_id = ?').get(ctx.input.datasetId, ctx.run.org_id) as { connection_id: string; sql: string; name: string; mapping_json: string | null } | undefined;
        if (!d) throw new Error('Dataset not found');
        const { conn, name, kind } = connectorFor(ctx.db, ctx.run.org_id, d.connection_id);
        ctx.log('tool', `Query ${name} (${kind})`, { sql: d.sql });
        const q = await conn.query(d.sql, 50_000);
        ctx.log('note', `${q.rows.length.toLocaleString()} rows × ${q.columns.length} columns in ${q.ms} ms${q.truncated ? ' (truncated at 50,000)' : ''}`);
        tables = [shapeTable([q.columns, ...q.rows], d.name)]; source = `${d.name} (${name})`;
        ctx.state.savedMapping = d.mapping_json ? JSON.parse(d.mapping_json) : null;
        ctx.db.prepare('UPDATE datasets SET last_run_at = ? WHERE id = ?').run(now(), ctx.input.datasetId);
      }
      const t = (ctx.input.sheet && tables.find(x => x.name === ctx.input.sheet)) || tables.sort((a, b) => b.rows.length - a.rows.length)[0];
      if (tables.length > 1) ctx.log('note', `${tables.length} sheets: ${tables.map(x => `${x.name} (${x.rows.length})`).join(', ')}; using "${t.name}"`);
      t.notes.forEach((n: string) => ctx.log('note', n));
      const p = profile(t);
      ctx.log('output', `${t.rows.length.toLocaleString()} rows; columns: ${p.map(c => `${c.name} (${c.type})`).join(', ')}`, { columns: p });
      ctx.check('The data has rows', t.rows.length > 0);
      ctx.check('A period column was recognised', p.some(c => c.type === 'period') ? true : 'warn', p.some(c => c.type === 'period') ? undefined : 'No column parses as dates; the mapping will need one');
      ctx.check('A numeric column was recognised', p.some(c => c.type === 'number'));
      ctx.state.table = t; ctx.state.source = source;
    } },
    { id: 'map', name: 'Map columns to the forecast', async run(ctx) {
      const t = ctx.state.table as Table, f = loadForecast(ctx.db, ctx.run.org_id, ctx.input.forecastId);
      const aliases = aliasesFor(applicable(ctx.db, ctx.run.org_id, f.model, f.id));
      const saved = ctx.state.savedMapping as Mapping | null;
      if (saved && [saved.period.column, saved.value.column, saved.market.column, saved.target.column, saved.filter?.column].filter(Boolean).every(c => t.columns.includes(c!))) {
        ctx.state.mapping = saved; ctx.check('Reused the mapping approved for this dataset', true); return;
      }
      const auto = autoMap(t, profile(t), f.model, aliases, `${ctx.state.source} ${t.name} ${t.title || ''}`);
      ctx.log('output', `First guess (${Math.round((auto.confidence || 0) * 100)}% decided): ${auto.reasons?.join('; ')}${auto.open.length ? `. Undecided: ${auto.open.join(', ')}` : ''}`, auto);
      let mapping: Mapping = auto, open = auto.open;
      if (open.length || (auto.confidence || 0) < 1) {
        const r = await ctx.agent({
          model: f.model, submit: mappingSchema.extend({ explanation: z.string(), still_ambiguous: z.array(z.string()) }), submitDescription: 'Submit the final column mapping, why, and anything still ambiguous that a person must decide.',
          tools: mappingTools(ctx, t, f.model),
          goal: `Map the data "${ctx.state.source}" (sheet "${t.name}") onto the forecast "${f.name}" so it can be loaded as actuals.\nA first guess: ${JSON.stringify({ ...auto, reasons: undefined })}\nUndecided: ${open.join(', ') || 'nothing, but confirm it'}.\nInspect the columns and samples, compare magnitudes with list_blocks, and use try_mapping until there are no errors. Use a filter if the data holds other products. If two blocks fit equally, list it as still ambiguous.`
        });
        if (r) { const { explanation, still_ambiguous, ...m } = r; mapping = m as Mapping; open = still_ambiguous; ctx.log('output', `Agent mapping: ${explanation}`, r); }
      }
      ctx.state.mapping = mapping;
      const v = validate(t, mapping, f.model, aliases), errs = v.issues.filter(i => i.level === 'error' && !i.plan);
      if (open.length || errs.length) {
        ctx.check('Every column is mapped without errors', false, [...open.map(o => `undecided: ${o}`), ...errs.map(e => e.message)].join('; '));
        return { gate: { title: 'Confirm how the data maps to the forecast', summary: `The ${open.length ? 'mapping is ambiguous' : 'mapping has errors'}: ${[...open, ...errs.map(e => e.message)].join('; ')}. Choose the columns and block, then approve.`,
          actions: [{ type: 'set_mapping', label: 'Use this mapping', perm: 'actuals', payload: { mapping, columns: profile(t), blocks: nodeChoices(f.model), markets: f.model.markets } }] } };
      }
      ctx.check('Every column is mapped without errors', true);
    } },
    { id: 'validate', name: 'Validate against the plan', async run(ctx) {
      const t = ctx.state.table as Table, f = loadForecast(ctx.db, ctx.run.org_id, ctx.input.forecastId);
      const aliases = aliasesFor(applicable(ctx.db, ctx.run.org_id, f.model, f.id));
      let mapping = ctx.state.mapping as Mapping, v = validate(t, mapping, f.model, aliases);
      if (v.issues.some(i => i.level === 'error')) {
        const r = await ctx.agent({ model: f.model, tools: mappingTools(ctx, t, f.model), submit: mappingSchema.extend({ explanation: z.string() }), submitDescription: 'Submit a corrected mapping and what you changed.',
          goal: `This mapping fails validation:\n${JSON.stringify(mapping)}\nIssues: ${v.issues.map(i => i.message).join('; ')}\nFind the cause (wrong block, unit, scale, filter or market) and submit a corrected mapping. If the data itself is wrong, keep the mapping and say so.` });
        if (r) { const { explanation, ...m } = r; mapping = m as Mapping; v = validate(t, mapping, f.model, aliases); ctx.log('output', `Corrected: ${explanation}`, r); ctx.state.mapping = mapping; }
      }
      v.issues.forEach(i => ctx.log('note', i.message, undefined, i.level));
      const errs = v.issues.filter(i => i.level === 'error' && !i.plan), planErrs = v.issues.filter(i => i.level === 'error' && i.plan);
      ctx.check('The data maps without structural errors', !errs.length, errs.map(e => e.message).join('; '));
      if (errs.length) throw new Error('The data does not fit this forecast: ' + errs.map(e => e.message).join('; '));
      ctx.check('Actuals are within 3× of the plan', planErrs.length ? false : true, planErrs.map(e => e.message).join('; '));
      ctx.state.planWarning = planErrs.map(e => e.message);
      for (const c of v.compare) ctx.check(`${c.target} · ${c.market}: actual ÷ plan = ${c.ratio.toFixed(2)}`, c.ratio >= 0.67 && c.ratio <= 1.5 ? true : 'warn');
      const before = run(f.model, { lite: true }).kpis.cumNet, after = run(mergeActuals(f.model, v.records), { lite: true }).kpis.cumNet;
      ctx.state.validation = { records: v.records, boundary: v.boundary, months: v.months, compare: v.compare, issues: v.issues };
      ctx.state.impact = { before, after };
      ctx.log('output', `${v.records.length} monthly values ${v.months?.join(' to ')}; cumulative net ${money(before)} → ${money(after)}`);
    } },
    { id: 'approve', name: 'Approval', async run(ctx) {
      const v = ctx.state.validation, f = loadForecast(ctx.db, ctx.run.org_id, ctx.input.forecastId), mapping = ctx.state.mapping as Mapping;
      const actions: GateAction[] = [{ type: 'load_actuals', label: `Load ${v.records.length} monthly actuals (${v.months.join(' to ')}) into ${f.name}`, perm: 'actuals', payload: {} }];
      if (ctx.input.datasetId && JSON.stringify(ctx.state.savedMapping) !== JSON.stringify(mapping)) actions.push({ type: 'save_mapping', label: 'Save this mapping on the dataset so future refreshes reuse it', perm: 'actuals', payload: {} });
      const known = aliasesFor(applicable(ctx.db, ctx.run.org_id, f.model, f.id)).market, norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      const learn = Object.entries(mapping.market.valueMap || {}).filter(([raw, id]) => id && !known[norm(raw)] && !f.model.markets.some(g => norm(g.id) === norm(raw) || norm(g.name) === norm(raw)));
      if (learn.length) actions.push({ type: 'learn_aliases', label: `Remember ${learn.length} market name${learn.length > 1 ? 's' : ''} (${learn.slice(0, 4).map(([r, id]) => `${r} → ${id}`).join(', ')})`, perm: 'context', payload: { aliases: learn } });
      const warn = (ctx.state.planWarning as string[] | undefined)?.length ? ` Check before approving: ${(ctx.state.planWarning as string[]).join('; ')}. A large gap often means the wrong block, unit or scale; in a seasonal product it can also be off-season months.` : '';
      return { gate: { title: `Load actuals into ${f.name}?`, summary: `${v.records.length} monthly values from ${ctx.state.source}, ${v.months.join(' to ')}. Cumulative net revenue ${money(ctx.state.impact.before)} → ${money(ctx.state.impact.after)}.${warn}`, actions,
        preview: { compare: v.compare, issues: v.issues, mapping, sample: v.records.slice(0, 12) } } };
    } },
    { id: 'variance', name: 'Variance and recommendations', async run(ctx) {
      if (!ctx.state.loaded) { ctx.log('note', 'Nothing was loaded; skipping'); return; }
      const f = loadForecast(ctx.db, ctx.run.org_id, ctx.input.forecastId), created: string[] = [];
      const gaps = (ctx.state.validation.compare as { target: string; market: string; ratio: number }[]).filter(c => c.ratio < 0.9 || c.ratio > 1.1);
      ctx.check('Actuals within ±10% of plan', gaps.length ? 'warn' : true, gaps.map(g => `${g.target} · ${g.market} ${g.ratio.toFixed(2)}×`).join('; '));
      if (!gaps.length) return;
      const r = await ctx.agent({ model: f.model, tools: forecastTools(ctx.db, f.id, f.model, created), submit: z.object({ summary: z.string() }), submitDescription: 'Summarise the variance and what you proposed.',
        goal: `Actuals were just loaded into "${f.name}". These differ from plan: ${gaps.map(g => `${g.target} in ${g.market}: ${g.ratio.toFixed(2)}× plan`).join('; ')}.\nFollow the Actuals refresh SOP: use actuals_vs_plan and the flow to find which assumptions explain persistent gaps. Propose changes only for gaps that persist at least three months and that a named assumption explains; otherwise explain why re-anchoring is enough.` });
      if (r) ctx.log('output', r.summary);
      if (created.length) ctx.log('note', `${created.length} proposal${created.length > 1 ? 's' : ''} sent to the forecast's review inbox`);
      ctx.state.proposals = created.length;
    } },
    { id: 'summary', name: 'Summary', async run(ctx) {
      const v = ctx.state.validation;
      ctx.log('output', ctx.state.loaded
        ? `Loaded ${v.records.length} values (${v.months.join(' to ')}) from ${ctx.state.source}. Cumulative net revenue moved ${money(ctx.state.impact.before)} → ${money(ctx.state.impact.after)}.${ctx.state.proposals ? ` ${ctx.state.proposals} proposal(s) await review.` : ''}`
        : 'No data was loaded.');
    } }
  ],
  apply: {
    set_mapping: (ctx, a) => { ctx.state.mapping = (a.payload.mapping as Mapping); ctx.state.stageIndexBack = true; return 'Mapping confirmed'; },
    load_actuals: (ctx, _a, approver) => {
      const v = ctx.state.validation, f = loadForecast(ctx.db, ctx.run.org_id, ctx.input.forecastId);
      const kpis = saveModel(ctx.db, approver, f.id, mergeActuals(f.model, v.records), `Loaded ${v.records.length} actuals through ${v.boundary} (agent run)`, { run: ctx.run.id, source: ctx.state.source });
      ctx.state.loaded = true; ctx.state.impact.after = kpis.cumNet;
      return `Loaded ${v.records.length} actuals; cumulative net now ${money(kpis.cumNet)}`;
    },
    save_mapping: ctx => { ctx.db.prepare('UPDATE datasets SET mapping_json = ?, forecast_id = ? WHERE id = ? AND org_id = ?').run(JSON.stringify(ctx.state.mapping), ctx.input.forecastId, ctx.input.datasetId, ctx.run.org_id); return 'Mapping saved; the next refresh will reuse it'; },
    learn_aliases: (ctx, a, approver) => {
      const by = new Map<string, string[]>(); for (const [raw, id] of a.payload.aliases as [string, string][]) by.set(id, [...(by.get(id) || []), raw]);
      addContext(ctx.db, ctx.run.org_id, [...by.entries()].map(([id, al]) => ({ level: 'enterprise' as Level, scope: null, kind: 'alias' as const, key: `${id} (learned)`, value: { entity: 'market', target: id, aliases: al }, status: 'approved' as const, source: `Learned in run ${ctx.run.id}` })), approver.name);
      return `Remembered ${[...by.values()].flat().length} market name(s)`;
    }
  }
});

/* ================================================================ review */
registerWorkflow({
  id: 'review', name: 'Review a forecast', description: 'Score a forecast against the review rubric and sourcing standard; the agent investigates and proposes fixes.',
  input: z.object({ forecastId: z.string() }), title: () => 'Forecast review', forecastOf: i => i.forecastId,
  stages: [
    { id: 'rubric', name: 'Rubric checks', async run(ctx) {
      const f = loadForecast(ctx.db, ctx.run.org_id, ctx.input.forecastId), m = f.model, r = run(m);
      const v = validateModel(m), errs = v.filter(i => i.level === 'error');
      let score = 0, n = 0; const mark = (ok: boolean | 'warn') => { n++; score += ok === true ? 1 : ok === 'warn' ? 0.5 : 0; };
      mark(ctx.check('Model validates and run checks pass', !errs.length && !r.checks.some(c => c.level === 'fail'), [...errs.map(e => e.message), ...r.checks.filter(c => c.level === 'fail').map(c => c.label)].join('; ')));
      const ds = Object.values(m.drivers), needs = ds.filter(d => d.status === 'needs'), drafts = ds.filter(d => d.status === 'draft');
      mark(ctx.check('No assumption needs a value; drafts under 20%', !needs.length && drafts.length / ds.length < 0.2 ? true : needs.length ? false : 'warn', `${needs.length} need a value, ${drafts.length} to review of ${ds.length}`));
      const t = tornado(m, {}, 'cumNet'), big = t.rows.filter(x => x.swing / Math.max(1, Math.abs(t.base)) > 0.1);
      const weak = big.filter(x => !m.drivers[x.id]?.source || /agent estimate/i.test(m.drivers[x.id]?.source || '') || m.drivers[x.id]?.confidence === 'low');
      mark(ctx.check('High-impact assumptions are sourced with medium or high confidence', weak.length ? 'warn' : true, weak.map(x => m.drivers[x.id].label).join('; ')));
      const ps = m.scenarios.reduce((s, x) => s + (x.probability || 0), 0);
      mark(ctx.check('Scenario probabilities add to 100% and have narratives', Math.abs(ps - 1) < 0.001 && m.scenarios.every(s => s.narrative) ? true : 'warn', `probabilities ${(ps * 100).toFixed(0)}%`));
      const evBad = m.events.filter(e => !e.source || (e.type === 'Competitor launch' && e.shape === 'step'));
      mark(ctx.check('Events are sourced; competitor launches ramp in', evBad.length ? 'warn' : true, evBad.map(e => e.name).join('; ')));
      if (m.actuals) {
        const withA = run(m), plan = run(m, { ignoreActuals: true }), b = withA.months.indexOf(m.actuals.boundary);
        let a = 0, p = 0; for (const id of Object.keys(m.actuals.nodes || {})) for (const g of m.markets) for (let k = Math.max(0, b - 2); k <= b; k++) { a += withA.nodes[id]?.[g.id]?.[k] || 0; p += plan.nodes[id]?.[g.id]?.[k] || 0; }
        mark(ctx.check('Plan within ±15% of the last three months of actuals', p > 0 && Math.abs(a / p - 1) <= 0.15 ? true : 'warn', p > 0 ? `actual ÷ plan ${(a / p).toFixed(2)}` : 'no plan in those months'));
      }
      ctx.state.score = { score, n }; ctx.state.weak = weak.map(x => x.id);
      ctx.log('output', `Rubric score ${score} of ${n}`);
    } },
    { id: 'agent', name: 'Agent review', async run(ctx) {
      const f = loadForecast(ctx.db, ctx.run.org_id, ctx.input.forecastId), created: string[] = [];
      const r = await ctx.agent({ model: f.model, tools: forecastTools(ctx.db, f.id, f.model, created),
        submit: z.object({ findings: z.array(z.object({ severity: z.enum(['high', 'medium', 'low']), finding: z.string(), recommendation: z.string() })), summary: z.string() }), submitDescription: 'Submit your findings, most severe first, and a two-sentence summary.',
        goal: `Review the forecast "${f.name}" against the Forecast review rubric and the Assumption sourcing standard. The deterministic rubric scored ${ctx.state.score.score}/${ctx.state.score.n}; weakly sourced high-impact assumptions: ${(ctx.state.weak as string[]).join(', ') || 'none'}.\nInvestigate with the tools: the curve's shape and peak, implausible values, missing market events for this indication, scenario coherence. Propose at most five specific changes with sources: assumption values, events, or — when the funnel itself is wrong for the indication — one structural flow change (propose_flow_change, after preview_flow_change). Then submit findings.` });
      if (r) { r.findings.forEach(x => ctx.log('note', `${x.finding} → ${x.recommendation}`, x, x.severity === 'high' ? 'fail' : x.severity === 'medium' ? 'warn' : 'pass')); ctx.state.summary = r.summary; }
      ctx.state.proposals = created.length;
    } },
    { id: 'summary', name: 'Summary', async run(ctx) {
      ctx.log('output', `Rubric ${ctx.state.score.score} of ${ctx.state.score.n}.${ctx.state.summary ? ' ' + ctx.state.summary : ''}${ctx.state.proposals ? ` ${ctx.state.proposals} proposal(s) are in the review inbox.` : ''}`);
    } }
  ],
  apply: {}
});

/* ================================================================ build_context */
const ctxItemSchema = z.object({ kind: z.enum(['term', 'alias', 'mapping', 'rule']), key: z.string(), meaning: z.string().optional(), aliases: z.array(z.string()).optional(), target: z.string().optional(), concept: z.string().optional(), text: z.string().optional(), why: z.string() });
registerWorkflow({
  id: 'build_context', name: 'Build the context layer from a source', description: 'Profile tables or a file and propose glossary terms, names, column mappings and rules for people to approve.',
  input: z.object({ connectionId: z.string().optional(), tables: z.array(z.string()).max(12).optional(), uploadId: z.string().optional(), level: z.enum(['enterprise', 'domain', 'project']).default('enterprise'), scope: z.string().optional(), forecastId: z.string().optional() }).refine(i => i.uploadId || (i.connectionId && i.tables?.length), 'Give an upload, or a connection and tables'),
  title: i => `Build context (${i.level})`, forecastOf: i => i.forecastId || null,
  stages: [
    { id: 'profile', name: 'Profile the source', async run(ctx) {
      const out: { table: string; columns: ReturnType<typeof profile> }[] = [];
      if (ctx.input.uploadId) {
        const u = ctx.db.prepare('SELECT * FROM uploads WHERE id = ? AND org_id = ?').get(ctx.input.uploadId, ctx.run.org_id) as { path: string; filename: string } | undefined;
        if (!u) throw new Error('Upload not found');
        for (const t of await parseFlatFile(readFileSync(u.path), u.filename)) out.push({ table: `${u.filename}:${t.name}`, columns: profile(t) });
      } else {
        const { conn, name } = connectorFor(ctx.db, ctx.run.org_id, ctx.input.connectionId);
        for (const tb of ctx.input.tables as string[]) {
          const q = await conn.query(`SELECT * FROM ${tb}`, 300);
          out.push({ table: `${name}:${tb}`, columns: profile(shapeTable([q.columns, ...q.rows], tb)) });
          ctx.log('tool', `Sampled ${tb}`, { rows: q.rows.length, columns: q.columns });
        }
      }
      ctx.state.profiles = out;
      ctx.log('output', `Profiled ${out.length} table(s), ${out.reduce((s, t) => s + t.columns.length, 0)} columns`);
    } },
    { id: 'propose', name: 'Propose context items', async run(ctx) {
      const profiles = ctx.state.profiles as { table: string; columns: { name: string; type: string; samples: string[] }[] }[];
      const markets = new Map<string, string>();
      for (const r of ctx.db.prepare('SELECT model_json FROM forecasts WHERE org_id = ? AND archived = 0').all(ctx.run.org_id) as { model_json: string }[]) for (const g of (JSON.parse(r.model_json) as Model).markets) markets.set(g.id, g.name);
      const known = applicable(ctx.db, ctx.run.org_id, null, null);
      const items: z.infer<typeof ctxItemSchema>[] = [];
      // deterministic: obvious column meanings by name
      const GUESS: [RegExp, string][] = [[/(^|_)(dt|date|month|period|yyyymm)($|_)/i, 'period (month)'], [/country|market|geo|region/i, 'market'], [/units|qty|quantity|doses|vials/i, 'volume in units'], [/net.?(sales|rev)/i, 'net revenue'], [/gross.?(sales|rev)/i, 'gross sales'], [/nbrx/i, 'new-to-brand prescriptions'], [/trx/i, 'total prescriptions'], [/product|brand|sku|ndc/i, 'product']];
      for (const p of profiles) for (const c of p.columns) { const g = GUESS.find(([re]) => re.test(c.name)); if (g) items.push({ kind: 'mapping', key: `${p.table}.${c.name}`, concept: g[1], why: 'column name' }); }
      const r = await ctx.agent({ model: null, tools: [tool('known_context', 'Context items already approved (do not duplicate).', z.object({}), () => known.map(i => ({ kind: i.kind, key: i.key, value: i.value }))), tool('markets', 'Markets used in forecasts.', z.object({}), () => Object.fromEntries(markets))],
        submit: z.object({ items: z.array(ctxItemSchema) }), submitDescription: 'Submit proposed context items.',
        goal: `Build the company context layer from these profiled tables:\n${JSON.stringify(profiles).slice(0, 60_000)}\nPropose: glossary terms for abbreviations in column names or values (e.g. NBRX, DNA, TERR, KAM); aliases mapping raw market or product values to the market ids ${[...markets.keys()].join(', ')}; mappings from table.column to business concepts (units, doses, patients, net revenue, period, market, account); and rules you can infer (e.g. "values are in thousands"). Only propose what the data supports; give a short reason for each. Do not repeat known items.` });
      if (r) items.push(...r.items.filter(x => !items.some(y => y.kind === x.kind && y.key === x.key)));
      ctx.state.items = items;
      ctx.log('output', `${items.length} item(s) proposed`);
      if (!items.length) return;
      const lvl = ctx.input.level as Level;
      return { gate: { title: `Add ${items.length} item(s) to the ${lvl} context?`, summary: 'Untick anything that is wrong. Approved items are used by every agent working at this level.',
        actions: items.map(i => ({ type: 'add_item', label: `${i.kind}: ${i.key} → ${i.meaning || i.concept || i.text || `${(i.aliases || []).join(', ')} = ${i.target}`} (${i.why})`, perm: 'context', payload: i })) } };
    } },
    { id: 'summary', name: 'Summary', async run(ctx) { ctx.log('output', `${ctx.state.added || 0} item(s) added to the ${ctx.input.level} context.`); } }
  ],
  apply: {
    add_item: (ctx, a, approver) => {
      const i = a.payload as z.infer<typeof ctxItemSchema>;
      const value = i.kind === 'term' ? { meaning: i.meaning, notes: i.why } : i.kind === 'alias' ? { entity: 'market', target: i.target, aliases: i.aliases } : i.kind === 'mapping' ? { concept: i.concept, notes: i.why } : { text: i.text || i.meaning };
      addContext(ctx.db, ctx.run.org_id, [{ level: ctx.input.level, scope: ctx.input.scope ?? (ctx.input.level === 'project' ? ctx.input.forecastId : null), kind: i.kind, key: i.key, value, status: 'approved', source: `Agent run ${ctx.run.id}` }], approver.name);
      ctx.state.added = (ctx.state.added || 0) + 1;
      return `Added ${i.kind} "${i.key}"`;
    }
  }
});

export const WORKFLOWS_LOADED = true;
