import type { Factor, FlowNode, Model } from './types.ts';
import { walkNodes } from './run.ts';
import { absMonth, isDateStr, pick } from './util.ts';

export interface Issue { level: 'error' | 'warning'; where: string; message: string }

/** Structural validation: every reference resolves, ids are unique, dates parse, rates sit in [0, 1]. Run before saving. */
export function validateModel(model: Model): Issue[] {
  const out: Issue[] = [];
  const err = (where: string, message: string) => out.push({ level: 'error', where, message });
  const warn = (where: string, message: string) => out.push({ level: 'warning', where, message });
  try { if (absMonth(model.timeline.end) < absMonth(model.timeline.start)) err('timeline', 'Timeline ends before it starts'); }
  catch { err('timeline', 'Timeline start and end must be YYYY-MM'); }
  if (absMonth(model.timeline.end) - absMonth(model.timeline.start) > 12 * 40) err('timeline', 'Horizon longer than 40 years');
  const ysm = model.timeline.yearStartMonth || 1; if (ysm < 1 || ysm > 12) err('timeline', 'Year start month must be 1–12');
  if (!model.markets.length) err('markets', 'Add at least one market');
  const dupe = (ids: string[], what: string) => { const s = new Set<string>(); for (const id of ids) { if (s.has(id)) err(what, `Duplicate id "${id}"`); s.add(id); } };
  dupe(model.markets.map(m => m.id), 'markets');
  dupe(model.events.map(e => e.id), 'events');
  dupe(model.scenarios.map(s => s.id), 'scenarios');
  if (!model.scenarios.length) err('scenarios', 'At least one scenario (Base) is required');
  const mk = model.markets.map(m => m.id);

  for (const [id, d] of Object.entries(model.drivers)) {
    if (d.id !== id) err(`driver ${id}`, `Driver key and id differ ("${d.id}")`);
    for (const g of mk) {
      const v = pick(d.value, g);
      if (d.kind === 'date') { if (v != null && v !== '' && !isDateStr(v) && typeof v !== 'number') err(`driver ${id}`, `${g}: "${v}" is not a YYYY-MM date`); continue; }
      if (v == null || v === '') { if (d.status !== 'needs') warn(`driver ${id}`, `${d.label}: no value for ${g} (treated as 0)`); continue; }
      if (typeof v !== 'number' || !Number.isFinite(v)) { err(`driver ${id}`, `${d.label}: ${g} value must be a number`); continue; }
      if (d.kind === 'rate' && (v < 0 || v > 1)) err(`driver ${id}`, `${d.label}: ${g} rate ${v} is outside 0–1`);
    }
  }
  // a required input left blank (e.g. a block that was just added): blocks saving with a plain-English message
  const req = (where: string, id: string | undefined, what: string, kind?: 'date') => { if (!id) err(where, `Choose ${what}`); else need(where, id, kind); };
  const need = (where: string, id: string | undefined, kind?: 'date') => {
    if (!id) return;
    const d = model.drivers[id];
    if (!d) { err(where, `References unknown driver "${id}"`); return; }
    if (kind === 'date' && d.kind !== 'date') err(where, `"${id}" must be a date driver`);
    if (!kind && d.kind === 'date') err(where, `"${id}" is a date; a number is needed`);
  };
  const needF = (where: string, fs: Factor[] | undefined) => (fs || []).forEach(f => {
    need(where, f.driver);
    if (f.uptake) { need(where, f.uptake.launch, 'date'); need(where, f.uptake.t2p); }
    if (f.ramp) { need(where, f.ramp.launch, 'date'); need(where, f.ramp.from); if (typeof f.ramp.months === 'string') need(where, f.ramp.months); }
  });
  const nodeIds = new Set<string>();
  if (!model.flow.roots.length) err('flow', 'The flow has no starting population');
  walkNodes(model, (n: FlowNode, parent) => {
    const w = `node ${n.id}`;
    if (nodeIds.has(n.id)) err(w, `Duplicate node id "${n.id}"`); nodeIds.add(n.id);
    if (!parent && n.type !== 'population') warn(w, `"${n.label}" starts the flow but is not a population`);
    if (parent && parent.type !== 'split' && n.shareDriver) warn(w, `"${n.label}" has a split share but its parent is not a split`);
    need(w, n.shareDriver);
    switch (n.type) {
      case 'population': req(w, n.driver, `the size driver for "${n.label}"`); if (n.shape && n.shape.length !== 12) err(w, 'Monthly shape needs 12 weights'); break;
      case 'multiply': needF(w, n.factors); break;
      case 'persistence': if (!n.duration && !(n.survival && n.survival.length)) err(w, 'Give a median duration or a survival curve'); need(w, n.duration); break;
      case 'depletion': req(w, n.launch, `a launch date for "${n.label}"`, 'date'); need(w, n.inflowRate); needF(w, n.hazard); needF(w, n.share); needF(w, n.capacity); break;
      case 'coverageGap':
        req(w, n.launch, `a launch date for "${n.label}"`, 'date'); needF(w, n.ceiling); req(w, n.exitRate, `the exit rate for "${n.label}"`); need(w, n.entryRate); needF(w, n.entryFactors); req(w, n.capture, `the capture rate for "${n.label}"`); need(w, n.firstSeasonCapture); need(w, n.initialCoverage);
        if (n.recommendation) { need(w, n.recommendation.start, 'date'); need(w, n.recommendation.full, 'date'); need(w, n.recommendation.partial); }
        if (!n.phase || n.phase.length !== 12) err(w, 'Season phasing needs 12 weights');
        break;
      case 'schedule': n.variants.forEach(v => { need(w, v.share); v.doses.forEach(d => { need(w, d.retention); need(w, d.eligibility); }); }); need(w, n.lateShare); break;
      case 'delay': if (typeof n.months === 'string') need(w, n.months); break;
    }
    if (n.type === 'split' && !(n.children && n.children.length)) warn(w, 'Split has no branches');
    if (n.revenue) {
      need(w, n.revenue.price); need(w, n.revenue.gtn); (n.revenue.gtnItems || []).forEach(id => need(w, id)); need(w, n.revenue.escalation); need(w, n.revenue.escalationLaunch, 'date');
      if (n.children && n.children.length) warn(w, 'Revenue terms only apply at the end of the flow');
    }
    if (n.ptrs != null && (n.ptrs < 0 || n.ptrs > 1)) err(w, 'Probability of success must be 0–1');
    const ch = n.revenue?.channel || n.channel;
    if (ch && !model.channels.some(c => c.id === ch)) err(w, `Unknown channel "${ch}"`);
  });
  for (const e of model.events) {
    const w = `event ${e.id}`;
    try { absMonth(e.date); } catch { err(w, `Bad date "${e.date}"`); }
    if (e.effect === 'stockShock') { if (!e.nodes || !e.nodes.length) err(w, 'A stock shock needs the nodes it hits'); (e.nodes || []).forEach(id => { if (!nodeIds.has(id)) err(w, `Unknown node "${id}"`); }); }
    else if (e.target.driver) need(w, e.target.driver);
    else if (e.target.tag) { if (!Object.values(model.drivers).some(d => d.tags && d.tags.includes(e.target.tag!))) warn(w, `No driver carries the tag "${e.target.tag}"`); }
    else err(w, 'Event needs a target driver or tag');
    (e.markets || []).forEach(g => { if (!mk.includes(g)) err(w, `Unknown market "${g}"`); });
  }
  for (const s of model.scenarios) {
    for (const id of Object.keys(s.multipliers || {})) need(`scenario ${s.id}`, id);
    for (const id of Object.keys(s.overrides || {})) if (!model.drivers[id]) err(`scenario ${s.id}`, `Override for unknown driver "${id}"`);
  }
  const probs = model.scenarios.map(s => s.probability || 0), ps = probs.reduce((a, b) => a + b, 0);
  if (ps > 0 && Math.abs(ps - 1) > 0.001) warn('scenarios', `Scenario probabilities add to ${(ps * 100).toFixed(0)}%, not 100%`);
  if (model.supply && model.supply.enabled) {
    needF('supply', model.supply.capacity); need('supply', model.supply.inventoryWeeks); need('supply', model.supply.returnsRate); need('supply', model.supply.returnsCredit);
  }
  model.uncertain.forEach(id => { if (!model.drivers[id]) err('uncertainty', `Unknown driver "${id}"`); });
  if (model.actuals) {
    try { absMonth(model.actuals.boundary); } catch { err('actuals', 'Actuals boundary must be YYYY-MM'); }
    for (const id of Object.keys(model.actuals.nodes || {})) if (!nodeIds.has(id)) err('actuals', `Actuals for unknown node "${id}"`);
  }
  for (const a of model.adjustments || []) {
    const w = 'adjustments';
    if (!nodeIds.has(a.node)) err(w, `Adjustment on unknown step "${a.node}"`);
    if (!mk.includes(a.market)) err(w, `Adjustment for unknown market "${a.market}"`);
    if (!/^\d{4}(-\d{2})?$/.test(a.period)) err(w, `Adjustment period "${a.period}" must be YYYY or YYYY-MM`);
    if (!Number.isFinite(a.value)) err(w, `Adjustment on "${a.node}" needs a number`);
  }
  return out;
}

