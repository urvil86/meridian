/* Data connectors. Every source answers the same four questions — can I connect, what tables are there, what
 * columns does a table have, what does a (read-only) query return — so agents and the UI treat Databricks,
 * Snowflake, BigQuery, Postgres/Redshift, SQL Server/Synapse, a SQLite file or a CSV URL the same way.
 * Warehouses with REST SQL APIs (Databricks, Snowflake, BigQuery) need no drivers. Use read-only service accounts;
 * the SQL guard below is defence in depth, not a substitute. */
import { createHash, createPrivateKey, createPublicKey, createSign } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { parseFlatFile } from './ingest.ts';

export interface QueryResult { columns: string[]; rows: unknown[][]; truncated: boolean; ms: number }
export interface TableRef { schema: string; name: string; type: string }
export interface Connector {
  test(): Promise<string>;
  tables(): Promise<TableRef[]>;
  describe(table: string): Promise<{ name: string; type: string }[]>;
  query(sql: string, limit?: number): Promise<QueryResult>;
}
export type Kind = 'databricks' | 'snowflake' | 'bigquery' | 'postgres' | 'sqlserver' | 'sqlite' | 'csv_url';

/** Fields per connector: non-secret settings and secrets (secrets are encrypted at rest). */
export const KINDS: Record<Kind, { name: string; note: string; fields: { key: string; label: string; secret?: boolean; optional?: boolean; placeholder?: string; type?: 'select'; options?: string[] }[] }> = {
  databricks: { name: 'Databricks SQL', note: 'SQL Statement Execution API on a SQL warehouse. Use a personal access token or service-principal token with SELECT on the catalog.', fields: [
    { key: 'host', label: 'Workspace URL', placeholder: 'https://adb-123.azuredatabricks.net' }, { key: 'warehouseId', label: 'SQL warehouse id' },
    { key: 'catalog', label: 'Catalog', optional: true }, { key: 'schema', label: 'Schema', optional: true }, { key: 'token', label: 'Access token', secret: true }] },
  snowflake: { name: 'Snowflake', note: 'Snowflake SQL API. Authenticate with a programmatic access token, an OAuth token, or key-pair (private key, PKCS#8 PEM).', fields: [
    { key: 'account', label: 'Account identifier', placeholder: 'myorg-myaccount' }, { key: 'user', label: 'User (key-pair only)', optional: true },
    { key: 'warehouse', label: 'Warehouse' }, { key: 'database', label: 'Database' }, { key: 'schema', label: 'Schema', optional: true }, { key: 'role', label: 'Role', optional: true },
    { key: 'authType', label: 'Authentication', type: 'select', options: ['pat', 'oauth', 'keypair'] }, { key: 'token', label: 'Token (PAT or OAuth)', secret: true, optional: true },
    { key: 'privateKey', label: 'Private key (key-pair)', secret: true, optional: true }] },
  bigquery: { name: 'Google BigQuery', note: 'BigQuery REST API with a service account (BigQuery Data Viewer + Job User).', fields: [
    { key: 'projectId', label: 'Project id' }, { key: 'dataset', label: 'Dataset', optional: true }, { key: 'location', label: 'Location', optional: true, placeholder: 'US' },
    { key: 'serviceAccountJson', label: 'Service account key (JSON)', secret: true }] },
  postgres: { name: 'PostgreSQL / Redshift', note: 'Also Amazon Redshift, Aurora, Azure Database for PostgreSQL. Queries run inside a READ ONLY transaction.', fields: [
    { key: 'host', label: 'Host' }, { key: 'port', label: 'Port', optional: true, placeholder: '5432' }, { key: 'database', label: 'Database' }, { key: 'user', label: 'User' },
    { key: 'ssl', label: 'SSL', type: 'select', options: ['require', 'disable'] }, { key: 'password', label: 'Password', secret: true }] },
  sqlserver: { name: 'SQL Server / Synapse / Fabric', note: 'Microsoft SQL Server, Azure SQL, Azure Synapse and Fabric SQL endpoints.', fields: [
    { key: 'server', label: 'Server' }, { key: 'port', label: 'Port', optional: true, placeholder: '1433' }, { key: 'database', label: 'Database' }, { key: 'user', label: 'User' },
    { key: 'password', label: 'Password', secret: true }] },
  sqlite: { name: 'SQLite file', note: 'A SQLite database file on the server, opened read-only. Useful for extracts and testing.', fields: [{ key: 'path', label: 'File path on the server' }] },
  csv_url: { name: 'CSV / Excel URL', note: 'A file published at a URL (SharePoint export, S3 pre-signed URL, data portal). Parsed like an upload; query it with SELECT * FROM data.', fields: [
    { key: 'url', label: 'URL' }, { key: 'authHeader', label: 'Authorization header', secret: true, optional: true }] }
};

