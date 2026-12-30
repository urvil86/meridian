/* API for the agentic layer: AI model settings, API tokens, data connections, datasets, uploads, context, skills,
 * agent runs (the control tower), and the scheduler. */
import type { Hono, Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DB } from './db.ts';
import { now, uid } from './db.ts';
import type { User } from './auth.ts';
import { can, denyMessage, type Perm } from './governance.ts';
import { getLlmSettings, saveLlmSettings, publicLlm, makeClient, testClient, type LlmConfig } from './llm.ts';
import { KINDS, connect, type Kind } from './connectors.ts';
import { seal, open, hint } from './secrets.ts';
import { parseFlatFile, profile } from './ingest.ts';
import { listContext, addContext, listSkills } from './context.ts';
import { startRun, decideGate, cancelRun, runDetail, workflows, PermissionError, type Actor } from './runtime.ts';
import { createToken, mcpHandler } from './mcp.ts';
import './workflows.ts';

type Env = { Variables: { user: User } };
const fail = (s: 400 | 403 | 404 | 409 | 422, m: string): never => { throw new HTTPException(s, { message: m }); };
const actorOf = (u: User): Actor => ({ id: u.id, name: u.name, role: u.role, org_id: u.org_id });

export function agenticRoutes(app: Hono<Env>, db: DB, dataDir: string) {
  const need = (c: Context<Env>, p: Perm) => { const u = c.get('user'); if (!can(u.role, p)) fail(403, denyMessage(u.role, [p])); };
  const audit = (c: Context<Env>, action: string, detail?: unknown, forecastId: string | null = null) => { const u = c.get('user'); db.prepare('INSERT INTO audit (org_id, forecast_id, user_id, user_name, role, action, detail_json, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(u.org_id, forecastId, u.id, u.name, u.role, action, detail === undefined ? null : JSON.stringify(detail), now()); };
  const org = (c: Context<Env>) => c.get('user').org_id;

  /* ---------------------------------------------------------------- AI model (bring your own LLM) */
  const llmShape = z.object({ provider: z.enum(['anthropic', 'openai', 'azure', 'claude-subscription', 'none']), model: z.string().max(200), baseUrl: z.string().url().or(z.literal('')).optional(), apiVersion: z.string().max(40).optional(), headers: z.record(z.string(), z.string()).optional(), maxTokensParam: z.enum(['max_tokens', 'max_completion_tokens']).optional(), fallbacks: z.boolean().optional(), label: z.string().max(80).optional(), apiKey: z.string().max(4000).optional(), oauthToken: z.string().max(4000).optional() });
  app.get('/api/ai/settings', c => c.json(publicLlm(getLlmSettings(db, org(c)))));
  app.put('/api/ai/settings', async c => {
    need(c, 'ai');
    const b = llmShape.parse(await c.req.json()), { apiKey, oauthToken, ...cfg } = b;
    if (cfg.baseUrl === '') delete cfg.baseUrl;
    saveLlmSettings(db, org(c), cfg as LlmConfig, apiKey || oauthToken ? { ...(apiKey ? { apiKey } : {}), ...(oauthToken ? { oauthToken } : {}) } : null);
    audit(c, 'Changed the AI model', { provider: cfg.provider, model: cfg.model, baseUrl: cfg.baseUrl, keyChanged: !!apiKey || !!oauthToken });
    return c.json(publicLlm(getLlmSettings(db, org(c))));
  });
  app.post('/api/ai/test', async c => {
    need(c, 'ai');
    const b = llmShape.partial().parse(await c.req.json().catch(() => ({})));
    const cur = getLlmSettings(db, org(c));
    const cfg = b.provider ? ({ ...b, apiKey: undefined, oauthToken: undefined } as LlmConfig) : cur.config, sec = { ...cur.secret, ...(b.apiKey ? { apiKey: b.apiKey } : {}), ...(b.oauthToken ? { oauthToken: b.oauthToken } : {}) };
    const client = makeClient(cfg, sec); if (!client) fail(400, 'Choose a provider and model first');
    try { return c.json({ ok: true, ...(await testClient(client!)) }); } catch (e) { return c.json({ ok: false, error: (e as Error).message.slice(0, 400) }); }
  });

  /* ---------------------------------------------------------------- API tokens for MCP and integrations */
  app.get('/api/tokens', c => c.json(db.prepare('SELECT id, name, created_at, last_used_at FROM api_tokens WHERE user_id = ? ORDER BY created_at DESC').all(c.get('user').id)));
  app.post('/api/tokens', async c => { const b = z.object({ name: z.string().min(1).max(80) }).parse(await c.req.json()); const token = createToken(db, c.get('user').id, b.name); audit(c, 'Created an API token', { name: b.name }); return c.json({ token }); });
  app.post('/api/tokens/:id/revoke', c => { db.prepare('DELETE FROM api_tokens WHERE id = ? AND user_id = ?').run(c.req.param('id'), c.get('user').id); audit(c, 'Revoked an API token'); return c.json({ ok: true }); });

  /* ---------------------------------------------------------------- data connections */
  type ConnRow = { id: string; name: string; kind: Kind; config_json: string; secret_enc: string | null; status: string; status_detail: string | null; created_by_name: string; created_at: string; tested_at: string | null };
  const connOut = (r: ConnRow) => ({ id: r.id, name: r.name, kind: r.kind, kindName: KINDS[r.kind]?.name, config: JSON.parse(r.config_json), secrets: hint(open(r.secret_enc)), status: r.status, statusDetail: r.status_detail, createdBy: r.created_by_name, createdAt: r.created_at, testedAt: r.tested_at });
  const getConn = (c: Context<Env>) => { const r = db.prepare('SELECT * FROM connections WHERE id = ? AND org_id = ?').get(c.req.param('id') ?? '', org(c)) as ConnRow | undefined; if (!r) fail(404, 'No such connection'); return r!; };
  const connector = (r: ConnRow) => connect(r.kind, JSON.parse(r.config_json), open(r.secret_enc));
  const split = (kind: Kind, values: Record<string, string>) => {
    const spec = KINDS[kind]; if (!spec) fail(400, 'Unknown connector type');
    const cfg: Record<string, string> = {}, sec: Record<string, string> = {};
    for (const f of spec.fields) { const v = values[f.key]; if (v == null || v === '') { continue; } (f.secret ? sec : cfg)[f.key] = String(v); }
    return { cfg, sec };
  };
  app.get('/api/connectors', c => c.json(KINDS));
  app.get('/api/connections', c => c.json((db.prepare('SELECT * FROM connections WHERE org_id = ? ORDER BY name').all(org(c)) as unknown as ConnRow[]).map(connOut)));
  app.post('/api/connections', async c => {
    need(c, 'data');
    const b = z.object({ name: z.string().min(1).max(80), kind: z.enum(Object.keys(KINDS) as [Kind, ...Kind[]]), values: z.record(z.string(), z.string()) }).parse(await c.req.json());
    const { cfg, sec } = split(b.kind, b.values);
    const missing = KINDS[b.kind].fields.filter(f => !f.optional && !f.secret && !cfg[f.key]).map(f => f.label); if (missing.length) fail(422, `Missing: ${missing.join(', ')}`);
    const id = uid('cn_');
    db.prepare('INSERT INTO connections (id, org_id, name, kind, config_json, secret_enc, created_by_name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(id, org(c), b.name, b.kind, JSON.stringify(cfg), Object.keys(sec).length ? seal(sec) : null, c.get('user').name, now());
    audit(c, `Added data connection ${b.name}`, { kind: b.kind });
    return c.json({ id });
  });
  app.put('/api/connections/:id', async c => {
    need(c, 'data'); const r = getConn(c);
    const b = z.object({ name: z.string().min(1).max(80).optional(), values: z.record(z.string(), z.string()) }).parse(await c.req.json());
    const { cfg, sec } = split(r.kind, b.values);
    db.prepare("UPDATE connections SET name = ?, config_json = ?, secret_enc = ?, status = 'untested' WHERE id = ?").run(b.name || r.name, JSON.stringify({ ...JSON.parse(r.config_json), ...cfg }), seal({ ...open(r.secret_enc), ...sec }), r.id);
    audit(c, `Changed data connection ${r.name}`, { secretsChanged: Object.keys(sec) });
    return c.json({ ok: true });
  });
  app.post('/api/connections/:id/delete', c => { need(c, 'data'); const r = getConn(c); db.prepare('UPDATE datasets SET connection_id = NULL WHERE connection_id = ?').run(r.id); db.prepare('DELETE FROM connections WHERE id = ?').run(r.id); audit(c, `Removed data connection ${r.name}`); return c.json({ ok: true }); });
  app.post('/api/connections/:id/test', async c => {
    const r = getConn(c);
    try { const msg = await connector(r).test(); db.prepare("UPDATE connections SET status = 'ok', status_detail = ?, tested_at = ? WHERE id = ?").run(msg, now(), r.id); return c.json({ ok: true, message: msg }); }
    catch (e) { const m = (e as Error).message.slice(0, 400); db.prepare("UPDATE connections SET status = 'error', status_detail = ?, tested_at = ? WHERE id = ?").run(m, now(), r.id); return c.json({ ok: false, message: m }); }
  });
  app.get('/api/connections/:id/tables', async c => { try { return c.json(await connector(getConn(c)).tables()); } catch (e) { return fail(422, (e as Error).message); } });
  app.get('/api/connections/:id/describe', async c => { try { return c.json(await connector(getConn(c)).describe(c.req.query('table') || '')); } catch (e) { return fail(422, (e as Error).message); } });
  app.post('/api/connections/:id/query', async c => {
    need(c, 'actuals');
    const b = z.object({ sql: z.string().min(1).max(20_000), limit: z.number().int().min(1).max(5000).optional() }).parse(await c.req.json());
    try { const q = await connector(getConn(c)).query(b.sql, b.limit || 200); return c.json({ ...q, profile: profile({ name: 'q', columns: q.columns, rows: q.rows, notes: [] }) }); }
    catch (e) { return fail(422, (e as Error).message); }
  });

  /* ---------------------------------------------------------------- datasets (saved queries feeding forecasts) */
  app.get('/api/datasets', c => c.json((db.prepare('SELECT d.*, c.name AS connection_name, c.kind, f.name AS forecast_name FROM datasets d LEFT JOIN connections c ON c.id = d.connection_id LEFT JOIN forecasts f ON f.id = d.forecast_id WHERE d.org_id = ? ORDER BY d.name').all(org(c)) as { mapping_json: string | null }[]).map(d => ({ ...d, mapping: d.mapping_json ? JSON.parse(d.mapping_json) : null, mapping_json: undefined }))));
  const dsShape = z.object({ name: z.string().min(1).max(80), connectionId: z.string(), sql: z.string().min(1).max(20_000), forecastId: z.string().nullable().optional(), schedule: z.enum(['off', 'daily', 'weekly', 'monthly']).default('off'), description: z.string().max(500).optional() });
  app.post('/api/datasets', async c => {
    need(c, 'actuals'); const b = dsShape.parse(await c.req.json()), id = uid('ds_');
    if (!db.prepare('SELECT 1 FROM connections WHERE id = ? AND org_id = ?').get(b.connectionId, org(c))) fail(404, 'No such connection');
    db.prepare('INSERT INTO datasets (id, org_id, name, connection_id, sql, forecast_id, schedule, description, created_by_name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(id, org(c), b.name, b.connectionId, b.sql, b.forecastId || null, b.schedule, b.description || null, c.get('user').name, now());
    audit(c, `Saved dataset ${b.name}`); return c.json({ id });
  });
  app.put('/api/datasets/:id', async c => {
    need(c, 'actuals'); const b = dsShape.partial().parse(await c.req.json());
    const d = db.prepare('SELECT * FROM datasets WHERE id = ? AND org_id = ?').get(c.req.param('id'), org(c)) as Record<string, string> | undefined; if (!d) fail(404, 'No such dataset');
    const sqlChanged = b.sql && b.sql !== d!.sql;
    db.prepare('UPDATE datasets SET name = ?, sql = ?, forecast_id = ?, schedule = ?, description = ?, mapping_json = ? WHERE id = ?').run(b.name ?? d!.name, b.sql ?? d!.sql, b.forecastId === undefined ? d!.forecast_id : b.forecastId, b.schedule ?? d!.schedule, b.description ?? d!.description, sqlChanged ? null : d!.mapping_json, d!.id);
    audit(c, `Changed dataset ${b.name ?? d!.name}`, { sqlChanged }); return c.json({ ok: true, mappingReset: !!sqlChanged });
  });
  app.post('/api/datasets/:id/delete', c => { need(c, 'actuals'); db.prepare('DELETE FROM datasets WHERE id = ? AND org_id = ?').run(c.req.param('id'), org(c)); return c.json({ ok: true }); });

  /* ---------------------------------------------------------------- uploads (any flat file) */
  app.post('/api/uploads', async c => {
    const form = await c.req.parseBody();
    const file = form.file as File | undefined; if (!file || typeof file === 'string') fail(400, 'Attach a file');
    if (file!.size > 25 * 1024 * 1024) fail(422, 'Files up to 25 MB');
    if (!/\.(csv|tsv|txt|xlsx)$/i.test(file!.name)) fail(422, 'Upload a CSV, TSV, TXT or XLSX file');
    const id = uid('up_'), dir = join(dataDir, 'uploads'); mkdirSync(dir, { recursive: true });
    const path = join(dir, id + '_' + file!.name.replace(/[^\w.-]+/g, '_')), buf = Buffer.from(await file!.arrayBuffer());
    let tables;
    try { tables = await parseFlatFile(buf, file!.name); } catch (e) { return fail(422, 'Could not read the file: ' + (e as Error).message); }
    writeFileSync(path, buf);
    const forecastId = typeof form.forecastId === 'string' ? form.forecastId : null;
    db.prepare('INSERT INTO uploads (id, org_id, forecast_id, filename, size, path, created_by_name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(id, org(c), forecastId, file!.name, file!.size, path, c.get('user').name, now());
    audit(c, `Uploaded ${file!.name}`, { size: file!.size }, forecastId);
    return c.json({ id, filename: file!.name, tables: tables!.map(t => ({ name: t.name, rows: t.rows.length, columns: profile(t), notes: t.notes })) });
  });

  /* ---------------------------------------------------------------- context layer and skills */
  app.get('/api/context', c => c.json(listContext(db, org(c), { level: c.req.query('level'), status: c.req.query('status') })));
  const itemShape = z.object({ level: z.enum(['enterprise', 'domain', 'project']), scope: z.string().nullable().optional(), kind: z.enum(['term', 'alias', 'mapping', 'rule']), key: z.string().min(1).max(200), value: z.record(z.string(), z.unknown()) });
  app.post('/api/context', async c => { need(c, 'context'); const b = itemShape.parse(await c.req.json()); const [id] = addContext(db, org(c), [{ ...b, scope: b.scope ?? null, status: 'approved', source: 'Entered by hand' }], c.get('user').name); audit(c, `Added ${b.kind} "${b.key}" to the ${b.level} context`); return c.json({ id }); });
  app.put('/api/context/:id', async c => {
    need(c, 'context'); const b = itemShape.partial().extend({ status: z.enum(['approved', 'rejected', 'proposed']).optional() }).parse(await c.req.json());
    const r = db.prepare('SELECT * FROM context_items WHERE id = ? AND org_id = ?').get(c.req.param('id'), org(c)) as Record<string, string> | undefined; if (!r) fail(404, 'No such item');
    db.prepare('UPDATE context_items SET level = ?, scope = ?, kind = ?, key = ?, value_json = ?, status = ?, decided_by_name = ? WHERE id = ?').run(b.level ?? r!.level, b.scope === undefined ? r!.scope : b.scope, b.kind ?? r!.kind, b.key ?? r!.key, b.value ? JSON.stringify(b.value) : r!.value_json, b.status ?? r!.status, c.get('user').name, r!.id);
    audit(c, `Changed context "${b.key ?? r!.key}"`); return c.json({ ok: true });
  });
  app.post('/api/context/:id/delete', c => { need(c, 'context'); db.prepare('DELETE FROM context_items WHERE id = ? AND org_id = ?').run(c.req.param('id'), org(c)); audit(c, 'Removed a context item'); return c.json({ ok: true }); });
  app.get('/api/skills', c => c.json(listSkills(db, org(c))));
  const skillShape = z.object({ name: z.string().min(1).max(80), description: z.string().min(1).max(300), body: z.string().min(1).max(30_000), workflows: z.string().max(200), enabled: z.boolean().optional() });
  app.post('/api/skills', async c => { need(c, 'context'); const b = skillShape.parse(await c.req.json()), id = uid('sk_'); db.prepare('INSERT INTO skills (id, org_id, name, description, body, workflows, enabled, version, updated_by_name, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)').run(id, org(c), b.name, b.description, b.body, b.workflows, b.enabled === false ? 0 : 1, c.get('user').name, now()); audit(c, `Added playbook ${b.name}`); return c.json({ id }); });
  app.put('/api/skills/:id', async c => {
    need(c, 'context'); const b = skillShape.partial().parse(await c.req.json());
    const r = db.prepare('SELECT * FROM skills WHERE id = ? AND org_id = ?').get(c.req.param('id'), org(c)) as Record<string, string | number> | undefined; if (!r) fail(404, 'No such playbook');
    db.prepare('UPDATE skills SET name = ?, description = ?, body = ?, workflows = ?, enabled = ?, version = version + 1, updated_by_name = ?, updated_at = ? WHERE id = ?').run(b.name ?? r!.name, b.description ?? r!.description, b.body ?? r!.body, b.workflows ?? r!.workflows, b.enabled === undefined ? r!.enabled : b.enabled ? 1 : 0, c.get('user').name, now(), r!.id);
    audit(c, `Changed playbook ${b.name ?? r!.name}`); return c.json({ ok: true });
  });

  /* ---------------------------------------------------------------- agent runs (control tower) */
  app.get('/api/workflows', c => c.json(workflows()));
  app.get('/api/runs', c => {
    const f = c.req.query('forecastId');
    const rows = db.prepare(`SELECT r.id, r.forecast_id, r.workflow, r.title, r.status, r.stage, r.llm, r.started_by_name, r.created_at, r.updated_at, r.error, f.name AS forecast_name,
      (SELECT title FROM run_steps s WHERE s.run_id = r.id AND s.kind = 'gate' AND s.status = 'pending' ORDER BY id DESC LIMIT 1) AS pending_gate,
      (SELECT COUNT(*) FROM run_steps s WHERE s.run_id = r.id AND s.kind = 'check' AND s.status = 'fail') AS failed_checks
      FROM agent_runs r LEFT JOIN forecasts f ON f.id = r.forecast_id WHERE r.org_id = ? ${f ? 'AND r.forecast_id = ?' : ''} ORDER BY r.updated_at DESC LIMIT 200`).all(...(f ? [org(c), f] : [org(c)]));
    return c.json(rows);
  });
  app.post('/api/runs', async c => {
    const b = z.object({ workflow: z.string(), input: z.record(z.string(), z.unknown()) }).parse(await c.req.json());
    if (b.workflow === 'build_context') need(c, 'context'); else need(c, 'actuals');
    const fid = b.input.forecastId as string | undefined;
    if (fid && !db.prepare('SELECT 1 FROM forecasts WHERE id = ? AND org_id = ?').get(fid, org(c))) fail(404, 'Forecast not found');
    try { const id = startRun(db, actorOf(c.get('user')), b.workflow, b.input); audit(c, `Started agent workflow ${b.workflow}`, { run: id }, fid || null); return c.json({ id }); }
    catch (e) { return fail(422, e instanceof z.ZodError ? e.issues.map(i => i.message).join('; ') : (e as Error).message); }
  });
  app.get('/api/runs/:id', c => { const r = runDetail(db, c.req.param('id'), org(c)); if (!r) fail(404, 'No such run'); return c.json(r); });
  app.post('/api/runs/:id/:decision', async c => {
    const d = c.req.param('decision'), u = c.get('user');
    const b = z.object({ note: z.string().max(1000).optional(), actions: z.array(z.number().int()).optional(), edits: z.record(z.string(), z.record(z.string(), z.unknown())).optional() }).parse(await c.req.json().catch(() => ({})));
    try {
      if (d === 'cancel') cancelRun(db, c.req.param('id'), actorOf(u));
      else if (d === 'approve' || d === 'reject') await decideGate(db, c.req.param('id'), actorOf(u), d, { ...b, can: p => can(u.role, p as Perm) });
      else fail(400, 'Use approve, reject or cancel');
    } catch (e) { if (e instanceof HTTPException) throw e; return fail(e instanceof PermissionError ? 403 : 409, (e as Error).message); }
    audit(c, `${d[0].toUpperCase() + d.slice(1)}d an agent step`, { run: c.req.param('id'), note: b.note });
    return c.json({ ok: true });
  });

  /* ---------------------------------------------------------------- MCP */
  app.all('/mcp', c => mcpHandler(db, c));
}

/** Runs due dataset refreshes. Checked every 15 minutes; a refresh stops at its approval gate like any run. */
export function startScheduler(db: DB) {
  const DUE: Record<string, number> = { daily: 864e5, weekly: 7 * 864e5, monthly: 30 * 864e5 };
  const tick = () => {
    const rows = db.prepare("SELECT id, org_id, forecast_id, name, last_run_at, schedule FROM datasets WHERE schedule <> 'off' AND forecast_id IS NOT NULL AND connection_id IS NOT NULL").all() as { id: string; org_id: string; forecast_id: string; name: string; last_run_at: string | null; schedule: string }[];
    for (const d of rows) {
      if (d.last_run_at && Date.now() - Date.parse(d.last_run_at) < DUE[d.schedule]) continue;
      if (db.prepare("SELECT 1 FROM agent_runs WHERE workflow = 'load_data' AND input_json LIKE ? AND status IN ('running','awaiting_approval')").get(`%${d.id}%`)) continue;
      db.prepare('UPDATE datasets SET last_run_at = ? WHERE id = ?').run(now(), d.id);
      try { startRun(db, { id: 'scheduler', name: 'Scheduler', role: 'viewer', org_id: d.org_id }, 'load_data', { forecastId: d.forecast_id, datasetId: d.id }); } catch (e) { console.error('Scheduled refresh failed to start', d.name, e); }
    }
  };
  const t = setInterval(tick, 15 * 60_000); t.unref(); setTimeout(tick, 5_000).unref();
}
