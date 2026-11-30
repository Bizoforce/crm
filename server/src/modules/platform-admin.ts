// The super admin screen: the operator sees which companies exist and switches them on, off or
// removes them. It answers at the platform's own address only. It never reads a company's records:
// from a company's database it takes a head count and the last sign-in, nothing else.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import QRCode from 'qrcode';
import { z } from 'zod';
import { hashPassword, matchTotp, newTotpSecret, randomToken, sha256, verifyPassword } from '../lib/crypto.js';
import { forgetPool, one, platformPool } from '../lib/db.js';
import { assertNotLocked, clearFailures, recordFailure } from '../lib/guard.js';
import { HttpError } from '../lib/http.js';
import { auditPlatform } from '../lib/platform-admin.js';
import { deleteTenant, isBroken, legalDocuments, listTenants, setLegalDocument, setStatus, type TenantRow } from '../lib/platform.js';
import { decrypt, encrypt } from '../lib/secrets.js';
import { currentTenant, inTenant, multiTenant, platformOrigin, SLUG } from '../lib/tenant.js';
import { storedBytes } from './files.js';

const SESSION_MS = 60 * 60 * 1000;
// "__Host-" makes the browser refuse a cookie of this name set by any subdomain, and every company
// lives on one. It needs HTTPS, so a developer's computer uses the plain name.
const cookieName = () => (process.env.NODE_ENV === 'production' ? '__Host-platform_session' : 'platform_session');
const cookieOptions = () => ({ path: '/', httpOnly: true, sameSite: 'strict' as const, secure: process.env.NODE_ENV === 'production' });

const emailShape = z.email().max(200).transform((value) => value.toLowerCase());
const codeShape = z.string().regex(/^\d{6}$/, 'Enter the 6 digit code');
const tokenShape = z.string().regex(/^[A-Za-z0-9_-]{43}$/, 'This link is not valid');
const operatorPassword = z.string().min(12, 'Use at least 12 characters').max(200);

// Used when the address is unknown, so both cases take about the same time.
const dummyHash = hashPassword(randomToken());

const rows = async <Row extends object>(sql: string, params: unknown[] = []) => (await platformPool.query<Row>(sql, params)).rows;

/** Takes the code's time step, so that one code cannot be used twice. */
async function useCode(email: string, code: string) {
  const [found] = await rows<{ secret: string; lastStep: string | null }>(
    'SELECT totp_secret AS secret, totp_last_step AS "lastStep" FROM platform_admins WHERE email = $1',
    [email],
  );
  const step = found?.secret ? matchTotp(decrypt(found.secret), code, found.lastStep === null ? null : Number(found.lastStep)) : null;
  if (step === null) return false;
  const claimed = await rows(
    'UPDATE platform_admins SET totp_last_step = $2 WHERE email = $1 AND (totp_last_step IS NULL OR totp_last_step < $2) RETURNING email',
    [email, step],
  );
  return claimed.length > 0;
}

/** The signed-in operator. */
async function operator(request: FastifyRequest) {
  const token = request.cookies[cookieName()];
  const [found] = token
    ? await rows<{ email: string }>('SELECT email FROM platform_sessions WHERE token_hash = $1 AND expires_at > now()', [sha256(token)])
    : [];
  if (!found) throw new HttpError(401, 'Sign in to continue');
  return found.email;
}

async function startSession(reply: FastifyReply, email: string) {
  const token = randomToken();
  await platformPool.query('DELETE FROM platform_sessions WHERE expires_at < now()');
  await platformPool.query('INSERT INTO platform_sessions (token_hash, email, expires_at) VALUES ($1, $2, $3)', [
    sha256(token),
    email,
    new Date(Date.now() + SESSION_MS),
  ]);
  reply.setCookie(cookieName(), token, { ...cookieOptions(), maxAge: SESSION_MS / 1000 });
}

/** The library's own refusals are written for the command line; here they become a message. */
const refusal = (error: unknown) => {
  if (error instanceof HttpError) throw error;
  throw new HttpError(409, (error as Error).message);
};

async function figures(tenant: TenantRow) {
  const none = { people: null, activePeople: null, lastSignIn: null, databaseBytes: null, fileBytes: null };
  if (tenant.status === 'creating') return none;
  try {
    const counted = await inTenant(tenant, async () => ({
      ...(await one<{ people: number; activePeople: number; lastSignIn: Date | null }>(
        'SELECT count(*)::int AS people, count(*) FILTER (WHERE active)::int AS "activePeople", max(last_login_at) AS "lastSignIn" FROM staff',
      ))!,
      // The company that was here first shares the base folder; only the files in it are its own.
      fileBytes: await storedBytes().catch(() => null),
    }));
    const [size] = await rows<{ bytes: string }>('SELECT pg_database_size($1) AS bytes', [tenant.database]);
    return { ...counted, databaseBytes: Number(size.bytes) };
  } catch {
    // One company that cannot be read must not hide the others.
    return none;
  } finally {
    // Nothing is kept open for a company that is switched off.
    if (tenant.status === 'suspended') await forgetPool(tenant.database);
  }
}

