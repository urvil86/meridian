/* Vaccine product templates built from the generic blocks. Generic, fictional brands; values are realistic orders of
 * magnitude from public patterns (national coverage surveys, UN WPP, tender price ranges) carried over from the demo's
 * vaccine studio. They are demo values, not client data. */
import type { Driver, FlowNode, ForecastEvent, Model, Scenario, Factor, TimePath, MV } from '@meridian/engine';

type Grp = 'Population & burden' | 'Policy & recommendation' | 'Coverage & completion' | 'Competition & share' | 'Channel & access' | 'Supply & phasing' | 'Price & GTN' | 'Launch & timing';
const GROUPS: Grp[] = ['Population & burden', 'Policy & recommendation', 'Coverage & completion', 'Competition & share', 'Channel & access', 'Supply & phasing', 'Price & GTN', 'Launch & timing'];

function D(id: string, label: string, group: Grp, unit: Driver['unit'], value: MV<number | string | null>, o: Partial<Driver> = {}): Driver {
  return { id, label, group, unit, kind: unit === 'pct' ? 'rate' : unit === 'date' ? 'date' : 'value', value, status: 'confirmed', confidence: 'medium', owner: 'Forecaster', ...o };
}
const growth = (g: MV<number>, from = '2026-01'): TimePath => ({ method: 'growth', growth: g, from, step: 'annual', granularity: 'year' });
const target = (to: MV<number>, by: string, from = '2026-01', curve: TimePath['curve'] = 'linear'): TimePath => ({ method: 'target', to, by, from, curve, granularity: 'year' });
const N = (id: string, label: string, o: Partial<FlowNode> & { type: FlowNode['type'] }): FlowNode => ({ id, label, children: [], ...o } as FlowNode);
const mul = (id: string, label: string, factors: Factor[], o: Partial<FlowNode> = {}): FlowNode => N(id, label, { type: 'multiply', factors, ...o } as never);
const rotate = (seasonWeights: number[], startMonth: number) => { const out = new Array(12).fill(0); seasonWeights.forEach((w, k) => { out[(startMonth - 1 + k) % 12] += w; }); return out; };
const norm = (w: number[]) => { const s = w.reduce((a, b) => a + b, 0); return w.map(x => x / s); };
const ev = (id: string, name: string, type: string, date: string, target: ForecastEvent['target'], magnitude: number, shape: ForecastEvent['shape'], o: Partial<ForecastEvent> = {}): ForecastEvent =>
  ({ id, name, type, date, target, effect: 'multiply', magnitude, shape, enabled: true, source: 'Agent monitor', confidence: 'medium', ...o });
const scen = (base: string, up: Partial<Scenario>, down: Partial<Scenario>): Scenario[] => [
  { id: 'base', name: 'Base', kind: 'base', probability: 0.5, narrative: base, multipliers: {}, events: {} },
  { id: 'up', name: 'Upside', kind: 'upside', probability: 0.25, multipliers: {}, events: {}, ...up },
  { id: 'down', name: 'Downside', kind: 'downside', probability: 0.25, multipliers: {}, events: {}, ...down }];

/** Supply, sell-in, price and gross-to-net drivers shared by every vaccine. */
function commercial(channels: { id: string; name: string }[], o: { cap: number; capG: number; woc: MV<number>; retR: MV<number>; retCredit?: number; price: MV<number>[]; priceG: MV<number>[]; gtn: MV<number>[] }): Driver[] {
  const out: Driver[] = [
    D('cap', 'Supply capacity, released doses per year', 'Supply & phasing', 'count', { all: o.cap }, { path: growth({ all: o.capG }), source: 'S&OP supply plan (lots released); 18–36 month lead time', confidence: 'high', owner: 'Supply planning', tags: ['capacity'] }),
    D('capAvail', 'Expected capacity available after batch failures', 'Supply & phasing', 'pct', { all: 0.994 }, { source: 'Batch history: 5% chance of losing 12% of annual volume', tags: ['capacity'] }),
    D('woc', 'Channel inventory cover (weeks)', 'Supply & phasing', 'weeks', o.woc, { source: 'Distributor and ordering data' }),
    D('retR', 'Expired or returned doses (share of shipments)', 'Supply & phasing', 'pct', o.retR, { source: 'ERP returns history', confidence: 'high' }),
    D('retCredit', 'Credit given on returns', 'Price & GTN', 'pct', { all: o.retCredit ?? 0.9 }, { source: 'Commercial terms', status: 'locked', owner: 'Finance', confidence: 'high', tags: ['gtn'] })];
  channels.forEach((c, i) => {
    out.push(D('price_' + c.id, `Price per dose · ${c.name}`, 'Price & GTN', 'currency', o.price[i], { path: growth(o.priceG[i]), source: 'Contract and list price files (2026)', confidence: 'high', tags: ['price', 'price_' + c.id] }));
    out.push(D('gtn_' + c.id, `Gross-to-net · ${c.name}`, 'Price & GTN', 'pct', o.gtn[i], { source: 'Finance GTN instance', status: 'locked', owner: 'Finance', confidence: 'high', tags: ['gtn'] }));
  });
  return out;
}
const supply = (): Model['supply'] => ({ enabled: true, capacity: [{ driver: 'cap' }, { driver: 'capAvail' }], inventoryWeeks: 'woc', returnsRate: 'retR', returnsCredit: 'retCredit', recognition: 'sellIn' });
/** Channel split ending in priced leaves: one branch per channel; the last takes the remainder. */
function channelSplit(prefix: string, channels: { id: string; name: string }[], mixDrivers: (string | null)[]): FlowNode {
  return N(prefix + '_ch', 'Channel', { type: 'split', children: channels.map((c, i) => mul(`${prefix}_${c.id}`, c.name, [], { shareDriver: mixDrivers[i] || undefined, channel: c.id, revenue: { price: 'price_' + c.id, gtn: 'gtn_' + c.id, channel: c.id } } as never)) });
}
const brandShare = (id: string, driver: string, curve: Factor['uptake'] extends infer U ? U extends { curve?: infer C } ? C : never : never, children: FlowNode[], o: Partial<FlowNode> = {}) =>
  mul(id, 'Brand share', [{ driver, uptake: { launch: 'launch', t2p: 't2p', curve }, max: 0.98 }], { children, tags: ['brand'], ...o });
const toDict = (ds: Driver[]) => Object.fromEntries(ds.map(d => [d.id, d]));
const base = (o: Partial<Model> & Pick<Model, 'id' | 'name' | 'meta' | 'timeline' | 'markets' | 'channels' | 'drivers' | 'flow' | 'events' | 'scenarios' | 'uncertain' | 'valuation'>): Model =>
  ({ currency: 'USD', volumeUnit: 'doses', supply: supply(), groups: GROUPS, ...o });
const season = (year: number, ysm: number) => `${year}-${String(ysm).padStart(2, '0')}`;

