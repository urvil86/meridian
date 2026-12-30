/* Flat-file and table ingestion for real-world extracts: title rows above the header, totals rows, wide layouts with
 * one column per month, "$1.2M", "(1,234)", "12%", European decimals, "Mar-26", "2026M03", Excel serial dates,
 * country names instead of market codes. Everything here is deterministic; agents call these functions as tools
 * and only decide what is ambiguous (which column is which, which block the values belong to). */
import ExcelJS from 'exceljs';
import { absMonth, run, walkNodes, type Model } from '@meridian/engine';

export interface Table { name: string; columns: string[]; rows: unknown[][]; notes: string[]; /** text of title rows above the header (often says the unit) */ title?: string }
export interface ColumnProfile { name: string; type: 'period' | 'number' | 'category' | 'text' | 'empty'; filled: number; distinct: number; samples: string[]; periodGrain?: 'month' | 'quarter' | 'year'; min?: number; max?: number }

/* ---------------------------------------------------------------- parsing */
export async function parseFlatFile(buf: Buffer, filename: string): Promise<Table[]> {
  const isXlsx = /\.xlsx$/i.test(filename) || (buf[0] === 0x50 && buf[1] === 0x4b);
  if (isXlsx) {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf as unknown as ArrayBuffer);
    const out: Table[] = [];
    wb.eachSheet(ws => {
      const grid: unknown[][] = [];
      ws.eachRow({ includeEmpty: true }, (row, r) => {
        const vals: unknown[] = [];
        row.eachCell({ includeEmpty: true }, (cell, c) => {
          let v: unknown = cell.value;
          if (v && typeof v === 'object' && !(v instanceof Date)) { const o = v as { result?: unknown; text?: string; richText?: { text: string }[] }; v = o.result ?? o.text ?? (o.richText ? o.richText.map(x => x.text).join('') : null); }
          vals[c - 1] = v;
        });
        grid[r - 1] = vals;
      });
      const t = shapeTable(grid.map(r => r || []), ws.name);
      if (t.rows.length) out.push(t);
    });
    if (!out.length) throw new Error('The workbook has no data');
    return out;
  }
  const text = buf.toString('utf8').replace(/^﻿/, '');
  return [shapeTable(parseDelimited(text), filename.replace(/\.[^.]+$/, ''))];
}

