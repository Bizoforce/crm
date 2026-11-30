// The customer portal. Contacts sign in here with their own cookie and sessions; a portal
// session is never accepted by a staff route, and a staff session is never accepted here.
// Every query is limited to the signed-in contact's customer.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { hashPassword, randomToken, sha256, verifyPassword } from '../lib/crypto.js';
import { one, query, transaction } from '../lib/db.js';
import { HttpError } from '../lib/http.js';
import { likeTerm, paramId, signatureInput, text } from '../lib/records.js';
import { companyProfile } from '../lib/company.js';
import { passwordSchema } from './auth.js';
import { fingerprint, signContract } from './contracts.js';
import { removeUpload, saveUpload, sendUpload } from './files.js';
import { outsideDocument, respond } from './portal-shared.js';
import { announceTicket } from './tickets.js';
import { statementRows } from './sales.js';
import { payInput, startPayment } from './online-payments.js';
import { documentsPdf, type PrintedDocument } from '../lib/pdf.js';
import { assertNotLocked, clearFailures, recordFailure } from '../lib/guard.js';

export const PORTAL_COOKIE = 'crm_portal';
export const PORTAL_SECTIONS = ['invoices', 'estimates', 'proposals', 'contracts', 'projects', 'tickets'] as const;
type Section = (typeof PORTAL_SECTIONS)[number];
const SESSION_MS = 12 * 60 * 60 * 1000;

interface Contact {
  id: number;
  customerId: number;
  name: string;
  email: string;
  company: string;
  isPrimary: boolean;
  access: Section[];
  sessionHash: string;
  preview: boolean;
}

const dummyHash = hashPassword(randomToken());
const limited = { config: { rateLimit: { max: 10, timeWindow: '5 minutes' } } };

async function startSession(reply: FastifyReply, contactId: number) {
  const token = randomToken();
  await query('INSERT INTO portal_sessions (token_hash, contact_id, expires_at) VALUES ($1, $2, $3)', [
    sha256(token),
    contactId,
    new Date(Date.now() + SESSION_MS),
  ]);
  reply.setCookie(PORTAL_COOKIE, token, {
    path: '/api/portal',
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    maxAge: SESSION_MS / 1000,
  });
}

/** Re-checked on every request, so switching a contact or customer off takes effect at once. */
export async function signedInContact(request: FastifyRequest, section?: Section) {
  const token = request.cookies[PORTAL_COOKIE];
  const contact =
    token &&
    (await one<Contact>(
      `SELECT k.id, k.customer_id AS "customerId", concat_ws(' ', k.first_name, k.last_name) AS name, k.email, c.company,
         k.is_primary AS "isPrimary", k.portal_access AS access, s.token_hash AS "sessionHash", s.preview
       FROM portal_sessions s JOIN contacts k ON k.id = s.contact_id JOIN customers c ON c.id = k.customer_id
       WHERE s.token_hash = $1 AND s.expires_at > now() AND k.active AND c.active AND k.password_hash IS NOT NULL`,
      [sha256(token)],
    ));
  if (!contact) throw new HttpError(401, 'Sign in to continue');
  // Staff looking as a contact must never act for them: no signing, answering or writing.
  // The matched route is tested, not the address typed: a query string must not talk its way past.
  if (contact.preview && request.method !== 'GET' && request.routeOptions.url !== '/api/portal/logout') {
    throw new HttpError(403, 'You are previewing this portal. Nothing can be changed.');
  }
  if (section && !contact.access.includes(section)) throw new HttpError(403, 'You do not have access to this');
  return contact;
}

const DOCUMENTS = {
  invoices: { kind: 'invoice', states: ['sent'] },
  estimates: { kind: 'estimate', states: ['sent', 'accepted', 'declined'] },
  proposals: { kind: 'proposal', states: ['sent', 'accepted', 'declined'] },
} as const;

async function ownDocument(request: FastifyRequest) {
  const path = (request.params as { kind: string }).kind;
  if (!Object.hasOwn(DOCUMENTS, path)) throw new HttpError(404, 'Not found');
  const config = DOCUMENTS[path as keyof typeof DOCUMENTS];
  const contact = await signedInContact(request, path as Section);
  const documentId = paramId(request);
  const found = await one('SELECT 1 FROM documents WHERE id = $1 AND kind = $2 AND customer_id = $3 AND status = ANY($4)', [
    documentId,
    config.kind,
    contact.customerId,
    config.states,
  ]);
  if (!found) throw new HttpError(404, 'Not found');
  return { contact, documentId };
}