/* ---------------------------------------------------------------- read-only guard */
const FORBIDDEN = /\b(into|insert|update|delete|merge|upsert|drop|alter|create|replace|truncate|grant|revoke|call|exec|execute|copy|put|get|remove|unload|attach|detach|pragma|vacuum|use|set|begin|commit|rollback|lock)\b/i;
export function readOnlySql(sql: string): string {
  const stripped = sql.replace(/--[^\n]*/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ');
  const noStrings = stripped.replace(/'(?:[^']|'')*'/g, "''").replace(/"(?:[^"]|"")*"/g, '""').replace(/`[^`]*`/g, '``');
  const body = noStrings.trim().replace(/;\s*$/, '');
  if (!body) throw new Error('Empty query');
  if (body.includes(';')) throw new Error('Only one statement is allowed');
  if (!/^(select|with)\b/i.test(body)) throw new Error('Only SELECT queries are allowed');
  const bad = body.match(FORBIDDEN);
  if (bad) throw new Error(`"${bad[0]}" is not allowed in a read-only query`);
  return stripped.trim().replace(/;\s*$/, '');
}
const limited = (sql: string, n: number, dialect: 'std' | 'mssql' = 'std') => dialect === 'mssql' ? `SELECT TOP ${n} * FROM (${sql}) AS q` : `SELECT * FROM (${sql}) AS q LIMIT ${n}`;
const MAX = 50_000;

