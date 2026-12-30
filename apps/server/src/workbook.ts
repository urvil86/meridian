/* Reading a forecaster's Excel model so the Agent can rebuild it here. Everything in this file is deterministic:
 * it finds each sheet's timeline (a row of consecutive months or years), the label of every row, which rows are
 * typed inputs and which are calculations, the formula of each calculation in words ("[fALS Diagnosed patients] =
 * [ALS Incident Patients] × [fALS Diagnosis Rate %] × [fALS % of ALS = 0.083]"), and every row's values by year.
 * The Agent reads this through tools, links assumptions to workbook rows (the numbers are copied here, not typed by
 * the model), and the forecast is reconciled against the workbook's own revenue line. Macros are never run: only the
 * cached results Excel saved with the file are read. */
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { readFileSync, statSync } from 'node:fs';

export type Val = number | string | boolean | null;
export interface Timeline { row: number; cols: number[]; periods: string[]; grain: 'month' | 'year' }
export interface SheetInfo { name: string; hidden: boolean; rows: number; cols: number; formulas: number; timeline?: Timeline; text?: string }
export interface RowInfo {
  sheet: string; row: number; label: string;
  kind: 'calc' | 'input' | 'link' | 'scalar' | 'table' | 'header';
  /** the representative formula, its cell, and the same formula in words */
  cell?: string; formula?: string; words?: string; variants?: number;
  /** scalar rows: the single value; table rows: the cells */
  value?: Val; cells?: { ref: string; head?: string; value: Val; formula?: string }[];
  /** timeline rows: values by year (sum, average and last month for monthly sheets) */
  years?: { year: number; sum: number; avg: number; end: number }[];
  unit?: string; first?: string; last?: string;
}
export interface Digest { filename: string; sheets: SheetInfo[]; rows: RowInfo[]; outputs: Output[]; start?: string; end?: string; grain?: 'month' | 'year' }
export interface Output { ref: string; label: string; scale: number; agg: 'sum' | 'avg' | 'end'; compare: 'net' | 'gross' | 'volume'; why: string }

/* ---------------------------------------------------------------- cells and addresses */
export const colName = (c: number) => { let s = ''; while (c > 0) { const m = (c - 1) % 26; s = String.fromCharCode(65 + m) + s; c = Math.floor((c - 1) / 26); } return s; };
export const colNum = (s: string) => s.toUpperCase().split('').reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0);
const q = (sheet: string) => (/^[A-Za-z_][\w.]*$/.test(sheet) ? sheet : `'${sheet.replace(/'/g, "''")}'`);
export const addr = (sheet: string, c: number, r: number) => `${q(sheet)}!${colName(c)}${r}`;
const ym = (d: Date) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;

function valueOf(v: unknown): Val {
  if (v == null) return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString().slice(0, 10);
  if (typeof v === 'object') {
    const o = v as { result?: unknown; text?: string; richText?: { text: string }[]; error?: string; hyperlink?: string };
    if ('result' in o || 'formula' in o || 'sharedFormula' in o) return valueOf(o.result);
    if (o.richText) return o.richText.map(x => x.text).join('');
    if (o.text != null) return o.text;
    if (o.error) return o.error;
    return null;
  }
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  return v as Val;
}
const asDate = (v: unknown): Date | null => {
  const x = v && typeof v === 'object' && 'result' in (v as object) ? (v as { result: unknown }).result : v;
  if (x instanceof Date) return Number.isNaN(x.getTime()) ? null : x;
  if (typeof x === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(x)) { const d = new Date(x); return Number.isNaN(d.getTime()) ? null : d; }
  return null;
};
const isText = (v: Val) => typeof v === 'string' && v.trim() !== '' && !/^-?[\d.,]+%?$/.test(v.trim());

