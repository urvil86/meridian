/* Writes product templates to apps/server/templates/*.json.
 *  - the four drug assets from the original demo, converted to generic flow models (parity-tested in packages/engine)
 *  - six vaccine families built from the same blocks
 *  - a blank starter
 * Run: npm run templates -w @meridian/server */
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { run, validateModel, mulberry32, absMonth, type Model } from '@meridian/engine';
import { loadDemo, convert } from '../../../packages/engine/test/demo.ts';
import { VACCINES } from './vaccines.ts';

const OUT = fileURLToPath(new URL('../templates/', import.meta.url));
mkdirSync(OUT, { recursive: true });

/** Deterministic synthetic actuals: the plan × a bias with a little seasonality and noise, for the given nodes. */
function synthActuals(model: Model, nodeIds: string[], from: string, to: string, bias: Record<string, number>, seed: number) {
  const plan = run(model, { ignoreActuals: true });
  const rnd = mulberry32(seed), T0 = absMonth(model.timeline.start);
  const nodes: NonNullable<Model['actuals']>['nodes'] = {};
  for (const id of nodeIds) {
    nodes[id] = {};
    for (const g of model.markets.map(m => m.id)) {
      const s = plan.nodes[id]?.[g]; if (!s) continue;
      const out: Record<string, number> = {};
      for (let m = absMonth(from) - T0; m <= absMonth(to) - T0; m++) {
        if (s[m] <= 0) continue;
        const f = (bias[g] ?? 1) + 0.03 * Math.sin(m / 2.3) + (rnd() - 0.5) * 0.05;
        out[plan.months[m]] = +(s[m] * f).toFixed(2);
      }
      if (Object.keys(out).length) nodes[id][g] = out;
    }
  }
  model.actuals = { boundary: to, anchorWindow: 3, decayMonths: model.actuals?.decayMonths ?? 9, nodes };
}

interface TemplateFile { template: { id: string; name: string; family: string; therapyArea: string; description: string; kind: 'drug' | 'vaccine' | 'blank' }; model: Model; seedVersions?: { label: string; note: string; status: string; at: string; model: Model }[] }
const files: TemplateFile[] = [];

