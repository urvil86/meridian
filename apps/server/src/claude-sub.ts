/* Claude subscription provider — for internal testing only.
 *
 * Runs Meridian agents through the Claude Agent SDK (the Claude Code harness) authenticated with a person's own
 * Claude subscription: an OAuth token from `claude setup-token`, or this machine's `claude` login. Meridian's tools
 * are served to the harness from an in-process MCP server; every built-in tool (shell, files, web) is switched off,
 * so the agent can only read the forecast through Meridian and propose changes, exactly as on the other providers.
 *
 * A subscription belongs to one person. Use it to test Meridian yourself; for anything other people use, connect
 * the Anthropic API or the company's model under Settings → AI model. */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { LlmConfig } from './llm.ts';
import type { AgentTool } from './runtime.ts';

export interface SubAgentRequest {
  system: string;
  prompt: string;
  tools: AgentTool[];
  maxTurns?: number;
  /** called for each thought (assistant text) as it arrives */
  onThought?: (text: string) => void;
  /** stops the run (the person pressed Stop or closed the panel) */
  signal?: AbortSignal;
}
export interface SubAgentResult { text: string; turns: number; costUsd: number | null; stop: 'end' | 'max_turns' | 'error'; error?: string; /** "subscription" when the harness used no API key (the OAuth token), else the key source it reported */ auth?: string }

/** A clean environment: the subprocess must use the person's subscription, never an inherited API key or host session. */
function cleanEnv(secret: Record<string, string>): Record<string, string> {
  const keep = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG', 'LC_ALL', 'TZ'];
  const env: Record<string, string> = {};
  for (const k of keep) if (process.env[k]) env[k] = process.env[k]!;
  if (secret.oauthToken) env.CLAUDE_CODE_OAUTH_TOKEN = secret.oauthToken;
  env.CLAUDE_AGENT_SDK_CLIENT_APP = 'meridian/1.0';
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
  return env;
}

export async function runSubscriptionAgent(config: LlmConfig, secret: Record<string, string>, req: SubAgentRequest): Promise<SubAgentResult> {
  const { query, tool, createSdkMcpServer } = await import('@anthropic-ai/claude-agent-sdk');
  const sdkTools = req.tools.map(t => {
    const shape = t.schema instanceof z.ZodObject ? (t.schema as z.ZodObject).shape : { input: t.schema };
    return tool(t.def.name, t.def.description, shape as z.ZodRawShape, async (args: Record<string, unknown>) => {
      const input = t.schema instanceof z.ZodObject ? args : args.input;
      const p = t.schema.safeParse(input);
      if (!p.success) return { content: [{ type: 'text' as const, text: `Invalid input: ${p.error.message}` }], isError: true };
      try { const v = await t.run(p.data as never); return { content: [{ type: 'text' as const, text: typeof v === 'string' ? v : JSON.stringify(v) }] }; }
      catch (e) { return { content: [{ type: 'text' as const, text: (e as Error).message }], isError: true }; }
    });
  });
  const server = createSdkMcpServer({ name: 'meridian', version: '1.0.0', tools: sdkTools as never });
  async function* prompt() { yield { type: 'user' as const, message: { role: 'user' as const, content: req.prompt }, parent_tool_use_id: null }; }
  let text = '', turns = 0, costUsd: number | null = null, stop: SubAgentResult['stop'] = 'end', error: string | undefined, auth: string | undefined;
  const abortController = new AbortController();
  if (req.signal) { if (req.signal.aborted) abortController.abort(); else req.signal.addEventListener('abort', () => abortController.abort(), { once: true }); }
  try {
    const q = query({
      prompt: prompt() as never,
      options: {
        systemPrompt: req.system,
        ...(config.model ? { model: config.model } : {}),
        mcpServers: { meridian: server },
        tools: [],                                                    // no shell, file or web tools
        allowedTools: req.tools.map(t => `mcp__meridian__${t.def.name}`),
        permissionMode: 'dontAsk',                                    // anything not allowed above is refused
        settingSources: [],                                           // ignore ~/.claude settings, hooks and CLAUDE.md
        persistSession: false,
        abortController,
        maxTurns: req.maxTurns ?? 16,
        cwd: mkdtempSync(join(tmpdir(), 'meridian-agent-')),
        env: cleanEnv(secret)
      }
    });
    for await (const m of q as AsyncIterable<any>) {
      if (m.type === 'system' && m.subtype === 'init') auth = m.apiKeySource === 'none' ? 'subscription' : String(m.apiKeySource);
      else       if (m.type === 'assistant') {
        const t = (m.message?.content || []).filter((b: { type: string }) => b.type === 'text').map((b: { text: string }) => b.text).join('\n').trim();
        if (t) { text = t; req.onThought?.(t); }
      } else if (m.type === 'result') {
        turns = m.num_turns ?? 0; costUsd = m.total_cost_usd ?? null;
        if (m.subtype === 'success') text = (m.result || text || '').trim();
        else { stop = m.subtype === 'error_max_turns' ? 'max_turns' : 'error'; error = (m.errors || []).join('; ') || m.subtype; }
      }
    }
  } catch (e) {
    if (abortController.signal.aborted) return { text, turns, costUsd, auth, stop: 'error', error: 'Stopped' };
    const msg = (e as Error).message || String(e);
    return { text, turns, costUsd, auth, stop: 'error', error: /log ?in|auth|credential|401|oauth/i.test(msg) ? `Claude subscription sign-in failed: ${msg.slice(0, 300)}. Run \`claude setup-token\` and paste the token in Settings → AI model.` : msg.slice(0, 400) };
  }
  return { text, turns, costUsd, stop, error, auth };
}
