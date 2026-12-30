/* Structural edits to the flow tree, shared by the list and canvas views. Each takes a draft model (already cloned by
 * `edit`) and changes it in place. The flow reads top to bottom: a step's single child is the next step in the chain;
 * several children are side-by-side branches. Moves are chain-aware: moving a step up in a chain swaps it with the step
 * above it, so the order the person sees is the order the engine evaluates. */
import { NODE_TYPES, walkNodes, type FlowNode, type Model, type NodeType } from '@meridian/engine';

export type Loc = { node: FlowNode; parent: FlowNode | null; list: FlowNode[]; index: number };
export function locate(m: Model, id: string): Loc | null {
  let hit: Loc | null = null;
  const rec = (list: FlowNode[], parent: FlowNode | null) => list.forEach((n, index) => { if (!hit) { if (n.id === id) hit = { node: n, parent, list, index }; else rec(n.children || [], n); } });
  rec(m.flow.roots, null);
  return hit;
}
const kids = (n: FlowNode) => n.children || [];
export const isLeaf = (n: FlowNode) => !kids(n).length;

export const DEFAULTS: Record<NodeType, Partial<FlowNode>> = {
  population: { driver: '', mode: 'level', scale: 1e6 } as never, multiply: { factors: [] } as never, split: {}, persistence: { duration: '' } as never,
  depletion: { launch: '', hazard: [] } as never, coverageGap: { launch: '', ceiling: [], exitRate: '', seasonStartMonth: 9, phase: [0, 0, 0, 0, 0, 0, 0, 0, 0.3, 0.4, 0.2, 0.1], capture: '' } as never,
  schedule: { variants: [{ label: 'Schedule', doses: [{ label: 'Dose 1', ageMonths: 0 }] }] } as never, delay: { months: 3 } as never
};
export const SHORT: Record<NodeType, string> = { population: 'Population', multiply: 'Rate', split: 'Split', persistence: 'Stock', depletion: 'Backlog', coverageGap: 'Gap', schedule: 'Doses', delay: 'Delay' };
/** Step types offered when inserting into a chain (a population only starts a stream). */
export const STEP_TYPES: NodeType[] = ['multiply', 'split', 'persistence', 'depletion', 'coverageGap', 'schedule', 'delay'];

export const uniqueId = (m: Model, base: string) => { const ids = new Set<string>(); walkNodes(m, n => ids.add(n.id)); let i = 1, id = base; while (ids.has(id)) id = `${base}${++i}`; return id; };
export function makeNode(m: Model, type: NodeType, label?: string): FlowNode {
  const id = uniqueId(m, type.slice(0, 3));
  return { id, type, label: label || NODE_TYPES[type].name, children: [], ...structuredClone(DEFAULTS[type]) } as FlowNode;
}

/** Revenue and "count in volume" belong at the end of a chain; when a step stops or starts being a leaf they follow the end. */
function passEnd(from: FlowNode, to: FlowNode) {
  if (from.revenue && !to.revenue) { to.revenue = from.revenue; delete from.revenue; }
  if (from.countVolume && !to.countVolume) { to.countVolume = from.countVolume; delete from.countVolume; }
}
/** The share a node takes of a split belongs to the slot, not the step. */
function passSlot(from: FlowNode, to: FlowNode) { const s = from.shareDriver; delete from.shareDriver; if (s) to.shareDriver = s; else delete to.shareDriver; }

