// Staff side of outside access (portal invitations, view links, web forms), and the
// no-sign-in pages those links and forms open.
import { createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { companyName, queueEmail } from '../lib/mail.js';
import { companyToday } from '../lib/company.js';
import { assertStorageRoom, removeUpload, uploadDir } from './files.js';
import { z } from 'zod';
import { randomToken, sha256 } from '../lib/crypto.js';
import { one, pool, query, transaction } from '../lib/db.js';
import { allow, HttpError, logActivity, requireActor } from '../lib/http.js';
import { can, type Feature } from '../lib/permissions.js';
import { email, id, insertRow, paramId, requireRecord, text, updateRow, signatureInput } from '../lib/records.js';
import { outsideDocument, respond } from './portal-shared.js';
import { PORTAL_COOKIE, PORTAL_SECTIONS } from './portal.js';
import { announceTicket } from './tickets.js';
import { isBlocked } from './ticket-extras.js';
import { notify } from '../lib/notify.js';
import { payInput, startPayment } from './online-payments.js';
import { documentsPdf, type PrintedDocument } from '../lib/pdf.js';
import { requireCaptcha } from './integrations.js';
import { webOrigin } from '../lib/tenant.js';

const LINK_DAYS = 30;
const SETUP_DAYS = 7;
const limited = { config: { rateLimit: { max: 30, timeWindow: '10 minutes' } } };

const LINKABLE = { proposal: 'proposals', estimate: 'estimates', invoice: 'invoices' } as const;

async function requireContact(request: FastifyRequest) {
  const { actor, recordId } = await requireRecord(request, 'customers', 'edit');
  const contact = await one<{ id: number; email: string; active: boolean }>(
    'SELECT id, email, active FROM contacts WHERE id = $1 AND customer_id = $2',
    [paramId(request, 'contactId'), recordId],
  );
  if (!contact) throw new HttpError(404, 'Contact not found');
  return { actor, contact };
}

export async function accessRoutes(app: FastifyInstance) {
  app.get('/customers/:id', async (request) => {
    const { recordId } = await requireRecord(request, 'customers', 'edit');
    return query(
      `SELECT id, concat_ws(' ', first_name, last_name) AS name, email, portal_access AS access,
         password_hash IS NOT NULL AS enabled, (setup_token_hash IS NOT NULL AND setup_expires_at > now()) AS invited
       FROM contacts WHERE customer_id = $1 ORDER BY id`,
      [recordId],
    );
  });

  /** Sets what a contact may see and returns a one-time link to choose a password. */
  app.post('/customers/:id/contacts/:contactId', async (request) => {
    const { actor, contact } = await requireContact(request);
    const { access } = z.strictObject({ access: z.array(z.enum(PORTAL_SECTIONS)) }).parse(request.body);
    // The reply carries a link that signs in as the contact, so it must not give more than the giver has.
    const needs = { invoices: 'invoices', estimates: 'estimates', proposals: 'proposals', contracts: 'contracts', projects: 'projects', tickets: 'tickets' } as const;
    const lacking = access.find((section) => !can(actor, needs[section], 'view') && !can(actor, needs[section], 'view_own'));
    if (lacking) throw new HttpError(403, `You cannot give access to ${lacking}: you do not have it yourself`);
    if (!actor.isAdmin && (await one('SELECT 1 FROM contacts WHERE id = $1 AND password_hash IS NOT NULL', [contact.id]))) {
      throw new HttpError(403, 'This contact already signs in. Only an administrator can issue a new password link.');
    }
    if (!actor.isAdmin && (await one('SELECT 1 FROM contacts WHERE id = $1 AND portal_blocked', [contact.id]))) {
      throw new HttpError(403, 'Portal access was removed from this contact. Only an administrator can give it back.');
    }
    if (!contact.email) throw new HttpError(400, 'Give the contact an email address first');
    if (!contact.active) throw new HttpError(400, 'This contact is inactive');
    const token = randomToken();
    await query(
      `UPDATE contacts SET portal_access = $2, setup_token_hash = $3, setup_expires_at = now() + make_interval(days => $4), portal_blocked = false WHERE id = $1`,
      [contact.id, JSON.stringify(access), sha256(token), SETUP_DAYS],
    );
    await logActivity(actor.id, 'portal.invited', contact.email);
    return { path: `/portal/setup/${token}`, days: SETUP_DAYS };
  });

  /** Lets an administrator see the portal as a contact does, for half an hour, without changing anything. */
  app.post('/customers/:id/contacts/:contactId/preview', async (request, reply) => {
    const { actor, contact } = await requireContact(request);
    if (!actor.isAdmin) throw new HttpError(403, 'Only an administrator can preview the portal');
    const enabled = await one(
      `SELECT 1 FROM contacts k JOIN customers c ON c.id = k.customer_id
       WHERE k.id = $1 AND k.active AND c.active AND k.password_hash IS NOT NULL`,
      [contact.id],
    );
    if (!enabled) throw new HttpError(409, 'This contact cannot sign in yet, so there is nothing to preview');
    const token = randomToken();
    await query(`INSERT INTO portal_sessions (token_hash, contact_id, expires_at, preview) VALUES ($1, $2, now() + interval '30 minutes', true)`, [
      sha256(token),
      contact.id,
    ]);
    reply.setCookie(PORTAL_COOKIE, token, {
      path: '/api/portal',
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      maxAge: 1800,
    });
    await logActivity(actor.id, 'portal.previewed', contact.email);
    return { ok: true };
  });

  app.delete('/customers/:id/contacts/:contactId', async (request) => {
    const { actor, contact } = await requireContact(request);
    await query(
      `UPDATE contacts SET password_hash = NULL, portal_access = '[]', setup_token_hash = NULL, setup_expires_at = NULL, portal_blocked = true WHERE id = $1`,
      [contact.id],
    );
    await query('DELETE FROM portal_sessions WHERE contact_id = $1', [contact.id]);
    await logActivity(actor.id, 'portal.removed', contact.email);
    return { ok: true };
  });

  /** A private link to view one document without signing in. Making a new one cancels the old. */
  app.post('/documents/:id/link', async (request) => {
    const actor = requireActor(request);
    const documentId = paramId(request);
    const document = await one<{ kind: string; status: string; createdBy: number | null; customerId: number | null }>(
      'SELECT kind, status, created_by AS "createdBy", customer_id AS "customerId" FROM documents WHERE id = $1',
      [documentId],
    );
    const feature = document && (LINKABLE[document.kind as keyof typeof LINKABLE] as Feature | undefined);
    if (!document || !feature) throw new HttpError(404, 'Document not found');
    if (!can(actor, feature, 'edit')) throw new HttpError(403, 'You do not have permission for this');
    const looksAfter =
      document.createdBy === actor.id ||
      !!(await one('SELECT 1 FROM customer_admins WHERE customer_id = $1 AND staff_id = $2', [document.customerId, actor.id]));
    if (!can(actor, feature, 'view') && !(can(actor, feature, 'view_own') && looksAfter)) throw new HttpError(404, 'Document not found');
    if (['draft', 'cancelled'].includes(document.status)) throw new HttpError(409, 'Mark it as sent first');
    const token = randomToken();
    await query('UPDATE documents SET view_token_hash = $2, view_expires_at = now() + make_interval(days => $3) WHERE id = $1', [
      documentId,
      sha256(token),
      LINK_DAYS,
    ]);
    // "Replaces any earlier one" includes the links that were emailed.
    await query('DELETE FROM document_links WHERE document_id = $1', [documentId]);
    await logActivity(actor.id, 'document.link_created', `#${documentId}`);
    return { path: `/view/${token}`, days: LINK_DAYS };
  });

  const setup = { preHandler: allow('crm_setup', 'edit') };

  app.get('/forms', setup, async () => ({
    forms: await query(
      `SELECT id, name, kind, token, department_id AS "departmentId", source_id AS "sourceId", assigned_to AS "assignedTo", active
       FROM web_forms ORDER BY id`,
    ),
    departments: await query('SELECT id, name FROM departments ORDER BY name'),
    sources: await query('SELECT id, name FROM lead_sources ORDER BY name'),
    staff: await query("SELECT id, concat_ws(' ', first_name, last_name) AS name FROM staff WHERE active ORDER BY name"),
  }));

  app.post('/forms', setup, async (request, reply) => {
    const data = z
      .strictObject({
        name: text(80).min(1),
        kind: z.enum(['lead', 'ticket', 'estimate']),
        departmentId: id.nullable().default(null),
        sourceId: id.nullable().default(null),
        assignedTo: id.nullable().default(null),
      })
      .parse(request.body);
    if (data.kind === 'ticket' && !data.departmentId) throw new HttpError(400, 'Choose a department for ticket forms');
    await insertRow(
      pool,
      'web_forms',
      { name: 'name', kind: 'kind', departmentId: 'department_id', sourceId: 'source_id', assignedTo: 'assigned_to', token: 'token' },
      { ...data, token: randomToken() },
    );
    return reply.code(201).send({ ok: true });
  });

  app.patch('/forms/:id', setup, async (request) => {
    const data = z.strictObject({ active: z.boolean() }).parse(request.body);
    await updateRow(pool, 'web_forms', { active: 'active' }, paramId(request), data);
    return { ok: true };
  });
}

const submission = z.strictObject({
  name: text(200).min(1),
  email,
  phone: text(50).default(''),
  company: text(200).default(''),
  subject: text(200).default(''),
  message: text(5000).default(''),
  // A field people never see. Anything in it came from a bot.
  website: z.string().max(200).default(''),
  captcha: z.string().max(4000).default(''),
});

// What a stranger may send with an estimate request. It is only ever downloaded, never shown.
const ATTACHABLE = /\.(pdf|docx?|xlsx?|odt|ods|txt|csv|png|jpe?g)$/i;
const ATTACHMENT_BYTES = 5 * 1024 * 1024;
/** Files accepted from the public in a day, from everyone together. */
const PUBLIC_FILES_A_DAY = 50;

/** Reads a form sent with a file. The stored name is made up here; theirs is only a label. */
async function readUpload(request: FastifyRequest, fileAllowed: boolean) {
  const fields: Record<string, string> = {};
  let file: { name: string; stored: string } | null = null;
  try {
    for await (const part of request.parts({ limits: { fileSize: ATTACHMENT_BYTES, files: 1, fields: 12, fieldSize: 20_000 } })) {
      if (part.type === 'field') {
        fields[part.fieldname] = String(part.value);
        continue;
      }
      // An empty file box still sends a nameless part.
      if (!part.filename) {
        part.file.resume();
        continue;
      }
      const name = path.basename(part.filename).slice(0, 200);
      if (!fileAllowed) throw new HttpError(400, 'This form does not take files');
      if (!ATTACHABLE.test(name)) throw new HttpError(400, 'Attach a PDF, Word, Excel, text or picture file');
      const stored = randomToken();
      file = { name, stored };
      await assertStorageRoom();
      await mkdir(uploadDir(), { recursive: true });
      await pipeline(part.file, createWriteStream(path.join(uploadDir(), stored)));
      if (part.file.truncated) throw new HttpError(413, 'The file is larger than 5 MB');
    }
  } catch (error) {
    if (file) await removeUpload(file.stored);
    throw error;
  }
  return { fields, file };
}

export async function publicRoutes(app: FastifyInstance) {
  const findDocument = async (request: FastifyRequest) => {
    const token = z.string().regex(/^[A-Za-z0-9_-]{43}$/).safeParse((request.params as { token: string }).token);
    const row =
      token.success &&
      (await one<{ id: number }>(
        `SELECT id FROM documents d WHERE status NOT IN ('draft', 'cancelled') AND (
           (view_token_hash = $1 AND view_expires_at > now())
           OR EXISTS (SELECT 1 FROM document_links l WHERE l.document_id = d.id AND l.token_hash = $1 AND l.expires_at > now()))`,
        [sha256(token.data)],
      ));
    if (!row) throw new HttpError(404, 'This link is not valid or has expired');
    return row.id;
  };

  app.get('/documents/:token', limited, async (request) => outsideDocument(await findDocument(request)));

  app.get('/documents/:token/pdf', limited, async (request, reply) => {
    const data = (await outsideDocument(await findDocument(request))) as unknown as PrintedDocument;
    // Whoever holds this link can pay through it, so the printed copy points back to it.
    if (data.payUrl) data.payUrl = `${webOrigin()}/view/${(request.params as { token: string }).token}`;
    reply.header('Content-Type', 'application/pdf').header('Content-Disposition', `attachment; filename="${data.number.replace(/[^A-Za-z0-9._-]+/g, '-')}.pdf"`);
    return reply.send(await documentsPdf([data]));
  });

  app.post('/documents/:token/pay', limited, async (request) => {
    const documentId = await findDocument(request);
    const input = payInput.parse(request.body);
    const payer = await one<{ name: string; email: string }>(
      `SELECT d.client_name AS name, COALESCE(k.email, '') AS email FROM documents d
       LEFT JOIN contacts k ON k.customer_id = d.customer_id AND k.is_primary AND k.active WHERE d.id = $1`,
      [documentId],
    );
    return startPayment(documentId, input, payer!);
  });

  app.post('/documents/:token/respond', limited, async (request) => {
    const documentId = await findDocument(request);
    const body = z.strictObject({ answer: z.enum(['accepted', 'declined']), name: text(200).min(2), signature: signatureInput, version: z.string().max(50).optional() }).parse(request.body);
    await respond(documentId, body.answer, body.name, request.ip, body.signature, body.version);
    return outsideDocument(documentId);
  });

  const findForm = async (request: FastifyRequest) => {
    const token = z.string().max(100).parse((request.params as { token: string }).token);
    const form = await one<{ name: string; kind: 'lead' | 'ticket' | 'estimate'; departmentId: number | null; sourceId: number | null; assignedTo: number | null }>(
      `SELECT name, kind, department_id AS "departmentId", source_id AS "sourceId", assigned_to AS "assignedTo"
       FROM web_forms WHERE token = $1 AND active`,
      [token],
    );
    if (!form) throw new HttpError(404, 'This form is not available');
    return form;
  };

  app.get('/forms/:token', limited, async (request) => {
    const { name, kind } = await findForm(request);
    return { name, kind };
  });

  app.post('/forms/:token', { config: { rateLimit: { max: 10, timeWindow: '10 minutes' } } }, async (request, reply) => {
    const form = await findForm(request);
    // An estimate form may send one file along; then the fields arrive with it as form data.
    const { fields, file } = request.isMultipart() ? await readUpload(request, form.kind === 'estimate') : { fields: request.body, file: null };
    let kept = false;
    try {
      const data = submission.parse(fields);
      // Answer bots as if it worked, and keep nothing.
      if (data.website) return reply.code(201).send({ ok: true });
      await requireCaptcha(data.captcha, request.ip);
      if (await isBlocked(data.email)) return reply.code(201).send({ ok: true });
      if (form.kind === 'estimate') {
        if (!data.email || !data.message) throw new HttpError(400, 'Give your email and say what you need');
        if (file) {
          const { n } = (await one<{ n: number }>(`SELECT count(*)::int AS n FROM estimate_requests WHERE file_stored IS NOT NULL AND created_at > now() - interval '1 day'`))!;
          if (n >= PUBLIC_FILES_A_DAY) throw new HttpError(429, 'No more files can be taken today. Send your request without one.');
        }
        await query(
          `INSERT INTO estimate_requests (form_name, name, email, phone, company, subject, details, assigned_to, file_name, file_stored)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [form.name, data.name, data.email, data.phone, data.company, data.subject, data.message, form.assignedTo, file?.name ?? null, file?.stored ?? null],
        );
        kept = true;
        // Once a day per address, so the form cannot be used to fill someone's inbox.
        await queueEmail(
          'estimate_request_received',
          data.email,
          { company: await companyName() },
          `estreq:${data.email.toLowerCase()}:${await companyToday()}`,
        );
        await logActivity(null, 'form.estimate', form.name);
        await notify([form.assignedTo], `New estimate request from ${data.name}`, '/estimate-requests', { email: true });
        return reply.code(201).send({ ok: true });
      }
    } finally {
      if (file && !kept) await removeUpload(file.stored);
    }
    const data = submission.parse(fields);
    if (form.kind === 'ticket' && (!data.subject || !data.message || !data.email)) {
      throw new HttpError(400, 'Give your email, a subject and a message');
    }
    const made = await transaction(async (client) => {
      if (form.kind === 'lead') {
        const lead = await client.query<{ id: number }>(
          `INSERT INTO leads (name, company, email, phone, description, source_id, assigned_to, status_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, (SELECT id FROM lead_statuses ORDER BY position, id LIMIT 1)) RETURNING id`,
          [data.name, data.company, data.email, data.phone, data.message, form.sourceId, form.assignedTo],
        );
        await client.query('INSERT INTO lead_events (lead_id, detail) VALUES ($1, $2)', [lead.rows[0].id, `Received from the form "${form.name}"`]);
        return lead.rows[0].id;
      } else {
        // The email is unverified, so the ticket is not linked to any customer by it.
        const ticket = await client.query<{ id: number }>(
          `INSERT INTO tickets (subject, department_id, status_id, assigned_to, requester_name, requester_email)
           VALUES ($1, $2, (SELECT id FROM ticket_statuses WHERE role = 'new'), $3, $4, $5) RETURNING id`,
          [data.subject, form.departmentId, form.assignedTo, data.name, data.email],
        );
        await client.query("INSERT INTO ticket_replies (ticket_id, body, kind, author_name) VALUES ($1, $2, 'requester', $3)", [
          ticket.rows[0].id,
          data.message,
          data.name,
        ]);
        return ticket.rows[0].id;
      }
    });
    await logActivity(null, `form.${form.kind}`, form.name);
    if (form.kind === 'lead') await notify([form.assignedTo], `New lead from "${form.name}": ${data.name}`, `/leads/${made}`, { email: true });
    else await announceTicket(made, 'New ticket from a web form');
    return reply.code(201).send({ ok: true });
  });
}
