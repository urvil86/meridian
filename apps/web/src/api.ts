import type { Model, Kpis } from '@meridian/engine';

export class ApiError extends Error { constructor(public status: number, message: string, public body?: unknown) { super(message); } }

async function req<T>(method: string, path: string, body?: unknown): Promise<T> {
  const r = await fetch('/api' + path, { method, credentials: 'same-origin', headers: { 'content-type': 'application/json', 'x-meridian': '1' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = (r.headers.get('content-type') || '').includes('json') ? await r.json() : null;
  if (!r.ok) {
    if (r.status === 401 && path !== '/auth/login') window.dispatchEvent(new Event('meridian:signedout'));
    throw new ApiError(r.status, (data && data.error) || r.statusText, data);
  }
  return data as T;
}
/** POST and read a newline-delimited JSON stream, calling onEvent for each line. Abort with the signal. */
async function stream(path: string, body: unknown, onEvent: (e: Record<string, unknown>) => void, signal?: AbortSignal): Promise<void> {
  const r = await fetch('/api' + path, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', 'x-meridian': '1' }, body: JSON.stringify(body), signal });
  if (!r.ok || !r.body) {
    const data = (r.headers.get('content-type') || '').includes('json') ? await r.json().catch(() => null) : null;
    if (r.status === 401) window.dispatchEvent(new Event('meridian:signedout'));
    throw new ApiError(r.status, (data && data.error) || r.statusText, data);
  }
  const rd = r.body.getReader(), dec = new TextDecoder(); let buf = '';
  for (;;) {
    const { value, done } = await rd.read(); if (done) break;
    buf += dec.decode(value, { stream: true });
    let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (line) { try { onEvent(JSON.parse(line)); } catch { /* partial line */ } } }
  }
}
export const api = {
  stream,
  get: <T>(p: string) => req<T>('GET', p),
  post: <T>(p: string, b?: unknown) => req<T>('POST', p, b ?? {}),
  put: <T>(p: string, b: unknown) => req<T>('PUT', p, b),
  patch: <T>(p: string, b: unknown) => req<T>('PATCH', p, b),
  del: <T>(p: string) => req<T>('DELETE', p)
};

export interface Me { id: string; name: string; email: string; role: string; roleName: string; perms: string[]; org: { id: string; name: string } }
export interface ForecastSummary { id: string; name: string; templateId: string | null; status: string; rev: number; kpis: Kpis | null; hash: string; updatedAt: string; owner: string; pending: number; latestVersion: { label: string; status: string } | null; meta: Record<string, string | undefined>; markets: string[]; currency: string; volumeUnit: string }
export interface ForecastDoc { id: string; name: string; status: string; rev: number; templateId: string | null; model: Model; kpis: Kpis | null; hash: string; updatedAt: string }
export interface Template { id: string; name: string; family: string; therapyArea: string; description: string; kind: string; markets: string[]; blocks: number }
export interface Version { id: string; number: number; label: string; note: string | null; status: string; modelHash: string; runHash: string; kpis: Kpis | null; scenarioId: string; createdBy: string; createdAt: string; decidedBy: string | null; decidedAt: string | null; decisionNote: string | null }
export interface AuditRow { id: number; user_name: string; role: string; action: string; detail: { changes?: { area: string; id?: string; what: string }[]; before?: number; after?: number; [k: string]: unknown } | null; at: string }
export interface ProposalRow { id: string; source: string; kind: 'driver' | 'event' | 'flow'; payload: { kind: 'driver'; driverId: string; market: string; value: number; source?: string } | { kind: 'event'; event: import('@meridian/engine').ForecastEvent } | { kind: 'flow'; summary: string; steps: string[]; impact?: { before: { cumNet: number; peakNet: number; peakYear?: string; npv: number }; after: { cumNet: number; peakNet: number; peakYear?: string; npv: number } }; warnings?: string[]; step?: string; confidence?: ('high' | 'medium' | 'low')[] }; rationale: string; status: string; created_at: string; decided_by_name: string | null }
export interface MetaInfo { roles: Record<string, { name: string; desc: string; perms: string[] }>; nodeTypes: Record<string, { name: string; does: string; examples: string }>; agent: { enabled: boolean; model: string | null; label?: string | null; provider?: string } }