/** Edit-time guardrails: plausibility warnings an analyst should see before accepting a value. */
export function plausibility(model: Model, driverId: string, market: string, before?: number | null): string[] {
  const d = model.drivers[driverId]; if (!d) return [];
  const v = pick(d.value, market); if (typeof v !== 'number') return [];
  const tags = d.tags || [], out: string[] = [];
  if (tags.includes('share') && v > 0.6) out.push(`A ${(v * 100).toFixed(0)}% peak share is rare unless the brand is first and alone in its class.`);
  if (tags.includes('t2p') && (v < 1 || v > 10)) out.push(`${v} years to peak is outside the usual 1–10 year range.`);
  if (tags.includes('gtn') && v > 0.75) out.push(`A ${(v * 100).toFixed(0)}% gross-to-net discount is beyond what most brands carry.`);
  if (d.kind === 'rate' && v > 0.97 && /epi|funnel|population/i.test(d.group || '')) out.push(`${(v * 100).toFixed(0)}% passes almost everyone through this step; it may duplicate another step.`);
  if (d.unit === 'millions' && d.path && d.path.method === 'growth' && Math.abs(Number(pick(d.path.growth, market)) || 0) > 0.03) out.push('Population growth above 3% a year is well beyond census projections.');
  if (before != null && before > 0 && Math.abs(v / before - 1) > 0.5) out.push(`That is a ${(Math.abs(v / before - 1) * 100).toFixed(0)}% ${v > before ? 'increase' : 'cut'} in one edit; add a source if it is a correction.`);
  return out;
}
