// What a contact does for themselves and their company in the portal: their own details,
// colleagues (primary contact only), uploading files and seeing subscriptions. Every query is
// limited to the signed-in contact's customer. A staff preview session can only read:
// signedInContact refuses anything else.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { randomToken, sha256 } from '../lib/crypto.js';
import { one, query, transaction } from '../lib/db.js';
import { HttpError, logActivity } from '../lib/http.js';
import { companyName, mailConnected, sendUnqueued } from '../lib/mail.js';
import { notify } from '../lib/notify.js';
import { email, paramId, text } from '../lib/records.js';
import { removeUpload, saveUpload } from './files.js';
import { PORTAL_SECTIONS, signedInContact } from './portal.js';
import { webOrigin } from '../lib/tenant.js';

type Contact = Awaited<ReturnType<typeof signedInContact>>;
type Section = (typeof PORTAL_SECTIONS)[number];

const SETUP_DAYS = 7;
const MAX_UPLOADS = 200;
const limited = { config: { rateLimit: { max: 20, timeWindow: '10 minutes' } } };
const access = z.array(z.enum(PORTAL_SECTIONS)).max(PORTAL_SECTIONS.length);

async function primary(request: FastifyRequest) {
  const contact = await signedInContact(request);
  if (!contact.isPrimary) throw new HttpError(403, 'Only your company’s primary contact can manage colleagues');
  return contact;
}

const colleagues = (contact: Contact) =>
  query(
    `SELECT id, first_name AS "firstName", last_name AS "lastName", email, phone, title, is_primary AS "isPrimary", active,
       portal_access AS access, password_hash IS NOT NULL AS enabled,
       (setup_token_hash IS NOT NULL AND setup_expires_at > now()) AS invited
     FROM contacts WHERE customer_id = $1 ORDER BY is_primary DESC, id`,
    [contact.customerId],
  );

/** A colleague of the same company, never the primary contact themselves. */
async function colleague(request: FastifyRequest) {
  const me = await primary(request);
  const row = await one<{ id: number; email: string; active: boolean; access: Section[]; enabled: boolean }>(
    `SELECT id, email, active, portal_access AS access, password_hash IS NOT NULL AS enabled FROM contacts
     WHERE id = $1 AND customer_id = $2 AND id <> $3 AND NOT is_primary`,
    [paramId(request), me.customerId, me.id],
  );
  if (!row) throw new HttpError(404, 'Colleague not found');
  return { me, row };
}

/** Nobody can hand out a section they do not have. */
function assertOwn(me: Contact, wanted: Section[]) {
  if (wanted.some((section) => !me.access.includes(section))) throw new HttpError(403, 'You cannot give access you do not have yourself');
}

/**
 * A one-time link to choose a password. It is emailed to the colleague when email is set up;
 * otherwise it is returned for the primary contact to pass on.
 */
async function invite(request: FastifyRequest, contactId: number, to: string, sections: Section[]) {
  const token = randomToken();
  const given = await query(
    `UPDATE contacts SET portal_access = $2, setup_token_hash = $3, setup_expires_at = now() + make_interval(days => $4)
     WHERE id = $1 AND password_hash IS NULL AND active AND NOT portal_blocked RETURNING id`,
    [contactId, JSON.stringify(sections), sha256(token), SETUP_DAYS],
  );
  if (!given.length) throw new HttpError(409, 'This colleague cannot be invited. Ask us.');
  const path = `/portal/setup/${token}`;
  if (!mailConnected()) return { emailed: false, path, days: SETUP_DAYS };
  const from = (await companyName()) || 'Customer portal';
  try {
    await sendUnqueued(
      to,
      `${from}: your portal sign-in`,
      `A colleague added you to the ${from} customer portal.\n\nChoose a password within ${SETUP_DAYS} days:\n${webOrigin()}${path}`,
    );
  } catch (error) {
    request.log.error(error, 'Portal invitation email failed');
    throw new HttpError(502, 'The invitation email could not be sent. Try again later.');
  }
  return { emailed: true, days: SETUP_DAYS };
}

