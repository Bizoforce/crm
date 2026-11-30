// Support tickets, their messages and attachments, and support setup.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { one, pool, query, transaction } from '../lib/db.js';
import { allow, HttpError, logActivity, requireActor } from '../lib/http.js';
import { can, type Action, type Actor } from '../lib/permissions.js';
import {
  bind,
  canSee,
  checkCustom,
  customInput,
  email,
  id,
  insertRow,
  likeTerm,
  page,
  PAGE_SIZE,
  paramId,
  queryId,
  staffName,
  text,
  updateRow,
} from '../lib/records.js';
import { removeUpload, saveUpload, sendUpload } from './files.js';
import { companyName, queueEmail } from '../lib/mail.js';
import { notify } from '../lib/notify.js';
import { toCsv } from '../lib/csv.js';
import { ticketExtraRoutes } from './ticket-extras.js';
import { aiRoutes } from './ai.js';
import { webOrigin } from '../lib/tenant.js';

const COLUMNS = {
  custom: 'custom',
  subject: 'subject',
  departmentId: 'department_id',
  statusId: 'status_id',
  priority: 'priority',
  serviceId: 'service_id',
  customerId: 'customer_id',
  contactId: 'contact_id',
  projectId: 'project_id',
  requesterName: 'requester_name',
  requesterEmail: 'requester_email',
  assignedTo: 'assigned_to',
  createdBy: 'created_by',
};
const priority = z.number().int().min(1).max(4);
const createSchema = z.strictObject({
  subject: text().min(1),
  message: text(20_000).min(1),
  departmentId: id,
  priority: priority.default(2),
  serviceId: id.nullable().default(null),
  customerId: id.nullable().default(null),
  contactId: id.nullable().default(null),
  projectId: id.nullable().default(null),
  requesterName: text().default(''),
  requesterEmail: email.default(''),
  assignedTo: id.nullable().default(null),
});
const updateSchema = z
  .strictObject({
    subject: text().min(1),
    departmentId: id,
    statusId: id,
    priority,
    serviceId: id.nullable(),
    assignedTo: id.nullable(),
    custom: customInput,
  })
  .partial();
const replySchema = z.strictObject({
  body: text(20_000).min(1),
  kind: z.enum(['staff', 'note', 'requester']).default('staff'),
  statusId: id.optional(),
});

/** "View own" means assigned to you, raised by you, or in one of your departments. */
const mine = (me: string) =>
  `(t.assigned_to = ${me} OR t.created_by = ${me} OR EXISTS (SELECT 1 FROM department_staff ds WHERE ds.department_id = t.department_id AND ds.staff_id = ${me}))`;

export function visible(actor: Actor, params: unknown[]) {
  if (can(actor, 'tickets', 'view')) return 'TRUE';
  if (!can(actor, 'tickets', 'view_own')) throw new HttpError(403, 'You do not have permission for this');
  return mine(bind(params, actor.id));
}

export async function requireTicket(request: FastifyRequest, action: Action | 'read' | 'work') {
  const actor = requireActor(request);
  if (action !== 'read' && action !== 'work' && !can(actor, 'tickets', action)) {
    throw new HttpError(403, 'You do not have permission for this');
  }
  const ticketId = paramId(request);
  const params: unknown[] = [ticketId];
  const found = await one(`SELECT 1 FROM tickets t WHERE t.id = $1 AND ${visible(actor, params)}`, params);
  if (!found) throw new HttpError(404, 'Ticket not found');
  // Replying needs more than read access: be involved in the ticket, or hold edit.
  if (action === 'work' && !can(actor, 'tickets', 'edit')) {
    const involved = await one(`SELECT 1 FROM tickets t WHERE t.id = $1 AND ${mine('$2')}`, [ticketId, actor.id]);
    if (!involved) throw new HttpError(403, 'Only people working on this ticket can reply');
  }
  return { actor, ticketId };
}