/* ---------------------------------------------------------------- helpers */
const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
function jwtRS256(payload: Record<string, unknown>, pem: string) {
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' })), body = b64url(JSON.stringify(payload));
  const s = createSign('RSA-SHA256'); s.update(`${head}.${body}`);
  return `${head}.${body}.${b64url(s.sign(pem))}`;
}
async function jsonFetch(f: typeof fetch, url: string, init: RequestInit) {
  const r = await f(url, init); const t = await r.text();
  let j: unknown = null; try { j = t ? JSON.parse(t) : null; } catch { /* not JSON */ }
  if (!r.ok) throw new Error(`${r.status} ${((j as { message?: string; error?: { message?: string } })?.message || (j as { error?: { message?: string } })?.error?.message || t).toString().slice(0, 300)}`);
  return j as Record<string, unknown>;
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/* ---------------------------------------------------------------- factory */
export function connect(kind: Kind, cfg: Record<string, string>, sec: Record<string, string>, f: typeof fetch = fetch): Connector {
  switch (kind) {
    case 'databricks': return databricks(cfg, sec, f);
    case 'snowflake': return snowflake(cfg, sec, f);
    case 'bigquery': return bigquery(cfg, sec, f);
    case 'postgres': return postgres(cfg, sec);
    case 'sqlserver': return sqlserver(cfg, sec);
    case 'sqlite': return sqlite(cfg);
    case 'csv_url': return csvUrl(cfg, sec, f);
  }
  throw new Error(`Unknown connector "${kind}"`);
}

/* ---------------------------------------------------------------- Databricks */
function databricks(cfg: Record<string, string>, sec: Record<string, string>, f: typeof fetch): Connector {
  const host = (cfg.host || '').replace(/\/+$/, ''), H = { authorization: `Bearer ${sec.token}`, 'content-type': 'application/json' };
  const exec = async (statement: string): Promise<QueryResult> => {
    const t0 = Date.now();
    let j = await jsonFetch(f, `${host}/api/2.0/sql/statements/`, { method: 'POST', headers: H, body: JSON.stringify({ statement, warehouse_id: cfg.warehouseId, catalog: cfg.catalog || undefined, schema: cfg.schema || undefined, wait_timeout: '30s', on_wait_timeout: 'CONTINUE', format: 'JSON_ARRAY', disposition: 'INLINE' }) }) as Record<string, any>;
    for (let i = 0; i < 60 && ['PENDING', 'RUNNING'].includes(j.status?.state); i++) { await sleep(1000); j = await jsonFetch(f, `${host}/api/2.0/sql/statements/${j.statement_id}`, { headers: H }) as Record<string, any>; }
    if (j.status?.state !== 'SUCCEEDED') throw new Error(`Databricks: ${j.status?.error?.message || j.status?.state}`);
    const cols = (j.manifest?.schema?.columns || []).map((c: { name: string }) => c.name);
    const rows = [...(j.result?.data_array || [])];
    // further result chunks
    let next = j.result?.next_chunk_internal_link as string | undefined;
    while (next && rows.length < MAX) { const c = await jsonFetch(f, host + next, { headers: H }) as Record<string, any>; rows.push(...(c.data_array || [])); next = c.next_chunk_internal_link; }
    return { columns: cols, rows, truncated: !!j.manifest?.truncated, ms: Date.now() - t0 };
  };
  return {
    test: async () => { await exec('SELECT 1 AS ok'); return `Connected to ${host}`; },
    tables: async () => {
      const where = cfg.schema ? `WHERE table_schema = '${cfg.schema.replace(/'/g, "''")}'` : `WHERE table_schema <> 'information_schema'`;
      const r = await exec(`SELECT table_schema, table_name, table_type FROM ${cfg.catalog ? cfg.catalog + '.' : ''}information_schema.tables ${where} ORDER BY 1, 2 LIMIT 2000`);
      return r.rows.map(x => ({ schema: String(x[0]), name: String(x[1]), type: String(x[2]) }));
    },
    describe: async table => (await exec(`DESCRIBE TABLE ${table}`)).rows.filter(x => x[0] && !String(x[0]).startsWith('#')).map(x => ({ name: String(x[0]), type: String(x[1]) })),
    query: async (sql, n = 1000) => exec(limited(readOnlySql(sql), Math.min(n, MAX)))
  };
}

/* ---------------------------------------------------------------- Snowflake */
function snowflake(cfg: Record<string, string>, sec: Record<string, string>, f: typeof fetch): Connector {
  const acct = (cfg.account || '').trim(), base = `https://${acct.toLowerCase()}.snowflakecomputing.com/api/v2/statements`;
  const auth = (): Record<string, string> => {
    if (cfg.authType === 'keypair') {
      const key = createPrivateKey(sec.privateKey), pub = createPublicKey(key).export({ type: 'spki', format: 'der' });
      const fp = 'SHA256:' + createHash('sha256').update(pub).digest('base64');
      const A = acct.toUpperCase().replace(/\./g, '-'), U = (cfg.user || '').toUpperCase(), now = Math.floor(Date.now() / 1000);
      const token = jwtRS256({ iss: `${A}.${U}.${fp}`, sub: `${A}.${U}`, iat: now, exp: now + 3540 }, key.export({ type: 'pkcs8', format: 'pem' }).toString());
      return { authorization: `Bearer ${token}`, 'x-snowflake-authorization-token-type': 'KEYPAIR_JWT' };
    }
    return { authorization: `Bearer ${sec.token}`, 'x-snowflake-authorization-token-type': cfg.authType === 'oauth' ? 'OAUTH' : 'PROGRAMMATIC_ACCESS_TOKEN' };
  };
  const exec = async (statement: string): Promise<QueryResult> => {
    const t0 = Date.now(), H = { ...auth(), 'content-type': 'application/json', accept: 'application/json', 'user-agent': 'Meridian/1.0' };
    let j = await jsonFetch(f, base, { method: 'POST', headers: H, body: JSON.stringify({ statement, timeout: 120, warehouse: cfg.warehouse, database: cfg.database, schema: cfg.schema || undefined, role: cfg.role || undefined }) }) as Record<string, any>;
    for (let i = 0; i < 120 && !j.resultSetMetaData && j.statementHandle; i++) { await sleep(1000); j = await jsonFetch(f, `${base}/${j.statementHandle}`, { headers: H }) as Record<string, any>; }
    if (!j.resultSetMetaData) throw new Error(`Snowflake: ${j.message || 'no result'}`);
    const cols = (j.resultSetMetaData.rowType || []).map((c: { name: string }) => c.name);
    const rows = [...(j.data || [])];
    const parts = (j.resultSetMetaData.partitionInfo || []).length;
    for (let p = 1; p < parts && rows.length < MAX; p++) { const c = await jsonFetch(f, `${base}/${j.statementHandle}?partition=${p}`, { headers: H }) as Record<string, any>; rows.push(...(c.data || [])); }
    return { columns: cols, rows, truncated: rows.length >= MAX, ms: Date.now() - t0 };
  };
  return {
    test: async () => { await exec('SELECT 1 AS OK'); return `Connected to ${acct}`; },
    tables: async () => (await exec(`SELECT table_schema, table_name, table_type FROM ${cfg.database}.information_schema.tables WHERE table_schema <> 'INFORMATION_SCHEMA'${cfg.schema ? ` AND table_schema = '${cfg.schema.toUpperCase().replace(/'/g, "''")}'` : ''} ORDER BY 1, 2 LIMIT 2000`)).rows.map(x => ({ schema: String(x[0]), name: String(x[1]), type: String(x[2]) })),
    describe: async table => (await exec(`DESCRIBE TABLE ${table}`)).rows.map(x => ({ name: String(x[0]), type: String(x[1]) })),
    query: async (sql, n = 1000) => exec(limited(readOnlySql(sql), Math.min(n, MAX)))
  };
}

/* ---------------------------------------------------------------- BigQuery */
function bigquery(cfg: Record<string, string>, sec: Record<string, string>, f: typeof fetch): Connector {
  let tok: { v: string; exp: number } | null = null;
  const token = async () => {
    if (tok && tok.exp > Date.now() + 60_000) return tok.v;
    const sa = JSON.parse(sec.serviceAccountJson || '{}') as { client_email: string; private_key: string; token_uri?: string };
    const now = Math.floor(Date.now() / 1000), uri = sa.token_uri || 'https://oauth2.googleapis.com/token';
    const assertion = jwtRS256({ iss: sa.client_email, scope: 'https://www.googleapis.com/auth/bigquery', aud: uri, iat: now, exp: now + 3600 }, sa.private_key);
    const j = await jsonFetch(f, uri, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString() }) as { access_token: string; expires_in: number };
    tok = { v: j.access_token, exp: Date.now() + j.expires_in * 1000 };
    return tok.v;
  };
  const exec = async (query: string, maxResults = 10_000): Promise<QueryResult> => {
    const t0 = Date.now(), H = { authorization: `Bearer ${await token()}`, 'content-type': 'application/json' };
    let j = await jsonFetch(f, `https://bigquery.googleapis.com/bigquery/v2/projects/${cfg.projectId}/queries`, { method: 'POST', headers: H, body: JSON.stringify({ query, useLegacySql: false, maxResults, timeoutMs: 30_000, location: cfg.location || undefined }) }) as Record<string, any>;
    for (let i = 0; i < 60 && !j.jobComplete; i++) { await sleep(1000); j = await jsonFetch(f, `https://bigquery.googleapis.com/bigquery/v2/projects/${cfg.projectId}/queries/${j.jobReference.jobId}?maxResults=${maxResults}${cfg.location ? '&location=' + cfg.location : ''}`, { headers: H }) as Record<string, any>; }
    const cols = (j.schema?.fields || []).map((x: { name: string }) => x.name);
    return { columns: cols, rows: (j.rows || []).map((r: { f: { v: unknown }[] }) => r.f.map(c => c.v)), truncated: !!j.pageToken, ms: Date.now() - t0 };
  };
  return {
    test: async () => { await exec('SELECT 1 AS ok'); return `Connected to project ${cfg.projectId}`; },
    tables: async () => {
      if (!cfg.dataset) throw new Error('Set a dataset to browse tables');
      return (await exec(`SELECT table_schema, table_name, table_type FROM \`${cfg.projectId}.${cfg.dataset}.INFORMATION_SCHEMA.TABLES\` ORDER BY 2`)).rows.map(x => ({ schema: String(x[0]), name: String(x[1]), type: String(x[2]) }));
    },
    describe: async table => {
      const [ds, t] = table.includes('.') ? table.split('.').slice(-2) : [cfg.dataset, table];
      return (await exec(`SELECT column_name, data_type FROM \`${cfg.projectId}.${ds}.INFORMATION_SCHEMA.COLUMNS\` WHERE table_name = '${String(t).replace(/'/g, "\\'")}' ORDER BY ordinal_position`)).rows.map(x => ({ name: String(x[0]), type: String(x[1]) }));
    },
    query: async (sql, n = 1000) => exec(limited(readOnlySql(sql), Math.min(n, MAX)), Math.min(n, MAX))
  };
}

