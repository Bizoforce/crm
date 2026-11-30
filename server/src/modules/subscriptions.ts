// A subscription raises a draft invoice every period. No payment gateway is involved.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { one, query, transaction } from '../lib/db.js';
import { allow, HttpError, logActivity, requireActor } from '../lib/http.js';
import { can, type Action, type Actor } from '../lib/permissions.js';
import { bind, canSee, id, paramId, text } from '../lib/records.js';
import { companyToday } from '../lib/company.js';
import { amount } from './sales-setup.js';
import { draftInvoice } from './sales.js';
import { issueAndEmail } from './invoice-delivery.js';

const lineSchema = z.strictObject({
  name: text().min(1),
  description: text(2000).default(''),
  quantity: z.string().regex(/^(?!0+(\.0+)?$)\d{1,9}(\.\d{1,3})?$/, 'Enter a quantity above zero'),
  unit: text(30).default(''),
  rate: amount,
  taxIds: z.array(id).max(5).default([]),
  hsn: text(20).default(''),
});
const schema = z.strictObject({
  name: text().min(1),
  customerId: id,
  currencyId: id,
  /** How many months or weeks between invoices, as intervalUnit says. */
  intervalMonths: z.number().int().min(1).max(36),
  intervalUnit: z.enum(['month', 'week']).default('month'),
  startDate: z.iso.date(),
  dueDays: z.number().int().min(0).max(365).default(15),
  autoSend: z.boolean().default(false),
  lines: z.array(lineSchema).min(1).max(50),
});

// Each date is counted from the start date, so a 31st stays a month end instead of drifting.
const periods = (count: string, unit: string, every: string) =>
  `make_interval(months => CASE ${unit} WHEN 'month' THEN (${count}) * ${every} ELSE 0 END,
     weeks => CASE ${unit} WHEN 'week' THEN (${count}) * ${every} ELSE 0 END)`;
const NEXT_DATE = `(s.start_date + ${periods('s.periods_billed', 's.interval_unit', 's.interval_months')})::date`;

const select = `SELECT s.id, s.name, s.customer_id AS "customerId", c.company AS customer, s.currency_id AS "currencyId", k.code AS currency,
  s.lines, s.interval_months AS "intervalMonths", s.interval_unit AS "intervalUnit", s.start_date AS "startDate", s.due_days AS "dueDays", s.auto_send AS "autoSend", s.status,
  s.periods_billed AS "periodsBilled", ${NEXT_DATE} AS "nextDate", s.last_error AS "lastError",
  COALESCE((SELECT json_agg(json_build_object('id', d.id, 'number', d.full_number, 'date', d.issue_date) ORDER BY d.id DESC)
    FROM documents d WHERE d.subscription_id = s.id), '[]') AS invoices
  FROM subscriptions s JOIN customers c ON c.id = s.customer_id JOIN currencies k ON k.id = s.currency_id`;

function visible(actor: Actor, params: unknown[]) {
  if (can(actor, 'subscriptions', 'view')) return 'TRUE';
  if (!can(actor, 'subscriptions', 'view_own')) throw new HttpError(403, 'You do not have permission for this');
  const me = bind(params, actor.id);
  return `(s.created_by = ${me} OR EXISTS (SELECT 1 FROM customer_admins ca WHERE ca.customer_id = s.customer_id AND ca.staff_id = ${me}))`;
}

async function requireSubscription(request: FastifyRequest, action: Action) {
  const actor = requireActor(request);
  if (!can(actor, 'subscriptions', action)) throw new HttpError(403, 'You do not have permission for this');
  const subscriptionId = paramId(request);
  const params: unknown[] = [subscriptionId];
  const found = await one<{ status: string; periodsBilled: number }>(
    `SELECT s.status, s.periods_billed AS "periodsBilled" FROM subscriptions s WHERE s.id = $1 AND ${visible(actor, params)}`,
    params,
  );
  if (!found) throw new HttpError(404, 'Subscription not found');
  return { actor, subscriptionId, ...found };
}

