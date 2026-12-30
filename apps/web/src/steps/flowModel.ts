/* Pure helpers behind the forecast flow page: creating assumptions for a step, the "next best step" coach, and the edits the
 * grid makes (driver cells and documented adjustments). Each takes a draft model and changes it in place. */
import { nodeDrivers, priced, gtnIds, walkNodes, pathAt, pick, timelineOf, periodsOf, type Adjustment, type Driver, type ForecastEvent, type FlowNode, type Model } from '@meridian/engine';
import * as F from './flowOps';

/* ------------------------------------------------------------------------------------------- assumptions */
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 24) || 'a';
export function driverId(m: Model, base: string) { let id = slug(base), i = 1; while (m.drivers[id]) id = `${slug(base)}_${++i}`; return id; }
export interface DriverSpec { label: string; unit: Driver['unit']; group?: string; tags?: string[]; value?: Driver['value']; source?: string }
/** A new assumption with no value yet (status "Needs a value"), or with the value given. Returns its id. */
export function addDriver(m: Model, s: DriverSpec): string {
  const id = driverId(m, s.label);
  const empty = Object.fromEntries(m.markets.map(g => [g.id, null]));
  m.drivers[id] = { id, label: s.label, unit: s.unit, kind: s.unit === 'pct' ? 'rate' : s.unit === 'date' ? 'date' : 'value', group: s.group, tags: s.tags,
    value: s.value === undefined ? (m.markets.length === 1 ? null : empty) as never : s.value, status: s.value === undefined ? 'needs' : 'draft', confidence: 'low', source: s.source };
  if (s.group && !(m.groups || []).includes(s.group)) m.groups = [...(m.groups || []), s.group];
  return id;
}
/** The launch date and years-to-peak assumptions an uptake curve needs, reusing tagged ones when they exist. */
export function launchAndPeak(m: Model): { launch: string; t2p: string } {
  const find = (tag: string, kind?: 'date') => Object.values(m.drivers).find(d => (d.tags || []).includes(tag) && (!kind || d.kind === 'date'))?.id;
  const launch = find('launch', 'date') || addDriver(m, { label: 'Launch date', unit: 'date', group: 'Share & uptake', tags: ['launch'] });
  const t2p = find('t2p') || addDriver(m, { label: 'Years to peak share', unit: 'years', group: 'Share & uptake', tags: ['t2p'] });
  return { launch, t2p };
}
export const missingIn = (d: Driver, g: string) => d.kind !== 'date' && pick(d.value as never, g) == null;
export const isMissing = (d: Driver | undefined, markets: string[]) => !!d && markets.some(g => (d.kind === 'date' ? false : pick(d.value as never, g) == null));

/** Drivers behind a revenue line (price, gross-to-net, inventory). */
export function revenueDrivers(m: Model, row: string): string[] {
  const out = new Set<string>(), leaves = priced(m);
  if (row === '@gross') leaves.forEach(l => [l.revenue!.price, l.revenue!.escalation, l.revenue!.escalationLaunch].forEach(x => x && out.add(x)));
  if (row === '@gtn') leaves.forEach(l => gtnIds(l).forEach(x => out.add(x)));
  if (row === '@exf' && m.supply) [m.supply.inventoryWeeks, m.supply.returnsRate, m.supply.returnsCredit].forEach(x => x && out.add(x));
  return [...out];
}

/** The gross-to-net line items the practitioner guide lists, offered when breaking a single rate into its parts. */
export const GTN_ITEMS = ['Commercial rebates', 'Medicaid rebates', 'Part D / IRA manufacturer discount', 'Chargebacks & 340B', 'Copay assistance', 'Distribution service fees', 'Prompt-pay discount', 'Product returns', 'Other deductions'];

