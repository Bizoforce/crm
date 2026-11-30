// Requests for a price sent through a public form, followed up until quoted.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { companyToday } from '../lib/company.js';
import { removeUpload, sendUpload } from './files.js';
import { draftDocument } from './sales.js';
import { one, pool, query, transaction } from '../lib/db.js';
import { HttpError, logActivity, requireActor } from '../lib/http.js';
import { can, type Action, type Actor } from '../lib/permissions.js';
import { bind, id, page, PAGE_SIZE, paramId, staffName, updateRow } from '../lib/records.js';

const STATUSES = ['new', 'in_progress', 'quoted', 'closed'] as const;

/** "View own" means the requests assigned to you. */
function visible(actor: Actor, params: unknown[]) {
  if (can(actor, 'estimates', 'view')) return 'TRUE';
  if (!can(actor, 'estimates', 'view_own')) throw new HttpError(403, 'You do not have permission for this');
  return `r.assigned_to = ${bind(params, actor.id)}`;
}

async function find(request: FastifyRequest, action: Action) {
  const actor = requireActor(request);
  if (!can(actor, 'estimates', action)) throw new HttpError(403, 'You do not have permission for this');
  const params: unknown[] = [paramId(request)];
  const found = await one<{ id: number }>(`SELECT r.id FROM estimate_requests r WHERE r.id = $1 AND ${visible(actor, params)}`, params);
  if (!found) throw new HttpError(404, 'Request not found');
  return { actor, requestId: found.id };
}

type Source = {
  name: string;
  company: string;
  email: string;
  phone: string;
  subject: string;
  details: string;
  assigned_to: number | null;
  lead_id: number | null;
  document_id: number | null;
};

/** The lead for a request, making it the first time. */
async function leadFor(client: pg.PoolClient, requestId: number, source: Source, actorId: number) {
  const lead = (
    await client.query<{ id: number }>(
      `INSERT INTO leads (name, company, email, phone, description, assigned_to, created_by, status_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, (SELECT id FROM lead_statuses ORDER BY position, id LIMIT 1)) RETURNING id`,
      [source.name, source.company, source.email, source.phone, [source.subject, source.details].filter(Boolean).join('\n\n').slice(0, 5000),
        source.assigned_to ?? actorId, actorId],
    )
  ).rows[0].id;
  await client.query('INSERT INTO lead_events (lead_id, staff_id, detail) VALUES ($1, $2, $3)', [lead, actorId, 'Made from an estimate request']);
  await client.query(
    `UPDATE estimate_requests SET lead_id = $2, status = CASE WHEN status = 'new' THEN 'in_progress' ELSE status END WHERE id = $1`,
    [requestId, lead],
  );
  return lead;
}