/** A loaded workbook: cell access by sheet and address, with the formula Excel would show (shared formulas translated). */
export class Book {
  readonly sheets = new Map<string, ExcelJS.Worksheet>();
  readonly wb: ExcelJS.Workbook;
  constructor(wb: ExcelJS.Workbook) { this.wb = wb; wb.eachSheet(ws => this.sheets.set(ws.name, ws)); }
  sheet(name: string) { const n = [...this.sheets.keys()].find(k => k.toLowerCase() === name.toLowerCase()); return n ? this.sheets.get(n)! : undefined; }
  cell(sheet: string, c: number, r: number) {
    const ws = this.sheet(sheet); if (!ws) return { value: null as Val };
    const cell = ws.getRow(r).getCell(c);
    const raw = cell.value as unknown, f = (cell as unknown as { formula?: string }).formula;
    return { value: valueOf(raw), formula: f || undefined, raw };
  }
}

const cache = new Map<string, { at: number; book: Book }>();
/** Loads a workbook from disk, keeping the last few in memory (a large model takes about a second to read). */
export async function loadBook(path: string): Promise<Book> {
  const key = path + ':' + statSync(path).mtimeMs, hit = cache.get(key);
  if (hit) { hit.at = Date.now(); return hit.book; }
  const book = await bookFromBuffer(readFileSync(path));
  cache.set(key, { at: Date.now(), book });
  if (cache.size > 3) { const old = [...cache.entries()].sort((a, b) => a[1].at - b[1].at)[0][0]; cache.delete(old); }
  return book;
}
export async function bookFromBuffer(buf: Buffer): Promise<Book> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(await withoutDrawings(buf) as unknown as ArrayBuffer);
  return new Book(wb);
}

