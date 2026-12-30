/* LLM gateway: one interface over whichever model the company runs.
 *  - anthropic: Claude through the Anthropic SDK (first-party API, or a company gateway via baseURL)
 *  - openai:    any OpenAI-compatible Chat Completions endpoint — Databricks Model Serving, Bedrock (OpenAI-compatible
 *               endpoint), Snowflake Cortex, vLLM, Ollama, a company LLM gateway, or OpenAI itself
 *  - azure:     Azure OpenAI deployments (api-key header, api-version query)
 * Agents only see normalised messages, tool calls and stop reasons, so every workflow runs on every provider. */
import Anthropic from '@anthropic-ai/sdk';
import type { DB } from './db.ts';
import { now } from './db.ts';
import { open, seal, hint } from './secrets.ts';
import { runSubscriptionAgent, type SubAgentRequest, type SubAgentResult } from './claude-sub.ts';

export interface ToolDef { name: string; description: string; schema: Record<string, unknown> }
export interface ToolCall { id: string; name: string; input: unknown }
export type LlmMessage =
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string; toolCalls?: ToolCall[]; native?: unknown }
  | { role: 'tool'; toolCallId: string; name: string; content: string; isError?: boolean };
export interface LlmResult { text: string; toolCalls: ToolCall[]; stop: 'end' | 'tool_use' | 'max_tokens' | 'refusal' | 'pause' | 'other'; native?: unknown; usage?: { input: number; output: number } }
export interface LlmRequest { system: string; messages: LlmMessage[]; tools?: ToolDef[]; maxTokens?: number }

export interface LlmConfig {
  provider: 'anthropic' | 'openai' | 'azure' | 'claude-subscription' | 'none';
  model: string;
  baseUrl?: string;
  apiVersion?: string;
  /** extra request headers for company gateways (e.g. a routing or cost-centre header) */
  headers?: Record<string, string>;
  /** OpenAI-compatible servers differ: newer OpenAI models want max_completion_tokens */
  maxTokensParam?: 'max_tokens' | 'max_completion_tokens';
  /** Anthropic first-party only: server-side refusal fallback */
  fallbacks?: boolean;
  label?: string;
}
export interface LlmClient {
  config: LlmConfig;
  chat(req: LlmRequest): Promise<LlmResult>;
  /** Providers that bring their own agent harness run the whole tool loop themselves. */
  runAgent?(req: SubAgentRequest): Promise<SubAgentResult>;
}

/* ---------------------------------------------------------------- settings per organisation */
export function getLlmSettings(db: DB, orgId: string): { config: LlmConfig; secret: Record<string, string> } {
  const row = db.prepare('SELECT config_json, secret_enc FROM llm_settings WHERE org_id = ?').get(orgId) as { config_json: string; secret_enc: string | null } | undefined;
  if (row) return { config: JSON.parse(row.config_json), secret: open(row.secret_enc) };
  if (process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN) return { config: { provider: 'anthropic', model: process.env.MERIDIAN_LLM_MODEL || 'claude-opus-5-5', fallbacks: true, label: 'Server environment' }, secret: {} };
  if (process.env.MERIDIAN_CLAUDE_OAUTH_TOKEN) return { config: { provider: 'claude-subscription', model: process.env.MERIDIAN_LLM_MODEL || '', label: 'Claude subscription (server environment)' }, secret: { oauthToken: process.env.MERIDIAN_CLAUDE_OAUTH_TOKEN } };
  if (process.env.MERIDIAN_LLM_BASE_URL) return { config: { provider: 'openai', baseUrl: process.env.MERIDIAN_LLM_BASE_URL, model: process.env.MERIDIAN_LLM_MODEL || '', label: 'Server environment' }, secret: { apiKey: process.env.MERIDIAN_LLM_API_KEY || '' } };
  return { config: { provider: 'none', model: '' }, secret: {} };
}
export function saveLlmSettings(db: DB, orgId: string, config: LlmConfig, secret: Record<string, string> | null) {
  const cur = db.prepare('SELECT secret_enc FROM llm_settings WHERE org_id = ?').get(orgId) as { secret_enc: string | null } | undefined;
  const merged = { ...open(cur?.secret_enc), ...(secret || {}) };
  db.prepare('INSERT INTO llm_settings (org_id, config_json, secret_enc, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(org_id) DO UPDATE SET config_json = excluded.config_json, secret_enc = excluded.secret_enc, updated_at = excluded.updated_at')
    .run(orgId, JSON.stringify(config), Object.keys(merged).length ? seal(merged) : null, now());
}
export const publicLlm = (s: { config: LlmConfig; secret: Record<string, string> }) => ({ config: s.config, secret: hint(s.secret), enabled: s.config.provider !== 'none' });