/* ============================================================== 1. paediatric hexavalent series */
export function hexara(): Model {
  const ch = [{ id: 'c1', name: 'Public programme' }, { id: 'c2', name: 'Private sector' }];
  const drivers = [
    D('birth', 'Annual births', 'Population & burden', 'millions', { US: 3.6, EU5: 2.85 }, { path: growth({ US: -0.006, EU5: -0.012 }), source: 'National vital statistics; UN WPP 2024 (2026 level)', confidence: 'high', status: 'locked', owner: 'Forecast lead', tags: ['births'] }),
    D('init', 'Series initiation (any DTaP-containing product)', 'Coverage & completion', 'pct', { US: 0.93, EU5: 0.95 }, { source: 'National immunisation survey; registry dose-level data', confidence: 'high', tags: ['start'] }),
    D('r2', 'Retention dose 1 → dose 2', 'Coverage & completion', 'pct', { US: 0.965, EU5: 0.975 }, { source: 'Registry dose-sequence data', confidence: 'high', tags: ['ret'] }),
    D('r3', 'Retention dose 2 → dose 3', 'Coverage & completion', 'pct', { US: 0.94, EU5: 0.96 }, { source: 'Registry dose-sequence data', confidence: 'high', tags: ['ret'] }),
    D('rB', 'Retention to booster', 'Coverage & completion', 'pct', { US: 0.84, EU5: 0.9 }, { source: 'Registry; booster timeliness is the weakest link', tags: ['ret'] }),
    D('boostHexa', 'Share of booster doses where this product is used', 'Competition & share', 'pct', { US: 0, EU5: 1 }, { source: 'Labels: US primary series only; EU primary and booster', confidence: 'high', status: 'locked', owner: 'Regulatory' }),
    D('late', 'Share of doses given 1–2 months late', 'Coverage & completion', 'pct', { US: 0.22, EU5: 0.12 }, { source: 'Registry age-at-dose distribution' }),
    D('p21', 'Share of infants on a 2+1 schedule', 'Policy & recommendation', 'pct', { US: 0, EU5: 0.55 }, { source: 'National schedules', range: { low: 0.15, high: 0.15 }, tags: ['sched'] }),
    D('pen', 'Combination-class share of DTaP-containing doses', 'Competition & share', 'pct', { US: 0.41, EU5: 0.92 }, { path: target({ US: 0.55, EU5: 0.95 }, '2031'), source: 'Claims and tender awards by product (2026 level)', confidence: 'low', status: 'draft', tags: ['class'] }),
    D('mix_c1', 'Share of doses through the public programme', 'Channel & access', 'pct', { US: 0.53, EU5: 0.86 }, { source: 'Federal programme share of paediatric volume (about 52–57%); national programmes', confidence: 'high' }),
    D('share_c1', 'Brand share · public programme', 'Competition & share', 'pct', { US: 0.5, EU5: 0.36 }, { source: 'Contract award split; tender results', tags: ['share', 'share_c1'] }),
    D('share_c2', 'Brand share · private sector', 'Competition & share', 'pct', { US: 0.46, EU5: 0.3 }, { source: 'Claims and distributor data', tags: ['share', 'share_c2'] }),
    D('launch', 'Brand launch', 'Launch & timing', 'date', { US: '2020-01', EU5: '2023-01' }, { source: 'Approvals (actual)', confidence: 'high', status: 'locked', tags: ['launch'] }),
    D('t2p', 'Years to peak share', 'Competition & share', 'years', { US: 3, EU5: 3 }, { source: 'Combination vaccine analogs', tags: ['t2p'] }),
    ...commercial(ch, { cap: 5.5e6, capG: 0.02, woc: { US: 6, EU5: 5 }, retR: { US: 0.02, EU5: 0.012 }, price: [{ US: 64, EU5: 21 }, { US: 118, EU5: 39 }], priceG: [{ US: 0.01, EU5: 0 }, { US: 0.01, EU5: 0 }], gtn: [{ US: 0.02, EU5: 0.05 }, { US: 0.12, EU5: 0.06 }] })];
  const pub = mul('b_pub', 'Public programme', [], { shareDriver: 'mix_c1', channel: 'c1', children: [brandShare('b1', 'share_c1', 'linear', [], { revenue: { price: 'price_c1', gtn: 'gtn_c1', channel: 'c1' } })] } as never);
  const priv = mul('b_priv', 'Private sector', [], { channel: 'c2', children: [brandShare('b2', 'share_c2', 'linear', [], { revenue: { price: 'price_c2', gtn: 'gtn_c2', channel: 'c2' } })] } as never);
  const root = N('births', 'Births', { type: 'population', driver: 'birth', scale: 1e6, mode: 'annual', shape: norm([0.96, 0.9, 0.99, 0.97, 1.0, 1.0, 1.06, 1.08, 1.07, 1.03, 0.97, 0.97]), tags: ['births'], children: [
    mul('start', 'Start the series', [{ driver: 'init' }], { tags: ['patients'], children: [
      N('doses', 'Dose schedule', { type: 'schedule', lateShare: 'late', variants: [
        { label: '3+1 schedule', doses: [{ label: 'Dose 1', ageMonths: 2 }, { label: 'Dose 2', ageMonths: 4, retention: 'r2' }, { label: 'Dose 3', ageMonths: 6, retention: 'r3' }, { label: 'Booster', ageMonths: 15, retention: 'rB', eligibility: 'boostHexa' }] },
        { label: '2+1 schedule', share: 'p21', doses: [{ label: 'Dose 1', ageMonths: 3 }, { label: 'Dose 2', ageMonths: 5, retention: 'r2' }, { label: 'Booster', ageMonths: 12, retention: 'rB', eligibility: 'boostHexa' }] }], children: [
        mul('class', 'Combination-class share', [{ driver: 'pen' }], { children: [N('chan', 'Channel', { type: 'split', children: [pub, priv] })] })] } as never)] })] } as never);
  const Y = (y: number) => season(y, 1);
  return base({
    id: 'hexara', name: 'Hexara',
    meta: { brand: 'Hexara', generic: 'DTaP-IPV-Hib-HepB hexavalent vaccine', code: 'VX-301', therapyArea: 'Vaccines', family: 'Paediatric series', indication: 'Primary and booster immunisation of infants', lifecycle: 'In-market', archetype: 'Paediatric series · monthly birth cohorts × dose schedule', description: 'Monthly birth cohorts move through a dose schedule by age with retention and late dosing; class penetration and channel-specific brand share give brand doses; supply, channel stock and returns convert doses to shipments and revenue.', question: 'How exposed is Hexara to schedule changes, a competing hexavalent and public-contract re-bids, and is capacity sufficient?',
      tpp: [['Schedule', '3+1 (2, 4, 6, 15 months) or 2+1 (3, 5, 12 months)'], ['Presentation', 'Single-dose prefilled syringe'], ['Label', 'US: primary series only; EU: primary and booster']],
      signals: [
        { id: 's1', date: '2026-11-05', source: 'Policy calendar', type: 'Recommendation', head: 'Appeal on the childhood schedule is still pending', detail: 'A ruling for the government would reinstate a risk-based hepatitis B birth dose.', event: ev('sg1', 'Hepatitis B birth dose becomes an individual decision', 'Recommendation', Y(2027), { driver: 'pen' }, 0.1, 'step', { markets: ['US'], confidence: 'low' }) },
        { id: 's2', date: '2026-10-27', source: 'Contract awards', type: 'Contracting', head: 'Federal contract re-bid expected within 12 months', detail: 'Pricing pressure of 3–6% at renewal.', event: ev('sg2', 'Public contract price pressure at renewal', 'Contracting', Y(2028), { driver: 'price_c1' }, -0.05, 'step', { markets: ['US'] }) },
        { id: 's3', date: '2026-10-16', source: 'Immunisation registry', type: 'Demand', head: 'Booster completion fell two points in the latest cohorts', detail: 'Mostly private clinics; recall programmes launching.', event: ev('sg3', 'Lower series retention', 'Demand', Y(2026), { tag: 'ret' }, -0.03, 'step', { markets: ['US'] }) }] },
    timeline: { start: '2022-01', end: '2036-12', yearStartMonth: 1 },
    markets: [{ id: 'US', name: 'United States' }, { id: 'EU5', name: 'EU5', note: 'DE, FR, IT, ES, UK' }], channels: ch,
    drivers: toDict(drivers), flow: { roots: [root] },
    events: [
      ev('e3', 'Competing hexavalent enters the US public contract', 'Competitor launch', Y(2028), { driver: 'share_c1' }, -0.14, 'ramp', { rampMonths: 36, markets: ['US'], source: 'Competitor filings' }),
      ev('e4', 'US federal contract re-bid improves award share', 'Contracting', Y(2027), { driver: 'share_c1' }, 0.1, 'step', { markets: ['US'], enabled: false, confidence: 'low' }),
      ev('e5', 'More EU5 countries move to a 2+1 schedule', 'Schedule change', Y(2029), { driver: 'p21' }, 0.25, 'ramp', { rampMonths: 36, markets: ['EU5'], effect: 'add', source: 'National committee reviews' }),
      ev('e6', 'Largest EU5 national tender lost at re-bid', 'Contracting', Y(2028), { driver: 'share_c1' }, -0.7, 'pulse', { pulseMonths: 36, markets: ['EU5'], enabled: false, confidence: 'low' }),
      ev('e7', 'Faster decline in births', 'Demand', Y(2027), { driver: 'birth' }, -0.05, 'ramp', { rampMonths: 48, enabled: false, confidence: 'low' }),
      ev('e8', 'Batch failure or delayed lot release', 'Supply', Y(2028), { tag: 'capacity' }, -0.25, 'pulse', { pulseMonths: 12, enabled: false, confidence: 'low' })],
    scenarios: scen('The pre-2025 schedule stays in force, a competing hexavalent enters the US public contract in 2028, and EU5 keeps drifting to 2+1.',
      { narrative: 'The federal contract re-bid improves award share and class penetration grows faster.', events: { e4: true }, multipliers: { pen: 1.04 } },
      { narrative: 'An EU5 tender is lost, births fall faster and a batch failure hits 2028.', events: { e6: true, e7: true, e8: true }, multipliers: { share_c2: 0.92 } }),
    uncertain: ['pen', 'share_c1', 'share_c2', 'init', 'rB', 'late', 'birth', 'price_c1', 'price_c2', 'mix_c1', 'cap'],
    valuation: { margin: 0.6, wacc: 0.085, baseYear: 2026, windowStart: 2026, windowEnd: 2035 }
  });
}

