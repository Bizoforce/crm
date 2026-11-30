// The platform's own address: companies sign up here. A company is made only after the person
// proves the email address, by opening a link sent to it.
import type { FastifyInstance } from 'fastify';
import nodemailer from 'nodemailer';
import { z } from 'zod';
import { hashPassword, randomToken, sha256 } from '../lib/crypto.js';
import { platformPool } from '../lib/db.js';
import { HttpError } from '../lib/http.js';
import { createTenant, findTenant, legalDocuments, maxTenants, slugProblem } from '../lib/platform.js';
import { currentTenant, multiTenant, originFor, platformOrigin, slugFromHost } from '../lib/tenant.js';
import { passwordSchema } from './auth.js';
import { verifyTurnstile } from './integrations.js';

type Send = (to: string, subject: string, body: string) => Promise<void>;
let send: Send | null = null;
/** Tests stand in for the platform's mail server here. */
export const setPlatformMail = (next: Send | null) => (send = next);

function platformMail(log: (message: string) => void): Send | null {
  if (send) return send;
  const url = process.env.PLATFORM_SMTP_URL;
  const from = process.env.PLATFORM_MAIL_FROM;
  if (url && from) {
    return async (to, subject, text) => {
      await nodemailer.createTransport(url).sendMail({ from, to, subject, text });
    };
  }
  // On a developer's own computer the link is printed instead. Never on a live server.
  if (process.env.NODE_ENV !== 'production') return async (to, _subject, text) => log(`Sign-up mail for ${to}:\n${text}`);
  return null;
}

const HOURS = 24;
/** One person's inbox, however the address is written: plus-tags, and dots at Gmail. */
function inbox(email: string) {
  const [local, domain] = email.split('@');
  const name = local.split('+')[0];
  return `${domain === 'gmail.com' || domain === 'googlemail.com' ? name.replace(/\./g, '') : name}@${domain}`;
}

const tokenShape = z.string().regex(/^[A-Za-z0-9_-]{43}$/, 'This link is not valid');

const signup = z.strictObject({
  company: z.string().trim().min(2).max(100),
  slug: z.string().trim().toLowerCase().max(32),
  firstName: z.string().trim().min(1).max(100),
  lastName: z.string().trim().min(1).max(100),
  email: z.email().transform((value) => value.toLowerCase()),
  // The version of the terms and privacy notice the person ticked.
  accept: z.string().max(40).default(''),
  captcha: z.string().max(4000).default(''),
  // A field people never see. Anything in it came from a bot.
  website: z.string().max(200).default(''),
});

/** Sign-up exists only at the platform's own address. */
function onPlatform() {
  if (!multiTenant() || currentTenant()) throw new HttpError(404, 'Not found');
}

