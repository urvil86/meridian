/* Loads the original Meridian demo (reference/demo.html), runs its hand-coded archetype engine, and converts each
 * demo asset into a generic flow model. The parity tests use both sides; scripts/build-templates writes the converted
 * models out as product templates. */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Driver, Factor, FlowNode, ForecastEvent, Model, Scenario, TimePath } from '../src/types.ts';

const HERE = fileURLToPath(new URL('.', import.meta.url));
export const DEMO_PATH = HERE + '../../../reference/demo.html';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

export function loadDemo(): { E: Any; assets: Any[] } {
  const html = readFileSync(DEMO_PATH, 'utf8');
  const a = html.indexOf('/* Meridian — deterministic forecast engine.'), b = html.indexOf('/* Meridian — core:');
  if (a < 0 || b < 0) throw new Error('Demo engine not found in reference/demo.html');
  const code = html.slice(a, b);
  const { E, DATA } = new Function(code + '\n;return { E, DATA };')();
  return { E, assets: DATA.init() };
}

const UNIT: Record<string, Driver['unit']> = { pct: 'pct', pct2: 'pct', M: 'millions', per100k: 'per100k', yr: 'years', mo: 'months', usd: 'currency', usd2: 'currency', num: 'number', num1: 'number', num2: 'number' };

function pathOf(t: Any): TimePath | undefined {
  if (!t || t.method === 'flat') return undefined;
  if (t.method === 'growth') return { method: 'growth', growth: t.growth, from: t.from || '2023-01', step: 'annual' };
  if (t.method === 'target') return { method: 'target', to: t.to, from: t.from, months: t.months, by: t.by, curve: t.curve || 'linear' };
  throw new Error('Unsupported traj ' + t.method);
}