/* ============================================================== 2. seasonal respiratory (annual revaccination) */
export function aerovia(): Model {
  const ch = [{ id: 'c1', name: 'Retail and pharmacy' }, { id: 'c2', name: 'Provider and health system' }, { id: 'c3', name: 'Public programme and tender' }];
  const phase = rotate([0, 0.04, 0.22, 0.36, 0.17, 0.10, 0.06, 0.03, 0.015, 0.005, 0, 0], 7);
  const seg = (X: string, nm: string, size: MV<number>, g: MV<number>, cov: MV<number>, covT: MV<number>, pref: MV<number>, prefT: MV<number>) => [
    D('size' + X, `${nm} population`, 'Population & burden', 'millions', size, { path: growth(g, '2026-07'), source: 'UN WPP 2024; national statistics (2026)', confidence: 'high', status: 'locked', owner: 'Forecast lead', tags: ['pop'] }),
    D('cov' + X, `Season vaccination rate, ${nm} (any product)`, 'Coverage & completion', 'pct', cov, { path: target(covT, '2035', '2026-07'), source: 'National immunisation survey (2026 level)', confidence: 'high', tags: ['coverage'] }),
    D('pref' + X, `Enhanced-class share of vaccinations, ${nm}`, 'Competition & share', 'pct', pref, { path: target(prefT, '2034', '2026-07'), source: 'Pharmacy claims; conjoint (2026 level)', confidence: 'low', status: 'draft', tags: ['class'] })];
  const drivers = [
    ...seg('A', 'Adults 65+', { US: 62.7, EU5: 69.8, JP: 36.3 }, { US: 0.022, EU5: 0.014, JP: -0.001 }, { US: 0.696, EU5: 0.526, JP: 0.568 }, { US: 0.78, EU5: 0.68, JP: 0.65 }, { US: 0.555, EU5: 0.215, JP: 0.135 }, { US: 0.7, EU5: 0.36, JP: 0.28 }),
    ...seg('B', 'Adults 50–64 at risk', { US: 23.9, EU5: 19.15, JP: 7.68 }, { US: 0.004, EU5: 0.002, JP: -0.004 }, { US: 0.452, EU5: 0.296, JP: 0.248 }, { US: 0.6, EU5: 0.45, JP: 0.4 }, { US: 0.278, EU5: 0.089, JP: 0.044 }, { US: 0.4, EU5: 0.15, JP: 0.1 }),
    D('share', 'Brand share within the enhanced class', 'Competition & share', 'pct', { US: 0.58, EU5: 0.5, JP: 0.75 }, { source: 'Claims dose share and contracting', tags: ['share'] }),
    D('launch', 'Brand launch season', 'Launch & timing', 'date', { US: '2019-07', EU5: '2023-07', JP: '2025-07' }, { source: 'Approvals (actual)', confidence: 'high', status: 'locked', tags: ['launch'] }),
    D('t2p', 'Years to peak share', 'Competition & share', 'years', { US: 2, EU5: 3, JP: 3 }, { source: 'Class-entrant analogs', tags: ['t2p'] }),
    D('mix_c1', 'Share of doses · retail and pharmacy', 'Channel & access', 'pct', { US: 0.55, EU5: 0.15, JP: 0 }, { source: 'Pharmacy and distributor panel', confidence: 'high' }),
    D('mix_c2', 'Share of doses · provider and health system', 'Channel & access', 'pct', { US: 0.35, EU5: 0, JP: 0.85 }, { source: 'Distributor panel', confidence: 'high' }),
    ...commercial(ch, { cap: 29e6, capG: 0.05, woc: { US: 8, EU5: 8, JP: 8 }, retR: { US: 0.07, EU5: 0.04, JP: 0.03 }, retCredit: 0.7, price: [{ US: 78, EU5: 48, JP: 0 }, { US: 72, EU5: 0, JP: 41 }, { US: 56, EU5: 34, JP: 38 }], priceG: [{ US: 0.025, EU5: 0, JP: -0.01 }, { US: 0.025, EU5: 0, JP: -0.01 }, { US: 0.025, EU5: 0, JP: -0.01 }], gtn: [{ US: 0.17, EU5: 0.05, JP: 0 }, { US: 0.2, EU5: 0, JP: 0.04 }, { US: 0.06, EU5: 0.1, JP: 0.04 }] })];
  const root = (X: string, nm: string) => N('pop' + X, nm, { type: 'population', driver: 'size' + X, scale: 1e6, mode: 'annual', shape: phase, tags: ['pop'], children: [
    mul('cov' + X, 'Vaccinated this season', [{ driver: 'cov' + X }], { tags: ['patients'], children: [
      mul('cl' + X, 'Enhanced-class share', [{ driver: 'pref' + X }], { children: [brandShare('br' + X, 'share', 's', [channelSplit('ch' + X, ch, ['mix_c1', 'mix_c2', null])])] })] })] } as never);
  const S = (y: number) => season(y, 7);
  return base({
    id: 'aerovia', name: 'Aerovia',
    meta: { brand: 'Aerovia', generic: 'Enhanced seasonal respiratory vaccine', code: 'VX-101', therapyArea: 'Vaccines', family: 'Seasonal revaccination', indication: 'Prevention of seasonal respiratory disease in adults 50+', lifecycle: 'In-market', archetype: 'Seasonal revaccination · the same population decides again every season', description: 'Each season the target population is vaccinated at a coverage rate, a share chooses the enhanced class, the brand takes a share of it, and doses split by channel. Pre-booking builds channel stock ahead of the season; supply caps shipments.', question: 'What is the net revenue potential through 2035, how supply-constrained is it, and how exposed is it to recommendation and competitor changes?',
      tpp: [['Schedule', 'Single annual dose; strain composition updated every season'], ['Platform', 'Inactivated, enhanced-antigen presentation for older adults'], ['Evidence', 'Relative efficacy vs standard dose 24% in adults 65+']],
      signals: [
        { id: 's1', date: '2026-11-04', source: 'NITAG & regulatory calendar', type: 'Recommendation', head: 'Workgroup adds a preferential-recommendation vote for enhanced vaccines', detail: 'Evidence review scheduled; outcome unknown.', event: ev('sg1', 'Preferential recommendation vote passes', 'Recommendation', S(2027), { tag: 'class' }, 0.1, 'ramp', { rampMonths: 24, markets: ['US'], confidence: 'low' }) },
        { id: 's2', date: '2026-11-01', source: 'Competitor pipeline', type: 'Competitor launch', head: 'Competitor files a respiratory combination vaccine', detail: 'Agent assumes launch a season earlier than in the model.', event: ev('sg2', 'Combination vaccine approved one season earlier', 'Competitor launch', S(2027), { driver: 'share' }, -0.06, 'ramp', { rampMonths: 24 }) },
        { id: 's3', date: '2026-10-22', source: 'S&OP supply plan', type: 'Supply', head: 'Second fill-finish line qualification slips by two months', detail: 'Affects 2027/28 capacity.', event: ev('sg3', 'Capacity delay on line 2', 'Supply', S(2027), { driver: 'cap' }, -0.05, 'pulse', { pulseMonths: 12 }) }] },
    timeline: { start: '2022-07', end: '2036-06', yearStartMonth: 7 },
    markets: [{ id: 'US', name: 'United States' }, { id: 'EU5', name: 'EU5', note: 'DE, FR, IT, ES, UK' }, { id: 'JP', name: 'Japan' }], channels: ch,
    drivers: toDict(drivers), flow: { roots: [root('A', 'Adults 65+'), root('B', 'Adults 50–64 at risk')] },
    events: [
      ev('e1', 'Preferential recommendation for enhanced vaccines (65+)', 'Recommendation', S(2028), { tag: 'class' }, 0.12, 'ramp', { rampMonths: 24, markets: ['US'], enabled: false, source: 'NITAG workgroup minutes', confidence: 'low' }),
      ev('e2', 'mRNA respiratory combination vaccine launches (competitor)', 'Competitor launch', S(2028), { driver: 'share' }, -0.12, 'ramp', { rampMonths: 36, markets: ['US', 'EU5'], source: 'Competitor Phase 3 timeline' }),
      ev('e3', 'Fill-finish disruption at primary site', 'Supply', S(2029), { driver: 'cap' }, -0.15, 'pulse', { pulseMonths: 12, enabled: false, source: 'Site risk register', confidence: 'low' }),
      ev('e4', 'Universal recommendation extended to 50–64', 'Recommendation', S(2027), { driver: 'sizeB' }, 0.6, 'step', { markets: ['US'], enabled: false, source: 'NITAG agenda', confidence: 'low' }),
      ev('e5', 'EU5 tender price reset', 'Contracting', S(2027), { tag: 'price' }, -0.08, 'step', { markets: ['EU5'], source: 'Tender calendar' }),
      ev('e6', 'Rising vaccine hesitancy', 'Demand', S(2026), { tag: 'coverage' }, -0.05, 'ramp', { rampMonths: 48, enabled: false, source: 'Survey trend', confidence: 'low' })],
    scenarios: scen('The class shift to enhanced vaccines continues without a preferential recommendation; a respiratory combination vaccine takes share from 2028.',
      { narrative: 'A preferential recommendation in 65+ from 2028 and a universal 50–64 recommendation lift class preference and the eligible population.', events: { e1: true, e4: true }, multipliers: { share: 1.04 } },
      { narrative: 'Hesitancy erodes coverage, a fill-finish disruption hits 2029/30 and the combination vaccine takes share faster.', events: { e6: true, e3: true }, multipliers: { share: 0.92 } }),
    uncertain: ['covA', 'covB', 'prefA', 'prefB', 'share', 'sizeA', 'price_c1', 'price_c3', 'retR', 'cap'],
    valuation: { margin: 0.62, wacc: 0.09, baseYear: 2026, windowStart: 2026, windowEnd: 2035 }
  });
}

