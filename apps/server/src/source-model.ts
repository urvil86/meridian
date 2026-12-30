/* A forecast rebuilt from a forecaster's Excel model: the workbook stays attached as the source, the Agent reads it
 * through tools, assumptions are linked to workbook rows (values copied by the server, never retyped by the model),
 * and the forecast is reconciled year by year against the workbook's own revenue line. */
import { z } from 'zod';
import { run, type Model } from '@meridian/engine';
import type { DB } from './db.ts';
import { now } from './db.ts';
import { tool, type AgentTool } from './runtime.ts';
import { loadBook, digest, rowsView, traceCell, rowSeries, parseRef, type Digest, type Output } from './workbook.ts';
import type { FlowOp } from './flow-ops.ts';

export function initSourceModels(db: DB) {
  db.exec(`CREATE TABLE IF NOT EXISTS source_workbooks (
    forecast_id TEXT PRIMARY KEY REFERENCES forecasts(id), org_id TEXT NOT NULL, upload_id TEXT, filename TEXT NOT NULL, path TEXT NOT NULL,
    digest_json TEXT NOT NULL, target_json TEXT, created_by_name TEXT, created_at TEXT NOT NULL)`);
}

export interface Source { forecastId: string; filename: string; path: string; digest: Digest; target: Output | null }
export function sourceOf(db: DB, forecastId: string): Source | null {
  const r = db.prepare('SELECT * FROM source_workbooks WHERE forecast_id = ?').get(forecastId) as { forecast_id: string; filename: string; path: string; digest_json: string; target_json: string | null } | undefined;
  if (!r) return null;
  return { forecastId: r.forecast_id, filename: r.filename, path: r.path, digest: JSON.parse(r.digest_json), target: r.target_json ? JSON.parse(r.target_json) : null };
}
export function saveSource(db: DB, s: { forecastId: string; orgId: string; uploadId: string; filename: string; path: string; digest: Digest; by: string }) {
  db.prepare('INSERT OR REPLACE INTO source_workbooks (forecast_id, org_id, upload_id, filename, path, digest_json, target_json, created_by_name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(s.forecastId, s.orgId, s.uploadId, s.filename, s.path, JSON.stringify(s.digest), s.digest.outputs[0] ? JSON.stringify(s.digest.outputs[0]) : null, s.by, now());
}
export function setTarget(db: DB, forecastId: string, t: Output) { db.prepare('UPDATE source_workbooks SET target_json = ? WHERE forecast_id = ?').run(JSON.stringify(t), forecastId); }

/** Read a workbook for a new forecast: the digest, plus a starting model whose timeline matches the workbook's. */
export async function readSource(buf: Buffer, filename: string) {
  const { bookFromBuffer } = await import('./workbook.ts');
  const book = await bookFromBuffer(buf);
  const d = digest(book, filename);
  if (!d.sheets.some(s => s.timeline)) throw new Error('No sheet has a row of months or years, so the workbook does not look like a forecast model');
  return d;
}

/* ---------------------------------------------------------------- reconciliation */
export interface Reconciliation {
  target: Output; years: { year: number; excel: number; meridian: number; diff: number; pct: number | null }[];
  total: { excel: number; meridian: number; pct: number | null }; maxAbsPct: number | null; worst?: number; within: 'close' | 'near' | 'far' | 'empty'; note?: string;
}
export function reconcile(model: Model, d: Digest, target: Output): Reconciliation {
  const p = parseRef(target.ref);
  const row = p && d.rows.find(r => r.sheet.toLowerCase() === p.sheet.toLowerCase() && r.row === p.r);
  if (!row?.years) return { target, years: [], total: { excel: 0, meridian: 0, pct: null }, maxAbsPct: null, within: 'empty', note: `${target.ref} is not a row with values over time` };
  const res = run(model);
  const key = target.compare === 'gross' ? 'gross' : target.compare === 'volume' ? 'volume' : 'net';
  const mine = new Map(res.annual.map(a => [a.year ?? Number(String(a.label).slice(0, 4)), (a as unknown as Record<string, number>)[key]]));
  const years = row.years.filter(y => mine.has(y.year)).map(y => {
    const excel = (target.agg === 'avg' ? y.avg : target.agg === 'end' ? y.end : y.sum) * target.scale, meridian = mine.get(y.year) || 0;
    return { year: y.year, excel, meridian, diff: meridian - excel, pct: Math.abs(excel) > 1e-9 ? (meridian - excel) / Math.abs(excel) : null };
  });
  const peak = Math.max(0, ...years.map(y => Math.abs(y.excel)));
  // years where the workbook is near zero (before launch) would swamp the percentages
  const material = years.filter(y => Math.abs(y.excel) >= peak * 0.05 && y.pct != null);
  const te = years.reduce((s, y) => s + y.excel, 0), tm = years.reduce((s, y) => s + y.meridian, 0);
  const worstY = material.sort((a, b) => Math.abs(b.pct!) - Math.abs(a.pct!))[0];
  const maxAbsPct = worstY ? Math.abs(worstY.pct!) : null;
  return {
    target, years, total: { excel: te, meridian: tm, pct: te ? (tm - te) / Math.abs(te) : null }, maxAbsPct, ...(worstY ? { worst: worstY.year } : {}),
    within: !years.length || !peak ? 'empty' : maxAbsPct != null && maxAbsPct <= 0.01 ? 'close' : maxAbsPct != null && maxAbsPct <= 0.05 ? 'near' : 'far'
  };
}
const compact = (r: Reconciliation) => ({
  target: `${r.target.ref} "${r.target.label}" (×${r.target.scale}, ${r.target.agg} of months) vs Meridian ${r.target.compare}`,
  verdict: r.within, maxAbsPctMaterialYears: r.maxAbsPct == null ? null : +(r.maxAbsPct * 100).toFixed(2), worstYear: r.worst,
  total: { excel: Math.round(r.total.excel), meridian: Math.round(r.total.meridian), pct: r.total.pct == null ? null : +(r.total.pct * 100).toFixed(2) },
  byYear: r.years.map(y => [y.year, Math.round(y.excel), Math.round(y.meridian), y.pct == null ? null : +(y.pct * 100).toFixed(1)]), byYearColumns: '[year, excel, meridian, diff %]', ...(r.note ? { note: r.note } : {})
});

/* ---------------------------------------------------------------- linking assumptions to rows */
/** Turns each from_workbook op into an update_driver op carrying the row's values month by month. */
export async function expandWorkbookOps(src: Source | null, model: Model, ops: FlowOp[]): Promise<FlowOp[]> {
  if (!ops.some(o => o.op === 'from_workbook')) return ops;
  if (!src) throw new Error('from_workbook: this forecast has no source workbook');
  const book = await loadBook(src.path);
  let start = model.timeline.start, end = model.timeline.end;
  const added = new Map<string, { unit?: string }>();
  const out: FlowOp[] = [];
  ops.forEach((o, i) => {
    if (o.op === 'set_field' && o.key === 'timeline.start' && typeof o.value === 'string') start = o.value;
    if (o.op === 'set_field' && o.key === 'timeline.end' && typeof o.value === 'string') end = o.value;
    if (o.op === 'set_timeline') { const s = o.set as Record<string, unknown> | undefined; if (typeof s?.start === 'string') start = s.start; if (typeof s?.end === 'string') end = s.end; }
    if (o.op === 'add_driver' && o.driver?.id) added.set(String(o.driver.id), { unit: String(o.driver.unit || '') });
    if (o.op !== 'from_workbook') { out.push(o); return; }
    const at = `Step ${i + 1} (from_workbook ${o.id || ''})`;
    if (!o.id || (!model.drivers[o.id] && !added.has(o.id))) throw new Error(`${at}: give id of an existing assumption (add it first with add_driver)`);
    if (!o.ref) throw new Error(`${at}: give ref, e.g. Calculations!185 for a row or 'Scenario Manager'!C13 for one cell`);
    const s = rowSeries(book, o.ref);
    if ('error' in s) throw new Error(`${at}: ${s.error}`);
    const k = typeof o.scale === 'number' && Number.isFinite(o.scale) ? o.scale : 1;
    const source = `Workbook: ${src.filename} · ${o.ref} · ${s.label}${k !== 1 ? ` (×${k})` : ''}`;
    const markets = o.market ? [o.market] : model.markets.map(g => g.id);
    if (s.cell != null) { out.push({ op: 'update_driver', id: o.id, set: { value: Number(s.value) * k, path: null, source } }); return; }
    const months: string[] = []; for (let [y, m] = start.split('-').map(Number); `${y}-${String(m).padStart(2, '0')}` <= end; m === 12 ? (y++, m = 1) : m++) months.push(`${y}-${String(m).padStart(2, '0')}`);
    const keys = Object.keys(s.points).sort(), at0 = (p: string) => {
      const key = s.grain === 'year' ? p.slice(0, 4) : p;
      if (key in s.points) return s.points[key];
      // a blank inside the workbook's timeline is 0 there (a launch bolus that ends, a share before launch); outside it, hold the nearest value
      // a row with one number on it is a constant parked in a timeline column
      if (s.span && keys.length > 1 && key >= s.span[0] && key <= s.span[1]) return 0;
      const before = keys.filter(x => x < key); return s.points[before.length ? before[before.length - 1] : keys[0]];
    };
    const series = months.map(p => +(at0(p) * k).toPrecision(12));
    const prev = (model.drivers[o.id]?.path?.method === 'monthly' ? model.drivers[o.id]!.path!.series : undefined) || {};
    out.push({ op: 'update_driver', id: o.id, set: { value: series[0], path: { method: 'monthly', series: { ...(o.market ? prev : {}), ...Object.fromEntries(markets.map(g => [g, series])) } }, source } });
  });
  return out;
}

/* ---------------------------------------------------------------- coverage: are the workbook's inputs in the forecast? */
export interface InputUse { sheet: string; row: number; label: string; value: string; captured: boolean; usedBy: string[]; via?: string }
/** Every number the workbook's calculations read from another sheet (its inputs and scenario levers), and whether an assumption
 *  in the forecast is linked to it (its source names that sheet and row, or that label). */
export function coverage(d: Digest, model: Model): { total: number; captured: number; inputs: InputUse[] } {
  const sheets = new Set(d.sheets.map(x => x.name.toLowerCase()));
  const found = new Map<string, InputUse>(), users = new Map<string, Set<string>>();
  const TOKEN = /\[([^\[\]›]+?) › ([^\[\]]+?) = ([^\]]*)\]/g;
  for (const r of d.rows) {
    if (!['calc', 'scalar', 'link'].includes(r.kind) || !r.words) continue;
    for (const m of r.words.matchAll(TOKEN)) {
      const sheet = m[1].trim(); if (!sheets.has(sheet.toLowerCase()) || sheet.toLowerCase() === r.sheet.toLowerCase()) continue;
      const value = m[3].trim(); if (!/^-?[\d,.]+%?$/.test(value)) continue; // switches and dates are not assumptions
      const label = m[2].split(' › ')[0].trim();
      const key = (sheet + '|' + label).toLowerCase();
      const row = d.rows.find(x => x.sheet.toLowerCase() === sheet.toLowerCase() && x.label.toLowerCase() === label.toLowerCase())?.row ?? 0;
      const u = found.get(key) || { sheet, row, label, value, captured: false, usedBy: [] };
      if (u.usedBy.length < 4 && !u.usedBy.includes(`${r.sheet}!${r.row}`)) u.usedBy.push(`${r.sheet}!${r.row}`);
      if (!users.has(key)) users.set(key, new Set()); users.get(key)!.add(`${r.sheet}!${r.row}`.toLowerCase());
      found.set(key, u);
    }
  }
  const sources = Object.values(model.drivers).map(x => String(x.source || '').toLowerCase());
  // rows the forecast links directly ("Workbook: file · Calculations!368 · …"): an input those rows read is captured through them
  const linked = new Set(sources.flatMap(src => [...src.matchAll(/· '?([^·!']+?)'?!\$?[a-z]*\$?(\d+) ·/g)].map(m => `${m[1].trim()}!${m[2]}`)));
  // what a row reads, a few steps up: same-sheet rows by their label, other sheets by sheet and label
  const rowOf = new Map(d.rows.map(r => [`${r.sheet}|${r.label}`.toLowerCase(), `${r.sheet}!${r.row}`.toLowerCase()]));
  const wordsOf = new Map(d.rows.filter(r => r.words).map(r => [`${r.sheet}!${r.row}`.toLowerCase(), { sheet: r.sheet, words: r.words! }]));
  const memo = new Map<string, Set<string>>();
  const upstream = (ref: string): Set<string> => {
    const hit = memo.get(ref); if (hit) return hit;
    const out = new Set<string>(); memo.set(ref, out);
    let frontier = [ref];
    for (let depth = 0; depth < 6 && frontier.length; depth++) {
      const next: string[] = [];
      for (const f of frontier) {
        const w = wordsOf.get(f); if (!w) continue;
        for (const m of w.words.matchAll(/\[([^\[\]]+?)\]/g)) {
          const t = m[1].replace(/ = .*$/, '').replace(/ \((previous month|[A-Z]+:[A-Z]+)\)$/, '');
          const parts = t.split(' › ');
          const key = (sheets.has(parts[0].trim().toLowerCase()) && parts.length > 1 ? `${parts[0].trim()}|${parts[1].trim()}` : `${w.sheet}|${parts[0].trim()}`).toLowerCase();
          const r = rowOf.get(key); if (r && !out.has(r)) { out.add(r); next.push(r); }
        }
      }
      frontier = next;
    }
    return out;
  };
  const inputs = [...found.values()].map(u => {
    const lbl = u.label.toLowerCase().split(' · ')[0], sh = u.sheet.toLowerCase();
    const rowRef = u.row ? new RegExp(`${sh.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}'?!\\$?[a-z]*\\$?${u.row}\\b`) : null;
    const direct = sources.some(src => (rowRef && rowRef.test(src)) || (lbl.length > 6 && src.includes(lbl)));
    const via = direct ? undefined : [...linked].find(x => upstream(x).has(`${u.sheet}!${u.row}`.toLowerCase()));
    return { ...u, captured: direct || !!via, ...(via ? { via: u.usedBy.find(x => x.toLowerCase() === via) || via } : {}) };
  }).sort((a, b) => a.sheet.localeCompare(b.sheet) || a.row - b.row);
  return { total: inputs.length, captured: inputs.filter(i => i.captured).length, inputs };
}

/* ---------------------------------------------------------------- the Agent's view of the workbook */
export function workbookTools(db: DB, forecastId: string, model: Model): AgentTool[] {
  const src = sourceOf(db, forecastId); if (!src) return [];
  const d = src.digest;
  return [
    tool('workbook_coverage', 'Which of the workbook\'s inputs (numbers its calculations read from other sheets, e.g. an Inputs or Scenario Manager sheet) are already linked to an assumption in the forecast, and which are not. Check it before you propose a flow and again after: every input should be captured, or the rationale should say why not.',
      z.object({}), () => { const c = coverage(d, model); return { captured: c.captured, total: c.total, missing: c.inputs.filter(i => !i.captured).slice(0, 60).map(i => ({ ref: i.row ? `${i.sheet}!${i.row}` : i.sheet, label: i.label, value: i.value, usedBy: i.usedBy })) }; }),
    tool('workbook_overview', `The Excel model this forecast is rebuilt from (${src.filename}): sheets with their timelines, the notes sheets (user guide, drawn flow, assumption log) as text, section headings of each calculation sheet, the candidate revenue lines and the reconciliation target. Start here.`,
      z.object({}), () => ({
        filename: d.filename, timeline: d.start ? `${d.start} to ${d.end} by ${d.grain}` : null,
        sheets: d.sheets.map(s => ({ name: s.name, hidden: s.hidden || undefined, formulas: s.formulas, timeline: s.timeline ? `${s.timeline.periods[0]}…${s.timeline.periods[s.timeline.periods.length - 1]} (${s.timeline.grain}, header row ${s.timeline.row})` : undefined, notes: s.text ? s.text.slice(0, 700) + (s.text.length > 700 ? ' …(workbook_text for all)' : '') : undefined })),
        sections: Object.fromEntries(d.sheets.filter(s => s.timeline).map(s => [s.name, d.rows.filter(r => r.sheet === s.name && r.kind === 'header').map(r => `${r.row}: ${r.label}`).slice(0, 40)])),
        revenueLines: d.outputs.map(o => ({ ref: o.ref, label: o.label, scale: o.scale, compare: o.compare })),
        reconcileTarget: src.target ? `${src.target.ref} "${src.target.label}"` : null,
        howTo: 'Read rows with workbook_rows (by sheet and row range, or by search), follow a cell with workbook_cell. Link assumptions to rows with the from_workbook op. Check the result with workbook_reconcile.'
      })),
    tool('workbook_text', 'The full text of a notes sheet (user guide, forecast flow diagram, assumption log, version control).', z.object({ sheet: z.string() }), i => {
      const s = d.sheets.find(x => x.name.toLowerCase() === i.sheet.toLowerCase()); return s ? { sheet: s.name, text: s.text || '(this sheet holds numbers, not notes: use workbook_rows)' } : { error: `No sheet "${i.sheet}"; sheets: ${d.sheets.map(x => x.name).join(', ')}` };
    }),
    tool('workbook_rows', 'Rows of the workbook: label, kind (input = typed numbers, calc = formula, link = copies another sheet, scalar = one value, table = settings cells), the formula in words, and sample values by year. Filter by sheet and row range, or search labels and formulas. years=true gives every year (sum of months, average, last month).',
      z.object({ sheet: z.string().optional(), search: z.string().optional(), from: z.number().int().optional(), to: z.number().int().optional(), years: z.boolean().optional(), limit: z.number().int().optional() }),
      i => rowsView(d, i)),
    tool('workbook_cell', 'One cell: its value, formula, the formula in words, and the cells it reads from (depth 0–3). Use it to understand exactly how a row is calculated, e.g. Calculations!F205.',
      z.object({ ref: z.string(), depth: z.number().int().optional() }), async i => traceCell(await loadBook(src.path), i.ref, i.depth ?? 2)),
    tool('workbook_reconcile', 'Compare this forecast (as saved) with the workbook\'s revenue line, year by year. Optionally change the target row: ref (Sheet!row), scale (1e6 when the row is in millions), agg (sum of months for sales), compare (net, gross or volume); save=true keeps it as the target everyone sees.',
      z.object({ ref: z.string().optional(), scale: z.number().optional(), agg: z.enum(['sum', 'avg', 'end']).optional(), compare: z.enum(['net', 'gross', 'volume']).optional(), save: z.boolean().optional() }), i => {
        const base = src.target || d.outputs[0];
        if (!base && !i.ref) return { error: 'No revenue line found; give ref' };
        const p = i.ref ? parseRef(i.ref) : null; if (i.ref && !p) return { error: 'ref must look like Calculations!384' };
        const row = p ? d.rows.find(r => r.sheet.toLowerCase() === p.sheet.toLowerCase() && r.row === p.r) : null;
        const t: Output = { ...(base || { why: '' } as Output), ...(i.ref ? { ref: i.ref, label: row?.label || i.ref } : {}), ...(i.scale != null ? { scale: i.scale } : {}), ...(i.agg ? { agg: i.agg } : {}), ...(i.compare ? { compare: i.compare } : {}) } as Output;
        if (t.scale == null) t.scale = 1; if (!t.agg) t.agg = 'sum'; if (!t.compare) t.compare = 'net';
        if (i.save) setTarget(db, forecastId, t);
        return compact(reconcile(model, d, t));
      })
  ];
}
/** For preview_flow_change: the variance the proposed model would have. */
export function reconcileBrief(db: DB, forecastId: string, model: Model) {
  const src = sourceOf(db, forecastId); const t = src?.target || src?.digest.outputs[0];
  if (!src || !t) return undefined;
  const c = compact(reconcile(model, src.digest, t));
  // only the years with revenue on either side, so the Agent can see where the gap sits
  return { ...c, byYear: c.byYear.filter(y => y[1] || y[2]) };
}

/** What the Agent is told when a forecast is being rebuilt from a workbook. */
export function sourceBrief(db: DB, forecastId: string): string {
  const src = sourceOf(db, forecastId); if (!src) return '';
  const d = src.digest, t = src.target || d.outputs[0];
  return `\n\nThis forecast is being rebuilt from the forecaster's Excel model "${src.filename}" (${d.sheets.length} sheets; timeline ${d.start}…${d.end} by ${d.grain}). The workbook is the primary source: institutional context next, analogs and your own knowledge only for what the workbook does not say.
How to rebuild it:
- Read it first: workbook_overview, then workbook_text for the notes sheets (a drawn forecast flow or user guide tells you the intended funnel), then workbook_rows on the calculation sheet section by section. Use workbook_cell to see exactly how a line is computed.
- Mirror the workbook's logic as Meridian blocks: the same gates in the same order with the same names. Choose block types from the formulas: multiply for rate gates (diagnosed, tested, eligible, share × uptake), persistence for duration of therapy, a persistence block with measure 'flow' whose survival curve is the workbook's dosing calendar (doses in month 1, 2, 3… of therapy × compliance) for loading and maintenance doses (not one flat doses-per-month average: that misplaces the loading doses), round: true on the block where the workbook ROUNDs (e.g. whole new patients), split for channel or 340B mixes, delay for treatment delays. Where Meridian cannot express a formula exactly, approximate it and say so in the rationale.
- Never type a number that is in the workbook. Add the assumption with add_driver (id, label, unit, value 0 is fine), then link it with {op:"from_workbook", id, ref:"Sheet!row" or "Sheet!C13", scale?} in the same proposal: the server copies the row month by month and records the cell as the source. Use scale for unit changes (e.g. 1e6 for $Mn, 1e-5 for per-100,000 rates if the block needs a fraction, 1/12 for annual rates applied monthly).
- Cover every market the workbook models (one calculation sheet per market, or a column per market): Setup lists them all, and each assumption is linked per market with from_workbook {market}. Never drop a market silently.
- Every input the workbook's calculations read (its Inputs / Scenario Manager cells: births, rates, coverage, peak and years to peak, entry dates, prices, discounts, dosing, revenue timing) must become a Meridian assumption the forecaster can edit, linked to its cell. Rebuild the calculation from those inputs with blocks and paths (a ramp from a season-1 value to a peak over N years is a path {method:'target'}). Link a calculated row instead only where Meridian cannot express its formula (IF/OFFSET logic, actualisation), and say so in the rationale.
- Use workbook_coverage before and after drafting: every input captured, or listed in the rationale with the reason. Base/Upside/Downside columns become scenarios in the Scenarios step.
- Reconcile: the target is ${t ? `${t.ref} "${t.label}" (×${t.scale}) against Meridian ${t.compare}` : 'not set (pick one with workbook_reconcile)'}. preview_flow_change reports the variance a change would give; aim for each year within 1%. Use at most 6 previews: then propose the best version with propose_flow_change and explain what is left in the rationale. If the target is the wrong line, change it with workbook_reconcile(save:true) and say why. Explain any remaining gap by step in the rationale, not the reply.`;
}
