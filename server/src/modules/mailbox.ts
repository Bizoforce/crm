// Notifications, email templates, the mail queue, and emailing a document.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { one, query } from '../lib/db.js';
import { allow, HttpError, logActivity, requireActor, signedIn } from '../lib/http.js';
import { emailDocument } from './document-email.js';
import { mailConnected } from '../lib/mail.js';
import { can, type Feature } from '../lib/permissions.js';
import { page, paramId, text } from '../lib/records.js';

const LABEL = { proposal: 'proposals', estimate: 'estimates', invoice: 'invoices' } as const;

const mine = (staffId: number) =>
  query(
    `SELECT id, text, href, read_at IS NOT NULL AS read, created_at AS "createdAt" FROM notifications
     WHERE staff_id = $1 ORDER BY id DESC LIMIT 100`,
    [staffId],
  );

export async function notificationRoutes(app: FastifyInstance) {
  app.addHook('preHandler', signedIn);

  app.get('/', (request) => mine(requireActor(request).id));

  app.get('/unread', async (request) =>
    one('SELECT count(*)::int AS count FROM notifications WHERE staff_id = $1 AND read_at IS NULL', [requireActor(request).id]),
  );

  app.post('/read', async (request) => {
    const actor = requireActor(request);
    await query('UPDATE notifications SET read_at = now() WHERE staff_id = $1 AND read_at IS NULL', [actor.id]);
    return mine(actor.id);
  });
}

export async function mailRoutes(app: FastifyInstance) {
  const setup = { preHandler: allow('email_setup', 'edit') };

  app.get('/templates', setup, async () => ({
    connected: mailConnected(),
    templates: await query('SELECT key, label, fields, subject, body, enabled FROM email_templates ORDER BY label'),
  }));

  app.put('/templates/:key', setup, async (request) => {
    const { key } = z.object({ key: z.string().max(60) }).parse(request.params);
    const data = z.strictObject({ subject: text(300).min(1), body: text(5000).min(1), enabled: z.boolean() }).parse(request.body);
    const found = await one('UPDATE email_templates SET subject = $2, body = $3, enabled = $4 WHERE key = $1 RETURNING key', [
      key,
      data.subject,
      data.body,
      data.enabled,
    ]);
    if (!found) throw new HttpError(404, 'Template not found');
    await logActivity(requireActor(request).id, 'email.template_updated', key);
    return { ok: true };
  });

  app.get('/queue', setup, async (request) => {
    const filters = z.object({ page }).parse(request.query);
    return {
      total: (await one<{ total: number }>('SELECT count(*)::int AS total FROM email_queue'))!.total,
      items: await query(
        `SELECT id, recipient, subject, body, status, error, created_at AS "createdAt" FROM email_queue
         ORDER BY id DESC LIMIT 50 OFFSET $1`,
        [(filters.page - 1) * 50],
      ),
    };
  });

  /** A held or failed message is released only by a person, and only once mail can be sent. */
  app.post('/queue/:id/send', setup, async (request) => {
    if (!mailConnected()) throw new HttpError(409, 'No mail service is connected yet');
    const found = await one(
      "UPDATE email_queue SET status = 'queued', attempts = 0 WHERE id = $1 AND status IN ('held', 'failed') RETURNING id",
      [paramId(request)],
    );
    if (!found) throw new HttpError(409, 'That message cannot be sent');
    return { ok: true };
  });

  app.post('/queue/:id/cancel', setup, async (request) => {
    const found = await one(
      "UPDATE email_queue SET status = 'cancelled' WHERE id = $1 AND status IN ('held', 'queued', 'failed') RETURNING id",
      [paramId(request)],
    );
    if (!found) throw new HttpError(409, 'That message cannot be cancelled');
    return { ok: true };
  });

  /** Writes the "here is your document" email to the customer's primary contact. */
  app.post('/documents/:id', async (request) => {
    const actor = requireActor(request);
    const documentId = paramId(request);
    const document = await one<{ kind: keyof typeof LABEL; status: string; createdBy: number | null; customerId: number | null; number: string }>(
      `SELECT d.kind, d.status, d.created_by AS "createdBy", d.customer_id AS "customerId", d.full_number AS number
         FROM documents d WHERE d.id = $1`,
      [documentId],
    );
    if (!document || !LABEL[document.kind]) throw new HttpError(404, 'Document not found');
    const feature = LABEL[document.kind];
    if (!can(actor, feature as Feature, 'edit')) throw new HttpError(403, 'You do not have permission for this');
    const looksAfter =
      document.createdBy === actor.id ||
      !!(await one('SELECT 1 FROM customer_admins WHERE customer_id = $1 AND staff_id = $2', [document.customerId, actor.id]));
    if (!can(actor, feature as Feature, 'view') && !(can(actor, feature as Feature, 'view_own') && looksAfter)) {
      throw new HttpError(404, 'Document not found');
    }
    if (['draft', 'cancelled'].includes(document.status)) throw new HttpError(409, 'Mark it as sent first');
    const recipient = await emailDocument(documentId);
    if (!recipient) throw new HttpError(409, 'Not sent: no primary contact email, the contact opted out, or the template is switched off');
    await logActivity(actor.id, 'email.document', `${document.number} to ${recipient}`);
    return { recipient, held: !mailConnected() };
  });
}