/* ============================================================== 3. adult two-dose course and stock */
export function vireva(): Model {
  const ch = [{ id: 'c1', name: 'Retail and pharmacy' }, { id: 'c2', name: 'Provider office' }, { id: 'c3', name: 'Public and institutional' }];
  const seg = (X: string, nm: string, size: MV<number>, g: MV<number>, ceil: MV<number>, exit: number, entry: number) => [
    D('size' + X, `${nm} population`, 'Population & burden', 'millions', size, { path: growth(g), source: 'UN WPP 2024 (2026)', confidence: 'high', status: 'locked', owner: 'Forecast lead', tags: ['pop'] }),
    D('ceil' + X, `Coverage ceiling, ${nm}`, 'Coverage & completion', 'pct', ceil, { source: 'Analog: adult conjugate and zoster-class coverage', tags: ['coverage'] }),
    D('exit' + X, `Yearly exit from the protected pool, ${nm}`, 'Population & burden', 'pct', { all: exit }, { source: 'Life tables', confidence: 'high' }),
    D('entry' + X, `Yearly ageing-in, ${nm}`, 'Population & burden', 'pct', { all: entry }, { source: 'Single-year population', confidence: 'high' })];
  const drivers = [
    ...seg('A', 'Adults 65+', { US: 62.7, EU5: 69.8, JP: 36.3 }, { US: 0.022, EU5: 0.014, JP: -0.001 }, { US: 0.62, EU5: 0.5, JP: 0.46 }, 0.062, 0.055),
    ...seg('B', 'Adults 50–64', { US: 63, EU5: 81.4, JP: 26.4 }, { US: 0, EU5: -0.002, JP: -0.01 }, { US: 0.42, EU5: 0.3, JP: 0.28 }, 0.085, 0.075),
    D('prior', 'Entrants already protected', 'Population & burden', 'pct', { all: 0.12 }, { source: 'Coverage in the feeder age band', confidence: 'low' }),
    D('capture1', 'First-season capture of the unvaccinated gap', 'Coverage & completion', 'pct', { US: 0.1, EU5: 0.08, JP: 0.07 }, { source: 'Calibrated to launch-season actuals', confidence: 'high' }),
    D('capture', 'Steady-state yearly capture of the gap', 'Coverage & completion', 'pct', { US: 0.065, EU5: 0.05, JP: 0.045 }, { source: 'Calibration to actuals', status: 'draft', tags: ['capture'] }),
    D('comp', 'Course completion (dose 2 given)', 'Coverage & completion', 'pct', { US: 0.72, EU5: 0.8, JP: 0.85 }, { source: 'Claims: dose 2 within 6 months', confidence: 'high', tags: ['ret'] }),
    D('share', 'Brand share of class doses', 'Competition & share', 'pct', { US: 0.78, EU5: 0.7, JP: 0.82 }, { source: 'Order-of-entry analog', tags: ['share'] }),
    D('launch', 'Recommendation and brand availability', 'Launch & timing', 'date', { US: '2024-01', EU5: '2027-01', JP: '2028-01' }, { source: 'NITAG decisions (US actual; others expected)', status: 'draft', tags: ['launch'] }),
    D('t2p', 'Years to peak share', 'Competition & share', 'years', { all: 0.5 }, { source: 'Vaccine launch analogs', confidence: 'high', tags: ['t2p'] }),
    D('mix_c1', 'Share of doses · retail and pharmacy', 'Channel & access', 'pct', { US: 0.55, EU5: 0, JP: 0 }, { source: 'Pharmacy panel', confidence: 'high' }),
    D('mix_c2', 'Share of doses · provider office', 'Channel & access', 'pct', { US: 0.35, EU5: 0, JP: 0.9 }, { source: 'Distributor panel', confidence: 'high' }),
    ...commercial(ch, { cap: 9.8e6, capG: 0.05, woc: { US: 6, EU5: 5, JP: 5 }, retR: { US: 0.02, EU5: 0.015, JP: 0.015 }, price: [{ US: 192, EU5: 0, JP: 0 }, { US: 188, EU5: 0, JP: 96 }, { US: 152, EU5: 82, JP: 90 }], priceG: [{ US: 0.02, EU5: 0, JP: -0.01 }, { US: 0.02, EU5: 0, JP: -0.01 }, { US: 0.02, EU5: 0, JP: -0.01 }], gtn: [{ US: 0.2, EU5: 0, JP: 0 }, { US: 0.17, EU5: 0, JP: 0.03 }, { US: 0.08, EU5: 0.1, JP: 0.04 }] })];
  const phase = [0.05, 0.05, 0.06, 0.06, 0.07, 0.08, 0.09, 0.11, 0.14, 0.13, 0.10, 0.06];
  const root = (X: string, nm: string) => N('pop' + X, nm, { type: 'population', driver: 'size' + X, scale: 1e6, mode: 'level', tags: ['pop'], children: [
    N('gap' + X, 'Course starts from the unvaccinated gap', { type: 'coverageGap', launch: 'launch', ceiling: [{ driver: 'ceil' + X }], exitRate: 'exit' + X, entryRate: 'entry' + X, entryFactors: [{ driver: 'prior' }], seasonStartMonth: 1, phase, capture: 'capture', firstSeasonCapture: 'capture1', tags: ['patients'], children: [
      N('do' + X, 'Two-dose course', { type: 'schedule', variants: [{ label: 'Course', doses: [{ label: 'Dose 1', ageMonths: 0 }, { label: 'Dose 2', ageMonths: 3, retention: 'comp' }] }], children: [
        brandShare('br' + X, 'share', 'fast', [channelSplit('ch' + X, ch, ['mix_c1', 'mix_c2', null])])] } as never)] } as never)] } as never);
  const Y = (y: number) => season(y, 1);
  return base({
    id: 'vireva', name: 'Vireva',
    meta: { brand: 'Vireva', generic: 'Adjuvanted recombinant zoster-class vaccine', code: 'VX-205', therapyArea: 'Vaccines', family: 'Adult course and stock', indication: 'Prevention of disease in adults 50+', lifecycle: 'Growth', archetype: 'Adult course · standing unvaccinated pool worked down and refilled by ageing-in', description: 'A protected stock rises towards a coverage ceiling; each year captures part of the gap; mortality and ageing move people out and in. Starts become a two-dose course with completion, then brand share and channels.', question: 'How long does the backlog last, what is the steady state after it, and how much does a booster recommendation add?',
      signals: [
        { id: 's1', date: '2026-11-05', source: 'NITAG & regulatory calendar', type: 'Recommendation', head: 'EU5 review body publishes a draft recommendation for adults 50+', detail: 'Positive for 65+; 50–64 limited to risk groups.', event: ev('sg1', 'EU5 restricts 50–64 to risk groups', 'Recommendation', Y(2027), { driver: 'sizeB' }, -0.35, 'step', { markets: ['EU5'] }) },
        { id: 's2', date: '2026-10-18', source: 'Claims', type: 'Demand', head: 'Dose-2 completion falling in pharmacy for three quarters', detail: '69% vs 72% assumed.', event: ev('sg3', 'Lower dose-2 completion', 'Demand', Y(2026), { driver: 'comp' }, -0.025, 'step', { effect: 'add', markets: ['US'] }) }] },
    timeline: { start: '2022-01', end: '2036-12', yearStartMonth: 1 },
    markets: [{ id: 'US', name: 'United States' }, { id: 'EU5', name: 'EU5', note: 'DE, FR, IT, ES, UK' }, { id: 'JP', name: 'Japan' }], channels: ch,
    drivers: toDict(drivers), flow: { roots: [root('A', 'Adults 65+'), root('B', 'Adults 50–64')] },
    events: [
      ev('e1', 'Second adjuvanted competitor launches', 'Competitor launch', Y(2028), { driver: 'share' }, -0.22, 'ramp', { rampMonths: 36, source: 'Competitor Phase 3 timeline' }),
      ev('e3', 'Recommendation extended to at-risk adults 50–64', 'Recommendation', Y(2028), { driver: 'ceilB' }, 0.12, 'step', { enabled: false, source: 'NITAG agenda', confidence: 'low' }),
      ev('e4', 'Pharmacy network contracting win', 'Contracting', Y(2027), { driver: 'share' }, 0.05, 'step', { markets: ['US'], source: 'Signed agreement', confidence: 'high' }),
      ev('e5', 'Safety communication lowers uptake', 'Safety', Y(2028), { tag: 'capture' }, -0.06, 'ramp', { rampMonths: 24, enabled: false, source: 'Pharmacovigilance signal watch', confidence: 'low' })],
    scenarios: scen('The backlog depletes through 2028; a second competitor enters in 2028; no booster within the horizon.',
      { narrative: 'Recommendation extends to more at-risk adults and capture improves.', events: { e3: true }, multipliers: { capture: 1.12 } },
      { narrative: 'A safety communication slows uptake and the competitor takes share faster.', events: { e5: true }, multipliers: { share: 0.9 } }),
    uncertain: ['capture', 'capture1', 'ceilA', 'share', 'comp', 'price_c1', 'sizeA'],
    valuation: { margin: 0.7, wacc: 0.09, baseYear: 2026, windowStart: 2026, windowEnd: 2035 }
  });
}