/* ---------------------------------------------------------------- Postgres / Redshift */
function postgres(cfg: Record<string, string>, sec: Record<string, string>): Connector {
  const run = async (sql: string): Promise<QueryResult> => {
    const { default: pg } = await import('pg');
    const c = new pg.Client({ host: cfg.host, port: Number(cfg.port || 5432), database: cfg.database, user: cfg.user, password: sec.password, ssl: cfg.ssl === 'disable' ? false : { rejectUnauthorized: false }, statement_timeout: 120_000, connectionTimeoutMillis: 15_000 });
    const t0 = Date.now();
    await c.connect();
    try {
      await c.query('BEGIN READ ONLY');
      const r = await c.query({ text: sql, rowMode: 'array' });
      await c.query('ROLLBACK');
      return { columns: r.fields.map(x => x.name), rows: r.rows as unknown[][], truncated: false, ms: Date.now() - t0 };
    } finally { await c.end().catch(() => {}); }
  };
  return {
    test: async () => { await run('SELECT 1'); return `Connected to ${cfg.host}/${cfg.database}`; },
    tables: async () => (await run("SELECT table_schema, table_name, table_type FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog','information_schema') ORDER BY 1, 2 LIMIT 2000")).rows.map(x => ({ schema: String(x[0]), name: String(x[1]), type: String(x[2]) })),
    describe: async table => { const [s, t] = table.includes('.') ? table.split('.') : ['public', table]; return (await run(`SELECT column_name, data_type FROM information_schema.columns WHERE table_schema = '${s.replace(/'/g, "''")}' AND table_name = '${t.replace(/'/g, "''")}' ORDER BY ordinal_position`)).rows.map(x => ({ name: String(x[0]), type: String(x[1]) })); },
    query: async (sql, n = 1000) => run(limited(readOnlySql(sql), Math.min(n, MAX)))
  };
}

