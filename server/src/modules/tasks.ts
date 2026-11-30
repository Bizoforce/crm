import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { one, query, transaction } from '../lib/db.js';
import { allow, HttpError, logActivity, requireActor } from '../lib/http.js';
import { can, type Actor } from '../lib/permissions.js';
import {
  customInput,
  checkCustom,
  bind,
  canSee,
  id,
  insertRow,
  likeTerm,
  page,
  PAGE_SIZE,
  paramId,
  queryId,
  requireRecord,
  staffName,
  text,
  updateRow,
  visibleSql,
} from '../lib/records.js';
import { notify } from '../lib/notify.js';
import { amount } from './sales-setup.js';
import { findTemplate } from './templates.js';
import { attachmentRoutes, deleteWithFiles } from './attachments.js';
import { companyToday } from '../lib/company.js';
import { draftInvoice } from './sales.js';
import { toCsv } from '../lib/csv.js';
import { visible as visibleTickets } from './tickets.js';

export const TASK_STATUSES = ['not_started', 'in_progress', 'testing', 'feedback', 'complete'] as const;
const date = z.iso.date().nullable();

const COLUMNS = {
  title: 'title',
  description: 'description',
  status: 'status',
  priority: 'priority',
  startDate: 'start_date',
  dueDate: 'due_date',
  projectId: 'project_id',
  milestoneId: 'milestone_id',
  customerId: 'customer_id',
  leadId: 'lead_id',
  createdBy: 'created_by',
  repeatEvery: 'repeat_every',
  repeatUnit: 'repeat_unit',
  custom: 'custom',
  billable: 'billable',
  hourlyRate: 'hourly_rate',
};
const shape = {
  title: text().min(1),
  description: text(10_000),
  status: z.enum(TASK_STATUSES),
  priority: z.number().int().min(1).max(4),
  startDate: date,
  dueDate: date,
  projectId: id.nullable(),
  milestoneId: id.nullable(),
  assigneeIds: z.array(id).max(50),
  followerIds: z.array(id).max(50),
  repeatEvery: z.number().int().min(1).max(365).nullable(),
  repeatUnit: z.enum(['day', 'week', 'month', 'year']).nullable(),
  billable: z.boolean(),
  custom: customInput,
  hourlyRate: amount,
};
const createSchema = z
  .strictObject({ ...shape, customerId: id.nullable(), leadId: id.nullable() })
  .partial()
  .required({ title: true });
const updateSchema = z.strictObject({ ...shape, customerId: id.nullable(), leadId: id.nullable() }).partial();

const filterSchema = z.object({
  search: text().optional(),
  status: z.enum([...TASK_STATUSES, 'open', 'all']).default('open'),
  assigned: queryId.optional(),
  project: queryId.optional(),
  customer: queryId.optional(),
  lead: queryId.optional(),
  ticket: queryId.optional(),
  priority: z.coerce.number().int().min(1).max(4).optional(),
  due: z.enum(['overdue', 'today']).optional(),
  unassigned: z.enum(['true']).optional(),
  sort: z.enum(['due', 'title', 'priority', 'status', 'project', 'added']).default('due'),
  dir: z.enum(['asc', 'desc']).optional(),
  page,
});

// Column names come only from this list, never from the request.
const SORTS = { due: 't.due_date', title: 'lower(t.title)', priority: 't.priority', status: 't.status', project: 'lower(p.name)', added: 't.id' };
const orderBy = (filters: z.infer<typeof filterSchema>) =>
  `ORDER BY ${SORTS[filters.sort]} ${filters.dir === 'desc' ? 'DESC' : 'ASC'} NULLS LAST, t.priority DESC, t.id DESC`;

