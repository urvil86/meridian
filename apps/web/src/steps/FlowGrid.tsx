/* The forecast as a spreadsheet: every step of the flow and every revenue line, by year or by month, with the assumptions
 * beneath each step. Assumptions (blue) are inputs: typing or pasting over one replaces its curve with the values given.
 * Calculated steps (black) can be overridden too, but only as a documented adjustment (amber): who, when and why are kept,
 * every step below recomputes from it, and it can be removed to return to the calculation. */
import { useEffect, useMemo, useRef, useState } from 'react';
import { run, priced, gtnIds, nodeDrivers, DriverBook, type FlowNode, type ForecastEvent, type Model } from '@meridian/engine';
import { useWS } from '../pages/Workspace';
import { useSession } from '../App';
import { Seg, toast } from '../components/ui';
import { useDriverPerm } from './common';
import { when } from '../format';
import { clearAdjustments, driverEvents, driverMonths, eventActive, setAdjustment, setDriverCells } from './flowModel';
import { EvBadge, useStepEvents } from './EventMarks';

type Fmt = 'count' | 'money' | 'pct' | 'driver';
interface GRow { key: string; kind: 'stream' | 'stage' | 'node' | 'driver' | 'rev'; label: string; depth: number; id?: string; fmt: Fmt; editable: boolean; get: (c: number) => number | null; unit?: string; level?: boolean; title?: string; evs?: ForecastEvent[]; base?: (c: number) => number | null; evAt?: (c: number) => boolean; scAt?: (c: number) => boolean; scName?: string }

const fmtNum = (v: number, dp?: number) => v.toLocaleString(undefined, { maximumFractionDigits: dp ?? (Math.abs(v) < 10 ? 2 : 0), minimumFractionDigits: 0 });
/** Decimal places a row starts from before the user changes them. */
function baseDp(r: GRow): number { return r.fmt === 'pct' || r.unit === 'pct' ? 1 : r.fmt === 'money' ? 0 : r.unit === 'currency' ? 2 : r.fmt === 'driver' ? 2 : 0; }
const dpKey = (r: GRow) => r.kind === 'driver' ? 'd:' + r.id : r.key;
function show(v: number | null, r: GRow, unit?: string, dp?: number): string {
  if (v == null || !Number.isFinite(v)) return '';
  if (dp != null) return r.fmt === 'pct' || unit === 'pct' ? (v * 100).toFixed(dp) + '%' : v.toLocaleString(undefined, { minimumFractionDigits: dp, maximumFractionDigits: dp });
  if (r.fmt === 'pct' || unit === 'pct') return (v * 100).toFixed(Math.abs(v) < 0.01 && v !== 0 ? 2 : 1) + '%';
  if (r.fmt === 'money') return fmtNum(v, 0);
  if (unit === 'currency') return fmtNum(v, 2);
  return fmtNum(v, r.fmt === 'driver' ? 4 : undefined);
}
/** A typed or pasted cell as a number in the row's units (percent rows take 35 or 35% for 35%, and a pasted 0.35 as 35%). */
function parse(s: string, pctRow: boolean, pasted: boolean): number | null {
  const t = s.trim().replace(/[,$€£¥\s]/g, ''); if (!t) return null;
  const isPct = t.endsWith('%'), n = Number(isPct ? t.slice(0, -1) : t.replace(/^\((.*)\)$/, '-$1'));
  if (!Number.isFinite(n)) return NaN;
  if (pctRow) return isPct ? n / 100 : pasted && Math.abs(n) <= 1 && /\./.test(t) ? n : n / 100;
  return isPct ? n / 100 : n;
}