export function parseDelimited(text: string): string[][] {
  const head = text.split(/\r?\n/).slice(0, 20).join('\n');
  const delim = [',', ';', '\t', '|'].map(d => ({ d, n: head.split(d).length })).sort((a, b) => b.n - a.n)[0].d;
  const rows: string[][] = []; let row: string[] = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch; continue; }
    if (ch === '"' && cell === '') q = true;
    else if (ch === delim) { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

const isBlank = (v: unknown) => v == null || (typeof v === 'string' && v.trim() === '');
/** Finds the header row under any title block, drops blank and total rows, de-duplicates names, unpivots month columns. */
export function shapeTable(grid: unknown[][], name: string): Table {
  const notes: string[] = [];
  const width = Math.max(0, ...grid.slice(0, 200).map(r => r.length));
  let hdr = 0, best = -1;
  for (let r = 0; r < Math.min(grid.length, 30); r++) {
    const row = grid[r] || [], filled = row.filter(v => !isBlank(v)).length;
    if (filled < 2) continue;
    const textish = row.filter(v => typeof v === 'string' && v.trim() && parseNumber(v) == null).length + row.filter(v => parsePeriod(v)).length * 0.5;
    const next = grid[r + 1] || [], nextFilled = next.filter(v => !isBlank(v)).length;
    const score = filled / Math.max(1, width) + textish / Math.max(1, filled) + (nextFilled >= filled * 0.6 ? 0.5 : 0);
    if (score > best + 0.15) { best = score; hdr = r; }
    if (filled >= width * 0.8 && textish >= filled * 0.8) break;
  }
  if (hdr > 0) notes.push(`Skipped ${hdr} row${hdr > 1 ? 's' : ''} above the header`);
  const rawH = (grid[hdr] || []).map((v, i) => headerText(v) || `column_${i + 1}`);
  const seen = new Map<string, number>();
  const columns = rawH.map(h => { const n = (seen.get(h) || 0) + 1; seen.set(h, n); return n > 1 ? `${h}_${n}` : h; });
  let rows = grid.slice(hdr + 1).map(r => columns.map((_, i) => normalizeCell(r[i]))).filter(r => r.some(v => !isBlank(v)));
  const before = rows.length;
  rows = rows.filter(r => !r.some(v => typeof v === 'string' && /^(grand\s+)?(sub)?totals?\b/i.test(v.trim())));
  if (rows.length < before) notes.push(`Dropped ${before - rows.length} total row${before - rows.length > 1 ? 's' : ''}`);
  const keep = columns.map((_, i) => rows.some(r => !isBlank(r[i])));
  const title = grid.slice(0, hdr).flatMap(r => (r || []).filter(v => !isBlank(v)).map(String)).join(' ').slice(0, 500);
  const t: Table = { name, columns: columns.filter((_, i) => keep[i]), rows: rows.map(r => r.filter((_, i) => keep[i])), notes, ...(title ? { title } : {}) };
  return unpivot(t);
}
const headerText = (v: unknown) => v instanceof Date ? monthKey(v) : v == null ? '' : String(v).replace(/\s+/g, ' ').trim();
function normalizeCell(v: unknown): unknown { if (typeof v === 'string') { const s = v.trim(); return s === '' || /^(n\/?a|null|none|-|—)$/i.test(s) ? null : s; } return v ?? null; }

/** Wide tables with one column per period become long: one row per entity and period. */
function unpivot(t: Table): Table {
  const per = t.columns.map(c => parsePeriod(c));
  const pIdx = per.map((p, i) => (p ? i : -1)).filter(i => i >= 0);
  if (pIdx.length < 3) return t;
  const idIdx = t.columns.map((_, i) => i).filter(i => !per[i]);
  const rows: unknown[][] = [];
  for (const r of t.rows) for (const i of pIdx) if (!isBlank(r[i])) rows.push([...idIdx.map(j => r[j]), t.columns[i], r[i]]);
  return { name: t.name, title: t.title, columns: [...idIdx.map(j => t.columns[j]), 'period', 'value'], rows, notes: [...t.notes, `Unpivoted ${pIdx.length} period columns (${t.columns[pIdx[0]]} … ${t.columns[pIdx[pIdx.length - 1]]}) into rows`] };
}

/* ---------------------------------------------------------------- values */
export function parseNumber(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'string') return null;
  let s = v.trim(); if (!s) return null;
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  s = s.replace(/^[-−]/, () => { neg = !neg; return ''; }).replace(/[$€£¥]|USD|EUR|GBP|JPY|CHF/gi, '').trim();
  const pctm = /%$/.test(s); s = s.replace(/%$/, '');
  const mult = /\s*(k|m|mm|mn|b|bn)$/i.exec(s); if (mult) s = s.slice(0, -mult[0].length);
  if (/^\d{1,3}(\.\d{3})+(,\d+)?$/.test(s) || /^\d+,\d{1,2}$/.test(s)) s = s.replace(/\./g, '').replace(',', '.');   // 1.234,5 or 3,5
  else s = s.replace(/[,\s ']/g, '');
  if (!/^\d*\.?\d+(e[-+]?\d+)?$/i.test(s)) return null;
  let n = Number(s);
  if (mult) n *= ({ k: 1e3, m: 1e6, mm: 1e6, mn: 1e6, b: 1e9, bn: 1e9 } as Record<string, number>)[mult[1].toLowerCase()];
  if (pctm) n /= 100;
  return neg ? -n : n;
}
const MON: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };
const monthKey = (d: Date) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
const yy = (y: number) => (y < 100 ? 2000 + y : y);
/** A period from a cell: { key: YYYY-MM of its first month, grain }. Recognises most formats seen in pharma extracts. */
export function parsePeriod(v: unknown): { key: string; grain: 'month' | 'quarter' | 'year' } | null {
  if (v instanceof Date && !isNaN(+v)) return { key: monthKey(v), grain: 'month' };
  if (typeof v === 'number') {
    if (v > 190000 && v < 210013 && v % 100 >= 1 && v % 100 <= 12) return { key: `${Math.floor(v / 100)}-${String(v % 100).padStart(2, '0')}`, grain: 'month' }; // 202603
    if (v >= 1990 && v <= 2100 && Number.isInteger(v)) return { key: `${v}-01`, grain: 'year' };
    if (v > 20000 && v < 80000) return { key: monthKey(new Date(Date.UTC(1899, 11, 30) + v * 864e5)), grain: 'month' }; // Excel serial
    return null;
  }
  if (typeof v !== 'string') return null;
  const s = v.trim().toLowerCase();
  let m: RegExpExecArray | null;
  if ((m = /^(\d{4})[-/.](\d{1,2})([-/.]\d{1,2})?(t.*)?$/.exec(s))) { const mo = +m[2]; if (mo >= 1 && mo <= 12) return { key: `${m[1]}-${String(mo).padStart(2, '0')}`, grain: 'month' }; }
  if ((m = /^(\d{4})\s*m(\d{1,2})$/.exec(s))) return { key: `${m[1]}-${m[2].padStart(2, '0')}`, grain: 'month' };
  if ((m = /^(\d{1,2})[-/.](\d{4})$/.exec(s))) { const mo = +m[1]; if (mo >= 1 && mo <= 12) return { key: `${m[2]}-${String(mo).padStart(2, '0')}`, grain: 'month' }; }
  if ((m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/.exec(s))) { // dd/mm/yyyy or mm/dd/yyyy: month is whichever part is ≤ 12 (day-first if both)
    const a = +m[1], b = +m[2], y = yy(+m[3]); const mo = a > 12 ? b : b > 12 ? a : b;
    if (mo >= 1 && mo <= 12) return { key: `${y}-${String(mo).padStart(2, '0')}`, grain: 'month' };
  }
  if ((m = /^([a-z]{3,9})[\s\-'.,/]*(\d{2,4})$/.exec(s)) && MON[m[1].slice(0, 3)]) return { key: `${yy(+m[2])}-${String(MON[m[1].slice(0, 3)]).padStart(2, '0')}`, grain: 'month' };
  if ((m = /^(\d{4})[\s\-]*([a-z]{3,9})$/.exec(s)) && MON[m[2].slice(0, 3)]) return { key: `${m[1]}-${String(MON[m[2].slice(0, 3)]).padStart(2, '0')}`, grain: 'month' };
  if ((m = /^q([1-4])[\s\-'/]*(\d{2,4})$/.exec(s)) || (m = /^(\d{4})[\s\-]*q([1-4])$/.exec(s))) { const [q, y] = /^q/.test(s) ? [+m[1], yy(+m[2])] : [+m[2], +m[1]]; return { key: `${y}-${String((q - 1) * 3 + 1).padStart(2, '0')}`, grain: 'quarter' }; }
  if ((m = /^(fy|cy)?\s*'?(\d{4})$/.exec(s)) && +m[2] >= 1990 && +m[2] <= 2100) return { key: `${m[2]}-01`, grain: 'year' };
  return null;
}

/* ---------------------------------------------------------------- profiling */
export function profile(t: Table): ColumnProfile[] {
  return t.columns.map((name, i) => {
    const vals = t.rows.map(r => r[i]).filter(v => !isBlank(v));
    const distinct = new Set(vals.map(v => String(v)));
    const per = vals.map(parsePeriod), nums = vals.map(parseNumber);
    const pShare = vals.length ? per.filter(Boolean).length / vals.length : 0, nShare = vals.length ? nums.filter(x => x != null).length / vals.length : 0;
    const grains = per.filter(Boolean).map(p => p!.grain);
    const named = /date|month|period|time|year|quarter|week/i.test(name);
    let type: ColumnProfile['type'] = !vals.length ? 'empty' : (pShare >= 0.9 && (named || nShare < 0.9 || per.some(p => p && p.grain === 'month'))) ? 'period' : nShare >= 0.9 ? 'number' : distinct.size <= Math.max(30, vals.length * 0.2) ? 'category' : 'text';
    if (type === 'period' && !named && nShare >= 0.9 && grains.every(g => g === 'year') && !/year/i.test(name)) type = 'number';
    const numeric = nums.filter((x): x is number => x != null);
    return { name, type, filled: vals.length, distinct: distinct.size, samples: [...distinct].slice(0, 8),
      ...(type === 'period' ? { periodGrain: (grains.includes('month') ? 'month' : grains.includes('quarter') ? 'quarter' : 'year') as ColumnProfile['periodGrain'] } : {}),
      ...(type === 'number' && numeric.length ? { min: Math.min(...numeric), max: Math.max(...numeric) } : {}) };
  });
}

/* ---------------------------------------------------------------- mapping */
export interface Mapping {
  /** where values go: a flow block id or net revenue, fixed or read from a column */
  target: { kind: 'node' | 'net'; node?: string; column?: string; valueMap?: Record<string, string> };
  market: { column?: string; fixed?: string; valueMap?: Record<string, string> };
  period: { column: string; grain?: 'month' | 'quarter' | 'year' };
  value: { column: string; scale?: number };
  /** rows to keep, e.g. { column: 'Product', equals: ['Respivia'] } */
  filter?: { column: string; equals: string[] };
  confidence?: number;
  reasons?: string[];
}
export interface Aliases { market: Record<string, string>; node: Record<string, string> }
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const MARKET_SYNONYMS: Record<string, string[]> = {
  US: ['united states', 'usa', 'u s', 'us', 'united states of america', 'america'],
  EU5: ['eu5', 'eu 5', 'europe 5', 'big 5 europe', 'europe'], JP: ['japan', 'jp', 'jpn'],
  UK: ['united kingdom', 'uk', 'great britain', 'gb'], DE: ['germany', 'de', 'deu'], FR: ['france', 'fr', 'fra'], IT: ['italy', 'it', 'ita'], ES: ['spain', 'es', 'esp'],
  CN: ['china', 'cn', 'chn'], CA: ['canada', 'ca', 'can'], BR: ['brazil', 'br', 'bra']
};
const EU5 = new Set(['germany', 'france', 'italy', 'spain', 'united kingdom', 'uk', 'de', 'fr', 'it', 'es', 'gb']);

/** Map a raw market label to a model market: context aliases first, then ids, names and common synonyms. */
export function resolveMarket(raw: unknown, model: Model, aliases: Aliases): string | null {
  if (isBlank(raw)) return null;
  const s = norm(String(raw));
  if (aliases.market[s]) return aliases.market[s];
  for (const g of model.markets) if (norm(g.id) === s || norm(g.name) === s) return g.id;
  for (const g of model.markets) if ((MARKET_SYNONYMS[g.id.toUpperCase()] || []).includes(s)) return g.id;
  if (model.markets.some(g => g.id === 'EU5') && EU5.has(s)) return 'EU5';
  return null;
}
export function nodeChoices(model: Model) {
  const out: { id: string; label: string; type: string; leaf: boolean; tags: string[]; path: string }[] = [];
  const labels = new Map<string, string>();
  walkNodes(model, (n, p) => { const path = (p ? labels.get(p.id) + ' › ' : '') + n.label; labels.set(n.id, path); out.push({ id: n.id, label: n.label, type: n.type, leaf: !(n.children && n.children.length), tags: n.tags || [], path }); });
  return out;
}

/** Deterministic first guess; agents (or people) refine it. Returns null fields it cannot decide. */
export function autoMap(t: Table, prof: ColumnProfile[], model: Model, aliases: Aliases, hint = ''): Mapping & { open: string[] } {
  const reasons: string[] = [], open: string[] = [];
  const period = prof.find(p => p.type === 'period' && p.periodGrain === 'month') || prof.find(p => p.type === 'period');
  if (period) reasons.push(`"${period.name}" holds ${period.periodGrain} periods`); else open.push('period');
  let market: Mapping['market'] = {};
  let bestCov = 0;
  for (const p of prof.filter(x => x.type === 'category' || x.type === 'text')) {
    const vals = [...new Set(t.rows.map(r => r[t.columns.indexOf(p.name)]).filter(v => !isBlank(v)).map(String))];
    const hits = vals.filter(v => resolveMarket(v, model, aliases)).length, cov = vals.length ? hits / vals.length : 0;
    if (cov > bestCov) { bestCov = cov; market = { column: p.name, valueMap: Object.fromEntries(vals.map(v => [v, resolveMarket(v, model, aliases) || ''])) }; }
  }
  if (bestCov >= 0.5) reasons.push(`"${market.column}" holds markets (${Math.round(bestCov * 100)}% recognised)`);
  else if (model.markets.length === 1) { market = { fixed: model.markets[0].id }; reasons.push(`single market ${model.markets[0].id}`); }
  else { const g = model.markets.find(m => norm(hint).includes(norm(m.name)) || norm(hint).split(' ').includes(norm(m.id))); if (g) { market = { fixed: g.id }; reasons.push(`market ${g.id} from the file name`); } else open.push('market'); }
  const numCols = prof.filter(p => p.type === 'number');
  const value = numCols.find(p => /^value$|units|qty|quantity|volume|doses|vials|patients|starts|sales|revenue|net|amount|actual/i.test(p.name)) || numCols.sort((a, b) => b.filled - a.filled)[0];
  if (value) reasons.push(`"${value.name}" holds the values`); else open.push('value');
  const unitText = `${value?.name || ''} ${hint}`;
  const scale = !value ? 1 : /(\(|_|\bin |\b)000s?\b|\bthousands?\b|\(\s*k\s*\)|_k\b|\bk units\b/i.test(unitText) ? 1000 : /\(\s*(m|mm|mn)\s*\)|\bmillions?\b|_mm?\b/i.test(unitText) ? 1e6 : 1;
  if (scale !== 1) reasons.push(`values scaled ×${scale.toLocaleString()} from the column name`);
  const words = norm(`${value?.name || ''} ${hint}`);
  let target: Mapping['target'];
  if (/\b(net|revenue|sales usd|net sales|\$)\b/.test(words) && !/\b(units|doses|vials|patients)\b/.test(words)) { target = { kind: 'net' }; reasons.push('values look like net revenue'); }
  else {
    const nodes = nodeChoices(model);
    const ali = Object.entries(aliases.node).find(([k]) => words.includes(k));
    const scored = nodes.map(n => ({ n, s: norm(n.label).split(' ').filter(w => w.length > 2 && words.includes(w)).length + (ali && ali[1] === n.id ? 5 : 0) + (n.leaf ? 0.5 : 0) })).sort((a, b) => b.s - a.s);
    const tie = scored.length > 1 && scored[1].s === scored[0].s;
    if (scored[0] && scored[0].s >= 1.5 && !tie) { target = { kind: 'node', node: scored[0].n.id }; reasons.push(`values match block "${scored[0].n.label}"`); }
    else {
      target = { kind: 'node' }; open.push('target');
      if (tie && scored[0].s >= 1.5) reasons.push(`several blocks match equally: ${scored.filter(x => x.s === scored[0].s).slice(0, 4).map(x => x.n.path).join('; ')}`);
    }
  }
  const filled = 4 - open.length;
  return { target, market, period: { column: period?.name || '', grain: period?.periodGrain }, value: { column: value?.name || '', scale }, reasons, open, confidence: filled / 4 * (bestCov >= 0.5 || market.fixed ? 1 : 0.8) };
}

/* ---------------------------------------------------------------- validation and loading */
export interface Record_ { target: string; market: string; month: string; value: number }
export interface Validation { records: Record_[]; issues: { level: 'error' | 'warn'; message: string; count?: number; plan?: boolean }[]; boundary: string | null; byTarget: Record<string, number>; months: [string, string] | null; compare: { target: string; market: string; actual: number; plan: number; ratio: number }[] }

export function validate(t: Table, m: Mapping, model: Model, aliases: Aliases): Validation {
  const issues: Validation['issues'] = [];
  const col = (n?: string) => (n ? t.columns.indexOf(n) : -1);
  const pc = col(m.period.column), vc = col(m.value.column), mc = col(m.market.column), tc = col(m.target.column), fc = col(m.filter?.column);
  if (pc < 0) issues.push({ level: 'error', message: 'Choose the period column' });
  if (vc < 0) issues.push({ level: 'error', message: 'Choose the value column' });
  if (mc < 0 && !m.market.fixed) issues.push({ level: 'error', message: 'Choose a market column or a single market' });
  if (m.target.kind === 'node' && !m.target.node && tc < 0) issues.push({ level: 'error', message: 'Choose which flow block the values belong to' });
  const nodeIds = new Set(nodeChoices(model).map(n => n.id));
  if (m.target.node && !nodeIds.has(m.target.node)) issues.push({ level: 'error', message: `Unknown block "${m.target.node}"` });
  if (issues.some(i => i.level === 'error')) return { records: [], issues, boundary: null, byTarget: {}, months: null, compare: [] };
  const T0 = absMonth(model.timeline.start), T1 = absMonth(model.timeline.end);
  const agg = new Map<string, Record_>();
  let badPeriod = 0, badValue = 0, badMarket = 0, badTarget = 0, outside = 0, negative = 0, spread = 0, dup = 0, filtered = 0;
  const unknownMarkets = new Set<string>();
  for (const r of t.rows) {
    if (fc >= 0 && !m.filter!.equals.map(String).includes(String(r[fc]))) { filtered++; continue; }
    const p = parsePeriod(r[pc]); if (!p) { badPeriod++; continue; }
    let v = parseNumber(r[vc]); if (v == null) { badValue++; continue; }
    v *= m.value.scale || 1;
    if (v < 0) { negative++; continue; }
    const rawM = mc >= 0 ? String(r[mc] ?? '') : '';
    const market = m.market.fixed || (m.market.valueMap && m.market.valueMap[rawM]) || resolveMarket(rawM, model, aliases);
    if (!market || !model.markets.some(g => g.id === market)) { badMarket++; unknownMarkets.add(rawM); continue; }
    const target = m.target.kind === 'net' ? 'net' : m.target.node || (m.target.valueMap && m.target.valueMap[String(r[tc])]) || '';
    if (target !== 'net' && !nodeIds.has(target)) { badTarget++; continue; }
    const months = p.grain === 'month' ? 1 : p.grain === 'quarter' ? 3 : 12;
    if (months > 1) spread++;
    for (let k = 0; k < months; k++) {
      const a = absMonth(p.key) + k;
      if (a < T0 || a > T1) { outside++; continue; }
      const key = `${target}|${market}|${a}`, mk = `${Math.floor(a / 12)}-${String((a % 12) + 1).padStart(2, '0')}`;
      const cur = agg.get(key);
      if (cur) { cur.value += v / months; dup++; } else agg.set(key, { target, market, month: mk, value: v / months });
    }
  }
  const n = (x: number, what: string, level: 'error' | 'warn' = 'warn') => x && issues.push({ level, message: `${x} row${x > 1 ? 's' : ''} ${what}`, count: x });
  n(badPeriod, 'with no recognisable period were skipped'); n(badValue, 'with no number were skipped'); n(negative, 'with negative values were skipped');
  n(badMarket, `with unknown markets were skipped (${[...unknownMarkets].slice(0, 5).join(', ')})`); n(badTarget, 'with an unknown block were skipped'); n(outside, 'fall outside the forecast horizon');
  n(spread, 'are quarterly or yearly and were spread evenly over their months'); n(dup, 'repeat a month and were added together'); n(filtered, 'were filtered out');
  const records = [...agg.values()].sort((a, b) => a.month.localeCompare(b.month));
  if (!records.length) issues.push({ level: 'error', message: 'No usable rows' });
  const months = records.length ? [records[0].month, records[records.length - 1].month] as [string, string] : null;
  const byTarget: Record<string, number> = {}; for (const r of records) byTarget[r.target] = (byTarget[r.target] || 0) + 1;
  /* compare with the plan (no actuals) for the same months: catches wrong blocks, units or scale */
  const compare: Validation['compare'] = [];
  if (records.length) {
    const plan = run(model, { ignoreActuals: true });
    const groups = new Map<string, { a: number; p: number }>();
    for (const r of records) {
      const i = plan.months.indexOf(r.month); if (i < 0) continue;
      const pv = r.target === 'net' ? plan.byMarket[r.market]?.net[i] ?? 0 : plan.nodes[r.target]?.[r.market]?.[i] ?? 0;
      const k = `${r.target}|${r.market}`, g = groups.get(k) || { a: 0, p: 0 }; g.a += r.value; g.p += pv; groups.set(k, g);
    }
    for (const [k, g] of groups) { const [target, market] = k.split('|'); compare.push({ target, market, actual: g.a, plan: g.p, ratio: g.p > 0 ? g.a / g.p : 0 }); }
    for (const c of compare) {
      if (c.plan <= 0) issues.push({ level: 'warn', plan: true, message: `${c.target} · ${c.market}: the plan has nothing in these months; check the launch date or the block` });
      else if (c.ratio > 3 || c.ratio < 1 / 3) issues.push({ level: 'error', plan: true, message: `${c.target} · ${c.market}: actuals are ${c.ratio.toFixed(2)}× the plan; this usually means the wrong block, unit or scale` });
      else if (c.ratio > 1.5 || c.ratio < 0.67) issues.push({ level: 'warn', plan: true, message: `${c.target} · ${c.market}: actuals are ${c.ratio.toFixed(2)}× the plan` });
    }
  }
  return { records, issues, boundary: months ? months[1] : null, byTarget, months, compare };
}

/** Merge validated records into the model's actuals (new values win; the boundary moves to the latest month). */
export function mergeActuals(model: Model, records: Record_[], boundary?: string): Model {
  const m: Model = JSON.parse(JSON.stringify(model));
  const a = m.actuals || { boundary: records[0]?.month || model.timeline.start, nodes: {}, net: {} };
  a.nodes = a.nodes || {}; a.net = a.net || {};
  for (const r of records) {
    if (r.target === 'net') (a.net![r.market] = a.net![r.market] || {})[r.month] = +r.value.toFixed(6);
    else { const nd = (a.nodes![r.target] = a.nodes![r.target] || {}); (nd[r.market] = nd[r.market] || {})[r.month] = +r.value.toFixed(6); }
  }
  const last = boundary || records.reduce((x, r) => (r.month > x ? r.month : x), a.boundary || '');
  a.boundary = a.boundary && a.boundary > last ? a.boundary : last;
  m.actuals = a;
  return m;
}