/* ---------------------------------------------------------------- SQL Server / Synapse / Fabric */
function sqlserver(cfg: Record<string, string>, sec: Record<string, string>): Connector {
  const run = async (sql: string): Promise<QueryResult> => {
    const { default: mssql } = await import('mssql');
    const t0 = Date.now();
    const pool = await new mssql.ConnectionPool({ server: cfg.server, port: Number(cfg.port || 1433), database: cfg.database, user: cfg.user, password: sec.password, options: { encrypt: true, trustServerCertificate: false, readOnlyIntent: true }, requestTimeout: 120_000, connectionTimeout: 15_000 }).connect();
    try {
      const req = pool.request(); (req as unknown as { arrayRowMode: boolean }).arrayRowMode = true;
      const r = await req.query(sql) as unknown as { recordset: unknown[][] & { columns: { name: string }[][] } };
      const cols = (r.recordset.columns as unknown as { name: string }[][]).flat().map(c => c.name);
      return { columns: cols, rows: r.recordset as unknown[][], truncated: false, ms: Date.now() - t0 };
    } finally { await pool.close(); }
  };
  return {
    test: async () => { await run('SELECT 1 AS ok'); return `Connected to ${cfg.server}/${cfg.database}`; },
    tables: async () => (await run('SELECT TOP 2000 TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE FROM INFORMATION_SCHEMA.TABLES ORDER BY 1, 2')).rows.map(x => ({ schema: String(x[0]), name: String(x[1]), type: String(x[2]) })),
    describe: async table => { const [s, t] = table.includes('.') ? table.split('.') : ['dbo', table]; return (await run(`SELECT COLUMN_NAME, DATA_TYPE FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = '${s.replace(/'/g, "''")}' AND TABLE_NAME = '${t.replace(/'/g, "''")}' ORDER BY ORDINAL_POSITION`)).rows.map(x => ({ name: String(x[0]), type: String(x[1]) })); },
    query: async (sql, n = 1000) => run(limited(readOnlySql(sql), Math.min(n, MAX), 'mssql'))
  };
}