export function llmFor(db: DB, orgId: string, fetchImpl: typeof fetch = fetch): LlmClient | null {
  const s = getLlmSettings(db, orgId);
  return makeClient(s.config, s.secret, fetchImpl);
}

export function makeClient(config: LlmConfig, secret: Record<string, string>, fetchImpl: typeof fetch = fetch): LlmClient | null {
  if (config.provider === 'none' || (!config.model && config.provider !== 'claude-subscription')) return null;
  if (config.provider === 'claude-subscription') return {
    config,
    chat: async () => { throw new Error('The Claude subscription provider runs agents through runAgent'); },
    runAgent: req => runSubscriptionAgent(config, secret, req)
  };
  if (config.provider === 'anthropic') return anthropicClient(config, secret);
  return openaiClient(config, secret, fetchImpl);
}

/* ---------------------------------------------------------------- Anthropic */
function anthropicClient(config: LlmConfig, secret: Record<string, string>): LlmClient {
  const client = new Anthropic({ ...(secret.apiKey ? { apiKey: secret.apiKey } : {}), ...(config.baseUrl ? { baseURL: config.baseUrl } : {}), ...(config.headers ? { defaultHeaders: config.headers } : {}) });
  const firstParty = !config.baseUrl;
  return {
    config,
    async chat(req) {
      const messages: Anthropic.Beta.BetaMessageParam[] = [];
      for (const m of req.messages) {
        if (m.role === 'user') messages.push({ role: 'user', content: m.content });
        else if (m.role === 'assistant') messages.push({ role: 'assistant', content: (m.native as Anthropic.Beta.BetaContentBlockParam[]) ?? [{ type: 'text', text: m.content || '…' }, ...(m.toolCalls || []).map(t => ({ type: 'tool_use' as const, id: t.id, name: t.name, input: t.input }))] });
        else {
          const block: Anthropic.Beta.BetaToolResultBlockParam = { type: 'tool_result', tool_use_id: m.toolCallId, content: m.content, ...(m.isError ? { is_error: true } : {}) };
          const last = messages[messages.length - 1];
          // all results of one assistant turn go back in a single user message
          if (last && last.role === 'user' && Array.isArray(last.content) && last.content.every(b => (b as { type: string }).type === 'tool_result')) (last.content as Anthropic.Beta.BetaToolResultBlockParam[]).push(block);
          else messages.push({ role: 'user', content: [block] });
        }
      }
      const res = await client.beta.messages.create({
        model: config.model, max_tokens: req.maxTokens || 16000, system: req.system, messages,
        tools: (req.tools || []).map(t => ({ name: t.name, description: t.description, input_schema: t.schema as Anthropic.Beta.BetaTool.InputSchema })),
        ...(firstParty && /^claude-(opus|fable|sonnet)/.test(config.model) ? { output_config: { effort: 'medium' as const } } : {}),
        ...(firstParty && config.fallbacks !== false && /^claude-(opus-5|fable-5|sonnet-5-5)/.test(config.model) ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {})
      });
      const text = res.content.filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text').map(b => b.text).join('\n').trim();
      const toolCalls = res.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === 'tool_use').map(b => ({ id: b.id, name: b.name, input: b.input }));
      const stop = res.stop_reason === 'tool_use' ? 'tool_use' : res.stop_reason === 'end_turn' ? 'end' : res.stop_reason === 'max_tokens' ? 'max_tokens' : res.stop_reason === 'refusal' ? 'refusal' : res.stop_reason === 'pause_turn' ? 'pause' : 'other';
      return { text, toolCalls, stop, native: res.content, usage: { input: res.usage.input_tokens, output: res.usage.output_tokens } };
    }
  };
}