// Jobs run without a signed-in person; the subscription was already checked when it was saved.
const system: Actor = { id: 0, isAdmin: true, permissions: {} };

/** Raises at most one invoice for one subscription if its next date has arrived. */
async function billOne(subscriptionId: number, asOf: string) {
  const due = await one<{ customerId: number; currencyId: number; lines: z.infer<typeof lineSchema>[]; dueDays: number; date: string; periods: number }>(
    `SELECT s.customer_id AS "customerId", s.currency_id AS "currencyId", s.lines, s.due_days AS "dueDays", ${NEXT_DATE} AS date,
       s.periods_billed AS periods
     FROM subscriptions s WHERE s.id = $1 AND s.status = 'active' AND ${NEXT_DATE} <= $2`,
    [subscriptionId, asOf],
  );
  if (!due) return false;
  const dueDate = new Date(Date.parse(due.date) + due.dueDays * 86_400_000).toISOString().slice(0, 10);
  const create = await draftInvoice(system, {
    customerId: due.customerId,
    currencyId: due.currencyId,
    issueDate: due.date,
    dueDate,
    lines: due.lines,
  });
  const billed = await transaction(async (client) => {
    // Whoever gets the lock first bills this period; anyone else finds it already moved on.
    const row = (await client.query('SELECT periods_billed, status, created_by FROM subscriptions WHERE id = $1 FOR UPDATE', [subscriptionId])).rows[0];
    if (!row || row.status !== 'active' || row.periods_billed !== due.periods) return 0;
    const invoiceId = await create(client, row.created_by);
    await client.query('UPDATE documents SET subscription_id = $2 WHERE id = $1', [invoiceId, subscriptionId]);
    await client.query("UPDATE subscriptions SET periods_billed = periods_billed + 1, last_error = '' WHERE id = $1", [subscriptionId]);
    return invoiceId;
  });
  if (!billed) return false;
  const [{ autoSend }] = await query<{ autoSend: boolean }>('SELECT auto_send AS "autoSend" FROM subscriptions WHERE id = $1', [subscriptionId]);
  // The invoice exists either way; a mail problem is recorded and does not undo it.
  if (autoSend) {
    await issueAndEmail(billed).catch((error: Error) =>
      query('UPDATE subscriptions SET last_error = $2 WHERE id = $1', [subscriptionId, `Invoice raised, but not emailed: ${error.message}`.slice(0, 300)]),
    );
  }
  return true;
}

/** Called on a timer. One failing subscription records its reason and does not stop the rest. */
export async function runSubscriptions(day?: string) {
  const asOf = day ?? (await companyToday());
  const ids = await query<{ id: number }>(`SELECT s.id FROM subscriptions s WHERE s.status = 'active' AND ${NEXT_DATE} <= $1`, [asOf]);
  let created = 0;
  for (const { id: subscriptionId } of ids) {
    try {
      if (await billOne(subscriptionId, asOf)) created++;
    } catch (error) {
      await query('UPDATE subscriptions SET last_error = $2 WHERE id = $1', [subscriptionId, (error as Error).message.slice(0, 300)]);
    }
  }
  return created;
}

