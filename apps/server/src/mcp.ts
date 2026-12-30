/* MCP server (Streamable HTTP, JSON responses). Lets a company's own agents — or any MCP client — use Meridian's
 * tools with a personal API token: read forecasts, run what-ifs, propose changes, start workflows. Every call acts
 * as the token's user, so roles, proposals and audit apply exactly as in the app. */
import { createHash, randomBytes } from 'node:crypto';
import type { Context } from 'hono';
import { z } from 'zod';
import type { DB } from './db.ts';
import { now, uid } from './db.ts';
import { forecastTools, platformTools } from './agent.ts';
import { tool, type AgentTool, type Actor } from './runtime.ts';
import type { Model } from '@meridian/engine';

export const hashToken = (t: string) => createHash('sha256').update(t).digest('hex');
export function createToken(db: DB, userId: string, name: string) {
  const token = 'mrd_' + randomBytes(24).toString('base64url');
  db.prepare('INSERT INTO api_tokens (id, user_id, name, token_hash, created_at) VALUES (?, ?, ?, ?, ?)').run(uid('t_'), userId, name, hashToken(token), now());
  return token;
}
export function actorForToken(db: DB, header: string | undefined): Actor | null {
  const t = header?.replace(/^Bearer\s+/i, '').trim(); if (!t) return null;
  const row = db.prepare('SELECT u.id, u.name, u.role, u.org_id, u.active, k.id AS kid FROM api_tokens k JOIN users u ON u.id = k.user_id WHERE k.token_hash = ?').get(hashToken(t)) as (Actor & { active: number; kid: string }) | undefined;
  if (!row || !row.active) return null;
  db.prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?').run(now(), row.kid);
  return { id: row.id, name: row.name, role: row.role, org_id: row.org_id };
}

const STUB = { markets: [], drivers: {}, scenarios: [], events: [], flow: { roots: [] } } as unknown as Model;
function toolset(db: DB, actor: Actor): { defs: AgentTool[]; call(name: string, args: Record<string, unknown>): Promise<unknown> } {
  const list = tool('list_forecasts', 'Forecasts in your organisation with their headline KPIs.', z.object({}), () =>
    (db.prepare('SELECT id, name, status, kpis_json, updated_at FROM forecasts WHERE org_id = ? AND archived = 0 ORDER BY updated_at DESC').all(actor.org_id) as { id: string; name: string; status: string; kpis_json: string | null; updated_at: string }[])
      .map(f => ({ id: f.id, name: f.name, status: f.status, kpis: f.kpis_json ? JSON.parse(f.kpis_json) : null, updated_at: f.updated_at })));
  const withF = forecastTools(db, '', STUB, []).map(t => ({ ...t, def: { ...t.def, schema: { ...t.def.schema, properties: { forecast_id: { type: 'string', description: 'Forecast id from list_forecasts' }, ...((t.def.schema.properties as object) || {}) }, required: ['forecast_id', ...((t.def.schema.required as string[]) || [])] } } }));
  const plat = platformTools(db, actor, null);
  return {
    defs: [list, ...withF, ...plat],
    async call(name, args) {
      if (name === 'list_forecasts') return list.run({} as never);
      const p = plat.find(t => t.def.name === name);
      if (p) { const v = p.schema.safeParse(args); if (!v.success) throw new Error(v.error.message); return p.run(v.data as never); }
      const fid = String(args.forecast_id || '');
      const f = db.prepare('SELECT model_json FROM forecasts WHERE id = ? AND org_id = ?').get(fid, actor.org_id) as { model_json: string } | undefined;
      if (!f) throw new Error('Unknown forecast_id; call list_forecasts');
      const created: string[] = [];
      const t = forecastTools(db, fid, JSON.parse(f.model_json), created).find(x => x.def.name === name);
      if (!t) throw new Error(`Unknown tool ${name}`);
      const { forecast_id: _f, ...rest } = args; void _f;
      const v = t.schema.safeParse(rest); if (!v.success) throw new Error(v.error.message);
      const out = await t.run(v.data as never);
      if (created.length) db.prepare('INSERT INTO audit (org_id, forecast_id, user_id, user_name, role, action, detail_json, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(actor.org_id, fid, actor.id, actor.name, actor.role, `Proposed a change via MCP (${name})`, JSON.stringify({ proposals: created }), now());
      return out;
    }
  };
}

type RpcReq = { jsonrpc: '2.0'; id?: string | number | null; method: string; params?: Record<string, any> };
export async function mcpHandler(db: DB, c: Context) {
  if (c.req.method !== 'POST') return c.json({ error: 'Use POST (Streamable HTTP, JSON responses)' }, 405);
  const actor = actorForToken(db, c.req.header('authorization'));
  if (!actor) return c.json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Send a Meridian API token as Authorization: Bearer mrd_…' } }, 401);
  let body: RpcReq | RpcReq[];
  try { body = await c.req.json(); } catch { return c.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400); }
  const ts = toolset(db, actor);
  const handle = async (r: RpcReq) => {
    if (r.id === undefined || r.method.startsWith('notifications/')) return null;
    try {
      switch (r.method) {
        case 'initialize': return { jsonrpc: '2.0', id: r.id, result: { protocolVersion: r.params?.protocolVersion || '2025-06-18', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'meridian', version: '1.0.0' },
          instructions: 'Meridian forecasting tools. Start with list_forecasts. Numbers come from a deterministic engine. Changes are proposals a person approves; workflows stop at approval gates.' } };
        case 'ping': return { jsonrpc: '2.0', id: r.id, result: {} };
        case 'tools/list': return { jsonrpc: '2.0', id: r.id, result: { tools: ts.defs.map(t => ({ name: t.def.name, description: t.def.description, inputSchema: t.def.schema })) } };
        case 'tools/call': {
          try { const out = await ts.call(String(r.params?.name), r.params?.arguments || {}); return { jsonrpc: '2.0', id: r.id, result: { content: [{ type: 'text', text: typeof out === 'string' ? out : JSON.stringify(out) }] } }; }
          catch (e) { return { jsonrpc: '2.0', id: r.id, result: { content: [{ type: 'text', text: (e as Error).message }], isError: true } }; }
        }
        default: return { jsonrpc: '2.0', id: r.id, error: { code: -32601, message: `Method not found: ${r.method}` } };
      }
    } catch (e) { return { jsonrpc: '2.0', id: r.id, error: { code: -32603, message: (e as Error).message } }; }
  };
  if (Array.isArray(body)) { const out = (await Promise.all(body.map(handle))).filter(Boolean); return out.length ? c.json(out) : c.body(null, 202); }
  const out = await handle(body);
  return out ? c.json(out) : c.body(null, 202);
}
