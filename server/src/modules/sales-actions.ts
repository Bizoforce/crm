// What can be done to one proposal, estimate or invoice besides writing it: copy it, email it,
// remind the client, and change the details that stay open after the document is closed.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { one, query, transaction } from '../lib/db.js';
import { companyProfile } from '../lib/company.js';
import { HttpError, logActivity } from '../lib/http.js';
import { mailConnected } from '../lib/mail.js';
import { can } from '../lib/permissions.js';
import { canSee, id, text } from '../lib/records.js';
import { mailShape, recipientsOf, sendDocument } from './sales-mail.js';
import { remindDocument } from './sales-reminders.js';
import { configFor, copyDocument, detail, requireDocument } from './sales.js';

const limited = { config: { rateLimit: { max: 30, timeWindow: '10 minutes' } } };

const owner = async (documentId: number) =>
  (await one<{ status: string; number: string; customerId: number | null; leadId: number | null; projectId: number | null; projectByHand: boolean }>(
    `SELECT status, full_number AS number, customer_id AS "customerId", lead_id AS "leadId", project_id AS "projectId",
       project_by_hand AS "projectByHand" FROM documents WHERE id = $1`,
    [documentId],
  ))!;

export function salesActionRoutes(app: FastifyInstance) {
  /** A new draft dated today with the same content. Payments, links and answers are not copied. */
  app.post('/:kind/:id/copy', async (request, reply) => {
    const config = configFor(request);
    const { actor, documentId } = await requireDocument(request, config, 'read');
    if (!can(actor, config.feature, 'create')) throw new HttpError(403, 'You do not have permission for this');
    if (config.kind === 'credit_note') throw new HttpError(400, 'Make a credit note from its invoice instead');
    const created = await transaction(async (client) => {
      const today = (await client.query<{ today: string }>('SELECT company_today() AS today')).rows[0].today;
      return copyDocument(client, documentId, config.kind, actor.id, today);
    });
    await logActivity(actor.id, `${config.kind}.copied`, `#${documentId} to #${created}`);
    return reply.code(201).send({ id: created });
  });

  /** Sales person, internal note and project. None of these is printed, so a closed document may change. */
  app.put('/:kind/:id/details', async (request) => {
    const config = configFor(request);
    const { actor, documentId } = await requireDocument(request, config, 'edit');
    const data = z
      .strictObject({ salesPersonId: id.nullable(), internalNote: text(5000), projectId: id.nullable() })
      .partial()
      .parse(request.body);
    const current = await owner(documentId);
    if (data.salesPersonId && !(await one('SELECT 1 FROM staff WHERE id = $1', [data.salesPersonId]))) {
      throw new HttpError(400, 'Unknown sales person');
    }
    if (data.projectId !== undefined && data.projectId !== current.projectId) {
      if (config.kind !== 'invoice' && config.kind !== 'estimate') throw new HttpError(400, 'Only invoices and estimates are linked to projects');
      if (current.projectId && !current.projectByHand) throw new HttpError(409, 'This was raised from its project and stays linked to it');
      if (data.projectId) {
        const project = await one<{ customerId: number | null }>('SELECT customer_id AS "customerId" FROM projects WHERE id = $1', [data.projectId]);
        if (!project || !(await canSee(actor, 'projects', data.projectId))) throw new HttpError(400, 'You cannot link to that project');
        if (project.customerId !== current.customerId) throw new HttpError(400, 'That project is for another customer');
      }
    }
    await query(
      `UPDATE documents SET
         sales_person_id = CASE WHEN $2 THEN $3::int ELSE sales_person_id END,
         internal_note = COALESCE($4, internal_note),
         project_id = CASE WHEN $5 THEN $6::int ELSE project_id END,
         project_by_hand = CASE WHEN $5 THEN $6::int IS NOT NULL ELSE project_by_hand END
       WHERE id = $1`,
      [
        documentId,
        data.salesPersonId !== undefined,
        data.salesPersonId ?? null,
        data.internalNote ?? null,
        data.projectId !== undefined && data.projectId !== current.projectId,
        data.projectId ?? null,
      ],
    );
    await logActivity(actor.id, `${config.kind}.details`, `#${documentId}`);
    return detail(actor, documentId);
  });

  /** What the compose box needs: who can be written to and a subject to start from. */
  app.get('/:kind/:id/email', async (request) => {
    const config = configFor(request);
    const { documentId } = await requireDocument(request, config, 'edit');
    const document = await owner(documentId);
    const company = (await companyProfile()).companyName ?? '';
    const label = config.kind === 'credit_note' ? 'Credit note' : config.kind[0].toUpperCase() + config.kind.slice(1);
    return {
      connected: mailConnected(),
      recipients: await recipientsOf(document.customerId, document.leadId),
      subject: `${label} ${document.number} from ${company}`,
    };
  });

  app.post('/:kind/:id/email', limited, async (request) => {
    const config = configFor(request);
    const { actor, documentId } = await requireDocument(request, config, 'edit');
    const mail = z.strictObject(mailShape()).parse(request.body ?? {});
    const { status } = await owner(documentId);
    if (['draft', 'cancelled'].includes(status)) throw new HttpError(409, 'Mark it as sent first');
    const sent = await sendDocument(documentId, mail);
    await logActivity(actor.id, `${config.kind}.emailed`, `${sent.number} to ${[sent.to, ...mail.cc].join(', ')}`);
    return sent;
  });

  app.post('/:kind/:id/remind', limited, async (request) => {
    const config = configFor(request);
    const { actor, documentId } = await requireDocument(request, config, 'edit');
    const result = await remindDocument(documentId);
    await logActivity(actor.id, `${config.kind}.reminded`, `#${documentId} to ${result.recipient}`);
    return result;
  });
}