const select = `SELECT t.id, t.title, t.status, t.priority, t.start_date AS "startDate", t.due_date AS "dueDate",
  t.project_id AS "projectId", p.name AS project, t.milestone_id AS "milestoneId",
  COALESCE((SELECT json_agg(json_build_object('id', s.id, 'name', ${staffName('s')}) ORDER BY s.id)
    FROM task_assignees a JOIN staff s ON s.id = a.staff_id WHERE a.task_id = t.id), '[]') AS assignees,
  (SELECT count(*)::int FROM checklist_items c WHERE c.task_id = t.id) AS "checklistTotal",
  (SELECT count(*)::int FROM checklist_items c WHERE c.task_id = t.id AND c.done) AS "checklistDone"
  FROM tasks t LEFT JOIN projects p ON p.id = t.project_id`;

function whereFor(actor: Actor, filters: z.infer<typeof filterSchema>, params: unknown[]) {
  const where = [visibleSql(actor, 'tasks', 't', params)];
  if (filters.status === 'open') where.push("t.status <> 'complete'");
  else if (filters.status !== 'all') where.push(`t.status = ${bind(params, filters.status)}`);
  if (filters.search) where.push(`t.title ILIKE ${bind(params, likeTerm(filters.search))}`);
  if (filters.assigned) {
    where.push(`EXISTS (SELECT 1 FROM task_assignees a WHERE a.task_id = t.id AND a.staff_id = ${bind(params, filters.assigned)})`);
  }
  if (filters.project) where.push(`t.project_id = ${bind(params, filters.project)}`);
  if (filters.customer) where.push(`t.customer_id = ${bind(params, filters.customer)}`);
  if (filters.lead) where.push(`t.lead_id = ${bind(params, filters.lead)}`);
  if (filters.ticket) where.push(`t.ticket_id = ${bind(params, filters.ticket)}`);
  if (filters.priority) where.push(`t.priority = ${bind(params, filters.priority)}`);
  if (filters.due === 'overdue') where.push("t.due_date < company_today() AND t.status <> 'complete'");
  if (filters.due === 'today') where.push('t.due_date = company_today()');
  if (filters.unassigned) where.push('NOT EXISTS (SELECT 1 FROM task_assignees a WHERE a.task_id = t.id)');
  return where.join(' AND ');
}

async function isAssignee(taskId: number, staffId: number) {
  return !!(await one('SELECT 1 FROM task_assignees WHERE task_id = $1 AND staff_id = $2', [taskId, staffId]));
}

/** Assignees do the work, so they may update progress without the general edit permission. */
async function requireWork(request: FastifyRequest) {
  const { actor, recordId } = await requireRecord(request, 'tasks', 'read');
  if (!can(actor, 'tasks', 'edit') && !(await isAssignee(recordId, actor.id))) {
    throw new HttpError(403, 'Only assignees or task editors can do this');
  }
  return { actor, recordId };
}

/** A link is only allowed to something the actor can already see. */
async function assertLinks(actor: Actor, data: { projectId?: number | null; customerId?: number | null; leadId?: number | null }) {
  const links = [['projects', data.projectId], ['customers', data.customerId], ['leads', data.leadId]] as const;
  for (const [kind, value] of links) {
    if (value && !(await canSee(actor, kind, value))) throw new HttpError(400, `You cannot link to that ${kind.slice(0, -1)}`);
  }
}

async function assertMilestone(projectId: number | null, milestoneId: number | null | undefined) {
  if (!milestoneId) return;
  const found = projectId && (await one('SELECT 1 FROM milestones WHERE id = $1 AND project_id = $2', [milestoneId, projectId]));
  if (!found) throw new HttpError(400, 'That milestone is not part of this project');
}

function assertDates(start: string | null | undefined, due: string | null | undefined) {
  if (start && due && due < start) throw new HttpError(400, 'The due date is before the start date');
}

/** Everyone with a part in a task: assignees, followers and whoever added it. */
export async function taskPeople(taskId: number) {
  const rows = await query<{ id: number }>(
    `SELECT staff_id AS id FROM task_assignees WHERE task_id = $1 UNION SELECT staff_id FROM task_followers WHERE task_id = $1
     UNION SELECT created_by FROM tasks WHERE id = $1 AND created_by IS NOT NULL`,
    [taskId],
  );
  return rows.map((row) => row.id);
}

