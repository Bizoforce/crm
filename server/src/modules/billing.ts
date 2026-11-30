// Billing clients for deployed people: one draft invoice for one month of one deployment, made
// singly or for everyone at once. The same month is never billed twice. Invoices are drafts:
// tax is added and they are checked by a person before they go out. Where the client approves a
// timesheet, only what was approved is billed.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { one, query, transaction } from '../lib/db.js';
import { HttpError, logActivity, requireActor, signedIn } from '../lib/http.js';
import { fromUnits, roundDiv, toUnits } from '../lib/money.js';
import { can, type Actor } from '../lib/permissions.js';
import { id, paramId } from '../lib/records.js';
import { draftInvoice } from './sales.js';

const monthShape = z.string().regex(/^(19|20)\d{2}-(0[1-9]|1[0-2])$/, 'Choose a month');
const quantityShape = z.string().regex(/^\d{1,5}(\.\d{1,2})?$/, 'Enter a quantity such as 1 or 22');

function assertMayBill(actor: Actor) {
  if (!can(actor, 'invoices', 'create') || !can(actor, 'resources', 'view') || !can(actor, 'rates', 'view')) {
    throw new HttpError(403, 'You do not have permission for this');
  }
}

interface Row {
  id: number;
  candidate: string;
  customerId: number;
  customer: string;
  role: string;
  status: string;
  startDate: string;
  endDate: string | null;
  billRate: string | null;
  unit: 'month' | 'day' | 'hour';
  currencyId: number | null;
  currency: string | null;
  po: string | null;
  poEnd: string | null;
  needsTimesheet: boolean;
}

interface Approval {
  quantity: string;
  approvedBy: string;
  approvedOn: string;
  note: string;
}

const select = `SELECT d.id, c.name AS candidate, d.customer_id AS "customerId", k.company AS customer, d.role, d.status,
  d.start_date AS "startDate", d.end_date AS "endDate", d.bill_rate::text AS "billRate", d.rate_unit AS unit,
  d.currency_id AS "currencyId", cu.code AS currency, o.number AS po, o.end_date AS "poEnd", d.needs_timesheet AS "needsTimesheet"
  FROM deployments d JOIN candidates c ON c.id = d.candidate_id JOIN customers k ON k.id = d.customer_id
  LEFT JOIN currencies cu ON cu.id = d.currency_id LEFT JOIN purchase_orders o ON o.id = d.po_id`;

/** The first and last day of a month, and the days of it that the deployment ran. */
function period(row: Row, month: string) {
  const first = `${month}-01`;
  const monthDays = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 0)).getUTCDate();
  const last = `${month}-${monthDays}`;
  const from = row.startDate > first ? row.startDate : first;
  const to = row.endDate && row.endDate < last ? row.endDate : last;
  return { first, last, from, to, monthDays, days: Math.max(0, Number(to.slice(8)) - Number(from.slice(8)) + 1) };
}

const monthName = (month: string) => new Date(`${month}-01T00:00:00Z`).toLocaleString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });

/** A monthly rate for part of a month, by calendar days, to the paisa. */
const share = (rate: string, days: string, monthDays: number) =>
  fromUnits(roundDiv(toUnits(rate, 2) * toUnits(days, 2), BigInt(monthDays * 100)));

/** Days that are neither a weekly day off nor a holiday. */
async function workingDays(from: string, to: string) {
  const row = await one<{ days: number }>(
    `SELECT count(*)::int AS days FROM generate_series($1::date, $2::date, interval '1 day') d
     WHERE NOT (extract(dow FROM d)::int::text = ANY(string_to_array(COALESCE((SELECT value FROM settings WHERE key = 'weeklyOffDays'), '0,6'), ',')))
       AND d::date NOT IN (SELECT day FROM holidays)`,
    [from, to],
  );
  return row!.days;
}

