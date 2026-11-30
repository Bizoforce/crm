// The list of companies, kept in the platform database, and the making and removing of one.
import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { sha256 } from './crypto.js';
import { migrate, platformPool, query, forgetPool } from './db.js';
import { closePlatformDatabase, ensureAccess, removeRole } from './dbaccess.js';
import { HttpError } from './http.js';
import { inTenant, RESERVED, SLUG, type Tenant } from './tenant.js';

export interface TenantRow extends Tenant {
  status: 'creating' | 'active' | 'suspended';
  ownerEmail: string;
  createdAt: Date;
}

const COLUMNS = `slug, name, database, upload_dir AS "uploadDir", status, owner_email AS "ownerEmail", created_at AS "createdAt",
  max_users AS "maxUsers", storage_mb AS "storageMb"`;
const rows = async <Row extends object>(sql: string, params: unknown[] = []) => (await platformPool.query<Row>(sql, params)).rows;

export async function migratePlatform() {
  const schema = process.env.DB_SCHEMA;
  if (schema) await platformPool.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
  await closePlatformDatabase();
  await platformPool.query(`
    CREATE TABLE IF NOT EXISTS tenants (
      slug        text PRIMARY KEY,
      name        text NOT NULL,
      database    text NOT NULL UNIQUE,
      upload_dir  text NOT NULL DEFAULT '',
      status      text NOT NULL DEFAULT 'creating' CHECK (status IN ('creating', 'active', 'suspended')),
      owner_email text NOT NULL DEFAULT '',
      created_at  timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS signups (
      token_hash text PRIMARY KEY,
      slug       text NOT NULL,
      company    text NOT NULL,
      email      text NOT NULL,
      first_name text NOT NULL,
      last_name  text NOT NULL,
      expires_at timestamptz NOT NULL
    );
    -- The password is now chosen when the email address is confirmed.
    ALTER TABLE signups DROP COLUMN IF EXISTS password_hash;
    -- The operator's own terms and privacy notice, which companies accept when they sign up.
    CREATE TABLE IF NOT EXISTS platform_documents (
      key        text PRIMARY KEY CHECK (key IN ('terms', 'privacy')),
      body       text NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now()
    );
    -- Which wording was accepted, and when.
    ALTER TABLE signups ADD COLUMN IF NOT EXISTS terms_version text NOT NULL DEFAULT '';
    ALTER TABLE signups ADD COLUMN IF NOT EXISTS accepted_at timestamptz;
    ALTER TABLE tenants ADD COLUMN IF NOT EXISTS terms_version text NOT NULL DEFAULT '';
    ALTER TABLE tenants ADD COLUMN IF NOT EXISTS terms_accepted_at timestamptz;
    -- Every wording ever in force is kept, so what somebody accepted can be shown.
    CREATE TABLE IF NOT EXISTS platform_document_versions (
      version    text PRIMARY KEY,
      terms      text NOT NULL,
      privacy    text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    -- The operator's own accounts. No password and no authenticator until the setup link is used.
    CREATE TABLE IF NOT EXISTS platform_admins (
      email          text PRIMARY KEY,
      password_hash  text,
      totp_secret    text,
      totp_last_step bigint,
      setup_hash     text,
      setup_expires  timestamptz,
      last_login_at  timestamptz
    );
    CREATE TABLE IF NOT EXISTS platform_sessions (
      token_hash text PRIMARY KEY,
      email      text NOT NULL REFERENCES platform_admins(email) ON DELETE CASCADE,
      expires_at timestamptz NOT NULL
    );
    -- What operators did. Kept when the operator or the company is gone.
    CREATE TABLE IF NOT EXISTS platform_audit (
      id     integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      at     timestamptz NOT NULL DEFAULT now(),
      email  text NOT NULL,
      action text NOT NULL,
      detail text NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS platform_settings (key text PRIMARY KEY, value text NOT NULL);
    -- A sign-up whose address is proved can wait for the operator's approval, with its password.
    ALTER TABLE signups ADD COLUMN IF NOT EXISTS id integer GENERATED ALWAYS AS IDENTITY;
    ALTER TABLE signups ADD COLUMN IF NOT EXISTS confirmed_at timestamptz;
    ALTER TABLE signups ADD COLUMN IF NOT EXISTS chosen_password text;
    CREATE UNIQUE INDEX IF NOT EXISTS signups_awaiting ON signups (slug) WHERE confirmed_at IS NOT NULL;
    ALTER TABLE tenants ADD COLUMN IF NOT EXISTS max_users integer CHECK (max_users > 0);
    ALTER TABLE tenants ADD COLUMN IF NOT EXISTS storage_mb integer CHECK (storage_mb > 0);
    ALTER TABLE tenants ADD COLUMN IF NOT EXISTS notes text NOT NULL DEFAULT '';
  `);
}