async function ownContract(request: FastifyRequest) {
  const contact = await signedInContact(request, 'contracts');
  const contract = await one<{ id: number; subject: string; content: string; value: string; startDate: string; endDate: string | null; status: string; currencyId: number; customerId: number }>(
    `SELECT x.id, x.subject, x.content, x.value::text AS value, k.code AS currency, x.start_date AS "startDate",
       x.end_date AS "endDate", x.status, x.signed_name AS "signedName", x.currency_id AS "currencyId", x.customer_id AS "customerId"
     FROM contracts x JOIN currencies k ON k.id = x.currency_id
     WHERE x.id = $1 AND x.customer_id = $2 AND x.status IN ('sent', 'signed')`,
    [paramId(request), contact.customerId],
  );
  if (!contract) throw new HttpError(404, 'Not found');
  return { contact, contract };
}

/** The primary contact sees all the company's tickets; others see their own. */
const ticketScope = (contact: Contact) => ({
  sql: 't.customer_id = $1 AND ($2 OR t.contact_id = $3)',
  params: [contact.customerId, contact.isPrimary, contact.id] as unknown[],
});

async function ownTicket(request: FastifyRequest) {
  const contact = await signedInContact(request, 'tickets');
  const scope = ticketScope(contact);
  const ticketId = paramId(request);
  const ticket = await one(
    `SELECT t.id, t.subject, st.name AS status, st.is_closed AS closed, t.priority, d.name AS department, t.created_at AS "createdAt"
     FROM tickets t JOIN ticket_statuses st ON st.id = t.status_id JOIN departments d ON d.id = t.department_id
     WHERE ${scope.sql} AND t.id = $4`,
    [...scope.params, ticketId],
  );
  if (!ticket) throw new HttpError(404, 'Not found');
  return { contact, ticket, ticketId };
}

async function ticketDetail(ticketId: number, ticket: object) {
  // Internal notes are never selected here.
  const replies = await query(
    `SELECT r.id, r.body, r.kind, r.author_name AS author, r.created_at AS "createdAt",
       COALESCE((SELECT json_agg(json_build_object('id', f.id, 'name', f.name) ORDER BY f.id) FROM ticket_files f WHERE f.reply_id = r.id), '[]') AS files
     FROM ticket_replies r WHERE r.ticket_id = $1 AND r.kind <> 'note' ORDER BY r.id`,
    [ticketId],
  );
  return { ...ticket, replies };
}

const KB_VISIBLE = 'a.published AND NOT a.internal';

