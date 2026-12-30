/* Documents attached to an Agent conversation: PDFs, Word, PowerPoint, spreadsheets, CSV and text. The text is extracted
 * once, deterministically, and kept with the forecast; the Agent reads it with a tool and proposes changes as usual
 * (nothing changes until a person accepts). */
import JSZip from 'jszip';
import { z } from 'zod';
import type { DB } from './db.ts';
import { parseFlatFile } from './ingest.ts';
import { tool, type AgentTool } from './runtime.ts';

export const ATTACH_TYPES = /\.(pdf|docx|pptx|xlsx|xlsm|csv|tsv|txt|md|json)$/i;
const MAX_TEXT = 400_000;

export function initAttachments(db: DB) {
  db.exec(`CREATE TABLE IF NOT EXISTS agent_attachments (
    id TEXT PRIMARY KEY, forecast_id TEXT NOT NULL, org_id TEXT NOT NULL, filename TEXT NOT NULL, kind TEXT NOT NULL,
    bytes INTEGER NOT NULL, pages INTEGER, text TEXT NOT NULL, created_by_name TEXT, created_at TEXT NOT NULL)`);
}

const xmlText = (xml: string, para: RegExp) => xml.replace(para, '\n').replace(/<w:tab\/>|<a:tab\/>/g, '\t').replace(/<[^>]+>/g, '')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&').replace(/\n{3,}/g, '\n\n').trim();

/** Plain text of a document, with a page / sheet / slide count where it has one. */
export async function extractText(buf: Buffer, filename: string): Promise<{ kind: string; text: string; pages: number | null }> {
  const ext = (filename.match(/\.([a-z0-9]+)$/i)?.[1] || '').toLowerCase();
  if (ext === 'pdf') {
    const { getDocumentProxy, extractText: pdfText } = await import('unpdf');
    const pdf = await getDocumentProxy(new Uint8Array(buf));
    const r = await pdfText(pdf, { mergePages: false });
    const pages = Array.isArray(r.text) ? r.text : [String(r.text)];
    const text = pages.map((p, i) => `--- page ${i + 1} ---\n${p.trim()}`).join('\n\n');
    if (!text.replace(/--- page \d+ ---/g, '').trim()) throw new Error('The PDF has no text layer (it may be a scan)');
    return { kind: 'pdf', text, pages: r.totalPages };
  }
  if (ext === 'docx') {
    const zip = await JSZip.loadAsync(buf); const doc = await zip.file('word/document.xml')?.async('string');
    if (!doc) throw new Error('Not a Word document');
    return { kind: 'docx', text: xmlText(doc, /<\/w:p>/g), pages: null };
  }
  if (ext === 'pptx') {
    const zip = await JSZip.loadAsync(buf);
    const slides = Object.keys(zip.files).filter(n => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort((a, b) => Number(a.match(/\d+/)![0]) - Number(b.match(/\d+/)![0]));
    const parts = await Promise.all(slides.map(async (n, i) => `--- slide ${i + 1} ---\n${xmlText(await zip.file(n)!.async('string'), /<\/a:p>/g)}`));
    return { kind: 'pptx', text: parts.join('\n\n'), pages: slides.length };
  }
  if (ext === 'xlsx' || ext === 'xlsm' || ext === 'csv' || ext === 'tsv') {
    const tables = await parseFlatFile(buf, ext === 'xlsm' ? filename.replace(/xlsm$/i, 'xlsx') : filename);
    const text = tables.map(t => [`--- sheet ${t.name} ---`, t.title || '', t.columns.join('\t'), ...t.rows.map(r => r.map(v => v instanceof Date ? v.toISOString().slice(0, 10) : v ?? '').join('\t')), ...t.notes].filter(Boolean).join('\n')).join('\n\n');
    return { kind: ext === 'csv' || ext === 'tsv' ? 'csv' : 'xlsx', text, pages: tables.length };
  }
  return { kind: 'text', text: buf.toString('utf8').replace(/^﻿/, ''), pages: null };
}

export interface Attachment { id: string; filename: string; kind: string; bytes: number; pages: number | null; chars: number; createdAt: string }
export async function saveAttachment(db: DB, orgId: string, forecastId: string, user: string, filename: string, buf: Buffer): Promise<Attachment> {
  const x = await extractText(buf, filename);
  const text = x.text.slice(0, MAX_TEXT);
  if (!text.trim()) throw new Error('No readable text in the file');
  const id = 'att_' + crypto.randomUUID().replace(/-/g, '').slice(0, 16), at = new Date().toISOString();
  db.prepare('INSERT INTO agent_attachments (id, forecast_id, org_id, filename, kind, bytes, pages, text, created_by_name, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(id, forecastId, orgId, filename, x.kind, buf.length, x.pages, text, user, at);
  return { id, filename, kind: x.kind, bytes: buf.length, pages: x.pages, chars: text.length, createdAt: at };
}

interface Row { id: string; filename: string; kind: string; bytes: number; pages: number | null; text: string; created_at: string }
function rows(db: DB, forecastId: string, ids: string[]): Row[] {
  if (!ids.length) return [];
  return db.prepare(`SELECT id, filename, kind, bytes, pages, text, created_at FROM agent_attachments WHERE forecast_id = ? AND id IN (${ids.map(() => '?').join(',')})`).all(forecastId, ...ids) as unknown as Row[];
}

/** For the Agent's instructions: the documents attached to this conversation, with the start of each. */
export function attachmentBrief(db: DB, forecastId: string, ids: string[]): string {
  const rs = rows(db, forecastId, ids); if (!rs.length) return '';
  return `\n\nDocuments the user attached to this conversation (read them before answering; read_attachment gives the rest of a long one). Use what they say to change the forecast: propose assumption values, paths, steps, events or scenarios as one reviewable change, and cite the document and page/slide/sheet in each assumption's source and in the rationale. Say what you could not use.\n` +
    rs.map(r => `\n### ${r.filename} (id ${r.id}, ${r.kind}${r.pages ? `, ${r.pages} ${r.kind === 'pdf' ? 'pages' : r.kind === 'pptx' ? 'slides' : 'sheets'}` : ''}, ${r.text.length.toLocaleString()} characters)\n${r.text.slice(0, 6000)}${r.text.length > 6000 ? '\n[… more: call read_attachment]' : ''}`).join('\n');
}

export function attachmentTools(db: DB, forecastId: string, ids: string[]): AgentTool[] {
  if (!ids.length) return [];
  return [tool('read_attachment', 'Read a document the user attached to this conversation, 20,000 characters at a time. Pass find to jump to the first match of a word or phrase.',
    z.object({ id: z.string(), offset: z.number().int().min(0).optional(), find: z.string().max(120).optional() }),
    ({ id, offset, find }) => {
      const r = rows(db, forecastId, ids).find(x => x.id === id); if (!r) return { error: 'No attachment with that id in this conversation' };
      let at = offset || 0;
      if (find) { const i = r.text.toLowerCase().indexOf(find.toLowerCase(), at); if (i < 0) return { filename: r.filename, found: false }; at = Math.max(0, i - 2000); }
      const chunk = r.text.slice(at, at + 20000);
      return { filename: r.filename, offset: at, total: r.text.length, text: chunk, next: at + chunk.length < r.text.length ? at + chunk.length : null };
    })];
}
