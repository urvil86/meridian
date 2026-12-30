/* Secrets vault: connection passwords, tokens and LLM keys are encrypted at rest with AES-256-GCM and never
 * returned to the browser. The key comes from MERIDIAN_SECRET_KEY (32 bytes, base64 or hex) or is generated once
 * into data/secret.key with owner-only permissions. Rotate by setting MERIDIAN_SECRET_KEY and re-entering secrets. */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { dirname } from 'node:path';

let KEY: Buffer | null = null;
export function initSecrets(keyFile: string) {
  const env = process.env.MERIDIAN_SECRET_KEY;
  if (env) { KEY = /^[0-9a-f]{64}$/i.test(env) ? Buffer.from(env, 'hex') : Buffer.from(env, 'base64'); }
  else if (keyFile === ':memory:') KEY = randomBytes(32);
  else if (existsSync(keyFile)) KEY = Buffer.from(readFileSync(keyFile, 'utf8').trim(), 'base64');
  else { mkdirSync(dirname(keyFile), { recursive: true }); KEY = randomBytes(32); writeFileSync(keyFile, KEY.toString('base64'), { mode: 0o600 }); chmodSync(keyFile, 0o600); }
  if (KEY.length !== 32) throw new Error('MERIDIAN_SECRET_KEY must be 32 bytes (base64 or 64 hex characters)');
}
const key = () => { if (!KEY) initSecrets(':memory:'); return KEY!; };

export function seal(plain: Record<string, string>): string {
  const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', key(), iv);
  const enc = Buffer.concat([c.update(JSON.stringify(plain), 'utf8'), c.final()]);
  return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), enc.toString('base64')].join('.');
}
export function open(sealed: string | null | undefined): Record<string, string> {
  if (!sealed) return {};
  const [v, iv, tag, enc] = sealed.split('.');
  if (v !== 'v1') throw new Error('Unknown secret format');
  const d = createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return JSON.parse(Buffer.concat([d.update(Buffer.from(enc, 'base64')), d.final()]).toString('utf8'));
}
/** What the browser may see about a secret: whether it is set and its last four characters. */
export const hint = (s: Record<string, string>) => Object.fromEntries(Object.entries(s).filter(([, v]) => v).map(([k, v]) => [k, v.length > 8 ? '••••' + v.slice(-4) : '••••']));
