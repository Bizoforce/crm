// Each company reaches its database as its own database user, which owns that database and nothing
// else. So even a flaw that let someone run their own SQL would stay inside their company.
// The account in DATABASE_URL makes these users; it is used for nothing else in a company's database.
import { createHmac } from 'node:crypto';
import pg from 'pg';
import { platformPool } from './db.js';

const NAME = /^[a-z0-9_]{1,63}$/;

export function companyRole(database: string) {
  if (!NAME.test(database)) throw new Error(`Not a database name: ${database}`);
  // Never the database's own name: for an adopted database that could be the main account.
  return `${database.slice(0, 55)}_user`;
}

/** Worked out from APP_SECRET, so no password is stored anywhere. */
export function companyPassword(database: string) {
  const secret = process.env.APP_SECRET;
  if (!secret || secret.length < 32) throw new Error('APP_SECRET (at least 32 characters) is needed to run many companies');
  return createHmac('sha256', secret).update(`database:${database}`).digest('hex');
}

export function companyUrl(database: string) {
  const url = new URL(process.env.DATABASE_URL!);
  url.pathname = `/${database}`;
  url.username = companyRole(database);
  url.password = companyPassword(database);
  return url.toString();
}

/** A connection to a company's database as the main account, for what only it may do. */
async function asAdmin<Result>(database: string, work: (client: pg.Client) => Promise<Result>) {
  const url = new URL(process.env.DATABASE_URL!);
  url.pathname = `/${database}`;
  const client = new pg.Client({ connectionString: url.toString() });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

// Statements that hand over whatever in the database the company's user does not yet own: tables
// made before there were companies, or restored from a backup.
const HAND_OVER = `
  SELECT format('ALTER %s %s OWNER TO %I',
           CASE c.relkind WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED VIEW' WHEN 'S' THEN 'SEQUENCE' ELSE 'TABLE' END,
           c.oid::regclass, $1::text) AS statement
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'S') AND c.relowner <> $1::regrole
    -- A counter belonging to a column follows its table.
    AND NOT (c.relkind = 'S' AND EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype IN ('a', 'i')))
  UNION ALL
  SELECT format('ALTER ROUTINE %s OWNER TO %I', p.oid::regprocedure, $1::text)
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public' AND p.proowner <> $1::regrole
    AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
  UNION ALL
  SELECT format('ALTER TYPE %s OWNER TO %I', t.oid::regtype, $1::text)
  FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
  WHERE n.nspname = 'public' AND t.typtype IN ('e', 'd') AND t.typowner <> $1::regrole`;

/** Makes (or brings back into order) the company's database user. Safe to run again and again. */
export async function ensureAccess(database: string) {
  const role = companyRole(database);
  // Hex, so it can be written into the statement; these commands take no parameters.
  const password = companyPassword(database);
  const found = (await platformPool.query<{ rolsuper: boolean }>('SELECT rolsuper FROM pg_roles WHERE rolname = $1', [role])).rows[0];
  if (found?.rolsuper) throw new Error(`The database user ${role} has full powers and will not be used`);
  if (!found) {
    // 42710 / 23505: made by someone else a moment ago.
    await platformPool.query(`CREATE ROLE ${role}`).catch((error: { code?: string }) => {
      if (error.code !== '42710' && error.code !== '23505') throw error;
    });
  }
  await platformPool.query(`ALTER ROLE ${role} WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`);
  await platformPool.query(`ALTER DATABASE ${database} OWNER TO ${role}`);
  // By default every database user may connect to every database.
  await platformPool.query(`REVOKE ALL ON DATABASE ${database} FROM PUBLIC`);
  await asAdmin(database, async (client) => {
    for (const { statement } of (await client.query<{ statement: string }>(HAND_OVER, [role])).rows) await client.query(statement);
  });
}

/** Companies' database users must not be able to open the list of companies. */
export async function closePlatformDatabase() {
  const { rows } = await platformPool.query<{ name: string }>('SELECT current_database() AS name');
  if (NAME.test(rows[0].name)) await platformPool.query(`REVOKE CONNECT, TEMPORARY ON DATABASE ${rows[0].name} FROM PUBLIC`);
}

/** Only for a company whose making failed, whose database has just been taken away. */
export const removeRole = (database: string) => platformPool.query(`DROP ROLE IF EXISTS ${companyRole(database)}`);
