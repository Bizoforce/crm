import type { FastifyInstance, FastifyReply } from 'fastify';
import QRCode from 'qrcode';
import { z } from 'zod';
import { hashPassword, matchTotp, newTotpSecret, randomToken, sha256, verifyPassword } from '../lib/crypto.js';
import { companyProfile } from '../lib/company.js';
import { one, query } from '../lib/db.js';
import { HttpError, logActivity, requireActor, signedIn } from '../lib/http.js';
import { companyName, mailConnected, sendUnqueued } from '../lib/mail.js';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { paramId } from '../lib/records.js';
import { removeUpload, uploadDir } from './files.js';
import { calendarLinkRoutes } from './calendar-feed.js';
import { assertNotLocked, clearFailures, recordFailure } from '../lib/guard.js';
import { decrypt, encrypt } from '../lib/secrets.js';
import { webOrigin } from '../lib/tenant.js';

export const SESSION_COOKIE = 'crm_session';
const SESSION_MS = 12 * 60 * 60 * 1000;

export const passwordSchema = z.string().min(10, 'Use at least 10 characters').max(200);
const codeSchema = z.string().regex(/^\d{6}$/, 'Enter the 6 digit code');

// Used when the email is unknown, so both cases take about the same time.
const dummyHash = hashPassword(randomToken());

interface Account {
  id: number;
  email: string;
  passwordHash: string;
  active: boolean;
  totpSecret: string | null;
  totpEnabled: boolean;
  totpLastStep: number | null;
}
const accountColumns = `id, email, password_hash AS "passwordHash", active, totp_secret AS "totpSecret",
  totp_enabled AS "totpEnabled", totp_last_step AS "totpLastStep"`;

// Keys saved before this, or on a server without APP_SECRET, are plain and still work.
const sealSecret = (secret: string) => ((process.env.APP_SECRET?.length ?? 0) >= 32 ? `enc:${encrypt(secret)}` : secret);
const openSecret = (stored: string) => (stored.startsWith('enc:') ? decrypt(stored.slice(4)) : stored);

const account = async (id: number) => (await one<Account>(`SELECT ${accountColumns} FROM staff WHERE id = $1`, [id]))!;

async function startSession(reply: FastifyReply, staffId: number) {
  const token = randomToken();
  await query('INSERT INTO sessions (token_hash, staff_id, expires_at) VALUES ($1, $2, $3)', [
    sha256(token),
    staffId,
    new Date(Date.now() + SESSION_MS),
  ]);
  reply.setCookie(SESSION_COOKIE, token, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    maxAge: SESSION_MS / 1000,
  });
}