/** Charts, pictures and shapes carry no numbers, and ExcelJS fails on some of them ("reading 'anchors'"): drop them before reading. */
async function withoutDrawings(buf: Buffer): Promise<Buffer> {
  const zip = await JSZip.loadAsync(buf);
  const names = Object.keys(zip.files);
  if (!names.some(n => /^xl\/(drawings|charts)\//.test(n) && !/vmlDrawing/i.test(n))) return buf;
  for (const n of names) {
    // keep the VML drawings: they hold cell comments
    if (/^xl\/(drawings|charts|media)\//.test(n) && !/vmlDrawing/i.test(n)) zip.remove(n);
    else if (/^xl\/worksheets\/_rels\/.*\.rels$/.test(n)) {
      const x = await zip.file(n)!.async('string');
      zip.file(n, x.replace(/<Relationship\b[^>]*Type="[^"]*\/(drawing|chart|image)"[^>]*\/>/g, ''));
    } else if (/^xl\/worksheets\/[^/]+\.xml$/.test(n)) {
      const x = await zip.file(n)!.async('string');
      zip.file(n, x.replace(/<drawing\b[^>]*\/>/g, ''));
    } else if (n === '[Content_Types].xml') {
      const x = await zip.file(n)!.async('string');
      zip.file(n, x.replace(/<Override\b[^>]*PartName="\/xl\/(drawings|charts)\/[^"]*"[^>]*\/>/g, ''));
    }
  }
  return zip.generateAsync({ type: 'nodebuffer' });
}

/* ---------------------------------------------------------------- timelines */
/** The longest run of consecutive months (or years) in a header row near the top of the sheet. */
function findTimeline(ws: ExcelJS.Worksheet): Timeline | undefined {
  let best: Timeline | undefined;
  const maxR = Math.min(ws.rowCount, 40), maxC = Math.min(ws.columnCount, 800);
  for (let r = 1; r <= maxR; r++) {
    const row = ws.getRow(r);
    let run: { cols: number[]; periods: string[]; grain: 'month' | 'year' } | null = null;
    const close = () => {
      if (run && (run.grain === 'month' ? run.cols.length >= 12 : run.cols.length >= 5) && (!best || run.cols.length > best.cols.length)) best = { row: r, ...run };
      run = null;
    };
    for (let c = 1; c <= maxC; c++) {
      const raw = row.getCell(c).value as unknown, d = asDate(raw), v = valueOf(raw);
      if (d) {
        const p = ym(d);
        if (run && run.grain === 'month') {
          const last: string = run.periods[run.periods.length - 1], [y, m] = last.split('-').map(Number), nx: string = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
          if (p === nx) { run.cols.push(c); run.periods.push(p); continue; }
        }
        close(); run = { cols: [c], periods: [p], grain: 'month' }; continue;
      }
      if (typeof v === 'number' && Number.isInteger(v) && v >= 1990 && v <= 2100) {
        if (run && run.grain === 'year' && Number(run.periods[run.periods.length - 1]) + 1 === v) { run.cols.push(c); run.periods.push(String(v)); continue; }
        close(); run = { cols: [c], periods: [String(v)], grain: 'year' }; continue;
      }
      close();
    }
    close();
  }
  return best;
}

/* ---------------------------------------------------------------- formulas in words */
const REF = /(?<![A-Za-z_\d.$])(?:('(?:[^']|'')+'|[A-Za-z_][\w.]*)!)?(\$?)([A-Z]{1,3})\$?(\d+)(?::\$?([A-Z]{1,3})\$?(\d+))?(?![\w(])/g;
export interface Ref { sheet: string; c: number; r: number; c2?: number; r2?: number; text: string; absCol: boolean }
export function refsOf(formula: string, home: string): Ref[] {
  const out: Ref[] = [];
  for (const m of formula.replace(/"[^"]*"/g, '""').matchAll(REF)) {
    const sheet = m[1] ? m[1].replace(/^'|'$/g, '').replace(/''/g, "'") : home;
    out.push({ sheet, c: colNum(m[3]), r: Number(m[4]), ...(m[5] ? { c2: colNum(m[5]), r2: Number(m[6]) } : {}), text: m[0], absCol: m[2] === '$' });
  }
  return out;
}

export class Reader {
  private labels = new Map<string, Map<number, string>>();
  readonly timelines = new Map<string, Timeline | undefined>();
  readonly book: Book;
  constructor(book: Book) {
    this.book = book;
    for (const [name, ws] of book.sheets) this.timelines.set(name, findTimeline(ws));
  }
  timeline(sheet: string) { const ws = this.book.sheet(sheet); return ws ? this.timelines.get(ws.name) : undefined; }
  /** The text that names a row: the text cells left of the sheet's timeline (or the first few columns). */
  label(sheet: string, r: number): string {
    const ws = this.book.sheet(sheet); if (!ws) return '';
    let m = this.labels.get(ws.name); if (!m) this.labels.set(ws.name, (m = new Map()));
    if (m.has(r)) return m.get(r)!;
    const tl = this.timelines.get(ws.name), stop = tl ? tl.cols[0] - 1 : Math.min(ws.columnCount, 6);
    const parts: string[] = [], row = ws.getRow(r);
    for (let c = 1; c <= Math.max(1, stop); c++) { const v = valueOf(row.getCell(c).value); if (isText(v)) parts.push(String(v).trim().replace(/\s+/g, ' ')); }
    const s = parts.join(' · ').slice(0, 120);
    m.set(r, s); return s;
  }
  private series = new Map<string, boolean>();
  /** A row that runs along the timeline (numbers month after month), as opposed to a settings row that sits in those columns. */
  isSeries(sheet: string, r: number): boolean {
    const k = sheet.toLowerCase() + ':' + r; if (this.series.has(k)) return this.series.get(k)!;
    const tl = this.timeline(sheet); let n = 0, text = false;
    if (tl) for (const c of tl.cols.slice(0, 24)) { const v = this.book.cell(sheet, c, r).value; if (typeof v === 'number') n++; else if (isText(v)) text = true; }
    const ok = !!tl && n >= 3 && !text; this.series.set(k, ok); return ok;
  }
  /** A header above a cell in a table-like area (the nearest text a few rows up in the same column). */
  head(sheet: string, c: number, r: number): string | undefined {
    for (let k = r - 1; k >= Math.max(1, r - 12); k--) { const v = this.book.cell(sheet, c, k).value; if (isText(v)) return String(v).trim().slice(0, 40); }
    return undefined;
  }
  /** "[Label]" for a reference, relative to the column of the cell whose formula it appears in. */
  name(ref: Ref, home: string, homeCol: number): string {
    const tl = this.timeline(ref.sheet), lab = this.label(ref.sheet, ref.r);
    const where = ref.sheet.toLowerCase() === home.toLowerCase() ? '' : `${ref.sheet} › `;
    if (ref.c2 != null || ref.r2 != null) {
      if (ref.r2 === ref.r && lab) return `[${where}${lab} (${colName(ref.c)}:${colName(ref.c2!)})]`;
      return `[${ref.text}]`;
    }
    if (tl && tl.cols.includes(ref.c) && !ref.absCol && this.isSeries(ref.sheet, ref.r)) {
      const homeTl = this.timeline(home), i = tl.cols.indexOf(ref.c), j = homeTl ? homeTl.cols.indexOf(homeCol) : -1;
      const base = lab || `${ref.sheet}!row ${ref.r}`;
      if (j >= 0 && ref.sheet.toLowerCase() === home.toLowerCase()) {
        if (i === j) return `[${where}${base}]`;
        if (i === j - 1) return `[${where}${base} (previous ${tl.grain})]`;
      }
      return `[${where}${base} @ ${tl.periods[i]}]`;
    }
    const v = this.book.cell(ref.sheet, ref.c, ref.r).value, hd = this.head(ref.sheet, ref.c, ref.r);
    const h = lab && hd && !this.isSeries(ref.sheet, ref.r) && tl?.cols.includes(ref.c) ? `${lab} › ${hd}` : lab || hd || `${ref.sheet}!${colName(ref.c)}${ref.r}`;
    return `[${where}${h} = ${fmt(v)}]`;
  }
  words(formula: string, home: string, homeCol: number) {
    let s = formula.replace(/_xlfn\.|_xlws\./g, '');
    const refs = refsOf(s, home).sort((a, b) => b.text.length - a.text.length);
    const seen = new Map<string, string>();
    for (const rf of refs) if (!seen.has(rf.text)) seen.set(rf.text, this.name(rf, home, homeCol));
    s = s.replace(/"[^"]*"|(?<![A-Za-z_\d.$])(?:'(?:[^']|'')+'!|[A-Za-z_][\w.]*!)?\$?[A-Z]{1,3}\$?\d+(?::\$?[A-Z]{1,3}\$?\d+)?(?![\w(])/g, t => seen.get(t) ?? t);
    return s.replace(/\*/g, ' × ').replace(/\s+/g, ' ').slice(0, 400);
  }
}
const fmt = (v: Val) => typeof v === 'number' ? (Math.abs(v) >= 1e4 ? Math.round(v).toLocaleString('en-US') : String(+v.toPrecision(6))) : v == null ? '∅' : `"${String(v).slice(0, 30)}"`;
const unitOf = (label: string) => /\(mn|\$ ?mn|\(\$?m\)|millions?/i.test(label) ? 'millions' : /\bbn\b|billion/i.test(label) ? 'billions' : /%|rate|share/i.test(label) ? 'rate' : /\$|price|cost|wac/i.test(label) ? 'currency' : /month/i.test(label) ? 'months' : /patients?|population|pool/i.test(label) ? 'patients' : /dose|units?|vials?/i.test(label) ? 'units' : undefined;

/* ---------------------------------------------------------------- the digest */
export function digest(book: Book, filename: string): Digest {
  const rd = new Reader(book), rows: RowInfo[] = [], sheets: SheetInfo[] = [];
  for (const [name, ws] of book.sheets) {
    const tl = rd.timelines.get(name);
    let formulas = 0, maxR = 0, maxC = 0;
    ws.eachRow({ includeEmpty: false }, (row, r) => row.eachCell({ includeEmpty: false }, (cell, c) => { const v = cell.value as { formula?: string; sharedFormula?: string } | null; if (v && typeof v === 'object' && (v.formula || v.sharedFormula)) formulas++; maxR = Math.max(maxR, r); maxC = Math.max(maxC, c); }));
    const info: SheetInfo = { name, hidden: ws.state !== 'visible', rows: maxR, cols: maxC, formulas, ...(tl ? { timeline: tl } : {}) };
    // sheets of notes (a user guide, a drawn flow, an assumptions log) are read as text
    if (!tl && maxR * maxC < 20000) {
      const lines: string[] = [];
      ws.eachRow({ includeEmpty: false }, row => { const t: string[] = []; row.eachCell({ includeEmpty: false }, cell => { const v = valueOf(cell.value); if (v != null && String(v).trim()) t.push(String(v).trim()); }); if (t.length) lines.push(t.join(' | ')); });
      info.text = lines.join('\n').slice(0, 6000);
    }
    sheets.push(info);
    if (!tl && maxR * maxC > 60000) continue; // a big lookup block (a hidden control panel): skip rows, keep the sheet listed
    for (let r = 1; r <= maxR; r++) {
      if (tl && r <= tl.row) continue;
      const label = rd.label(name, r);
      const rowInfo = tl ? timelineRow(rd, name, r, label, tl) : tableRow(rd, name, r, label, maxC);
      if (rowInfo) rows.push(rowInfo);
    }
  }
  const main = sheets.filter(s => s.timeline?.grain === 'month').sort((a, b) => b.formulas - a.formulas)[0] || sheets.find(s => s.timeline);
  return { filename, sheets, rows, outputs: outputsOf(rows), ...(main?.timeline ? { start: main.timeline.periods[0], end: main.timeline.periods[main.timeline.periods.length - 1], grain: main.timeline.grain } : {}) };
}

function timelineRow(rd: Reader, sheet: string, r: number, label: string, tl: Timeline): RowInfo | null {
  const vals: Val[] = [], forms: (string | undefined)[] = [];
  for (const c of tl.cols) { const x = rd.book.cell(sheet, c, r); vals.push(x.value); forms.push(x.formula); }
  const nums = vals.filter(v => typeof v === 'number').length, texts = vals.filter(v => isText(v)).length, filled = vals.filter(v => v != null && v !== '').length;
  // cells left of the timeline that hold numbers (a starting value, a scalar like "fALS % of ALS = 0.083")
  const pre: { ref: string; head?: string; value: Val; formula?: string }[] = [];
  for (let c = 1; c < tl.cols[0]; c++) { const x = rd.book.cell(sheet, c, r); if (x.value != null && !isText(x.value)) pre.push({ ref: addr(sheet, c, r), head: rd.head(sheet, c, r), value: x.value, ...(x.formula ? { formula: x.formula } : {}) }); }
  if (!label && !filled && !pre.length) return null;
  const base = { sheet, row: r, label: label || `(row ${r})`, unit: unitOf(label) };
  if (!filled && !pre.length) return label ? { ...base, kind: 'header' } : null;
  if (texts > 0 || (nums && nums < 3 && filled < 3)) {
    // a small table sitting in the timeline columns (event settings), or a single starting value
    const cells = [...pre];
    tl.cols.forEach((c, i) => { if (vals[i] != null && vals[i] !== '' && cells.length < 12) cells.push({ ref: addr(sheet, c, r), head: rd.head(sheet, c, r), value: vals[i], ...(forms[i] ? { formula: forms[i] } : {}) }); });
    if (cells.length === 1 && !isText(cells[0].value)) {
      const x = cells[0];
      return { ...base, kind: 'scalar', cell: x.ref, value: x.value, ...(x.formula ? { formula: x.formula, words: rd.words(x.formula, sheet, colNum(x.ref.split('!')[1].replace(/\d+/g, ''))) } : {}) };
    }
    return { ...base, kind: 'table', cells: cells.map(x => ({ ...x, ...(x.formula ? { formula: x.formula.slice(0, 160) } : {}) })) };
  }
  if (!nums && pre.length) return { ...base, kind: 'scalar', cell: pre[0].ref, value: pre[0].value, ...(pre[0].formula ? { formula: pre[0].formula, words: rd.words(pre[0].formula, sheet, colNum(pre[0].ref.split('!')[1].replace(/\d+/g, ''))) } : {}) };
  // the representative formula: the second formula in the row (the first month often seeds the series differently)
  const fi = forms.map((f, i) => (f ? i : -1)).filter(i => i >= 0);
  const pickI = fi.length > 1 ? fi[1] : fi[0];
  const words = new Set<string>();
  for (const i of [fi[0], fi[1], fi[Math.floor(fi.length / 2)], fi[fi.length - 1]].filter(x => x != null)) words.add(rd.words(forms[i!]!, sheet, tl.cols[i!]));
  const years = byYear(tl, vals), firstI = vals.findIndex(v => typeof v === 'number' && v !== 0), lastI = vals.length - 1 - [...vals].reverse().findIndex(v => typeof v === 'number' && v !== 0);
  const out: RowInfo = { ...base, kind: fi.length === 0 ? 'input' : 'calc', years, ...(firstI >= 0 ? { first: tl.periods[firstI], last: tl.periods[lastI] } : {}) };
  if (pre.length) out.cells = pre;
  if (pickI != null) {
    const f = forms[pickI]!;
    out.cell = addr(sheet, tl.cols[pickI], r); out.formula = f.slice(0, 300); out.words = rd.words(f, sheet, tl.cols[pickI]);
    if (words.size > 1) out.variants = words.size;
    // a row that only repeats another row (=Inputs!C7, ='Scenario Manager'!C9) is a link
    if (/^\$?('?[^!]+'?!)?\$?[A-Z]{1,3}\$?\d+$/.test(f.trim()) && refsOf(f, sheet)[0]?.sheet.toLowerCase() !== sheet.toLowerCase()) out.kind = 'link';
  }
  return out;
}

function tableRow(rd: Reader, sheet: string, r: number, label: string, maxC: number): RowInfo | null {
  const cells: { ref: string; head?: string; value: Val; formula?: string }[] = [];
  for (let c = 1; c <= Math.min(maxC, 40) && cells.length < 12; c++) {
    const x = rd.book.cell(sheet, c, r);
    if (x.value == null || x.value === '' || (isText(x.value) && label.includes(String(x.value).trim()))) continue;
    cells.push({ ref: addr(sheet, c, r), head: rd.head(sheet, c, r), value: x.value, ...(x.formula ? { formula: x.formula.slice(0, 160) } : {}) });
  }
  if (!label && !cells.length) return null;
  if (!cells.length) return { sheet, row: r, label, kind: 'header' };
  return { sheet, row: r, label: label || `(row ${r})`, kind: 'table', cells, unit: unitOf(label) };
}

function byYear(tl: Timeline, vals: Val[]) {
  const m = new Map<number, number[]>();
  tl.periods.forEach((p, i) => { const y = Number(p.slice(0, 4)), v = vals[i]; if (!m.has(y)) m.set(y, []); m.get(y)!.push(typeof v === 'number' ? v : 0); });
  return [...m.entries()].map(([year, xs]) => ({ year, sum: xs.reduce((a, b) => a + b, 0), avg: xs.reduce((a, b) => a + b, 0) / xs.length, end: xs[xs.length - 1] }));
}

/** Rows that look like the model's revenue line, best first: what the rebuilt forecast is reconciled against. */
function outputsOf(rows: RowInfo[]): Output[] {
  const cand = rows.filter(r => r.kind === 'calc' && r.years && r.years.some(y => y.sum) && /(sales|revenue)/i.test(r.label) && !/price|growth|%/i.test(r.label));
  const score = (r: RowInfo) => (/\bnet\b/i.test(r.label) ? 4 : 0) + (/demand/i.test(r.label) ? 2 : 0) + (/ex-?factory/i.test(r.label) ? 1 : 0) + (/gross/i.test(r.label) ? -1 : 0) - (/ - |340b|split|channel/i.test(r.label) ? 3 : 0) + (/summary|output/i.test(r.sheet) ? 1 : 0);
  return cand.sort((a, b) => score(b) - score(a)).slice(0, 8).map(r => {
    const scale = /\(?\s*(mn|mm|m)\b|million/i.test(r.label) ? 1e6 : /\bbn\b|billion/i.test(r.label) ? 1e9 : /\(k\)|\b000s?\b|thousand/i.test(r.label) ? 1e3 : 1;
    return { ref: `${q(r.sheet)}!${r.row}`, label: r.label, scale, agg: 'sum' as const, compare: /gross/i.test(r.label) ? 'gross' as const : 'net' as const, why: `${r.sheet} row ${r.row}${scale !== 1 ? `, in ${scale === 1e6 ? 'millions' : scale === 1e9 ? 'billions' : 'thousands'}` : ''}` };
  });
}

/* ---------------------------------------------------------------- reading a row or a cell for the Agent */
/** "Calculations!185", "'Scenario Manager'!C13" or "Calculations!D185" → sheet, row and (optional) column. */
export function parseRef(ref: string): { sheet: string; r: number; c?: number } | null {
  const m = ref.trim().match(/^(?:'((?:[^']|'')+)'|([^!]+))!\$?([A-Z]{1,3})?\$?(\d+)$/i);
  if (!m) return null;
  return { sheet: (m[1] || m[2]).replace(/''/g, "'"), r: Number(m[4]), ...(m[3] ? { c: colNum(m[3]) } : {}) };
}

/** A row's monthly (or yearly) series keyed by period, for linking an assumption to it. */
export function rowSeries(book: Book, ref: string): { label: string; grain: 'month' | 'year'; points: Record<string, number>; span?: [string, string]; cell?: number; value?: Val } | { error: string } {
  const p = parseRef(ref); if (!p) return { error: `"${ref}" is not a reference: use Sheet!row (e.g. Calculations!185) or Sheet!A1` };
  const ws = book.sheet(p.sheet); if (!ws) return { error: `No sheet "${p.sheet}"` };
  const rd = new Reader(book), tl = rd.timeline(ws.name), label = rd.label(ws.name, p.r) || `${ws.name} row ${p.r}`;
  if (p.c != null && (!tl || !tl.cols.includes(p.c))) {
    const v = book.cell(ws.name, p.c, p.r).value;
    return typeof v === 'number' ? { label, grain: 'month', points: {}, cell: p.c, value: v } : { error: `${ref} holds ${fmt(v)}, not a number` };
  }
  if (!tl) return { error: `${ws.name} has no timeline row; give a single cell such as ${ws.name}!C${p.r}` };
  const points: Record<string, number> = {};
  tl.cols.forEach((c, i) => { const v = book.cell(ws.name, c, p.r).value; if (typeof v === 'number') points[tl.periods[i]] = v; });
  if (!Object.keys(points).length) return { error: `${ref} (${label}) has no numbers on the timeline` };
  // span: the sheet's own timeline. Inside it a blank cell counts as 0, as it does in Excel arithmetic.
  return { label, grain: tl.grain, points, span: [tl.periods[0], tl.periods[tl.periods.length - 1]] };
}

/** One cell: value, formula in words, and what it reads from, a few levels deep. */
export function traceCell(book: Book, ref: string, depth = 2): unknown {
  const p = parseRef(ref); if (!p || p.c == null) return { error: `Give a single cell such as Calculations!F31` };
  const ws = book.sheet(p.sheet); if (!ws) return { error: `No sheet "${p.sheet}"` };
  const rd = new Reader(book);
  const walk = (sheet: string, c: number, r: number, d: number, seen: Set<string>): unknown => {
    const key = `${sheet}!${c},${r}`; if (seen.has(key)) return { ref: addr(sheet, c, r), note: 'already shown' }; seen.add(key);
    const x = book.cell(sheet, c, r), tl = rd.timeline(sheet);
    const node: Record<string, unknown> = { ref: addr(sheet, c, r), label: rd.label(sheet, r) || rd.head(sheet, c, r), ...(tl?.cols.includes(c) ? { period: tl.periods[tl.cols.indexOf(c)] } : {}), value: x.value };
    if (x.formula) {
      node.formula = x.formula.slice(0, 400); node.words = rd.words(x.formula, sheet, c);
      if (d > 0) node.reads = refsOf(x.formula, sheet).slice(0, 10).map(rf => rf.c2 != null ? { range: rf.text } : walk(rf.sheet, rf.c, rf.r, d - 1, seen));
    }
    return node;
  };
  return walk(ws.name, p.c, p.r, Math.min(3, Math.max(0, depth)), new Set());
}

/** Rows for the Agent: compact by default, with values by year when asked. */
export function rowsView(d: Digest, opts: { sheet?: string; search?: string; from?: number; to?: number; years?: boolean; limit?: number }) {
  const s = opts.search?.toLowerCase();
  const list = d.rows.filter(r => (!opts.sheet || r.sheet.toLowerCase() === opts.sheet.toLowerCase()) && (!s || r.label.toLowerCase().includes(s) || (r.words || '').toLowerCase().includes(s))
    && (opts.from == null || r.row >= opts.from) && (opts.to == null || r.row <= opts.to));
  const lim = Math.min(opts.limit || 120, 300);
  return {
    total: list.length, shown: Math.min(lim, list.length),
    rows: list.slice(0, lim).map(r => ({
      ref: `${q(r.sheet)}!${r.row}`, label: r.label, kind: r.kind, ...(r.unit ? { unit: r.unit } : {}),
      ...(r.words ? { formula: r.words } : {}), ...(r.variants ? { formulaVariants: r.variants } : {}), ...(r.value != null ? { value: r.value } : {}),
      ...(r.cells ? { cells: r.cells.map(c => `${c.ref}${c.head ? ` (${c.head})` : ''} = ${fmt(c.value)}`).slice(0, 8) } : {}),
      ...(r.first ? { nonzero: `${r.first}…${r.last}` } : {}),
      ...(r.years ? (opts.years ? { byYear: r.years.map(y => [y.year, +y.sum.toPrecision(6), +y.avg.toPrecision(6), +y.end.toPrecision(6)]) } : { sample: sampleYears(r) }) : {})
    })),
    ...(opts.years ? { byYearColumns: '[year, sum of months, average, last month]' } : {})
  };
}
function sampleYears(r: RowInfo) {
  const ys = (r.years || []).filter(y => y.sum !== 0); if (!ys.length) return 'all zero';
  const pick = [ys[0], ys[Math.floor(ys.length / 2)], ys[ys.length - 1]];
  const flow = /patients|doses|units|sales|revenue|volume|incident|mortality|new /i.test(r.label) && !/%|rate|price|share/i.test(r.label);
  return { basis: flow ? 'sum of months' : 'average', ...Object.fromEntries(pick.map(y => [y.year, +(flow ? y.sum : y.avg).toPrecision(5)])) };
}