// Looked up on every request, so kept briefly. A change made by the command line shows within this time.
const KEEP = 10_000;
const cache = new Map<string, { row: TenantRow | undefined; until: number }>();
export const forgetTenants = () => cache.clear();

export async function findTenant(slug: string) {
  const kept = cache.get(slug);
  if (kept && kept.until > Date.now()) return kept.row;
  const [row] = await rows<TenantRow>(`SELECT ${COLUMNS} FROM tenants WHERE slug = $1`, [slug]);
  // Made-up names must not fill memory.
  if (cache.size > 10_000) cache.clear();
  cache.set(slug, { row, until: Date.now() + KEEP });
  return row;
}

export const listTenants = () => rows<TenantRow>(`SELECT ${COLUMNS} FROM tenants ORDER BY created_at, slug`);

export async function setStatus(slug: string, status: 'active' | 'suspended') {
  // Sign-ins left over from a switch-off that failed part-way must not come back with the company.
  if (status === 'active') {
    const [off] = await rows<TenantRow>(`SELECT ${COLUMNS} FROM tenants WHERE slug = $1 AND status = 'suspended'`, [slug]);
    if (off) await signOutEveryone(off);
  }
  // One that was never finished cannot be switched on: it has no complete database.
  const [row] = await rows<Tenant>(
    `UPDATE tenants SET status = $2 WHERE slug = $1 AND status <> 'creating' RETURNING slug, name, database, upload_dir AS "uploadDir"`,
    [slug, status],
  );
  if (!row) throw new Error(`No finished company is called ${slug}`);
  forgetTenants();
  if (status === 'suspended') {
    // Signed-in people are signed out, so nothing resumes by itself if it is switched on again.
    await signOutEveryone(row);
  }
}

async function signOutEveryone(tenant: Tenant) {
  await inTenant(tenant, async () => {
    await query('DELETE FROM sessions');
    await query('DELETE FROM portal_sessions');
  });
  await forgetPool(tenant.database);
}

// Companies whose database could not be brought up to date. They are refused until it can.
const broken = new Set<string>();
export const isBroken = (slug: string) => broken.has(slug);
export const markBroken = (slug: string, value: boolean) => void (value ? broken.add(slug) : broken.delete(slug));

export async function slugProblem(slug: string) {
  if (!SLUG.test(slug)) return 'Use 3 to 32 small letters, digits or hyphens, starting with a letter';
  if (RESERVED.has(slug)) return 'That address is reserved';
  if ((await rows('SELECT 1 FROM tenants WHERE slug = $1', [slug])).length) return 'That address is taken';
  // Held for a company waiting to be approved.
  if ((await rows('SELECT 1 FROM signups WHERE slug = $1 AND confirmed_at IS NOT NULL AND expires_at > now()', [slug])).length) {
    return 'That address is taken';
  }
  return null;
}

export const maxTenants = () => Number(process.env.MAX_TENANTS || 50);

const databaseName = (slug: string) => `${process.env.TENANT_DB_PREFIX || 'crm_t_'}${slug.replace(/-/g, '_')}`;

/** The platform's own database and the server's: never a company's. */
async function isReserved(database: string) {
  const [{ name }] = await rows<{ name: string }>('SELECT current_database() AS name');
  return [name, 'postgres', 'template0', 'template1'].includes(database);
}

