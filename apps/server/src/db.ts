import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

export type DB = DatabaseSync;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS orgs (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES orgs(id), email TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
  role TEXT NOT NULL, password_hash TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), created_at TEXT NOT NULL, expires_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS forecasts (
  id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES orgs(id), name TEXT NOT NULL, template_id TEXT, status TEXT NOT NULL DEFAULT 'draft',
  model_json TEXT NOT NULL, rev INTEGER NOT NULL DEFAULT 1, owner_id TEXT, kpis_json TEXT, run_hash TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS versions (
  id TEXT PRIMARY KEY, forecast_id TEXT NOT NULL REFERENCES forecasts(id), number INTEGER NOT NULL, label TEXT NOT NULL, note TEXT,
  status TEXT NOT NULL, model_json TEXT NOT NULL, model_hash TEXT NOT NULL, run_hash TEXT, kpis_json TEXT, scenario_id TEXT,
  created_by TEXT, created_by_name TEXT, created_at TEXT NOT NULL, decided_by_name TEXT, decided_at TEXT, decision_note TEXT);
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT, org_id TEXT NOT NULL, forecast_id TEXT, user_id TEXT, user_name TEXT, role TEXT,
  action TEXT NOT NULL, detail_json TEXT, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS proposals (
  id TEXT PRIMARY KEY, forecast_id TEXT NOT NULL REFERENCES forecasts(id), source TEXT NOT NULL, kind TEXT NOT NULL,
  payload_json TEXT NOT NULL, rationale TEXT, status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL,
  decided_by_name TEXT, decided_at TEXT);
CREATE TABLE IF NOT EXISTS comments (
  id TEXT PRIMARY KEY, forecast_id TEXT NOT NULL REFERENCES forecasts(id), target TEXT, user_id TEXT, user_name TEXT,
  text TEXT NOT NULL, resolved INTEGER NOT NULL DEFAULT 0, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS llm_settings (org_id TEXT PRIMARY KEY REFERENCES orgs(id), config_json TEXT NOT NULL, secret_enc TEXT, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS api_tokens (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, last_used_at TEXT);
CREATE TABLE IF NOT EXISTS connections (
  id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES orgs(id), name TEXT NOT NULL, kind TEXT NOT NULL, config_json TEXT NOT NULL, secret_enc TEXT,
  status TEXT NOT NULL DEFAULT 'untested', status_detail TEXT, created_by_name TEXT, created_at TEXT NOT NULL, tested_at TEXT);
CREATE TABLE IF NOT EXISTS datasets (
  id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES orgs(id), name TEXT NOT NULL, connection_id TEXT REFERENCES connections(id), sql TEXT,
  forecast_id TEXT REFERENCES forecasts(id), mapping_json TEXT, schedule TEXT NOT NULL DEFAULT 'off', description TEXT,
  last_run_at TEXT, created_by_name TEXT, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS uploads (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, forecast_id TEXT, filename TEXT NOT NULL, size INTEGER NOT NULL, path TEXT NOT NULL, created_by_name TEXT, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS context_items (
  id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES orgs(id), level TEXT NOT NULL, scope TEXT, kind TEXT NOT NULL, key TEXT NOT NULL,
  value_json TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'approved', source TEXT, created_by_name TEXT, created_at TEXT NOT NULL, decided_by_name TEXT);
CREATE TABLE IF NOT EXISTS skills (
  id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES orgs(id), name TEXT NOT NULL, description TEXT NOT NULL, body TEXT NOT NULL,
  workflows TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1, version INTEGER NOT NULL DEFAULT 1, updated_by_name TEXT, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS agent_runs (
  id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES orgs(id), forecast_id TEXT, workflow TEXT NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL,
  stage TEXT, input_json TEXT NOT NULL, state_json TEXT NOT NULL DEFAULT '{}', llm TEXT, started_by_name TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, error TEXT);
CREATE TABLE IF NOT EXISTS run_steps (
  id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL REFERENCES agent_runs(id), stage TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL,
  detail_json TEXT, status TEXT, at TEXT NOT NULL, decided_by_name TEXT);
CREATE INDEX IF NOT EXISTS ix_steps_run ON run_steps(run_id, id);
CREATE INDEX IF NOT EXISTS ix_ctx_org ON context_items(org_id, level, kind);
CREATE INDEX IF NOT EXISTS ix_audit_f ON audit(forecast_id, id);
CREATE INDEX IF NOT EXISTS ix_versions_f ON versions(forecast_id, number);
CREATE INDEX IF NOT EXISTS ix_prop_f ON proposals(forecast_id, status);
`;

export function openDb(path: string): DB {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  return db;
}

export const now = () => new Date().toISOString();
export const uid = (prefix = '') => prefix + randomUUID().replace(/-/g, '').slice(0, 16);

/** Runs fn inside a transaction. */
export function tx<T>(db: DB, fn: () => T): T {
  db.exec('BEGIN');
  try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
}