export async function platformRoutes(app: FastifyInstance) {
  /** Which kind of address this is, for the web app to decide what to show. */
  app.get('/where', async () => ({
    multi: multiTenant(),
    company: currentTenant()?.name ?? null,
    // The public half of the platform's CAPTCHA, for the sign-up page.
    captcha: multiTenant() && !currentTenant() ? (process.env.PLATFORM_CAPTCHA_SITE_KEY ?? '') : '',
  }));

  app.get('/legal', async () => {
    onPlatform();
    return (await legalDocuments()) ?? { terms: '', privacy: '', version: '' };
  });

  app.get('/address/:slug', { config: { rateLimit: { max: 30, timeWindow: '10 minutes' } } }, async (request) => {
    onPlatform();
    const { slug } = z.object({ slug: z.string().max(40) }).parse(request.params);
    const problem = await slugProblem(slug.toLowerCase());
    return { available: !problem, problem, address: originFor(slug.toLowerCase()) };
  });

  app.post('/signup', { config: { rateLimit: { max: 5, timeWindow: '1 hour' } } }, async (request, reply) => {
    onPlatform();
    const data = signup.parse(request.body);
    if (data.website) return reply.code(202).send({ ok: true });
    const mail = platformMail((message) => request.log.warn(message));
    const legal = await legalDocuments();
    // Nobody can accept terms that have not been written.
    if (!mail || !legal) throw new HttpError(503, 'Sign-up is not available yet');
    if (data.accept !== legal.version) throw new HttpError(400, 'Accept the terms and privacy notice (reload the page if they have changed)');
    const secret = process.env.PLATFORM_CAPTCHA_SECRET;
    if (secret) await verifyTurnstile(secret, data.captcha, request.ip);
    const problem = await slugProblem(data.slug);
    if (problem) throw new HttpError(409, problem);

    const token = randomToken();
    // Counted and recorded under one lock, so that requests sent together cannot all pass.
    const client = await platformPool.connect();
    let accepted = false;
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(727402)');
      await client.query('DELETE FROM signups WHERE expires_at < now()');
      const { rows } = await client.query<{ emails: string[]; all: number; hour: number }>(
        `SELECT COALESCE(array_agg(email), '{}') AS emails, count(*)::int AS all,
           count(*) FILTER (WHERE expires_at > now() + make_interval(hours => $1 - 1))::int AS hour FROM signups`,
        [HOURS],
      );
      // One person gets at most two waiting links, and gets the same answer as for success.
      if (rows[0].emails.filter((email) => inbox(email) === inbox(data.email)).length < 2) {
        if (rows[0].all >= 500 || rows[0].hour >= 30) throw new HttpError(503, 'Sign-up is closed for the moment. Please try later.');
        await client.query(
          `INSERT INTO signups (token_hash, slug, company, email, first_name, last_name, expires_at, terms_version, accepted_at)
           VALUES ($1, $2, $3, $4, $5, $6, now() + make_interval(hours => $7), $8, now())`,
          [sha256(token), data.slug, data.company, data.email, data.firstName, data.lastName, HOURS, legal.version],
        );
        accepted = true;
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    if (!accepted) return reply.code(202).send({ ok: true });

    // The key is after #, so it is not sent to any server or written to a log by opening the page.
    const link = `${platformOrigin()}/signup/confirm#${token}`;
    try {
      await mail(
        data.email,
        'Confirm your new CRM account',
        // Nothing the visitor typed goes into the message: the form must not send their words to others.
        `Open this link within ${HOURS} hours to create your account:\n${link}\n\nIf you did not ask for this, ignore this message.`,
      );
    } catch (error) {
      request.log.error(error, 'Sign-up email failed');
      await platformPool.query('DELETE FROM signups WHERE token_hash = $1', [sha256(token)]);
      throw new HttpError(502, 'The confirmation email could not be sent. Try again later.');
    }
    return reply.code(202).send({ ok: true });
  });

  /** What a confirmation link is for, so that its reader can see before setting a password. */
  app.post('/pending', { config: { rateLimit: { max: 30, timeWindow: '10 minutes' } } }, async (request) => {
    onPlatform();
    const { token } = z.strictObject({ token: tokenShape }).parse(request.body);
    const { rows } = await platformPool.query<{ slug: string; company: string; email: string }>(
      'SELECT slug, company, email FROM signups WHERE token_hash = $1 AND expires_at > now()',
      [sha256(token)],
    );
    if (!rows[0]) throw new HttpError(400, 'This link is not valid or has already been used');
    return { company: rows[0].company, email: rows[0].email, address: originFor(rows[0].slug) };
  });

  // The password is chosen here, by whoever can read the email: nobody can set up an account for
  // another person's address and keep the password.
  app.post('/confirm', { config: { rateLimit: { max: 10, timeWindow: '1 hour' } } }, async (request, reply) => {
    onPlatform();
    const { token, password } = z.strictObject({ token: tokenShape, password: passwordSchema }).parse(request.body);
    // Taken as it is read, so one link cannot make two companies. Put back if making fails.
    const { rows } = await platformPool.query<{ slug: string; company: string; email: string; firstName: string; lastName: string; expiresAt: Date; termsVersion: string; acceptedAt: Date }>(
      `DELETE FROM signups WHERE token_hash = $1 AND expires_at > now()
       RETURNING slug, company, email, first_name AS "firstName", last_name AS "lastName", expires_at AS "expiresAt",
         terms_version AS "termsVersion", accepted_at AS "acceptedAt"`,
      [sha256(token)],
    );
    const waiting = rows[0];
    if (!waiting) throw new HttpError(400, 'This link is not valid or has already been used');
    try {
      const tenant = await createTenant({ ...waiting, passwordHash: await hashPassword(password) });
      request.log.info(`Company created: ${tenant.slug}`);
      return reply.code(201).send({ url: `${originFor(tenant.slug)}/login` });
    } catch (error) {
      await platformPool.query(
        `INSERT INTO signups (token_hash, slug, company, email, first_name, last_name, expires_at, terms_version, accepted_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT DO NOTHING`,
        [sha256(token), waiting.slug, waiting.company, waiting.email, waiting.firstName, waiting.lastName, waiting.expiresAt, waiting.termsVersion, waiting.acceptedAt],
      );
      throw error;
    }
  });

  /** The HTTPS proxy asks this before getting a certificate for a name. */
  // Asked by the proxy for every new name, so it is not rate limited. The proxy keeps it from outside.
  app.get('/tls-check', { config: { rateLimit: false } }, async (request, reply) => {
    if (!multiTenant()) throw new HttpError(404, 'Not found');
    const { domain } = z.object({ domain: z.string().max(253) }).parse(request.query);
    const slug = slugFromHost(domain);
    if (slug === null || (slug && (await findTenant(slug))?.status === 'active')) return { ok: true };
    return reply.code(404).send({ error: 'Not a company address' });
  });
}