/** Registers an existing database as a company, keeping its files where they are. */
export async function adoptDatabase(slug: string, database: string, name: string, ownerEmail = '') {
  const problem = await slugProblem(slug);
  if (problem) throw new Error(problem);
  if (!/^[a-z0-9_]+$/.test(database)) throw new Error('That is not a database name');
  if (await isReserved(database)) throw new Error(`The database ${database} cannot belong to a company`);
  const tenant = { slug, name, database, uploadDir: '' };
  await ensureAccess(database);
  await inTenant(tenant, () => migrate());
  await platformPool.query(`INSERT INTO tenants (slug, name, database, upload_dir, status, owner_email) VALUES ($1, $2, $3, '', 'active', $4)`, [
    slug,
    name,
    database,
    ownerEmail,
  ]);
  forgetTenants();
}

/** The terms and privacy notice now in force, or null while either is missing. */
export async function legalDocuments() {
  const found = Object.fromEntries((await rows<{ key: string; body: string }>('SELECT key, body FROM platform_documents')).map((row) => [row.key, row.body]));
  if (!found.terms || !found.privacy) return null;
  const version = sha256(JSON.stringify([found.terms, found.privacy])).slice(0, 16);
  return { terms: found.terms, privacy: found.privacy, version };
}

export async function setLegalDocument(key: 'terms' | 'privacy', body: string) {
  const text = body.replace(/\r\n/g, '\n').trim();
  if (text.length < 200) throw new Error('That is too short to be your terms or privacy notice');
  if (text.length > 200_000) throw new Error('That is too long');
  await platformPool.query(
    'INSERT INTO platform_documents (key, body) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET body = $2, updated_at = now()',
    [key, text],
  );
  const current = await legalDocuments();
  if (current) {
    await platformPool.query('INSERT INTO platform_document_versions (version, terms, privacy) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [
      current.version,
      current.terms,
      current.privacy,
    ]);
  }
}

/**
 * Removes a company for good: its database, database user, files and entry. Only one that is
 * switched off (or was never finished) can be removed. Backups already made still contain it.
 */
export async function deleteTenant(slug: string) {
  const [tenant] = await rows<TenantRow>(`SELECT ${COLUMNS} FROM tenants WHERE slug = $1`, [slug]);
  if (!tenant) throw new Error(`No company is called ${slug}`);
  if (tenant.status === 'active') throw new Error(`Switch ${slug} off first: npm run tenants -- suspend ${slug}`);
  if (!/^[a-z0-9_]{1,63}$/.test(tenant.database) || (await isReserved(tenant.database))) {
    throw new Error(`The database ${tenant.database} will not be removed`);
  }
  await forgetPool(tenant.database);
  // The entry goes last, so that a removal which fails part-way can be run again.
  await platformPool.query(`DROP DATABASE IF EXISTS ${tenant.database} WITH (FORCE)`);
  await removeRole(tenant.database);
  await removeFiles(tenant.uploadDir);
  await platformPool.query('DELETE FROM signups WHERE slug = $1', [slug]);
  await platformPool.query('DELETE FROM tenants WHERE slug = $1', [slug]);
  forgetTenants();
  broken.delete(slug);
}

async function removeFiles(uploadDir: string) {
  const base = path.resolve(process.env.UPLOAD_DIR ?? 'uploads');
  if (uploadDir) {
    // A company's folder is named after its address; anything else is not removed.
    if (!SLUG.test(uploadDir)) throw new Error(`The folder ${uploadDir} will not be removed`);
    await rm(path.join(base, 'tenants', uploadDir), { recursive: true, force: true });
    return;
  }
  // The company that was here first keeps its files in the base folder. Only the files go: the
  // folders there include every other company's.
  for (const entry of await readdir(base, { withFileTypes: true }).catch(() => [])) {
    if (entry.isFile()) await rm(path.join(base, entry.name), { force: true });
  }
}

export interface NewCompany {
  slug: string;
  company: string;
  email: string;
  firstName: string;
  lastName: string;
  passwordHash: string;
  termsVersion?: string;
  acceptedAt?: Date | null;
}

/**
 * Claims the address for this person, one company at a time, so that two requests cannot pass the
 * limit together. A company of theirs left unfinished (by a restart) is taken up again.
 */
