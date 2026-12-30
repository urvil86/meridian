# Meridian

Deterministic, flow-based forecasting for pharmaceuticals and vaccines. One engine evaluates every kind of
forecast — oncology patient flow, chronic prevalence models, one-time gene therapies, paediatric dose schedules,
seasonal and adult vaccines, tenders — because a forecast is data: a tree of building blocks, assumptions with
time paths, dated events and scenarios.

```
packages/engine   pure TypeScript engine (runs in the server and in the browser)
apps/server       API: auth, roles, governed edits, versions & approvals, audit, actuals, exports (SQLite),
                  agent runtime and workflows, LLM gateway, data connectors, context layer, MCP server
apps/web          React: portfolio, 9-step forecast editor, copilot, agents control tower, data, context, settings
reference/        the original demo the product was built from (used only by parity tests and the template build)
```

## Run it

Requires Node.js 22.13 or later (uses the built-in `node:sqlite`).

```bash
npm install
```

```bash
npm run build && npm start
```

Open http://localhost:8787. On first start the server creates a demo organisation, one user per role and a
portfolio built from every template. Sign in as `forecaster@meridian.local`, `brand@`, `finance@`, `lead@`,
`admin@` or `viewer@meridian.local`; the password is `meridian-demo` (set `MERIDIAN_DEMO_PASSWORD` before first
start to change it).

For development with hot reload (API on 8787, web on 5173 with a proxy):

```bash
npm run dev
```

### Configuration

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `8787` | API (and built web app) port |
| `MERIDIAN_DB` | `apps/server/data/meridian.db` | SQLite file |
| `MERIDIAN_SEED` | `true` | Seed the demo organisation on an empty database |
| `MERIDIAN_DEMO_PASSWORD` | `meridian-demo` | Password for seeded users |
| `MERIDIAN_ALLOW_SIGNUP` | `false` | Let new companies create an organisation from the sign-in page |
| `MERIDIAN_SECURE_COOKIES` | `false` | Set `true` behind HTTPS |
| `MERIDIAN_SECRET_KEY` | generated into `data/secret.key` | 32-byte key (base64 or hex) that encrypts connection and model credentials at rest. Set it explicitly in production and keep it in your secret manager |
| `MERIDIAN_DATA_DIR` | folder of the database | Where uploads and the generated key live |
| `MERIDIAN_SCHEDULER` | `true` | Run scheduled dataset refreshes |
| `ANTHROPIC_API_KEY` | – | Fallback model if an organisation has not configured one in Settings (Claude) |
| `MERIDIAN_LLM_BASE_URL`, `MERIDIAN_LLM_API_KEY` | – | Fallback OpenAI-compatible model if none is configured in Settings |
| `MERIDIAN_LLM_MODEL` | `claude-opus-5-5` | Model for the environment fallbacks |
| `MERIDIAN_CLAUDE_OAUTH_TOKEN` | – | Fallback: run agents on a Claude subscription token from `npm run claude:token` (internal testing) |

The normal way to connect a model is per organisation in **Settings → AI model**, not environment variables.

## Tests

```bash
npm test
```

- `packages/engine/test/parity.test.ts` loads the original demo, runs its four hand-coded archetype engines and
  checks the generic engine reproduces them to 1e-9 every month, in every scenario, plus tornado and Monte Carlo.
- `packages/engine/test/engine.test.ts` covers each block, events, paths, supply, actuals, analytics, determinism and validation.
- `apps/server/test/api.test.ts` covers auth, CSRF, role enforcement, optimistic concurrency, the approval
  workflow, proposals, actuals upload, analytics and exports.

## The model

A model (`packages/engine/src/types.ts`) has markets, channels, a monthly timeline (with a calendar, fiscal or
season year), **drivers** (assumptions: a value per market, a time path — flat, growth, target by date, values
by year, steps, monthly series — plus source, confidence, status, owner and an uncertainty range), a **flow**,
**events**, **scenarios**, optional **supply** and **actuals**, and valuation settings.

Flow blocks, each taking what flows in from its parent:

| Block | Does |
|---|---|
| Population | A standing population (level) or a yearly count phased over months |
| Rate / conversion | Multiplies by drivers; a factor can follow an uptake curve (S, Bass, Gompertz, fast, linear, analog points) or ramp after launch |
| Split | Branches by share; one branch can take the remainder (lines of therapy, channels, regimens) |
| On-therapy stock | Starts → patients on therapy via median duration or a survival curve |
| Backlog depletion | One-time treatment of a prevalent pool with a treatment rate, brand share, capacity cap and incident refill |
| Coverage gap | Protected stock vs a coverage ceiling, seasonal capture, ageing-in and exits, revaccination shocks |
| Dose schedule | Cohorts → doses at ages, with retention, eligibility, late dosing and schedule variants |
| Delay | Shifts the flow later |

Ends of the flow carry revenue terms (price, gross-to-net, price escalation since launch, channel). Supply
optionally adds annual capacity with pro-rata allocation, channel inventory (weeks of cover), returns and credit,
and sell-in or sell-out recognition. Actuals replace a block's output up to a boundary and re-anchor the plan
after it with a decaying actual ÷ model ratio. Every run reports reconciliation checks and a run hash: the same
inputs always give the same hash and the same numbers.

Analytics: tornado, seeded Monte Carlo (triangular), goal seek, version bridge, scenario comparison with
probability weighting.

## Governance

Roles — forecaster, brand lead, finance reviewer, forecast lead, administrator, viewer — are enforced by the
server on the diff of every save: forecasters and leads can edit everything (structure, inputs, price and gross-to-net,
locked baselines); brand leads edit events and scenarios; finance edits price and gross-to-net. Saves use optimistic concurrency. Versions are immutable snapshots that go
saved → submitted → approved (by someone other than the author) → published. Everything is audited.

## Copilot

The copilot reads the forecast only through deterministic tools (summary, assumptions, flow, block values,
sensitivity, scenarios, checks, what-if), so every number it quotes comes from the engine. It cannot change the
forecast: it creates proposals that a person with the right role accepts or rejects. Market-signal items in a
template arrive as proposals too. Without `ANTHROPIC_API_KEY`, proposals and checks still work; chat is off.

## API

All endpoints are under `/api`, use a session cookie, and require the header `x-meridian: 1` on writes.
Key ones: `POST /auth/login`, `GET /forecasts`, `POST /forecasts` (from template), `POST /forecasts/import`,
`GET|PUT /forecasts/:id`, `POST /forecasts/:id/run`, `POST /forecasts/:id/analyze` (`tornado`, `montecarlo`,
`goalseek`, `bridge`, `scenarios`), `GET|POST /forecasts/:id/versions`, `POST /forecasts/:id/versions/:vid/{submit|approve|reject|publish|restore}`,
`POST /forecasts/:id/actuals` (CSV `target,market,month,value`), `GET /forecasts/:id/export.xlsx`, `GET /forecasts/:id/audit`,
`GET /forecasts/:id/proposals`, `POST /forecasts/:id/agent`.

## Templates

`apps/server/templates/*.json` is generated by `npm run templates -w @meridian/server`: the four demo drug assets
converted to generic models, six vaccine families built from the same blocks, and a blank starter. Template
values are illustrative, from public orders of magnitude; they are not client data.

## Agentic layer

Agents do the work around the forecast — reading data, mapping it, checking it, reviewing the model, building
the company's vocabulary — and people approve what changes. The design follows four rules:

1. **Deterministic numbers.** Agents read and test the forecast only through engine tools; they never produce a number themselves.
2. **Propose, never apply.** Anything that changes data stops at an approval gate (or becomes a proposal in the forecast's review inbox) and is applied with the approver's permissions.
3. **Traceable.** Every stage, thought, tool call, rubric check and decision is a step in the run's trace (Agents → a run).
4. **Company context, not internet guesses.** Agents get the company's ontology and playbooks in every step.

### Bring your own model

Settings → AI model connects the organisation's model. Supported protocols:

| Protocol | Covers |
|---|---|
| Anthropic Messages API | Claude on the Anthropic API, or through a company gateway (set a base URL) |
| OpenAI-compatible Chat Completions | Databricks Model Serving, Amazon Bedrock's OpenAI-compatible endpoint, Snowflake Cortex, vLLM, Ollama, a company LLM gateway, OpenAI |
| Azure OpenAI | Deployments, `api-key` header, `api-version` |
| Claude subscription (internal testing) | Your own Claude Pro/Max/Team login through the Claude Agent SDK (the Claude Code harness) |

The model must support tool calling; **Test** checks it. Keys are encrypted at rest and never returned to the
browser. Extra headers (cost centre, routing) can be added. With no model connected, every workflow still runs its
deterministic steps (profiling, mapping guesses, validation, rubric checks) and says which steps it skipped. The
preset base URLs on the settings page are starting points; confirm the exact endpoint with your platform team.

### Workflows

| Workflow | Stages |
|---|---|
| **Load data** | Intake (read and profile a file or a warehouse dataset) → map columns to the forecast (reuses an approved mapping; otherwise a first guess, then the agent; ambiguity goes to a person) → validate against the plan → **approval** → variance and recommendations (proposals) → summary |
| **Review a forecast** | Rubric checks → agent review against the playbooks → proposals → summary |
| **Build context** | Profile tables or a file → propose glossary terms, aliases, column mappings and rules → **approval** (untick anything wrong) → saved |

Datasets can refresh daily, weekly or monthly; a scheduled refresh stops at its approval gate like any run.

### Messy files

Uploads (CSV, TSV, TXT, XLSX) and query results go through the same parser, which handles title rows above the
header, total rows, one column per month (unpivoted), `$1.2M`, `(1,234)`, `12%`, European decimals, `Mar-26`,
`2026M03`, `Q2 2026`, Excel serial dates, country names instead of market codes, and units declared in titles or
file names ("in 000s"). Every load is compared with the plan for the same months; a large mismatch is flagged at
the approval gate as a likely wrong block, unit or scale.

### Data connectors

Data → Add connection. Credentials are encrypted at rest; queries are a single read-only `SELECT`, and run in a
read-only transaction where the database supports it. Use a read-only service account all the same.

| Source | How |
|---|---|
| Databricks SQL | SQL Statement Execution API on a SQL warehouse (token) |
| Snowflake | SQL API v2 (programmatic access token, OAuth token, or key-pair JWT) |
| Google BigQuery | REST API with a service account |
| PostgreSQL / Redshift / Aurora | `pg` driver |
| SQL Server / Azure SQL / Synapse / Fabric | `mssql` driver |
| SQLite file | Read-only, for extracts and testing |
| CSV / Excel URL | SharePoint export, S3 pre-signed URL, data portal |

Tested here: the SQLite connector end to end, and the Databricks and Snowflake request shapes against mocked
endpoints. The Databricks, Snowflake, BigQuery, Postgres and SQL Server connectors follow those services'
documented APIs but have not yet been run against live accounts; verify each one in your environment with
**Test** before relying on it.

### Context layer and playbooks

Context → Ontology holds **glossary terms** (DNA = Director of National Accounts), **aliases** (USA, United States →
US), **data mappings** (`SALES.FACT_SHIP.QTY` → administered doses) and **rules**, at enterprise, domain (therapy
area) or project (forecast) level; the narrower level wins. Agents read approved items only; "Build from a source"
proposes new ones for approval, and approved load runs remember new market names. Context → Playbooks holds the
company's SOPs (refresh procedure, sourcing standard, review rubric, vaccine conventions); each is loaded into the
workflows it names and listed to agents everywhere else.

### MCP server

`POST /mcp` (Streamable HTTP, JSON responses) exposes Meridian's tools to any MCP client — Claude Desktop,
Copilot Studio, your own agents — with a personal API token from Settings (`Authorization: Bearer mrd_…`).
Tools act as the token's user: list forecasts, summaries, assumptions, flow, block values, actuals vs plan,
sensitivity, scenarios, checks, what-if, propose changes, start workflows and read runs.

### Testing on your own Claude subscription

For internal testing before an API key or company model is connected, agents can run on your personal Claude
subscription through the Claude Agent SDK:

```bash
npm run claude:token
```

Sign in with your Claude account in the browser, then paste the printed token into **Settings → AI model →
Claude subscription (internal testing)**, Save and Test (or set `MERIDIAN_CLAUDE_OAUTH_TOKEN` before starting the
server). The harness runs with every built-in tool switched off (no shell, files or web), no `~/.claude` settings,
and only your token in its environment; the agent can only use Meridian's tools, and changes still need approval.
A subscription belongs to one person: use it to test Meridian yourself, and switch to the Anthropic API or the
company model for anything colleagues use. The other providers stay configured on the same page.