/* ------------------------------------------------------------------------------------------- the coach */
export interface Gate { key: string; title: string; why: string; driver: DriverSpec; test: (n: FlowNode, m: Model) => boolean }
const words = (n: FlowNode, m: Model) => [n.label, ...nodeDrivers(n).map(id => m.drivers[id]?.label || '')].join(' ');
const usesShare = (n: FlowNode, m: Model) => (n.type === 'multiply' && n.factors.some(f => f.uptake || (m.drivers[f.driver]?.tags || []).includes('share'))) || /\bshare\b|uptake|on brand|brand patients/i.test(n.label);
/** What kind of product the forecast is for, from Setup (archetype, therapy area, indication): the funnel steps differ. */
export type ModelKind = 'vaccine' | 'acute' | 'chronic';
export function modelKind(m: Model): ModelKind {
  const t = [m.meta.archetype, m.meta.therapyArea, m.meta.indication, m.meta.moa].map(x => String(x || '')).join(' ');
  if (/vaccin|immunis|immuniz|prophyla|prevention of|\bprevent/i.test(t)) return 'vaccine';
  if (/acute|one.?time|single.?(dose|course)|course of|incident cohort|gene therapy|antibiotic|antiviral treatment/i.test(t)) return 'acute';
  return 'chronic';
}
const share: Gate = { key: 'share', title: 'Patients on the brand', why: 'Brand share of the addressable pool follows an analog-anchored uptake curve to a peak. Peak share and time to peak are usually the widest bars in the tornado.',
  driver: { label: 'Peak brand share', unit: 'pct', group: 'Share & uptake', tags: ['share'] }, test: (n, m) => usesShare(n, m) };
const units = (why: string, label: string): Gate => ({ key: 'units', title: 'Units (doses)', why, driver: { label, unit: 'number', group: 'Dosing & volume' },
  test: (n, m) => n.type === 'schedule' || /dose|vial|units?\b|pack|tablet|volume|infusion|injection|script|trx|syringe/i.test(words(n, m)) });
/** The canonical funnel for the kind of product, in order (guide A2): each gate one explicit, sourced rate. */
export function gatesFor(m: Model): Gate[] {
  const kind = modelKind(m);
  if (kind === 'vaccine') return [
    { key: 'eligible', title: 'Recommended / eligible population', why: 'Immunisation forecasts start from the cohort the recommendation covers (age band, season, risk group). Changes to ACIP/JCVI or label scope move this step first.',
      driver: { label: 'Share of cohort recommended', unit: 'pct', group: 'Eligibility & coverage' }, test: (n, m) => /eligib|recommend|high.?risk|in.?season|born during|cohort|catch.?up|age/i.test(words(n, m)) && !usesShare(n, m) },
    { key: 'coverage', title: 'Immunised (coverage)', why: 'Coverage of the eligible cohort is set by recommendation strength, access, seasonality and hesitancy; benchmark it on comparable immunisation programmes.',
      driver: { label: 'Immunisation coverage', unit: 'pct', group: 'Eligibility & coverage' }, test: (n, m) => !usesShare(n, m) && /immuni|vaccinat|coverage|protected|uptake of|administered/i.test(words(n, m)) },
    share,
    units('Immunised people become doses through the schedule (doses per course, weight bands, second-season doses). Mismatched dose counts are a common source of error.', 'Doses per person immunised')];
  const diagnosis: Gate = { key: 'diagnosis', title: 'Diagnosed patients', why: 'Not everyone with the condition is diagnosed. The diagnosis rate can be a large uncertainty, especially where testing is limited, and it often improves as awareness and testing spread.',
    driver: { label: 'Diagnosis rate', unit: 'pct', group: 'Diagnosis & treatment' }, test: (n, m) => /diagnos|tested|identified|confirmed/i.test(words(n, m)) };
  const treated: Gate = { key: 'treated', title: 'Treated with drug therapy', why: 'Not every diagnosed patient gets drug therapy (watchful waiting, surgery, lifestyle). This sets the pool your class competes for.',
    driver: { label: 'Drug-treated rate', unit: 'pct', group: 'Diagnosis & treatment' }, test: (n, m) => !usesShare(n, m) && /treat|eligib|addressable|drug.?class|managed|dmt|line|candidate/i.test(words(n, m)) };
  if (kind === 'acute') return [diagnosis, treated, share,
    units('Treated patients become volume through the course: doses per course and courses per patient. Most forecast misses that reach finance are made in this conversion.', 'Units per course')];
  return [diagnosis, treated, share,
    { key: 'persist', title: 'Persistent and compliant', why: 'For a chronic therapy, persistence sets how many patients stay on treatment and compliance sets how much each one takes. Model them separately: they behave very differently.',
      driver: { label: 'Compliance', unit: 'pct', group: 'Dosing & volume' }, test: (n, m) => n.type === 'persistence' || /persist|complian|adheren|on therapy|retention|discontinu/i.test(words(n, m)) },
    units('Patients become volume through dose, schedule and unit strength from the TPP. Most forecast misses that reach finance are made in this conversion.', 'Units per patient per month')];
}
export interface Tip { id: string; title: string; why: string; act?: { label: string; run: (m: Model) => string | null }; select?: string; ask: string; level: 'next' | 'gap' | 'polish' }