export async function portalSelfRoutes(app: FastifyInstance) {
  app.get('/profile', async (request) => {
    const contact = await signedInContact(request);
    return one('SELECT first_name AS "firstName", last_name AS "lastName", email, phone FROM contacts WHERE id = $1', [contact.id]);
  });

  // The email is the sign-in, so it stays in staff hands.
  app.put('/profile', limited, async (request) => {
    const contact = await signedInContact(request);
    const data = z.strictObject({ firstName: text(100).min(1), lastName: text(100), phone: text(50) }).parse(request.body);
    await query('UPDATE contacts SET first_name = $2, last_name = $3, phone = $4 WHERE id = $1', [contact.id, data.firstName, data.lastName, data.phone]);
    await logActivity(null, 'portal.profile_updated', contact.email);
    return { ok: true };
  });

  app.get('/colleagues', async (request) => {
    const me = await primary(request);
    return { access: me.access, colleagues: await colleagues(me) };
  });

  app.post('/colleagues', limited, async (request, reply) => {
    const me = await primary(request);
    const data = z
      .strictObject({
        firstName: text(100).min(1),
        lastName: text(100).default(''),
        email: email.refine((value) => value !== '', 'Give their email'),
        phone: text(50).default(''),
        title: text(100).default(''),
        access: access.default([]),
      })
      .parse(request.body);
    assertOwn(me, data.access);
    const taken = () => new HttpError(409, 'That email address cannot be used here');
    if (await one('SELECT 1 FROM contacts WHERE lower(email) = lower($1)', [data.email])) throw taken();
    const created = await one<{ id: number }>(
      `INSERT INTO contacts (customer_id, first_name, last_name, email, phone, title) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT DO NOTHING RETURNING id`,
      [me.customerId, data.firstName, data.lastName, data.email, data.phone, data.title],
    );
    if (!created) throw taken();
    const admins = await query<{ id: number }>('SELECT staff_id AS id FROM customer_admins WHERE customer_id = $1', [me.customerId]);
    await notify(admins.map((row) => row.id), `${me.name} added a contact to ${me.company}: ${data.firstName} ${data.lastName}`, `/customers/${me.customerId}`);
    await logActivity(null, 'portal.colleague_added', data.email);
    const invitation = await invite(request, created.id, data.email, data.access);
    return reply.code(201).send({ invitation, colleagues: await colleagues(me) });
  });

  app.patch('/colleagues/:id', limited, async (request) => {
    const { me, row } = await colleague(request);
    const data = z
      .strictObject({
        firstName: text(100).min(1),
        lastName: text(100),
        phone: text(50),
        title: text(100),
        access,
        // A colleague can be removed here; bringing one back is for staff, who may have had a reason.
        active: z.literal(false),
      })
      .partial()
      .parse(request.body);
    let sections: Section[] | null = null;
    if (data.access) {
      if (await one('SELECT 1 FROM contacts WHERE id = $1 AND portal_blocked', [row.id])) {
        throw new HttpError(409, 'We removed portal access from this colleague. Ask us if it should be given back.');
      }
      assertOwn(me, data.access);
      // Sections the primary contact lacks were given by staff and are left as they are.
      sections = [...new Set([...data.access, ...row.access.filter((section) => !me.access.includes(section))])];
    }
    await query(
      `UPDATE contacts SET first_name = COALESCE($2, first_name), last_name = COALESCE($3, last_name), phone = COALESCE($4, phone),
         title = COALESCE($5, title), portal_access = COALESCE($6::jsonb, portal_access), active = active AND $7 WHERE id = $1`,
      [row.id, data.firstName ?? null, data.lastName ?? null, data.phone ?? null, data.title ?? null, sections && JSON.stringify(sections), data.active !== false],
    );
    if (data.active === false) {
      await query('DELETE FROM portal_sessions WHERE contact_id = $1', [row.id]);
      await query('UPDATE contacts SET setup_token_hash = NULL, setup_expires_at = NULL WHERE id = $1', [row.id]);
    }
    await logActivity(null, data.active === false ? 'portal.colleague_removed' : 'portal.colleague_updated', row.email);
    return colleagues(me);
  });

  /** A new link, only for a colleague who has not chosen a password yet. */
  app.post('/colleagues/:id/invite', limited, async (request) => {
    const { me, row } = await colleague(request);
    if (row.enabled) throw new HttpError(409, 'This colleague already signs in. Ask us if they need a new password link.');
    if (!row.active || !row.email) throw new HttpError(409, 'This colleague cannot be invited');
    const { access: wanted } = z.strictObject({ access }).parse(request.body);
    assertOwn(me, wanted);
    await logActivity(null, 'portal.colleague_invited', row.email);
    // Whoever holds the link signs in as them, so it carries only what was just chosen.
    return invite(request, row.id, row.email, wanted);
  });

  app.post('/files', limited, async (request, reply) => {
    const contact = await signedInContact(request);
    const upload = await saveUpload(request);
    try {
      await transaction(async (client) => {
        // Counted under a lock on the company, so that uploads at once cannot pass the limit.
        await client.query('SELECT 1 FROM customers WHERE id = $1 FOR UPDATE', [contact.customerId]);
        const counted = await client.query('SELECT count(*)::int AS n FROM attachments WHERE customer_id = $1 AND uploaded_by_contact IS NOT NULL', [contact.customerId]);
        if (counted.rows[0].n >= MAX_UPLOADS) throw new HttpError(409, 'Your company has reached the limit of uploaded files. Ask us to make room.');
        await client.query(
          `INSERT INTO attachments (customer_id, name, stored_name, size, shared, uploaded_by_contact) VALUES ($1, $2, $3, $4, true, $5)`,
          [contact.customerId, upload.name, upload.storedName, upload.size, contact.id],
        );
      });
    } catch (error) {
      await removeUpload(upload.storedName);
      throw error;
    }
    const admins = await query<{ id: number }>('SELECT staff_id AS id FROM customer_admins WHERE customer_id = $1', [contact.customerId]);
    await notify(admins.map((row) => row.id), `${contact.name} (${contact.company}) uploaded a file`, `/customers/${contact.customerId}`, { email: true });
    await logActivity(null, 'portal.file_uploaded', `${upload.name} (customers #${contact.customerId})`);
    return reply.code(201).send({ ok: true });
  });

  app.get('/subscriptions', async (request) => {
    const contact = await signedInContact(request, 'invoices');
    return query(
      `SELECT s.id, s.name, s.status, s.interval_months AS "intervalMonths", s.interval_unit AS "intervalUnit", s.start_date AS "startDate",
         c.code AS currency,
         (SELECT sum((l ->> 'quantity')::numeric * (l ->> 'rate')::numeric)::numeric(15,2)::text FROM jsonb_array_elements(s.lines) l) AS amount,
         -- interval_months holds the count; interval_unit says whether it counts months or weeks.
         CASE WHEN s.status = 'active' THEN (s.start_date + make_interval(
           months => CASE s.interval_unit WHEN 'month' THEN s.interval_months * s.periods_billed ELSE 0 END,
           weeks => CASE s.interval_unit WHEN 'week' THEN s.interval_months * s.periods_billed ELSE 0 END))::date END AS "nextDate"
       FROM subscriptions s JOIN currencies c ON c.id = s.currency_id WHERE s.customer_id = $1 ORDER BY s.id DESC LIMIT 100`,
      [contact.customerId],
    );
  });
}
