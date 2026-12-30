/* Agent conversations, saved per person and forecast so they can be reopened later. Also the before-state of each accepted
 * Agent change, so a chat answer can offer "Revert this change". */
import type { DB } from './db.ts';

export function initChats(db: DB) {
  db.exec(`CREATE TABLE IF NOT EXISTS agent_chats (
    id TEXT PRIMARY KEY, forecast_id TEXT NOT NULL, org_id TEXT NOT NULL, user_id TEXT NOT NULL, title TEXT NOT NULL,
    messages_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
  db.exec('CREATE INDEX IF NOT EXISTS agent_chats_by_user ON agent_chats (forecast_id, user_id, updated_at)');
  const cols = (db.prepare('PRAGMA table_info(proposals)').all() as { name: string }[]).map(c => c.name);
  if (!cols.includes('before_json')) db.exec('ALTER TABLE proposals ADD COLUMN before_json TEXT');
  if (!cols.includes('after_rev')) db.exec('ALTER TABLE proposals ADD COLUMN after_rev INTEGER');
}

export interface ChatRow { id: string; title: string; count: number; updatedAt: string; createdAt: string }

export function listChats(db: DB, forecastId: string, userId: string): ChatRow[] {
  return (db.prepare('SELECT id, title, messages_json, created_at, updated_at FROM agent_chats WHERE forecast_id = ? AND user_id = ? ORDER BY updated_at DESC LIMIT 100')
    .all(forecastId, userId) as { id: string; title: string; messages_json: string; created_at: string; updated_at: string }[])
    .map(r => ({ id: r.id, title: r.title, count: (JSON.parse(r.messages_json) as unknown[]).length, updatedAt: r.updated_at, createdAt: r.created_at }));
}

export function getChat(db: DB, forecastId: string, userId: string, id: string) {
  const r = db.prepare('SELECT id, title, messages_json, updated_at FROM agent_chats WHERE id = ? AND forecast_id = ? AND user_id = ?').get(id, forecastId, userId) as { id: string; title: string; messages_json: string; updated_at: string } | undefined;
  return r ? { id: r.id, title: r.title, messages: JSON.parse(r.messages_json), updatedAt: r.updated_at } : null;
}

/** Create or update one conversation. The title defaults to the start of the first question. */
export function saveChat(db: DB, orgId: string, forecastId: string, userId: string, id: string, messages: { role: string; content: string }[], title?: string) {
  const at = new Date().toISOString();
  const first = messages.find(m => m.role === 'user')?.content.replace(/\s+/g, ' ').trim() || 'New chat';
  const t = (title?.trim() || (first.length > 60 ? first.slice(0, 57) + '…' : first)).slice(0, 120);
  const was = db.prepare('SELECT title FROM agent_chats WHERE id = ? AND forecast_id = ? AND user_id = ?').get(id, forecastId, userId) as { title: string } | undefined;
  if (was) db.prepare('UPDATE agent_chats SET messages_json = ?, title = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(messages), title?.trim() ? t : was.title, at, id);
  else {
    if (db.prepare('SELECT 1 FROM agent_chats WHERE id = ?').get(id)) throw new Error('Chat id in use');
    db.prepare('INSERT INTO agent_chats (id, forecast_id, org_id, user_id, title, messages_json, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)').run(id, forecastId, orgId, userId, t, JSON.stringify(messages), at, at);
  }
  return { id, title: was && !title?.trim() ? was.title : t, updatedAt: at };
}

export function deleteChat(db: DB, forecastId: string, userId: string, id: string) {
  return db.prepare('DELETE FROM agent_chats WHERE id = ? AND forecast_id = ? AND user_id = ?').run(id, forecastId, userId).changes > 0;
}