export async function authRoutes(app: FastifyInstance) {
  const limited = {
    config: { rateLimit: { max: 10, timeWindow: '5 minutes' } },
  };

  app.post('/login', limited, async (request, reply) => {
    const body = z.object({ email: z.email(), password: z.string().max(200), code: z.string().optional() }).parse(request.body);
    const who = `staff:${body.email.toLowerCase()}`;
    assertNotLocked(who);
    const staff = await one<Account>(`SELECT ${accountColumns} FROM staff WHERE email = $1`, [body.email.toLowerCase()]);
    const valid = await verifyPassword(body.password, staff?.passwordHash ?? (await dummyHash));
    if (!staff || !valid || !staff.active) {
      recordFailure(who);
      throw new HttpError(401, 'Wrong email or password');
    }

    if (staff.totpEnabled) {
      if (!body.code) return { twoFactorRequired: true };
      const step = matchTotp(openSecret(staff.totpSecret!), body.code, staff.totpLastStep);
      // The condition makes two requests with the same code unable to both succeed.
      const claimed =
        step !== null &&
        (await one('UPDATE staff SET totp_last_step = $2 WHERE id = $1 AND (totp_last_step IS NULL OR totp_last_step < $2) RETURNING id', [
          staff.id,
          step,
        ]));
      if (!claimed) {
        recordFailure(who);
        throw new HttpError(401, 'Wrong or already used code');
      }
    }

    clearFailures(who);
    await startSession(reply, staff.id);
    await query('UPDATE staff SET last_login_at = now() WHERE id = $1', [staff.id]);
    await logActivity(staff.id, 'auth.login');
    return { twoFactorRequired: false };
  });

  /**
   * Answers the same way whether or not the address belongs to anyone, and does not wait
   * for the mail server, so neither the reply nor its timing shows who has an account.
   */
  app.post('/forgot', limited, async (request) => {
    const { email } = z.object({ email: z.email() }).parse(request.body);
    if (!mailConnected()) return { emailAvailable: false };
    const token = randomToken();
    // At most one link every fifteen minutes per person, so nobody's inbox can be flooded.
    const staff = await one<{ id: number; email: string }>(
      `UPDATE staff SET reset_token_hash = $2, reset_expires_at = now() + interval '60 minutes'
       WHERE email = $1 AND active AND (reset_expires_at IS NULL OR reset_expires_at < now() + interval '45 minutes')
       RETURNING id, email`,
      [email.toLowerCase(), sha256(token)],
    );
    if (staff) {
      const from = (await companyName()) || 'CRM';
      // The key sits after "#", which browsers never send to a server, so it stays out of access logs.
      const link = `${webOrigin()}/reset#${token}`;
      void sendUnqueued(
        staff.email,
        `${from}: choose a new password`,
        `Someone asked to reset the password for this account.\n\nOpen this link within an hour to choose a new one:\n${link}\n\nIf it was not you, ignore this message. Your password has not changed.`,
      ).catch((error: Error) => request.log.error(error, 'Password reset email failed'));
      await logActivity(staff.id, 'auth.reset_requested');
    }
    return { emailAvailable: true };
  });

  app.post('/reset', limited, async (request) => {
    const body = z.object({ token: z.string().max(100), password: passwordSchema }).parse(request.body);
    const staff = await one<{ id: number }>(
      `UPDATE staff SET password_hash = $2, reset_token_hash = NULL, reset_expires_at = NULL
       WHERE reset_token_hash = $1 AND reset_expires_at > now() AND active RETURNING id`,
      [sha256(body.token), await hashPassword(body.password)],
    );
    if (!staff) throw new HttpError(400, 'This link has expired or was already used. Ask for a new one.');
    // Whoever was signed in with the old password is signed out. Two-factor still applies.
    await query('DELETE FROM sessions WHERE staff_id = $1', [staff.id]);
    await logActivity(staff.id, 'auth.password_reset');
    return { ok: true };
  });

  calendarLinkRoutes(app);

  app.post('/logout', { preHandler: signedIn }, async (request, reply) => {
    await query('DELETE FROM sessions WHERE token_hash = $1', [request.sessionHash]);
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true };
  });

  app.get('/me', { preHandler: signedIn }, async (request) => {
    const actor = requireActor(request);
    const me = await one(
      `SELECT s.id, s.email, s.first_name AS "firstName", s.last_name AS "lastName", s.is_admin AS "isAdmin",
         r.name AS role, s.totp_enabled AS "totpEnabled", s.signature, left(s.photo, 10) AS photo,
         s.phone, s.email_notifications AS "emailNotifications", s.last_login_at AS "lastLoginAt"
       FROM staff s LEFT JOIN roles r ON r.id = s.role_id WHERE s.id = $1`,
      [actor.id],
    );
    return { ...me, permissions: actor.permissions, company: await companyProfile() };
  });

  // A small PNG or JPEG, recognised by its first bytes rather than by its name.
  app.post('/photo', { preHandler: signedIn }, async (request) => {
    const actor = requireActor(request);
    const upload = await request.file({ limits: { fileSize: 1024 * 1024 } });
    if (!upload) throw new HttpError(400, 'Choose a picture');
    const bytes = await upload.toBuffer().catch(() => {
      throw new HttpError(413, 'The picture is larger than 1 MB');
    });
    const type = bytes.subarray(0, 4).toString('hex') === '89504e47' ? 'image/png' : bytes.subarray(0, 3).toString('hex') === 'ffd8ff' ? 'image/jpeg' : '';
    if (!type) throw new HttpError(400, 'Use a PNG or JPEG picture');
    const before = (await one<{ photo: string | null }>('SELECT photo FROM staff WHERE id = $1', [actor.id]))!.photo;
    const name = randomToken();
    await mkdir(uploadDir(), { recursive: true });
    await writeFile(path.join(uploadDir(), name), bytes);
    await query('UPDATE staff SET photo = $2 WHERE id = $1', [actor.id, name]);
    if (before) await removeUpload(before);
    return { ok: true };
  });

  app.delete('/photo', { preHandler: signedIn }, async (request) => {
    const actor = requireActor(request);
    const before = (await one<{ photo: string | null }>('SELECT photo FROM staff WHERE id = $1', [actor.id]))!.photo;
    await query('UPDATE staff SET photo = NULL WHERE id = $1', [actor.id]);
    if (before) await removeUpload(before);
    return { ok: true };
  });

  app.get('/photo/:id', { preHandler: signedIn }, async (request, reply) => {
    const row = await one<{ photo: string | null }>('SELECT photo FROM staff WHERE id = $1', [paramId(request)]);
    if (!row?.photo) throw new HttpError(404, 'No picture');
    const file = path.join(uploadDir(), row.photo);
    const bytes = await readFile(file);
    reply.header('Content-Type', bytes[0] === 0x89 ? 'image/png' : 'image/jpeg').header('Cache-Control', 'private, max-age=300');
    return reply.send(bytes);
  });

  /** A person's own details. The email address is the sign-in, so only an administrator changes it. */
  app.put('/profile', { preHandler: signedIn }, async (request) => {
    const actor = requireActor(request);
    const data = z
      .strictObject({
        firstName: z.string().trim().min(1).max(100),
        lastName: z.string().trim().min(1).max(100),
        phone: z.string().trim().max(50),
        emailNotifications: z.boolean(),
      })
      .partial()
      .parse(request.body);
    await query(
      `UPDATE staff SET first_name = COALESCE($2, first_name), last_name = COALESCE($3, last_name), phone = COALESCE($4, phone),
         email_notifications = COALESCE($5, email_notifications) WHERE id = $1`,
      [actor.id, data.firstName ?? null, data.lastName ?? null, data.phone ?? null, data.emailNotifications ?? null],
    );
    await logActivity(actor.id, 'auth.profile_updated');
    return { ok: true };
  });

  app.put('/signature', { preHandler: signedIn }, async (request) => {
    const { signature } = z.strictObject({ signature: z.string().trim().max(1000) }).parse(request.body);
    await query('UPDATE staff SET signature = $2 WHERE id = $1', [requireActor(request).id, signature]);
    return { ok: true };
  });

  app.put('/password', { preHandler: signedIn, ...limited }, async (request) => {
    const actor = requireActor(request);
    const body = z.object({ current: z.string().max(200), next: passwordSchema }).parse(request.body);
    const staff = await account(actor.id);
    if (!(await verifyPassword(body.current, staff.passwordHash))) throw new HttpError(400, 'Current password is wrong');
    await query('UPDATE staff SET password_hash = $2 WHERE id = $1', [actor.id, await hashPassword(body.next)]);
    // Sign out every other device.
    await query('DELETE FROM sessions WHERE staff_id = $1 AND token_hash <> $2', [actor.id, request.sessionHash]);
    await logActivity(actor.id, 'auth.password_changed');
    return { ok: true };
  });

  app.post('/2fa/setup', { preHandler: signedIn }, async (request) => {
    const staff = await account(requireActor(request).id);
    if (staff.totpEnabled) throw new HttpError(400, 'Two-factor is already on');
    const secret = newTotpSecret();
    await query('UPDATE staff SET totp_secret = $2 WHERE id = $1', [staff.id, sealSecret(secret)]);
    const uri = `otpauth://totp/CRM:${encodeURIComponent(staff.email)}?secret=${secret}&issuer=CRM`;
    return { secret, qr: await QRCode.toDataURL(uri) };
  });

  app.post('/2fa/enable', { preHandler: signedIn, ...limited }, async (request) => {
    const actor = requireActor(request);
    const { code } = z.object({ code: codeSchema }).parse(request.body);
    const staff = await account(actor.id);
    const step = staff.totpSecret ? matchTotp(openSecret(staff.totpSecret), code, null) : null;
    if (step === null) throw new HttpError(400, 'Wrong code');
    await query('UPDATE staff SET totp_enabled = true, totp_last_step = $2 WHERE id = $1', [staff.id, step]);
    await logActivity(actor.id, 'auth.2fa_enabled');
    return { ok: true };
  });

  app.post('/2fa/disable', { preHandler: signedIn, ...limited }, async (request) => {
    const actor = requireActor(request);
    const { password } = z.object({ password: z.string().max(200) }).parse(request.body);
    const staff = await account(actor.id);
    if (!(await verifyPassword(password, staff.passwordHash))) throw new HttpError(400, 'Password is wrong');
    await query('UPDATE staff SET totp_enabled = false, totp_secret = NULL, totp_last_step = NULL WHERE id = $1', [staff.id]);
    await logActivity(actor.id, 'auth.2fa_disabled');
    return { ok: true };
  });
}
