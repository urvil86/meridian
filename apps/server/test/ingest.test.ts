import { test } from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { parseFlatFile, parseNumber, parsePeriod, profile, autoMap, validate, mergeActuals } from '../src/ingest.ts';
import { readOnlySql, connect } from '../src/connectors.ts';
import { getTemplate } from '../src/templates.ts';
import { run } from '@meridian/engine';

const noAliases = { market: {}, node: {} };

test('numbers in the forms extracts actually use', () => {
  assert.equal(parseNumber('$1,234.50'), 1234.5); assert.equal(parseNumber('(1,200)'), -1200); assert.equal(parseNumber('12%'), 0.12);
  assert.equal(parseNumber('1.2M'), 1.2e6); assert.equal(parseNumber('3,5'), 3.5); assert.equal(parseNumber('1.234.567,8'), 1234567.8);
  assert.equal(parseNumber('€ 45k'), 45000); assert.equal(parseNumber('n/a'), null); assert.equal(parseNumber('Texas'), null);
});

test('periods in the forms extracts actually use', () => {
  const k = (v: unknown) => parsePeriod(v)?.key;
  assert.equal(k('2026-03'), '2026-03'); assert.equal(k('Mar-26'), '2026-03'); assert.equal(k('March 2026'), '2026-03'); assert.equal(k('2026M03'), '2026-03');
  assert.equal(k(202603), '2026-03'); assert.equal(k('15/03/2026'), '2026-03'); assert.equal(k('03/2026'), '2026-03'); assert.equal(k(46082), '2026-03');
  assert.deepEqual(parsePeriod('Q2 2026'), { key: '2026-04', grain: 'quarter' }); assert.deepEqual(parsePeriod('FY2027'), { key: '2027-01', grain: 'year' });
  assert.equal(parsePeriod('Region'), null);
});

test('a messy wide CSV: title rows, totals, months as columns, country names, units in thousands', async () => {
  const csv = [
    'Respivia weekly dose report',
    'Source: distributor panel; extracted 2026-10-02',
    '',
    'Country,Product,"Jan-26","Feb-26","Mar-26","Apr-26"',
    'United States,Respivia,"1,210","980",655,"410"',
    'USA,Competitor,"900","800",600,300',
    'Total,,"2,110","1,780",1255,710'
  ].join('\n');
  const [t] = await parseFlatFile(Buffer.from(csv), 'respivia doses (000s).csv');
  assert.deepEqual(t.columns, ['Country', 'Product', 'period', 'value']);
  assert.equal(t.rows.length, 8);
  assert.ok(t.notes.some(n => /Skipped 3 rows/.test(n)) && t.notes.some(n => /Dropped 1 total/.test(n)) && t.notes.some(n => /Unpivoted 4/.test(n)));
  const p = profile(t);
  assert.equal(p.find(c => c.name === 'period')!.type, 'period');
  const model = getTemplate('respivia')!.model;
  const m = autoMap(t, p, model, noAliases, 'respivia doses (000s)');
  assert.equal(m.market.column, 'Country');
  assert.equal(m.period.column, 'period'); assert.equal(m.value.column, 'value');
  assert.ok(m.open.includes('target'), 'block is ambiguous for a single-segment vaccine with three cohorts');
  assert.equal(m.value.scale, 1000, '(000s) in the file name');
  assert.equal(autoMap(t, p, model, noAliases, 'x.csv ' + (t.title || '')).value.scale, 1, 'no unit hint in this title');
  m.target = { kind: 'node', node: 'c75_doses' }; m.filter = { column: 'Product', equals: ['Respivia'] };
  const v = validate(t, m, model, noAliases);
  assert.equal(v.records.length, 4); assert.equal(v.records[0].value, 1_210_000); assert.equal(v.boundary, '2026-04');
  assert.ok(v.issues.some(i => /filtered out/.test(i.message)));
  const after = run(mergeActuals(model, v.records));
  assert.equal(after.nodes.c75_doses.US[after.months.indexOf('2026-01')], 1_210_000);
});

test('xlsx with a header below a logo row, Excel dates and a quarterly row', async () => {
  const wb = new ExcelJS.Workbook(), ws = wb.addWorksheet('Sales');
  ws.addRow(['ACME Pharma — confidential']); ws.addRow([]);
  ws.addRow(['Month', 'Market', 'Net sales USD']);
  ws.addRow([new Date(Date.UTC(2026, 0, 1)), 'US', 1000000]); ws.addRow([new Date(Date.UTC(2026, 1, 1)), 'Japan', 250000]); ws.addRow(['Q2 2026', 'US', 3000000]);
  const [t] = await parseFlatFile(Buffer.from(await wb.xlsx.writeBuffer()), 'sales.xlsx');
  assert.deepEqual(t.columns, ['Month', 'Market', 'Net sales USD']);
  const model = getTemplate('onc')!.model, m = autoMap(t, profile(t), model, noAliases);
  assert.equal(m.target.kind, 'net'); assert.equal(m.market.column, 'Market');
  const v = validate(t, m, model, noAliases);
  assert.equal(v.records.filter(r => r.month >= '2026-04' && r.month <= '2026-06').length, 3);
  assert.ok(v.issues.some(i => /spread evenly/.test(i.message)));
});