/* ------------------------------------------------------------------------------------------- what is allowed */
export function can(m: Model, id: string) {
  const l = locate(m, id);
  if (!l) return { up: false, down: false, left: false, right: false, split: false, branch: false, below: false };
  const n = l.node, p = l.parent, k = kids(n);
  const sib = l.list.length > 1;
  return {
    // up: swap with the sibling before, or with the parent when both are plain chain steps (a step with branches never swaps,
    // or its branches would land under the wrong step; nothing moves above a starting population)
    up: sib ? l.index > 0 : !!p && kids(p).length === 1 && k.length <= 1 && !(locate(m, p.id)!.parent === null && n.type !== 'population') && p.type !== 'split',
    // down: swap with the sibling after, or with the single next step
    down: sib ? l.index < l.list.length - 1 : k.length === 1 && kids(k[0]).length <= 1 && !(p === null && k[0].type !== 'population') && n.type !== 'split',
    left: sib && l.index > 0, right: sib && l.index < l.list.length - 1,
    split: n.type !== 'split', branch: n.type === 'split', below: n.type !== 'split' || k.length === 0
  };
}

/* ------------------------------------------------------------------------------------------------- operations */
/** Swap a chain step with the one directly above it: P → N → kids becomes N → P → kids. */
function swapWithParent(m: Model, id: string) {
  const l = locate(m, id)!; const n = l.node, p = l.parent!; const pl = locate(m, p.id)!;
  pl.list[pl.index] = n; passSlot(p, n);
  p.children = kids(n); n.children = [p];
  if (isLeaf(p)) passEnd(n, p);
  if (pl.parent === null) { n.ptrs = p.ptrs; n.ptrsLabel = p.ptrsLabel; delete p.ptrs; delete p.ptrsLabel; }
}
export function moveUp(m: Model, id: string) {
  const l = locate(m, id); if (!l) return;
  if (l.list.length > 1) { if (l.index > 0) [l.list[l.index - 1], l.list[l.index]] = [l.list[l.index], l.list[l.index - 1]]; return; }
  if (can(m, id).up) swapWithParent(m, id);
}
export function moveDown(m: Model, id: string) {
  const l = locate(m, id); if (!l) return;
  if (l.list.length > 1) { if (l.index < l.list.length - 1) [l.list[l.index + 1], l.list[l.index]] = [l.list[l.index], l.list[l.index + 1]]; return; }
  if (can(m, id).down) swapWithParent(m, kids(l.node)[0].id);
}
export function moveSide(m: Model, id: string, d: -1 | 1) {
  const l = locate(m, id); if (!l) return; const j = l.index + d; if (j < 0 || j >= l.list.length) return;
  [l.list[l.index], l.list[j]] = [l.list[j], l.list[l.index]];
}
/** New step directly below: N → new → N's old children. On a split with branches, adds a branch instead. */
export function insertBelow(m: Model, id: string, type: NodeType): string | null {
  const l = locate(m, id); if (!l) return null;
  const n = l.node, nn = makeNode(m, type);
  if (n.type === 'split' && kids(n).length) return addBranch(m, id, type);
  nn.children = kids(n); n.children = [nn];
  if (isLeaf(nn)) passEnd(n, nn);
  return nn.id;
}
/** New step directly above: parent → new → N. */
export function insertAbove(m: Model, id: string, type: NodeType): string | null {
  const l = locate(m, id); if (!l) return null;
  const nn = makeNode(m, type);
  l.list[l.index] = nn; passSlot(l.node, nn); nn.children = [l.node];
  return nn.id;
}
/** Split the flow after this step into two branches: the existing continuation becomes branch 1 (takes the remainder),
 *  and a new branch 2 starts empty with a share to choose. */
