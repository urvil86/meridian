import type { CurveShape, MV } from './types.ts';

/* ------------------------------------------------------------------ calendar */
/** Absolute month number for a YYYY-MM (or YYYY, = January) string. */
export function absMonth(s: string): number {
  const [y, m] = String(s).split('-').map(Number);
  if (!Number.isFinite(y)) throw new Error(`Bad date "${s}" (expected YYYY-MM)`);
  return y * 12 + ((m || 1) - 1);
}
export function monthLabel(abs: number): string {
  return `${Math.floor(abs / 12)}-${String((abs % 12) + 1).padStart(2, '0')}`;
}
export const isDateStr = (s: unknown): s is string => typeof s === 'string' && /^\d{4}(-\d{2})?$/.test(s);

/* ------------------------------------------------------------------ values by market */
export function pick<T>(v: MV<T> | undefined, market: string): T | undefined {
  if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
    const o = v as { [k: string]: T };
    return market in o ? o[market] : o.all;
  }
  return v as T | undefined;
}
export const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);

/* ------------------------------------------------------------------ curves */
/** Shapes for paths between two values, x in [0, 1]. */
export const PATH_CURVES: Record<string, (x: number) => number> = {
  s: x => { const f = (t: number) => 1 / (1 + Math.exp(-10 * (t - 0.5))); return (f(x) - f(0)) / (f(1) - f(0)); },
  linear: x => x,
  fast: x => 1 - Math.pow(1 - x, 2.5),
  slow: x => x * x
};

function uptakeRaw(shape: CurveShape, t: number, t2p: number): number {
  switch (shape) {
    case 'bass': { const P = 0.035, Q = 2.6 / t2p; const e = Math.exp(-(P + Q) * t); return (1 - e) / (1 + (Q / P) * e); }
    case 'gompertz': { const g = 3.2 / t2p; return Math.exp(-4 * Math.exp(-g * t)); }
    case 'fast': { const x = Math.min(1, t / t2p); return 1 - (1 - x) * (1 - x); }
    case 'slow': { const x = Math.min(1, t / t2p); return x * x; }
    case 'linear': return Math.min(1, t / t2p);
    default: { const k = 9 / t2p; return 1 / (1 + Math.exp(-k * (t - t2p / 2))); }
  }
}
/** Share of peak reached `t` years after launch, reaching 1 at `t2p` years. `points` gives an analog curve by whole year (index 0 = launch). */
export function uptake(shape: CurveShape, t: number, t2p: number, points?: number[]): number {
  if (t <= 0) return 0;
  if (shape === 'custom' && points && points.length) {
    const i = Math.floor(t);
    if (i >= points.length - 1) return clamp(points[points.length - 1], 0, 1.5);
    return clamp(points[i] + (points[i + 1] - points[i]) * (t - i), 0, 1.5);
  }
  t2p = Math.max(0.25, t2p);
  if (t >= t2p) return 1;
  const r0 = uptakeRaw(shape, 0, t2p), r1 = uptakeRaw(shape, t2p, t2p);
  return clamp((uptakeRaw(shape, t, t2p) - r0) / (r1 - r0), 0, 1);
}

/* ------------------------------------------------------------------ diffusion (ported from the Excel VBA `Diffusion`) */
export type DiffusionSpeed = 'slow' | 'medium' | 'fast';
/** VBA type: Slow = 1 (S-curve), Fast = 2 (fast start), anything else = 1.5 (an even blend of the two). */
export const DIFFUSION_TYPE: Record<DiffusionSpeed, number> = { slow: 1, medium: 1.5, fast: 2 };
const L15 = Math.log(1 / 0.15 - 1), L97 = Math.log(1 / 0.97 - 1), K97 = -Math.log(1 - 0.97); // K97 = 3.50655789731998
const softplus = (z: number) => (z > 30 ? z : Math.log1p(Math.exp(z)));
/** Step at time-to-peak (VBA StepFunction), averaged over [t, t + dt). */
const stepAvg = (at: number, t: number, dt: number) => (dt <= 0 ? (t >= at ? 1 : 0) : t + dt <= at ? 0 : t >= at ? 1 : 1 - (at - t) / dt);
/** Type 1: logistic S-curve at 15% of peak at tmax/4 and 97% at tmax. */
function diffType1(t: number, tmax: number, dt: number): number {
  const lag = tmax / 4;
  if (tmax <= 0) return stepAvg(Math.max(0, tmax), t, dt);
  const r = lag / tmax, con = (L15 - r * L97) / (1 - r), slo = (L97 - con) / tmax;
  if (dt <= 0) return t < 0 ? 0 : 1 / (1 + Math.exp(con + slo * t));
  const F = (x: number) => ((con + slo * x) - softplus(con + slo * x)) / slo; // ∫ 1/(1+e^(con+slo·x)) dx
  const lo = Math.max(t, 0), hi = Math.max(t + dt, 0);
  return (F(hi) - F(lo)) / dt;
}
/** Type 2: 1 − e^(−k·t), 97% of peak at tmax. */
function diffType2(t: number, tmax: number, dt: number): number {
  if (tmax <= 0) return stepAvg(0, t, dt);
  const k = K97 / tmax;
  if (dt <= 0) return t < 0 ? 0 : 1 - Math.exp(-k * t);
  const G = (x: number) => x + Math.exp(-k * x) / k;
  const lo = Math.max(t, 0), hi = Math.max(t + dt, 0);
  return (G(hi) - G(lo)) / dt;
}
/** Workbook convention for "Time to Peak (in Years)": (months − 1) / 15. Under 1 month gives a negative value, which keeps the curve at 0. */
export const diffusionYears = (months: number) => (months - 1) / 15;
/** Share of peak `t` years after start, `tmax` years to peak, averaged over the next `dt` years (0 = point value).
 *  `type` 1…2 blends the S-curve (1) and the fast curve (2), exactly as the workbook's Diffusion(dblType, …) does. */
export function diffusion(type: number, t: number, tmax: number, dt = 0): number {
  if (tmax < 0) return 0;
  const w = clamp(type, 1, 2) - 1;
  return (1 - w) * diffType1(t, tmax, dt) + w * diffType2(t, tmax, dt);
}

/* ------------------------------------------------------------------ determinism */
/** Seeded PRNG (mulberry32): identical seeds give identical draws on every machine. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
/** JSON with sorted keys, so equal models serialise identically. */
export function canonical(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v ?? null);
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  const o = v as Record<string, unknown>;
  return '{' + Object.keys(o).filter(k => o[k] !== undefined).sort().map(k => JSON.stringify(k) + ':' + canonical(o[k])).join(',') + '}';
}
/** 53-bit string hash (cyrb53), rendered as 14 hex digits. Synchronous and identical in Node and browsers. */
export function hash(str: string, seed = 0): string {
  let h1 = 0xdeadbeef ^ seed, h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).toUpperCase().padStart(14, '0');
}
export const deepClone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

export function quantile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const i = (sorted.length - 1) * p, lo = Math.floor(i), hi = Math.ceil(i);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
}
