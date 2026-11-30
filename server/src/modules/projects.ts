import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { one, pool, query, transaction } from '../lib/db.js';
import { allow, HttpError, logActivity, requireActor } from '../lib/http.js';
import { can, type Actor } from '../lib/permissions.js';
import {
  customInput,
  checkCustom,
  addNote,
  bind,
  canSee,
  deleteNote,
  editNote,
  queryId,
  listNotes,
  id,
  insertRow,
  likeTerm,
  page,
  PAGE_SIZE,
  paramId,
  requireRecord,
  staffName,
  text,
  updateRow,
  visibleSql,
} from '../lib/records.js';
import { amount } from './sales-setup.js';
import { projectBillingRoutes } from './project-billing.js';
import { attachmentRoutes, deleteWithFiles } from './attachments.js';
import { notify } from '../lib/notify.js';
import { visible as visibleExpenses } from './expenses.js';
import { visible as visibleDocuments } from './sales.js';
import { visible as visibleTickets } from './tickets.js';
import { toCsv } from '../lib/csv.js';

export const PROJECT_STATUSES = ['not_started', 'in_progress', 'on_hold', 'finished', 'cancelled'] as const;
const date = z.iso.date().nullable();

const COLUMNS = {
  name: 'name',
  description: 'description',
  customerId: 'customer_id',
  status: 'status',
  startDate: 'start_date',
  deadline: 'deadline',
  custom: 'custom',
  portalVisible: 'portal_visible',
  billingType: 'billing_type',
  billingRate: 'billing_rate',
  currencyId: 'currency_id',
  createdBy: 'created_by',
};
const shape = {
  name: text().min(1),
  description: text(10_000),
  customerId: id.nullable(),
  status: z.enum(PROJECT_STATUSES),
  startDate: date,
  deadline: date,
  billingType: z.enum(['none', 'fixed', 'project_hours', 'task_hours']),
  billingRate: amount,
  currencyId: id.nullable(),
  memberIds: z.array(id).max(100),
  custom: customInput,
  portalVisible: z.boolean(),
};
const createSchema = z.strictObject(shape).partial().required({ name: true });
const updateSchema = z.strictObject(shape).partial();

const milestoneShape = { name: text().min(1), dueDate: date };
const MILESTONE_COLUMNS = { projectId: 'project_id', name: 'name', dueDate: 'due_date', position: 'position' };

const select = `SELECT p.id, p.name, p.status, p.start_date AS "startDate", p.deadline, p.customer_id AS "customerId", c.company AS customer,
  (SELECT count(*)::int FROM tasks t WHERE t.project_id = p.id) AS "taskTotal",
  (SELECT count(*)::int FROM tasks t WHERE t.project_id = p.id AND t.status = 'complete') AS "taskDone"
  FROM projects p LEFT JOIN customers c ON c.id = p.customer_id`;

function assertDates(start: string | null | undefined, end: string | null | undefined) {
  if (start && end && end < start) throw new HttpError(400, 'The deadline is before the start date');
}

const listSchema = z.object({
  search: text().optional(),
  status: z.enum([...PROJECT_STATUSES, 'all']).default('all'),
  customer: queryId.optional(),
  member: queryId.optional(),
  sort: z.enum(['added', 'name', 'customer', 'deadline', 'status']).default('added'),
  dir: z.enum(['asc', 'desc']).optional(),
  page,
});

// Column names come only from this list, never from the request.
const SORTS = { added: 'p.id', name: 'lower(p.name)', customer: 'lower(c.company)', deadline: 'p.deadline', status: 'p.status' };

function whereFor(actor: Actor, filters: z.infer<typeof listSchema>, params: unknown[]) {
  const where = [visibleSql(actor, 'projects', 'p', params)];
  if (filters.search) where.push(`p.name ILIKE ${bind(params, likeTerm(filters.search))}`);
  if (filters.status !== 'all') where.push(`p.status = ${bind(params, filters.status)}`);
  if (filters.customer) where.push(`p.customer_id = ${bind(params, filters.customer)}`);
  if (filters.member) {
    where.push(`EXISTS (SELECT 1 FROM project_members m WHERE m.project_id = p.id AND m.staff_id = ${bind(params, filters.member)})`);
  }
  return where.join(' AND ');
}