/** The main chain of the first stream: the steps a single patient journey runs through before any split. */
function mainChain(m: Model): FlowNode[] { const out: FlowNode[] = []; let n: FlowNode | undefined = m.flow.roots[0]; while (n) { out.push(n); n = n.children && n.children.length === 1 ? n.children[0] : undefined; } return out; }

/** What to do next to make the forecast complete and defensible, most important first. Deterministic: no model call. */
export function coach(m: Model, product: string): Tip[] {
  const tips: Tip[] = [], mk = m.markets.map(g => g.id);
  const ask = (s: string) => `${s} Use our institutional context and any uploaded forecast model first, then analogs; label anything that comes only from your own knowledge. Propose it as a reviewable change.`;
  if (!m.flow.roots.length) {
    tips.push({ id: 'start', level: 'next', title: 'Start the funnel with a population', why: 'Every forecast starts from the people who have the condition: a prevalent pool for chronic therapy, an incident flow for courses or one-time treatments.',
      act: { label: 'Add a population', run: mm => { const id = F.addStream(mm); const n = F.locate(mm, id)!.node as FlowNode & { driver: string }; n.driver = addDriver(mm, { label: 'Patients with the condition', unit: 'count', group: 'Epidemiology' }); n.label = 'Patients with the condition'; n.stage = 'Epidemiology'; return id; } },
      ask: ask(`Draft the complete forecast flow for ${product}, from epidemiology to net revenue.`) });
    return tips;
  }
  const all: FlowNode[] = []; walkNodes(m, n => all.push(n));
  const GATES = gatesFor(m), chain = mainChain(m), found = GATES.map(g => all.find(n => g.test(n, m)) || null);
  const leaf = chain[chain.length - 1];
  GATES.forEach((g, i) => {
    if (found[i]) return;
    // insert after the nearest earlier gate on the chain, else after the population
    let anchor: FlowNode = chain[0];
    for (let j = i - 1; j >= 0; j--) if (found[j]) { anchor = found[j]!; break; }
    if (g.key === 'units' && leaf && !found.slice(0, i).some(Boolean)) anchor = leaf;
    tips.push({ id: 'gate-' + g.key, level: 'next', title: `Add "${g.title}"`, why: g.why, ask: ask(`Add the "${g.title}" step to the flow of ${product} after "${anchor.label}", with its assumption by market.`),
      act: { label: 'Add this step', run: mm => {
        const nid = F.insertBelow(mm, anchor.id, 'multiply'); if (!nid) return null;
        const n = F.locate(mm, nid)!.node as FlowNode & { factors: { driver: string; uptake?: { launch: string; t2p: string; curve?: 's' } }[] };
        n.label = g.title;
        const d = addDriver(mm, g.driver);
        n.factors = [g.key === 'share' ? { driver: d, uptake: { ...launchAndPeak(mm), curve: 's' } } : { driver: d }];
        if (g.key === 'units') n.measure = 'flow';
        return nid;
      } } });
  });
  const leaves = priced(m), ends: FlowNode[] = []; walkNodes(m, n => { if (!(n.children && n.children.length)) ends.push(n); });
  if (!leaves.length) tips.push({ id: 'price', level: 'next', title: 'Price the volume', why: 'Gross sales are units × list price (WAC in the US). Price is set per unit, so the end of the flow must count units.',
    act: { label: 'Add a price', run: mm => { const id = addDriver(mm, { label: 'Price per unit (WAC)', unit: 'currency', group: 'Price & GtN', tags: ['price'] }); const es: FlowNode[] = []; walkNodes(mm, n => { if (!(n.children && n.children.length) && !n.countVolume) es.push(n); }); es.forEach(n => { n.revenue = { price: id }; }); return '@gross'; } },
    ask: ask(`Set the price per unit for ${product} by market, with the list price basis (e.g. WAC) and any yearly price change.`) });
  else if (!leaves.some(l => gtnIds(l).length)) tips.push({ id: 'gtn', level: 'next', title: 'Add gross-to-net', why: 'Net sales are gross less rebates, chargebacks, discounts, copay support and returns. Pre-launch a single analog-anchored rate is more honest than a falsely precise build-up.',
    act: { label: 'Add a gross-to-net rate', run: mm => { const id = addDriver(mm, { label: 'Gross-to-net', unit: 'pct', group: 'Price & GtN', tags: ['gtn'] }); priced(mm).forEach(l => { l.revenue!.gtn = id; }); return '@gtn'; } },
    ask: ask(`Set gross-to-net for ${product} by market, as one rate or as line items if the payer mix justifies it.`) });
  const unpricedEnds = ends.filter(n => !n.revenue && !n.countVolume);
  if (leaves.length && unpricedEnds.length) tips.push({ id: 'unpriced', level: 'gap', title: `${unpricedEnds.length} end${unpricedEnds.length > 1 ? 's' : ''} of the flow ${unpricedEnds.length > 1 ? 'have' : 'has'} no price`, why: `"${unpricedEnds[0].label}" is counted nowhere: give it a price or mark it as volume only.`, select: unpricedEnds[0].id, ask: ask(`Price "${unpricedEnds[0].label}" in ${product}.`) });
  // values
  const used = new Set<string>(); walkNodes(m, n => nodeDrivers(n).forEach(x => used.add(x))); ['@gross', '@gtn', '@exf'].forEach(r => revenueDrivers(m, r).forEach(x => used.add(x)));
  const missing = [...used].filter(id => isMissing(m.drivers[id], mk));
  if (missing.length) {
    const first = missing[0], at = all.find(n => nodeDrivers(n).includes(first))?.id || (revenueDrivers(m, '@gross').includes(first) ? '@gross' : revenueDrivers(m, '@gtn').includes(first) ? '@gtn' : '@exf');
    tips.push({ id: 'missing', level: 'gap', title: `${missing.length} assumption${missing.length > 1 ? 's have' : ' has'} no value`, why: `Starting with "${m.drivers[first].label}". Missing values count as zero, so the steps below them are empty.`, select: at,
      ask: ask(`Fill the assumptions in ${product} that have no value yet (${missing.slice(0, 6).map(x => m.drivers[x].label).join(', ')}), by market, with sources.`) });
  }
  const unsourced = [...used].filter(id => m.drivers[id] && m.drivers[id].kind !== 'date' && !m.drivers[id].source);
  if (unsourced.length) tips.push({ id: 'source', level: 'polish', title: `${unsourced.length} assumption${unsourced.length > 1 ? 's' : ''} without a source`, why: 'Every rate in the funnel should name where it came from (literature, claims, registry, analog, TPP), so that a challenged number can be traced.',
    select: all.find(n => nodeDrivers(n).includes(unsourced[0]))?.id, ask: ask(`Find and record sources for the unsourced assumptions in ${product}: ${unsourced.slice(0, 8).map(x => m.drivers[x].label).join(', ')}.`) });
  const noReason = (m.adjustments || []).filter(a => !a.reason?.trim()).length;
  if (noReason) tips.push({ id: 'adj', level: 'gap', title: `${noReason} manual adjustment${noReason > 1 ? 's' : ''} without a reason`, why: 'Hand edits to calculated steps are legitimate, but they must be visible, attributed and revisited, or they become invisible fudge factors.', select: '@grid', ask: ask(`Review the manual adjustments in ${product}: for each, say whether a driver change would explain it better.`) });
  const live = /market|in.?line|launch|commercial/i.test(String(m.meta.lifecycle || ''));
  if (leaves.length && live && leaves.every(l => gtnIds(l).length === 1)) tips.push({ id: 'gtn-items', level: 'polish', title: 'Break gross-to-net into line items', why: 'Once contracts and claims exist, line items (rebates, Medicaid, chargebacks and 340B, copay) each move on their own driver, and a blended rate drifts when the payer mix shifts.', select: '@gtn', ask: ask(`Propose gross-to-net line items for ${product} by market from contracts, chargebacks and payer mix.`) });
  if (leaves.length && !m.supply?.enabled) tips.push({ id: 'exf', level: 'polish', title: 'Add channel inventory for ex-factory', why: 'Finance books revenue on shipments. Launch stocking and destocking make ex-factory differ from demand; add channel weeks of cover when that matters.', select: '@exf', ask: ask(`Should ${product} model channel inventory to ex-factory? If so propose weeks of cover and returns by market.`) });
  return tips;
}

