// A contact's email choices and consent record, a copy of their data, and the public
// privacy and terms pages.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { one, query } from '../lib/db.js';
import { HttpError, logActivity } from '../lib/http.js';
import { paramId, requireRecord, staffName, text, type Kind } from '../lib/records.js';
import { signedInContact } from './portal.js';

export const emailChoices = z.array(z.enum(['documents', 'reminders', 'tickets'])).max(3);

async function requireContact(request: FastifyRequest, action: 'read' | 'edit') {
  const { actor, recordId } = await requireRecord(request, 'customers' as Kind, action);
  const contact = await one<{ id: number; email: string }>('SELECT id, email FROM contacts WHERE id = $1 AND customer_id = $2', [
    paramId(request, 'contactId'),
    recordId,
  ]);
  if (!contact) throw new HttpError(404, 'Contact not found');
  return { actor, contact };
}

const privacyOf = async (contactId: number) => ({
  optOut: (await one<{ optOut: string[] }>('SELECT email_opt_out AS "optOut" FROM contacts WHERE id = $1', [contactId]))!.optOut,
  consents: await query(
    `SELECT c.id, c.purpose, c.granted, c.note, c.recorded_at AS "recordedAt", ${staffName('s')} AS "recordedBy"
     FROM contact_consents c LEFT JOIN staff s ON s.id = c.recorded_by WHERE c.contact_id = $1 ORDER BY c.id DESC`,
    [contactId],
  ),
});

export async function privacyRoutes(app: FastifyInstance) {
  const base = '/:id/contacts/:contactId';

  app.get(`${base}/privacy`, async (request) => privacyOf((await requireContact(request, 'read')).contact.id));

  app.put(`${base}/email-choices`, async (request) => {
    const { actor, contact } = await requireContact(request, 'edit');
    const { optOut } = z.strictObject({ optOut: emailChoices }).parse(request.body);
    await query('UPDATE contacts SET email_opt_out = $2 WHERE id = $1', [contact.id, JSON.stringify(optOut)]);
    await logActivity(actor.id, 'contact.email_choices', contact.email);
    return privacyOf(contact.id);
  });

  app.post(`${base}/consents`, async (request) => {
    const { actor, contact } = await requireContact(request, 'edit');
    const data = z.strictObject({ purpose: text(200).min(1), granted: z.boolean(), note: text(500).default('') }).parse(request.body);
    await query('INSERT INTO contact_consents (contact_id, purpose, granted, note, recorded_by) VALUES ($1, $2, $3, $4, $5)', [
      contact.id,
      data.purpose,
      data.granted,
      data.note,
      actor.id,
    ]);
    return privacyOf(contact.id);
  });

  /** Everything held about one person, to hand to them if they ask. No passwords or link hashes. */
  app.get(`${base}/export`, async (request, reply) => {
    const { actor, contact } = await requireContact(request, 'edit');
    const person = await one(
      `SELECT k.first_name AS "firstName", k.last_name AS "lastName", k.email, k.phone, k.title, k.custom, k.created_at AS "createdAt",
         c.company, k.portal_access AS "portalAccess"
       FROM contacts k JOIN customers c ON c.id = k.customer_id WHERE k.id = $1`,
      [contact.id],
    );
    const tickets = await query(
      `SELECT t.id, t.subject, t.created_at AS "createdAt",
         COALESCE((SELECT json_agg(json_build_object('from', r.author_name, 'body', r.body, 'at', r.created_at) ORDER BY r.id)
           FROM ticket_replies r WHERE r.ticket_id = t.id AND r.kind <> 'note'), '[]') AS messages
       FROM tickets t WHERE t.contact_id = $1 ORDER BY t.id`,
      [contact.id],
    );
    const emails = contact.email
      ? await query('SELECT subject, status, created_at AS "createdAt" FROM email_queue WHERE lower(recipient) = lower($1) ORDER BY id', [contact.email])
      : [];
    await logActivity(actor.id, 'contact.data_exported', contact.email);
    reply.header('Content-Disposition', `attachment; filename="contact-${contact.id}.json"`);
    return { person, ...(await privacyOf(contact.id)), tickets, emails };
  });
}

export async function portalPrivacyRoutes(app: FastifyInstance) {
  app.get('/email-choices', async (request) => {
    const contact = await signedInContact(request);
    return { optOut: (await privacyOf(contact.id)).optOut };
  });

  app.put('/email-choices', async (request) => {
    const contact = await signedInContact(request);
    const { optOut } = z.strictObject({ optOut: emailChoices }).parse(request.body);
    await query('UPDATE contacts SET email_opt_out = $2 WHERE id = $1', [contact.id, JSON.stringify(optOut)]);
    return { optOut };
  });
}

export async function legalRoutes(app: FastifyInstance) {
  app.get('/', { config: { rateLimit: { max: 60, timeWindow: '5 minutes' } } }, async () => {
    const rows = await query<{ key: string; value: string }>("SELECT key, value FROM settings WHERE key IN ('privacyPolicy', 'termsOfUse', 'companyName')");
    return Object.fromEntries(rows.map((row) => [row.key, row.value]));
  });
}