export function convert(a: Any): Model {
  const drivers: Record<string, Driver> = {};
  const roleOwners = new Set<string>(Object.values(a.drivers).map((d: Any) => d.role).filter(Boolean));
  for (const [id, d] of Object.entries<Any>(a.drivers)) {
    const tags: string[] = [];
    if (d.role) tags.push(d.role);
    if (roleOwners.has(id) && !tags.includes(id)) tags.push(id);
    const dr: Driver = {
      id, label: d.label, group: d.bucket, unit: UNIT[d.fmt] || 'number', kind: d.kind === 'rate' ? 'rate' : 'value',
      value: d.v, path: pathOf(d.traj), tags, source: d.src, confidence: d.conf, owner: d.owner,
      status: d.status === 'ai' ? 'draft' : d.status
    };
    if (d.sens) dr.range = { low: d.sens.lo, high: d.sens.hi };
    else if (d.mcw != null) dr.range = { low: d.mcw, high: d.mcw };
    drivers[id] = dr;
    if (d.start != null && id !== 'centers') drivers[id + 'Start'] = { id: id + 'Start', label: d.label + ' · at launch', group: d.bucket, unit: 'pct', kind: 'rate', value: d.start, status: 'confirmed', source: d.src };
    if (d.months != null) drivers[id + 'Months'] = { id: id + 'Months', label: d.label + ' · months to mature', group: d.bucket, unit: 'months', kind: 'value', value: d.months, status: 'confirmed', source: d.src };
  }
  for (const s of a.segments) {
    drivers['launch_' + s.id] = { id: 'launch_' + s.id, label: `Launch · ${s.short || s.name}`, group: 'Launch & timing', unit: 'date', kind: 'date', value: s.launch, tags: ['launch'], status: 'locked' };
    if (drivers[s.t2p] && !drivers[s.t2p].tags!.includes('t2p')) drivers[s.t2p].tags!.push('t2p');
  }
  const L = (s: Any) => 'launch_' + s.id;
  const shareF = (s: Any, curve: string): Factor => ({ driver: s.share, uptake: { launch: L(s), t2p: s.t2p, curve: (s.curve || curve) as Any }, max: 0.95 });
  const accessF = (s: Any): Factor => {
    const id = s.access || 'access';
    return a.drivers[id].start != null ? { driver: id, ramp: { launch: L(s), from: id + 'Start', months: a.drivers[id].months != null ? id + 'Months' : 12 } } : { driver: id };
  };
  const steps = (s: Any, prefix: string, last: FlowNode[]): FlowNode[] => {
    // build a chain of multiply nodes for funnel steps; returns the chain as nested children
    let kids = last;
    for (const st of [...s.steps].reverse()) kids = [{ id: `${prefix}_${st}`, type: 'multiply', label: a.drivers[st].stage || a.drivers[st].label, factors: [{ driver: st }], children: kids }];
    return kids;
  };
  const rev = (s: Any, price = 'price') => ({ price, gtn: 'gtn', escalation: a.drivers.priceInc ? 'priceInc' : undefined, escalationLaunch: L(s) });
  const roots: FlowNode[] = [];

  if (a.archetype === 'incidence') {
    for (const s of a.segments) {
      const p = s.id;
      const tail: FlowNode[] = [{ id: `${p}_share`, type: 'multiply', label: 'Brand share of eligible patients', factors: [shareF(s, 's')], children: [
        { id: `${p}_access`, type: 'multiply', label: 'With payer access', factors: [accessF(s)], tags: ['starts'], children: [
          { id: `${p}_ot`, type: 'persistence', label: 'Patients on therapy', duration: s.dot, tags: ['patients'], children: [
            { id: `${p}_units`, type: 'multiply', label: `${a.unitName} dispensed`, measure: 'flow', factors: [{ driver: 'admPerMonth' }, { driver: 'vialsPerAdmin' }, { driver: 'compliance' }], revenue: rev(s) }] }] }] }];
      roots.push({ id: `${p}_pop`, type: 'population', label: a.drivers.pop.label, driver: 'pop', scale: 1e6, mode: 'level', ptrs: s.ptrs ?? 1, notes: s.name, children: [
        { id: `${p}_inc`, type: 'multiply', label: a.drivers[s.inc || 'inc'].stage || 'Incidence', factors: [{ driver: s.inc || 'inc' }], scale: 1e-5 / 12, measure: 'flow', children: steps(s, p, tail) }] });
    }
  } else if (a.archetype === 'prevalence') {
    for (const s of a.segments) {
      const p = s.id;
      const tail: FlowNode[] = [{ id: `${p}_ntb`, type: 'multiply', label: 'New to advanced therapy (monthly)', factors: [{ driver: s.dyn }], scale: 1 / 12, measure: 'flow', children: [
        { id: `${p}_share`, type: 'multiply', label: 'Brand share of new starts', factors: [shareF(s, 's')], children: [
          { id: `${p}_access`, type: 'multiply', label: 'New-to-brand starts with access', factors: [accessF(s)], tags: ['starts'], children: [
            { id: `${p}_ot`, type: 'persistence', label: 'Patients on therapy', duration: s.dot, tags: ['patients'], children: [
              { id: `${p}_maint`, type: 'multiply', label: 'Maintenance patient-years', measure: 'flow', factors: [{ driver: 'compliance' }], scale: 1 / 12, revenue: rev(s) }] },
            { id: `${p}_ind`, type: 'multiply', label: 'Induction regimens', factors: [], revenue: rev(s, 'inductionPrice') }] }] }] }];
      roots.push({ id: `${p}_pop`, type: 'population', label: a.drivers.pop.label, driver: 'pop', scale: 1e6, mode: 'level', notes: s.name, children: steps(s, p, tail) });
    }
  } else if (a.archetype === 'bolus') {
    drivers.centersMonths = drivers.centersMonths || { id: 'centersMonths', label: 'Months to activate all centres', unit: 'months', kind: 'value', value: a.drivers.centers.months, group: a.drivers.centers.bucket };
    for (const s of a.segments) {
      const p = s.id;
      const dep: FlowNode = { id: `${p}_treated`, type: 'depletion', label: 'Patients treated with the brand', launch: L(s), inflowRate: 'incRate', tags: ['patients'],
        hazard: [{ driver: 'hazard' }, accessF(s)], share: [shareF(s, 'fast')],
        capacity: [{ driver: 'centers', ramp: { launch: L(s), months: 'centersMonths', offset: 1 } }, { driver: 'slots' }], revenue: rev(s) };
      const willing: FlowNode = { id: `${p}_willing`, type: 'multiply', label: a.drivers.willing.stage || 'Willing', factors: [{ driver: 'willing' }], children: [dep] };
      roots.push({ id: `${p}_pop`, type: 'population', label: a.drivers.pop.label, driver: 'pop', scale: 1e6, mode: 'level', notes: s.name, children: [
        { id: `${p}_prev`, type: 'multiply', label: a.drivers.prev.stage || 'Prevalence', factors: [{ driver: 'prev' }], scale: 1e-5, children: steps(s, p, [willing]) }] });
    }
  } else if (a.archetype === 'cohort') {
    const s = a.segments[0];
    const phase = (E_SEASON as number[]).map(x => x / 0.94);
    for (const c of a.cohorts) {
      drivers['recStart_' + c.id] = { id: 'recStart_' + c.id, label: `Recommendation starts · ${c.name}`, group: 'Launch & timing', unit: 'date', kind: 'date', value: c.recStart, status: 'locked' };
      drivers['recFull_' + c.id] = { id: 'recFull_' + c.id, label: `Full recommendation · ${c.name}`, group: 'Launch & timing', unit: 'date', kind: 'date', value: c.recFull, status: 'locked' };
      const gap: FlowNode = { id: `${c.id}_gap`, type: 'coverageGap', label: 'Vaccinated this month (class)', launch: L(s), ceiling: [{ driver: c.ceiling }], exitRate: c.exit, entryRate: c.entry, entryFactors: [{ driver: 'priorCov' }],
        seasonStartMonth: 8, phase, capture: 'capture', firstSeasonCapture: 'capture1', recommendation: { start: 'recStart_' + c.id, full: 'recFull_' + c.id, partial: 'scdm' }, children: [
          { id: `${c.id}_share`, type: 'multiply', label: 'Brand share', factors: [shareF(s, 'fast')], children: [
            { id: `${c.id}_doses`, type: 'multiply', label: 'Brand doses administered', factors: [accessF(s)], tags: ['patients'], revenue: rev(s) }] }] };
      const top: FlowNode = { id: `${c.id}_pop`, type: 'population', label: c.name, driver: c.pop, scale: 1e6, mode: 'level', children: c.risk ? [{ id: `${c.id}_risk`, type: 'multiply', label: a.drivers[c.risk].label, factors: [{ driver: c.risk }], children: [gap] }] : [gap] };
      roots.push(top);
    }
  }

  const gapIds = a.cohorts ? a.cohorts.map((c: Any) => `${c.id}_gap`) : [];
  const events: ForecastEvent[] = a.events.map((e: Any) => {
    const base = { id: e.id, name: e.name, type: e.type, date: e.date, magnitude: e.mag, markets: e.geos, scenarios: e.scenarios, enabled: e.on !== false, source: e.src, confidence: e.conf };
    if (e.shape === 'reentry') return { ...base, target: {}, effect: 'stockShock', shape: 'step', nodes: (e.cohorts || a.cohorts.map((c: Any) => c.id)).map((id: string) => `${id}_gap`).filter((id: string) => gapIds.includes(id)) };
    return { ...base, target: roleOwners.has(e.target) ? { tag: e.target } : { driver: e.target }, effect: 'multiply', shape: e.shape, rampMonths: e.rampMonths, pulseMonths: e.pulseMonths };
  });
  const scenarios: Scenario[] = a.scenarios.map((s: Any) => ({
    id: s.id, name: s.name, kind: ({ base: 'base', up: 'upside', down: 'downside' } as Any)[s.kind] || 'custom', probability: s.prob, narrative: s.narrative,
    multipliers: s.deltas || {}, t2pShiftYears: s.t2pShift || 0, launchShiftMonths: s.launchShift || 0, events: s.eventsOn || {},
    overrides: s.over ? Object.fromEntries(Object.entries<Any>(s.over).map(([k, v]) => [k, { value: v }])) : undefined
  }));
  const groups = ['Epidemiology & funnel', 'Share & uptake', 'Access', 'Persistence & dosing', 'Price & GTN', 'Launch & timing', 'Actuals & calibration'];
  return {
    id: a.id, name: a.name,
    meta: { brand: a.name, generic: a.generic, code: a.code, therapyArea: a.ta, indication: a.indication, moa: a.moa, lifecycle: a.lifecycle, lifecycleNote: a.lifecycleNote, archetype: a.archetypeName, description: a.archetypeDesc, question: a.question, tpp: a.tpp, analogs: a.analogs, sources: a.sources },
    timeline: { start: '2023-01', end: '2037-12', yearStartMonth: 1 },
    currency: 'USD', volumeUnit: a.unitName,
    markets: a.geos.map((g: Any) => ({ id: g.id, name: g.name, note: g.note })),
    channels: [], drivers, flow: { roots }, events, scenarios,
    valuation: { margin: a.valuation?.margin ?? 0.7, wacc: a.valuation?.wacc ?? 0.09, baseYear: 2026, windowStart: 2026, windowEnd: 2035 },
    uncertain: a.uncertain.slice(), groups
  };
}
const E_SEASON = [0.03, 0.01, 0.01, 0.005, 0.005, 0.01, 0.02, 0.10, 0.27, 0.31, 0.17, 0.065];
