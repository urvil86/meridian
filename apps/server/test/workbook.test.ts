/* Rebuilding a forecast from an Excel model: the deterministic reader, linking assumptions to rows, and the API. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { openDb } from '../src/db.ts';
import { createApp } from '../src/app.ts';
import { seedIfEmpty } from '../src/seed.ts';
import { bookFromBuffer, digest, traceCell } from '../src/workbook.ts';
import { expandWorkbookOps, sourceOf, reconcile, coverage } from '../src/source-model.ts';
import { applyFlowOps } from '../src/flow-ops.ts';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** A tiny model laid out the way forecasters do: labels in column B, months across row 2, inputs and formulas by row. */
async function sampleWorkbook(): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const notes = wb.addWorksheet('Forecast Flow');
  notes.getCell('B2').value = 'Population → Diagnosed → Net sales';
  const ws = wb.addWorksheet('Calc');
  ws.getCell('B2').value = 'Parameter';
  for (let i = 0; i < 24; i++) ws.getCell(2, 3 + i).value = new Date(Date.UTC(2026, i, 1));
  ws.getCell('B3').value = 'A. EPIDEMIOLOGY';
  ws.getCell('B4').value = 'Population'; ws.getCell('B5').value = 'Diagnosed %'; ws.getCell('B6').value = 'Diagnosed patients';
  ws.getCell('B7').value = 'Price ($)'; ws.getCell('B8').value = 'Net Sales (Mn $)'; ws.getCell('B9').value = 'Share of diagnosed';
  ws.getCell('A9').value = 0.25;
  // a launch bolus that runs three months, and a constant parked in one timeline column
  ws.getCell('B10').value = 'Bolus patients'; for (const i of [2, 3, 4]) ws.getCell(10, 3 + i).value = 9 - i;
  ws.getCell('B11').value = 'Mortality multiplier'; ws.getCell(11, 5).value = 1.5;
  for (let i = 0; i < 24; i++) {
    const c = 3 + i, col = ws.getColumn(c).letter, pop = 1000 + 10 * i, dx = 0.5, price = 100;
    ws.getCell(4, c).value = pop; ws.getCell(5, c).value = dx; ws.getCell(7, c).value = price;
    ws.getCell(6, c).value = { formula: `${col}4*${col}5`, result: pop * dx } as ExcelJS.CellFormulaValue;
    ws.getCell(8, c).value = { formula: `${col}6*${col}7/10^6`, result: pop * dx * price / 1e6 } as ExcelJS.CellFormulaValue;
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

test('the reader finds the timeline, inputs, calculations in words and the revenue line', async () => {
  const book = await bookFromBuffer(await sampleWorkbook()), d = digest(book, 'sample.xlsx');
  assert.equal(d.start, '2026-01'); assert.equal(d.end, '2027-12'); assert.equal(d.grain, 'month');
  const row = (n: number) => d.rows.find(r => r.sheet === 'Calc' && r.row === n)!;
  assert.equal(row(3).kind, 'header');
  assert.equal(row(4).kind, 'input');
  assert.equal(row(6).kind, 'calc');
  assert.equal(row(6).words, '[Population] × [Diagnosed %]');
  assert.equal(row(6).years![0].sum, Array.from({ length: 12 }, (_, i) => (1000 + 10 * i) * 0.5).reduce((a, b) => a + b, 0));
  assert.equal(d.outputs[0].label, 'Net Sales (Mn $)'); assert.equal(d.outputs[0].scale, 1e6);
  assert.match(d.sheets.find(s => s.name === 'Forecast Flow')!.text!, /Population → Diagnosed/);
  const t = traceCell(book, 'Calc!D8') as { words: string; reads: { label: string }[] };
  assert.equal(t.words, '[Diagnosed patients] × [Price ($)]/10^6');
  assert.deepEqual(t.reads.map(x => x.label), ['Diagnosed patients', 'Price ($)']);
});

test('create from Excel: the workbook is kept as the source, rows link to assumptions, and the forecast reconciles', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mer-'));
  const db = openDb(':memory:'); seedIfEmpty(db, 'test-password-1', () => {});
  const app = createApp(db, { dataDir: dir });
  const H = { 'x-meridian': '1' };
  const r = await app.request('/api/auth/login', { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify({ email: 'forecaster@meridian.local', password: 'test-password-1' }) });
  const cookie = r.headers.get('set-cookie')!.split(';')[0];
  const fd = new FormData(); fd.append('file', new File([await sampleWorkbook()], 'Sample_Model.xlsx')); fd.append('name', 'Sample from Excel');
  const made = await app.request('/api/forecasts/from-excel', { method: 'POST', headers: { ...H, cookie }, body: fd });
  assert.equal(made.status, 200, await made.clone().text());
  const { id } = await made.json() as { id: string };
  const f = await (await app.request(`/api/forecasts/${id}`, { headers: { cookie } })).json() as { model: import('@meridian/engine').Model };
  assert.equal(f.model.timeline.start, '2026-01'); assert.equal(f.model.meta.sourceWorkbook, 'Sample_Model.xlsx');
  const src = sourceOf(db, id)!;
  assert.equal(src.target?.label, 'Net Sales (Mn $)');
  // linking: the server copies the row month by month and records the cell as the source
  const ops = await expandWorkbookOps(src, f.model, [
    { op: 'add_driver', driver: { id: 'popx', label: 'Population', unit: 'count', value: 0 } },
    { op: 'from_workbook', id: 'popx', ref: 'Calc!4' },
    { op: 'add_driver', driver: { id: 'shr', label: 'Share', unit: 'pct', kind: 'rate', value: 0 } },
    { op: 'from_workbook', id: 'shr', ref: 'Calc!A9' },
    { op: 'add_driver', driver: { id: 'bol', label: 'Bolus', unit: 'count', value: 0 } },
    { op: 'from_workbook', id: 'bol', ref: 'Calc!10' },
    { op: 'add_driver', driver: { id: 'mul', label: 'Multiplier', unit: 'ratio', value: 0 } },
    { op: 'from_workbook', id: 'mul', ref: 'Calc!11' }
  ]);
  const m = applyFlowOps(f.model, ops);
  const months = (2027 - 2026 + 1) * 12;
  assert.equal(m.drivers.popx.path?.method, 'monthly');
  assert.equal(m.drivers.popx.path!.series![m.markets[0].id].length, months);
  assert.equal(m.drivers.popx.path!.series![m.markets[0].id][13], 1130);
  assert.match(String(m.drivers.popx.source), /^Workbook: Sample_Model\.xlsx · Calc!4 · Population/);
  assert.equal(m.drivers.shr.value, 0.25);
  // blanks inside the workbook's timeline are 0, as in Excel: the bolus stops instead of running on
  assert.deepEqual(m.drivers.bol.path!.series![m.markets[0].id].slice(0, 7), [0, 0, 7, 6, 5, 0, 0]);
  assert.equal(m.drivers.bol.path!.series![m.markets[0].id][23], 0);
  // one number on the row is a constant everywhere
  assert.ok(m.drivers.mul.path!.series![m.markets[0].id].every(v => v === 1.5));
  await assert.rejects(() => expandWorkbookOps(src, f.model, [{ op: 'from_workbook', id: 'nope', ref: 'Calc!4' }]), /existing assumption/);
  await assert.rejects(() => expandWorkbookOps(src, f.model, [{ op: 'add_driver', driver: { id: 'z', label: 'Z', unit: 'count', value: 0 } }, { op: 'from_workbook', id: 'z', ref: 'Calc!3' }]), /no numbers/);
  // reconciliation compares by year
  const rec = reconcile(f.model, src.digest, src.target!);
  assert.deepEqual(rec.years.map(y => y.year), [2026, 2027]);
  assert.ok(Math.abs(rec.years[0].excel - Array.from({ length: 12 }, (_, i) => (1000 + 10 * i) * 0.5 * 100).reduce((a, b) => a + b, 0)) < 1e-6);
  const api = await (await app.request(`/api/forecasts/${id}/source`, { headers: { cookie } })).json() as { filename: string; reconciliation: { years: unknown[] } };
  assert.equal(api.filename, 'Sample_Model.xlsx'); assert.equal(api.reconciliation.years.length, 2);
  const bad = new FormData(); bad.append('file', new File([Buffer.from('a,b')], 'x.csv'));
  assert.equal((await app.request('/api/forecasts/from-excel', { method: 'POST', headers: { ...H, cookie }, body: bad })).status, 422);
});