/* ---------------------------------------------------------------- drug assets from the demo */
const { assets } = loadDemo();
for (const a of assets) {
  const model = convert(a);
  const prev = convert({ ...a, drivers: a.versions[0].drivers, events: a.events.map((e: { id: string; on: boolean }) => ({ ...e, on: a.versions[0].eventsOn[e.id] ?? e.on })) });
  if (a.id === 'imm') synthActuals(model, ['UC_access', 'CD_access'], '2024-09', '2026-09', { US: 0.95, EU5: 1.04 }, 11);
  if (a.id === 'vac') synthActuals(model, ['c75_doses', 'c60_doses', 'c50_doses'], '2023-09', '2026-09', { US: 0.95 }, 12);
  if (a.id === 'vac') model.actuals!.decayMonths = 12;
  model.meta.status = 'In progress';
  files.push({
    template: { id: a.id === 'vac' ? 'respivia' : model.id, name: `${a.name} · ${a.ta}`, family: a.archetypeName, therapyArea: a.ta, description: a.archetypeDesc, kind: a.ta === 'Vaccines' ? 'vaccine' : 'drug' },
    model,
    seedVersions: [{ label: a.versionLabel, note: 'Submitted for the OP27 cycle', status: 'published', at: '2026-06-15T10:00:00Z', model: prev }]
  });
}
/* ---------------------------------------------------------------- vaccines */
for (const build of VACCINES) {
  const model = build();
  if (model.id === 'aerovia') synthActuals(model, ['brA', 'brB'], '2022-07', '2026-06', { US: 0.95, EU5: 1.06, JP: 0.93 }, 21);
  if (model.id === 'hexara') synthActuals(model, ['b1', 'b2'], '2022-01', '2026-09', { US: 0.96, EU5: 1.05 }, 22);
  files.push({ template: { id: model.id, name: `${model.name} · ${model.meta.family}`, family: String(model.meta.family), therapyArea: 'Vaccines', description: String(model.meta.description), kind: 'vaccine' }, model });
}
/* ---------------------------------------------------------------- blank starter */
const blank: Model = {
  id: 'blank', name: 'New forecast',
  meta: { brand: 'New brand', indication: '', therapyArea: '', archetype: 'Patient flow · start from a simple funnel', description: 'One market, an incident population, a treated rate, brand share on an uptake curve, patients on therapy and priced units. Edit any block.' },
  timeline: { start: '2025-01', end: '2037-12', yearStartMonth: 1 }, currency: 'USD', volumeUnit: 'units',
  markets: [{ id: 'US', name: 'United States' }], channels: [],
  drivers: {
    pop: { id: 'pop', label: 'Total population', group: 'Epidemiology & funnel', unit: 'millions', kind: 'value', value: { US: 340 }, path: { method: 'growth', growth: { US: 0.005 }, step: 'annual' }, status: 'confirmed', confidence: 'high', source: 'Census' },
    inc: { id: 'inc', label: 'Incidence per 100k', group: 'Epidemiology & funnel', unit: 'per100k', kind: 'value', value: { US: 20 }, status: 'needs', confidence: 'low' },
    treated: { id: 'treated', label: 'Diagnosed and treated', group: 'Epidemiology & funnel', unit: 'pct', kind: 'rate', value: { US: 0.6 }, status: 'needs', confidence: 'low' },
    share: { id: 'share', label: 'Peak brand share', group: 'Share & uptake', unit: 'pct', kind: 'rate', value: { US: 0.2 }, tags: ['share'], status: 'needs', confidence: 'low' },
    t2p: { id: 't2p', label: 'Years to peak share', group: 'Share & uptake', unit: 'years', kind: 'value', value: 4, tags: ['t2p'], status: 'confirmed', confidence: 'medium' },
    launch: { id: 'launch', label: 'Launch', group: 'Launch & timing', unit: 'date', kind: 'date', value: { US: '2027-01' }, tags: ['launch'], status: 'confirmed' },
    dot: { id: 'dot', label: 'Median months on therapy', group: 'Persistence & dosing', unit: 'months', kind: 'value', value: 12, status: 'needs', confidence: 'low' },
    unitsPerMonth: { id: 'unitsPerMonth', label: 'Units per patient-month', group: 'Persistence & dosing', unit: 'number', kind: 'value', value: 1, status: 'confirmed' },
    price: { id: 'price', label: 'Price per unit', group: 'Price & GTN', unit: 'currency', kind: 'value', value: { US: 5000 }, tags: ['price'], status: 'needs' },
    gtn: { id: 'gtn', label: 'Gross-to-net', group: 'Price & GTN', unit: 'pct', kind: 'rate', value: { US: 0.25 }, tags: ['gtn'], status: 'confirmed' }
  },
  flow: { roots: [{ id: 'pop', type: 'population', label: 'Total population', driver: 'pop', scale: 1e6, mode: 'level', children: [
    { id: 'inc', type: 'multiply', label: 'New cases per month', factors: [{ driver: 'inc' }], scale: 1e-5 / 12, measure: 'flow', children: [
      { id: 'treated', type: 'multiply', label: 'Diagnosed and treated', factors: [{ driver: 'treated' }], children: [
        { id: 'share', type: 'multiply', label: 'Brand starts', factors: [{ driver: 'share', uptake: { launch: 'launch', t2p: 't2p', curve: 's' }, max: 0.95 }], children: [
          { id: 'ot', type: 'persistence', label: 'Patients on therapy', duration: 'dot', tags: ['patients'], children: [
            { id: 'units', type: 'multiply', label: 'Units', measure: 'flow', factors: [{ driver: 'unitsPerMonth' }], revenue: { price: 'price', gtn: 'gtn' } }] }] }] }] }] }] },
  events: [], scenarios: [{ id: 'base', name: 'Base', kind: 'base', probability: 1, multipliers: {} }],
  valuation: { margin: 0.7, wacc: 0.09, baseYear: 2026, windowStart: 2027, windowEnd: 2036 },
  uncertain: ['inc', 'treated', 'share', 'dot', 'price'],
  groups: ['Epidemiology & funnel', 'Share & uptake', 'Persistence & dosing', 'Price & GTN', 'Launch & timing']
};
files.push({ template: { id: 'blank', name: 'Blank patient-flow model', family: 'Start from scratch', therapyArea: 'Any', description: String(blank.meta.description), kind: 'blank' }, model: blank });

/* ---------------------------------------------------------------- validate, smoke-run, write */
for (const f of files) {
  const issues = validateModel(f.model).filter(i => i.level === 'error');
  if (issues.length) throw new Error(`${f.template.id}: ${issues.map(i => `${i.where}: ${i.message}`).join('; ')}`);
  const r = run(f.model);
  const bad = r.checks.filter(c => c.level === 'fail');
  if (bad.length) throw new Error(`${f.template.id}: ${bad.map(c => c.label + ' ' + c.detail).join('; ')}`);
  console.log(`${f.template.id.padEnd(9)} ${f.template.family.slice(0, 44).padEnd(45)} cum ${r.kpis.window.join('–')}: $${(r.kpis.cumNet / 1e9).toFixed(2)}B  peak ${r.kpis.peakYear}  warn: ${r.checks.filter(c => c.level === 'warn').map(c => c.id).join(',') || '—'}`);
  writeFileSync(OUT + f.template.id + '.json', JSON.stringify(f, null, 1));
}