export const tellTaskStatus = async (taskId: number, title: string, status: string, actorId: number) =>
  notify(await taskPeople(taskId), `Task "${title}" is now ${status.replace('_', ' ')}`, `/tasks/${taskId}`, { except: actorId, email: true });

async function setPeople(client: pg.PoolClient, table: 'task_assignees' | 'task_followers', taskId: number, ids?: number[]) {
  if (ids === undefined) return;
  await client.query(`DELETE FROM ${table} WHERE task_id = $1`, [taskId]);
  for (const staffId of new Set(ids)) await client.query(`INSERT INTO ${table} (task_id, staff_id) VALUES ($1, $2)`, [taskId, staffId]);
}

async function applyStatus(client: pg.PoolClient, taskId: number, status: string | undefined) {
  if (status === undefined) return;
  await client.query(
    `UPDATE tasks SET completed_at = CASE WHEN $2 THEN COALESCE(completed_at, now()) END WHERE id = $1`,
    [taskId, status === 'complete'],
  );
  // Nothing should keep counting against a finished task.
  if (status === 'complete') await client.query('UPDATE time_entries SET ended_at = now() WHERE task_id = $1 AND ended_at IS NULL', [taskId]);
}

/** Counting starts from the task's own dates, or today, whenever the repeat is changed. */
async function setRepeat(client: pg.PoolClient, taskId: number) {
  await client.query(
    `UPDATE tasks SET repeat_count = 0,
       repeat_every = CASE WHEN repeat_unit IS NULL THEN NULL ELSE repeat_every END,
       repeat_unit = CASE WHEN repeat_every IS NULL THEN NULL ELSE repeat_unit END,
       repeat_anchor = CASE WHEN repeat_every IS NULL OR repeat_unit IS NULL THEN NULL
         ELSE COALESCE(start_date, due_date, company_today()) END
     WHERE id = $1`,
    [taskId],
  );
}

/** The ticket's subject, for someone who may see that ticket. */
async function canSeeTicket(actor: Actor, ticketId: number) {
  if (!can(actor, 'tickets', 'view') && !can(actor, 'tickets', 'view_own')) return undefined;
  const params: unknown[] = [ticketId];
  return one<{ subject: string }>(`SELECT t.subject FROM tickets t WHERE t.id = $1 AND ${visibleTickets(actor, params)}`, params);
}

async function detail(actor: Actor, taskId: number) {
  const task = (await one<{ customerId: number | null; leadId: number | null }>(
    `SELECT t.description, t.customer_id AS "customerId", t.lead_id AS "leadId", t.created_at AS "createdAt",
       t.repeat_every AS "repeatEvery", t.repeat_unit AS "repeatUnit", t.billable, t.hourly_rate::text AS "hourlyRate", t.custom,
       t.completed_at AS "completedAt",
       COALESCE((SELECT json_agg(f.staff_id) FROM task_followers f WHERE f.task_id = t.id), '[]') AS "followerIds"
     FROM tasks t WHERE t.id = $1`,
    [taskId],
  ))!;
  const summary = await one(`${select} WHERE t.id = $1`, [taskId]);
  const checklist = await query('SELECT id, text, done FROM checklist_items WHERE task_id = $1 ORDER BY id', [taskId]);
  const comments = await query(
    `SELECT c.id, c.body, c.created_at AS "createdAt", c.created_by AS "createdBy", ${staffName('s')} AS author
     FROM task_comments c LEFT JOIN staff s ON s.id = c.created_by WHERE c.task_id = $1 ORDER BY c.id DESC`,
    [taskId],
  );
  const time = await query(
    `SELECT e.id, e.staff_id AS "staffId", ${staffName('s')} AS person, e.started_at AS "startedAt", e.ended_at AS "endedAt", e.note, e.invoice_id AS "invoiceId",
       EXTRACT(EPOCH FROM COALESCE(e.ended_at, now()) - e.started_at)::int AS seconds
     FROM time_entries e JOIN staff s ON s.id = e.staff_id WHERE e.task_id = $1 ORDER BY e.started_at DESC`,
    [taskId],
  );
  // The name of a linked record is shown only to people who may see that record.
  const related: { href: string; label: string }[] = [];
  if (task.customerId && (await canSee(actor, 'customers', task.customerId))) {
    const row = await one<{ company: string }>('SELECT company FROM customers WHERE id = $1', [task.customerId]);
    related.push({ href: `/customers/${task.customerId}`, label: row!.company });
  }
  if (task.leadId && (await canSee(actor, 'leads', task.leadId))) {
    const row = await one<{ name: string }>('SELECT name FROM leads WHERE id = $1', [task.leadId]);
    related.push({ href: `/leads/${task.leadId}`, label: row!.name });
  }
  const ticket = await one<{ ticketId: number | null }>('SELECT ticket_id AS "ticketId" FROM tasks WHERE id = $1', [taskId]);
  if (ticket?.ticketId) {
    const found = await canSeeTicket(actor, ticket.ticketId);
    if (found) related.push({ href: `/tickets/${ticket.ticketId}`, label: `Ticket #${ticket.ticketId}: ${found.subject}` });
  }
  return { ...summary, ...task, checklist, comments, time, related };
}