async function makeInvoice(actor: Actor, row: Row, month: string, line: { description: string; quantity: string; rate: string }) {
  const today = (await one<{ today: string }>('SELECT company_today() AS today'))!.today;
  const insert = await draftInvoice(actor, {
    customerId: row.customerId,
    currencyId: row.currencyId!,
    issueDate: today,
    subject: `${row.candidate}, ${monthName(month)}`.slice(0, 200),
    lines: [
      {
        name: `${row.candidate}${row.role ? `, ${row.role}` : ''}`.slice(0, 200),
        description: [line.description, row.po && `Purchase order ${row.po}`].filter(Boolean).join('. '),
        quantity: line.quantity,
        rate: line.rate,
      },
    ],
  });
  const first = `${month}-01`;
  return transaction(async (client) => {
    await client.query('SELECT 1 FROM deployments WHERE id = $1 FOR UPDATE', [row.id]);
    if ((await client.query('SELECT 1 FROM deployment_invoices WHERE deployment_id = $1 AND month = $2', [row.id, first])).rowCount) {
      throw new HttpError(409, 'That month already has an invoice for this deployment');
    }
    const documentId = await insert(client, actor.id);
    await client.query('INSERT INTO deployment_invoices (deployment_id, month, document_id) VALUES ($1, $2, $3)', [row.id, first, documentId]);
    return documentId;
  });
}

const approval = (deploymentId: number, month: string) =>
  one<Approval>(
    `SELECT trim_scale(quantity)::text AS quantity, approved_by AS "approvedBy", approved_on AS "approvedOn", note
     FROM deployment_timesheets WHERE deployment_id = $1 AND month = $2`,
    [deploymentId, `${month}-01`],
  );

/** The whole month's working days: what a monthly rate is shared by when a timesheet is approved. */
const monthWorkingDays = (month: string, monthDays: number) => workingDays(`${month}-01`, `${month}-${monthDays}`);

/** The invoice line for a quantity: the days or hours, or for a monthly rate the days out of `outOf`. */
async function lineFor(row: Row, month: string, quantity: string) {
  const run = period(row, month);
  if (row.needsTimesheet) {
    const sheet = await approval(row.id, month);
    if (!sheet) throw new HttpError(409, 'Waiting for the client’s approved timesheet');
    const by = `approved by ${sheet.approvedBy}`;
    if (row.unit !== 'month') {
      return { description: `${monthName(month)}: ${sheet.quantity} ${row.unit}s, ${by}`, quantity: sheet.quantity, rate: row.billRate! };
    }
    const working = await monthWorkingDays(month, run.monthDays);
    const description = `${monthName(month)}: ${sheet.quantity} of ${working} working days, ${by}`;
    return { description, quantity: '1', rate: Number(sheet.quantity) >= working ? row.billRate! : share(row.billRate!, sheet.quantity, working) };
  }
  if (Number(quantity) <= 0) throw new HttpError(400, 'The quantity must be more than nothing');
  if (row.unit !== 'month') return { description: `${monthName(month)}: ${quantity} ${row.unit}s`, quantity, rate: row.billRate! };
  if (Number(quantity) > run.days) throw new HttpError(400, `Only ${run.days} days of the deployment fall in that month`);
  if (Number(quantity) === run.monthDays) return { description: monthName(month), quantity: '1', rate: row.billRate! };
  return {
    description: `${monthName(month)}: ${quantity} of ${run.monthDays} days at ${row.currency} ${row.billRate} a month`,
    quantity: '1',
    rate: share(row.billRate!, quantity, run.monthDays),
  };
}

/** Why this deployment cannot be billed for the month, or null. */
function refusal(row: Row, month: string) {
  if (!row.billRate || !row.currencyId) return 'Enter the rate charged to the client on this deployment first';
  if (row.status === 'proposed' || row.status === 'cancelled') return 'This deployment never started';
  if (month < row.startDate.slice(0, 7) || (row.endDate && month > row.endDate.slice(0, 7))) return 'The deployment did not run in that month';
  return null;
}

async function find(deploymentId: number) {
  const row = await one<Row>(`${select} WHERE d.id = $1`, [deploymentId]);
  if (!row) throw new HttpError(404, 'Deployment not found');
  return row;
}