async function setMembers(client: pg.PoolClient, projectId: number, ids?: number[]) {
  if (ids === undefined) return;
  await client.query('DELETE FROM project_members WHERE project_id = $1', [projectId]);
  for (const staffId of new Set(ids)) {
    await client.query('INSERT INTO project_members (project_id, staff_id) VALUES ($1, $2)', [projectId, staffId]);
  }
}

const membersOf = async (projectId: number) =>
  (await query<{ id: number }>('SELECT staff_id AS id FROM project_members WHERE project_id = $1', [projectId])).map((row) => row.id);

const tellAdded = (staffIds: number[], name: string, projectId: number, actorId: number) =>
  notify(staffIds, `You were added to the project ${name}`, `/projects/${projectId}`, { except: actorId, email: true });

/** Members and whoever started the discussion. */
async function tellDiscussion(projectId: number, what: string, authorId: number | null, actorId: number) {
  await notify([...(await membersOf(projectId)), authorId], what, `/projects/${projectId}`, { except: actorId, email: true });
}

/** Rates are for people who run projects or raise invoices, not every member. */
async function billingOf(actor: Actor, projectId: number) {
  if (!can(actor, 'projects', 'edit') && !can(actor, 'invoices', 'create')) return {};
  const billing = await one(
    `SELECT p.billing_type AS "billingType", p.billing_rate::text AS "billingRate", p.currency_id AS "currencyId",
       COALESCE((SELECT sum(EXTRACT(EPOCH FROM e.ended_at - e.started_at))::int FROM time_entries e JOIN tasks t ON t.id = e.task_id
         WHERE t.project_id = p.id AND t.billable AND e.ended_at IS NOT NULL AND e.invoice_id IS NULL), 0) AS "unbilledSeconds"
     FROM projects p WHERE p.id = $1`,
    [projectId],
  );
  return { billing };
}

async function detail(actor: Actor, projectId: number) {
  const project = await one(`${select} WHERE p.id = $1`, [projectId]);
  const extra = await one(
    `SELECT p.description, p.custom, p.portal_visible AS "portalVisible",
       COALESCE((SELECT json_agg(json_build_object('id', s.id, 'name', ${staffName('s')}) ORDER BY s.id)
         FROM project_members m JOIN staff s ON s.id = m.staff_id WHERE m.project_id = p.id), '[]') AS members,
       COALESCE((SELECT sum(EXTRACT(EPOCH FROM COALESCE(e.ended_at, now()) - e.started_at))::int
         FROM time_entries e JOIN tasks t ON t.id = e.task_id WHERE t.project_id = p.id), 0) AS seconds
     FROM projects p WHERE p.id = $1`,
    [projectId],
  );
  const milestones = await query(
    'SELECT id, name, due_date AS "dueDate" FROM milestones WHERE project_id = $1 ORDER BY due_date NULLS LAST, position, id',
    [projectId],
  );
  const discussions = await query(
    `SELECT d.id, d.subject, d.body, d.created_at AS "createdAt", d.created_by AS "createdBy", ${staffName('s')} AS author,
       COALESCE((SELECT json_agg(json_build_object('id', c.id, 'body', c.body, 'createdAt', c.created_at, 'author', ${staffName('u')}) ORDER BY c.id)
         FROM discussion_comments c LEFT JOIN staff u ON u.id = c.created_by WHERE c.discussion_id = d.id), '[]') AS comments
     FROM discussions d LEFT JOIN staff s ON s.id = d.created_by WHERE d.project_id = $1 ORDER BY d.id DESC`,
    [projectId],
  );
  return { ...project, ...extra, ...(await billingOf(actor, projectId)), milestones, discussions, notes: await listNotes('projects', projectId) };
}

