/* Roles, permissions and change governance. The server, not the browser, decides who may change what. */
import { canonical, type Driver, type Model } from '@meridian/engine';

export const ROLES = {
  forecaster: { name: 'Forecaster', desc: 'Builds and edits the whole forecast, price and locked baselines included; a lead approves and publishes.', perms: ['flow', 'inputs', 'price', 'events', 'scenarios', 'save', 'actuals', 'unlock', 'context'] },
  brand_lead: { name: 'Brand lead', desc: 'Shapes market events and scenarios; reviews the numbers.', perms: ['events', 'scenarios', 'save'] },
  finance: { name: 'Finance reviewer', desc: 'Owns price and gross-to-net; reviews and approves versions.', perms: ['price', 'save', 'approve'] },
  forecast_lead: { name: 'Forecast lead', desc: 'Approves and publishes versions; can change locked baselines.', perms: ['flow', 'inputs', 'price', 'events', 'scenarios', 'save', 'actuals', 'approve', 'publish', 'unlock', 'context', 'data'] },
  admin: { name: 'Administrator', desc: 'Everything a forecast lead can do, plus users and templates.', perms: ['flow', 'inputs', 'price', 'events', 'scenarios', 'save', 'actuals', 'approve', 'publish', 'unlock', 'users', 'create', 'context', 'data', 'ai'] },
  viewer: { name: 'Viewer', desc: 'Reads forecasts, runs analyses, exports.', perms: [] }
} as const;
export type Role = keyof typeof ROLES;
export type Perm = 'context' | 'data' | 'ai' | 'flow' | 'inputs' | 'price' | 'events' | 'scenarios' | 'save' | 'actuals' | 'approve' | 'publish' | 'unlock' | 'users' | 'create';
export const PERM_TEXT: Record<Perm, string> = { flow: 'change the flow structure and settings', inputs: 'edit inputs', price: 'edit price or gross-to-net', events: 'change events', scenarios: 'change scenarios', save: 'save versions', actuals: 'load actuals', approve: 'approve versions', publish: 'publish versions', unlock: 'change locked baselines', users: 'manage users', create: 'create forecasts', context: 'change the context layer and playbooks', data: 'manage data connections', ai: 'configure the AI model' };

export const can = (role: string, p: Perm) => !!ROLES[role as Role] && (ROLES[role as Role].perms as readonly string[]).includes(p);
// forecasters and leads may create forecasts too
export const canCreate = (role: string) => can(role, 'create') || can(role, 'flow');

const isPriceDriver = (d: Driver) => (d.tags || []).some(t => t === 'price' || t === 'gtn' || t.startsWith('price')) || /^price/i.test(d.group || '');
export function driverPerm(before: Driver | undefined, after: Driver | undefined): Perm {
  if (before?.status === 'locked' || after?.status === 'locked') {
    // confirming a locked driver unchanged isn't an edit; any value/path/status change on it is
    return 'unlock';
  }
  return isPriceDriver(after || before!) ? 'price' : 'inputs';
}

const J = (v: unknown) => canonical(v ?? null);

export interface ChangeSummary { perms: Set<Perm>; changes: { area: string; id?: string; what: string }[] }

/** What changed between two models, and which permissions the change needs. */
export function diffModels(a: Model, b: Model): ChangeSummary {
  const perms = new Set<Perm>(), changes: ChangeSummary['changes'] = [];
  const ids = new Set([...Object.keys(a.drivers), ...Object.keys(b.drivers)]);
  for (const id of ids) {
    const x = a.drivers[id], y = b.drivers[id];
    if (J(x) === J(y)) continue;
    if (!x || !y) { perms.add('flow'); changes.push({ area: 'drivers', id, what: x ? 'removed' : 'added' }); continue; }
    // metadata-only edits (source, notes, confidence) need the same right as the value
    perms.add(driverPerm(x, y));
    const fields = Object.keys({ ...x, ...y }).filter(k => J((x as never)[k]) !== J((y as never)[k]));
    changes.push({ area: 'drivers', id, what: `${y.label}: ${fields.join(', ')}` + (fields.includes('value') ? ` ${J(x.value)} → ${J(y.value)}` : '') });
  }
  const sec = (k: keyof Model, p: Perm, label: string) => { if (J(a[k]) !== J(b[k])) { perms.add(p); changes.push({ area: String(k), what: label }); } };
  sec('flow', 'flow', 'Flow structure'); sec('timeline', 'flow', 'Timeline'); sec('markets', 'flow', 'Markets'); sec('channels', 'flow', 'Channels');
  sec('supply', 'flow', 'Supply & sell-in'); sec('valuation', 'flow', 'Valuation'); sec('uncertain', 'inputs', 'Uncertainty set'); sec('groups', 'flow', 'Groups');
  sec('currency', 'flow', 'Currency'); sec('volumeUnit', 'flow', 'Volume unit');
  sec('events', 'events', 'Events'); sec('scenarios', 'scenarios', 'Scenarios'); sec('actuals', 'actuals', 'Actuals');
  if (J(a.meta) !== J(b.meta) || a.name !== b.name) {
    perms.add('inputs');
    type V = Record<string, { verifiedBy?: string } | undefined>;
    const va = (a.meta.verify || {}) as V, vb = (b.meta.verify || {}) as V;
    for (const k of Object.keys(vb)) if (vb[k]?.verifiedBy && !va[k]?.verifiedBy) changes.push({ area: 'verify', id: k, what: `Verified ${k}` });
    for (const k of Object.keys(va)) if (va[k]?.verifiedBy && !vb[k]?.verifiedBy) changes.push({ area: 'verify', id: k, what: `Marked ${k} as needing verification again` });
    const flagged = Object.keys(vb).filter(k => !va[k]), cleared = Object.keys(va).filter(k => !vb[k]);
    if (flagged.length) changes.push({ area: 'verify', what: `To verify: ${flagged.join(', ')}` });
    if (cleared.length) changes.push({ area: 'verify', what: `No longer flagged: ${cleared.join(', ')}` });
    const { verify: _x, ...ma } = a.meta, { verify: _y, ...mb } = b.meta;
    if (J(ma) !== J(mb) || a.name !== b.name) changes.push({ area: 'meta', what: 'Description' });
  }
  return { perms, changes };
}

export function missingPerms(role: string, need: Set<Perm>): Perm[] { return [...need].filter(p => !can(role, p)); }
export function denyMessage(role: string, missing: Perm[]): string {
  const r = ROLES[role as Role]?.name || role;
  return missing.map(p => `${r}s can't ${PERM_TEXT[p]}; ${Object.values(ROLES).filter(x => (x.perms as readonly string[]).includes(p)).map(x => x.name).join(' or ')} can.`).join(' ');
}

/** Version workflow: saved → submitted → approved → published (or rejected). */
export const VERSION_FLOW: Record<string, { to: string; perm: Perm; from: string[] }> = {
  submit: { to: 'submitted', perm: 'save', from: ['saved', 'rejected'] },
  approve: { to: 'approved', perm: 'approve', from: ['submitted'] },
  reject: { to: 'rejected', perm: 'approve', from: ['submitted', 'approved'] },
  publish: { to: 'published', perm: 'publish', from: ['approved'] }
};