/* ============================================================== 4. infant seasonal protection */
export function nestara(): Model {
  const ch = [{ id: 'c1', name: 'Public programme' }, { id: 'c2', name: 'Private and hospital' }];
  const phase = rotate([0, 0.03, 0.18, 0.28, 0.2, 0.15, 0.09, 0.04, 0.02, 0.01, 0, 0], 7);
  const drivers = [
    D('birth', 'Annual births', 'Population & burden', 'millions', { US: 3.6, EU5: 2.9 }, { path: growth({ US: -0.006, EU5: -0.012 }, '2026-07'), source: 'National vital statistics (2026)', confidence: 'high', status: 'locked', owner: 'Forecast lead', tags: ['births'] }),
    D('bornIn', 'Share of births occurring in season', 'Population & burden', 'pct', { US: 0.5, EU5: 0.5 }, { source: 'Monthly births × season window', confidence: 'high' }),
    D('capIn', 'Protection rate, infants born in season', 'Coverage & completion', 'pct', { US: 0.66, EU5: 0.5 }, { source: 'Birth-hospital administration', tags: ['coverage'] }),
    D('capCatch', 'Protection rate, infants born before the season', 'Coverage & completion', 'pct', { US: 0.42, EU5: 0.3 }, { source: 'Outpatient claims', status: 'draft', tags: ['coverage'] }),
    D('hr', 'High-risk share of last season’s cohort', 'Population & burden', 'pct', { US: 0.04, EU5: 0.035 }, { source: 'Registry: prematurity and comorbidity' }),
    D('cap2', 'Second-season uptake in high-risk children', 'Coverage & completion', 'pct', { US: 0.55, EU5: 0.4 }, { source: 'Early-season administration data', confidence: 'low', tags: ['coverage'] }),
    D('share', 'Brand share of infant protection', 'Competition & share', 'pct', { US: 0.7, EU5: 0.62 }, { source: 'Product-level administration data', tags: ['share'] }),
    D('launch', 'Brand launch season', 'Launch & timing', 'date', { US: '2023-07', EU5: '2024-07' }, { source: 'Approvals (actual)', confidence: 'high', status: 'locked', tags: ['launch'] }),
    D('t2p', 'Years to peak share', 'Competition & share', 'years', { US: 1, EU5: 1.5 }, { source: 'Seasonal launch analogs', tags: ['t2p'] }),
    D('mix_c1', 'Share of doses through the public programme', 'Channel & access', 'pct', { US: 0.5, EU5: 0.85 }, { source: 'Programme ordering data' }),
    ...commercial(ch, { cap: 2.4e6, capG: 0.1, woc: { US: 6, EU5: 5 }, retR: { US: 0.05, EU5: 0.03 }, price: [{ US: 340, EU5: 195 }, { US: 520, EU5: 260 }], priceG: [{ US: 0.02, EU5: 0 }, { US: 0.02, EU5: 0 }], gtn: [{ US: 0.03, EU5: 0.06 }, { US: 0.11, EU5: 0.08 }] })];
  const tail = (p: string) => [brandShare(p + '_br', 'share', 'fast', [channelSplit(p, ch, ['mix_c1', null])])];
  const births = N('births', 'Births this season', { type: 'population', driver: 'birth', scale: 1e6, mode: 'annual', shape: phase, tags: ['births'], children: [
    N('timing', 'Birth timing', { type: 'split', children: [
      mul('in', 'Born in season', [], { shareDriver: 'bornIn', children: [mul('pin', 'Protected at birth', [{ driver: 'capIn' }], { tags: ['patients'], children: tail('pin') })] } as never),
      mul('pre', 'Born before the season', [], { children: [mul('pc', 'Caught up at season start', [{ driver: 'capCatch' }], { tags: ['patients'], children: tail('pc') })] })] })] } as never);
  const second = N('b0', 'Last season’s cohort', { type: 'population', driver: 'birth', scale: 1e6, mode: 'annual', shape: phase, children: [
    N('lag', 'One season later', { type: 'delay', months: 12, children: [
      mul('hr', 'High-risk children', [{ driver: 'hr' }], { children: [mul('c2', 'Second-season dose', [{ driver: 'cap2' }], { tags: ['patients'], children: tail('c2') })] })] } as never)] } as never);
  const S = (y: number) => season(y, 7);
  return base({
    id: 'nestara', name: 'Nestara',
    meta: { brand: 'Nestara', generic: 'Long-acting infant RSV monoclonal antibody', code: 'VX-410', therapyArea: 'Vaccines', family: 'Infant seasonal protection', indication: 'Protection of infants through their first RSV season', lifecycle: 'Growth', archetype: 'Infant seasonal protection · birth cohorts split by timing relative to the season', description: 'Infants born in season are protected at birth; those born before are caught up at season start; high-risk children get a second-season dose a year later.', question: 'How fast does protection grow against the competing long-acting product and maternal vaccination, and is supply enough at season start?',
      signals: [{ id: 's1', date: '2026-11-06', source: 'Disease surveillance', type: 'Epidemiology', head: 'Season onset two weeks earlier than the 10-year median', detail: 'Early onset raises early-season demand.', event: ev('sg1', 'Early, strong season', 'Epidemiology', S(2026), { tag: 'coverage' }, 0.04, 'pulse', { pulseMonths: 12 }) }] },
    timeline: { start: '2022-07', end: '2036-06', yearStartMonth: 7 },
    markets: [{ id: 'US', name: 'United States' }, { id: 'EU5', name: 'EU5', note: 'DE, FR, IT, ES, UK' }], channels: ch,
    drivers: toDict(drivers), flow: { roots: [births, second] },
    events: [
      ev('e1', 'Second long-acting product launches (competitor)', 'Competitor launch', S(2027), { driver: 'share' }, -0.14, 'ramp', { rampMonths: 36, source: 'Competitor approval timeline' }),
      ev('e2', 'Maternal vaccination uptake grows', 'Competitor launch', S(2026), { driver: 'share' }, -0.06, 'ramp', { rampMonths: 48, source: 'Maternal immunisation survey' }),
      ev('e3', 'Catch-up window expanded to infants up to 12 months', 'Recommendation', S(2028), { driver: 'capCatch' }, 0.08, 'step', { enabled: false, confidence: 'low' }),
      ev('e5', 'Lot-release delay at start of season', 'Supply', S(2027), { driver: 'cap' }, -0.1, 'pulse', { pulseMonths: 12, enabled: false, confidence: 'low' })],
    scenarios: scen('A second long-acting competitor from 2027 and growing maternal vaccination trim share; supply is sufficient after 2025.',
      { narrative: 'The catch-up window widens and share holds.', events: { e3: true }, multipliers: { share: 1.05 } },
      { narrative: 'A lot-release delay in 2027/28 and faster competitor uptake reduce share.', events: { e5: true }, multipliers: { share: 0.9 } }),
    uncertain: ['capIn', 'capCatch', 'cap2', 'share', 'bornIn', 'birth', 'price_c1', 'price_c2'],
    valuation: { margin: 0.68, wacc: 0.09, baseYear: 2026, windowStart: 2026, windowEnd: 2035 }
  });
}