test('a wrong block or unit is caught by comparison with the plan', async () => {
  const model = getTemplate('onc')!.model, plan = run(model, { ignoreActuals: true });
  const i = plan.months.indexOf('2028-03'), pv = plan.nodes.A_access.US[i];
  const [t] = await parseFlatFile(Buffer.from(`month,market,starts\n2028-03,US,${pv * 1000}`), 'x.csv');
  const v = validate(t, { target: { kind: 'node', node: 'A_access' }, market: { column: 'market' }, period: { column: 'month' }, value: { column: 'starts' } }, model, noAliases);
  assert.ok(v.issues.some(x => x.level === 'error' && /× the plan/.test(x.message)));
});

test('read-only SQL guard', () => {
  assert.equal(readOnlySql('SELECT * FROM t;'), 'SELECT * FROM t');
  assert.ok(readOnlySql("with x as (select 1) select * from x where note = 'drop table'"));
  for (const bad of ['DELETE FROM t', 'select 1; drop table t', 'SELECT * INTO new FROM t; ', 'update t set a=1', 'CALL p()', '/* x */ insert into t values (1)', 'select * from t for update'])
    assert.throws(() => readOnlySql(bad), /allowed|statement/i, bad);
});

test('connectors: SQLite file end to end, REST warehouses by request shape', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const path = `/tmp/meridian-test-${process.pid}.db`, db = new DatabaseSync(path);
  db.exec("CREATE TABLE IF NOT EXISTS sales (month TEXT, market TEXT, units REAL); DELETE FROM sales; INSERT INTO sales VALUES ('2026-01','US',10),('2026-02','US',12)"); db.close();
  const c = connect('sqlite', { path }, {});
  assert.match(await c.test(), /Opened/);
  assert.deepEqual((await c.tables()).map(x => x.name), ['sales']);
  assert.deepEqual((await c.describe('sales')).map(x => x.name), ['month', 'market', 'units']);
  const q = await c.query('select * from sales order by month', 1);
  assert.deepEqual(q.rows, [['2026-01', 'US', 10]]);
  await assert.rejects(c.query('delete from sales'), /Only SELECT/);

  const calls: { url: string; body: any; headers: any }[] = [];
  const fake = (responses: unknown[]) => (async (url: string, init: RequestInit) => { calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null, headers: init?.headers }); return new Response(JSON.stringify(responses.shift()), { status: 200 }); }) as unknown as typeof fetch;
  const dbx = connect('databricks', { host: 'https://adb-1.azuredatabricks.net/', warehouseId: 'w1', catalog: 'main' }, { token: 't0k' },
    fake([{ statement_id: 's', status: { state: 'SUCCEEDED' }, manifest: { schema: { columns: [{ name: 'a' }] } }, result: { data_array: [['1']] } }]));
  const r1 = await dbx.query('select a from x', 10);
  assert.equal(calls[0].url, 'https://adb-1.azuredatabricks.net/api/2.0/sql/statements/');
  assert.equal(calls[0].body.warehouse_id, 'w1'); assert.equal(calls[0].body.statement, 'SELECT * FROM (select a from x) AS q LIMIT 10');
  assert.equal(calls[0].headers.authorization, 'Bearer t0k'); assert.deepEqual(r1.rows, [['1']]);
  const sf = connect('snowflake', { account: 'myorg-acct', warehouse: 'WH', database: 'DB', authType: 'pat' }, { token: 'pat' },
    fake([{ resultSetMetaData: { rowType: [{ name: 'A' }], partitionInfo: [{}] }, data: [['1']] }]));
  await sf.query('select 1 as a');
  assert.equal(calls[1].url, 'https://myorg-acct.snowflakecomputing.com/api/v2/statements');
  assert.equal(calls[1].headers['x-snowflake-authorization-token-type'], 'PROGRAMMATIC_ACCESS_TOKEN'); assert.equal(calls[1].body.warehouse, 'WH');
});

test('unit hints come from title rows and file names, not from stray letters', async () => {
  const model = getTemplate('respivia')!.model;
  const [t] = await parseFlatFile(Buffer.from('Weekly dose report (doses in 000s)\nMarket,Month,Doses\nUS,2027-01,12'), 'report.csv');
  assert.match(t.title || '', /in 000s/);
  assert.equal(autoMap(t, profile(t), model, noAliases, `report ${t.title}`).value.scale, 1000);
  assert.equal(autoMap(t, profile(t), model, noAliases, 'respivia_doses_000s.csv').value.scale, 1000);
  const [k] = await parseFlatFile(Buffer.from('Market,Month,Bookings\nUS,2027-01,12'), 'k.csv');
  assert.equal(autoMap(k, profile(k), model, noAliases, 'Market bookings').value.scale, 1, '"Market" and "Bookings" contain a k but are not a unit');
});