export default function FlowGrid({ roots, onSelect }: { roots: FlowNode[]; onSelect: (id: string) => void }) {
  const evm = useStepEvents();
  const [keyOpen, setKeyOpen] = useState(false);
  useEffect(() => { if (!keyOpen) return; const c = (e: MouseEvent) => { if (!(e.target as HTMLElement).closest?.('.gkeywrap')) setKeyOpen(false); }; window.addEventListener('mousedown', c); return () => window.removeEventListener('mousedown', c); }, [keyOpen]);
  /* decimal places: one setting for every row, and per-row overrides; remembered per forecast in this browser */
  const { id: fid } = useWS();
  const dpStore = 'meridian.dp.' + fid;
  const [dps, setDps] = useState<{ all?: number; rows: Record<string, number> }>(() => { try { return { rows: {}, ...JSON.parse(localStorage.getItem(dpStore) || '{}') }; } catch { return { rows: {} }; } });
  useEffect(() => { try { localStorage.setItem(dpStore, JSON.stringify(dps)); } catch { /* storage full or blocked */ } }, [dps, dpStore]);
  const dpOf = (r: GRow): number | undefined => dps.rows[dpKey(r)];
  const clamp = (n: number) => Math.max(0, Math.min(6, n));
  const bumpRow = (r: GRow, by: number) => setDps(d => ({ ...d, rows: { ...d.rows, [dpKey(r)]: clamp((d.rows[dpKey(r)] ?? baseDp(r)) + by) } }));
  const { model, result, edit, market } = useWS();
  const { can, me } = useSession();
  const allowed = useDriverPerm();
  const [gran, setGran] = useState<'year' | 'month'>('year');
  const [gm, setGm] = useState(market === 'ALL' ? model.markets[0].id : market);
  useEffect(() => { if (market !== 'ALL') setGm(market); }, [market]);
  const [withDrivers, setWithDrivers] = useState(true), [reason, setReason] = useState(''), [showAdj, setShowAdj] = useState(false);
  const [sel, setSel] = useState<{ r: number; c: number } | null>(null), [anchor, setAnchor] = useState<{ r: number; c: number } | null>(null);
  const [editing, setEditing] = useState<{ r: number; c: number; text: string; typed?: boolean } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const all = gm === 'ALL';
  const months = result.months, periods = result.periods;
  const cols = gran === 'year' ? periods.map(p => p.label) : months;
  const range = (c: number): [number, number] => gran === 'year' ? [periods[c].startMonth, periods[c].endMonth] : [c, c];
  const adjs = model.adjustments || [];
  const calc = useMemo(() => adjs.length ? run(model, { scenarioId: result.scenarioId, ignoreAdjustments: true }) : result, [model, result, adjs.length]);

  /* ---------------------------------------------------------------- rows */
  /* assumptions as the engine evaluates them in this scenario, with and without its events */
  const book = useMemo(() => new DriverBook(model, { scenarioId: result.scenarioId }), [model, result.scenarioId]);
  const bookOff = useMemo(() => new DriverBook(model, { scenarioId: result.scenarioId, eventsOn: Object.fromEntries(model.events.map(e => [e.id, false])) }), [model, result.scenarioId]);
  const rows = useMemo(() => {
    const out: GRow[] = [], dmemo = new Map<string, number[]>();
    const dm = (id: string) => { if (!dmemo.has(id)) dmemo.set(id, driverMonths(model, id, gm)); return dmemo.get(id)!; };
    const driverRow = (id: string, depth: number, label?: string) => {
      const d = model.drivers[id]; if (!d || d.kind === 'date') return;
      const avg = (f: (m: number) => number, c: number) => { const [a, b] = range(c); let t = 0; for (let m = a; m <= b; m++) t += f(m); return t / (b - a + 1); };
      /* events applied in this scenario change the value the forecast uses: those cells show it (amber), the rest show what was entered */
      const evs = all ? [] : driverEvents(model, id).filter(e => eventActive(model, e, result.scenarioId));
      const on = evs.length ? book.series(id, gm) : null, off = evs.length ? bookOff.series(id, gm) : null;
      const hit = (m: number) => !!on && Math.abs(on[m] - off![m]) > 1e-12;
      const used = on && Array.from(on).some((_, m) => hit(m));
      /* a scenario that overrides or scales this assumption: its cells show the scenario's value (blue tint), the entered base value on hover */
      const sc = model.scenarios.find(x => x.id === result.scenarioId);
      const scTouched = !all && !!sc && (!!sc.overrides?.[id] || (sc.multipliers?.[id] ?? 1) !== 1);
      const sv = scTouched ? bookOff.series(id, gm) : null;
      const shit = (m: number) => !!sv && Math.abs(sv[m] - dm(id)[m]) > 1e-12;
      out.push({ key: 'd:' + id + ':' + out.length, kind: 'driver', label: label || d.label, depth, id, fmt: 'driver', unit: d.unit, editable: !all && allowed(d), title: d.path?.method === 'monthly' ? 'Typed values (no curve)' : undefined,
        evs: used ? evs : undefined,
        base: c => all ? null : avg(m => dm(id)[m], c),
        evAt: used ? c => { const [a, b] = range(c); for (let m = a; m <= b; m++) if (hit(m)) return true; return false; } : undefined,
        scAt: scTouched ? c => { const [a, b] = range(c); for (let m = a; m <= b; m++) if (shit(m)) return true; return false; } : undefined, scName: sc?.name,
        get: c => { if (all) return null; const s = dm(id); return avg(m => hit(m) ? on![m] : shit(m) ? sv![m] : s[m], c); } });
    };
    const node = (n: FlowNode, depth: number) => {
      if (n.stage) out.push({ key: 's:' + n.id, kind: 'stage', label: n.stage, depth, fmt: 'count', editable: false, get: () => null });
      const level = result.nodeMeta[n.id]?.measure === 'level';
      out.push({ key: 'n:' + n.id, kind: 'node', label: n.label, depth, id: n.id, fmt: 'count', level, editable: !all && can('inputs'),
        get: c => gran === 'year' ? result.nodeAnnual[n.id]?.[gm]?.[c] ?? null : result.nodes[n.id]?.[gm]?.[c] ?? null });
      if (withDrivers) nodeDrivers(n).forEach(id => driverRow(id, depth + 1));
      (n.children || []).forEach(k => node(k, depth + (n.children!.length > 1 ? 1 : 0)));
    };
    roots.forEach(r => { if (roots.length > 1) out.push({ key: 'r:' + r.id, kind: 'stream', label: r.label, depth: 0, fmt: 'count', editable: false, get: () => null }); node(r, 0); });
    const leaves = priced(model);
    if (leaves.length) {
      const A = all ? result.annual : result.annualByMarket[gm], S = all ? result.total : result.byMarket[gm];
      const rev = (key: string, label: string, fmt: Fmt, k: 'volume' | 'gross' | 'gtn' | 'net' | 'netRA' | 'shipments' | 'gtnPct') => out.push({ key, kind: 'rev', label, depth: 0, fmt, editable: false,
        get: c => { if (!A || !S) return null; if (gran === 'year') return A[c]?.[k] ?? null; if (k === 'gtnPct') return S.gross[c] ? S.gtn[c] / S.gross[c] : 0; return S[k][c]; } });
      out.push({ key: 's:@rev', kind: 'stage', label: 'Revenue', depth: 0, fmt: 'count', editable: false, get: () => null });
      rev('@units', `Units sold (${model.volumeUnit})`, 'count', 'volume');
      if (withDrivers) [...new Set(leaves.map(l => l.revenue!.price).filter(Boolean))].forEach(id => driverRow(id, 1));
      if (withDrivers) [...new Set(leaves.map(l => l.revenue!.escalation).filter(Boolean) as string[])].forEach(id => driverRow(id, 1));
      rev('@gross', 'Gross sales', 'money', 'gross');
      if (withDrivers) [...new Set(leaves.flatMap(gtnIds))].forEach(id => driverRow(id, 1));
      rev('@gtn', 'Gross-to-net', 'money', 'gtn');
      rev('@gtnpct', 'Gross-to-net % of gross', 'pct', 'gtnPct');
      rev('@net', 'Net sales', 'money', 'net');
      if (model.flow.roots.some(r => r.ptrs != null && r.ptrs < 1)) rev('@netra', 'Net sales, risk-adjusted', 'money', 'netRA');
      if (model.supply?.enabled) { rev('@exf', `Ex-factory (${model.volumeUnit})`, 'count', 'shipments'); if (withDrivers && model.supply.inventoryWeeks) driverRow(model.supply.inventoryWeeks, 1); }
    }
    return out;
  }, [model, result, roots, gm, gran, withDrivers, all]); // eslint-disable-line react-hooks/exhaustive-deps

  /* ---------------------------------------------------------------- adjustments lookup */
  const periodKey = (c: number) => gran === 'year' ? String(periods[c].year) : months[c];
  const adjAt = (id: string, c: number) => {
    if (all) return [];
    const yk = gran === 'year' ? String(periods[c].year) : String(periods.find(p => c >= p.startMonth && c <= p.endMonth)?.year);
    const ms = gran === 'year' ? new Set(months.slice(periods[c].startMonth, periods[c].endMonth + 1)) : new Set([months[c]]);
    return adjs.filter(a => a.node === id && a.market === gm && (a.period === yk || ms.has(a.period)));
  };
  const calcVal = (id: string, c: number) => gran === 'year' ? calc.nodeAnnual[id]?.[gm]?.[c] : calc.nodes[id]?.[gm]?.[c];

  /* ---------------------------------------------------------------- writing cells */
  const write = (m: Model, r: GRow, c: number, v: number | null) => {
    if (r.kind === 'node') {
      if (v == null) { const pk = periodKey(c); clearAdjustments(m, a => a.node === r.id && a.market === gm && (a.period === pk || (gran === 'year' && months.slice(periods[c].startMonth, periods[c].endMonth + 1).includes(a.period)))); return; }
      setAdjustment(m, { node: r.id!, market: gm, period: periodKey(c), value: v, reason: reason.trim() || undefined, by: me.name, at: new Date().toISOString() });
    } else if (r.kind === 'driver' && v != null) { const [a, b] = range(c); setDriverCells(m, r.id!, gm, Array.from({ length: b - a + 1 }, (_, i) => a + i), v); }
  };
  const commit = (r: number, c: number, text: string) => {
    const row = rows[r]; if (!row?.editable) return;
    const v = parse(text, row.fmt === 'pct' || row.unit === 'pct', false);
    if (Number.isNaN(v)) { toast(`"${text}" is not a number`, true); return; }
    if (v == null && row.kind === 'driver') return;
    edit(m => write(m, row, c, v));
  };
  const move = (dr: number, dc: number, extend = false) => setSel(s => {
    const n = s ? { r: Math.max(0, Math.min(rows.length - 1, s.r + dr)), c: Math.max(0, Math.min(cols.length - 1, s.c + dc)) } : { r: 0, c: 0 };
    if (!extend) setAnchor(n); return n;
  });
  useEffect(() => { if (sel) box.current?.querySelector(`[data-rc="${sel.r}-${sel.c}"]`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }, [sel]);
  const rect = () => { if (!sel) return null; const a = anchor || sel; return { r0: Math.min(a.r, sel.r), r1: Math.max(a.r, sel.r), c0: Math.min(a.c, sel.c), c1: Math.max(a.c, sel.c) }; };
  const inRect = (r: number, c: number) => { const q = rect(); return !!q && r >= q.r0 && r <= q.r1 && c >= q.c0 && c <= q.c1; };
  const tsv = (q: { r0: number; r1: number; c0: number; c1: number }, head = false) => {
    const lines: string[] = [];
    if (head) lines.push(['', ...cols.slice(q.c0, q.c1 + 1)].join('\t'));
    for (let r = q.r0; r <= q.r1; r++) { const row = rows[r]; const cells = []; for (let c = q.c0; c <= q.c1; c++) { const v = row.get(c); cells.push(v == null ? '' : row.fmt === 'pct' || row.unit === 'pct' ? (v * 100).toPrecision(8).replace(/\.?0+$/, '') + '%' : String(+v.toPrecision(12))); } lines.push((head ? ['  '.repeat(row.depth) + row.label] : []).concat(cells).join('\t')); }
    return lines.join('\n');
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (editing) return;
    const k = e.key;
    if (k === 'ArrowDown' || k === 'ArrowUp' || k === 'ArrowLeft' || k === 'ArrowRight') { e.preventDefault(); move(k === 'ArrowDown' ? 1 : k === 'ArrowUp' ? -1 : 0, k === 'ArrowRight' ? 1 : k === 'ArrowLeft' ? -1 : 0, e.shiftKey); return; }
    if (!sel) return;
    if (k === 'Tab') { e.preventDefault(); move(0, e.shiftKey ? -1 : 1); return; }
    if (k === 'Enter' || k === 'F2') { e.preventDefault(); if (rows[sel.r]?.editable) setEditing({ ...sel, text: editText(sel.r, sel.c) }); return; }
    if (k === 'Backspace' || k === 'Delete') {
      e.preventDefault(); const q = rect()!; let n = 0;
      edit(m => { for (let r = q.r0; r <= q.r1; r++) if (rows[r].kind === 'node' && rows[r].editable) for (let c = q.c0; c <= q.c1; c++) if (adjAt(rows[r].id!, c).length) { write(m, rows[r], c, null); n++; } });
      toast(n ? `Removed ${n} adjustment${n > 1 ? 's' : ''}: back to the calculation` : 'Only adjusted (amber) cells can be cleared; assumptions are typed over'); return;
    }
    if (k.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey && /[-\d.,%]/.test(k) && rows[sel.r]?.editable) { e.preventDefault(); setEditing({ ...sel, text: k, typed: true }); }
  };
  const editText = (r: number, c: number) => { const row = rows[r], v = row.base ? row.base(c) : row.get(c); if (v == null) return ''; return row.fmt === 'pct' || row.unit === 'pct' ? String(+(v * 100).toPrecision(10)) : String(+v.toPrecision(12)); };
  const onCopy = (e: React.ClipboardEvent) => { if (editing) return; const q = rect(); if (!q) return; e.preventDefault(); e.clipboardData.setData('text/plain', tsv(q)); };
  const onPaste = (e: React.ClipboardEvent) => {
    if (editing || !sel) return;
    const text = e.clipboardData.getData('text/plain'); if (!text) return;
    e.preventDefault();
    const grid = text.replace(/\r/g, '').replace(/\n$/, '').split('\n').map(l => l.split('\t'));
    let done = 0, skipped = 0, bad = 0;
    edit(m => grid.forEach((line, i) => line.forEach((cell, j) => {
      const r = sel.r + i, c = sel.c + j, row = rows[r]; if (!row || c >= cols.length) return;
      if (!row.editable) { if (cell.trim()) skipped++; return; }
      const v = parse(cell, row.fmt === 'pct' || row.unit === 'pct', true);
      if (v == null) return; if (Number.isNaN(v)) { bad++; return; }
      write(m, row, c, v); done++;
    })));
    setAnchor(sel); setSel({ r: Math.min(rows.length - 1, sel.r + grid.length - 1), c: Math.min(cols.length - 1, sel.c + Math.max(...grid.map(l => l.length)) - 1) });
    toast(`Pasted ${done} value${done === 1 ? '' : 's'}${skipped ? ` · ${skipped} on calculated totals skipped` : ''}${bad ? ` · ${bad} not numbers` : ''}`, !!bad);
  };
  const copyAll = async () => { try { await navigator.clipboard.writeText(tsv({ r0: 0, r1: rows.length - 1, c0: 0, c1: cols.length - 1 }, true)); toast('Copied the grid: paste it into Excel'); } catch { toast('The browser blocked the clipboard', true); } };

  const label = (r: GRow) => r.evs ? <><EvBadge events={r.evs} compact />{' '}{r.label}</> : r.kind === 'node' || r.kind === 'rev' ? <><a href="#" onClick={e => { e.preventDefault(); onSelect(r.kind === 'rev' ? (r.key === '@gtnpct' ? '@gtn' : r.key === '@netra' ? '@net' : r.key) : r.id!); }}>{r.label}</a>{' '}<EvBadge step={r.kind === 'rev' ? r.key : r.id!} map={evm} /></> : r.label;

  return <div className="stack" style={{ gap: 10 }}>
    <div className="row wrap" style={{ gap: 10 }}>
      <Seg value={gran} onChange={v => { setGran(v); setSel(null); setAnchor(null); }} options={[['year', 'By year'], ['month', 'By month']]} />
      <select className="inp sm" style={{ width: 170 }} value={gm} onChange={e => setGm(e.target.value)} aria-label="Market">{model.markets.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}<option value="ALL">All markets (read only)</option></select>
      <label className="row small"><input type="checkbox" checked={withDrivers} onChange={e => setWithDrivers(e.target.checked)} />Assumption rows</label>
      <input className="inp sm" style={{ width: 240 }} placeholder="Reason for manual edits (kept with each)" value={reason} onChange={e => setReason(e.target.value)} aria-label="Reason for manual edits" />
      <span className="grow" />
      <button className={'btn sm' + (showAdj ? ' on' : '')} onClick={() => setShowAdj(s => !s)}>Adjustments{adjs.length ? ` (${adjs.length})` : ''}</button>
      <span className="gicons">
        <span className="gkeywrap"><button className={'gicon' + (keyOpen ? ' on' : '')} onClick={() => setKeyOpen(o => !o)} aria-expanded={keyOpen} title="What the colours mean" aria-label="What the colours mean">?</button>
          {keyOpen && <div className="gkeypop" role="dialog" aria-label="Grid key">
            <div><span className="gkey in" /> Assumption: type or paste to replace its curve with these values</div>
            <div><span className="gkey calc" /> Calculated from the steps above</div>
            <div><span className="gkey adj" /> Manual adjustment: overrides the calculation (Delete removes it, ⌘Z undoes it)</div>
            <div><span className="gkey evk" /> Changed by an event: hover for the entered value</div>
            <div><span className="gkey sck" /> Set by the scenario you are viewing: hover for the base value</div>
            <div className="muted">{gran === 'year' ? 'Stocks show the yearly average; flows the yearly total.' : 'Monthly values.'} Click a cell and type, or paste a block from Excel. Shift-click or Shift+arrows select a range to copy. Enter edits, Esc cancels. Hover a row label for ▴▾ to set its decimal places.</div>
          </div>}</span>
        <button className="gicon" onClick={copyAll} title="Copy the grid (paste into Excel)" aria-label="Copy the grid"><svg width="14" height="14" viewBox="0 0 14 14" aria-hidden><rect x="4.5" y="4.5" width="8" height="8" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.3" /><rect x="1.5" y="1.5" width="8" height="8" rx="1.5" fill="var(--surface)" stroke="currentColor" strokeWidth="1.3" /></svg></button>
      </span>
    </div>
    {showAdj && <div className="card flush"><table className="t"><thead><tr><th>Step</th><th>Market</th><th>Period</th><th className="r">Value</th><th>Reason</th><th>By</th><th /></tr></thead><tbody>
      {!adjs.length && <tr><td colSpan={7} className="muted small">No manual adjustments. Type over a calculated (black) cell to add one.</td></tr>}
      {adjs.map(a => <tr key={a.id}><td><a href="#" onClick={e => { e.preventDefault(); onSelect(a.node); }}>{result.nodeMeta[a.node]?.label || a.node}</a></td><td>{a.market}</td><td className="mono">{a.period}</td><td className="r mono">{fmtNum(a.value)}</td>
        <td>{can('inputs') ? <input className="inp sm" style={{ width: '100%' }} defaultValue={a.reason || ''} placeholder="Why?" onBlur={e => { const v = e.target.value.trim(); if (v !== (a.reason || '')) edit(m => { const x = (m.adjustments || []).find(y => y.id === a.id); if (x) x.reason = v || undefined; }); }} /> : a.reason}</td>
        <td className="tiny muted">{a.by}{a.at ? ` · ${when(a.at)}` : ''}</td>
        <td>{can('inputs') && <button className="btn sm ghost danger" onClick={() => edit(m => clearAdjustments(m, x => x.id === a.id))}>Remove</button>}</td></tr>)}
    </tbody></table></div>}
    <div className="gridv card flush" ref={box} tabIndex={0} onKeyDown={onKey} onCopy={onCopy} onPaste={onPaste} aria-label="Forecast grid" role="grid">
      <table><thead><tr><th className="lab">{all ? 'All markets' : model.markets.find(g => g.id === gm)?.name}</th>{cols.map((c, i) => <th key={c} className={gran === 'year' && result.annual[i]?.actualMonths ? 'act' : ''}>{c}</th>)}</tr></thead>
        <tbody>{rows.map((r, ri) => r.kind === 'stage' || r.kind === 'stream' ? <tr key={r.key} className={'g-' + r.kind}><td className="lab" style={{ paddingLeft: 10 + r.depth * 14 }}>{r.label}</td><td colSpan={cols.length} /></tr>
          : <tr key={r.key} className={'g-' + r.kind}>
            <td className="lab" style={{ paddingLeft: 10 + r.depth * 14 }} title={r.title}>{label(r)}{r.kind === 'node' && r.level && <span className="tiny muted"> avg</span>}{r.title && <span className="tiny muted"> · typed</span>}
              <span className="dps" role="group" aria-label={`Decimal places for ${r.label}`}><span className="tiny muted">{dpOf(r) ?? 'auto'}</span><button type="button" onClick={() => bumpRow(r, 1)} title="More decimal places" aria-label="More decimal places">▴</button><button type="button" onClick={() => bumpRow(r, -1)} title="Fewer decimal places" aria-label="Fewer decimal places">▾</button></span></td>
            {cols.map((_, ci) => {
              const v = r.get(ci), on = sel?.r === ri && sel?.c === ci, adj = r.kind === 'node' ? adjAt(r.id!, ci) : [], evc = !!r.evAt?.(ci), scc = !evc && !!r.scAt?.(ci);
              const tip = scc ? `Base ${show(r.base!(ci), r, r.unit, dpOf(r))} → ${show(v, r, r.unit, dpOf(r))} in ${r.scName}${r.editable ? '. Typing here changes the base value.' : ''}` : evc ? `Entered ${show(r.base!(ci), r, r.unit, dpOf(r))} → ${show(v, r, r.unit, dpOf(r))} after ${r.evs!.map(e => e.name).join('; ')}${r.editable ? '. Typing here changes the entered value; the event still applies.' : ''}` : adj.length ? `Calculated ${show(calcVal(r.id!, ci) ?? null, r)} → adjusted ${show(v, r)}\n${adj.map(a => `${a.period}: ${a.reason || 'no reason given'}${a.by ? ` (${a.by}${a.at ? ', ' + when(a.at) : ''})` : ''}`).join('\n')}` : undefined;
              return <td key={ci} data-rc={`${ri}-${ci}`} className={(on ? 'on ' : '') + (inRect(ri, ci) ? 'rg ' : '') + (adj.length ? 'adj ' : '') + (evc ? 'evc ' : '') + (scc ? 'scc ' : '') + (r.editable ? 'ed' : '')} title={tip}
                onMouseDown={e => { if (editing && !(editing.r === ri && editing.c === ci)) { commit(editing.r, editing.c, editing.text); setEditing(null); } if (e.shiftKey && sel) setSel({ r: ri, c: ci }); else { setSel({ r: ri, c: ci }); setAnchor({ r: ri, c: ci }); } box.current?.focus({ preventScroll: true }); }}
                onDoubleClick={() => r.editable && setEditing({ r: ri, c: ci, text: editText(ri, ci) })}>
                {editing && editing.r === ri && editing.c === ci ? <input autoFocus className="gin" value={editing.text} onChange={e => setEditing({ ...editing, text: e.target.value })} onFocus={e => { const t = e.currentTarget; if (editing.typed) t.setSelectionRange(t.value.length, t.value.length); else t.select(); }}
                  onKeyDown={e => { if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); commit(ri, ci, editing.text); setEditing(null); box.current?.focus({ preventScroll: true }); move(e.key === 'Enter' ? (e.shiftKey ? -1 : 1) : 0, e.key === 'Tab' ? (e.shiftKey ? -1 : 1) : 0); } if (e.key === 'Escape') { e.preventDefault(); setEditing(null); box.current?.focus({ preventScroll: true }); } }}
                  onBlur={() => { commit(ri, ci, editing.text); setEditing(null); }} /> : show(v, r, r.unit, dpOf(r))}
              </td>;
            })}
          </tr>)}</tbody></table>
    </div>
  </div>;
}