async function requireDiscussion(request: FastifyRequest) {
  const { actor, recordId } = await requireRecord(request, 'projects', 'read');
  const discussion = await one<{ id: number; createdBy: number | null }>(
    'SELECT id, created_by AS "createdBy" FROM discussions WHERE id = $1 AND project_id = $2',
    [paramId(request, 'discussionId'), recordId],
  );
  if (!discussion) throw new HttpError(404, 'Discussion not found');
  return { actor, recordId, discussion };
}

export async function projectRoutes(app: FastifyInstance) {
  attachmentRoutes(app, 'projects');
  projectBillingRoutes(app);

  app.get('/', async (request) => {
    const actor = requireActor(request);
    const filters = listSchema.parse(request.query);
    const params: unknown[] = [];
    const clause = whereFor(actor, filters, params);
    const total = (await one<{ total: number }>(`SELECT count(*)::int AS total FROM projects p WHERE ${clause}`, params))!.total;
    // Pinned projects come first, whatever the order; each person pins their own.
    const me = bind(params, actor.id);
    const pinned = `EXISTS (SELECT 1 FROM project_pins x WHERE x.project_id = p.id AND x.staff_id = ${me})`;
    const dir = (filters.dir ?? (filters.sort === 'added' ? 'desc' : 'asc')) === 'desc' ? 'DESC' : 'ASC';
    const items = await query(
      `${select.replace('SELECT p.id,', `SELECT p.id, ${pinned} AS pinned,`)} WHERE ${clause}
       ORDER BY ${pinned} DESC, ${SORTS[filters.sort]} ${dir} NULLS LAST, p.id DESC
       LIMIT ${PAGE_SIZE} OFFSET ${bind(params, (filters.page - 1) * PAGE_SIZE)}`,
      params,
    );
    return { total, page: filters.page, items };
  });

  app.get('/export', async (request, reply) => {
    const params: unknown[] = [];
    const where = whereFor(requireActor(request), listSchema.parse(request.query), params);
    const rows = await query(
      `SELECT p.name, c.company AS customer, p.status, p.start_date AS "start date", p.deadline, p.description,
         (SELECT string_agg(${staffName('s')}, '; ' ORDER BY s.id) FROM project_members m JOIN staff s ON s.id = m.staff_id WHERE m.project_id = p.id) AS members
       FROM projects p LEFT JOIN customers c ON c.id = p.customer_id WHERE ${where} ORDER BY p.id`,
      params,
    );
    reply.header('Content-Type', 'text/csv; charset=utf-8').header('Content-Disposition', 'attachment; filename="projects.csv"');
    return toCsv(['name', 'customer', 'status', 'start date', 'deadline', 'description', 'members'], rows);
  });

  app.post('/:id/pin', async (request) => {
    const { actor, recordId } = await requireRecord(request, 'projects', 'read');
    const removed = await one('DELETE FROM project_pins WHERE staff_id = $1 AND project_id = $2 RETURNING project_id', [actor.id, recordId]);
    if (!removed) await query('INSERT INTO project_pins (staff_id, project_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [actor.id, recordId]);
    return { pinned: !removed };
  });

  app.get('/:id', async (request) => {
    const { actor, recordId } = await requireRecord(request, 'projects', 'read');
    return detail(actor, recordId);
  });

  /** The project's tickets, expenses, invoices and time per person. Each is null without permission. */
  app.get('/:id/overview', async (request) => {
    const { actor, recordId } = await requireRecord(request, 'projects', 'read');
    const may = (feature: 'tickets' | 'expenses' | 'invoices' | 'tasks') => can(actor, feature, 'view') || can(actor, feature, 'view_own');
    const section = async (feature: 'tickets' | 'expenses' | 'invoices' | 'tasks', build: (params: unknown[]) => string) => {
      if (!may(feature)) return null;
      const params: unknown[] = [recordId];
      return query(build(params), params);
    };
    return {
      tickets: await section('tickets', (params) =>
        `SELECT t.id, t.subject, st.name AS status FROM tickets t JOIN ticket_statuses st ON st.id = t.status_id
         WHERE t.project_id = $1 AND ${visibleTickets(actor, params)} ORDER BY t.id DESC LIMIT 200`),
      expenses: await section('expenses', (params) =>
        `SELECT e.id, e.amount::text AS amount, c.code AS currency, e.spent_on AS "spentOn", k.name AS category, e.vendor, e.billable,
           e.invoice_id IS NOT NULL AS invoiced
         FROM expenses e JOIN expense_categories k ON k.id = e.category_id JOIN currencies c ON c.id = e.currency_id
         WHERE e.project_id = $1 AND ${visibleExpenses(actor, params)} ORDER BY e.spent_on DESC, e.id DESC LIMIT 200`),
      invoices: await section('invoices', (params) =>
        `SELECT d.id, d.full_number AS number, d.status, d.issue_date AS "issueDate", d.total::text AS total, c.code AS currency
         FROM documents d JOIN currencies c ON c.id = d.currency_id
         WHERE d.project_id = $1 AND d.kind = 'invoice' AND ${visibleDocuments(actor, 'invoices', params)} ORDER BY d.id DESC LIMIT 200`),
      time: await section('tasks', (params) =>
        `SELECT e.staff_id AS "staffId", ${staffName('s')} AS person,
           sum(EXTRACT(EPOCH FROM COALESCE(e.ended_at, now()) - e.started_at))::int AS seconds
         FROM time_entries e JOIN tasks t ON t.id = e.task_id JOIN staff s ON s.id = e.staff_id
         WHERE t.project_id = $1 AND ${visibleSql(actor, 'tasks', 't', params)} GROUP BY e.staff_id, s.first_name, s.last_name ORDER BY seconds DESC`),
    };
  });

  app.post('/', { preHandler: allow('projects', 'create') }, async (request, reply) => {
    const actor = requireActor(request);
    const { memberIds, custom, ...data } = createSchema.parse(request.body);
    const values = custom === undefined ? undefined : await checkCustom('project', custom);
    if (data.customerId && !(await canSee(actor, 'customers', data.customerId))) throw new HttpError(400, 'You cannot link to that customer');
    assertDates(data.startDate, data.deadline);
    const projectId = await transaction(async (client) => {
      const created = await insertRow(client, 'projects', COLUMNS, { ...data, custom: values, createdBy: actor.id });
      await setMembers(client, created, memberIds ?? [actor.id]);
      return created;
    });
    await logActivity(actor.id, 'project.created', data.name);
    await tellAdded(memberIds ?? [], data.name, projectId, actor.id);
    return reply.code(201).send({ id: projectId });
  });

  app.patch('/:id', async (request) => {
    const { actor, recordId } = await requireRecord(request, 'projects', 'edit');
    const { memberIds, custom, ...data } = updateSchema.parse(request.body);
    const existing = (await one<{ custom: Record<string, unknown> }>('SELECT custom FROM projects WHERE id = $1', [recordId]))!;
    const values = custom === undefined ? undefined : await checkCustom('project', custom, existing.custom);
    const before = (await one<{ name: string; customerId: number | null; startDate: string | null; deadline: string | null }>(
      'SELECT name, customer_id AS "customerId", start_date AS "startDate", deadline FROM projects WHERE id = $1',
      [recordId],
    ))!;
    if (data.customerId && data.customerId !== before.customerId && !(await canSee(actor, 'customers', data.customerId))) {
      throw new HttpError(400, 'You cannot link to that customer');
    }
    assertDates(
      data.startDate === undefined ? before.startDate : data.startDate,
      data.deadline === undefined ? before.deadline : data.deadline,
    );
    const had = await membersOf(recordId);
    await transaction(async (client) => {
      await updateRow(client, 'projects', COLUMNS, recordId, { ...data, custom: values });
      await setMembers(client, recordId, memberIds);
    });
    await logActivity(actor.id, 'project.updated', before.name);
    await tellAdded((memberIds ?? []).filter((staffId) => !had.includes(staffId)), data.name ?? before.name, recordId, actor.id);
    return detail(actor, recordId);
  });

  app.delete('/:id', async (request) => {
    const { actor, recordId } = await requireRecord(request, 'projects', 'delete');
    const removed = await deleteWithFiles('projects', recordId, () =>
      one<{ name: string }>('DELETE FROM projects WHERE id = $1 RETURNING name', [recordId]),
    );
    await logActivity(actor.id, 'project.deleted', removed?.name);
    return { ok: true };
  });

  /** The same plan again: settings, members, milestones, tasks and checklists. No time, files or dates. */
  app.post('/:id/copy', async (request, reply) => {
    const { actor, recordId } = await requireRecord(request, 'projects', 'read');
    if (!can(actor, 'projects', 'create')) throw new HttpError(403, 'You do not have permission for this');
    const { name } = z.strictObject({ name: text().min(1) }).parse(request.body);
    // Tasks the person cannot see stay behind.
    const params: unknown[] = [recordId];
    const tasks = can(actor, 'tasks', 'view') || can(actor, 'tasks', 'view_own')
      ? await query<{ id: number }>(`SELECT t.id FROM tasks t WHERE t.project_id = $1 AND ${visibleSql(actor, 'tasks', 't', params)} ORDER BY t.id`, params)
      : [];

    const copyId = await transaction(async (client) => {
      const project = (
        await client.query<{ id: number }>(
          `INSERT INTO projects (name, description, customer_id, billing_type, billing_rate, currency_id, custom, created_by)
           SELECT $2, description, customer_id, billing_type, billing_rate, currency_id, custom, $3 FROM projects WHERE id = $1 RETURNING id`,
          [recordId, name, actor.id],
        )
      ).rows[0].id;
      await client.query('INSERT INTO project_members (project_id, staff_id) SELECT $2, staff_id FROM project_members WHERE project_id = $1', [recordId, project]);
      const milestones = new Map<number, number>();
      for (const row of (await client.query('SELECT id, name, position FROM milestones WHERE project_id = $1 ORDER BY id', [recordId])).rows) {
        const made = await client.query('INSERT INTO milestones (project_id, name, position) VALUES ($1, $2, $3) RETURNING id', [project, row.name, row.position]);
        milestones.set(row.id, made.rows[0].id);
      }
      for (const { id: taskId } of tasks) {
        const source = (await client.query('SELECT milestone_id FROM tasks WHERE id = $1', [taskId])).rows[0];
        const made = (
          await client.query(
            `INSERT INTO tasks (title, description, priority, project_id, milestone_id, created_by, billable, hourly_rate, custom)
             SELECT title, description, priority, $2, $3, $4, billable, hourly_rate, custom FROM tasks WHERE id = $1 RETURNING id`,
            [taskId, project, milestones.get(source.milestone_id) ?? null, actor.id],
          )
        ).rows[0].id;
        await client.query('INSERT INTO task_assignees SELECT $2, staff_id FROM task_assignees WHERE task_id = $1', [taskId, made]);
        await client.query('INSERT INTO task_followers SELECT $2, staff_id FROM task_followers WHERE task_id = $1', [taskId, made]);
        await client.query('INSERT INTO checklist_items (task_id, text) SELECT $2, text FROM checklist_items WHERE task_id = $1 ORDER BY id', [taskId, made]);
      }
      return project;
    });
    await logActivity(actor.id, 'project.copied', name);
    await tellAdded(await membersOf(copyId), name, copyId, actor.id);
    return reply.code(201).send({ id: copyId });
  });

  /** What happened on the project lately, newest first, put together from its records. */
  app.get('/:id/activity', async (request) => {
    const { actor, recordId } = await requireRecord(request, 'projects', 'read');
    const params: unknown[] = [recordId];
    // Task entries only for tasks this person could open.
    const seen = can(actor, 'tasks', 'view') || can(actor, 'tasks', 'view_own') ? visibleSql(actor, 'tasks', 't', params) : 'FALSE';
    return query(
      `SELECT x.at, x.text, ${staffName('s')} AS who FROM (
         SELECT t.created_at AS at, 'Task added: ' || t.title AS text, t.created_by AS staff_id FROM tasks t WHERE t.project_id = $1 AND ${seen}
         UNION ALL SELECT t.completed_at, 'Task completed: ' || t.title, NULL FROM tasks t WHERE t.project_id = $1 AND t.completed_at IS NOT NULL AND ${seen}
         UNION ALL SELECT c.created_at, 'Comment on ' || t.title, c.created_by FROM task_comments c JOIN tasks t ON t.id = c.task_id WHERE t.project_id = $1 AND ${seen}
         UNION ALL SELECT d.created_at, 'Discussion: ' || d.subject, d.created_by FROM discussions d WHERE d.project_id = $1
         UNION ALL SELECT a.created_at, 'File added: ' || a.name, a.uploaded_by FROM attachments a WHERE a.project_id = $1
         UNION ALL SELECT n.created_at, 'Note added', n.created_by FROM notes n WHERE n.project_id = $1
       ) x LEFT JOIN staff s ON s.id = x.staff_id ORDER BY x.at DESC LIMIT 50`,
      params,
    );
  });

  app.post('/:id/notes', (request) => addNote(request, 'projects'));
  app.patch('/:id/notes/:noteId', (request) => editNote(request, 'projects'));
  app.delete('/:id/notes/:noteId', (request) => deleteNote(request, 'projects'));

  app.post('/:id/milestones', async (request) => {
    const { actor, recordId } = await requireRecord(request, 'projects', 'edit');
    const data = z.strictObject(milestoneShape).partial().required({ name: true }).parse(request.body);
    await insertRow(pool, 'milestones', MILESTONE_COLUMNS, { ...data, projectId: recordId });
    return detail(actor, recordId);
  });

  app.patch('/:id/milestones/:milestoneId', async (request) => {
    const { actor, recordId } = await requireRecord(request, 'projects', 'edit');
    const data = z.strictObject(milestoneShape).partial().parse(request.body);
    const milestoneId = paramId(request, 'milestoneId');
    const found = await one('SELECT 1 FROM milestones WHERE id = $1 AND project_id = $2', [milestoneId, recordId]);
    if (!found) throw new HttpError(404, 'Milestone not found');
    await updateRow(pool, 'milestones', MILESTONE_COLUMNS, milestoneId, data);
    return detail(actor, recordId);
  });

  app.delete('/:id/milestones/:milestoneId', async (request) => {
    const { actor, recordId } = await requireRecord(request, 'projects', 'edit');
    await query('DELETE FROM milestones WHERE id = $1 AND project_id = $2', [paramId(request, 'milestoneId'), recordId]);
    return detail(actor, recordId);
  });

  app.post('/:id/discussions', async (request) => {
    const { actor, recordId } = await requireRecord(request, 'projects', 'read');
    const data = z.strictObject({ subject: text().min(1), body: text(5000).default('') }).parse(request.body);
    await query('INSERT INTO discussions (project_id, subject, body, created_by) VALUES ($1, $2, $3, $4)', [
      recordId,
      data.subject,
      data.body,
      actor.id,
    ]);
    await tellDiscussion(recordId, `New project discussion: ${data.subject}`, null, actor.id);
    return detail(actor, recordId);
  });

  app.post('/:id/discussions/:discussionId/comments', async (request) => {
    const { actor, recordId, discussion } = await requireDiscussion(request);
    const { body } = z.strictObject({ body: text(5000).min(1) }).parse(request.body);
    await query('INSERT INTO discussion_comments (discussion_id, body, created_by) VALUES ($1, $2, $3)', [discussion.id, body, actor.id]);
    const { subject } = (await one<{ subject: string }>('SELECT subject FROM discussions WHERE id = $1', [discussion.id]))!;
    await tellDiscussion(recordId, `Reply in project discussion: ${subject}`, discussion.createdBy, actor.id);
    return detail(actor, recordId);
  });

  app.delete('/:id/discussions/:discussionId', async (request) => {
    const { actor, recordId, discussion } = await requireDiscussion(request);
    if (!actor.isAdmin && discussion.createdBy !== actor.id) throw new HttpError(403, 'Only its author can delete a discussion');
    await query('DELETE FROM discussions WHERE id = $1', [discussion.id]);
    return detail(actor, recordId);
  });
}