export async function taskRoutes(app: FastifyInstance) {
  attachmentRoutes(app, 'tasks');

  app.get('/', async (request) => {
    const filters = filterSchema.parse(request.query);
    const params: unknown[] = [];
    const where = whereFor(requireActor(request), filters, params);
    const total = (await one<{ total: number }>(`SELECT count(*)::int AS total FROM tasks t WHERE ${where}`, params))!.total;
    const items = await query(
      `${select} WHERE ${where} ${orderBy(filters)}
       LIMIT ${PAGE_SIZE} OFFSET ${bind(params, (filters.page - 1) * PAGE_SIZE)}`,
      params,
    );
    return { total, page: filters.page, items };
  });

  app.get('/export', async (request, reply) => {
    const filters = filterSchema.parse(request.query);
    const params: unknown[] = [];
    const where = whereFor(requireActor(request), filters, params);
    const rows = await query(
      `SELECT t.title, t.description, t.status, CASE t.priority WHEN 1 THEN 'Low' WHEN 2 THEN 'Medium' WHEN 3 THEN 'High' ELSE 'Urgent' END AS priority,
         t.start_date AS "start date", t.due_date AS "due date", p.name AS project,
         (SELECT string_agg(${staffName('s')}, '; ' ORDER BY s.id) FROM task_assignees a JOIN staff s ON s.id = a.staff_id WHERE a.task_id = t.id) AS assignees
       FROM tasks t LEFT JOIN projects p ON p.id = t.project_id WHERE ${where} ${orderBy(filters)}`,
      params,
    );
    reply.header('Content-Type', 'text/csv; charset=utf-8').header('Content-Disposition', 'attachment; filename="tasks.csv"');
    return toCsv(['title', 'description', 'status', 'priority', 'start date', 'due date', 'project', 'assignees'], rows);
  });

  app.get('/:id', async (request) => {
    const { actor, recordId } = await requireRecord(request, 'tasks', 'read');
    return detail(actor, recordId);
  });

  app.post('/', { preHandler: allow('tasks', 'create') }, async (request, reply) => {
    const actor = requireActor(request);
    const { assigneeIds, followerIds, custom, ...data } = createSchema.parse(request.body);
    const values = custom === undefined ? undefined : await checkCustom('task', custom);
    await assertLinks(actor, data);
    await assertMilestone(data.projectId ?? null, data.milestoneId);
    assertDates(data.startDate, data.dueDate);
    const taskId = await transaction(async (client) => {
      const created = await insertRow(client, 'tasks', COLUMNS, { ...data, custom: values, createdBy: actor.id });
      await setPeople(client, 'task_assignees', created, assigneeIds ?? [actor.id]);
      await setPeople(client, 'task_followers', created, followerIds);
      await applyStatus(client, created, data.status);
      if (data.repeatEvery || data.repeatUnit) await setRepeat(client, created);
      return created;
    });
    await logActivity(actor.id, 'task.created', data.title);
    await notify(assigneeIds ?? [], `You were assigned: ${data.title}`, `/tasks/${taskId}`, { except: actor.id, email: true });
    const following = (followerIds ?? []).filter((staffId) => !assigneeIds?.includes(staffId));
    await notify(following, `You are following: ${data.title}`, `/tasks/${taskId}`, { except: actor.id, email: true });
    return reply.code(201).send({ id: taskId });
  });

  app.patch('/:id', async (request) => {
    const { actor, recordId } = await requireRecord(request, 'tasks', 'read');
    const input = updateSchema.parse(request.body);
    const progressOnly = Object.keys(input).every((key) => key === 'status');
    if (!can(actor, 'tasks', 'edit') && !(progressOnly && (await isAssignee(recordId, actor.id)))) {
      throw new HttpError(403, 'You do not have permission for this');
    }
    const { assigneeIds, followerIds, custom, ...data } = input;
    const existing = (await one<{ custom: Record<string, unknown> }>('SELECT custom FROM tasks WHERE id = $1', [recordId]))!;
    const values = custom === undefined ? undefined : await checkCustom('task', custom, existing.custom);
    const before = (await one<{ title: string; status: string; projectId: number | null; milestoneId: number | null; startDate: string | null; dueDate: string | null; customerId: number | null; leadId: number | null }>(
      `SELECT title, status, customer_id AS "customerId", lead_id AS "leadId", project_id AS "projectId", milestone_id AS "milestoneId", start_date AS "startDate", due_date AS "dueDate"
       FROM tasks WHERE id = $1`,
      [recordId],
    ))!;
    const projectId = data.projectId === undefined ? before.projectId : data.projectId;
    const moved = projectId !== before.projectId;
    if (moved) await assertLinks(actor, { projectId });
    await assertLinks(actor, {
      customerId: data.customerId !== before.customerId ? data.customerId : undefined,
      leadId: data.leadId !== before.leadId ? data.leadId : undefined,
    });
    // A milestone belongs to one project, so moving the task drops it.
    if (moved && data.milestoneId === undefined) data.milestoneId = null;
    await assertMilestone(projectId, data.milestoneId);
    assertDates(
      data.startDate === undefined ? before.startDate : data.startDate,
      data.dueDate === undefined ? before.dueDate : data.dueDate,
    );

    const followed = (await query<{ staffId: number }>('SELECT staff_id AS "staffId" FROM task_followers WHERE task_id = $1', [recordId])).map((r) => r.staffId);
    const had = (await query<{ staffId: number }>('SELECT staff_id AS "staffId" FROM task_assignees WHERE task_id = $1', [recordId])).map((r) => r.staffId);
    await transaction(async (client) => {
      // Saving the same repeat again must not restart the count.
      const previous = (await client.query('SELECT repeat_every AS every, repeat_unit AS unit FROM tasks WHERE id = $1 FOR UPDATE', [recordId])).rows[0];
      const repeatChanged =
        (data.repeatEvery !== undefined && data.repeatEvery !== previous.every) ||
        (data.repeatUnit !== undefined && data.repeatUnit !== previous.unit);
      await updateRow(client, 'tasks', COLUMNS, recordId, { ...data, custom: values });
      await setPeople(client, 'task_assignees', recordId, assigneeIds);
      await setPeople(client, 'task_followers', recordId, followerIds);
      await applyStatus(client, recordId, data.status);
      if (repeatChanged) await setRepeat(client, recordId);
    });
    await logActivity(actor.id, 'task.updated', before.title);
    const added = (assigneeIds ?? []).filter((staffId) => !had.includes(staffId));
    await notify(added, `You were assigned: ${before.title}`, `/tasks/${recordId}`, { except: actor.id, email: true });
    const newFollowers = (followerIds ?? []).filter((staffId) => !followed.includes(staffId) && !added.includes(staffId));
    await notify(newFollowers, `You are following: ${before.title}`, `/tasks/${recordId}`, { except: actor.id, email: true });
    if (data.status !== undefined && data.status !== before.status) await tellTaskStatus(recordId, data.title ?? before.title, data.status, actor.id);
    return detail(actor, recordId);
  });

  app.delete('/:id', async (request) => {
    const { actor, recordId } = await requireRecord(request, 'tasks', 'delete');
    const removed = await deleteWithFiles('tasks', recordId, () =>
      one<{ title: string }>('DELETE FROM tasks WHERE id = $1 RETURNING title', [recordId]),
    );
    await logActivity(actor.id, 'task.deleted', removed?.title);
    return { ok: true };
  });

  /** The same work again: details, people and checklist. No time, comments, files or status. */
  app.post('/:id/copy', async (request, reply) => {
    const { actor, recordId } = await requireRecord(request, 'tasks', 'read');
    if (!can(actor, 'tasks', 'create')) throw new HttpError(403, 'You do not have permission for this');
    const { title } = z.strictObject({ title: text().min(1) }).parse(request.body);
    const copyId = await transaction(async (client) => {
      const made = (
        await client.query<{ id: number }>(
          `INSERT INTO tasks (title, description, priority, start_date, due_date, project_id, milestone_id, customer_id, lead_id, created_by,
             billable, hourly_rate, custom)
           SELECT $2, description, priority, start_date, due_date, project_id, milestone_id, customer_id, lead_id, $3, billable, hourly_rate, custom
           FROM tasks WHERE id = $1 RETURNING id`,
          [recordId, title, actor.id],
        )
      ).rows[0].id;
      await client.query('INSERT INTO task_assignees SELECT $2, staff_id FROM task_assignees WHERE task_id = $1', [recordId, made]);
      await client.query('INSERT INTO task_followers SELECT $2, staff_id FROM task_followers WHERE task_id = $1', [recordId, made]);
      await client.query('INSERT INTO checklist_items (task_id, text) SELECT $2, text FROM checklist_items WHERE task_id = $1 ORDER BY id', [recordId, made]);
      return made;
    });
    await logActivity(actor.id, 'task.copied', title);
    const assignees = await query<{ id: number }>('SELECT staff_id AS id FROM task_assignees WHERE task_id = $1', [copyId]);
    await notify(assignees.map((row) => row.id), `You were assigned: ${title}`, `/tasks/${copyId}`, { except: actor.id, email: true });
    return reply.code(201).send({ id: copyId });
  });

  app.post('/:id/checklist', async (request) => {
    const { actor, recordId } = await requireWork(request);
    const body = z.strictObject({ text: text(500).min(1) }).parse(request.body);
    await query('INSERT INTO checklist_items (task_id, text) VALUES ($1, $2)', [recordId, body.text]);
    return detail(actor, recordId);
  });

  /** A draft invoice for a customer task's unbilled time, in the base currency. */
  app.post('/:id/invoice', async (request, reply) => {
    const { actor, recordId } = await requireRecord(request, 'tasks', 'read');
    if (!can(actor, 'invoices', 'create')) throw new HttpError(403, 'You cannot create invoices');
    const task = (await one<{ title: string; projectId: number | null; customerId: number | null; billable: boolean; rate: string }>(
      `SELECT title, project_id AS "projectId", customer_id AS "customerId", billable, hourly_rate::text AS rate FROM tasks WHERE id = $1`,
      [recordId],
    ))!;
    if (task.projectId) throw new HttpError(409, 'Bill this task through its project');
    if (!task.customerId || !task.billable || Number(task.rate) === 0) {
      throw new HttpError(409, 'The task needs a customer, an hourly rate and to be billable');
    }
    const time = (await one<{ seconds: number; ids: number[] | null }>(
      `SELECT COALESCE(sum(EXTRACT(EPOCH FROM ended_at - started_at)), 0)::int AS seconds, array_agg(id) AS ids
       FROM time_entries WHERE task_id = $1 AND ended_at IS NOT NULL AND invoice_id IS NULL`,
      [recordId],
    ))!;
    const hours = (Math.round(time.seconds / 36) / 100).toFixed(2);
    if (!time.ids || Number(hours) === 0) throw new HttpError(409, 'There is no unbilled time');
    const currency = (await one<{ id: number }>('SELECT id FROM currencies ORDER BY is_base DESC, id LIMIT 1'))!;
    const create = await draftInvoice(actor, {
      customerId: task.customerId,
      currencyId: currency.id,
      issueDate: await companyToday(),
      lines: [{ name: task.title.slice(0, 200), quantity: hours, unit: 'h', rate: task.rate }],
    });
    const invoiceId = await transaction(async (client) => {
      const created = await create(client, actor.id);
      const claimed = await client.query('UPDATE time_entries SET invoice_id = $1 WHERE id = ANY($2) AND invoice_id IS NULL', [created, time.ids]);
      if (claimed.rowCount !== time.ids!.length) throw new HttpError(409, 'Something was billed meanwhile. Try again.');
      return created;
    });
    await logActivity(actor.id, 'task.invoiced', `#${recordId} to #${invoiceId}`);
    return reply.code(201).send({ invoiceId });
  });

  app.post('/:id/checklist/template', async (request) => {
    const { actor, recordId } = await requireWork(request);
    const { templateId } = z.strictObject({ templateId: id }).parse(request.body);
    const template = await findTemplate(templateId, 'checklist');
    if (!template) throw new HttpError(404, 'Checklist not found');
    const lines = template.body.split('\n').map((line) => line.trim()).filter(Boolean).slice(0, 100);
    for (const line of lines) await query('INSERT INTO checklist_items (task_id, text) VALUES ($1, $2)', [recordId, line.slice(0, 500)]);
    return detail(actor, recordId);
  });

  app.patch('/:id/checklist/:itemId', async (request) => {
    const { actor, recordId } = await requireWork(request);
    const body = z.strictObject({ done: z.boolean(), text: text(500).min(1) }).partial().parse(request.body);
    const found = await one('UPDATE checklist_items SET done = COALESCE($3, done), text = COALESCE($4, text) WHERE id = $1 AND task_id = $2 RETURNING id', [
      paramId(request, 'itemId'),
      recordId,
      body.done ?? null,
      body.text ?? null,
    ]);
    if (!found) throw new HttpError(404, 'Item not found');
    return detail(actor, recordId);
  });

  app.delete('/:id/checklist/:itemId', async (request) => {
    const { actor, recordId } = await requireWork(request);
    await query('DELETE FROM checklist_items WHERE id = $1 AND task_id = $2', [paramId(request, 'itemId'), recordId]);
    return detail(actor, recordId);
  });

  app.post('/:id/comments', async (request) => {
    const { actor, recordId } = await requireRecord(request, 'tasks', 'read');
    const { body } = z.strictObject({ body: text(5000).min(1) }).parse(request.body);
    await query('INSERT INTO task_comments (task_id, body, created_by) VALUES ($1, $2, $3)', [recordId, body, actor.id]);
    const { title } = (await one<{ title: string }>('SELECT title FROM tasks WHERE id = $1', [recordId]))!;
    await notify(await taskPeople(recordId), `New comment on task: ${title}`, `/tasks/${recordId}`, { except: actor.id, email: true });
    return detail(actor, recordId);
  });

  app.patch('/:id/comments/:commentId', async (request) => {
    const { actor, recordId } = await requireRecord(request, 'tasks', 'read');
    const { body } = z.strictObject({ body: text(5000).min(1) }).parse(request.body);
    const found = await one('UPDATE task_comments SET body = $5 WHERE id = $1 AND task_id = $2 AND ($3 OR created_by = $4) RETURNING id', [
      paramId(request, 'commentId'),
      recordId,
      actor.isAdmin,
      actor.id,
      body,
    ]);
    if (!found) throw new HttpError(404, 'Comment not found');
    return detail(actor, recordId);
  });

  app.delete('/:id/comments/:commentId', async (request) => {
    const { actor, recordId } = await requireRecord(request, 'tasks', 'read');
    const found = await one('DELETE FROM task_comments WHERE id = $1 AND task_id = $2 AND ($3 OR created_by = $4) RETURNING id', [
      paramId(request, 'commentId'),
      recordId,
      actor.isAdmin,
      actor.id,
    ]);
    if (!found) throw new HttpError(404, 'Comment not found');
    return detail(actor, recordId);
  });

  app.post('/:id/timer/start', async (request) => {
    const { actor, recordId } = await requireWork(request);
    const task = await one<{ status: string }>('SELECT status FROM tasks WHERE id = $1', [recordId]);
    if (task!.status === 'complete') throw new HttpError(409, 'Reopen the task before tracking time on it');
    await transaction(async (client) => {
      await client.query('SELECT id FROM staff WHERE id = $1 FOR UPDATE', [actor.id]);
      // Starting a timer stops whichever one was running.
      await client.query('UPDATE time_entries SET ended_at = now() WHERE staff_id = $1 AND ended_at IS NULL', [actor.id]);
      await client.query('INSERT INTO time_entries (task_id, staff_id, started_at) VALUES ($1, $2, now())', [recordId, actor.id]);
    });
    return detail(actor, recordId);
  });

  app.post('/:id/timer/stop', async (request) => {
    const { actor, recordId } = await requireRecord(request, 'tasks', 'read');
    await query('UPDATE time_entries SET ended_at = now() WHERE task_id = $1 AND staff_id = $2 AND ended_at IS NULL', [recordId, actor.id]);
    return detail(actor, recordId);
  });

  app.post('/:id/time', async (request) => {
    const { actor, recordId } = await requireWork(request);
    const body = z
      .strictObject({ startedAt: z.iso.datetime(), endedAt: z.iso.datetime(), note: text(500).default(''), staffId: id.optional() })
      .parse(request.body);
    const worker = body.staffId ?? actor.id;
    // Recording another person's hours changes what is billed for them.
    if (worker !== actor.id) {
      if (!can(actor, 'tasks', 'edit')) throw new HttpError(403, 'You may only log your own time');
      if (!(await one('SELECT 1 FROM staff WHERE id = $1 AND active', [worker]))) throw new HttpError(400, 'That person cannot be chosen');
    }
    const hours = (Date.parse(body.endedAt) - Date.parse(body.startedAt)) / 3_600_000;
    if (hours <= 0 || hours > 24) throw new HttpError(400, 'A time entry must end after it starts and last at most 24 hours');
    if (worker !== actor.id) await logActivity(actor.id, 'task.time_for_colleague', `task #${recordId}, staff #${worker}`);
    await query('INSERT INTO time_entries (task_id, staff_id, started_at, ended_at, note) VALUES ($1, $2, $3, $4, $5)', [
      recordId,
      worker,
      body.startedAt,
      body.endedAt,
      body.note,
    ]);
    return detail(actor, recordId);
  });

  app.delete('/:id/time/:entryId', async (request) => {
    const { actor, recordId } = await requireRecord(request, 'tasks', 'read');
    if (await one('SELECT 1 FROM time_entries WHERE id = $1 AND task_id = $2 AND invoice_id IS NOT NULL', [paramId(request, 'entryId'), recordId])) {
      throw new HttpError(409, 'This time is on an invoice');
    }
    const found = await one('DELETE FROM time_entries WHERE id = $1 AND task_id = $2 AND invoice_id IS NULL AND ($3 OR staff_id = $4) RETURNING id', [
      paramId(request, 'entryId'),
      recordId,
      actor.isAdmin,
      actor.id,
    ]);
    if (!found) throw new HttpError(404, 'Time entry not found');
    return detail(actor, recordId);
  });
}