/* ============================================================== 5. adolescent age cohort with catch-up */
export function adolix(): Model {
  const ch = [{ id: 'c1', name: 'Public programme and school' }, { id: 'c2', name: 'Private and pharmacy' }];
  const drivers = [
    D('cohort', 'Annual 11–12-year-old cohort', 'Population & burden', 'millions', { US: 4.05, EU5: 4.9 }, { path: growth({ US: -0.004, EU5: -0.008 }), source: 'National population by single age (2026)', confidence: 'high', status: 'locked', owner: 'Forecast lead', tags: ['pop'] }),
    D('init', 'Adolescent vaccination initiation (any product)', 'Coverage & completion', 'pct', { US: 0.89, EU5: 0.7 }, { source: 'National immunisation survey (teen)', confidence: 'high', tags: ['start'] }),
    D('r2', 'Retention dose 1 → dose 2', 'Coverage & completion', 'pct', { US: 0.82, EU5: 0.9 }, { source: 'Survey; school programme records', tags: ['ret'] }),
    D('rB', 'Retention to booster at 16', 'Coverage & completion', 'pct', { US: 0.5, EU5: 0.6 }, { source: 'Survey: second-visit completion', confidence: 'low', status: 'draft', tags: ['ret'] }),
    D('pool', 'Catch-up starts per year', 'Population & burden', 'millions', { US: 1.0, EU5: 0.6 }, { path: growth({ US: -0.07, EU5: -0.07 }), source: 'Unvaccinated by single age × catch-up uptake', confidence: 'low', status: 'draft' }),
    D('share', 'Brand share of adolescent doses', 'Competition & share', 'pct', { US: 0.42, EU5: 0.34 }, { source: 'Conjoint + order-of-entry', confidence: 'low', status: 'draft', tags: ['share'] }),
    D('launch', 'Brand launch', 'Launch & timing', 'date', { US: '2027-01', EU5: '2028-01' }, { source: 'Regulatory timeline', tags: ['launch'] }),
    D('t2p', 'Years to peak share', 'Competition & share', 'years', { US: 4, EU5: 5 }, { source: 'Adolescent vaccine analogs', tags: ['t2p'] }),
    D('mix_c1', 'Share of doses through public and school programmes', 'Channel & access', 'pct', { US: 0.46, EU5: 0.8 }, { source: 'Channel analog' }),
    ...commercial(ch, { cap: 7.5e6, capG: 0.01, woc: { US: 6, EU5: 5 }, retR: { US: 0.02, EU5: 0.015 }, price: [{ US: 118, EU5: 52 }, { US: 192, EU5: 88 }], priceG: [{ US: 0.02, EU5: 0.005 }, { US: 0.02, EU5: 0.005 }], gtn: [{ US: 0.05, EU5: 0.08 }, { US: 0.16, EU5: 0.07 }] })];
  const tail = (p: string) => [brandShare(p + '_br', 'share', 's', [channelSplit(p, ch, ['mix_c1', null])])];
  const routine = N('coh', 'Age cohort (11–12 years)', { type: 'population', driver: 'cohort', scale: 1e6, mode: 'annual', tags: ['pop'], children: [
    mul('init', 'Start the series', [{ driver: 'init' }], { tags: ['patients'], children: [
      N('sched', 'Dose schedule', { type: 'schedule', variants: [{ label: 'Schedule', doses: [{ label: 'Dose 1', ageMonths: 0 }, { label: 'Dose 2', ageMonths: 6, retention: 'r2' }, { label: 'Booster at 16', ageMonths: 60, retention: 'rB' }] }], children: tail('r') } as never)] })] } as never);
  const catchup = N('cu', 'Catch-up starts', { type: 'population', driver: 'pool', scale: 1e6, mode: 'annual', children: [
    N('cusched', 'Catch-up course', { type: 'schedule', variants: [{ label: 'Course', doses: [{ label: 'Dose 1', ageMonths: 0 }, { label: 'Dose 2', ageMonths: 6, retention: 'r2' }] }], children: tail('c') } as never)] } as never);
  const Y = (y: number) => season(y, 1);
  return base({
    id: 'adolix', name: 'Adolix',
    meta: { brand: 'Adolix', generic: 'Pentavalent meningococcal conjugate vaccine', code: 'VX-520', therapyArea: 'Vaccines', family: 'Adolescent and age cohort', indication: 'Adolescent immunisation with a booster at 16', lifecycle: 'Pre-launch', archetype: 'Adolescent cohort · doses years apart and a declining catch-up pool', description: 'An age cohort enters each year and moves through a schedule with a booster five years later; a catch-up pool adds a declining stream of two-dose courses.', question: 'What does the launch curve look like through the booster echo, and how much is catch-up worth?' },
    timeline: { start: '2025-01', end: '2040-12', yearStartMonth: 1 },
    markets: [{ id: 'US', name: 'United States' }, { id: 'EU5', name: 'EU5', note: 'DE, FR, IT, ES, UK' }], channels: ch,
    drivers: toDict(drivers), flow: { roots: [routine, catchup] },
    events: [
      ev('e1', 'Fourth licensed entrant', 'Competitor launch', Y(2030), { driver: 'share' }, -0.15, 'ramp', { rampMonths: 36, confidence: 'low' }),
      ev('e2', 'School-based programmes adopted in more states and countries', 'Recommendation', Y(2028), { driver: 'init' }, 0.08, 'ramp', { rampMonths: 36 }),
      ev('e3', 'Single-dose schedule recommended', 'Schedule change', Y(2031), { driver: 'r2' }, -1, 'step', { enabled: false, confidence: 'low' })],
    scenarios: scen('Approval in 2027, routine recommendation, school programmes expand from 2028, and a fourth entrant arrives in 2030.',
      { narrative: 'Faster catch-up and stronger share as the broadest-coverage option.', multipliers: { pool: 1.3, share: 1.12 } },
      { narrative: 'A single-dose schedule is recommended and share stays low.', events: { e3: true }, multipliers: { share: 0.8 } }),
    uncertain: ['share', 'init', 'rB', 'pool', 'price_c1', 'price_c2', 'mix_c1'],
    valuation: { margin: 0.66, wacc: 0.09, baseYear: 2026, windowStart: 2027, windowEnd: 2036 }
  });
}