export async function billingRoutes(app: FastifyInstance) {
  app.addHook('preHandler', signedIn);

  /** One deployment, with the quantity typed in. */
  app.post('/deployments/:id/invoice', async (request: FastifyRequest, reply) => {
    const actor = requireActor(request);
    assertMayBill(actor);
    const rowId = paramId(request);
    const data = z.strictObject({ month: monthShape, quantity: quantityShape }).parse(request.body);
    const row = await find(rowId);
    const why = refusal(row, data.month);
    if (why) throw new HttpError(why.startsWith('The deployment did not') ? 400 : 409, why);
    if (row.needsTimesheet) throw new HttpError(409, 'This client approves a timesheet. Record it and bill under Money, Monthly billing');
    if (Number(data.quantity) <= 0) throw new HttpError(400, 'The quantity must be more than nothing');
    const invoiceId = await makeInvoice(actor, row, data.month, { description: monthName(data.month), quantity: data.quantity, rate: row.billRate! });
    await logActivity(actor.id, 'deployment.invoiced', `#${rowId} ${data.month}`);
    return reply.code(201).send({ invoiceId });
  });

  /** Everyone who was deployed in a month, with what each would be billed. */
  app.get('/billing', async (request) => {
    const actor = requireActor(request);
    assertMayBill(actor);
    const { month } = z.object({ month: monthShape }).parse(request.query);
    const first = `${month}-01`;
    const rows = await query<Row & { invoiceId: number | null }>(
      `SELECT * FROM (${select}) d
       LEFT JOIN LATERAL (SELECT document_id AS "invoiceId" FROM deployment_invoices i WHERE i.deployment_id = d.id AND i.month = $1) billed ON true
       WHERE d.status IN ('active', 'ended') AND d."startDate" < $1::date + interval '1 month' AND (d."endDate" IS NULL OR d."endDate" >= $1::date)
       ORDER BY lower(d.customer), lower(d.candidate), d.id`,
      [first],
    );
    return Promise.all(
      rows.map(async (row) => {
        const run = period(row, month);
        const sheet = row.needsTimesheet ? ((await approval(row.id, month)) ?? null) : null;
        const worked = row.unit === 'hour' ? '' : String(await workingDays(run.from, run.to));
        // With a timesheet only an approval gives a quantity; without one it is proposed.
        const quantity = row.needsTimesheet ? (sheet?.quantity ?? '') : row.unit === 'month' ? String(run.days) : worked;
        return {
          deploymentId: row.id,
          candidate: row.candidate,
          customer: row.customer,
          role: row.role,
          po: row.po,
          // The order runs out before the work being billed does.
          poEndsEarly: row.poEnd && row.poEnd < run.to ? row.poEnd : null,
          billRate: row.billRate,
          currency: row.currency,
          unit: row.unit,
          from: run.from,
          to: run.to,
          days: run.days,
          monthDays: run.monthDays,
          quantity,
          needsTimesheet: row.needsTimesheet,
          approval: sheet,
          // Working days, in the month and in the part of it worked: for checking a timesheet.
          workingDays: row.needsTimesheet ? await monthWorkingDays(month, run.monthDays) : null,
          expected: worked,
          invoiceId: row.invoiceId,
          problem: row.billRate && row.currencyId ? null : 'No rate',
        };
      }),
    );
  });

  /** What the client approved for a month. It can be changed until that month is invoiced. */
  app.put('/billing/timesheets', async (request) => {
    const actor = requireActor(request);
    assertMayBill(actor);
    const data = z
      .strictObject({
        deploymentId: id,
        month: monthShape,
        quantity: quantityShape,
        approvedBy: z.string().trim().min(1, 'Say who at the client approved it').max(200),
        approvedOn: z.iso.date(),
        note: z.string().trim().max(1000).default(''),
      })
      .parse(request.body);
    const row = await find(data.deploymentId);
    const why = refusal(row, data.month);
    if (why) throw new HttpError(409, why);
    if (!row.needsTimesheet) throw new HttpError(409, 'This deployment is billed without a timesheet');
    const run = period(row, data.month);
    const amount = Number(data.quantity);
    if (amount <= 0) throw new HttpError(400, 'The quantity must be more than nothing');
    if (row.unit !== 'hour' && amount > run.days) throw new HttpError(400, `Only ${run.days} days of the deployment fall in that month`);
    if (row.unit === 'month') {
      const working = await monthWorkingDays(data.month, run.monthDays);
      if (amount > working) throw new HttpError(400, `The month has ${working} working days. Add extra days as a line on the draft invoice.`);
    }
    if (data.approvedOn > (await one<{ today: string }>('SELECT company_today() AS today'))!.today) {
      throw new HttpError(400, 'The approval date is in the future');
    }
    const first = `${data.month}-01`;
    await transaction(async (client) => {
      await client.query('SELECT 1 FROM deployments WHERE id = $1 FOR UPDATE', [row.id]);
      if ((await client.query('SELECT 1 FROM deployment_invoices WHERE deployment_id = $1 AND month = $2', [row.id, first])).rowCount) {
        throw new HttpError(409, 'That month is already invoiced');
      }
      await client.query(
        `INSERT INTO deployment_timesheets (deployment_id, month, quantity, approved_by, approved_on, note, recorded_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (deployment_id, month) DO UPDATE SET quantity = $3, approved_by = $4, approved_on = $5, note = $6, recorded_by = $7, recorded_at = now()`,
        [row.id, first, data.quantity, data.approvedBy, data.approvedOn, data.note, actor.id],
      );
    });
    await logActivity(actor.id, 'deployment.timesheet', `#${row.id} ${data.month}: ${data.quantity} approved by ${data.approvedBy}`);
    return { ok: true };
  });

  /** People who should be earning but would not appear, or could not be billed. */
  app.get('/billing/missed', async (request) => {
    assertMayBill(requireActor(request));
    const joined = await query(
      `SELECT x.id AS "submissionId", c.name AS candidate, k.company AS customer, o.title AS requirement
       FROM submissions x JOIN candidates c ON c.id = x.candidate_id JOIN opportunities o ON o.id = x.opportunity_id
       JOIN customers k ON k.id = o.customer_id
       WHERE x.stage = 'joined' AND NOT EXISTS (
         SELECT 1 FROM deployments d WHERE d.status <> 'cancelled' AND (d.submission_id = x.id OR (d.candidate_id = x.candidate_id AND d.customer_id = o.customer_id)))
       ORDER BY lower(c.name)`,
    );
    const deployments = (condition: string) =>
      query(
        `SELECT d.id AS "deploymentId", c.name AS candidate, k.company AS customer, d.start_date AS "startDate"
         FROM deployments d JOIN candidates c ON c.id = d.candidate_id JOIN customers k ON k.id = d.customer_id
         WHERE ${condition} ORDER BY lower(c.name)`,
      );
    return {
      joined,
      proposed: await deployments(`d.status = 'proposed' AND d.start_date <= company_today()`),
      unrated: await deployments(`d.status = 'active' AND (d.bill_rate IS NULL OR d.currency_id IS NULL)`),
    };
  });

  /**
   * Drafts the chosen ones. For a monthly rate the quantity is the days to bill, out of the days
   * in the month; otherwise it is the days or hours. One that cannot be made does not stop the rest.
   */
  app.post('/billing', async (request, reply) => {
    const actor = requireActor(request);
    assertMayBill(actor);
    const data = z
      .strictObject({
        month: monthShape,
        lines: z.array(z.strictObject({ deploymentId: id, quantity: quantityShape })).min(1, 'Choose who to bill').max(200),
      })
      .parse(request.body);
    const made: { deploymentId: number; invoiceId: number }[] = [];
    const failed: { deploymentId: number; error: string }[] = [];
    for (const { deploymentId, quantity } of data.lines) {
      try {
        const row = await find(deploymentId);
        const why = refusal(row, data.month);
        if (why) throw new HttpError(409, why);
        made.push({ deploymentId, invoiceId: await makeInvoice(actor, row, data.month, await lineFor(row, data.month, quantity)) });
      } catch (error) {
        // What we wrote for people is shown; anything else is a fault and stops the run.
        if (!(error instanceof HttpError)) throw error;
        failed.push({ deploymentId, error: error.message });
      }
    }
    if (made.length) await logActivity(actor.id, 'deployment.billing_run', `${data.month}: ${made.length} draft invoice(s)`);
    return reply.code(201).send({ made, failed });
  });
}
