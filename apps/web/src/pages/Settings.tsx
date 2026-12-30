import { useEffect, useState } from 'react';
import { api } from '../api';
import { Header, useSession } from '../App';
import { PageHead, Pill, toast } from '../components/ui';
import { when } from '../format';

interface LlmCfg { provider: 'anthropic' | 'openai' | 'azure' | 'claude-subscription' | 'none'; model: string; baseUrl?: string; apiVersion?: string; headers?: Record<string, string>; maxTokensParam?: 'max_tokens' | 'max_completion_tokens'; fallbacks?: boolean; label?: string }
const PRESETS: { id: string; name: string; cfg: Partial<LlmCfg>; note: string }[] = [
  { id: 'sub', name: 'Claude subscription (internal testing)', cfg: { provider: 'claude-subscription', model: '', baseUrl: '' }, note: 'Your own Claude Pro/Max/Team login through the Claude Agent SDK. For testing by you only.' },
  { id: 'anthropic', name: 'Anthropic Claude', cfg: { provider: 'anthropic', model: 'claude-opus-5-5', baseUrl: '' }, note: 'Claude on the Anthropic API, or through your gateway (set a base URL).' },
  { id: 'azure', name: 'Azure OpenAI', cfg: { provider: 'azure', model: '', baseUrl: 'https://YOUR-RESOURCE.openai.azure.com', apiVersion: '2024-10-21' }, note: 'Model is your deployment name.' },
  { id: 'databricks', name: 'Databricks Model Serving', cfg: { provider: 'openai', model: '', baseUrl: 'https://YOUR-WORKSPACE.cloud.databricks.com/serving-endpoints' }, note: 'Model is the serving endpoint name; key is a Databricks token.' },
  { id: 'bedrock', name: 'Amazon Bedrock', cfg: { provider: 'openai', model: '', baseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1' }, note: 'Bedrock’s OpenAI-compatible endpoint with a Bedrock API key.' },
  { id: 'snowflake', name: 'Snowflake Cortex', cfg: { provider: 'openai', model: '', baseUrl: 'https://YOUR-ACCOUNT.snowflakecomputing.com/api/v2/cortex/v1' }, note: 'Cortex’s OpenAI-compatible API with a programmatic access token.' },
  { id: 'openai', name: 'Other OpenAI-compatible', cfg: { provider: 'openai', model: '', baseUrl: '' }, note: 'Company LLM gateway, vLLM, Ollama, OpenAI or any Chat Completions endpoint with tool calling.' }
];

export default function Settings() {
  const { can, me } = useSession();
  const [cfg, setCfg] = useState<LlmCfg | null>(null), [hint, setHint] = useState<Record<string, string>>({}), [key, setKey] = useState(''), [hdrs, setHdrs] = useState('');
  const [test, setTest] = useState<string | null>(null), [busy, setBusy] = useState(false);
  const [tokens, setTokens] = useState<{ id: string; name: string; created_at: string; last_used_at: string | null }[]>([]), [tname, setTname] = useState(''), [newTok, setNewTok] = useState('');
  const load = () => { api.get<{ config: LlmCfg; secret: Record<string, string> }>('/ai/settings').then(s => { setCfg(s.config); setHint(s.secret); setHdrs(Object.entries(s.config.headers || {}).map(([k, v]) => `${k}: ${v}`).join('\n')); }); api.get<typeof tokens>('/tokens').then(setTokens); };
  useEffect(load, []);
  if (!cfg) return <div className="app"><Header crumb="Settings" /><div className="empty">Loading…</div></div>;
  const ro = !can('ai');
  const body = () => ({ ...cfg, headers: Object.fromEntries(hdrs.split('\n').map(l => l.split(':')).filter(p => p.length >= 2 && p[0].trim()).map(([k, ...v]) => [k.trim(), v.join(':').trim()])), ...(cfg.provider === 'claude-subscription' ? { oauthToken: key || undefined, baseUrl: '' } : { apiKey: key || undefined }) });
  const save = async () => { setBusy(true); try { await api.put('/ai/settings', body()); setKey(''); toast('Saved'); load(); } catch (e) { toast((e as Error).message, true); } finally { setBusy(false); } };
  const runTest = async () => { setBusy(true); setTest('Testing…'); try { const r = await api.post<{ ok: boolean; ms?: number; toolCalling?: boolean; error?: string; costUsd?: number | null; auth?: string }>('/ai/test', body());
    const billing = r.auth === 'subscription' ? ' · signed in with your Claude subscription (no API key used)' + (r.costUsd != null ? `; ≈$${r.costUsd.toFixed(4)} is what this would cost at API prices, not a charge — it counts toward your plan’s usage limits` : '')
      : r.auth ? ` · WARNING: used an API key (${r.auth}), not your subscription` + (r.costUsd != null ? `; about $${r.costUsd.toFixed(4)}` : '')
      : r.costUsd != null ? ` · about $${r.costUsd.toFixed(4)} of usage` : '';
    setTest(r.ok ? `Connected in ${r.ms} ms · tool calling ${r.toolCalling ? 'works' : 'did NOT work (agents need it)'}${billing}` : `Failed: ${r.error}`); } catch (e) { setTest((e as Error).message); } finally { setBusy(false); } };
  const mcpUrl = `${location.origin}/mcp`;
  return <div className="app"><Header crumb="Settings" />
    <main>
      <PageHead title="Settings" lede="Connect the company's own model, and create tokens so other agents and tools can use Meridian." />
      <div className="grid g2" style={{ alignItems: 'start' }}>
        <div className="card stack gap16"><div><h2>AI model</h2><p className="small muted">Agents, including the forecast Agent, run on this model. Keys are encrypted at rest and never shown again. Any model with tool calling works; data sent to it is the forecast context needed for each step.</p></div>
          {ro && <div className="banner">Only an administrator can change the model.</div>}
          <fieldset disabled={ro} style={{ border: 0, padding: 0, margin: 0 }} className="stack gap16">
            <div className="grid g3">{PRESETS.map(p => <button key={p.id} className="card" style={{ padding: 10, textAlign: 'left', cursor: 'pointer' }} title={p.note} onClick={() => setCfg({ ...cfg, ...p.cfg, label: p.name } as LlmCfg)}><b className="small">{p.name}</b><div className="tiny muted">{p.note}</div></button>)}</div>
            <div className="grid g2">
              <label className="f">Protocol<select className="inp" value={cfg.provider} onChange={e => setCfg({ ...cfg, provider: e.target.value as LlmCfg['provider'] })}><option value="none">None (deterministic steps only)</option><option value="anthropic">Anthropic Messages API</option><option value="openai">OpenAI-compatible Chat Completions</option><option value="azure">Azure OpenAI</option><option value="claude-subscription">Claude subscription via Agent SDK (internal testing)</option></select></label>
              <label className="f">{cfg.provider === 'azure' ? 'Deployment name' : 'Model'}<input className="inp" value={cfg.model} placeholder={cfg.provider === 'claude-subscription' ? 'blank = your plan’s default, or e.g. claude-opus-5-5' : ''} onChange={e => setCfg({ ...cfg, model: e.target.value })} /></label>
              {cfg.provider === 'claude-subscription' ? <div className="banner" style={{ gridColumn: 'span 2' }}>
                <b>Runs agents on your own Claude subscription</b> through the Claude Agent SDK, with every built-in tool (shell, files, web) switched off: the agent can only use Meridian's tools, and changes still need approval.
                <ol className="small" style={{ margin: '8px 0 0', paddingLeft: 18 }}><li>In a terminal in the Meridian folder run <span className="mono">npm run claude:token</span> and sign in with your Claude account in the browser.</li><li>Paste the token it prints below, Save, then Test.</li></ol>
                <div className="tiny mt8">A subscription belongs to one person: use this to test Meridian yourself. For anything colleagues use, switch to the Anthropic API or the company model; the other options stay configured here.</div></div> : <>
              <label className="f" style={{ gridColumn: 'span 2' }}>Base URL {cfg.provider === 'anthropic' ? '(blank for api.anthropic.com)' : ''}<input className="inp" value={cfg.baseUrl || ''} onChange={e => setCfg({ ...cfg, baseUrl: e.target.value })} /></label>
              {cfg.provider === 'azure' && <label className="f">API version<input className="inp" value={cfg.apiVersion || ''} onChange={e => setCfg({ ...cfg, apiVersion: e.target.value })} /></label>}
              {cfg.provider === 'openai' && <label className="f">Token limit parameter<select className="inp" value={cfg.maxTokensParam || 'max_tokens'} onChange={e => setCfg({ ...cfg, maxTokensParam: e.target.value as 'max_tokens' })}><option value="max_tokens">max_tokens</option><option value="max_completion_tokens">max_completion_tokens (newer OpenAI models)</option></select></label>}
              </>}
              {cfg.provider === 'claude-subscription'
                ? <label className="f">Subscription token (from npm run claude:token) {hint.oauthToken ? <span className="tiny muted">saved {hint.oauthToken}; blank keeps it</span> : null}<input className="inp" type="password" autoComplete="off" value={key} onChange={e => setKey(e.target.value)} placeholder="sk-ant-oat01-…" /></label>
                : <label className="f">API key {hint.apiKey ? <span className="tiny muted">saved {hint.apiKey}; blank keeps it</span> : null}<input className="inp" type="password" autoComplete="off" value={key} onChange={e => setKey(e.target.value)} /></label>}
              <label className="f">Display name<input className="inp" value={cfg.label || ''} onChange={e => setCfg({ ...cfg, label: e.target.value })} /></label>
              {cfg.provider !== 'claude-subscription' && <label className="f" style={{ gridColumn: 'span 2' }}>Extra headers (one per line, Name: value)<textarea className="inp mono" rows={2} value={hdrs} onChange={e => setHdrs(e.target.value)} placeholder="x-cost-centre: forecasting" /></label>}
            </div>
            <div className="row"><button className="btn" disabled={busy || cfg.provider === 'none'} onClick={runTest}>Test</button><button className="btn pri" disabled={busy} onClick={save}>Save</button>{test && <span className="small">{test}</span>}</div>
          </fieldset>
        </div>
        <div className="stack gap16">
          <div className="card stack"><h2>API tokens</h2><p className="small muted">A token acts as you ({me.roleName}): the same permissions, proposals and audit trail apply.</p>
            {newTok && <div className="banner">Copy this token now; it is not shown again:<div className="mono mt8" style={{ wordBreak: 'break-all' }}>{newTok}</div></div>}
            <div className="row"><input className="inp" placeholder="Token name, e.g. Claude Desktop" value={tname} onChange={e => setTname(e.target.value)} /><button className="btn pri" disabled={!tname} onClick={async () => { const r = await api.post<{ token: string }>('/tokens', { name: tname }); setNewTok(r.token); setTname(''); load(); }}>Create</button></div>
            {tokens.map(t => <div key={t.id} className="row between small"><span><b>{t.name}</b> <span className="tiny muted">created {when(t.created_at)}{t.last_used_at ? ` · used ${when(t.last_used_at)}` : ' · never used'}</span></span><button className="btn sm ghost danger" onClick={async () => { await api.post(`/tokens/${t.id}/revoke`); load(); }}>Revoke</button></div>)}
          </div>
          <div className="card stack"><h2>MCP server</h2><p className="small muted">Point any MCP client (Claude Desktop, Copilot Studio, your own agents) at Meridian to read forecasts, run what-ifs, propose changes and start workflows.</p>
            <div className="row"><Pill tone="info">Streamable HTTP</Pill><span className="mono small">{mcpUrl}</span></div>
            <pre className="tiny mono" style={{ background: 'var(--surface-2)', padding: 10, borderRadius: 8, margin: 0, whiteSpace: 'pre-wrap' }}>{`{\n  "mcpServers": {\n    "meridian": {\n      "type": "http",\n      "url": "${mcpUrl}",\n      "headers": { "Authorization": "Bearer mrd_…" }\n    }\n  }\n}`}</pre>
          </div>
        </div>
      </div>
    </main>
  </div>;
}
