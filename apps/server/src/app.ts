import { Hono, type Context } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import {
  run, tornado, monteCarlo, goalSeek, bridge, compareScenarios, validateModel, canonical, hash, NODE_TYPES, absMonth,
  type Model, type Metric
} from '@meridian/engine';
import { type DB, now, uid, tx } from './db.ts';
import { type User, createSession, dropSession, hashPassword, userForToken, verifyPassword } from './auth.ts';
import { ROLES, can, canCreate, diffModels, missingPerms, denyMessage, VERSION_FLOW, type Perm } from './governance.ts';
import { listTemplates, getTemplate } from './templates.ts';
import { applyProposal, seedSignalProposals, type Proposal } from './proposals.ts';
import { describeOp, type FlowOp } from './flow-ops.ts';
import { workbook } from './export.ts';
import { chat, offlineBriefing } from './agent.ts';
import { getLlmSettings } from './llm.ts';
import { agenticRoutes } from './agentic-routes.ts';
import { initAttachments, saveAttachment, ATTACH_TYPES } from './attachments.ts';
import { initSourceModels, readSource, saveSource, sourceOf, setTarget, reconcile, coverage } from './source-model.ts';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { seedContextDefaults } from './context.ts';
import { initChats, listChats, getChat, saveChat, deleteChat } from './chats.ts';

type Env = { Variables: { user: User } };
const COOKIE = 'meridian_session';

interface ForecastRow { id: string; org_id: string; name: string; template_id: string | null; status: string; model_json: string; rev: number; owner_id: string | null; kpis_json: string | null; run_hash: string | null; created_at: string; updated_at: string; archived: number }
interface VersionRow { id: string; forecast_id: string; number: number; label: string; note: string | null; status: string; model_json: string; model_hash: string; run_hash: string | null; kpis_json: string | null; scenario_id: string | null; created_by_name: string | null; created_at: string; decided_by_name: string | null; decided_at: string | null; decision_note: string | null }

const modelShape = z.object({
  id: z.string(), name: z.string(), meta: z.record(z.string(), z.unknown()), timeline: z.object({ start: z.string(), end: z.string(), yearStartMonth: z.number().optional() }),
  currency: z.string(), volumeUnit: z.string(), markets: z.array(z.object({ id: z.string(), name: z.string() }).passthrough()).min(1),
  channels: z.array(z.object({ id: z.string(), name: z.string() })), drivers: z.record(z.string(), z.object({ id: z.string(), label: z.string(), unit: z.string() }).passthrough()),
  flow: z.object({ roots: z.array(z.object({ id: z.string(), type: z.string() }).passthrough()) }), events: z.array(z.object({ id: z.string() }).passthrough()),
  scenarios: z.array(z.object({ id: z.string(), name: z.string() }).passthrough()).min(1), valuation: z.object({ margin: z.number(), wacc: z.number(), baseYear: z.number(), windowStart: z.number(), windowEnd: z.number() }),
  uncertain: z.array(z.string())
}).passthrough();

export const modelHash = (m: Model) => hash(canonical({ ...m, meta: undefined }));

