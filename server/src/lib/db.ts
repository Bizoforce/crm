import { readdir, readFile } from 'node:fs/promises';
import pg from 'pg';
import { companyUrl } from './dbaccess.js';
import { currentTenant, multiTenant } from './tenant.js';

// Tests set DB_SCHEMA so each run gets its own empty set of tables.
const schema = process.env.DB_SCHEMA;
if (schema && !/^[a-z0-9_]+$/.test(schema)) throw new Error('DB_SCHEMA may only contain a-z, 0-9 and _');

// Keep DATE columns as 'YYYY-MM-DD' text; turning them into Date objects shifts the day across time zones.
pg.types.setTypeParser(pg.types.builtins.DATE, (value) => value);

// With one company this is its database. With many it holds only the list of companies.
const basePool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  // Waiting for a free connection fails after a while instead of hanging for ever.
  connectionTimeoutMillis: 10_000,
  options: schema ? `-c search_path=${schema}` : undefined,
});

export const platformPool = basePool;

const tenantPools = new Map<string, pg.Pool>();

function poolFor(database: string) {
  let found = tenantPools.get(database);
  if (!found) {
    // Few connections each, closed when quiet: there may be many companies on one database server.
    found = new pg.Pool({
      // The company's own database user, never the main account.
      connectionString: companyUrl(database),
      connectionTimeoutMillis: 10_000,
      max: Number(process.env.TENANT_DB_CONNECTIONS || 3),
      idleTimeoutMillis: 5_000,
      // One company's heavy question must not hold the database server for the others.
      statement_timeout: 60_000,
    });
    tenantPools.set(database, found);
  }
  return found;
}

/** The database of the work in hand. With many companies, nothing is reachable until one is chosen. */
function current() {
  if (!multiTenant()) return basePool;
  const tenant = currentTenant();
  if (!tenant) throw new Error('No company is selected for this database request');
  return poolFor(tenant.database);
}

export async function closePools() {
  await Promise.all([basePool, ...tenantPools.values()].map((each) => each.end()));
  tenantPools.clear();
}

/** Closes a company's connections, for instance when it is switched off. */
export async function forgetPool(database: string) {
  const found = tenantPools.get(database);
  tenantPools.delete(database);
  await found?.end();
}

export const pool = {
  query: (...args: unknown[]) => (current().query as (...all: unknown[]) => unknown)(...args),
  connect: () => current().connect(),
  end: closePools,
} as unknown as pg.Pool;

// pg's query uses `this`, so it is called on its pool rather than passed around.
Object.assign(pool, { query: (text: string, values?: unknown[]) => current().query(text, values) });

/** Always pass values as parameters ($1, $2); never build them into the SQL text. */
export async function query<Row extends pg.QueryResultRow = pg.QueryResultRow>(sql: string, params: unknown[] = []) {
  return (await current().query<Row>(sql, params)).rows;
}

export async function one<Row extends pg.QueryResultRow = pg.QueryResultRow>(sql: string, params: unknown[] = []) {
  return (await query<Row>(sql, params))[0] as Row | undefined;
}

export async function transaction<Result>(work: (client: pg.PoolClient) => Promise<Result>) {
  const client = await current().connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/** Applies each file in migrations/ once, in name order. Never edit a file that has been applied. */
export async function migrate() {
  const folder = new URL('../../migrations/', import.meta.url);
  const files = (await readdir(folder)).filter((name) => name.endsWith('.sql')).sort();
  // A company's own database has no use for the test schema of the platform database.
  const target = currentTenant() ? undefined : schema;
  await transaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(727301)');
    if (target) await client.query(`CREATE SCHEMA IF NOT EXISTS ${target}`);
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    const done = new Set((await client.query('SELECT name FROM schema_migrations')).rows.map((row) => row.name));
    for (const file of files.filter((name) => !done.has(name))) {
      await client.query(await readFile(new URL(file, folder), 'utf8'));
      await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
    }
  });
}