const select = `SELECT t.id, t.subject, t.department_id AS "departmentId", d.name AS department, t.status_id AS "statusId",
  st.name AS status, st.color AS "statusColor", st.is_closed AS closed, t.priority, t.service_id AS "serviceId",
  t.customer_id AS "customerId", t.requester_name AS "requesterName", t.requester_email AS "requesterEmail",
  t.assigned_to AS "assignedTo", t.custom, ${staffName('a')} AS assignee, t.created_at AS "createdAt", t.last_reply_at AS "lastReplyAt"
  FROM tickets t JOIN departments d ON d.id = t.department_id JOIN ticket_statuses st ON st.id = t.status_id
  LEFT JOIN staff a ON a.id = t.assigned_to`;

// Column names come only from this list, never from the request.
const SORTS = {
  priority: 't.priority',
  subject: 'lower(t.subject)',
  status: 'st.position',
  requester: 'lower(t.requester_name)',
  lastReply: 't.last_reply_at',
  added: 't.id',
};

interface Filters {
  search?: string;
  state: 'open' | 'closed' | 'all';
  status?: number;
  department?: number;
  assigned?: number;
  customer?: number;
  priority?: number;
  project?: number;
}

/** Assumes the query joins ticket_statuses as st. */
function whereFor(actor: Actor, filters: Filters, params: unknown[]) {
  const where = [visible(actor, params)];
  if (filters.state !== 'all') where.push(`st.is_closed = ${bind(params, filters.state === 'closed')}`);
  if (filters.search) {
    const term = bind(params, likeTerm(filters.search));
    where.push(`(t.subject ILIKE ${term} OR t.requester_name ILIKE ${term} OR t.requester_email ILIKE ${term})`);
  }
  if (filters.status) where.push(`t.status_id = ${bind(params, filters.status)}`);
  if (filters.department) where.push(`t.department_id = ${bind(params, filters.department)}`);
  if (filters.assigned) where.push(`t.assigned_to = ${bind(params, filters.assigned)}`);
  if (filters.customer) where.push(`t.customer_id = ${bind(params, filters.customer)}`);
  if (filters.priority) where.push(`t.priority = ${bind(params, filters.priority)}`);
  if (filters.project) where.push(`t.project_id = ${bind(params, filters.project)}`);
  return where.join(' AND ');
}

async function detail(actor: Actor, ticketId: number) {
  const ticket = (await one<{ customerId: number | null }>(`${select} WHERE t.id = $1`, [ticketId]))!;
  const replies = await query(
    `SELECT r.id, r.body, r.kind, r.author_name AS author, r.created_at AS "createdAt", r.author_id AS "authorId", r.edited_at AS "editedAt",
       COALESCE((SELECT json_agg(json_build_object('id', f.id, 'name', f.name) ORDER BY f.id) FROM ticket_files f WHERE f.reply_id = r.id), '[]') AS files
     FROM ticket_replies r WHERE r.ticket_id = $1 ORDER BY r.id`,
    [ticketId],
  );
  const customer =
    ticket.customerId && (await canSee(actor, 'customers', ticket.customerId))
      ? await one('SELECT id, company FROM customers WHERE id = $1', [ticket.customerId])
      : null;
  return { ...ticket, customer, replies };
}

const statusByRole = async (client: pg.PoolClient | pg.Pool, role: 'new' | 'answered') =>
  (await client.query<{ id: number }>('SELECT id FROM ticket_statuses WHERE role = $1', [role])).rows[0].id;

const nameOf = async (staffId: number) =>
  (await one<{ name: string }>(`SELECT ${staffName('s')} AS name FROM staff s WHERE id = $1`, [staffId]))!.name;

/** Tells the assignee, or else the department, that a requester has written. */
export async function announceTicket(ticketId: number, what: string, except?: number) {
  const row = await one<{ subject: string; assignedTo: number | null; members: number[] }>(
    `SELECT t.subject, t.assigned_to AS "assignedTo",
       COALESCE((SELECT json_agg(d.staff_id) FROM department_staff d WHERE d.department_id = t.department_id), '[]') AS members
     FROM tickets t WHERE t.id = $1`,
    [ticketId],
  );
  if (!row) return;
  await notify(row.assignedTo ? [row.assignedTo] : row.members, `${what}: ${row.subject}`, `/tickets/${ticketId}`, { email: true, except });
}