export async function portalRoutes(app: FastifyInstance) {
  app.post('/login', limited, async (request, reply) => {
    const body = z.strictObject({ email: z.email(), password: z.string().max(200) }).parse(request.body);
    const who = `portal:${body.email.toLowerCase()}`;
    assertNotLocked(who);
    const contact = await one<{ id: number; hash: string | null }>(
      `SELECT k.id, k.password_hash AS hash FROM contacts k JOIN customers c ON c.id = k.customer_id
       WHERE lower(k.email) = lower($1) AND k.active AND c.active`,
      [body.email],
    );
    const valid = await verifyPassword(body.password, contact?.hash ?? (await dummyHash));
    if (!contact?.hash || !valid) {
      recordFailure(who);
      throw new HttpError(401, 'Wrong email or password');
    }
    clearFailures(who);
    await startSession(reply, contact.id);
    return { ok: true };
  });

  /** Used once, from the link staff hand to a contact. */
  app.post('/setup/:token', limited, async (request, reply) => {
    const { password } = z.strictObject({ password: passwordSchema }).parse(request.body);
    const token = z.string().max(100).parse((request.params as { token: string }).token);
    const passwordHash = await hashPassword(password);
    const contact = await one<{ id: number }>(
      `UPDATE contacts SET password_hash = $2, setup_token_hash = NULL, setup_expires_at = NULL
       WHERE setup_token_hash = $1 AND setup_expires_at > now() AND active RETURNING id`,
      [sha256(token), passwordHash],
    );
    if (!contact) throw new HttpError(404, 'This link is not valid or has expired');
    await query('DELETE FROM portal_sessions WHERE contact_id = $1', [contact.id]);
    await startSession(reply, contact.id);
    return { ok: true };
  });

  app.post('/logout', async (request, reply) => {
    const contact = await signedInContact(request);
    await query('DELETE FROM portal_sessions WHERE token_hash = $1', [contact.sessionHash]);
    reply.clearCookie(PORTAL_COOKIE, { path: '/api/portal' });
    return { ok: true };
  });

  app.get('/me', async (request) => {
    const { name, email, company, access, preview, isPrimary } = await signedInContact(request);
    const profile = await companyProfile();
    return { name, email, company, access, preview, isPrimary, provider: profile.companyName ?? '', profile };
  });

  app.put('/password', limited, async (request) => {
    const contact = await signedInContact(request);
    const body = z.strictObject({ current: z.string().max(200), next: passwordSchema }).parse(request.body);
    const row = (await one<{ hash: string }>('SELECT password_hash AS hash FROM contacts WHERE id = $1', [contact.id]))!;
    if (!(await verifyPassword(body.current, row.hash))) throw new HttpError(400, 'Current password is wrong');
    await query('UPDATE contacts SET password_hash = $2 WHERE id = $1', [contact.id, await hashPassword(body.next)]);
    await query('DELETE FROM portal_sessions WHERE contact_id = $1 AND token_hash <> $2', [contact.id, contact.sessionHash]);
    return { ok: true };
  });

  app.get('/announcements', async (request) => {
    await signedInContact(request);
    return query('SELECT id, title, body, created_at AS "createdAt" FROM announcements WHERE show_portal ORDER BY id DESC LIMIT 20');
  });

  app.get('/statement', async (request) => {
    const contact = await signedInContact(request, 'invoices');
    return statementRows(contact.customerId);
  });

  app.get('/documents/:kind', async (request) => {
    const path = (request.params as { kind: string }).kind;
    if (!Object.hasOwn(DOCUMENTS, path)) throw new HttpError(404, 'Not found');
    const config = DOCUMENTS[path as keyof typeof DOCUMENTS];
    const contact = await signedInContact(request, path as Section);
    return query(
      `SELECT d.id, d.full_number AS number, d.subject, d.issue_date AS "issueDate", d.due_date AS "dueDate",
         d.total::text AS total, c.code AS currency, d.status,
         (d.total - COALESCE((SELECT sum(p.amount) FROM payments p WHERE p.invoice_id = d.id), 0)
           - COALESCE((SELECT sum(a.amount) FROM credit_applications a WHERE a.invoice_id = d.id), 0))::numeric(15,2)::text AS balance
       FROM documents d JOIN currencies c ON c.id = d.currency_id
       WHERE d.customer_id = $1 AND d.kind = $2 AND d.status = ANY($3) ORDER BY d.number DESC LIMIT 200`,
      [contact.customerId, config.kind, config.states],
    );
  });

  app.get('/documents/:kind/:id', async (request) => outsideDocument((await ownDocument(request)).documentId));

  app.get('/documents/:kind/:id/pdf', async (request, reply) => {
    const data = (await outsideDocument((await ownDocument(request)).documentId)) as unknown as PrintedDocument;
    reply.header('Content-Type', 'application/pdf').header('Content-Disposition', `attachment; filename="${String(data.number).replace(/[^A-Za-z0-9._-]+/g, '-')}.pdf"`);
    return reply.send(await documentsPdf([data]));
  });

  app.post('/documents/:kind/:id/pay', limited, async (request) => {
    const { contact, documentId } = await ownDocument(request);
    // Only invoices are paid; startPayment refuses anything else.
    return startPayment(documentId, payInput.parse(request.body), { name: contact.name, email: contact.email });
  });

  app.post('/documents/:kind/:id/respond', async (request) => {
    const { contact, documentId } = await ownDocument(request);
    const { answer, signature, version } = z
      .strictObject({ answer: z.enum(['accepted', 'declined']), signature: signatureInput, version: z.string().max(50).optional() })
      .parse(request.body);
    await respond(documentId, answer, contact.name, request.ip, signature, version);
    return outsideDocument(documentId);
  });

  app.get('/contracts', async (request) => {
    const contact = await signedInContact(request, 'contracts');
    return query(
      `SELECT id, subject, status, start_date AS "startDate", end_date AS "endDate" FROM contracts
       WHERE customer_id = $1 AND status IN ('sent', 'signed') ORDER BY id DESC`,
      [contact.customerId],
    );
  });

  app.get('/contracts/:id', async (request) => {
    const { contract } = await ownContract(request);
    return { ...contract, fingerprint: fingerprint(contract) };
  });

  app.post('/contracts/:id/sign', limited, async (request) => {
    const { contract } = await ownContract(request);
    const body = z.strictObject({ name: text(200).min(2), agree: z.literal(true), fingerprint: z.string().length(64), signature: signatureInput }).parse(request.body);
    await signContract(contract.id, body.name, body.fingerprint, request.ip, body.signature);
    return { ok: true };
  });

  // Progress and milestones only: tasks, discussions and time stay internal.
  app.get('/projects', async (request) => {
    const contact = await signedInContact(request, 'projects');
    return query(
      `SELECT p.id, p.name, p.status, p.start_date AS "startDate", p.deadline,
         (SELECT count(*)::int FROM tasks t WHERE t.project_id = p.id) AS "taskTotal",
         (SELECT count(*)::int FROM tasks t WHERE t.project_id = p.id AND t.status = 'complete') AS "taskDone",
         COALESCE((SELECT json_agg(json_build_object('name', m.name, 'dueDate', m.due_date) ORDER BY m.due_date)
           FROM milestones m WHERE m.project_id = p.id), '[]') AS milestones
       FROM projects p WHERE p.customer_id = $1 AND p.portal_visible ORDER BY p.id DESC`,
      [contact.customerId],
    );
  });

  app.get('/tickets', async (request) => {
    const contact = await signedInContact(request, 'tickets');
    const scope = ticketScope(contact);
    return {
      departments: await query('SELECT id, name FROM departments ORDER BY name'),
      services: await query('SELECT id, name FROM services ORDER BY name'),
      tickets: await query(
        `SELECT t.id, t.subject, st.name AS status, st.is_closed AS closed, t.priority, t.last_reply_at AS "lastReplyAt"
         FROM tickets t JOIN ticket_statuses st ON st.id = t.status_id WHERE ${scope.sql} ORDER BY t.last_reply_at DESC LIMIT 200`,
        scope.params,
      ),
    };
  });

  app.get('/tickets/:id', async (request) => {
    const { ticket, ticketId } = await ownTicket(request);
    return ticketDetail(ticketId, ticket);
  });

  app.post('/tickets', limited, async (request, reply) => {
    const contact = await signedInContact(request, 'tickets');
    const data = z
      .strictObject({
        subject: text().min(1),
        message: text(20_000).min(1),
        departmentId: z.number().int().positive(),
        priority: z.number().int().min(1).max(4).default(2),
        serviceId: z.number().int().positive().nullable().default(null),
      })
      .parse(request.body);
    let replyId = 0;
    const ticketId = await transaction(async (client) => {
      const created = await client.query<{ id: number }>(
        `INSERT INTO tickets (subject, department_id, status_id, customer_id, contact_id, requester_name, requester_email, priority, service_id)
         VALUES ($1, $2, (SELECT id FROM ticket_statuses WHERE role = 'new'), $3, $4, $5, $6, $7, $8) RETURNING id`,
        [data.subject, data.departmentId, contact.customerId, contact.id, contact.name, contact.email, data.priority, data.serviceId],
      );
      const first = await client.query<{ id: number }>(
        "INSERT INTO ticket_replies (ticket_id, body, kind, author_name, author_contact_id) VALUES ($1, $2, 'requester', $3, $4) RETURNING id",
        [created.rows[0].id, data.message, contact.name, contact.id],
      );
      replyId = first.rows[0].id;
      return created.rows[0].id;
    });
    await announceTicket(ticketId, 'New ticket from a customer');
    return reply.code(201).send({ id: ticketId, replyId });
  });

  /** The customer says it is solved. Replying again opens it. */
  app.post('/tickets/:id/close', limited, async (request) => {
    const { contact, ticketId } = await ownTicket(request);
    const closed = await one(
      `UPDATE tickets SET status_id = (SELECT id FROM ticket_statuses WHERE role = 'closed'), updated_at = now()
       WHERE id = $1 AND status_id NOT IN (SELECT id FROM ticket_statuses WHERE is_closed) RETURNING id`,
      [ticketId],
    );
    if (closed) await announceTicket(ticketId, `${contact.name} closed a ticket`);
    return { ok: true };
  });

  app.post('/tickets/:id/replies', limited, async (request, reply) => {
    const { contact, ticketId } = await ownTicket(request);
    const { body } = z.strictObject({ body: text(20_000).min(1) }).parse(request.body);
    const replyId = await transaction(async (client) => {
      const created = await client.query<{ id: number }>(
        "INSERT INTO ticket_replies (ticket_id, body, kind, author_name, author_contact_id) VALUES ($1, $2, 'requester', $3, $4) RETURNING id",
        [ticketId, body, contact.name, contact.id],
      );
      await client.query(
        "UPDATE tickets SET status_id = (SELECT id FROM ticket_statuses WHERE role = 'new'), last_reply_at = now(), updated_at = now() WHERE id = $1",
        [ticketId],
      );
      return created.rows[0].id;
    });
    await announceTicket(ticketId, 'Customer replied');
    return reply.code(201).send({ replyId });
  });

  app.post('/tickets/:id/replies/:replyId/files', limited, async (request, reply) => {
    const { contact, ticketId } = await ownTicket(request);
    const replyId = paramId(request, 'replyId');
    // A contact may only attach to their own message, one file each.
    const own = await one(
      `SELECT 1 FROM ticket_replies r WHERE r.id = $1 AND r.ticket_id = $2 AND r.kind = 'requester' AND r.author_contact_id = $3
         AND NOT EXISTS (SELECT 1 FROM ticket_files f WHERE f.reply_id = r.id)`,
      [replyId, ticketId, contact.id],
    );
    if (!own) throw new HttpError(404, 'Message not found');
    const upload = await saveUpload(request);
    await query('INSERT INTO ticket_files (reply_id, name, stored_name) VALUES ($1, $2, $3)', [replyId, upload.name, upload.storedName]).catch(async (error) => {
      await removeUpload(upload.storedName);
      throw error;
    });
    return reply.code(201).send({ ok: true });
  });

  app.get('/tickets/:id/files/:fileId', async (request, reply) => {
    const { ticketId } = await ownTicket(request);
    const file = await one<{ name: string; storedName: string }>(
      `SELECT f.name, f.stored_name AS "storedName" FROM ticket_files f JOIN ticket_replies r ON r.id = f.reply_id
       WHERE f.id = $1 AND r.ticket_id = $2 AND r.kind <> 'note'`,
      [paramId(request, 'fileId'), ticketId],
    );
    if (!file) throw new HttpError(404, 'Not found');
    return sendUpload(reply, file.storedName, file.name);
  });

  app.get('/knowledge', async (request) => {
    await signedInContact(request);
    const { search } = z.object({ search: text(100).optional() }).parse(request.query);
    return query(
      `SELECT a.id, a.title, a.body, g.name AS "group" FROM kb_articles a JOIN kb_groups g ON g.id = a.group_id
       WHERE ${KB_VISIBLE} AND ($1::text IS NULL OR a.title ILIKE $1 OR a.body ILIKE $1) ORDER BY g.position, g.name, a.position, a.title LIMIT 500`,
      [search ? likeTerm(search) : null],
    );
  });

  /** Counts a reading. Staff looking as a contact are not counted: they cannot post. */
  app.post('/knowledge/:id/view', { config: { rateLimit: { max: 120, timeWindow: '5 minutes' } } }, async (request) => {
    await signedInContact(request);
    await query(`UPDATE kb_articles a SET views = views + 1 WHERE a.id = $1 AND ${KB_VISIBLE}`, [paramId(request)]);
    return { ok: true };
  });

  app.post('/knowledge/:id/vote', limited, async (request) => {
    const contact = await signedInContact(request);
    const articleId = paramId(request);
    const { helpful } = z.strictObject({ helpful: z.boolean() }).parse(request.body);
    if (!(await one(`SELECT 1 FROM kb_articles a WHERE a.id = $1 AND ${KB_VISIBLE}`, [articleId]))) throw new HttpError(404, 'Not found');
    await query(
      'INSERT INTO kb_votes (article_id, contact_id, helpful) VALUES ($1, $2, $3) ON CONFLICT (article_id, contact_id) DO UPDATE SET helpful = $3',
      [articleId, contact.id, helpful],
    );
    return { ok: true };
  });
}