export async function platformAdminRoutes(app: FastifyInstance) {
  app.addHook('onRequest', async (request, reply) => {
    if (!multiTenant() || currentTenant()) throw new HttpError(404, 'Not found');
    // Stricter than the general guard: a change must say it comes from this very address.
    if (!['GET', 'HEAD'].includes(request.method) && request.headers.origin !== platformOrigin()) {
      throw new HttpError(403, 'Request from an unknown origin');
    }
    reply.header('Cache-Control', 'no-store');
  });

  const limited = { config: { rateLimit: { max: 10, timeWindow: '5 minutes' } } };

  // ---- Setting up and signing in ----

  /** What a setup link is for: the address, and the key to put into an authenticator app. */
  app.post('/setup/start', limited, async (request) => {
    const { token } = z.strictObject({ token: tokenShape }).parse(request.body);
    // Made once for a link, so that reloading the page does not change what was just scanned.
    const [found] = await rows<{ email: string; secret: string | null }>(
      'SELECT email, totp_secret AS secret FROM platform_admins WHERE setup_hash = $1 AND setup_expires > now()',
      [sha256(token)],
    );
    if (!found) throw new HttpError(400, 'This link is not valid or has already been used');
    const secret = found.secret ? decrypt(found.secret) : newTotpSecret();
    if (!found.secret) await platformPool.query('UPDATE platform_admins SET totp_secret = $2 WHERE email = $1', [found.email, encrypt(secret)]);
    const uri = `otpauth://totp/CRM%20platform:${encodeURIComponent(found.email)}?secret=${secret}&issuer=CRM%20platform`;
    return { email: found.email, secret, qr: await QRCode.toDataURL(uri) };
  });

  app.post('/setup/finish', limited, async (request) => {
    const body = z.strictObject({ token: tokenShape, password: operatorPassword, code: codeShape }).parse(request.body);
    const [found] = await rows<{ email: string }>('SELECT email FROM platform_admins WHERE setup_hash = $1 AND setup_expires > now()', [sha256(body.token)]);
    if (!found) throw new HttpError(400, 'This link is not valid or has already been used');
    // Proves the authenticator was really set up before the account depends on it.
    if (!(await useCode(found.email, body.code))) throw new HttpError(400, 'Wrong code');
    const done = await rows(
      `UPDATE platform_admins SET password_hash = $2, setup_hash = NULL, setup_expires = NULL WHERE email = $1 AND setup_hash = $3 RETURNING email`,
      [found.email, await hashPassword(body.password), sha256(body.token)],
    );
    if (!done.length) throw new HttpError(400, 'This link is not valid or has already been used');
    await auditPlatform(found.email, 'admin.ready');
    return { ok: true };
  });

  app.post('/login', limited, async (request, reply) => {
    const body = z.strictObject({ email: emailShape, password: z.string().max(200), code: codeShape }).parse(request.body);
    // Counted by address and visitor together, so that a stranger's wrong guesses do not lock the
    // operator out. The higher count for the address alone slows guessing from many places.
    const who = `platform:${body.email}|${request.ip}`;
    const anyone = `platform:${body.email}`;
    assertNotLocked(who);
    assertNotLocked(anyone, 200);
    const [found] = await rows<{ hash: string | null }>('SELECT password_hash AS hash FROM platform_admins WHERE email = $1', [body.email]);
    const valid = await verifyPassword(body.password, found?.hash ?? (await dummyHash));
    // One message for every cause: it does not say which part was wrong, or who is an operator.
    if (!found?.hash || !valid || !(await useCode(body.email, body.code))) {
      recordFailure(who);
      recordFailure(anyone);
      throw new HttpError(401, 'Wrong email, password or code');
    }
    clearFailures(who);
    await startSession(reply, body.email);
    await platformPool.query('UPDATE platform_admins SET last_login_at = now() WHERE email = $1', [body.email]);
    await auditPlatform(body.email, 'admin.login');
    return { ok: true };
  });

  app.post('/logout', async (request, reply) => {
    const token = request.cookies[cookieName()];
    if (token) await platformPool.query('DELETE FROM platform_sessions WHERE token_hash = $1', [sha256(token)]);
    reply.clearCookie(cookieName(), cookieOptions());
    return { ok: true };
  });

  app.get('/me', async (request) => ({ email: await operator(request) }));

  // ---- Companies ----

  app.get('/companies', async (request) => {
    await operator(request);
    const tenants = await listTenants();
    const accepted = new Map(
      (await rows<{ slug: string; version: string; at: Date | null }>('SELECT slug, terms_version AS version, terms_accepted_at AS at FROM tenants')).map((row) => [row.slug, row]),
    );
    const base = new URL(platformOrigin());
    const result: object[] = new Array(tenants.length);
    let next = 0;
    // A few at a time: each one is a connection to another database.
    const worker = async () => {
      for (let index = next++; index < tenants.length; index = next++) {
        const tenant = tenants[index];
        result[index] = {
          slug: tenant.slug,
          name: tenant.name,
          address: `${base.protocol}//${tenant.slug}.${base.host}`,
          status: tenant.status,
          needsUpdate: isBroken(tenant.slug),
          ownerEmail: tenant.ownerEmail,
          createdAt: tenant.createdAt,
          termsVersion: accepted.get(tenant.slug)?.version ?? '',
          termsAcceptedAt: accepted.get(tenant.slug)?.at ?? null,
          ...(await figures(tenant)),
        };
      }
    };
    await Promise.all(Array.from({ length: 5 }, worker));
    return result;
  });

  const slugParam = (request: FastifyRequest) => z.object({ slug: z.string().regex(SLUG, 'No such company') }).parse(request.params).slug;

  app.post('/companies/:slug/suspend', async (request) => {
    const email = await operator(request);
    const slug = slugParam(request);
    // Recorded even if signing people out then fails: the company is switched off by that point.
    await setStatus(slug, 'suspended')
      .catch(refusal)
      .finally(async () => {
        if ((await rows("SELECT 1 FROM tenants WHERE slug = $1 AND status = 'suspended'", [slug])).length) {
          await auditPlatform(email, 'company.suspended', slug);
        }
      });
    return { ok: true };
  });

  app.post('/companies/:slug/activate', async (request) => {
    const email = await operator(request);
    const slug = slugParam(request);
    await setStatus(slug, 'active').catch(refusal);
    await auditPlatform(email, 'company.activated', slug);
    return { ok: true };
  });

  /** For good: the address typed again and a fresh authenticator code, even when signed in. */
  app.post('/companies/:slug/delete', limited, async (request) => {
    const email = await operator(request);
    const slug = slugParam(request);
    const body = z.strictObject({ confirm: z.string().max(40), code: codeShape }).parse(request.body);
    if (body.confirm !== slug) throw new HttpError(400, `Type ${slug} to confirm`);
    const who = `platform-delete:${email}`;
    assertNotLocked(who);
    if (!(await useCode(email, body.code))) {
      recordFailure(who);
      throw new HttpError(400, 'Wrong or already used code. Wait for the next one.');
    }
    const [found] = await rows<{ status: string }>('SELECT status FROM tenants WHERE slug = $1', [slug]);
    if (!found) throw new HttpError(404, 'No such company');
    if (found.status === 'active') throw new HttpError(409, 'Switch the company off first');
    // Written first: if the removal fails part-way, there is still a record that it was begun.
    await auditPlatform(email, 'company.delete', slug);
    await deleteTenant(slug).catch(refusal);
    await auditPlatform(email, 'company.deleted', slug);
    return { ok: true };
  });

  // ---- Terms, privacy notice and the record of what was done ----

  app.get('/legal', async (request) => {
    await operator(request);
    const current = await rows<{ key: string; body: string }>('SELECT key, body FROM platform_documents');
    const body = (key: string) => current.find((row) => row.key === key)?.body ?? '';
    return { terms: body('terms'), privacy: body('privacy'), version: (await legalDocuments())?.version ?? '' };
  });

  app.put('/legal/:key', async (request) => {
    const email = await operator(request);
    const { key } = z.object({ key: z.enum(['terms', 'privacy']) }).parse(request.params);
    const { text } = z.strictObject({ text: z.string().max(200_000) }).parse(request.body);
    await setLegalDocument(key, text).catch(refusal);
    await auditPlatform(email, `legal.${key}`, (await legalDocuments())?.version ?? '');
    return { ok: true };
  });

  app.get('/activity', async (request) => {
    await operator(request);
    return rows('SELECT id, at, email, action, detail FROM platform_audit ORDER BY id DESC LIMIT 100');
  });
}
