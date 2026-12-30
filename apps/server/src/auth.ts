import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import type { DB } from './db.ts';
import { now } from './db.ts';

export interface User { id: string; org_id: string; email: string; name: string; role: string; active: number; org_name?: string }

export function hashPassword(pw: string): string {
  const salt = randomBytes(16);
  const key = scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}
export function verifyPassword(pw: string, stored: string): boolean {
  const [alg, s, k] = stored.split('$');
  if (alg !== 'scrypt' || !s || !k) return false;
  const key = Buffer.from(k, 'base64');
  const got = scryptSync(pw, Buffer.from(s, 'base64'), key.length, { N: 16384, r: 8, p: 1 });
  return timingSafeEqual(key, got);
}

const SESSION_DAYS = 7;
export function createSession(db: DB, userId: string): string {
  const token = randomBytes(32).toString('base64url');
  const exp = new Date(Date.now() + SESSION_DAYS * 864e5).toISOString();
  db.prepare('INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)').run(token, userId, now(), exp);
  return token;
}
export function userForToken(db: DB, token: string | undefined): User | null {
  if (!token) return null;
  const row = db.prepare(`SELECT u.id, u.org_id, u.email, u.name, u.role, u.active, o.name AS org_name, s.expires_at
    FROM sessions s JOIN users u ON u.id = s.user_id JOIN orgs o ON o.id = u.org_id WHERE s.token = ?`).get(token) as (User & { expires_at: string }) | undefined;
  if (!row || !row.active || row.expires_at < now()) return null;
  const { expires_at: _e, ...u } = row; void _e;
  return u;
}
export function dropSession(db: DB, token: string) { db.prepare('DELETE FROM sessions WHERE token = ?').run(token); }