async function claim(input: NewCompany, database: string) {
  const client = await platformPool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(727401)');
    const unfinished = await client.query(
      `SELECT 1 FROM tenants WHERE slug = $1 AND status = 'creating' AND owner_email = $2 AND created_at < now() - interval '5 minutes'`,
      [input.slug, input.email],
    );
    if (!unfinished.rowCount) {
      const problem = await slugProblem(input.slug);
      if (problem) throw new HttpError(409, problem);
      // Switched off companies do not use up places.
      const { rows: counted } = await client.query<{ count: number }>("SELECT count(*)::int AS count FROM tenants WHERE status <> 'suspended'");
      if (counted[0].count >= maxTenants()) throw new HttpError(503, 'No more companies can be added at the moment. Please contact us.');
      await client.query('INSERT INTO tenants (slug, name, database, upload_dir, owner_email) VALUES ($1, $2, $3, $1, $4)', [
        input.slug,
        input.company,
        database,
        input.email,
      ]);
    } else await client.query('UPDATE tenants SET created_at = now() WHERE slug = $1', [input.slug]);
    await client.query('COMMIT');
    return !!unfinished.rowCount;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/** Makes a company: its database, tables and first administrator. */
export async function createTenant(input: NewCompany) {
  if (!SLUG.test(input.slug) || RESERVED.has(input.slug)) throw new HttpError(400, 'That address cannot be used');
  const database = databaseName(input.slug);
  // The name is built from a checked slug; it cannot be passed as a parameter.
  if (!/^[a-z0-9_]{1,63}$/.test(database)) throw new HttpError(400, 'That address cannot be used');
  const resumed = await claim(input, database);

  let made = false;
  try {
    const exists = resumed && (await platformPool.query('SELECT 1 FROM pg_database WHERE datname = $1', [database])).rowCount;
    if (!exists) {
      await platformPool.query(`CREATE DATABASE ${database}`);
      made = true;
    }
    await ensureAccess(database);
    const tenant = { slug: input.slug, name: input.company, database, uploadDir: input.slug };
    await inTenant(tenant, async () => {
      await migrate();
      await query('INSERT INTO staff (email, first_name, last_name, is_admin, password_hash) VALUES ($1, $2, $3, true, $4) ON CONFLICT (email) DO NOTHING', [
        input.email,
        input.firstName,
        input.lastName,
        input.passwordHash,
      ]);
      await query("INSERT INTO settings (key, value) VALUES ('companyName', $1) ON CONFLICT (key) DO UPDATE SET value = $1", [input.company]);
    });
    await platformPool.query("UPDATE tenants SET status = 'active', terms_version = $2, terms_accepted_at = $3 WHERE slug = $1", [
      input.slug,
      input.termsVersion ?? '',
      input.acceptedAt ?? null,
    ]);
    forgetTenants();
    return tenant;
  } catch (error) {
    // Only what this call made is taken away again, and only while it is still empty of anyone's work.
    await forgetPool(database);
    if (made) {
      await platformPool.query(`DROP DATABASE IF EXISTS ${database}`).catch(() => {});
      await removeRole(database).catch(() => {});
    }
    if (made || !resumed) await platformPool.query("DELETE FROM tenants WHERE slug = $1 AND status = 'creating'", [input.slug]).catch(() => {});
    throw error;
  }
}

/** Companies being worked on, by kind of work: a slow one is not started again on top of itself. */
const busy = new Set<string>();
const AT_ONCE = 5;

/**
 * Runs something once for every company that is switched on, a few at a time. One failing, or
 * taking too long, does not stop the rest.
 */
export async function forEachTenant(
  work: (tenant: Tenant) => Promise<unknown>,
  report: (message: string) => void,
  { kind = 'work', limit = 5 * 60_000, includeBroken = false } = {},
) {
  const queue = (await listTenants()).filter((tenant) => tenant.status === 'active' && (includeBroken || !isBroken(tenant.slug)));
  const worker = async () => {
    for (let tenant = queue.shift(); tenant; tenant = queue.shift()) {
      const key = `${kind}|${tenant.slug}`;
      if (busy.has(key)) continue;
      busy.add(key);
      const current = tenant;
      const running = (async () => inTenant(current, () => work(current)))()
        .catch((error: Error) => report(`${current.slug}: ${error.message}`))
        .finally(() => busy.delete(key));
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          report(`${current.slug}: still ${kind} after ${limit / 1000} seconds; moving on`);
          resolve();
        }, limit);
      });
      await Promise.race([running, late]);
      clearTimeout(timer);
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, worker));
}