/* ------------------------------------------------------------------------------------------- grid edits */
/** Set one driver to `value` in the given months of one market. Its time path becomes explicit monthly values (seeded from
 *  what the path gave in every market), so a typed or pasted number always lands exactly where it was put. */
export function setDriverCells(m: Model, id: string, market: string, months: number[], value: number) {
  const d = m.drivers[id]; if (!d || d.kind === 'date') return;
  const tl = timelineOf(m);
  if (pick(d.value as never, market) == null) {
    if (d.value !== null && typeof d.value === 'object') (d.value as Record<string, unknown>)[market] = value; else if (m.markets.length === 1) d.value = value; else { const o: Record<string, unknown> = {}; for (const g of m.markets) o[g.id] = d.value; o[market] = value; d.value = o as never; }
    if (d.status === 'needs') d.status = 'draft';
  }
  const series: Record<string, number[]> = {};
  for (const g of m.markets) {
    const base = Number(pick(d.value as never, g.id)) || 0;
    series[g.id] = Array.from({ length: tl.M }, (_, i) => pathAt(d.path, base, g.id, i, tl));
  }
  for (const i of months) if (i >= 0 && i < tl.M) series[market][i] = value;
  d.path = { method: 'monthly', series };
}
/** Base monthly values of a driver in one market (its path, before scenarios and events). */
export function driverMonths(m: Model, id: string, market: string): number[] {
  const d = m.drivers[id], tl = timelineOf(m); if (!d || d.kind === 'date') return [];
  const base = Number(pick(d.value as never, market)) || 0;
  return Array.from({ length: tl.M }, (_, i) => pathAt(d.path, base, market, i, tl));
}
export const newAdjId = () => 'adj_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
/** Record (or replace) a manual adjustment of a calculated step. A yearly value drops the single-month edits inside that year. */
export function setAdjustment(m: Model, a: Omit<Adjustment, 'id'>) {
  const list = (m.adjustments = m.adjustments || []);
  let months: Set<string> | null = null;
  if (a.period.length === 4) { const tl = timelineOf(m), { periods } = periodsOf(tl), p = periods.find(x => x.year === Number(a.period)); if (p) months = new Set(tl.months.slice(p.startMonth, p.endMonth + 1)); }
  m.adjustments = list.filter(x => !(x.node === a.node && x.market === a.market && (x.period === a.period || (months && months.has(x.period)))));
  m.adjustments.push({ id: newAdjId(), ...a });
}
export function clearAdjustments(m: Model, pred: (a: Adjustment) => boolean) { m.adjustments = (m.adjustments || []).filter(a => !pred(a)); if (!m.adjustments.length) delete m.adjustments; }