test('a workbook with a chart in it still reads (charts carry no numbers and are dropped)', async () => {
  const JSZip = (await import('jszip')).default;
  const zip = await JSZip.loadAsync(await sampleWorkbook());
  const sheet = Object.keys(zip.files).find(n => /^xl\/worksheets\/sheet\d+\.xml$/.test(n) && n.endsWith('2.xml'))!;
  // a chart anchored on the Calc sheet, written the way some tools do (default namespace, no xdr: prefix)
  zip.file('xl/drawings/drawing1.xml', '<wsDr xmlns="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"><oneCellAnchor><from><col>0</col><colOff>0</colOff><row>12</row><rowOff>0</rowOff></from><ext cx="6480000" cy="2880000"/><graphicFrame><nvGraphicFramePr><cNvPr id="1" name="Chart 1"/><cNvGraphicFramePr/></nvGraphicFramePr><xfrm/><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:id="rId1"/></a:graphicData></a:graphic></graphicFrame><clientData/></oneCellAnchor></wsDr>');
  zip.file('xl/drawings/_rels/drawing1.xml.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart1.xml"/></Relationships>');
  zip.file('xl/charts/chart1.xml', '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"/>');
  const rels = sheet.replace('worksheets/', 'worksheets/_rels/') + '.rels';
  zip.file(rels, '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdD1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing1.xml"/></Relationships>');
  const x = await zip.file(sheet)!.async('string');
  zip.file(sheet, x.replace('</worksheet>', '<drawing xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:id="rIdD1"/></worksheet>'));
  const buf = await zip.generateAsync({ type: 'nodebuffer' });
  await assert.rejects(() => new ExcelJS.Workbook().xlsx.load(buf as unknown as ArrayBuffer), /anchors/, 'ExcelJS on its own trips over this chart');
  const d = digest(await bookFromBuffer(buf), 'Charted.xlsx');
  assert.equal(d.start, '2026-01');
  assert.equal(d.outputs[0]?.label, 'Net Sales (Mn $)');
});