export function createApp(db: DB, opts: { secureCookies?: boolean; allowSignup?: boolean; dataDir?: string } = {}) {
  const app = new Hono<Env>();
  initSourceModels(db); initAttachments(db); initChats(db);

  app.onError((err, c) => {
    if (err instanceof HTTPException) return c.json({ error: err.message }, err.status);
    if (err instanceof z.ZodError) return c.json({ error: 'Invalid request', details: err.issues }, 400);
    console.error(err);
    return c.json({ error: 'Server error: ' + (err as Error).message }, 500);
  });
  const fail = (status: 400 | 401 | 403 | 404 | 409 | 422 | 503, message: string): never => { throw new HTTPException(status, { message }); };

  /* ---------------------------------------------------------------- auth & CSRF */
  app.use('/api/*', async (c, next) => {
    if (c.req.method !== 'GET' && c.req.header('x-meridian') !== '1') fail(403, 'Missing request header');
    const open = ['/api/auth/login', '/api/auth/register', '/api/health', '/api/auth/config'];
    if (!open.includes(c.req.path)) {
      const u = userForToken(db, getCookie(c, COOKIE));
      if (!u) fail(401, 'Sign in required');
      c.set('user', u!);
    }
    await next();
  });
  const audit = (c: Context<Env>, forecastId: string | null, action: string, detail?: unknown) => {
    const u = c.get('user');
    db.prepare('INSERT INTO audit (org_id, forecast_id, user_id, user_name, role, action, detail_json, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(u.org_id, forecastId, u.id, u.name, u.role, action, detail === undefined ? null : JSON.stringify(detail), now());
  };
  const need = (c: Context<Env>, p: Perm) => { const u = c.get('user'); if (!can(u.role, p)) fail(403, denyMessage(u.role, [p])); };
  const meOut = (u: User) => ({ id: u.id, name: u.name, email: u.email, role: u.role, roleName: ROLES[u.role as keyof typeof ROLES]?.name, perms: ROLES[u.role as keyof typeof ROLES]?.perms || [], org: { id: u.org_id, name: u.org_name } });

  app.get('/api/health', c => c.json({ ok: true }));
  app.get('/api/auth/config', c => c.json({ allowSignup: !!opts.allowSignup }));
  app.post('/api/auth/login', async c => {
    const b = z.object({ email: z.string().email(), password: z.string().min(1) }).parse(await c.req.json());
    const row = db.prepare('SELECT id, password_hash, active FROM users WHERE email = ?').get(b.email.toLowerCase()) as { id: string; password_hash: string; active: number } | undefined;
    if (!row || !row.active || !verifyPassword(b.password, row.password_hash)) fail(401, 'Email or password is incorrect');
    const token = createSession(db, row!.id);
    setCookie(c, COOKIE, token, { httpOnly: true, sameSite: 'Lax', secure: !!opts.secureCookies, path: '/', maxAge: 7 * 86400 });
    const u = userForToken(db, token)!; c.set('user', u); audit(c, null, 'Signed in');
    return c.json(meOut(u));
  });
  app.post('/api/auth/register', async c => {
    if (!opts.allowSignup) fail(403, 'Self sign-up is disabled; ask your administrator for an account');
    const b = z.object({ org: z.string().min(2), name: z.string().min(1), email: z.string().email(), password: z.string().min(10) }).parse(await c.req.json());
    if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(b.email.toLowerCase())) fail(409, 'That email already has an account');
    const orgId = uid('o_'), userId = uid('u_');
    tx(db, () => {
      db.prepare('INSERT INTO orgs (id, name, created_at) VALUES (?, ?, ?)').run(orgId, b.org, now());
      seedContextDefaults(db, orgId);
      db.prepare('INSERT INTO users (id, org_id, email, name, role, password_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(userId, orgId, b.email.toLowerCase(), b.name, 'admin', hashPassword(b.password), now());
    });
    const token = createSession(db, userId);
    setCookie(c, COOKIE, token, { httpOnly: true, sameSite: 'Lax', secure: !!opts.secureCookies, path: '/', maxAge: 7 * 86400 });
    return c.json(meOut(userForToken(db, token)!));
  });
  app.post('/api/auth/logout', c => { const t = getCookie(c, COOKIE); if (t) dropSession(db, t); deleteCookie(c, COOKIE, { path: '/' }); return c.json({ ok: true }); });
  app.get('/api/auth/me', c => c.json(meOut(c.get('user'))));

  /* ---------------------------------------------------------------- reference data & users */
  app.get('/api/meta', c => c.json({ roles: ROLES, nodeTypes: NODE_TYPES, agent: (() => { const s = getLlmSettings(db, c.get('user').org_id); return { enabled: s.config.provider !== 'none', model: s.config.provider !== 'none' ? s.config.model : null, label: s.config.label || null, provider: s.config.provider }; })() }));
  app.get('/api/templates', c => c.json(listTemplates()));
  app.get('/api/users', c => { need(c, 'users'); return c.json(db.prepare('SELECT id, email, name, role, active, created_at FROM users WHERE org_id = ? ORDER BY name').all(c.get('user').org_id)); });
  app.post('/api/users', async c => {
    need(c, 'users');
    const b = z.object({ email: z.string().email(), name: z.string().min(1), role: z.enum(Object.keys(ROLES) as [string, ...string[]]), password: z.string().min(10) }).parse(await c.req.json());
    if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(b.email.toLowerCase())) fail(409, 'That email already has an account');
    const id = uid('u_');
    db.prepare('INSERT INTO users (id, org_id, email, name, role, password_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, c.get('user').org_id, b.email.toLowerCase(), b.name, b.role, hashPassword(b.password), now());
    audit(c, null, 'Added user', { email: b.email, role: b.role });
    return c.json({ id });
  });
  app.patch('/api/users/:id', async c => {
    need(c, 'users');
    const b = z.object({ role: z.enum(Object.keys(ROLES) as [string, ...string[]]).optional(), active: z.boolean().optional(), password: z.string().min(10).optional() }).parse(await c.req.json());
    const u = db.prepare('SELECT id FROM users WHERE id = ? AND org_id = ?').get(c.req.param('id'), c.get('user').org_id); if (!u) fail(404, 'No such user');
    if (c.req.param('id') === c.get('user').id && (b.active === false || (b.role && b.role !== 'admin'))) fail(400, 'You cannot demote or deactivate yourself');
    if (b.role) db.prepare('UPDATE users SET role = ? WHERE id = ?').run(b.role, c.req.param('id'));
    if (b.active !== undefined) { db.prepare('UPDATE users SET active = ? WHERE id = ?').run(b.active ? 1 : 0, c.req.param('id')); if (!b.active) db.prepare('DELETE FROM sessions WHERE user_id = ?').run(c.req.param('id')); }
    if (b.password) db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(b.password), c.req.param('id'));
    audit(c, null, 'Updated user', { id: c.req.param('id'), role: b.role, active: b.active, password: b.password ? 'reset' : undefined });
    return c.json({ ok: true });
  });

  /* ---------------------------------------------------------------- forecasts */
  const load = (c: Context<Env>, id = c.req.param('id')): ForecastRow & { model: Model } => {
    const row = db.prepare('SELECT * FROM forecasts WHERE id = ? AND org_id = ?').get(id!, c.get('user').org_id) as ForecastRow | undefined;
    if (!row) fail(404, 'Forecast not found');
    return { ...row!, model: JSON.parse(row!.model_json) };
  };
  const summarize = (m: Model) => { const r = run(m, { lite: true }); return { kpis: r.kpis, hash: r.hash }; };
  const parseModel = (raw: unknown): Model => {
    const m = modelShape.parse(raw) as unknown as Model;
    let issues;
    try { issues = validateModel(m); } catch (e) { fail(422, 'Model could not be validated: ' + (e as Error).message); }
    const errors = issues!.filter(i => i.level === 'error');
    if (errors.length) throw new HTTPException(422, { message: `The model has ${errors.length} error(s): ` + errors.slice(0, 5).map(i => `${i.where}: ${i.message}`).join('; ') });
    return m;
  };
  function insertForecast(c: Context<Env>, model: Model, templateId: string | null, name: string, seedVersions?: { label: string; note: string; status: string; at: string; model: Model }[]) {
    const id = uid('f_'), s = summarize(model);
    model = { ...model, id, name };
    tx(db, () => {
      db.prepare('INSERT INTO forecasts (id, org_id, name, template_id, status, model_json, rev, owner_id, kpis_json, run_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)')
        .run(id, c.get('user').org_id, name, templateId, 'draft', JSON.stringify(model), c.get('user').id, JSON.stringify(s.kpis), s.hash, now(), now());
      (seedVersions || []).forEach((v, i) => {
        const vm = { ...v.model, id, name }, vs = summarize(vm);
        db.prepare('INSERT INTO versions (id, forecast_id, number, label, note, status, model_json, model_hash, run_hash, kpis_json, scenario_id, created_by_name, created_at, decided_by_name, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(uid('v_'), id, i + 1, v.label, v.note, v.status, JSON.stringify(vm), modelHash(vm), vs.hash, JSON.stringify(vs.kpis), 'base', 'Template', v.at, 'Template', v.at);
      });
      seedSignalProposals(db, id, model);
    });
    audit(c, id, 'Created forecast', { template: templateId, name });
    return id;
  }

  app.get('/api/forecasts', c => {
    const rows = db.prepare('SELECT f.id, f.name, f.template_id, f.status, f.rev, f.kpis_json, f.run_hash, f.updated_at, f.created_at, f.model_json, u.name AS owner, (SELECT label || \'|\' || status FROM versions v WHERE v.forecast_id = f.id ORDER BY number DESC LIMIT 1) AS latest, (SELECT COUNT(*) FROM proposals p WHERE p.forecast_id = f.id AND p.status = \'pending\') AS pending FROM forecasts f LEFT JOIN users u ON u.id = f.owner_id WHERE f.org_id = ? AND f.archived = ? ORDER BY f.updated_at DESC')
      .all(c.get('user').org_id, c.req.query('deleted') ? 1 : 0) as unknown as (ForecastRow & { owner: string; latest: string | null; pending: number })[];
    return c.json(rows.map(r => {
      const m = JSON.parse(r.model_json) as Model;
      return { id: r.id, name: r.name, templateId: r.template_id, status: r.status, rev: r.rev, kpis: r.kpis_json ? JSON.parse(r.kpis_json) : null, hash: r.run_hash, updatedAt: r.updated_at, owner: r.owner, pending: r.pending,
        latestVersion: r.latest ? { label: r.latest.split('|')[0], status: r.latest.split('|')[1] } : null,
        meta: { therapyArea: m.meta.therapyArea, generic: m.meta.generic, indication: m.meta.indication, archetype: m.meta.archetype, lifecycle: m.meta.lifecycle, family: m.meta.family },
        markets: m.markets.map(g => g.id), currency: m.currency, volumeUnit: m.volumeUnit };
    }));
  });
  app.post('/api/forecasts', async c => {
    if (!canCreate(c.get('user').role)) fail(403, 'Your role cannot create forecasts');
    const b = z.object({ templateId: z.string(), name: z.string().min(1).max(120) }).parse(await c.req.json());
    const t = getTemplate(b.templateId); if (!t) fail(404, 'No such template');
    return c.json({ id: insertForecast(c, t!.model, b.templateId, b.name) });
  });
  app.post('/api/forecasts/import', async c => {
    if (!canCreate(c.get('user').role)) fail(403, 'Your role cannot create forecasts');
    const b = z.object({ model: z.unknown(), name: z.string().optional() }).parse(await c.req.json());
    const m = parseModel(b.model);
    return c.json({ id: insertForecast(c, m, null, b.name || m.name) });
  });
  /** A new forecast from a forecaster's Excel model: the workbook is read (never its macros) and kept as the source; the Agent then rebuilds it step by step. */
  app.post('/api/forecasts/from-excel', async c => {
    if (!canCreate(c.get('user').role)) fail(403, 'Your role cannot create forecasts');
    const form = await c.req.parseBody();
    const file = form.file as File | undefined; if (!file || typeof file === 'string') fail(400, 'Attach the Excel model');
    if (!/\.(xlsx|xlsm)$/i.test(file!.name)) fail(422, 'Upload an .xlsx or .xlsm workbook. Save an .xlsb or .xls file as .xlsx first.');
    if (file!.size > 60 * 1024 * 1024) fail(422, 'Workbooks up to 60 MB');
    const buf = Buffer.from(await file!.arrayBuffer());
    let d;
    try { d = await readSource(buf, file!.name); } catch (e) { return fail(422, 'Could not read the workbook: ' + (e as Error).message); }
    const t = getTemplate('blank'); if (!t) fail(404, 'The blank template is missing');
    const m = structuredClone(t!.model) as Model;
    if (d!.start && d!.grain === 'month') m.timeline = { ...m.timeline, start: d!.start, end: d!.end! };
    else if (d!.start) m.timeline = { ...m.timeline, start: d!.start + '-01', end: d!.end + '-12' };
    m.meta = { ...m.meta, sourceWorkbook: file!.name };
    const name = (typeof form.name === 'string' && form.name.trim()) || file!.name.replace(/\.(xlsx|xlsm)$/i, '').replace(/[_]+/g, ' ');
    const id = insertForecast(c, m, null, name);
    const upId = uid('up_'), dir = join(opts.dataDir || './data', 'uploads'); mkdirSync(dir, { recursive: true });
    const path = join(dir, upId + '_' + file!.name.replace(/[^\w.-]+/g, '_'));
    writeFileSync(path, buf);
    db.prepare('INSERT INTO uploads (id, org_id, forecast_id, filename, size, path, created_by_name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(upId, c.get('user').org_id, id, file!.name, file!.size, path, c.get('user').name, now());
    saveSource(db, { forecastId: id, orgId: c.get('user').org_id, uploadId: upId, filename: file!.name, path, digest: d!, by: c.get('user').name });
    audit(c, id, 'Created forecast from an Excel model', { file: file!.name, size: file!.size, sheets: d!.sheets.length, rows: d!.rows.length });
    return c.json({ id, sheets: d!.sheets.length, rows: d!.rows.length, timeline: d!.start ? `${d!.start}…${d!.end}` : null, target: d!.outputs[0]?.label || null });
  });
  /** The source workbook and how closely the forecast matches its revenue line. */
  app.get('/api/forecasts/:id/source', c => {
    const f = load(c), src = sourceOf(db, f.id);
    if (!src) return c.json(null);
    const t = src.target || src.digest.outputs[0];
    return c.json({ filename: src.filename, timeline: src.digest.start ? `${src.digest.start}…${src.digest.end}` : null, sheets: src.digest.sheets.map(s => s.name), candidates: src.digest.outputs, target: t || null, reconciliation: t ? reconcile(f.model, src.digest, t) : null, coverage: coverage(src.digest, f.model) });
  });
  app.put('/api/forecasts/:id/source/target', async c => {
    const f = load(c); need(c, 'flow');
    const src = sourceOf(db, f.id); if (!src) fail(404, 'This forecast has no source workbook');
    const b = z.object({ ref: z.string().min(3).max(120), label: z.string().max(200).optional(), scale: z.number().positive(), agg: z.enum(['sum', 'avg', 'end']), compare: z.enum(['net', 'gross', 'volume']) }).parse(await c.req.json());
    const known = src!.digest.outputs.find(o => o.ref === b.ref);
    setTarget(db, f.id, { why: known?.why || 'chosen by hand', label: b.label || known?.label || b.ref, ...b });
    audit(c, f.id, 'Changed the Excel reconciliation target', b);
    return c.json({ ok: true });
  });
  app.get('/api/forecasts/:id', c => {
    const f = load(c);
    return c.json({ id: f.id, name: f.name, status: f.status, rev: f.rev, templateId: f.template_id, model: f.model, kpis: f.kpis_json ? JSON.parse(f.kpis_json) : null, hash: f.run_hash, updatedAt: f.updated_at });
  });
  app.put('/api/forecasts/:id', async c => {
    const f = load(c);
    const b = z.object({ model: z.unknown(), rev: z.number().int(), note: z.string().max(500).optional() }).parse(await c.req.json());
    if (b.rev !== f.rev) return c.json({ error: 'Someone else saved this forecast since you opened it. Reload to see their changes.', rev: f.rev }, 409);
    const next = parseModel(b.model);
    next.id = f.id;
    const d = diffModels(f.model, next);
    if (!d.changes.length) return c.json({ rev: f.rev, kpis: f.kpis_json ? JSON.parse(f.kpis_json) : null, hash: f.run_hash, changes: [] });
    const miss = missingPerms(c.get('user').role, d.perms);
    if (miss.length) fail(403, denyMessage(c.get('user').role, miss));
    const s = summarize(next);
    db.prepare('UPDATE forecasts SET model_json = ?, name = ?, rev = rev + 1, kpis_json = ?, run_hash = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(next), next.name, JSON.stringify(s.kpis), s.hash, now(), f.id);
    audit(c, f.id, b.note || 'Saved changes', { changes: d.changes, before: (JSON.parse(f.kpis_json || 'null') || {}).cumNet, after: s.kpis.cumNet, hash: s.hash });
    return c.json({ rev: f.rev + 1, kpis: s.kpis, hash: s.hash, changes: d.changes, warnings: validateModel(next).filter(i => i.level === 'warning') });
  });
  app.patch('/api/forecasts/:id', async c => {
    const f = load(c);
    const b = z.object({ archived: z.boolean().optional() }).parse(await c.req.json());
    need(c, 'flow');
    if (b.archived !== undefined) db.prepare('UPDATE forecasts SET archived = ?, updated_at = ? WHERE id = ?').run(b.archived ? 1 : 0, now(), f.id);
    audit(c, f.id, b.archived ? 'Deleted forecast (recoverable)' : 'Restored forecast');
    return c.json({ ok: true });
  });
  /** Erase a forecast for good. Only from the deleted list, and never one with an approved or published version: those are the record. */
  app.delete('/api/forecasts/:id', c => {
    const f = load(c);
    need(c, 'flow');
    if (!f.archived) fail(409, 'Delete the forecast first; it can be erased from the deleted list.');
    const kept = db.prepare("SELECT label, status FROM versions WHERE forecast_id = ? AND status IN ('approved', 'published') ORDER BY number DESC LIMIT 1").get(f.id) as { label: string; status: string } | undefined;
    if (kept) fail(409, `${f.name} has an ${kept.status} version (${kept.label}), which is part of the audit record. It stays in the deleted list and cannot be erased.`);
    db.exec('BEGIN');
    try {
      db.prepare('DELETE FROM source_workbooks WHERE forecast_id = ?').run(f.id);
      for (const t of ['versions', 'proposals', 'comments']) db.prepare(`DELETE FROM ${t} WHERE forecast_id = ?`).run(f.id);
      for (const t of ['datasets', 'uploads', 'agent_runs']) db.prepare(`UPDATE ${t} SET forecast_id = NULL WHERE forecast_id = ?`).run(f.id);
      db.prepare('DELETE FROM forecasts WHERE id = ?').run(f.id);
      audit(c, f.id, 'Permanently deleted forecast', { name: f.name, rev: f.rev });
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    return c.json({ ok: true });
  });

  /* ---------------------------------------------------------------- compute (server-authoritative; the browser runs the same engine) */
  const modelFor = async (c: Context<Env>) => {
    const f = load(c), b = await c.req.json().catch(() => ({})) as { model?: unknown };
    return { f, model: b.model ? parseModel(b.model) : f.model, body: b as Record<string, unknown> };
  };
  app.post('/api/forecasts/:id/run', async c => {
    const { model, body } = await modelFor(c);
    const o = z.object({ scenarioId: z.string().optional(), markets: z.array(z.string()).optional(), ignoreActuals: z.boolean().optional() }).passthrough().parse(body);
    return c.json(run(model, { scenarioId: o.scenarioId, markets: o.markets, ignoreActuals: o.ignoreActuals }));
  });
  app.post('/api/forecasts/:id/analyze', async c => {
    const { f, model, body } = await modelFor(c);
    const o = z.object({ type: z.enum(['tornado', 'montecarlo', 'goalseek', 'bridge', 'scenarios']), scenarioId: z.string().optional(), metric: z.enum(['cumNet', 'cumNetRA', 'peakNet', 'npv', 'peakVolume']).optional(),
      width: z.number().min(0.01).max(0.9).nullable().optional(), draws: z.number().int().min(10).max(5000).optional(), seed: z.number().int().optional(), driverId: z.string().optional(), target: z.number().optional(), versionId: z.string().optional() }).passthrough().parse(body);
    const ro = { scenarioId: o.scenarioId }, metric = (o.metric || 'cumNet') as Metric;
    switch (o.type) {
      case 'tornado': return c.json(tornado(model, ro, metric, o.width ?? null));
      case 'montecarlo': return c.json(monteCarlo(model, ro, o.draws || 500, o.seed ?? 20261015, metric));
      case 'scenarios': return c.json(compareScenarios(model));
      case 'goalseek': if (!o.driverId || o.target == null || !model.drivers[o.driverId]) fail(400, 'Pick an assumption and a target'); return c.json(goalSeek(model, ro, o.driverId!, o.target!, metric));
      case 'bridge': {
        const v = (o.versionId ? db.prepare('SELECT model_json FROM versions WHERE id = ? AND forecast_id = ?').get(o.versionId, f.id) : db.prepare("SELECT model_json FROM versions WHERE forecast_id = ? AND status = 'published' ORDER BY number DESC LIMIT 1").get(f.id)) as { model_json: string } | undefined;
        if (!v) fail(404, 'No version to bridge from');
        return c.json(bridge(JSON.parse(v!.model_json), model, ro, metric));
      }
    }
  });
  app.post('/api/forecasts/:id/validate', async c => { const { model } = await modelFor(c); return c.json(validateModel(model)); });

  /* ---------------------------------------------------------------- versions & approval workflow */
  const vOut = (v: VersionRow) => ({ id: v.id, number: v.number, label: v.label, note: v.note, status: v.status, modelHash: v.model_hash, runHash: v.run_hash, kpis: v.kpis_json ? JSON.parse(v.kpis_json) : null, scenarioId: v.scenario_id, createdBy: v.created_by_name, createdAt: v.created_at, decidedBy: v.decided_by_name, decidedAt: v.decided_at, decisionNote: v.decision_note });
  app.get('/api/forecasts/:id/versions', c => { const f = load(c); return c.json((db.prepare('SELECT * FROM versions WHERE forecast_id = ? ORDER BY number DESC').all(f.id) as unknown as VersionRow[]).map(vOut)); });
  app.get('/api/forecasts/:id/versions/:vid', c => {
    const f = load(c), v = db.prepare('SELECT * FROM versions WHERE id = ? AND forecast_id = ?').get(c.req.param('vid'), f.id) as VersionRow | undefined;
    if (!v) fail(404, 'No such version');
    return c.json({ ...vOut(v!), model: JSON.parse(v!.model_json) });
  });
  app.post('/api/forecasts/:id/versions', async c => {
    const f = load(c); need(c, 'save');
    const b = z.object({ label: z.string().min(1).max(80), note: z.string().max(1000).optional(), scenarioId: z.string().optional() }).parse(await c.req.json());
    const errs = validateModel(f.model).filter(i => i.level === 'error'); if (errs.length) fail(422, 'Fix model errors before saving a version');
    const n = ((db.prepare('SELECT MAX(number) AS n FROM versions WHERE forecast_id = ?').get(f.id) as { n: number | null }).n || 0) + 1;
    const s = summarize(f.model), id = uid('v_');
    db.prepare('INSERT INTO versions (id, forecast_id, number, label, note, status, model_json, model_hash, run_hash, kpis_json, scenario_id, created_by, created_by_name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, f.id, n, b.label, b.note || null, 'saved', f.model_json, modelHash(f.model), s.hash, JSON.stringify(s.kpis), b.scenarioId || 'base', c.get('user').id, c.get('user').name, now());
    audit(c, f.id, `Saved version ${b.label}`, { version: n, hash: s.hash });
    return c.json({ id, number: n });
  });
  app.post('/api/forecasts/:id/versions/:vid/:action', async c => {
    const f = load(c), action = c.req.param('action');
    const b = z.object({ note: z.string().max(1000).optional() }).parse(await c.req.json().catch(() => ({})));
    const v = db.prepare('SELECT * FROM versions WHERE id = ? AND forecast_id = ?').get(c.req.param('vid'), f.id) as VersionRow | undefined;
    if (!v) fail(404, 'No such version');
    if (action === 'restore') {
      const m = JSON.parse(v!.model_json) as Model, d = diffModels(f.model, m), miss = missingPerms(c.get('user').role, d.perms);
      if (miss.length) fail(403, denyMessage(c.get('user').role, miss));
      const s = summarize(m);
      db.prepare('UPDATE forecasts SET model_json = ?, rev = rev + 1, kpis_json = ?, run_hash = ?, updated_at = ? WHERE id = ?').run(v!.model_json, JSON.stringify(s.kpis), s.hash, now(), f.id);
      audit(c, f.id, `Restored working draft from ${v!.label}`, { changes: d.changes });
      return c.json({ ok: true });
    }
    const flow = VERSION_FLOW[action]; if (!flow) fail(400, 'Unknown action');
    need(c, flow.perm);
    if (!flow.from.includes(v!.status)) fail(409, `A ${v!.status} version can't be ${flow.to}`);
    if (action === 'approve' && v!.created_by_name === c.get('user').name && c.get('user').role !== 'admin') fail(403, 'Someone other than the author must approve a version');
    tx(db, () => {
      if (action === 'publish') db.prepare("UPDATE versions SET status = 'superseded' WHERE forecast_id = ? AND status = 'published'").run(f.id);
      db.prepare('UPDATE versions SET status = ?, decided_by_name = ?, decided_at = ?, decision_note = ? WHERE id = ?').run(flow.to, c.get('user').name, now(), b.note || null, v!.id);
      const fs = action === 'publish' ? 'published' : action === 'submit' ? 'in_review' : action === 'approve' ? 'approved' : 'draft';
      db.prepare('UPDATE forecasts SET status = ? WHERE id = ?').run(fs, f.id);
    });
    audit(c, f.id, `${flow.to[0].toUpperCase() + flow.to.slice(1)} version ${v!.label}`, { note: b.note });
    return c.json({ ok: true, status: flow.to });
  });

  /* ---------------------------------------------------------------- audit, comments, proposals */
  app.get('/api/forecasts/:id/audit', c => { const f = load(c); return c.json((db.prepare('SELECT id, user_name, role, action, detail_json, at FROM audit WHERE forecast_id = ? ORDER BY id DESC LIMIT 500').all(f.id) as { detail_json: string | null }[]).map(r => ({ ...r, detail: r.detail_json ? JSON.parse(r.detail_json) : null, detail_json: undefined }))); });
  app.get('/api/forecasts/:id/comments', c => { const f = load(c); return c.json(db.prepare('SELECT * FROM comments WHERE forecast_id = ? ORDER BY at DESC').all(f.id)); });
  app.post('/api/forecasts/:id/comments', async c => {
    const f = load(c), b = z.object({ target: z.string().max(80).optional(), text: z.string().min(1).max(2000) }).parse(await c.req.json());
    const id = uid('c_');
    db.prepare('INSERT INTO comments (id, forecast_id, target, user_id, user_name, text, at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, f.id, b.target || null, c.get('user').id, c.get('user').name, b.text, now());
    return c.json({ id });
  });
  app.patch('/api/forecasts/:id/comments/:cid', async c => {
    const f = load(c), b = z.object({ resolved: z.boolean() }).parse(await c.req.json());
    db.prepare('UPDATE comments SET resolved = ? WHERE id = ? AND forecast_id = ?').run(b.resolved ? 1 : 0, c.req.param('cid'), f.id);
    return c.json({ ok: true });
  });
  app.get('/api/forecasts/:id/proposals', c => {
    const f = load(c);
    const fm = JSON.parse(f.model_json) as Model;
    return c.json((db.prepare('SELECT * FROM proposals WHERE forecast_id = ? ORDER BY created_at DESC').all(f.id) as { payload_json: string; status: string }[]).map(p => {
      const payload = JSON.parse(p.payload_json);
      // describe pending flow changes against the forecast as it is now
      if (payload.kind === 'flow' && p.status === 'pending') try { payload.steps = (payload.ops as FlowOp[]).map(o => describeOp(o, fm)); } catch { /* keep stored text */ }
      return { ...p, payload, payload_json: undefined, before_json: undefined };
    }));
  });
  /* undo an accepted Agent change: the forecast goes back to how it was just before it. If other edits came after it, they are
   * listed and undone too, but only when the caller confirms (force). */
  app.post('/api/forecasts/:id/proposals/:pid/revert', async c => {
    const f = load(c), b = z.object({ force: z.boolean().optional() }).parse(await c.req.json().catch(() => ({})));
    const p = db.prepare("SELECT * FROM proposals WHERE id = ? AND forecast_id = ?").get(c.req.param('pid'), f.id) as { payload_json: string; status: string; before_json: string | null; after_rev: number | null; decided_at: string } | undefined;
    if (!p) fail(404, 'No such proposal');
    if (p!.status !== 'accepted') fail(409, p!.status === 'reverted' ? 'This change was already reverted' : 'Only an accepted change can be reverted');
    if (!p!.before_json) fail(409, 'This change was accepted before revert was available. Restore an earlier version from Review & versions instead.');
    const later = f.rev - (p!.after_rev ?? f.rev);
    if (later > 0 && !b.force) return c.json({ needsConfirm: true, later, message: `${later} other edit${later > 1 ? 's were' : ' was'} saved after this change. Reverting goes back to the forecast exactly as it was before the change, so ${later > 1 ? 'they are' : 'it is'} undone too.` }, 409);
    const before: Model = JSON.parse(p!.before_json!);
    const d = diffModels(f.model, before), miss = missingPerms(c.get('user').role, d.perms);
    if (miss.length) fail(403, denyMessage(c.get('user').role, miss));
    const s = summarize(before);
    tx(db, () => {
      db.prepare('UPDATE forecasts SET model_json = ?, rev = rev + 1, kpis_json = ?, run_hash = ?, updated_at = ? WHERE id = ?').run(p!.before_json, JSON.stringify(s.kpis), s.hash, now(), f.id);
      db.prepare("UPDATE proposals SET status = 'reverted', decided_by_name = ?, decided_at = ? WHERE id = ?").run(c.get('user').name, now(), c.req.param('pid'));
    });
    audit(c, f.id, later ? `Reverted an Agent change (and ${later} later edit${later > 1 ? 's' : ''})` : 'Reverted an Agent change', { changes: d.changes, after: s.kpis.cumNet });
    return c.json({ ok: true, kpis: s.kpis });
  });

  app.post('/api/forecasts/:id/proposals/:pid/:decision', async c => {
    const f = load(c), decision = c.req.param('decision');
    const body = z.object({ skip: z.array(z.number().int().min(0)).max(500).optional() }).parse(await c.req.json().catch(() => ({})));
    const p = db.prepare("SELECT * FROM proposals WHERE id = ? AND forecast_id = ? AND status = 'pending'").get(c.req.param('pid'), f.id) as { payload_json: string; rationale: string } | undefined;
    if (!p) fail(404, 'No pending proposal');
    if (decision === 'reject') {
      db.prepare("UPDATE proposals SET status = 'rejected', decided_by_name = ?, decided_at = ? WHERE id = ?").run(c.get('user').name, now(), c.req.param('pid'));
      audit(c, f.id, 'Rejected proposal', JSON.parse(p!.payload_json)); return c.json({ ok: true });
    }
    if (decision !== 'accept') fail(400, 'Use accept or reject');
    let next: Model;
    try { next = applyProposal(f.model, JSON.parse(p!.payload_json) as Proposal, c.get('user').name, body.skip); }
    catch (e) { return fail(422, `This change no longer applies: ${(e as Error).message}`); }
    const d = diffModels(f.model, next), miss = missingPerms(c.get('user').role, d.perms);
    if (miss.length) fail(403, denyMessage(c.get('user').role, miss));
    const errs = validateModel(next).filter(i => i.level === 'error'); if (errs.length) fail(422, errs.map(e => e.message).join('; '));
    const s = summarize(next);
    tx(db, () => {
      db.prepare('UPDATE forecasts SET model_json = ?, rev = rev + 1, kpis_json = ?, run_hash = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(next), JSON.stringify(s.kpis), s.hash, now(), f.id);
      db.prepare("UPDATE proposals SET status = 'accepted', decided_by_name = ?, decided_at = ?, before_json = ?, after_rev = ? WHERE id = ?").run(c.get('user').name, now(), f.model_json, f.rev + 1, c.req.param('pid'));
    });
    audit(c, f.id, body.skip?.length ? `Accepted proposal (${body.skip.length} item(s) left out)` : 'Accepted proposal', { changes: d.changes, rationale: p!.rationale, after: s.kpis.cumNet });
    return c.json({ ok: true, kpis: s.kpis });
  });

  /* ---------------------------------------------------------------- saved Agent chats (per person) */
  app.get('/api/forecasts/:id/chats', c => { const f = load(c); return c.json(listChats(db, f.id, c.get('user').id)); });
  app.get('/api/forecasts/:id/chats/:cid', c => { const f = load(c), r = getChat(db, f.id, c.get('user').id, c.req.param('cid')); if (!r) fail(404, 'No such chat'); return c.json(r); });
  app.put('/api/forecasts/:id/chats/:cid', async c => {
    const f = load(c), u = c.get('user');
    if (!/^ch_[a-z0-9]{6,32}$/.test(c.req.param('cid'))) fail(400, 'Bad chat id');
    const b = z.object({ title: z.string().max(200).optional(), messages: z.array(z.object({ role: z.enum(['user', 'assistant']), content: z.string().max(200_000) }).passthrough()).max(400) }).parse(await c.req.json());
    try { return c.json(saveChat(db, u.org_id, f.id, u.id, c.req.param('cid'), b.messages, b.title)); } catch (e) { return fail(409, (e as Error).message); }
  });
  app.delete('/api/forecasts/:id/chats/:cid', c => { const f = load(c); if (!deleteChat(db, f.id, c.get('user').id, c.req.param('cid'))) fail(404, 'No such chat'); return c.json({ ok: true }); });

  /* ---------------------------------------------------------------- actuals upload (CSV: target, market, month, value) */
  app.post('/api/forecasts/:id/actuals', async c => {
    const f = load(c); need(c, 'actuals');
    const b = z.object({ csv: z.string().max(5_000_000), boundary: z.string().regex(/^\d{4}-\d{2}$/).optional(), replace: z.boolean().optional() }).parse(await c.req.json());
    const m: Model = JSON.parse(f.model_json);
    const nodeIds = new Set<string>(); const collect = (ns: Model['flow']['roots']) => ns.forEach(n => { nodeIds.add(n.id); collect(n.children || []); }); collect(m.flow.roots);
    const act = b.replace || !m.actuals ? { boundary: '', nodes: {}, net: {} } as NonNullable<Model['actuals']> : JSON.parse(JSON.stringify(m.actuals));
    act.nodes = act.nodes || {}; act.net = act.net || {};
    const lines = b.csv.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    const errors: string[] = []; let n = 0, last = '';
    lines.forEach((l, i) => {
      const [target, market, month, value] = l.split(',').map(x => x.trim().replace(/^"|"$/g, ''));
      if (i === 0 && /target/i.test(target)) return;
      if (!m.markets.some(g => g.id === market)) { errors.push(`Line ${i + 1}: unknown market "${market}"`); return; }
      if (!/^\d{4}-\d{2}$/.test(month)) { errors.push(`Line ${i + 1}: month must be YYYY-MM`); return; }
      const v = Number(value); if (!Number.isFinite(v) || v < 0) { errors.push(`Line ${i + 1}: value must be a non-negative number`); return; }
      if (target === 'net') { (act.net![market] = act.net![market] || {})[month] = v; }
      else if (nodeIds.has(target)) { const nd = (act.nodes![target] = act.nodes![target] || {}); (nd[market] = nd[market] || {})[month] = v; }
      else { errors.push(`Line ${i + 1}: "${target}" is not a flow block id or "net"`); return; }
      n++; if (month > last) last = month;
    });
    if (errors.length) return c.json({ error: `${errors.length} line(s) rejected`, errors: errors.slice(0, 20) }, 422);
    act.boundary = b.boundary || (act.boundary && act.boundary > last ? act.boundary : last);
    if (absMonth(act.boundary) > absMonth(m.timeline.end)) fail(422, 'Actuals boundary is after the forecast horizon');
    const next = { ...m, actuals: act }, s = summarize(next);
    db.prepare('UPDATE forecasts SET model_json = ?, rev = rev + 1, kpis_json = ?, run_hash = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(next), JSON.stringify(s.kpis), s.hash, now(), f.id);
    audit(c, f.id, `Loaded ${n} actuals through ${act.boundary}`, { rows: n, boundary: act.boundary, after: s.kpis.cumNet });
    return c.json({ rows: n, boundary: act.boundary, kpis: s.kpis });
  });

  /* ---------------------------------------------------------------- exports */
  app.get('/api/forecasts/:id/export.xlsx', async c => {
    const f = load(c), vid = c.req.query('version');
    let model = f.model, label: string | undefined;
    if (vid) { const v = db.prepare('SELECT model_json, label FROM versions WHERE id = ? AND forecast_id = ?').get(vid, f.id) as { model_json: string; label: string } | undefined; if (!v) fail(404, 'No such version'); model = JSON.parse(v!.model_json); label = v!.label; }
    const buf = await workbook(model, c.req.query('scenario') || 'base', { forecast: f.name, version: label, user: c.get('user').name });
    audit(c, f.id, 'Exported Excel', { version: label, scenario: c.req.query('scenario') || 'base' });
    return new Response(new Uint8Array(buf), { headers: { 'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'content-disposition': `attachment; filename="${f.name.replace(/[^\w.-]+/g, '_')}.xlsx"` } });
  });
  app.get('/api/forecasts/:id/export.json', c => {
    const f = load(c);
    return new Response(JSON.stringify(f.model, null, 1), { headers: { 'content-type': 'application/json', 'content-disposition': `attachment; filename="${f.name.replace(/[^\w.-]+/g, '_')}.meridian.json"` } });
  });

  /* ---------------------------------------------------------------- copilot */
  app.post('/api/forecasts/:id/agent', async c => {
    const f = load(c);
    const b = z.object({ messages: z.array(z.object({ role: z.enum(['user', 'assistant']), content: z.string().min(1).max(8000) })).min(1).max(40) }).parse(await c.req.json());
    if (b.messages[b.messages.length - 1].role !== 'user') fail(400, 'The last message must be from the user');
    if (getLlmSettings(db, c.get('user').org_id).config.provider === 'none') fail(503, 'No AI model is connected. An administrator can connect the company model under Settings → AI model.');
    const u = c.get('user'), out = await chat(db, { id: u.id, name: u.name, role: u.role, org_id: u.org_id }, f.id, f.model, b.messages);
    audit(c, f.id, 'Asked the Agent', { question: b.messages[b.messages.length - 1].content.slice(0, 300), tools: out.tools, proposals: out.proposals.length });
    return c.json(out);
  });
  /* The same copilot, streamed as newline-delimited JSON so the panel can show what it is doing, and stopped by closing the request. */
  /* a document attached to an Agent conversation: its text is extracted once and kept with the forecast */
  app.post('/api/forecasts/:id/agent/attach', async c => {
    const f = load(c);
    const form = await c.req.parseBody();
    const file = form.file as File | undefined; if (!file || typeof file === 'string') fail(400, 'Attach a file');
    if (!ATTACH_TYPES.test(file!.name)) fail(422, 'Attach a PDF, Word (.docx), PowerPoint (.pptx), Excel (.xlsx), CSV or text file');
    if (file!.size > 25 * 1024 * 1024) fail(422, 'Files up to 25 MB');
    const u = c.get('user');
    try { const a = await saveAttachment(db, u.org_id, f.id, u.name, file!.name, Buffer.from(await file!.arrayBuffer())); audit(c, f.id, `Attached ${file!.name} to the Agent`, { bytes: a.bytes }); return c.json(a); }
    catch (e) { return fail(422, `Could not read ${file!.name}: ${(e as Error).message}`); }
  });
  app.post('/api/forecasts/:id/agent/stream', async c => {
    const f = load(c);
    const b = z.object({
      messages: z.array(z.object({ role: z.enum(['user', 'assistant']), content: z.string().min(1).max(8000) })).min(1).max(40),
      step: z.string().max(30).optional(), mode: z.enum(['chat', 'draft']).optional(), attachments: z.array(z.string().max(40)).max(10).optional(),
      nextSteps: z.array(z.string().max(400)).max(8).optional()
    }).parse(await c.req.json());
    if (b.messages[b.messages.length - 1].role !== 'user') fail(400, 'The last message must be from the user');
    if (getLlmSettings(db, c.get('user').org_id).config.provider === 'none') fail(503, 'No AI model is connected. An administrator can connect the company model under Settings → AI model.');
    const u = c.get('user'), actor = { id: u.id, name: u.name, role: u.role, org_id: u.org_id };
    const abort = new AbortController(), signal = c.req.raw.signal;
    signal?.addEventListener('abort', () => abort.abort());
    const enc = new TextEncoder();
    const body = new ReadableStream({
      async start(ctl) {
        const send = (e: unknown) => { try { ctl.enqueue(enc.encode(JSON.stringify(e) + '\n')); } catch { /* client gone */ } };
        const beat = setInterval(() => send({ type: 'beat' }), 10_000);
        try {
          send({ type: 'status', text: 'Reading the forecast' });
          const out = await chat(db, actor, f.id, f.model, b.messages, { step: b.step, mode: b.mode, nextSteps: b.nextSteps, attachments: b.attachments, signal: abort.signal, onEvent: send });
          audit(c, f.id, b.mode === 'draft' ? `Agent drafted ${b.step || 'a step'}` : 'Asked the Agent', { question: b.messages[b.messages.length - 1].content.slice(0, 300), tools: out.tools, proposals: out.proposals.length });
          send({ type: 'done', ...out });
        } catch (e) { send({ type: 'error', message: abort.signal.aborted ? 'Stopped' : (e as Error).message }); }
        finally { clearInterval(beat); try { ctl.close(); } catch { /* closed */ } }
      },
      cancel() { abort.abort(); }
    });
    return new Response(body, { headers: { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' } });
  });
  app.get('/api/forecasts/:id/briefing', c => { const f = load(c); return c.json(offlineBriefing(f.model)); });

  agenticRoutes(app, db, opts.dataDir || './data');
  return app;
}