/** A step just added gets the assumptions it cannot run without, so the forecast keeps calculating while it is filled in. */
export function scaffold(m: Model, id: string | null): string | null {
  if (!id) return id;
  const l = F.locate(m, id); if (!l) return id;
  const n = l.node as FlowNode & Record<string, unknown>;
  if (n.type === 'population' && !n.driver) n.driver = addDriver(m, { label: n.label === 'Population' || n.label === 'New population' ? 'Patients with the condition' : String(n.label), unit: 'count', group: 'Epidemiology' });
  if (n.type === 'persistence' && !n.duration && !(n.survival as unknown[] | undefined)?.length) n.duration = addDriver(m, { label: 'Median months on therapy', unit: 'months', group: 'Dosing & volume' });
  if (n.type === 'depletion' && !n.launch) n.launch = launchAndPeak(m).launch;
  return id;
}

/* ------------------------------------------------------------------------------------------- events in the flow */
/** Assumptions an event moves: the one it names, or every assumption with its tag. */
export function eventDrivers(m: Model, ev: ForecastEvent): string[] {
  if (ev.effect === 'stockShock') return [];
  if (ev.target.driver) return m.drivers[ev.target.driver] ? [ev.target.driver] : [];
  return ev.target.tag ? Object.keys(m.drivers).filter(id => (m.drivers[id].tags || []).includes(ev.target.tag!)) : [];
}
/** Steps an event lands on: flow steps that read an assumption it moves (or the stocks it shocks), and the revenue lines whose price, deductions or channel stock it moves. Ids as the flow selects them ('@gross' for revenue lines). */
export function eventSteps(m: Model, ev: ForecastEvent): string[] {
  if (ev.effect === 'stockShock') return [...(ev.nodes || [])];
  const ds = new Set(eventDrivers(m, ev)), out: string[] = [];
  walkNodes(m, n => { if (nodeDrivers(n).some(d => ds.has(d))) out.push(n.id); });
  for (const r of ['@gross', '@gtn', '@exf']) if (revenueDrivers(m, r).some(d => ds.has(d))) out.push(r);
  return out;
}
/** Is the event switched on in this scenario (the same rule the engine applies)? */
export function eventActive(m: Model, ev: ForecastEvent, scenarioId: string): boolean {
  const sc = m.scenarios.find(s => s.id === scenarioId) || m.scenarios[0];
  let on = ev.enabled !== false;
  if (sc?.events?.[ev.id] !== undefined) on = sc.events[ev.id];
  if (on && ev.scenarios?.length && !ev.scenarios.includes(sc?.id)) on = false;
  return on;
}
/** Step id → the events that land on it. */
export function eventsByStep(m: Model): Map<string, ForecastEvent[]> {
  const out = new Map<string, ForecastEvent[]>();
  for (const ev of m.events) for (const s of eventSteps(m, ev)) out.set(s, [...(out.get(s) || []), ev]);
  return out;
}
/** One line for what an event does: "share −10% from 2027-01, ramped over 12 months". */
export function eventEffectText(m: Model, ev: ForecastEvent): string {
  const what = ev.effect === 'stockShock' ? 'protected stock' : ev.target.driver ? (m.drivers[ev.target.driver]?.label || ev.target.driver) : `every #${ev.target.tag} assumption`;
  const mag = ev.effect === 'multiply' ? `${ev.magnitude >= 0 ? '+' : '−'}${Math.abs(+(ev.magnitude * 100).toFixed(1))}%` : ev.effect === 'add' ? `${ev.magnitude >= 0 ? '+' : '−'}${Math.abs(ev.magnitude)}` : ev.effect === 'set' ? `set to ${ev.magnitude}` : `−${+(ev.magnitude * 100).toFixed(1)}%`;
  const shape = ev.shape === 'ramp' ? `, ramped over ${ev.rampMonths || 12} months` : ev.shape === 'pulse' ? ` for ${ev.pulseMonths || 6} months` : '';
  return `${what} ${mag} from ${ev.date}${shape}${ev.markets?.length ? ` (${ev.markets.join(', ')})` : ''}`;
}
/** Names for steps, with the patient stream added where two steps share a label ("Brand share · 2L"). Revenue lines by their row name. */
export function stepNames(m: Model, ids: string[], revenueName: (row: string) => string): string[] {
  const info = new Map<string, { label: string; stream: string }>();
  walkNodes(m, (n, _p, root) => info.set(n.id, { label: n.label, stream: root.notes || root.label }));
  const base = ids.map(id => id.startsWith('@') ? revenueName(id.slice(1)) : info.get(id)?.label || id);
  return ids.map((id, i) => base.filter(b => b === base[i]).length > 1 && info.get(id) ? `${base[i]} · ${info.get(id)!.stream}` : base[i]);
}
/** Events that move one assumption (named, or by one of its tags). */
export function driverEvents(m: Model, id: string): ForecastEvent[] { return m.events.filter(e => eventDrivers(m, e).includes(id)); }