/* ============================================================== 6. programme and tender (emerging markets) */
export function tropira(): Model {
  const ch = [{ id: 'c1', name: 'Public tender' }, { id: 'c2', name: 'Private and travel' }];
  const G = ['LAC', 'AFR', 'SEA', 'MEN'] as const;
  const intro = { LAC: 2028, AFR: 2030, SEA: 2029, MEN: 2029 }, mat = { LAC: 0.76, AFR: 0.68, SEA: 0.8, MEN: 0.72 }, cy = { LAC: 3, AFR: 5, SEA: 4, MEN: 4 };
  const covPts: Record<string, Record<string, number>> = {}, campPts: Record<string, Record<string, number>> = {}, introPts: Record<string, Record<string, number>> = {};
  G.forEach(g => {
    covPts[g] = { [intro[g] - 1]: 0 };
    for (let i = 0; i <= cy[g]; i++) covPts[g][intro[g] + i] = +(mat[g] * Math.min(1, (i + 1) / cy[g])).toFixed(3);
    campPts[g] = { [intro[g]]: 1, [intro[g] + 1]: 0.6, [intro[g] + 2]: 0 };
    introPts[g] = { [intro[g]]: 1 };
  });
  const drivers = [
    D('target', 'Routine target cohort entering the programme', 'Population & burden', 'millions', { LAC: 10.5, AFR: 26, SEA: 24, MEN: 7.5 }, { path: growth({ LAC: -0.004, AFR: 0.018, SEA: 0.002, MEN: 0.005 }), source: 'UN WPP birth cohorts; programme target ages (2026)', confidence: 'high', status: 'locked', owner: 'Forecast lead', tags: ['pop'] }),
    D('cov', 'Routine coverage (introduction timing and ramp)', 'Coverage & completion', 'pct', { all: 0 }, { path: { method: 'points', points: covPts }, source: 'Programme introduction calendars; coverage of comparable vaccines', confidence: 'low', status: 'draft', tags: ['coverage'] }),
    D('ret2', 'Retention dose 1 → dose 2', 'Coverage & completion', 'pct', { all: 0.9 }, { source: 'Comparable two-dose programme vaccines', tags: ['ret'] }),
    D('waste', 'Wastage uplift (1 + open-vial wastage)', 'Coverage & completion', 'ratio', { LAC: 1.12, AFR: 1.2, SEA: 1.15, MEN: 1.12 }, { source: 'Programme wastage reports', confidence: 'high' }),
    D('win', 'Tender share (probability-weighted)', 'Competition & share', 'pct', { LAC: 0.55, AFR: 0.42, SEA: 0.5, MEN: 0.48 }, { source: 'Tender history, capacity and price position', confidence: 'low', status: 'draft', tags: ['share'] }),
    D('campSize', 'Campaign target (multi-age cohorts)', 'Population & burden', 'millions', { LAC: 52, AFR: 156, SEA: 120, MEN: 30 }, { source: 'Past multi-age campaigns' }),
    D('campPhase', 'Campaign phasing (share of target reached that year)', 'Policy & recommendation', 'pct', { all: 0 }, { path: { method: 'steps', points: campPts }, source: 'Introduction plans: year 1 full, year 2 at 60%' }),
    D('campCov', 'Campaign coverage', 'Coverage & completion', 'pct', { LAC: 0.8, AFR: 0.72, SEA: 0.78, MEN: 0.7 }, { source: 'Past campaign coverage surveys', tags: ['coverage'] }),
    D('outbreak', 'Expected reactive doses from outbreaks per year', 'Population & burden', 'millions', { LAC: 0.24, AFR: 0.9, SEA: 0.22, MEN: 0.08 }, { source: 'Outbreak frequency × past response campaigns', confidence: 'low', tags: ['outbreak'] }),
    D('introduced', 'Vaccine introduced in the national programme', 'Policy & recommendation', 'pct', { all: 0 }, { path: { method: 'steps', points: introPts }, source: 'National introduction calendars', confidence: 'medium' }),
    D('mix_c1', 'Share of demand through public tenders', 'Channel & access', 'pct', { LAC: 0.93, AFR: 0.98, SEA: 0.95, MEN: 0.9 }, { source: 'Channel analog' }),
    D('launch', 'Brand availability (prequalification)', 'Launch & timing', 'date', { all: '2028-01' }, { source: 'Prequalification timeline', tags: ['launch'] }),
    D('t2p', 'Years to full tender share', 'Competition & share', 'years', { all: 0.25 }, { source: 'Tender cycle', confidence: 'high', tags: ['t2p'] }),
    ...commercial(ch, { cap: 70e6, capG: 0.02, woc: { LAC: 8, AFR: 10, SEA: 8, MEN: 8 }, retR: { all: 0.01 }, retCredit: 0.6, price: [{ LAC: 11.5, AFR: 4.8, SEA: 8.5, MEN: 14 }, { LAC: 38, AFR: 22, SEA: 26, MEN: 45 }], priceG: [{ all: -0.015 }, { all: -0.015 }], gtn: [{ LAC: 0.03, AFR: 0.02, SEA: 0.03, MEN: 0.03 }, { all: 0.1 }] })];
  const course = (id: string, kids: FlowNode[]) => N(id, 'Two-dose course', { type: 'schedule', variants: [{ label: 'Course', doses: [{ label: 'Dose 1', ageMonths: 0 }, { label: 'Dose 2', ageMonths: 6, retention: 'ret2' }] }], children: kids } as never);
  const tail = (p: string) => [mul(p + '_w', 'Wastage uplift', [{ driver: 'waste' }], { children: [mul(p + '_win', 'Tender share', [{ driver: 'win', uptake: { launch: 'launch', t2p: 't2p', curve: 'linear' } }], { tags: ['brand'], children: [channelSplit(p, ch, ['mix_c1', null])] })] })];
  const roots: FlowNode[] = [
    N('rt', 'Routine cohort', { type: 'population', driver: 'target', scale: 1e6, mode: 'annual', tags: ['pop'], children: [mul('cv', 'Routine coverage', [{ driver: 'cov' }], { tags: ['patients'], children: [course('d1', tail('r'))] })] } as never),
    N('cp', 'Introduction campaign', { type: 'population', driver: 'campSize', scale: 1e6, mode: 'annual', children: [mul('cph', 'Campaign year', [{ driver: 'campPhase' }], { children: [mul('cc', 'Campaign coverage', [{ driver: 'campCov' }], { tags: ['patients'], children: [course('d2', tail('c'))] })] })] } as never),
    N('ob', 'Outbreak response', { type: 'population', driver: 'outbreak', scale: 1e6, mode: 'annual', children: [mul('obi', 'After introduction', [{ driver: 'introduced' }], { children: [mul('ob_win', 'Tender share', [{ driver: 'win', uptake: { launch: 'launch', t2p: 't2p', curve: 'linear' } }], { channel: 'c1', revenue: { price: 'price_c1', gtn: 'gtn_c1', channel: 'c1' } })] })] } as never)];
  const Y = (y: number) => season(y, 1);
  return base({
    id: 'tropira', name: 'Tropira',
    meta: { brand: 'Tropira', generic: 'Two-dose tropical disease vaccine', code: 'VX-640', therapyArea: 'Vaccines', family: 'Programme and tender', indication: 'Routine and campaign immunisation in endemic countries', lifecycle: 'Pre-launch', archetype: 'Programme & tender · introductions on a financing calendar, campaigns and tender awards', description: 'Countries introduce on a financing calendar; routine coverage ramps; introduction campaigns run for two years; outbreaks add reactive demand; tenders award a probability-weighted share.', question: 'How large is the tender business through 2036, and how sensitive is it to introduction timing and a second supplier?' },
    timeline: { start: '2026-01', end: '2038-12', yearStartMonth: 1 },
    markets: G.map(g => ({ id: g, name: { LAC: 'Latin America and Caribbean', AFR: 'Africa (alliance-supported)', SEA: 'South and South-East Asia', MEN: 'Middle East and North Africa' }[g] })), channels: ch,
    drivers: toDict(drivers), flow: { roots },
    events: [
      ev('e1', 'Second prequalified supplier enters tenders', 'Competitor launch', Y(2031), { driver: 'win' }, -0.22, 'ramp', { rampMonths: 36, source: 'Pipeline watch' }),
      ev('e2', 'Alliance co-financing approved for Africa', 'Financing', Y(2030), { driver: 'cov' }, 0.1, 'ramp', { rampMonths: 24, markets: ['AFR'], enabled: false, confidence: 'low' }),
      ev('e3', 'Large outbreak triggers emergency stockpile order', 'Outbreak', Y(2031), { driver: 'outbreak' }, 1.5, 'pulse', { pulseMonths: 12, enabled: false, confidence: 'low' }),
      ev('e5', 'Price cut to secure a multi-year tender', 'Contracting', Y(2030), { tag: 'price' }, -0.1, 'step', { enabled: false })],
    scenarios: scen('Staggered national introductions 2028–30, a second supplier from 2031, outbreak demand at expected value.',
      { narrative: 'Co-financing approved for Africa and a large outbreak triggers stockpile orders.', events: { e2: true, e3: true }, multipliers: { win: 1.1 } },
      { narrative: 'Introductions slip a year and a multi-year tender is won at a lower price.', events: { e5: true }, launchShiftMonths: 12, multipliers: { win: 0.9 } }),
    uncertain: ['win', 'campSize', 'campCov', 'waste', 'outbreak', 'price_c1', 'target'],
    valuation: { margin: 0.45, wacc: 0.1, baseYear: 2026, windowStart: 2027, windowEnd: 2036 }
  });
}

export const VACCINES = [hexara, aerovia, vireva, nestara, adolix, tropira];