export async function ticketRoutes(app: FastifyInstance) {
  ticketExtraRoutes(app);
  aiRoutes(app);

  app.get('/', async (request) => {
    const actor = requireActor(request);
    const filters = z
      .object({
        search: text().optional(),
        state: z.enum(['open', 'closed', 'all']).default('open'),
        status: queryId.optional(),
        department: queryId.optional(),
        assigned: queryId.optional(),
        customer: queryId.optional(),
        priority: z.coerce.number().int().min(1).max(4).optional(),
        project: queryId.optional(),
        sort: z.enum(['priority', 'subject', 'status', 'requester', 'lastReply', 'added']).default('priority'),
        dir: z.enum(['asc', 'desc']).optional(),
        page,
      })
      .parse(request.query);
    const params: unknown[] = [];
    const clause = whereFor(actor, filters, params);
    const dir = (filters.dir ?? (['priority', 'lastReply', 'added'].includes(filters.sort) ? 'desc' : 'asc')) === 'desc' ? 'DESC' : 'ASC';
    const total = (await one<{ total: number }>(
      `SELECT count(*)::int AS total FROM tickets t JOIN ticket_statuses st ON st.id = t.status_id WHERE ${clause}`,
      params,
    ))!.total;
    const items = await query(
      `${select} WHERE ${clause} ORDER BY ${SORTS[filters.sort]} ${dir}, t.last_reply_at DESC LIMIT ${PAGE_SIZE} OFFSET ${bind(params, (filters.page - 1) * PAGE_SIZE)}`,
      params,
    );
    return { total, page: filters.page, items };
  });

  app.get('/export', async (request, reply) => {
    const actor = requireActor(request);
    const filters = z
      .object({
        search: text().optional(),
        state: z.enum(['open', 'closed', 'all']).default('open'),
        status: queryId.optional(),
        department: queryId.optional(),
        assigned: queryId.optional(),
        customer: queryId.optional(),
        priority: z.coerce.number().int().min(1).max(4).optional(),
        project: queryId.optional(),
      })
      .parse(request.query);
    const params: unknown[] = [];
    const where = whereFor(actor, filters, params);
    const rows = await query(
      `SELECT t.id AS ticket, t.subject, d.name AS department, st.name AS status,
         CASE t.priority WHEN 1 THEN 'Low' WHEN 2 THEN 'Medium' WHEN 3 THEN 'High' ELSE 'Urgent' END AS priority,
         t.requester_name AS requester, t.requester_email AS email, ${staffName('a')} AS assignee,
         company_date(t.created_at) AS opened, company_date(t.last_reply_at) AS "last reply"
       FROM tickets t JOIN departments d ON d.id = t.department_id JOIN ticket_statuses st ON st.id = t.status_id
       LEFT JOIN staff a ON a.id = t.assigned_to WHERE ${where} ORDER BY t.id`,
      params,
    );
    reply.header('Content-Type', 'text/csv; charset=utf-8').header('Content-Disposition', 'attachment; filename="tickets.csv"');
    return toCsv(['ticket', 'subject', 'department', 'status', 'priority', 'requester', 'email', 'assignee', 'opened', 'last reply'], rows);
  });

  app.get('/:id', async (request) => {
    const { actor, ticketId } = await requireTicket(request, 'read');
    return detail(actor, ticketId);
  });

  app.post('/', { preHandler: allow('tickets', 'create') }, async (request, reply) => {
    const actor = requireActor(request);
    const { message, ...data } = createSchema.parse(request.body);
    if (data.customerId && !(await canSee(actor, 'customers', data.customerId))) throw new HttpError(400, 'You cannot use that customer');
    if (data.projectId && !(await canSee(actor, 'projects', data.projectId))) throw new HttpError(400, 'You cannot use that project');
    if (data.contactId) {
      // The contact must belong to the chosen customer; their details fill the requester.
      const contact = await one<{ name: string; email: string }>(
        `SELECT concat_ws(' ', first_name, last_name) AS name, email FROM contacts WHERE id = $1 AND customer_id = $2`,
        [data.contactId, data.customerId],
      );
      if (!contact) throw new HttpError(400, 'That contact does not belong to the customer');
      data.requesterName ||= contact.name;
      data.requesterEmail ||= contact.email;
    }
    if (!data.requesterName) throw new HttpError(400, 'Say who is asking');

    let replyId = 0;
    const ticketId = await transaction(async (client) => {
      const created = await insertRow(client, 'tickets', COLUMNS, { ...data, statusId: await statusByRole(client, 'new'), createdBy: actor.id });
      const first = await client.query<{ id: number }>(
        "INSERT INTO ticket_replies (ticket_id, body, kind, author_name) VALUES ($1, $2, 'requester', $3) RETURNING id",
        [created, message, data.requesterName],
      );
      replyId = first.rows[0].id;
      return created;
    });
    await logActivity(actor.id, 'ticket.created', data.subject);
    if (data.assignedTo) {
      await notify([data.assignedTo], `Ticket assigned to you: ${data.subject}`, `/tickets/${ticketId}`, { except: actor.id, email: true });
    } else await announceTicket(ticketId, 'New ticket', actor.id);
    return reply.code(201).send({ id: ticketId, replyId });
  });

  /**
   * A message may be changed or removed by whoever may edit tickets, or by the person who wrote it.
   * What a requester wrote is left to ticket editors.
   */
  async function requireReply(request: FastifyRequest) {
    const { actor, ticketId } = await requireTicket(request, 'work');
    const replyId = paramId(request, 'replyId');
    const row = await one<{ kind: string; authorId: number | null; first: boolean }>(
      `SELECT kind, author_id AS "authorId", id = (SELECT min(id) FROM ticket_replies WHERE ticket_id = $2) AS first
       FROM ticket_replies WHERE id = $1 AND ticket_id = $2`,
      [replyId, ticketId],
    );
    if (!row) throw new HttpError(404, 'Message not found');
    if (!can(actor, 'tickets', 'edit') && !(row.kind !== 'requester' && row.authorId === actor.id)) {
      throw new HttpError(403, 'Only the writer or a ticket editor can change this message');
    }
    return { actor, ticketId, replyId, first: row.first };
  }

  /** Corrects the record. A reply that was already emailed is not sent again. */
  app.patch('/:id/replies/:replyId', async (request) => {
    const { actor, ticketId, replyId } = await requireReply(request);
    const { body } = z.strictObject({ body: text(20_000).min(1) }).parse(request.body);
    await query('UPDATE ticket_replies SET body = $2, edited_at = now() WHERE id = $1', [replyId, body]);
    await logActivity(actor.id, 'ticket.reply_edited', `#${ticketId}`);
    return detail(actor, ticketId);
  });

  app.delete('/:id/replies/:replyId', async (request) => {
    const { actor, ticketId, replyId, first } = await requireReply(request);
    if (first) throw new HttpError(409, 'The opening message stays. Delete the ticket instead.');
    const files = await query<{ storedName: string }>('SELECT stored_name AS "storedName" FROM ticket_files WHERE reply_id = $1', [replyId]);
    await query('DELETE FROM ticket_replies WHERE id = $1', [replyId]);
    await Promise.all(files.map((file) => removeUpload(file.storedName)));
    await logActivity(actor.id, 'ticket.reply_deleted', `#${ticketId}`);
    return detail(actor, ticketId);
  });

  /** Other tickets of the same contact, or the same email address, that this person may see. */
  app.get('/:id/others', async (request) => {
    const { actor, ticketId } = await requireTicket(request, 'read');
    const params: unknown[] = [ticketId];
    const where = visible(actor, params);
    return query(
      `SELECT t.id, t.subject, st.name AS status, t.last_reply_at AS "lastReplyAt" FROM tickets t
       JOIN ticket_statuses st ON st.id = t.status_id JOIN tickets this ON this.id = $1
       WHERE t.id <> this.id AND (t.contact_id = this.contact_id
         OR (this.requester_email <> '' AND lower(t.requester_email) = lower(this.requester_email))) AND ${where}
       ORDER BY t.last_reply_at DESC LIMIT 20`,
      params,
    );
  });

  /** Help articles the requester can open, with their addresses, to put in a reply. */
  app.get('/:id/articles', async (request) => {
    await requireTicket(request, 'work');
    const open = (await one<{ value: string }>("SELECT value FROM settings WHERE key = 'publicKnowledgeBase'"))?.value === 'yes';
    const base = `${webOrigin()}${open ? '/help' : '/portal/knowledge'}`;
    const articles = await query<{ id: number; title: string }>(
      'SELECT id, title FROM kb_articles WHERE published AND NOT internal ORDER BY title LIMIT 500',
    );
    return articles.map((article) => ({ ...article, url: `${base}?article=${article.id}` }));
  });

  app.post('/:id/task', async (request, reply) => {
    const { actor, ticketId } = await requireTicket(request, 'read');
    if (!can(actor, 'tasks', 'create')) throw new HttpError(403, 'You cannot create tasks');
    const data = z
      .strictObject({ title: text().min(1), dueDate: z.iso.date().nullable().default(null), assigneeIds: z.array(id).max(50).optional() })
      .parse(request.body);
    const ticket = (await one<{ customerId: number | null; projectId: number | null; priority: number; message: string }>(
      `SELECT t.customer_id AS "customerId", t.project_id AS "projectId", t.priority,
         COALESCE((SELECT r.body FROM ticket_replies r WHERE r.ticket_id = t.id AND r.kind <> 'note' ORDER BY r.id LIMIT 1), '') AS message
       FROM tickets t WHERE t.id = $1`,
      [ticketId],
    ))!;
    // Links are carried only to records this person can see.
    const customerId = ticket.customerId && (await canSee(actor, 'customers', ticket.customerId)) ? ticket.customerId : null;
    const projectId = ticket.projectId && (await canSee(actor, 'projects', ticket.projectId)) ? ticket.projectId : null;
    const assignees = [...new Set(data.assigneeIds ?? [actor.id])];
    const taskId = await transaction(async (client) => {
      const made = await client.query<{ id: number }>(
        `INSERT INTO tasks (title, description, priority, due_date, customer_id, project_id, ticket_id, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
        [data.title, ticket.message.slice(0, 10_000), ticket.priority, data.dueDate, customerId, projectId, ticketId, actor.id],
      );
      for (const staffId of assignees) await client.query('INSERT INTO task_assignees (task_id, staff_id) VALUES ($1, $2)', [made.rows[0].id, staffId]);
      return made.rows[0].id;
    });
    await logActivity(actor.id, 'task.created', data.title);
    await notify(assignees, `You were assigned: ${data.title}`, `/tasks/${taskId}`, { except: actor.id, email: true });
    return reply.code(201).send({ id: taskId });
  });

  app.patch('/:id', async (request) => {
    const { actor, ticketId } = await requireTicket(request, 'work');
    const { custom, ...data } = updateSchema.parse(request.body);
    const existing = (await one<{ custom: Record<string, unknown>; assignedTo: number | null }>(
      'SELECT custom, assigned_to AS "assignedTo" FROM tickets WHERE id = $1',
      [ticketId],
    ))!;
    const values = custom === undefined ? undefined : await checkCustom('ticket', custom, existing.custom);
    // People working a ticket move its status; reassigning or rewriting needs edit.
    if (!can(actor, 'tickets', 'edit') && (custom !== undefined || Object.keys(data).some((key) => key !== 'statusId'))) {
      throw new HttpError(403, 'You do not have permission for this');
    }
    await updateRow(pool, 'tickets', COLUMNS, ticketId, { ...data, custom: values });
    await logActivity(actor.id, 'ticket.updated', `#${ticketId}`);
    if (data.assignedTo !== undefined && data.assignedTo !== existing.assignedTo) {
      await notify([data.assignedTo], `Ticket #${ticketId} was assigned to you`, `/tickets/${ticketId}`, { except: actor.id, email: true });
    }
    // Moving a ticket to another department can take it out of the person's view.
    const params: unknown[] = [ticketId];
    const stillVisible = await one(`SELECT 1 FROM tickets t WHERE t.id = $1 AND ${visible(actor, params)}`, params);
    return stillVisible ? detail(actor, ticketId) : { id: ticketId };
  });

  /** Moves every message into another ticket of the same requester, then removes this one. */
  app.post('/:id/merge', async (request) => {
    const { actor, ticketId } = await requireTicket(request, 'edit');
    const { intoId } = z.strictObject({ intoId: z.number().int().positive().max(2_147_483_647) }).parse(request.body);
    if (intoId === ticketId) throw new HttpError(400, 'Choose a different ticket');
    const params: unknown[] = [intoId];
    if (!(await one(`SELECT 1 FROM tickets t WHERE t.id = $1 AND ${visible(actor, params)}`, params))) {
      throw new HttpError(404, 'Ticket not found');
    }
    const mergedBy = await nameOf(actor.id);
    await transaction(async (client) => {
      const found = await client.query(
        'SELECT id, subject, customer_id AS "customerId", lower(requester_email) AS email FROM tickets WHERE id = ANY($1) ORDER BY id FOR UPDATE',
        [[ticketId, intoId]],
      );
      const source = found.rows.find((row) => row.id === ticketId);
      const target = found.rows.find((row) => row.id === intoId);
      if (!source || !target) throw new HttpError(404, 'Ticket not found');
      // Otherwise one customer would be able to read another's messages.
      if (source.customerId !== target.customerId || (source.customerId === null && source.email !== target.email)) {
        throw new HttpError(409, 'Only tickets from the same customer or requester can be merged');
      }
      await client.query('UPDATE ticket_replies SET ticket_id = $2 WHERE ticket_id = $1', [ticketId, intoId]);
      await client.query(`INSERT INTO ticket_replies (ticket_id, body, kind, author_id, author_name) VALUES ($1, $2, 'note', $3, $4)`, [
        intoId,
        `Ticket #${ticketId} "${source.subject}" was merged into this one.`,
        actor.id,
        mergedBy,
      ]);
      await client.query('DELETE FROM tickets WHERE id = $1', [ticketId]);
    });
    await logActivity(actor.id, 'ticket.merged', `#${ticketId} into #${intoId}`);
    return { id: intoId };
  });

  app.delete('/:id', async (request) => {
    const { actor, ticketId } = await requireTicket(request, 'delete');
    const files = await query<{ storedName: string }>(
      `SELECT f.stored_name AS "storedName" FROM ticket_files f JOIN ticket_replies r ON r.id = f.reply_id WHERE r.ticket_id = $1`,
      [ticketId],
    );
    await query('DELETE FROM tickets WHERE id = $1', [ticketId]);
    await Promise.all(files.map((file) => removeUpload(file.storedName)));
    await logActivity(actor.id, 'ticket.deleted', `#${ticketId}`);
    return { ok: true };
  });

  app.post('/:id/replies', async (request, reply) => {
    const { actor, ticketId } = await requireTicket(request, 'work');
    const data = replySchema.parse(request.body);
    const ticket = (await one<{ requester: string }>('SELECT requester_name AS requester FROM tickets WHERE id = $1', [ticketId]))!;
    const author = data.kind === 'requester' ? ticket.requester : await nameOf(actor.id);
    const replyId = await transaction(async (client) => {
      const created = await client.query<{ id: number }>(
        'INSERT INTO ticket_replies (ticket_id, body, kind, author_id, author_name) VALUES ($1, $2, $3, $4, $5) RETURNING id',
        [ticketId, data.body, data.kind, actor.id, author],
      );
      // An internal note changes nothing the requester would notice.
      if (data.kind !== 'note') {
        const status = data.statusId ?? (await statusByRole(client, data.kind === 'staff' ? 'answered' : 'new'));
        await client.query('UPDATE tickets SET status_id = $2, last_reply_at = now(), updated_at = now() WHERE id = $1', [ticketId, status]);
      }
      return created.rows[0].id;
    });
    await logActivity(actor.id, data.kind === 'note' ? 'ticket.note' : 'ticket.reply', `#${ticketId}`);
    // What a requester said reaches the department when nobody is assigned; colleagues' own messages only the assignee.
    if (data.kind === 'requester') await announceTicket(ticketId, 'Requester replied', actor.id);
    else {
      const { assignedTo, subject } = (await one<{ assignedTo: number | null; subject: string }>(
        'SELECT assigned_to AS "assignedTo", subject FROM tickets WHERE id = $1',
        [ticketId],
      ))!;
      const what = data.kind === 'note' ? 'New note on a ticket' : 'A colleague replied on a ticket';
      await notify([assignedTo], `${what}: ${subject}`, `/tickets/${ticketId}`, { except: actor.id, email: true });
    }
    // Only a reply is emailed: internal notes never leave the company.
    if (data.kind === 'staff') {
      const to = (await one<{ email: string; subject: string }>('SELECT requester_email AS email, subject FROM tickets WHERE id = $1', [ticketId]))!;
      const { signature } = (await one<{ signature: string }>('SELECT signature FROM staff WHERE id = $1', [actor.id]))!;
      const message = signature ? `${data.body}\n\n${signature}` : data.body;
      await queueEmail('ticket_reply', to.email, { name: ticket.requester, company: await companyName(), ticket: ticketId, subject: to.subject, message });
    }
    return reply.code(201).send({ replyId, ticket: await detail(actor, ticketId) });
  });

  app.post('/:id/replies/:replyId/files', async (request, reply) => {
    const { ticketId } = await requireTicket(request, 'work');
    const replyId = paramId(request, 'replyId');
    if (!(await one('SELECT 1 FROM ticket_replies WHERE id = $1 AND ticket_id = $2', [replyId, ticketId]))) {
      throw new HttpError(404, 'Message not found');
    }
    const count = (await one<{ n: number }>('SELECT count(*)::int AS n FROM ticket_files WHERE reply_id = $1', [replyId]))!.n;
    if (count >= 5) throw new HttpError(400, 'At most 5 files per message');
    const upload = await saveUpload(request);
    await query('INSERT INTO ticket_files (reply_id, name, stored_name) VALUES ($1, $2, $3)', [replyId, upload.name, upload.storedName]).catch(async (error) => {
      await removeUpload(upload.storedName);
      throw error;
    });
    return reply.code(201).send({ ok: true });
  });

  app.get('/:id/files/:fileId', async (request, reply) => {
    const { ticketId } = await requireTicket(request, 'read');
    const file = await one<{ name: string; storedName: string }>(
      `SELECT f.name, f.stored_name AS "storedName" FROM ticket_files f JOIN ticket_replies r ON r.id = f.reply_id
       WHERE f.id = $1 AND r.ticket_id = $2`,
      [paramId(request, 'fileId'), ticketId],
    );
    if (!file) throw new HttpError(404, 'File not found');
    return sendUpload(reply, file.storedName, file.name);
  });
}

const name = text(80).min(1);
const SETUP = {
  departments: { table: 'departments', columns: { name: 'name' }, schema: z.strictObject({ name }) },
  statuses: {
    table: 'ticket_statuses',
    columns: { name: 'name', color: 'color', position: 'position', isClosed: 'is_closed' },
    schema: z
      .strictObject({ name, color: z.string().regex(/^#[0-9a-f]{6}$/i), position: z.number().int().min(0).max(1000), isClosed: z.boolean() })
      .partial()
      .required({ name: true }),
  },
  services: { table: 'services', columns: { name: 'name' }, schema: z.strictObject({ name }) },
  blocked: { table: 'blocked_senders', columns: { value: 'value' }, schema: z.strictObject({ value: z.string().trim().toLowerCase().regex(/^[^\s@]*@[^\s@]+$/, 'Give an address, or a domain such as @example.com') }) },
  replies: { table: 'predefined_replies', columns: { title: 'title', body: 'body' }, schema: z.strictObject({ title: name, body: text(5000).min(1) }) },
} as const;

function setupList(key: string) {
  if (!Object.hasOwn(SETUP, key)) throw new HttpError(404, 'Unknown list');
  return SETUP[key as keyof typeof SETUP];
}

export async function supportSetupRoutes(app: FastifyInstance) {
  app.get('/lookups', async (request) => {
    const actor = requireActor(request);
    const allowed = (['view', 'view_own', 'create'] as const).some((a) => can(actor, 'tickets', a)) || can(actor, 'support_setup', 'edit');
    if (!allowed) throw new HttpError(403, 'You do not have permission for this');
    const [departments, statuses, services, replies, staff] = await Promise.all([
      query(
        `SELECT d.id, d.name, COALESCE((SELECT json_agg(x.staff_id) FROM department_staff x WHERE x.department_id = d.id), '[]') AS "staffIds"
         FROM departments d ORDER BY d.name`,
      ),
      query('SELECT id, name, color, position, is_closed AS "isClosed", role FROM ticket_statuses ORDER BY position, id'),
      query('SELECT id, name FROM services ORDER BY name'),
      query('SELECT id, title, body FROM predefined_replies ORDER BY title'),
      query(`SELECT id, ${staffName('s')} AS name FROM staff s WHERE active ORDER BY name`),
    ]);
    // Customers and their contacts are offered only to people allowed to see them.
    let customers: unknown[] = [];
    if (can(actor, 'customers', 'view') || can(actor, 'customers', 'view_own')) {
      const params: unknown[] = [];
      const own = can(actor, 'customers', 'view')
        ? 'TRUE'
        : `(c.created_by = ${bind(params, actor.id)} OR EXISTS (SELECT 1 FROM customer_admins a WHERE a.customer_id = c.id AND a.staff_id = $1))`;
      customers = await query(
        `SELECT c.id, c.company AS name,
           COALESCE((SELECT json_agg(json_build_object('id', k.id, 'name', concat_ws(' ', k.first_name, k.last_name)) ORDER BY k.id)
             FROM contacts k WHERE k.customer_id = c.id AND k.active), '[]') AS contacts
         FROM customers c WHERE ${own} ORDER BY c.company LIMIT 1000`,
        params,
      );
    }
    const blocked = can(actor, 'support_setup', 'edit') ? await query('SELECT id, value FROM blocked_senders ORDER BY value') : [];
    const fields = await query("SELECT id, entity, label, type, options, required, active, position FROM custom_fields WHERE entity = 'ticket' ORDER BY position, id");
    return { departments, statuses, services, replies, staff, customers, blocked, fields };
  });

  const guard = { preHandler: allow('support_setup', 'edit') };

  app.post('/setup/:list', guard, async (request, reply) => {
    const list = setupList((request.params as { list: string }).list);
    await insertRow(pool, list.table, list.columns, list.schema.parse(request.body) as Record<string, unknown>);
    return reply.code(201).send({ ok: true });
  });

  app.delete('/setup/:list/:id', guard, async (request) => {
    const key = (request.params as { list: string }).list;
    const list = setupList(key);
    const rowId = paramId(request);
    if (key === 'statuses' && (await one('SELECT 1 FROM ticket_statuses WHERE id = $1 AND role IS NOT NULL', [rowId]))) {
      throw new HttpError(409, 'The system uses this status. It cannot be removed.');
    }
    await query(`DELETE FROM ${list.table} WHERE id = $1`, [rowId]);
    return { ok: true };
  });

  app.post('/departments/:id/staff', guard, async (request) => {
    const departmentId = paramId(request);
    const { staffIds } = z.strictObject({ staffIds: z.array(id).max(200) }).parse(request.body);
    await transaction(async (client) => {
      await client.query('DELETE FROM department_staff WHERE department_id = $1', [departmentId]);
      for (const staffId of new Set(staffIds)) {
        await client.query('INSERT INTO department_staff (department_id, staff_id) VALUES ($1, $2)', [departmentId, staffId]);
      }
    });
    return { ok: true };
  });
}
