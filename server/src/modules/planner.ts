// Calendar, personal to-do list, reminders, and the choices the work screens need.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { one, query } from '../lib/db.js';
import { HttpError, requireActor, signedIn } from '../lib/http.js';
import { can, type Actor } from '../lib/permissions.js';
import { canSee, id, paramId, staffName, text, visibleSql, type Kind } from '../lib/records.js';
import { seenOpportunity } from './opportunities.js';
import { REMINDER_HREF } from './reminders.js';
import { visible as visibleContracts } from './contracts.js';
import { visible as visibleDocuments } from './sales.js';

const mayList = (actor: Actor, kind: Kind) => can(actor, kind, 'view') || can(actor, kind, 'view_own');

const reminderSelect = `SELECT r.id, r.text, r.remind_at AS "remindAt", r.task_id AS "taskId", r.lead_id AS "leadId",
  r.customer_id AS "customerId", r.opportunity_id AS "opportunityId", r.remind_at <= now() AS due, ${REMINDER_HREF} AS href FROM reminders r`;

const myReminders = (staffId: number) =>
  query(`${reminderSelect} WHERE r.staff_id = $1 AND r.dismissed_at IS NULL ORDER BY r.remind_at LIMIT 200`, [staffId]);

/** `staffId` null means the follow-ups of everyone. */
export const followUps = (staffId: number | null) =>
  query<{ id: number; overdue: boolean; today: boolean }>(
    `SELECT r.id, r.text, r.remind_at AS "remindAt", r.remind_at <= now() AS overdue, company_date(r.remind_at) = company_today() AS today,
       ${staffName('s')} AS person, r.staff_id AS "staffId", COALESCE(o.title, l.name, k.company) AS about,
       CASE WHEN r.opportunity_id IS NOT NULL THEN 'Requirement' WHEN r.lead_id IS NOT NULL THEN 'Lead' ELSE 'Client' END AS kind,
       CASE WHEN r.opportunity_id IS NOT NULL THEN '/opportunities?search=' || replace(replace(replace(replace(o.title, '%', '%25'), '&', '%26'), '#', '%23'), '+', '%2B')
            WHEN r.lead_id IS NOT NULL THEN '/leads/' || r.lead_id ELSE '/customers/' || r.customer_id END AS href
     FROM reminders r JOIN staff s ON s.id = r.staff_id
     LEFT JOIN leads l ON l.id = r.lead_id LEFT JOIN customers k ON k.id = r.customer_id LEFT JOIN opportunities o ON o.id = r.opportunity_id
     WHERE r.dismissed_at IS NULL AND num_nonnulls(r.lead_id, r.customer_id, r.opportunity_id) > 0 AND ($1::int IS NULL OR r.staff_id = $1)
     ORDER BY r.remind_at, r.id LIMIT 500`,
    [staffId],
  );

const myTodos = (staffId: number) => query('SELECT id, text, done FROM todos WHERE staff_id = $1 ORDER BY done, position, id', [staffId]);