export async function subscriptionRoutes(app: FastifyInstance) {
  app.get('/', async (request) => {
    const params: unknown[] = [];
    const where = visible(requireActor(request), params);
    return query(`${select} WHERE ${where} ORDER BY s.id DESC LIMIT 200`, params);
  });

  app.post('/', { preHandler: allow('subscriptions', 'create') }, async (request, reply) => {
    const actor = requireActor(request);
    const data = schema.parse(request.body);
    if (!(await canSee(actor, 'customers', data.customerId))) throw new HttpError(400, 'You cannot use that customer');
    // Building a draft (without saving it) catches bad taxes or amounts now, not on billing day.
    await draftInvoice(actor, { customerId: data.customerId, currencyId: data.currencyId, issueDate: data.startDate, lines: data.lines });
    const row = await one<{ id: number }>(
      `INSERT INTO subscriptions (name, customer_id, currency_id, lines, interval_months, start_date, due_days, created_by, auto_send, interval_unit)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
      [data.name, data.customerId, data.currencyId, JSON.stringify(data.lines), data.intervalMonths, data.startDate, data.dueDays, actor.id, data.autoSend, data.intervalUnit],
    );
    await logActivity(actor.id, 'subscription.created', data.name);
    return reply.code(201).send(row);
  });

  /** What is billed and how long to pay. The schedule itself is fixed once created. */
  app.patch('/:id', async (request) => {
    const { actor, subscriptionId, status } = await requireSubscription(request, 'edit');
    if (status === 'cancelled') throw new HttpError(409, 'A cancelled subscription cannot be changed');
    const data = schema.pick({ name: true, lines: true, dueDays: true, autoSend: true }).partial().parse(request.body);
    const given = Object.keys((request.body ?? {}) as object);
    if (data.lines) {
      const current = (await one<{ customerId: number; currencyId: number; startDate: string }>(
        'SELECT customer_id AS "customerId", currency_id AS "currencyId", start_date AS "startDate" FROM subscriptions WHERE id = $1',
        [subscriptionId],
      ))!;
      // As on creation: catch bad taxes or amounts now, not on billing day.
      await draftInvoice(actor, { customerId: current.customerId, currencyId: current.currencyId, issueDate: current.startDate, lines: data.lines });
    }
    await query(
      `UPDATE subscriptions SET name = COALESCE($2, name), lines = COALESCE($3::jsonb, lines), due_days = COALESCE($4::int, due_days),
         auto_send = COALESCE($5::boolean, auto_send) WHERE id = $1`,
      // Fields left out keep their value; the schema's defaults must not overwrite them.
      [subscriptionId, data.name ?? null, data.lines ? JSON.stringify(data.lines) : null, given.includes('dueDays') ? data.dueDays : null,
        given.includes('autoSend') ? data.autoSend : null],
    );
    await logActivity(actor.id, 'subscription.updated', `#${subscriptionId}`);
    return { ok: true };
  });

  app.post('/:id/status', async (request) => {
    const { actor, subscriptionId, status: current } = await requireSubscription(request, 'edit');
    const { status } = z.strictObject({ status: z.enum(['active', 'paused', 'cancelled']) }).parse(request.body);
    if (current === 'cancelled') throw new HttpError(409, 'A cancelled subscription cannot be restarted');
    // Resuming starts from today: the paused periods are not billed one after another.
    if (current === 'paused' && status === 'active') {
      await query(
        `UPDATE subscriptions SET periods_billed = GREATEST(periods_billed, (
           SELECT count(*) FROM generate_series(0, 1200) n
           WHERE (start_date + ${periods('n', 'interval_unit', 'interval_months')})::date < company_today()))
         WHERE id = $1`,
        [subscriptionId],
      );
    }
    await query('UPDATE subscriptions SET status = $2 WHERE id = $1', [subscriptionId, status]);
    await logActivity(actor.id, `subscription.${status}`, `#${subscriptionId}`);
    return { ok: true };
  });

  /** Bills the next period immediately if it is due. */
  app.post('/:id/run', async (request) => {
    const { subscriptionId } = await requireSubscription(request, 'edit');
    const created = await billOne(subscriptionId, await companyToday());
    if (!created) throw new HttpError(409, 'Nothing is due yet');
    return { ok: true };
  });

  app.delete('/:id', async (request) => {
    const { actor, subscriptionId, periodsBilled } = await requireSubscription(request, 'delete');
    if (periodsBilled > 0) throw new HttpError(409, 'It has raised invoices. Cancel it instead.');
    await query('DELETE FROM subscriptions WHERE id = $1', [subscriptionId]);
    await logActivity(actor.id, 'subscription.deleted', `#${subscriptionId}`);
    return { ok: true };
  });
}
