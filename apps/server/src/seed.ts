/* First-run bootstrap: one demo organisation, one user per role, and a portfolio built from every template. */
import type { DB } from './db.ts';
import { now, uid, tx } from './db.ts';
import { hashPassword } from './auth.ts';
import { allTemplates } from './templates.ts';
import { run } from '@meridian/engine';
import { modelHash } from './app.ts';
import { seedSignalProposals } from './proposals.ts';

export const DEMO_USERS = [
  ['admin@meridian.local', 'Alex Morgan', 'admin'],
  ['forecaster@meridian.local', 'Emily Carter', 'forecaster'],
  ['brand@meridian.local', 'Michael Brooks', 'brand_lead'],
  ['finance@meridian.local', 'Jessica Chen', 'finance'],
  ['lead@meridian.local', 'Priya Natarajan', 'forecast_lead'],
  ['viewer@meridian.local', 'Sam Lee', 'viewer']
] as const;

export function seedIfEmpty(db: DB, password: string, log = console.log) {
  if ((db.prepare('SELECT COUNT(*) AS n FROM orgs').get() as { n: number }).n > 0) return false;
  const orgId = uid('o_');
  tx(db, () => {
    db.prepare('INSERT INTO orgs (id, name, created_at) VALUES (?, ?, ?)').run(orgId, 'Demo Pharma', now());
    const ids: Record<string, string> = {};
    for (const [email, name, role] of DEMO_USERS) {
      ids[role] = uid('u_');
      db.prepare('INSERT INTO users (id, org_id, email, name, role, password_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(ids[role], orgId, email, name, role, hashPassword(password), now());
    }
    for (const t of allTemplates()) {
      if (t.template.id === 'blank') continue;
      const id = uid('f_'), model = { ...t.model, id }, r = run(model, { lite: true });
      db.prepare('INSERT INTO forecasts (id, org_id, name, template_id, status, model_json, rev, owner_id, kpis_json, run_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)')
        .run(id, orgId, t.model.name, t.template.id, t.seedVersions?.length ? 'published' : 'draft', JSON.stringify(model), ids.forecaster, JSON.stringify(r.kpis), r.hash, now(), now());
      (t.seedVersions || []).forEach((v, i) => {
        const vm = { ...v.model, id }, vr = run(vm, { lite: true });
        db.prepare('INSERT INTO versions (id, forecast_id, number, label, note, status, model_json, model_hash, run_hash, kpis_json, scenario_id, created_by_name, created_at, decided_by_name, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(uid('v_'), id, i + 1, v.label, v.note, v.status, JSON.stringify(vm), modelHash(vm), vr.hash, JSON.stringify(vr.kpis), 'base', 'Emily Carter', v.at, 'Priya Natarajan', v.at);
      });
      seedSignalProposals(db, id, model);
      db.prepare('INSERT INTO audit (org_id, forecast_id, user_name, role, action, at) VALUES (?, ?, ?, ?, ?, ?)').run(orgId, id, 'System', 'admin', `Created from template ${t.template.name}`, now());
    }
  });
  log(`Seeded "Demo Pharma" with ${DEMO_USERS.length} users (password from MERIDIAN_DEMO_PASSWORD) and ${allTemplates().length - 1} forecasts.`);
  return true;
}