/* ---------------------------------------------------------------- OpenAI-compatible and Azure OpenAI */
interface OaiMsg { role: string; content?: string | null; tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[]; tool_call_id?: string }
function openaiClient(config: LlmConfig, secret: Record<string, string>, fetchImpl: typeof fetch): LlmClient {
  const base = (config.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const url = config.provider === 'azure'
    ? `${base}/openai/deployments/${encodeURIComponent(config.model)}/chat/completions?api-version=${encodeURIComponent(config.apiVersion || '2024-10-21')}`
    : `${base}/chat/completions`;
  const auth: Record<string, string> = config.provider === 'azure' ? { 'api-key': secret.apiKey || '' } : secret.apiKey ? { authorization: `Bearer ${secret.apiKey}` } : {};
  return {
    config,
    async chat(req) {
      const messages: OaiMsg[] = [{ role: 'system', content: req.system }];
      for (const m of req.messages) {
        if (m.role === 'user') messages.push({ role: 'user', content: m.content });
        else if (m.role === 'assistant') messages.push({ role: 'assistant', content: m.content || null, ...(m.toolCalls?.length ? { tool_calls: m.toolCalls.map(t => ({ id: t.id, type: 'function' as const, function: { name: t.name, arguments: JSON.stringify(t.input ?? {}) } })) } : {}) });
        else messages.push({ role: 'tool', tool_call_id: m.toolCallId, content: m.isError ? `ERROR: ${m.content}` : m.content });
      }
      const body: Record<string, unknown> = { model: config.model, messages, [config.maxTokensParam || 'max_tokens']: req.maxTokens || 8000 };
      if (req.tools?.length) { body.tools = req.tools.map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.schema } })); body.tool_choice = 'auto'; }
      const r = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json', ...auth, ...(config.headers || {}) }, body: JSON.stringify(body) });
      const txt = await r.text();
      if (!r.ok) throw new Error(`LLM endpoint returned ${r.status}: ${txt.slice(0, 300)}`);
      const j = JSON.parse(txt) as { choices: { message: OaiMsg; finish_reason: string }[]; usage?: { prompt_tokens: number; completion_tokens: number } };
      const ch = j.choices?.[0]; if (!ch) throw new Error('LLM endpoint returned no choices');
      const toolCalls = (ch.message.tool_calls || []).map(t => {
        let input: unknown = {};
        try { input = JSON.parse(t.function.arguments || '{}'); } catch { input = { __invalid_json: t.function.arguments }; }
        return { id: t.id, name: t.function.name, input };
      });
      const fr = ch.finish_reason;
      return { text: (ch.message.content || '').trim(), toolCalls, stop: toolCalls.length || fr === 'tool_calls' ? 'tool_use' : fr === 'stop' ? 'end' : fr === 'length' ? 'max_tokens' : fr === 'content_filter' ? 'refusal' : 'other', usage: j.usage ? { input: j.usage.prompt_tokens, output: j.usage.completion_tokens } : undefined };
    }
  };
}

/** A short round trip that proves the configuration works, including tool calling. */
export async function testClient(c: LlmClient) {
  const t0 = Date.now();
  if (c.runAgent) {
    let pinged = false;
    const { tool } = await import('./runtime.ts'), { z } = await import('zod');
    const r = await c.runAgent({ system: 'You are a connectivity check.', prompt: 'Call the ping tool with ok=true, then reply with the single word: ready.', maxTurns: 4, tools: [tool('ping', 'Connectivity check', z.object({ ok: z.boolean() }), () => { pinged = true; return 'pong'; })] });
    if (r.stop === 'error') throw new Error(r.error || 'The agent failed');
    return { ms: Date.now() - t0, toolCalling: pinged, stop: r.stop, text: r.text.slice(0, 120), costUsd: r.costUsd, auth: r.auth };
  }
  const r = await c.chat({ system: 'You are a connectivity check. Call the ping tool with ok=true, then reply with the single word: ready.', messages: [{ role: 'user', content: 'Run the check.' }], tools: [{ name: 'ping', description: 'Connectivity check', schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] } }], maxTokens: 2000 });
  return { ms: Date.now() - t0, toolCalling: r.toolCalls.some(t => t.name === 'ping'), stop: r.stop, text: r.text.slice(0, 120) };
}