export async function plannerRoutes(app: FastifyInstance) {
  app.addHook('preHandler', signedIn);

  app.get('/lookups', async (request) => {
    const actor = requireActor(request);
    const visible = async (kind: Kind, columns: string, order: string) => {
      if (!mayList(actor, kind)) return [];
      const params: unknown[] = [];
      return query(`SELECT ${columns} FROM ${kind} r WHERE ${visibleSql(actor, kind, 'r', params)} ORDER BY ${order} LIMIT 1000`, params);
    };
    const usesStaff = ['projects', 'tasks'].some((kind) => mayList(actor, kind as Kind) || can(actor, kind as Kind, 'create'));
    return {
      staff: usesStaff ? await query(`SELECT id, ${staffName('s')} AS name FROM staff s WHERE active ORDER BY name`) : [],
      projects: await visible('projects', 'r.id, r.name', 'r.name'),
      customers: await visible('customers', 'r.id, r.company AS name', 'r.company'),
      fields: usesStaff
        ? await query(
            `SELECT id, entity, label, type, options, required, active, position FROM custom_fields
             WHERE entity IN ('project', 'task') ORDER BY entity, position, id`,
          )
        : [],
    };
  });

  app.get('/calendar', async (request) => {
    const actor = requireActor(request);
    const range = z.object({ from: z.iso.date(), to: z.iso.date() }).parse(request.query);
    const days = (Date.parse(range.to) - Date.parse(range.from)) / 86_400_000;
    if (days < 0 || days > 62) throw new HttpError(400, 'Ask for at most two months at a time');

    const events = await query(
      `SELECT id, title, starts_on AS "from", ends_on AS "to", is_public AS "isPublic", created_by AS "createdBy",
         to_char(start_time, 'HH24:MI') AS "startTime", to_char(end_time, 'HH24:MI') AS "endTime", description
       FROM events WHERE (is_public OR created_by = $1) AND starts_on <= $3 AND ends_on >= $2 ORDER BY starts_on, start_time NULLS FIRST, id`,
      [actor.id, range.from, range.to],
    );
    // The person's own open reminders, on the day they fall due where the company is.
    const reminders = await query(
      `SELECT r.id, r.text AS title, company_date(r.remind_at) AS date, ${REMINDER_HREF} AS href FROM reminders r
       WHERE r.staff_id = $1 AND r.dismissed_at IS NULL AND company_date(r.remind_at) BETWEEN $2 AND $3 ORDER BY r.remind_at LIMIT 500`,
      [actor.id, range.from, range.to],
    );
    const may = (feature: 'invoices' | 'estimates' | 'contracts') => can(actor, feature, 'view') || can(actor, feature, 'view_own');
    /** Unpaid invoices falling due, and sent estimates expiring. */
    const documents = async (feature: 'invoices' | 'estimates', kind: 'invoice' | 'estimate') => {
      if (!may(feature)) return [];
      const params: unknown[] = [range.from, range.to];
      const unpaid = kind === 'invoice'
        ? `AND d.total > COALESCE((SELECT sum(p.amount) FROM payments p WHERE p.invoice_id = d.id), 0)
             + COALESCE((SELECT sum(a.amount) FROM credit_applications a WHERE a.invoice_id = d.id), 0)`
        : '';
      return query(
        `SELECT d.id, d.full_number || ' · ' || d.client_name AS title, d.due_date AS date FROM documents d
         WHERE d.kind = '${kind}' AND d.status = 'sent' AND d.due_date BETWEEN $1 AND $2 ${unpaid} AND ${visibleDocuments(actor, feature, params)}
         ORDER BY d.due_date, d.id LIMIT 500`,
        params,
      );
    };
    const contractDates = async () => {
      if (!may('contracts')) return [];
      const params: unknown[] = [range.from, range.to];
      const where = visibleContracts(actor, params);
      return query(
        `SELECT x.id, x.subject AS title, d.date, d.what FROM contracts x
         CROSS JOIN LATERAL (VALUES (x.start_date, 'starts'), (x.end_date, 'ends')) d(date, what)
         WHERE x.status <> 'cancelled' AND d.date BETWEEN $1 AND $2 AND ${where} ORDER BY d.date, x.id LIMIT 500`,
        params,
      );
    };
    const dated = async (kind: 'tasks' | 'projects', titleColumn: string, dateColumn: string, condition: string) => {
      if (!mayList(actor, kind)) return [];
      const params: unknown[] = [range.from, range.to];
      return query(
        `SELECT r.id, r.${titleColumn} AS title, r.${dateColumn} AS date FROM ${kind} r
         WHERE r.${dateColumn} BETWEEN $1 AND $2 AND ${condition} AND ${visibleSql(actor, kind, 'r', params)}`,
        params,
      );
    };
    return {
      events,
      reminders,
      invoices: await documents('invoices', 'invoice'),
      estimates: await documents('estimates', 'estimate'),
      contracts: await contractDates(),
      tasks: await dated('tasks', 'title', 'due_date', "r.status <> 'complete'"),
      projects: await dated('projects', 'name', 'deadline', "r.status NOT IN ('finished', 'cancelled')"),
    };
  });

  const time = z.union([z.literal(''), z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Give a time such as 14:30')]).default('');
  const eventSchema = z
    .strictObject({
      title: text().min(1),
      from: z.iso.date(),
      to: z.iso.date(),
      isPublic: z.boolean().default(false),
      startTime: time,
      endTime: time,
      description: text(2000).default(''),
    })
    .refine((data) => data.to >= data.from, 'The end is before the start')
    .refine((data) => !data.endTime || !!data.startTime, 'Give a start time too')
    .refine((data) => data.from !== data.to || !data.endTime || data.endTime >= data.startTime, 'The end is before the start');
  const eventValues = (data: z.infer<typeof eventSchema>) =>
    [data.title, data.from, data.to, data.isPublic, data.startTime || null, data.endTime || null, data.description];

  app.post('/events', async (request, reply) => {
    const actor = requireActor(request);
    const data = eventSchema.parse(request.body);
    const row = await one(
      `INSERT INTO events (title, starts_on, ends_on, is_public, start_time, end_time, description, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [...eventValues(data), actor.id],
    );
    return reply.code(201).send(row);
  });

  app.put('/events/:id', async (request) => {
    const actor = requireActor(request);
    const data = eventSchema.parse(request.body);
    const found = await one(
      `UPDATE events SET title = $1, starts_on = $2, ends_on = $3, is_public = $4, start_time = $5, end_time = $6, description = $7
       WHERE id = $8 AND ($9 OR created_by = $10) RETURNING id`,
      [...eventValues(data), paramId(request), actor.isAdmin, actor.id],
    );
    if (!found) throw new HttpError(404, 'Event not found');
    return { ok: true };
  });

  app.delete('/events/:id', async (request) => {
    const actor = requireActor(request);
    const found = await one('DELETE FROM events WHERE id = $1 AND ($2 OR created_by = $3) RETURNING id', [
      paramId(request),
      actor.isAdmin,
      actor.id,
    ]);
    if (!found) throw new HttpError(404, 'Event not found');
    return { ok: true };
  });

  // A to-do list is private: every statement is limited to the signed-in person.
  app.get('/todos', (request) => myTodos(requireActor(request).id));

  app.post('/todos', async (request) => {
    const actor = requireActor(request);
    const data = z.strictObject({ text: text(500).min(1) }).parse(request.body);
    // A new one goes to the end of the list.
    await query('INSERT INTO todos (staff_id, text, position) SELECT $1, $2, COALESCE(max(position), 0) + 1 FROM todos WHERE staff_id = $1', [actor.id, data.text]);
    return myTodos(actor.id);
  });

  app.patch('/todos/:id', async (request) => {
    const actor = requireActor(request);
    const data = z.strictObject({ done: z.boolean(), text: text(500).min(1) }).partial().parse(request.body);
    const found = await one('UPDATE todos SET done = COALESCE($3, done), text = COALESCE($4, text) WHERE id = $1 AND staff_id = $2 RETURNING id', [
      paramId(request),
      actor.id,
      data.done ?? null,
      data.text ?? null,
    ]);
    if (!found) throw new HttpError(404, 'To-do not found');
    return myTodos(actor.id);
  });

  /** The ids in the order wanted. Ids that are not the person's own change nothing. */
  app.post('/todos/order', async (request) => {
    const actor = requireActor(request);
    const { ids } = z.strictObject({ ids: z.array(id).max(500) }).parse(request.body);
    await query(
      `UPDATE todos t SET position = x.position FROM unnest($2::int[]) WITH ORDINALITY x(id, position) WHERE t.id = x.id AND t.staff_id = $1`,
      [actor.id, ids],
    );
    return myTodos(actor.id);
  });

  app.delete('/todos/:id', async (request) => {
    const actor = requireActor(request);
    await query('DELETE FROM todos WHERE id = $1 AND staff_id = $2', [paramId(request), actor.id]);
    return myTodos(actor.id);
  });

  app.get('/reminders', (request) => myReminders(requireActor(request).id));

  app.post('/reminders', async (request, reply) => {
    const actor = requireActor(request);
    const data = z
      .strictObject({
        text: text(500).min(1),
        remindAt: z.iso.datetime(),
        staffId: id.optional(),
        taskId: id.optional(),
        leadId: id.optional(),
        customerId: id.optional(),
        opportunityId: id.optional(),
      })
      .parse(request.body);
    const recipient = data.staffId ?? actor.id;
    const links = [['tasks', data.taskId], ['leads', data.leadId], ['customers', data.customerId]] as const;
    for (const [kind, value] of links) {
      if (value && !(await canSee(actor, kind, value))) throw new HttpError(400, 'You cannot link to that record');
    }
    // Refused as missing when the person may not see it.
    if (data.opportunityId) await seenOpportunity(actor, data.opportunityId);
    const row = await one(
      `INSERT INTO reminders (staff_id, remind_at, text, task_id, lead_id, customer_id, opportunity_id, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [recipient, data.remindAt, data.text, data.taskId ?? null, data.leadId ?? null, data.customerId ?? null, data.opportunityId ?? null, actor.id],
    );
    return reply.code(201).send(row);
  });

  /** Reminders still open about a lead, client or opportunity: your own, or (administrators) everyone's. */
  app.get('/follow-ups', async (request) => {
    const actor = requireActor(request);
    const { scope } = z.object({ scope: z.enum(['mine', 'all']).default('mine') }).parse(request.query);
    if (scope === 'all' && !actor.isAdmin) throw new HttpError(403, 'Only an administrator sees the follow-ups of everyone');
    return followUps(scope === 'all' ? null : actor.id);
  });

  app.post('/reminders/:id/dismiss', async (request) => {
    const actor = requireActor(request);
    const found = await one('UPDATE reminders SET dismissed_at = now() WHERE id = $1 AND staff_id = $2 RETURNING id', [paramId(request), actor.id]);
    if (!found) throw new HttpError(404, 'Reminder not found');
    return myReminders(actor.id);
  });
}