test('coverage lists the inputs the calculations read and which are already assumptions', async () => {
  const wb = new ExcelJS.Workbook();
  const inp = wb.addWorksheet('Inputs');
  inp.getCell('B3').value = 'Diagnosis rate'; inp.getCell('C3').value = 0.6;
  inp.getCell('B4').value = 'Price per pack'; inp.getCell('C4').value = 120;
  const ws = wb.addWorksheet('Calc');
  ws.getCell('B2').value = 'Parameter';
  for (let i = 0; i < 24; i++) ws.getCell(2, 3 + i).value = new Date(Date.UTC(2026, i, 1));
  ws.getCell('B4').value = 'Population'; ws.getCell('B5').value = 'Diagnosed'; ws.getCell('B6').value = 'Net sales (Mn $)';
  for (let i = 0; i < 24; i++) {
    const c = 3 + i, col = ws.getColumn(c).letter;
    ws.getCell(4, c).value = 1000;
    ws.getCell(5, c).value = { formula: `${col}4*Inputs!$C$3`, result: 600 } as ExcelJS.CellFormulaValue;
    ws.getCell(6, c).value = { formula: `${col}5*Inputs!$C$4/10^6`, result: 0.072 } as ExcelJS.CellFormulaValue;
  }
  const d = digest(await bookFromBuffer(Buffer.from(await wb.xlsx.writeBuffer())), 'Inputs.xlsx');
  const empty = { drivers: {} } as unknown as import('@meridian/engine').Model;
  const c0 = coverage(d, empty);
  assert.equal(c0.total, 2); assert.equal(c0.captured, 0);
  assert.deepEqual(c0.inputs.map(i => i.label), ['Diagnosis rate', 'Price per pack']);
  const linked = { drivers: { dx: { id: 'dx', label: 'Diagnosed', value: 0.6, source: 'Workbook: Inputs.xlsx · Inputs!C3 · Diagnosis rate' } } } as unknown as import('@meridian/engine').Model;
  const c1 = coverage(d, linked);
  assert.equal(c1.captured, 1); assert.equal(c1.inputs.find(i => i.label === 'Price per pack')?.captured, false);
});
