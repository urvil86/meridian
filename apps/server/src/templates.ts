import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Model } from '@meridian/engine';

export interface TemplateFile { template: { id: string; name: string; family: string; therapyArea: string; description: string; kind: string }; model: Model; seedVersions?: { label: string; note: string; status: string; at: string; model: Model }[] }
const DIR = fileURLToPath(new URL('../templates/', import.meta.url));
let cache: TemplateFile[] | null = null;
function all(): TemplateFile[] {
  if (!cache) cache = readdirSync(DIR).filter(f => f.endsWith('.json')).map(f => JSON.parse(readFileSync(DIR + f, 'utf8')) as TemplateFile);
  return cache;
}
const ORDER = ['blank', 'onc', 'imm', 'rare', 'respivia', 'hexara', 'aerovia', 'vireva', 'nestara', 'adolix', 'tropira'];
export const listTemplates = () => all().map(t => ({ ...t.template, markets: t.model.markets.map(m => m.id), blocks: JSON.stringify(t.model.flow).match(/"type":"/g)?.length || 0 }))
  .sort((a, b) => ORDER.indexOf(a.id) - ORDER.indexOf(b.id));
export const getTemplate = (id: string) => all().find(t => t.template.id === id) || null;
export const allTemplates = all;
