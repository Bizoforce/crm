// The rest of the super admin screen: one company's page, help for its administrators, sign-ups
// that are waiting, and the platform's own settings. From a company's records only its
// administrators' accounts are read, so that they can be helped back in.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { randomToken, sha256 } from '../lib/crypto.js';
import { forgetPool, one, platformPool, query } from '../lib/db.js';
import { HttpError, logActivity } from '../lib/http.js';
import { auditPlatform } from '../lib/platform-admin.js';
import { platformMail, senderFor } from '../lib/platform-mail.js';
import { captchaSettings, removeSetting, savedMail, saveCaptcha, saveMail, saveSignupSettings, signupSettings } from '../lib/platform-settings.js';
import { createTenant, findTenant, forgetTenants, isBroken, type TenantRow } from '../lib/platform.js';
import { inTenant, originFor, SLUG } from '../lib/tenant.js';
import { defaultStorageMb, storedBytes } from './files.js';
import { verifyTurnstile } from './integrations.js';
import { confirmationMail } from './platform.js';

const rows = async <Row extends object>(sql: string, params: unknown[] = []) => (await platformPool.query<Row>(sql, params)).rows;

export async function figures(tenant: TenantRow) {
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

const slugParam = (request: FastifyRequest) => z.object({ slug: z.string().regex(SLUG, 'No such company') }).parse(request.params).slug;
const idParam = (request: FastifyRequest) => z.object({ id: z.coerce.number().int().positive().max(2_147_483_647) }).parse(request.params).id;

async function company(slug: string) {
  forgetTenants();
  const tenant = await findTenant(slug);
  if (!tenant) throw new HttpError(404, 'No such company');
  return tenant;
}

async function administrators(tenant: TenantRow) {
  if (tenant.status === 'creating') return null;
  try {
    return await inTenant(tenant, () =>
      query(
        `SELECT id, email, concat_ws(' ', first_name, last_name) AS name, active, totp_enabled AS "twoFactor", last_login_at AS "lastSignIn"
         FROM staff WHERE is_admin ORDER BY id`,
      ),
    );
  } catch {
    return null;
  } finally {
    if (tenant.status === 'suspended') await forgetPool(tenant.database);
  }
}

/** An active administrator of a company that is switched on: the only people helped from here. */
async function administrator(request: FastifyRequest) {
  const tenant = await company(slugParam(request));
  if (tenant.status !== 'active') throw new HttpError(409, 'Switch the company on first');
  const person = await inTenant(tenant, () =>
    one<{ id: number; email: string }>('SELECT id, email FROM staff WHERE id = $1 AND is_admin AND active', [idParam(request)]),
  );
  if (!person) throw new HttpError(404, 'No active administrator was found');
  return { tenant, person };
}

async function mailer(log: (message: string) => void) {
  const send = await platformMail(log);
  if (!send) throw new HttpError(503, 'Set up the platform’s mail server under Settings first');
  return send;
}

const failedMail = (error: Error) => {
  throw new HttpError(502, `The message could not be sent: ${error.message.slice(0, 200)}`);
};

const limits = z.strictObject({
  notes: z.string().trim().max(5000),
  maxUsers: z.number().int().min(1).max(100_000).nullable(),
  storageMb: z.number().int().min(1).max(1_000_000).nullable(),
});

const codeShape = z.string().regex(/^\d{6}$/, 'Enter the 6 digit code');

const mailShape = z.strictObject({
  host: z.string().trim().toLowerCase().min(1).max(200).regex(/^[a-z0-9.:-]+$/, 'That is not a server name'),
  port: z.number().int().min(1).max(65_535),
  secure: z.boolean(),
  user: z.string().trim().max(200),
  password: z.string().max(500),
  from: z.string().trim().min(3).max(200).regex(/^[^\r\n]*@[^\r\n]*$/, 'Enter the sender, such as CRM <no-reply@example.com>'),
  code: codeShape,
});

export function manageRoutes(
  app: FastifyInstance,
  operator: (request: FastifyRequest) => Promise<string>,
  /** Asks for a fresh authenticator code, for changes a stolen session must not be able to make. */
  confirmCode: (email: string, code: string) => Promise<void>,
) {
  const limited = { config: { rateLimit: { max: 10, timeWindow: '5 minutes' } } };
  const codeOnly = (request: FastifyRequest) => z.strictObject({ code: codeShape }).parse(request.body).code;

  // ---- One company ----

  app.get('/companies/:slug', async (request) => {
    await operator(request);
    const tenant = await company(slugParam(request));
    const [stored] = await rows<{ notes: string; termsVersion: string; termsAcceptedAt: Date | null }>(
      'SELECT notes, terms_version AS "termsVersion", terms_accepted_at AS "termsAcceptedAt" FROM tenants WHERE slug = $1',
      [tenant.slug],
    );
    return {
      slug: tenant.slug,
      name: tenant.name,
      address: originFor(tenant.slug),
      status: tenant.status,
      needsUpdate: isBroken(tenant.slug),
      ownerEmail: tenant.ownerEmail,
      createdAt: tenant.createdAt,
      maxUsers: tenant.maxUsers ?? null,
      storageMb: tenant.storageMb ?? null,
      defaultStorageMb: defaultStorageMb(),
      ...stored,
      ...(await figures(tenant)),
      administrators: await administrators(tenant),
      history: await rows(
        `SELECT id, at, email, action, detail FROM platform_audit WHERE detail = $1 OR starts_with(detail, $1 || ':') ORDER BY id DESC LIMIT 50`,
        [tenant.slug],
      ),
    };
  });

  app.put('/companies/:slug', async (request) => {
    const email = await operator(request);
    const slug = slugParam(request);
    const body = limits.parse(request.body);
    const saved = await rows('UPDATE tenants SET notes = $2, max_users = $3, storage_mb = $4 WHERE slug = $1 RETURNING slug', [
      slug,
      body.notes,
      body.maxUsers,
      body.storageMb,
    ]);
    if (!saved.length) throw new HttpError(404, 'No such company');
    forgetTenants();
    await auditPlatform(email, 'company.limits', `${slug}: users ${body.maxUsers ?? 'unlimited'}, storage ${body.storageMb ?? 'usual'} MB`);
    return { ok: true };
  });

  /** The link goes to the administrator's own address. The operator never sees it. */
  app.post('/companies/:slug/administrators/:id/reset-password', limited, async (request) => {
    const email = await operator(request);
    const { tenant, person } = await administrator(request);
    const send = await mailer((message) => request.log.warn(message));
    const token = randomToken();
    await inTenant(tenant, async () => {
      await query("UPDATE staff SET reset_token_hash = $2, reset_expires_at = now() + interval '60 minutes' WHERE id = $1", [person.id, sha256(token)]);
      // Written in the company's own log too, where its people can see it.
      await logActivity(person.id, 'platform.password_reset_sent', 'Sent by the platform’s support');
    });
    await send(
      person.email,
      `${tenant.name}: choose a new password`,
      `Support sent you this link so you can choose a new password. Open it within an hour:\n${originFor(tenant.slug)}/reset#${token}\n\nIf you did not ask for help, ignore this message. Your password has not changed.`,
    ).catch(failedMail);
    await auditPlatform(email, 'company.password_reset', `${tenant.slug}: ${person.email}`);
    return { ok: true };
  });

  /** For a lost authenticator. The password stays as it is, and is still needed to sign in. */
  app.post('/companies/:slug/administrators/:id/reset-2fa', limited, async (request) => {
    const email = await operator(request);
    const code = codeOnly(request);
    const { tenant, person } = await administrator(request);
    const send = await mailer((message) => request.log.warn(message));
    await confirmCode(email, code);
    await inTenant(tenant, async () => {
      await query('UPDATE staff SET totp_enabled = false, totp_secret = NULL, totp_last_step = NULL WHERE id = $1', [person.id]);
      await query('DELETE FROM sessions WHERE staff_id = $1', [person.id]);
      await logActivity(person.id, 'platform.2fa_reset', 'Turned off by the platform’s support');
    });
    await auditPlatform(email, 'company.2fa_reset', `${tenant.slug}: ${person.email}`);
    // The change stands even if the notice cannot be sent.
    let told = true;
    await send(
      person.email,
      `${tenant.name}: two-factor sign-in was turned off`,
      `Support turned off two-factor sign-in on your account. Sign in and set it up again:\n${originFor(tenant.slug)}/login\n\nIf you did not ask for this, change your password and contact us.`,
    ).catch((error: Error) => {
      told = false;
      request.log.error(error, 'Two-factor notice failed');
    });
    return { ok: true, told };
  });

  // ---- Sign-ups that have not become companies ----

  app.get('/signups', async (request) => {
    await operator(request);
    return rows(
      `SELECT id, slug, company, email, concat_ws(' ', first_name, last_name) AS name, confirmed_at AS "confirmedAt", expires_at AS "expiresAt"
       FROM signups WHERE expires_at > now() ORDER BY confirmed_at NULLS LAST, id DESC LIMIT 200`,
    );
  });

  app.post('/signups/:id/resend', limited, async (request) => {
    const email = await operator(request);
    const id = idParam(request);
    const send = await mailer((message) => request.log.warn(message));
    const token = randomToken();
    // A new link; the one sent before stops working.
    const [found] = await rows<{ email: string; slug: string }>(
      `UPDATE signups SET token_hash = $2, expires_at = now() + interval '24 hours' WHERE id = $1 AND confirmed_at IS NULL RETURNING email, slug`,
      [id, sha256(token)],
    );
    if (!found) throw new HttpError(404, 'That sign-up is not waiting for confirmation');
    await send(found.email, ...confirmationMail(token)).catch(failedMail);
    await auditPlatform(email, 'signup.resent', `${found.slug}: ${found.email}`);
    return { ok: true };
  });

  app.post('/signups/:id/approve', async (request) => {
    const email = await operator(request);
    const id = idParam(request);
    // Taken as it is read, so that it cannot be approved twice. Put back if making fails.
    const [waiting] = await rows<Record<string, unknown> & { slug: string; company: string; email: string }>(
      `DELETE FROM signups WHERE id = $1 AND confirmed_at IS NOT NULL AND expires_at > now()
       RETURNING token_hash, slug, company, email, first_name, last_name, expires_at, terms_version, accepted_at, confirmed_at, chosen_password`,
      [id],
    );
    if (!waiting) throw new HttpError(404, 'That sign-up is not waiting for approval');
    try {
      await createTenant({
        slug: waiting.slug,
        company: waiting.company,
        email: waiting.email,
        firstName: waiting.first_name as string,
        lastName: waiting.last_name as string,
        passwordHash: waiting.chosen_password as string,
        termsVersion: waiting.terms_version as string,
        acceptedAt: waiting.accepted_at as Date | null,
      });
    } catch (error) {
      const columns = Object.keys(waiting);
      await platformPool.query(
        `INSERT INTO signups (${columns.join(', ')}) VALUES (${columns.map((_, index) => `$${index + 1}`).join(', ')}) ON CONFLICT DO NOTHING`,
        columns.map((column) => waiting[column]),
      );
      throw error;
    }
    await auditPlatform(email, 'company.approved', waiting.slug);
    let told = true;
    const send = await platformMail((message) => request.log.warn(message));
    await send?.(waiting.email, 'Your CRM is ready', `Sign in with the password you chose:\n${originFor(waiting.slug)}/login`).catch((error: Error) => {
      told = false;
      request.log.error(error, 'Approval email failed');
    });
    return { ok: true, told: told && !!send };
  });

  app.delete('/signups/:id', async (request) => {
    const email = await operator(request);
    const [gone] = await rows<{ slug: string; email: string }>('DELETE FROM signups WHERE id = $1 RETURNING slug, email', [idParam(request)]);
    if (!gone) throw new HttpError(404, 'No such sign-up');
    await auditPlatform(email, 'signup.removed', `${gone.slug}: ${gone.email}`);
    return { ok: true };
  });

  // ---- Platform settings ----

  app.get('/settings', async (request) => {
    await operator(request);
    const saved = await savedMail();
    const captcha = await captchaSettings();
    const fromFile = !!(process.env.PLATFORM_SMTP_URL && process.env.PLATFORM_MAIL_FROM);
    return {
      signup: await signupSettings(),
      // Passwords and secrets are never sent back.
      mail: saved
        ? { source: 'screen', host: saved.host, port: saved.port, secure: saved.secure, user: saved.user, from: saved.from }
        : { source: fromFile ? 'file' : 'none', host: '', port: 587, secure: false, user: '', from: process.env.PLATFORM_MAIL_FROM ?? '' },
      captcha: { source: captcha?.source ?? 'none', siteKey: captcha?.siteKey ?? '' },
    };
  });

  app.put('/settings/signup', async (request) => {
    const email = await operator(request);
    const body = z.strictObject({ open: z.boolean(), approval: z.boolean() }).parse(request.body);
    await saveSignupSettings(body.open, body.approval);
    await auditPlatform(email, 'settings.signup', `${body.open ? 'open' : 'closed'}${body.approval ? ', approval needed' : ''}`);
    return { ok: true };
  });

  const testMessage = ['CRM platform test message', 'The platform can send mail.'] as const;

  /** Saves only if a test message to the operator gets through. */
  app.put('/settings/mail', limited, async (request) => {
    const email = await operator(request);
    const { code, ...body } = mailShape.parse(request.body);
    const before = await savedMail();
    // A stored password is only ever given to the server it was typed for.
    if (!body.password && body.user) {
      if (before?.host !== body.host || before.port !== body.port || before.user !== body.user) throw new HttpError(400, 'Type the password');
      body.password = before.password;
    }
    // Sign-up links and password links go through this server.
    await confirmCode(email, code);
    await senderFor(body)(email, ...testMessage).catch(failedMail);
    await saveMail(body);
    await auditPlatform(email, 'settings.mail', `${body.host}:${body.port}`);
    return { ok: true };
  });

  app.post('/settings/mail/test', limited, async (request) => {
    const email = await operator(request);
    const send = await mailer((message) => request.log.warn(message));
    await send(email, ...testMessage).catch(failedMail);
    return { ok: true, to: email };
  });

  app.post('/settings/mail/remove', limited, async (request) => {
    const email = await operator(request);
    await confirmCode(email, codeOnly(request));
    await removeSetting('mail');
    await auditPlatform(email, 'settings.mail', 'removed');
    return { ok: true };
  });

  /** Saves only if the box, drawn with the new site key, passes with the new secret. */
  app.put('/settings/captcha', limited, async (request) => {
    const email = await operator(request);
    const body = z
      .strictObject({ siteKey: z.string().trim().min(10).max(200), secret: z.string().trim().min(10).max(200), answer: z.string().max(4000), code: codeShape })
      .parse(request.body);
    await verifyTurnstile(body.secret, body.answer, request.ip);
    await confirmCode(email, body.code);
    await saveCaptcha({ siteKey: body.siteKey, secret: body.secret });
    await auditPlatform(email, 'settings.captcha', 'saved');
    return { ok: true };
  });

  app.post('/settings/captcha/remove', limited, async (request) => {
    const email = await operator(request);
    await confirmCode(email, codeOnly(request));
    await removeSetting('captcha');
    await auditPlatform(email, 'settings.captcha', 'removed');
    return { ok: true };
  });
}