/* ---------------------------------------------------------------- SQLite file */
function sqlite(cfg: Record<string, string>): Connector {
  const run = (sql: string): QueryResult => {
    const t0 = Date.now(), db = new DatabaseSync(cfg.path, { readOnly: true });
    try {
      const st = db.prepare(sql) as unknown as { columns(): { name: string }[]; all(): Record<string, unknown>[] };
      const rows = st.all(), cols = st.columns().map(c => c.name);
      return { columns: cols, rows: rows.map(r => cols.map(c => r[c])), truncated: false, ms: Date.now() - t0 };
    } finally { db.close(); }
  };
  return {
    test: async () => { run('SELECT 1'); return `Opened ${cfg.path}`; },
    tables: async () => run("SELECT 'main', name, type FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name").rows.map(x => ({ schema: String(x[0]), name: String(x[1]), type: String(x[2]) })),
    describe: async table => run(`SELECT name, type FROM pragma_table_info('${table.replace(/'/g, "''")}')`).rows.map(x => ({ name: String(x[0]), type: String(x[1]) })),
    query: async (sql, n = 1000) => run(limited(readOnlySql(sql), Math.min(n, MAX)))
  };
}

/* ---------------------------------------------------------------- CSV / Excel at a URL */
function csvUrl(cfg: Record<string, string>, sec: Record<string, string>, f: typeof fetch): Connector {
  const load = async () => {
    const r = await f(cfg.url, { headers: sec.authHeader ? { authorization: sec.authHeader } : {} });
    if (!r.ok) throw new Error(`${r.status} fetching ${cfg.url}`);
    const buf = Buffer.from(await r.arrayBuffer());
    return (await parseFlatFile(buf, cfg.url.split('?')[0]))[0];
  };
  return {
    test: async () => { const t = await load(); return `Read ${t.rows.length} rows × ${t.columns.length} columns`; },
    tables: async () => [{ schema: 'file', name: 'data', type: 'FILE' }],
    describe: async () => (await load()).columns.map(c => ({ name: c, type: 'text' })),
    query: async (_sql, n = 1000) => { const t0 = Date.now(), t = await load(); return { columns: t.columns, rows: t.rows.slice(0, n), truncated: t.rows.length > n, ms: Date.now() - t0 }; }
  };
}
