/* Agent runtime. A workflow is a fixed sequence of stages (intake → … → approval → action → summary). Inside a
 * stage, deterministic code does what can be computed and an LLM agent decides what is ambiguous, using tools.
 * Every thought, tool call, rubric check and decision is a step in the run's trace. Anything that changes data
 * waits at an approval gate and is applied with the approver's permissions. Without an LLM the deterministic path
 * still runs; the agent steps are skipped and say so. */
import { z } from 'zod';
import type { DB } from './db.ts';
import { now, uid } from './db.ts';
import { llmFor, type LlmClient, type LlmMessage, type ToolDef } from './llm.ts';
import { applicable, contextText, skillsFor, listSkills } from './context.ts';
import type { Model } from '@meridian/engine';

export type StepKind = 'stage' | 'thought' | 'tool' | 'check' | 'gate' | 'action' | 'output' | 'error' | 'note';
export interface RunRow { id: string; org_id: string; forecast_id: string | null; workflow: string; title: string; status: string; stage: string | null; input_json: string; state_json: string; llm: string | null; started_by_name: string | null; created_at: string; updated_at: string; error: string | null }
export interface Actor { id: string; name: string; role: string; org_id: string }

export interface AgentTool { def: ToolDef; schema: z.ZodType; run: (input: never) => unknown | Promise<unknown> }
export const tool = <S extends z.ZodType>(name: string, description: string, schema: S, fn: (i: z.infer<S>) => unknown | Promise<unknown>): AgentTool =>
  ({ def: { name, description, schema: z.toJSONSchema(schema) as Record<string, unknown> }, schema, run: fn as never });

export interface GateAction { type: string; label: string; perm: string; payload: Record<string, unknown> }
export interface Gate { title: string; summary: string; actions: GateAction[]; preview?: unknown }

export interface Ctx {
  db: DB; run: RunRow; actor: Actor; llm: LlmClient | null;
  state: Record<string, any>; input: Record<string, any>;
  log(kind: StepKind, title: string, detail?: unknown, status?: string): void;
  check(label: string, ok: boolean | 'warn', detail?: string): boolean;
  /** Runs an LLM agent until it calls `submit`; returns the submitted value, or null without an LLM. */
  agent<T>(o: { goal: string; tools: AgentTool[]; submit: z.ZodType<T>; submitDescription: string; model?: Model | null; maxTurns?: number }): Promise<T | null>;
}
export interface Stage { id: string; name: string; run(ctx: Ctx): Promise<void | { gate: Gate }> }
export interface Workflow { id: string; name: string; description: string; input: z.ZodType; title(input: any): string; forecastOf(input: any): string | null; stages: Stage[]; apply: Record<string, (ctx: Ctx, a: GateAction, approver: Actor) => Promise<string> | string> }

export class PermissionError extends Error {}
const WF = new Map<string, Workflow>();
export const registerWorkflow = (w: Workflow) => WF.set(w.id, w);
export const workflows = () => [...WF.values()].map(w => ({ id: w.id, name: w.name, description: w.description, stages: w.stages.map(s => s.name) }));

