import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative } from 'node:path';
import { openDb } from './db.ts';
import { createApp } from './app.ts';
import { seedIfEmpty } from './seed.ts';
import { initSecrets } from './secrets.ts';
import { seedContextDefaults } from './context.ts';
import { resumeRuns } from './runtime.ts';
import { startScheduler } from './agentic-routes.ts';

const PORT = Number(process.env.PORT || 8787);
const prod = process.env.NODE_ENV === 'production';
const dbPath = process.env.MERIDIAN_DB || fileURLToPath(new URL('../data/meridian.db', import.meta.url));
const dataDir = process.env.MERIDIAN_DATA_DIR || dirname(dbPath);
initSecrets(join(dataDir, 'secret.key'));
const db = openDb(dbPath);
if (process.env.MERIDIAN_SEED !== 'false') {
  const demoPw = process.env.MERIDIAN_DEMO_PASSWORD || 'meridian-demo';
  const empty = (db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n === 0;
  // a public deployment must never come up with the well-known demo password
  if (prod && empty && (demoPw === 'meridian-demo' || demoPw.length < 12)) {
    console.error('Refusing to seed demo users in production without MERIDIAN_DEMO_PASSWORD (12+ characters, not the default).');
    process.exit(1);
  }
  seedIfEmpty(db, demoPw);
}
for (const o of db.prepare('SELECT id FROM orgs').all() as { id: string }[]) seedContextDefaults(db, o.id);

const app = createApp(db, { secureCookies: process.env.MERIDIAN_SECURE_COOKIES === 'true', allowSignup: process.env.MERIDIAN_ALLOW_SIGNUP === 'true', dataDir });

/* In production the API also serves the built web app. */
const web = fileURLToPath(new URL('../../web/dist/', import.meta.url));
if (existsSync(web)) {
  const root = relative(process.cwd(), web);
  app.use('/*', serveStatic({ root }));
  app.get('*', serveStatic({ root, path: 'index.html' }));
}

resumeRuns(db);
if (process.env.MERIDIAN_SCHEDULER !== 'false') startScheduler(db);
serve({ fetch: app.fetch, port: PORT }, i => console.log(`Meridian API on http://localhost:${i.port}${prod ? '' : ' (dev)'} · MCP at /mcp`));
