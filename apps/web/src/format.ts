import type { Driver } from '@meridian/engine';

const SYM: Record<string, string> = { USD: '$', EUR: '€', GBP: '£', JPY: '¥', CHF: 'CHF ', CNY: '¥' };
export const sym = (cur = 'USD') => SYM[cur] ?? cur + ' ';

export function money(v: number | null | undefined, cur = 'USD', dp?: number): string {
  if (v == null || !Number.isFinite(v)) return '–';
  const a = Math.abs(v), s = v < 0 ? '−' : '', c = sym(cur);
  if (a >= 1e9) return `${s}${c}${(a / 1e9).toFixed(dp ?? (a >= 1e10 ? 1 : 2))}B`;
  if (a >= 1e6) return `${s}${c}${(a / 1e6).toFixed(dp ?? (a >= 1e8 ? 0 : 1))}M`;
  if (a >= 1e3) return `${s}${c}${(a / 1e3).toFixed(dp ?? 0)}K`;
  return `${s}${c}${a.toFixed(dp ?? 0)}`;
}
export function num(v: number | null | undefined, dp?: number): string {
  if (v == null || !Number.isFinite(v)) return '–';
  const a = Math.abs(v), s = v < 0 ? '−' : '';
  if (a >= 1e9) return `${s}${(a / 1e9).toFixed(dp ?? 2)}B`;
  if (a >= 1e6) return `${s}${(a / 1e6).toFixed(dp ?? 2)}M`;
  if (a >= 1e4) return `${s}${(a / 1e3).toFixed(dp ?? 1)}K`;
  return `${s}${a.toLocaleString(undefined, { maximumFractionDigits: dp ?? (a < 10 ? 2 : 0) })}`;
}
export const pct = (v: number | null | undefined, dp = 1) => (v == null || !Number.isFinite(v) ? '–' : `${(v * 100).toFixed(dp)}%`);
export const signed = (v: number, cur: string) => (v >= 0 ? '+' : '') + money(v, cur);

/** Display a driver value in its unit. */
const r2 = (n: number) => n.toLocaleString(undefined, { maximumFractionDigits: 2 });
export function fmtDriver(d: Driver, v: unknown, cur = 'USD'): string {
  if (v == null || v === '') return '—';
  if (d.unit === 'date') return String(v);
  const n = Number(v);
  switch (d.unit) {
    case 'pct': return pct(n, n < 0.01 && n > 0 ? 2 : 1);
    case 'currency': return n < 100000 ? n.toLocaleString(undefined, { style: 'currency', currency: cur, maximumFractionDigits: n < 1000 ? 2 : 0 }) : money(n, cur);
    case 'millions': return `${n.toLocaleString(undefined, { maximumFractionDigits: 2 })}M`;
    case 'per100k': return `${r2(n)} /100k`;
    case 'months': return `${r2(n)} mo`;
    case 'years': return `${r2(n)} yr`;
    case 'weeks': return `${r2(n)} wk`;
    case 'count': return num(n);
    default: return n.toLocaleString(undefined, { maximumFractionDigits: 4 });
  }
}
/** Editing works in display units: percentages as 0–100. */
export const toInput = (d: Driver, v: unknown) => (v == null || v === '' ? '' : d.unit === 'pct' ? String(+(Number(v) * 100).toPrecision(10)) : String(v));
export const fromInput = (d: Driver, s: string): number | string | null => {
  if (s.trim() === '') return null;
  if (d.unit === 'date') return s.trim();
  const n = Number(s); if (!Number.isFinite(n)) return null;
  return d.unit === 'pct' ? n / 100 : n;
};
export const when = (iso: string) => { const d = new Date(iso); return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) + ' ' + d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }); };