export function logStep(db: DB, runId: string, stage: string, kind: StepKind, title: string, detail?: unknown, status?: string) {
  db.prepare('INSERT INTO run_steps (run_id, stage, kind, title, detail_json, status, at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(runId, stage, kind, title.slice(0, 500), detail === undefined ? null : JSON.stringify(detail).slice(0, 200_000), status ?? null, now());
  db.prepare('UPDATE agent_runs SET updated_at = ? WHERE id = ?').run(now(), runId);
}

const SYSTEM = (wf: Workflow, ctxText: string, skills: { name: string; body: string }[], allSkills: string[]) => `You are a Meridian forecasting agent running the "${wf.name}" workflow for a pharmaceutical or vaccine forecast.
Meridian's engine is deterministic: every number comes from its tools. You decide what is ambiguous, using tools; you never invent data.
You cannot change data yourself. Anything you decide becomes a proposal that a person approves. When you are done, call submit exactly once.
If something is genuinely ambiguous and the tools cannot settle it, say so in your submission instead of guessing.

${skills.length ? `Playbooks you must follow:\n${skills.map(s => `## ${s.name}\n${s.body}`).join('\n\n')}\n` : ''}${allSkills.length ? `Other playbooks exist (read_skill to open one): ${allSkills.join('; ')}\n` : ''}
${ctxText ? `Company context (use these meanings and names):\n${ctxText}` : ''}`;

export function makeCtx(db: DB, run: RunRow, actor: Actor, stage: Stage, wf: Workflow): Ctx {
  const state = JSON.parse(run.state_json || '{}'), input = JSON.parse(run.input_json);
  const llm = llmFor(db, run.org_id);
  const ctx: Ctx = {
    db, run, actor, llm, state, input,
    log: (kind, title, detail, status) => logStep(db, run.id, stage.id, kind, title, detail, status),
    check: (label, ok, detail) => { logStep(db, run.id, stage.id, 'check', label, detail ? { detail } : undefined, ok === true ? 'pass' : ok === 'warn' ? 'warn' : 'fail'); return ok !== false; },
    async agent<T>(o: { goal: string; tools: AgentTool[]; submit: z.ZodType<T>; submitDescription: string; model?: Model | null; maxTurns?: number }): Promise<T | null> {
      if (!llm) { ctx.log('note', 'No LLM configured for this organisation; used the deterministic method only'); return null; }
      const items = applicable(db, run.org_id, o.model ?? null, run.forecast_id);
      const sk = skillsFor(db, run.org_id, wf.id), others = listSkills(db, run.org_id).filter(s => s.enabled && !sk.some(x => x.id === s.id));
      const readSkill = tool('read_skill', 'Open a company playbook by name.', z.object({ name: z.string() }), i => { const s = others.find(x => x.name.toLowerCase() === i.name.toLowerCase()); return s ? s.body : `No playbook "${i.name}"`; });
      let result: T | null = null, submitted = false;
      const submit = tool('submit', o.submitDescription, o.submit, i => { result = i as T; submitted = true; return 'Submitted.'; });
      const tools = [...o.tools, readSkill, submit], byName = new Map(tools.map(t => [t.def.name, t]));
      const messages: LlmMessage[] = [{ role: 'user', content: o.goal }];
      const sys = SYSTEM(wf, contextText(items), sk, others.map(s => `${s.name} — ${s.description}`));
      if (llm.runAgent) {
        /* the provider brings its own harness (Claude Agent SDK): it runs the loop; we trace every tool call it makes */
        const traced = tools.map(t => ({ ...t, run: async (i: never) => {
          try { const v = await t.run(i); const out = typeof v === 'string' ? v : JSON.stringify(v); if (t.def.name !== 'submit') ctx.log('tool', t.def.name, { input: i, output: out.length > 4000 ? out.slice(0, 4000) + '…' : out }, 'ok'); return v; }
          catch (e) { ctx.log('tool', t.def.name, { input: i, output: (e as Error).message }, 'error'); throw e; }
        } }));
        const r = await llm.runAgent({ system: sys, prompt: `${o.goal}\n\nWhen you are done, call the submit tool exactly once.`, tools: traced, maxTurns: o.maxTurns || 16, onThought: t => ctx.log('thought', t.slice(0, 400), { text: t }) });
        if (r.stop === 'error') ctx.log('error', r.error || 'The agent failed');
        else if (r.costUsd != null) ctx.log('note', `Agent finished in ${r.turns} turns`, { costUsd: r.costUsd, auth: r.auth, note: r.auth === 'subscription' ? 'Ran on the Claude subscription; costUsd is an API-price estimate, not a charge' : undefined });
        if (!submitted) ctx.log('error', 'The agent stopped without submitting a result');
        return result;
      }
      for (let turn = 0; turn < (o.maxTurns || 14) && !submitted; turn++) {
        let res;
        try { res = await llm.chat({ system: sys, messages, tools: tools.map(t => t.def), maxTokens: 16000 }); }
        catch (e) { ctx.log('error', 'The LLM call failed', { message: (e as Error).message }); return null; }
        if (res.text) ctx.log('thought', res.text.slice(0, 400), { text: res.text });
        if (res.stop === 'refusal') { ctx.log('error', 'The model declined this request'); return null; }
        messages.push({ role: 'assistant', content: res.text, toolCalls: res.toolCalls, native: res.native });
        if (!res.toolCalls.length) {
          if (res.stop === 'pause') continue;
          messages.push({ role: 'user', content: 'Call submit with your result now.' }); continue;
        }
        for (const c of res.toolCalls) {
          const t = byName.get(c.name);
          let out: string, err = false;
          if (!t) { out = `Unknown tool ${c.name}`; err = true; }
          else {
            const p = t.schema.safeParse(c.input);
            if (!p.success) { out = `Invalid input: ${p.error.message}`; err = true; }
            else { try { const v = await t.run(p.data as never); out = typeof v === 'string' ? v : JSON.stringify(v); } catch (e) { out = (e as Error).message; err = true; } }
          }
          if (c.name !== 'submit') ctx.log('tool', c.name, { input: c.input, output: out.length > 4000 ? out.slice(0, 4000) + '…' : out }, err ? 'error' : 'ok');
          messages.push({ role: 'tool', toolCallId: c.id, name: c.name, content: out.length > 30_000 ? out.slice(0, 30_000) + '…(truncated)' : out, isError: err });
        }
      }
      if (!submitted) ctx.log('error', 'The agent stopped without submitting a result');
      return result;
    }
  };
  return ctx;
}

const save = (db: DB, id: string, patch: Partial<Pick<RunRow, 'status' | 'stage' | 'error'>> & { state?: Record<string, unknown> }) => {
  const sets: string[] = ['updated_at = ?'], args: unknown[] = [now()];
  if (patch.status) { sets.push('status = ?'); args.push(patch.status); }
  if (patch.stage !== undefined) { sets.push('stage = ?'); args.push(patch.stage); }
  if (patch.error !== undefined) { sets.push('error = ?'); args.push(patch.error); }
  if (patch.state) { sets.push('state_json = ?'); args.push(JSON.stringify(patch.state)); }
  db.prepare(`UPDATE agent_runs SET ${sets.join(', ')} WHERE id = ?`).run(...(args as never[]), id);
};
const getRun = (db: DB, id: string) => db.prepare('SELECT * FROM agent_runs WHERE id = ?').get(id) as RunRow | undefined;
const running = new Set<string>();

export function startRun(db: DB, actor: Actor, workflow: string, rawInput: unknown): string {
  const wf = WF.get(workflow); if (!wf) throw new Error(`Unknown workflow "${workflow}"`);
  const input = wf.input.parse(rawInput) as Record<string, unknown>;
  const id = uid('run_'), llm = llmFor(db, actor.org_id);
  db.prepare('INSERT INTO agent_runs (id, org_id, forecast_id, workflow, title, status, stage, input_json, state_json, llm, started_by_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, actor.org_id, wf.forecastOf(input), workflow, wf.title(input), 'running', wf.stages[0].id, JSON.stringify(input), JSON.stringify({ stageIndex: 0, startedBy: actor }), llm ? `${llm.config.provider}:${llm.config.model}` : null, actor.name, now(), now());
  void advance(db, id);
  return id;
}

/** Runs stages from the current one until a gate, the end, or a failure. Safe to call again after a restart. */
export async function advance(db: DB, id: string): Promise<void> {
  if (running.has(id)) return;
  running.add(id);
  try {
    for (;;) {
      const run = getRun(db, id); if (!run || run.status !== 'running') return;
      const wf = WF.get(run.workflow)!, st = JSON.parse(run.state_json || '{}');
      const i = st.stageIndex ?? 0;
      if (i >= wf.stages.length) { save(db, id, { status: 'completed', stage: null }); return; }
      const stage = wf.stages[i], actor = st.startedBy as Actor;
      save(db, id, { stage: stage.id });
      logStep(db, id, stage.id, 'stage', stage.name);
      const ctx = makeCtx(db, run, actor, stage, wf);
      let out: void | { gate: Gate };
      try { out = await stage.run(ctx); }
      catch (e) { logStep(db, id, stage.id, 'error', (e as Error).message, { stack: String((e as Error).stack || '').split('\n').slice(0, 4) }); save(db, id, { status: 'failed', error: (e as Error).message, state: ctx.state }); return; }
      if (out && out.gate) {
        logStep(db, id, stage.id, 'gate', out.gate.title, out.gate, 'pending');
        save(db, id, { status: 'awaiting_approval', state: { ...ctx.state, stageIndex: i } });
        return;
      }
      save(db, id, { state: { ...ctx.state, stageIndex: i + 1 } });
    }
  } finally { running.delete(id); }
}

/** A person decides a pending gate. Approval applies the selected actions with the approver's permissions, then the run continues. */
export async function decideGate(db: DB, runId: string, approver: Actor, decision: 'approve' | 'reject', o: { note?: string; actions?: number[]; edits?: Record<string, Record<string, unknown>>; can: (perm: string) => boolean }) {
  const run = getRun(db, runId); if (!run || run.org_id !== approver.org_id) throw new Error('No such run');
  if (run.status !== 'awaiting_approval') throw new Error('This run is not waiting for a decision');
  const step = db.prepare("SELECT * FROM run_steps WHERE run_id = ? AND kind = 'gate' AND status = 'pending' ORDER BY id DESC LIMIT 1").get(runId) as { id: number; stage: string; detail_json: string } | undefined;
  if (!step) throw new Error('No pending decision');
  const gate = JSON.parse(step.detail_json) as Gate, wf = WF.get(run.workflow)!, st = JSON.parse(run.state_json);
  if (decision === 'reject') {
    db.prepare("UPDATE run_steps SET status = 'rejected', decided_by_name = ? WHERE id = ?").run(approver.name, step.id);
    logStep(db, runId, step.stage, 'note', `Rejected by ${approver.name}${o.note ? `: ${o.note}` : ''}`);
    save(db, runId, { status: 'rejected' });
    return;
  }
  const chosen = gate.actions.map((a, k) => ({ ...a, payload: { ...a.payload, ...(o.edits?.[String(k)] || {}) } })).filter((_, k) => !o.actions || o.actions.includes(k));
  const denied = chosen.filter(a => !o.can(a.perm));
  if (denied.length) throw new PermissionError(`Your role cannot approve: ${denied.map(a => a.label).join('; ')}`);
  const stage = wf.stages.find(s => s.id === step.stage)!;
  const ctx = makeCtx(db, run, approver, stage, wf);
  db.prepare("UPDATE run_steps SET status = 'approved', decided_by_name = ? WHERE id = ?").run(approver.name, step.id);
  logStep(db, runId, step.stage, 'note', `Approved by ${approver.name}${o.note ? `: ${o.note}` : ''}${chosen.length < gate.actions.length ? ` (${chosen.length} of ${gate.actions.length} actions)` : ''}`);
  for (const a of chosen) {
    const fn = wf.apply[a.type];
    try { const msg = await fn(ctx, a, approver); logStep(db, runId, step.stage, 'action', msg, { type: a.type }, 'ok'); }
    catch (e) { logStep(db, runId, step.stage, 'action', `${a.label} failed: ${(e as Error).message}`, { type: a.type }, 'error'); save(db, runId, { status: 'failed', error: (e as Error).message }); return; }
  }
  save(db, runId, { status: 'running', state: { ...st, ...ctx.state, stageIndex: (st.stageIndex ?? 0) + 1, approvedBy: approver } });
  void advance(db, runId);
}

export function cancelRun(db: DB, runId: string, actor: Actor) {
  const run = getRun(db, runId); if (!run || run.org_id !== actor.org_id) throw new Error('No such run');
  if (['completed', 'failed', 'rejected', 'cancelled'].includes(run.status)) return;
  logStep(db, runId, run.stage || 'run', 'note', `Cancelled by ${actor.name}`);
  save(db, runId, { status: 'cancelled' });
}
/** After a restart, continue runs that were mid-stage. */
export function resumeRuns(db: DB) { for (const r of db.prepare("SELECT id FROM agent_runs WHERE status = 'running'").all() as { id: string }[]) void advance(db, r.id); }
export function runDetail(db: DB, id: string, orgId: string) {
  const run = getRun(db, id); if (!run || run.org_id !== orgId) return null;
  const steps = (db.prepare('SELECT * FROM run_steps WHERE run_id = ? ORDER BY id').all(id) as unknown as { detail_json: string | null; kind: string; title: string; status: string | null; stage: string; id: number }[]).map(s => ({ ...s, detail: s.detail_json ? JSON.parse(s.detail_json) : null, detail_json: undefined }));
  const { state_json: _s, ...rest } = run; void _s;
  return { ...rest, input: JSON.parse(run.input_json), stages: WF.get(run.workflow)?.stages.map(s => ({ id: s.id, name: s.name })) || [], steps };
}