export async function estimateRequestRoutes(app: FastifyInstance) {
  app.get('/', async (request) => {
    const actor = requireActor(request);
    const filters = z.object({ status: z.enum([...STATUSES, 'open', 'all']).default('open'), page }).parse(request.query);
    const params: unknown[] = [];
    const where = [visible(actor, params)];
    if (filters.status === 'open') where.push("r.status IN ('new', 'in_progress')");
    else if (filters.status !== 'all') where.push(`r.status = ${bind(params, filters.status)}`);
    const clause = where.join(' AND ');
    const total = (await one<{ total: number }>(`SELECT count(*)::int AS total FROM estimate_requests r WHERE ${clause}`, params))!.total;
    const items = await query(
      `SELECT r.id, r.form_name AS "formName", r.name, r.email, r.phone, r.company, r.subject, r.details, r.status,
         r.assigned_to AS "assignedTo", r.lead_id AS "leadId", r.created_at AS "createdAt", ${staffName('s')} AS assignee,
         r.file_name AS "fileName", r.document_id AS "documentId",
         (SELECT d.kind FROM documents d WHERE d.id = r.document_id) AS "documentKind"
       FROM estimate_requests r LEFT JOIN staff s ON s.id = r.assigned_to WHERE ${clause}
       ORDER BY r.id DESC LIMIT ${PAGE_SIZE} OFFSET ${bind(params, (filters.page - 1) * PAGE_SIZE)}`,
      params,
    );
    const staff = await query(`SELECT s.id, ${staffName('s')} AS name FROM staff s WHERE active ORDER BY name`);
    return { total, page: filters.page, items, staff };
  });

  app.patch('/:id', async (request) => {
    const { actor, requestId } = await find(request, 'edit');
    const data = z.strictObject({ status: z.enum(STATUSES), assignedTo: id.nullable() }).partial().parse(request.body);
    await updateRow(pool, 'estimate_requests', { status: 'status', assignedTo: 'assigned_to' }, requestId, data);
    await logActivity(actor.id, 'estimate_request.updated', `#${requestId}`);
    return { ok: true };
  });

  /** Makes a lead, from which a proposal can be written. */
  app.post('/:id/lead', async (request, reply) => {
    const { actor, requestId } = await find(request, 'edit');
    if (!can(actor, 'leads', 'create')) throw new HttpError(403, 'You cannot create leads');
    const leadId = await transaction(async (client) => {
      const source = (await client.query('SELECT * FROM estimate_requests WHERE id = $1 FOR UPDATE', [requestId])).rows[0];
      if (source.lead_id) throw new HttpError(409, 'A lead was already made from this request');
      return leadFor(client, requestId, source, actor.id);
    });
    await logActivity(actor.id, 'estimate_request.lead', `#${requestId} to lead #${leadId}`);
    return reply.code(201).send({ leadId });
  });

  /** The file sent with the request. Always a download, never shown in the browser. */
  app.get('/:id/file', async (request, reply) => {
    const actor = requireActor(request);
    const params: unknown[] = [paramId(request)];
    const found = await one<{ name: string | null; stored: string | null }>(
      `SELECT r.file_name AS name, r.file_stored AS stored FROM estimate_requests r WHERE r.id = $1 AND ${visible(actor, params)}`,
      params,
    );
    if (!found?.stored) throw new HttpError(404, 'No file');
    return sendUpload(reply, found.stored, found.name!);
  });

  /**
   * Starts a draft estimate or proposal from the request. An estimate needs an existing customer;
   * a proposal can also be written to the lead, which is made first if there is none.
   */
  app.post('/:id/document', async (request, reply) => {
    const { actor, requestId } = await find(request, 'edit');
    const { to, customerId } = z
      .strictObject({ to: z.enum(['estimate', 'proposal']), customerId: id.nullable().default(null) })
      .parse(request.body);
    if (!can(actor, to === 'estimate' ? 'estimates' : 'proposals', 'create')) throw new HttpError(403, 'You do not have permission for this');
    if (to === 'estimate' && !customerId) throw new HttpError(400, 'Choose the customer for the estimate');
    const source = (await one<Source>('SELECT * FROM estimate_requests WHERE id = $1', [requestId]))!;
    if (source.document_id) throw new HttpError(409, 'A document was already started from this request');

    let leadId = customerId ? null : source.lead_id;
    if (!customerId && !leadId) {
      if (!can(actor, 'leads', 'create')) throw new HttpError(403, 'You cannot create leads. Choose a customer instead.');
      leadId = await transaction(async (client) => {
        const locked = (await client.query('SELECT * FROM estimate_requests WHERE id = $1 FOR UPDATE', [requestId])).rows[0] as Source;
        return locked.lead_id ?? leadFor(client, requestId, locked, actor.id);
      });
    }
    const currency = (await one<{ id: number }>('SELECT id FROM currencies ORDER BY is_base DESC, id LIMIT 1'))!;
    const create = await draftDocument(actor, to, {
      customerId,
      leadId,
      subject: source.subject.slice(0, 200),
      currencyId: currency.id,
      issueDate: await companyToday(),
      internalNote: `From ${source.name} (${source.email}):\n${source.details}`.slice(0, 5000),
      // A starting line to be priced.
      lines: [{ name: (source.subject || 'Services').slice(0, 200), quantity: '1', rate: '0' }],
    });
    const documentId = await transaction(async (client) => {
      const locked = (await client.query('SELECT document_id FROM estimate_requests WHERE id = $1 FOR UPDATE', [requestId])).rows[0];
      if (locked.document_id) throw new HttpError(409, 'A document was already started from this request');
      const created = await create(client, actor.id);
      await client.query(
        `UPDATE estimate_requests SET document_id = $2, status = CASE WHEN status = 'new' THEN 'in_progress' ELSE status END WHERE id = $1`,
        [requestId, created],
      );
      return created;
    });
    await logActivity(actor.id, 'estimate_request.document', `#${requestId} to ${to} #${documentId}`);
    return reply.code(201).send({ id: documentId, path: `${to}s` });
  });

  app.delete('/:id', async (request) => {
    const { actor, requestId } = await find(request, 'delete');
    const removed = await one<{ stored: string | null }>('DELETE FROM estimate_requests WHERE id = $1 RETURNING file_stored AS stored', [requestId]);
    if (removed?.stored) await removeUpload(removed.stored);
    await logActivity(actor.id, 'estimate_request.deleted', `#${requestId}`);
    return { ok: true };
  });
}
