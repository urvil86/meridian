import ExcelJS from 'exceljs';
import { run, compareScenarios, pick, calcSpec, type Model } from '@meridian/engine';

/** Excel workbook of a forecast: summary, annual by market, monthly, flow nodes, assumptions, events, scenarios, checks. */
export async function workbook(model: Model, scenarioId: string, meta: { forecast: string; version?: string; user: string }): Promise<Buffer> {
  const r = run(model, { scenarioId });
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Meridian'; wb.created = new Date();
  const money = '#,##0;[Red]-#,##0', pct = '0.0%';
  const head = (ws: ExcelJS.Worksheet) => { ws.getRow(1).font = { bold: true }; ws.views = [{ state: 'frozen', ySplit: 1, xSplit: 1 }]; };

  const s = wb.addWorksheet('Summary');
  s.columns = [{ width: 38 }, { width: 28 }];
  const rows: [string, string | number][] = [
    ['Forecast', meta.forecast], ['Version', meta.version || 'Working draft'], ['Scenario', model.scenarios.find(x => x.id === r.scenarioId)?.name || r.scenarioId],
    ['Run hash', r.hash], ['Exported by', meta.user], ['Exported at', new Date().toISOString()], ['Currency', model.currency], ['', ''],
    [`Cumulative net revenue ${r.kpis.window.join('–')}`, r.kpis.cumNet], ['Risk-adjusted cumulative net', r.kpis.cumNetRA], ['Peak net revenue', r.kpis.peakNet],
    ['Peak year', r.kpis.peakYear ?? ''], [`Peak ${model.volumeUnit}`, r.kpis.peakVolume]];
  rows.forEach(x => s.addRow(x));
  for (let i = 9; i <= 14; i++) s.getCell(`B${i}`).numFmt = money;

  const a = wb.addWorksheet('Annual');
  a.addRow(['Market', 'Measure', ...r.annual.map(x => x.label)]);
  const measures: [keyof (typeof r.annual)[0], string][] = [['net', 'Net revenue'], ['netRA', 'Risk-adjusted net'], ['gross', 'Gross sales'], ['gtn', 'Gross-to-net'], ['returns', 'Returns credit'], ['volume', `Volume (${model.volumeUnit})`], ['demand', 'Unconstrained demand'], ['lost', 'Lost to supply'], ['actualMonths', 'Months of actuals']];
  for (const [g, rowsG] of [['All markets', r.annual], ...Object.entries(r.annualByMarket)] as [string, typeof r.annual][])
    for (const [k, l] of measures) a.addRow([g, l, ...rowsG.map(x => x[k] as number)]);
  a.columns.forEach((c, i) => { c.width = i < 2 ? 24 : 15; if (i >= 2) c.numFmt = money; });
  head(a);

  const m = wb.addWorksheet('Monthly');
  m.addRow(['Month', 'Net revenue', 'Gross', 'GTN', 'Returns', 'Volume', 'Demand', 'Administered', 'Shipments', 'Actual?', ...r.markets.map(g => `Net · ${g}`)]);
  r.months.forEach((mo, i) => m.addRow([mo, r.total.net[i], r.total.gross[i], r.total.gtn[i], r.total.returns[i], r.total.volume[i], r.total.demand[i], r.total.administered[i], r.total.shipments[i], r.total.actual[i] ? 'actual' : '', ...r.markets.map(g => r.byMarket[g].net[i])]));
  m.columns.forEach((c, i) => { c.width = i ? 15 : 10; if (i && i !== 9) c.numFmt = money; });
  head(m);

  const f = wb.addWorksheet('Flow');
  f.addRow(['Block', 'Type', 'Measure', 'Market', ...r.periods.map(p => p.label)]);
  for (const id of Object.keys(r.nodeMeta)) {
    const nm = r.nodeMeta[id];
    for (const g of ['ALL', ...r.markets]) if (r.nodeAnnual[id]?.[g]) f.addRow([' '.repeat(nm.depth * 2) + nm.label, nm.type, nm.measure === 'level' ? 'average' : 'total', g === 'ALL' ? 'All' : g, ...r.nodeAnnual[id][g]]);
  }
  f.columns.forEach((c, i) => { c.width = i === 0 ? 44 : i < 4 ? 11 : 14; if (i >= 4) c.numFmt = '#,##0'; });
  head(f);

  // the calculation specification: every step's formula in words with its annual values, so each number can be re-derived
  const cs = wb.addWorksheet('Calculation');
  cs.addRow(['Step', 'Stage', 'Formula', 'Assumptions used', ...r.periods.map(p => 'All markets ' + p.label)]);
  const yearly = (id: string): number[] => {
    if (r.nodeAnnual[id]) return r.nodeAnnual[id].ALL;
    const sum = (k: 'volume' | 'gross' | 'gtn' | 'net' | 'shipments') => r.annual.map(x => x[k]);
    if (id === '@units') return sum('volume'); if (id === '@net') return sum('net'); if (id === '@exf') return sum('shipments');
    const [k, leaf] = id.slice(1).split(':'), st = r.streams[leaf]; if (!st) return [];
    return r.periods.map(p => Object.values(st).reduce((t, x) => { let v = 0; for (let i = p.startMonth; i <= p.endMonth; i++) v += (x as never as Record<string, number[]>)[k][i]; return t + v; }, 0));
  };
  for (const row of calcSpec(model)) cs.addRow([row.label, row.stage || '', row.formula, row.drivers.map(x => model.drivers[x]?.label || x).join('; '), ...yearly(row.id)]);
  cs.columns.forEach((c, i) => { c.width = [34, 16, 90, 40][i] ?? 15; if (i >= 4) c.numFmt = '#,##0'; });
  cs.getColumn(3).alignment = { wrapText: true, vertical: 'top' };
  head(cs);

  const ad = wb.addWorksheet('Adjustments');
  ad.addRow(['Step', 'Market', 'Period', 'Value', 'Reason', 'By', 'When']);
  for (const x of model.adjustments || []) ad.addRow([r.nodeMeta[x.node]?.label || x.node, x.market, x.period, x.value, x.reason || '', x.by || '', x.at || '']);
  ad.columns.forEach((c, i) => { c.width = [34, 9, 10, 14, 60, 18, 22][i]; });
  head(ad);

  const d = wb.addWorksheet('Assumptions');
  d.addRow(['Id', 'Assumption', 'Group', 'Unit', ...model.markets.map(g => g.id), 'Time path', 'Source', 'Confidence', 'Status', 'Owner']);
  for (const dr of Object.values(model.drivers)) {
    d.addRow([dr.id, dr.label, dr.group || '', dr.unit, ...model.markets.map(g => { const v = pick(dr.value as never, g.id); return v == null ? '' : v as never; }),
      dr.path ? JSON.stringify(dr.path) : 'flat', dr.source || '', dr.confidence || '', dr.status || '', dr.owner || '']);
  }
  d.columns.forEach((c, i) => { c.width = [16, 46, 22, 10][i] ?? 14; });
  head(d);

  const e = wb.addWorksheet('Events');
  e.addRow(['Id', 'Event', 'Type', 'Date', 'Target', 'Effect', 'Magnitude', 'Shape', 'Markets', 'Scenarios', 'On', 'Source']);
  for (const x of model.events) e.addRow([x.id, x.name, x.type || '', x.date, x.target.driver || (x.target.tag ? '#' + x.target.tag : (x.nodes || []).join(',')), x.effect, x.magnitude, x.shape, (x.markets || []).join(','), (x.scenarios || []).join(','), x.enabled ? 'yes' : 'no', x.source || '']);
  e.columns.forEach((c, i) => { c.width = i === 1 ? 50 : 13; });
  head(e);

  const c = compareScenarios(model);
  const sc = wb.addWorksheet('Scenarios');
  sc.addRow(['Scenario', 'Probability', `Cumulative net ${r.kpis.window.join('–')}`, 'Peak net', ...c.labels]);
  c.rows.forEach(x => sc.addRow([x.name, x.probability ?? '', x.kpis.cumNet, x.kpis.peakNet, ...x.annualNet]));
  if (c.weighted) sc.addRow(['Probability-weighted', 1, c.weightedKpis!.cumNet, c.weightedKpis!.peakNet, ...c.weighted]);
  sc.columns.forEach((col, i) => { col.width = i ? 15 : 24; if (i === 1) col.numFmt = pct; else if (i) col.numFmt = money; });
  head(sc);

  const q = wb.addWorksheet('Checks');
  q.addRow(['Check', 'Result', 'Detail']);
  r.checks.forEach(x => q.addRow([x.label, x.level, x.detail || '']));
  q.columns = [{ width: 60 }, { width: 10 }, { width: 80 }];
  head(q);

  return Buffer.from(await wb.xlsx.writeBuffer());
}