export function splitHere(m: Model, id: string): string | null {
  const l = locate(m, id); if (!l) return null;
  const n = l.node, sp = makeNode(m, 'split', 'Split');
  const old = kids(n);
  n.children = [sp]; sp.children = old; // in the tree before the next id is made, so ids stay unique
  let first: FlowNode;
  if (old.length === 1) first = old[0];
  else { first = makeNode(m, 'multiply', 'Branch 1'); first.children = old; if (!old.length) passEnd(n, first); }
  delete first.shareDriver;
  sp.children = [first];
  // the new branch takes a share to choose; the existing flow keeps the remainder
  const second = makeNode(m, 'multiply', 'Branch 2'); second.shareDriver = '';
  sp.children.push(second);
  return sp.id;
}
export function addBranch(m: Model, splitId: string, type: NodeType = 'multiply'): string | null {
  const l = locate(m, splitId); if (!l) return null;
  const nn = makeNode(m, type, `Branch ${kids(l.node).length + 1}`); nn.shareDriver = '';
  (l.node.children = kids(l.node)).push(nn);
  return nn.id;
}
export function addStream(m: Model): string {
  const nn = makeNode(m, 'population', 'New population'); m.flow.roots.push(nn); return nn.id;
}
/** What delete removes: a chain step on its own (the steps below move up), or a split with all its branches, or a whole stream. */
export function removeScope(m: Model, id: string): 'step' | 'branches' | 'stream' {
  const l = locate(m, id)!;
  return l.parent === null ? 'stream' : kids(l.node).length > 1 ? 'branches' : 'step';
}
export function remove(m: Model, id: string): string | null {
  const l = locate(m, id); if (!l) return null;
  const scope = removeScope(m, id), n = l.node;
  if (scope === 'step') {
    const k = kids(n);
    l.list.splice(l.index, 1, ...k);
    if (k[0]) { passSlot(n, k[0]); if (l.parent === null) { k[0].ptrs = n.ptrs; k[0].ptrsLabel = n.ptrsLabel; } }
    else if (l.parent && isLeaf(l.parent)) passEnd(n, l.parent);
    return k[0]?.id || l.parent?.id || m.flow.roots[0]?.id || null;
  }
  l.list.splice(l.index, 1);
  return l.parent?.id || m.flow.roots[0]?.id || null;
}
export const contains = (n: FlowNode, id: string): boolean => n.id === id || kids(n).some(c => contains(c, id));
/** Drag and drop: drop a step above or below another. A chain step moves on its own; a split moves with its branches and
 *  can only land at the end of a chain or as a new branch. Returns false when the drop is not allowed. */
export function relocate(m: Model, dragId: string, targetId: string, where: 'above' | 'below'): boolean {
  if (dragId === targetId) return false;
  const d0 = locate(m, dragId), t0 = locate(m, targetId); if (!d0 || !t0) return false;
  const whole = kids(d0.node).length > 1;
  if (whole && contains(d0.node, targetId)) return false;
  if (whole && !(where === 'below' && (isLeaf(t0.node) || t0.node.type === 'split'))) return false;
  if (!whole && d0.parent === null && d0.node.type === 'population' && where === 'below') { /* allowed: a population can sit anywhere, validation warns */ }
  // lift
  if (whole) { d0.list.splice(d0.index, 1); }
  else {
    const k = kids(d0.node); d0.list.splice(d0.index, 1, ...k);
    if (k[0]) passSlot(d0.node, k[0]); else if (d0.parent && isLeaf(d0.parent)) passEnd(d0.node, d0.parent);
    d0.node.children = [];
  }
  const n = d0.node, t = locate(m, targetId)!;
  if (where === 'above') { t.list[t.index] = n; passSlot(t.node, n); n.children = [t.node]; }
  else if (t.node.type === 'split' && kids(t.node).length) { n.shareDriver = ''; t.node.children!.push(n); }
  else if (whole) { t.node.children = [n]; }
  else { n.children = kids(t.node); t.node.children = [n]; if (isLeaf(n)) passEnd(t.node, n); }
  return true;
}

/* -------------------------------------------------------------------------------------------- stages & views */
/** The stage each node shows under: its own, else the nearest ancestor's in the chain. */
export function stageOf(m: Model): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  walkNodes(m, (n, p) => { out[n.id] = n.stage || (p ? out[p.id] : undefined); });
  return out;
}
export const allStages = (m: Model) => { const s = new Set<string>(); walkNodes(m, n => { if (n.stage) s.add(n.stage); }); return [...s]; };
export const countNodes = (n: FlowNode): number => 1 + kids(n).reduce((s, c) => s + countNodes(c), 0);
