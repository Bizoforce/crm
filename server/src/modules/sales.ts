// Proposals, estimates, invoices, credit notes, payments and customer statements.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { one, pool, query, transaction } from '../lib/db.js';
import { HttpError, logActivity, requireActor } from '../lib/http.js';
import { calculate } from '../lib/money.js';
import { can, type Action, type Actor, type Feature } from '../lib/permissions.js';
import { bind, canSee, id, likeTerm, page, PAGE_SIZE, paramId, queryId, text } from '../lib/records.js';
import { amount } from './sales-setup.js';
import { commentRoutesFor, deleteWithFiles, fileRoutesFor } from './attachments.js';
import { emailDocument } from './document-email.js';
import { documentsPdf, receiptPdf, statementPdf, type PrintedDocument } from '../lib/pdf.js';
import { outsideDocument, printExtras } from './portal-shared.js';
import { toCsv } from '../lib/csv.js';
import { companyToday } from '../lib/company.js';
import { mergeFields } from '../lib/merge.js';
import { addDays, defaultsFor, numberFormat } from '../lib/sales-settings.js';
import { toUnits } from '../lib/money.js';
import { mailShape, paymentRecorded, recipientsOf, requireMail, sendReceipt, sendStatement } from './sales-mail.js';
import { mailConnected } from '../lib/mail.js';
import { salesActionRoutes } from './sales-actions.js';

type Kind = 'proposal' | 'estimate' | 'invoice' | 'credit_note';

export const KINDS = {
  proposals: { kind: 'proposal', feature: 'proposals', statuses: ['sent', 'accepted', 'declined'] },
  estimates: { kind: 'estimate', feature: 'estimates', statuses: ['sent', 'accepted', 'declined'] },
  invoices: { kind: 'invoice', feature: 'invoices', statuses: ['sent', 'cancelled'] },
  'credit-notes': { kind: 'credit_note', feature: 'credit_notes', statuses: ['sent', 'cancelled'] },
} as const;
type Path = keyof typeof KINDS;
type Config = (typeof KINDS)[Path];
const pathOf = (kind: Kind) => (Object.keys(KINDS) as Path[]).find((key) => KINDS[key].kind === kind)!;

const quantity = z.string().regex(/^(?!0+(\.0+)?$)\d{1,9}(\.\d{1,3})?$/, 'Enter a quantity above zero');
const lineSchema = z.strictObject({
  name: text().min(1),
  description: text(2000).default(''),
  quantity,
  unit: text(30).default(''),
  rate: amount,
  taxIds: z.array(id).max(5).default([]),
  /** HSN or SAC code, printed when filled. */
  hsn: text(20).default(''),
});
const documentSchema = z.strictObject({
  customerId: id.nullable().default(null),
  leadId: id.nullable().default(null),
  subject: text().default(''),
  currencyId: id,
  issueDate: z.iso.date(),
  dueDate: z.iso.date().nullable().default(null),
  discountType: z.enum(['percent', 'amount']).default('percent'),
  discountValue: amount.default('0'),
  adjustment: z.string().regex(/^-?\d{1,12}(\.\d{1,2})?$/, 'Enter an amount').default('0'),
  notes: text(5000).default(''),
  terms: text(5000).default(''),
  salesPersonId: id.nullable().default(null),
  billingAddress: text(1000).default(''),
  shippingAddress: text(1000).default(''),
  internalNote: text(5000).default(''),
  /** The long wording of a proposal. */
  body: text(50_000).default(''),
  lines: z.array(lineSchema).min(1, 'Add at least one line').max(200),
});
type Input = z.infer<typeof documentSchema>;

// What has been settled against a document. Invoices: payments plus credit. Credit notes: credit used plus refunds.
const SETTLED = `CASE d.kind
  WHEN 'invoice' THEN COALESCE((SELECT sum(p.amount) FROM payments p WHERE p.invoice_id = d.id), 0)
    + COALESCE((SELECT sum(a.amount) FROM credit_applications a WHERE a.invoice_id = d.id), 0)
  WHEN 'credit_note' THEN COALESCE((SELECT sum(a.amount) FROM credit_applications a WHERE a.credit_note_id = d.id), 0)
    + COALESCE((SELECT sum(r.amount) FROM refunds r WHERE r.credit_note_id = d.id), 0)
  ELSE 0 END`;

/** The status people see: money and dates decide it, so it can never fall out of step. */
const STATE = `CASE
  WHEN d.status IN ('draft', 'cancelled', 'declined', 'accepted') THEN d.status
  WHEN d.kind = 'invoice' THEN CASE
    WHEN (${SETTLED}) >= d.total THEN 'paid'
    WHEN d.due_date < company_today() THEN 'overdue'
    WHEN (${SETTLED}) > 0 THEN 'partially_paid'
    ELSE 'unpaid' END
  WHEN d.kind = 'credit_note' THEN CASE WHEN (${SETTLED}) >= d.total THEN 'closed' ELSE 'open' END
  WHEN d.due_date < company_today() THEN 'expired'
  ELSE d.status END`;

export const select = `SELECT d.id, d.kind, d.full_number AS number, d.status, ${STATE} AS state,
  d.customer_id AS "customerId", d.lead_id AS "leadId", d.client_name AS "clientName", d.subject, d.currency_id AS "currencyId",
  c.code AS currency, d.issue_date AS "issueDate", d.due_date AS "dueDate", d.total::text AS total,
  (${SETTLED})::numeric(15,2)::text AS settled, (d.total - (${SETTLED}))::numeric(15,2)::text AS balance
  FROM documents d JOIN currencies c ON c.id = d.currency_id`;

function requirePermission(actor: Actor, feature: Feature, action: Action) {
  if (!can(actor, feature, action)) throw new HttpError(403, 'You do not have permission for this');
}

/** "View own" covers documents you wrote and documents of customers you look after. */
export function visible(actor: Actor, feature: Feature, params: unknown[]) {
  if (can(actor, feature, 'view')) return 'TRUE';
  requirePermission(actor, feature, 'view_own');
  const me = bind(params, actor.id);
  return `(d.created_by = ${me} OR EXISTS (SELECT 1 FROM customer_admins ca WHERE ca.customer_id = d.customer_id AND ca.staff_id = ${me}))`;
}

export function configFor(request: FastifyRequest): Config {
  const path = (request.params as { kind: string }).kind;
  if (!Object.hasOwn(KINDS, path)) throw new HttpError(404, 'Not found');
  return KINDS[path as Path];
}

/** Checks the action and that this document exists, is of this kind and is visible. */
export async function requireDocument(request: FastifyRequest, config: Config, action: Action | 'read') {
  const actor = requireActor(request);
  if (action !== 'read') requirePermission(actor, config.feature, action);
  const documentId = paramId(request);
  const params: unknown[] = [documentId, config.kind];
  const found = await one(`SELECT 1 FROM documents d WHERE d.id = $1 AND d.kind = $2 AND ${visible(actor, config.feature, params)}`, params);
  if (!found) throw new HttpError(404, 'Document not found');
  return { actor, documentId };
}

interface Locked {
  id: number;
  kind: Kind;
  status: string;
  customerId: number | null;
  currencyId: number;
  total: string;
}

/** Locks the row so two requests cannot both spend the same balance or convert twice. */
async function lock(client: pg.PoolClient, documentId: number) {
  const result = await client.query<Locked>(
    `SELECT id, kind, status, customer_id AS "customerId", currency_id AS "currencyId", total::text AS total
     FROM documents WHERE id = $1 FOR UPDATE`,
    [documentId],
  );
  return result.rows[0];
}

async function balanceOf(client: pg.PoolClient, documentId: number) {
  const result = await client.query<{ balance: string; settled: string }>(
    `SELECT (d.total - (${SETTLED}))::numeric(15,2)::text AS balance, (${SETTLED})::numeric(15,2)::text AS settled
     FROM documents d WHERE d.id = $1`,
    [documentId],
  );
  return result.rows[0];
}

const exceeds = async (client: pg.PoolClient, value: string, limit: string) =>
  (await client.query('SELECT $1::numeric > $2::numeric AS over', [value, limit])).rows[0].over as boolean;

/** Checks who it is for and works out every figure on the server. */
async function prepare(actor: Actor, kind: Kind, input: Input, previousCustomer?: number | null, previousLead?: number | null) {
  if (input.dueDate && input.dueDate < input.issueDate) throw new HttpError(400, 'The due date is before the issue date');
  if (kind !== 'proposal' && (!input.customerId || input.leadId)) throw new HttpError(400, 'Choose a customer');
  if (kind === 'proposal' && !input.customerId === !input.leadId) throw new HttpError(400, 'Choose a customer or a lead');

  if (input.customerId && input.customerId !== previousCustomer && !(await canSee(actor, 'customers', input.customerId))) {
    throw new HttpError(400, 'You cannot use that customer');
  }
  if (input.leadId && input.leadId !== previousLead && !(await canSee(actor, 'leads', input.leadId))) {
    throw new HttpError(400, 'You cannot use that lead');
  }
  const client = input.customerId
    ? await one<{ name: string; address: string; taxNo: string; shipTo: string }>(
        `SELECT company AS name,
           COALESCE(NULLIF(billing_address, ''), concat_ws(', ', NULLIF(address, ''), NULLIF(city, ''), NULLIF(state, ''), NULLIF(zip, ''), NULLIF(country, ''))) AS address,
           shipping_address AS "shipTo", vat AS "taxNo" FROM customers WHERE id = $1`,
        [input.customerId],
      )
    : await one<{ name: string; address: string; taxNo: string; shipTo: string }>(
        `SELECT COALESCE(NULLIF(company, ''), name) AS name,
           concat_ws(', ', NULLIF(address, ''), NULLIF(city, ''), NULLIF(state, ''), NULLIF(zip, ''), NULLIF(country, '')) AS address,
           '' AS "shipTo", '' AS "taxNo" FROM leads WHERE id = $1`,
        [input.leadId],
      );
  if (!client) throw new HttpError(400, 'Customer or lead not found');
  if (input.billingAddress) client.address = input.billingAddress;
  if (input.shippingAddress) client.shipTo = input.shippingAddress;
  if (input.salesPersonId && !(await one('SELECT 1 FROM staff WHERE id = $1', [input.salesPersonId]))) {
    throw new HttpError(400, 'Unknown sales person');
  }

  const taxes = new Map(
    (await query<{ id: number; name: string; rate: string }>('SELECT id, name, rate::text AS rate FROM taxes')).map((tax) => [tax.id, tax]),
  );
  const lines = input.lines.map(({ taxIds, ...line }) => ({
    ...line,
    taxes: [...new Set(taxIds)].map((taxId) => {
      const tax = taxes.get(taxId);
      if (!tax) throw new HttpError(400, 'Unknown tax');
      return { name: tax.name, rate: tax.rate };
    }),
  }));

  let totals;
  try {
    totals = calculate(lines, { type: input.discountType, value: input.discountValue }, input.adjustment);
  } catch (error) {
    throw new HttpError(400, (error as Error).message);
  }
  let body = '';
  if (kind === 'proposal' && input.body) {
    const currency = await one<{ code: string }>('SELECT code FROM currencies WHERE id = $1', [input.currencyId]);
    body = await mergeFields(input.body, {
      customer: client.name,
      customerAddress: client.address,
      subject: input.subject,
      value: totals.total,
      currency: currency?.code,
      startDate: input.issueDate,
      endDate: input.dueDate,
    });
  }
  return { client, lines, totals, body };
}

type Prepared = Awaited<ReturnType<typeof prepare>>;

const values = (input: Input, { client, totals, body }: Prepared) => [
  input.customerId,
  input.leadId,
  input.subject,
  input.currencyId,
  input.issueDate,
  input.dueDate,
  client.name,
  client.address,
  client.taxNo,
  client.shipTo,
  input.discountType,
  input.discountValue,
  input.adjustment,
  totals.subtotal,
  totals.discountTotal,
  JSON.stringify(totals.taxLines),
  totals.taxTotal,
  totals.total,
  input.notes,
  input.terms,
  input.salesPersonId,
  input.billingAddress,
  input.shippingAddress,
  input.internalNote,
  body,
];
const VALUE_COLUMNS = `customer_id, lead_id, subject, currency_id, issue_date, due_date, client_name, client_address, client_tax_no,
  ship_to, discount_type, discount_value, adjustment, subtotal, discount_total, tax_lines, tax_total, total, notes, terms,
  sales_person_id, billing_override, shipping_override, internal_note, body`.split(/,\s+/);

async function writeLines(client: pg.PoolClient, documentId: number, { lines, totals }: Prepared) {
  await client.query('DELETE FROM document_lines WHERE document_id = $1', [documentId]);
  for (const [index, line] of lines.entries()) {
    await client.query(
      `INSERT INTO document_lines (document_id, position, name, description, quantity, unit, rate, taxes, amount, hsn)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [documentId, index, line.name, line.description, line.quantity, line.unit, line.rate, JSON.stringify(line.taxes), totals.amounts[index], line.hsn],
    );
  }
}

/**
 * Takes the next number inside the transaction, so a failed save never uses one up. The counter's
 * row stays locked until the end, and a number that would read like an existing one is passed over,
 * so moving the counter back or changing the prefix cannot produce a duplicate.
 */
async function allocate(client: pg.PoolClient, config: Config, date: string) {
  const format = await numberFormat(client, config.kind, date);
  for (let tries = 0; tries < 100_000; tries++) {
    const counter = await client.query<{ number: number }>(
      'UPDATE document_counters SET next_number = next_number + 1 WHERE kind = $1 RETURNING next_number - 1 AS number',
      [config.kind],
    );
    const { number } = counter.rows[0];
    const taken = await client.query('SELECT 1 FROM documents WHERE kind = $1 AND full_number = $2', [config.kind, format.label(number)]);
    if (!taken.rowCount) return { number, prefix: format.prefix, padding: format.padding };
  }
  throw new HttpError(409, 'Could not find a free number. Check the numbering settings.');
}

async function insertDocument(client: pg.PoolClient, config: Config, createdBy: number | null, input: Input, prepared: Prepared) {
  const { number, prefix, padding } = await allocate(client, config, input.issueDate);
  const columns = ['kind', 'prefix', 'number', 'padding', 'created_by', ...VALUE_COLUMNS];
  const created = await client.query<{ id: number }>(
    `INSERT INTO documents (${columns.join(', ')}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
    [config.kind, prefix, number, padding, createdBy, ...values(input, prepared)],
  );
  await writeLines(client, created.rows[0].id, prepared);
  return created.rows[0].id;
}

/**
 * Creates a draft from elsewhere in the system, with the same checks and calculation as one typed
 * in, and the company's usual due days, note and terms. The caller supplies the transaction.
 */
export async function draftDocument(actor: Actor, kind: Kind, data: z.input<typeof documentSchema>) {
  const defaults = await defaultsFor(kind);
  const input = documentSchema.parse({
    ...data,
    dueDate: data.dueDate ?? (defaults.dueDays === null ? null : addDays(data.issueDate, defaults.dueDays)),
    notes: data.notes || defaults.note,
    terms: data.terms || defaults.terms,
  });
  const prepared = await prepare(actor, kind, input);
  return (client: pg.PoolClient, createdBy: number | null) => insertDocument(client, KINDS[pathOf(kind)], createdBy, input, prepared);
}

export const draftInvoice = (actor: Actor, data: z.input<typeof documentSchema>) => draftDocument(actor, 'invoice', data);

/**
 * A new draft with the same lines, client details and totals. `issueDate` defaults to today;
 * given a date, the new document keeps the same number of days to pay.
 */
export async function copyDocument(client: pg.PoolClient, sourceId: number, to: Kind, createdBy: number | null, issueDate: string | null = null) {
  const date = issueDate ?? (await client.query<{ today: string }>('SELECT company_today() AS today')).rows[0].today;
  const { number, prefix, padding } = await allocate(client, KINDS[pathOf(to)], date);
  // Only a proposal may be for a lead or carry long wording.
  const left = ['issue_date', 'due_date', ...(to === 'proposal' ? [] : ['lead_id', 'body'])];
  const copied = VALUE_COLUMNS.filter((column) => !left.includes(column)).join(', ');
  const dueDays = to === 'invoice' ? (await defaultsFor('invoice', client)).dueDays : null;
  const created = await client.query<{ id: number }>(
    `INSERT INTO documents (kind, prefix, number, padding, created_by, source_id, issue_date, due_date, ${copied})
     SELECT $2, $3, $4, $8, $5, CASE WHEN $6::date IS NULL THEN id END, COALESCE($6::date, company_today()),
       COALESCE($6::date + (due_date - issue_date), COALESCE($6::date, company_today()) + $7::int), ${copied}
     FROM documents WHERE id = $1 RETURNING id`,
    [sourceId, to, prefix, number, createdBy, issueDate, dueDays, padding],
  );
  await client.query(
    `INSERT INTO document_lines (document_id, position, name, description, quantity, unit, rate, taxes, amount, hsn)
     SELECT $2, position, name, description, quantity, unit, rate, taxes, amount, hsn FROM document_lines WHERE document_id = $1`,
    [sourceId, created.rows[0].id],
  );
  return created.rows[0].id;
}

/** Inside a transaction the caller passes its own connection: asking the pool for another can lock the whole app. */
async function editability(documentId: number, db: pg.Pool | pg.PoolClient = pool) {
  const row = (
    await db.query<{ status: string; used: boolean; converted: boolean }>(
      `SELECT d.status,
       (EXISTS (SELECT 1 FROM payments p WHERE p.invoice_id = d.id)
        OR EXISTS (SELECT 1 FROM credit_applications a WHERE a.invoice_id = d.id OR a.credit_note_id = d.id)
        OR EXISTS (SELECT 1 FROM refunds r WHERE r.credit_note_id = d.id)) AS used,
       EXISTS (SELECT 1 FROM documents x WHERE x.source_id = d.id) AS converted
     FROM documents d WHERE d.id = $1`,
      [documentId],
    )
  ).rows[0];
  return {
    editable: !row.used && !row.converted && !['accepted', 'cancelled'].includes(row.status),
    deletable: row.status === 'draft' && !row.used && !row.converted,
    used: row.used,
    converted: row.converted,
  };
}

export async function detail(actor: Actor, documentId: number) {
  const summary = (await one(`${select} WHERE d.id = $1`, [documentId]))!;
  const body = await one(
    `SELECT client_address AS "clientAddress", client_tax_no AS "clientTaxNo", ship_to AS "shipTo",
       repeat_every AS "repeatEvery", repeat_unit AS "repeatUnit", repeat_until AS "repeatUntil", repeated_from AS "repeatedFrom",
       no_reminders AS "noReminders", send_on AS "sendOn", signature_image AS "signatureImage", responded_by AS "respondedBy", discount_type AS "discountType",
       discount_value::text AS "discountValue", adjustment::text AS adjustment, subtotal::text AS subtotal,
       discount_total::text AS "discountTotal", tax_lines AS "taxLines", tax_total::text AS "taxTotal", notes, terms,
       sales_person_id AS "salesPersonId", billing_override AS "billingAddress", shipping_override AS "shippingAddress",
       internal_note AS "internalNote", body AS "body", repeat_auto_send AS "repeatAutoSend", project_id AS "projectId",
       project_by_hand AS "projectByHand",
       (SELECT concat_ws(' ', s.first_name, s.last_name) FROM staff s WHERE s.id = documents.sales_person_id) AS "salesPerson"
     FROM documents WHERE id = $1`,
    [documentId],
  );
  const lines = await query(
    `SELECT name, description, hsn, quantity::text AS quantity, unit, rate::text AS rate, amount::text AS amount, taxes
     FROM document_lines WHERE document_id = $1 ORDER BY position`,
    [documentId],
  );
  const payments = await query(
    `SELECT id, amount::text AS amount, paid_on AS "paidOn", mode, reference, note FROM payments WHERE invoice_id = $1 ORDER BY id`,
    [documentId],
  );
  const credits = await query(
    `SELECT a.id, a.amount::text AS amount, a.credit_note_id AS "creditNoteId", a.invoice_id AS "invoiceId",
       n.full_number AS "creditNote", i.full_number AS invoice
     FROM credit_applications a JOIN documents n ON n.id = a.credit_note_id JOIN documents i ON i.id = a.invoice_id
     WHERE a.invoice_id = $1 OR a.credit_note_id = $1 ORDER BY a.id`,
    [documentId],
  );
  const refunds = await query(
    'SELECT id, amount::text AS amount, refunded_on AS "refundedOn", mode, note FROM refunds WHERE credit_note_id = $1 ORDER BY id',
    [documentId],
  );
  const linked = await query<{ id: number; kind: Kind; number: string }>(
    `SELECT x.id, x.kind, x.full_number AS number FROM documents x, documents d
     WHERE d.id = $1 AND (x.source_id = d.id OR x.id = d.source_id)`,
    [documentId],
  );
  // Only mention related documents the viewer could open.
  const allowedLinks = linked
    .filter((item) => {
      const feature = KINDS[pathOf(item.kind)].feature;
      return can(actor, feature, 'view') || can(actor, feature, 'view_own');
    })
    .map((item) => ({ href: `/sales/${pathOf(item.kind)}/${item.id}`, number: item.number }));
  const printed = await printExtras(summary as Parameters<typeof printExtras>[0], documentId);
  const projectId = (body as { projectId: number | null }).projectId;
  const project =
    projectId && (await canSee(actor, 'projects', projectId))
      ? (await one<{ name: string }>('SELECT name FROM projects WHERE id = $1', [projectId]))!.name
      : null;
  const mayPay = can(actor, 'payments', 'view');
  return {
    ...summary,
    ...body,
    lines,
    payments: mayPay ? payments : [],
    credits,
    refunds,
    linked: allowedLinks,
    project,
    amountInWords: printed.amountInWords,
    paymentInstructions: printed.paymentInstructions,
    authorisedSignature: printed.authorisedSignature,
    payUrl: printed.payUrl,
    ...(await editability(documentId)),
  };
}

/** Marks drafts whose day has come as sent and emails them. */
export async function sendScheduled(asOf: string) {
  const due = await query<{ id: number }>(
    "UPDATE documents SET status = 'sent', send_on = NULL, updated_at = now() WHERE status = 'draft' AND send_on <= $1 RETURNING id",
    [asOf],
  );
  for (const row of due) {
    const sent = await emailDocument(row.id).catch(() => null);
    await logActivity(null, sent ? 'document.sent_on_schedule' : 'document.scheduled_email_not_sent', `#${row.id}`);
  }
}

/**
 * Every charge and payment of one customer, with a running balance per currency. With a start date,
 * what came before is carried in as one opening line.
 */
export async function statementRows(customerId: number, from: string | null = null, to: string | null = null) {
  const rows = await query<{ currency: string; date: string; detail: string; charge: string; credit: string; balance: string }>(
      `WITH entries AS (
         SELECT d.currency_id, d.issue_date AS date, 'Invoice ' || d.full_number AS detail, d.total AS charge, 0 AS credit, d.id AS sort
         FROM documents d WHERE d.customer_id = $1 AND d.kind = 'invoice' AND d.status = 'sent'
         UNION ALL
         SELECT d.currency_id, p.paid_on, 'Payment for ' || d.full_number, 0, p.amount, d.id
         FROM payments p JOIN documents d ON d.id = p.invoice_id WHERE d.customer_id = $1
         UNION ALL
         SELECT d.currency_id, d.issue_date, 'Credit note ' || d.full_number, 0, d.total, d.id
         FROM documents d WHERE d.customer_id = $1 AND d.kind = 'credit_note' AND d.status = 'sent'
         UNION ALL
         SELECT d.currency_id, r.refunded_on, 'Refund of ' || d.full_number, r.amount, 0, d.id
         FROM refunds r JOIN documents d ON d.id = r.credit_note_id WHERE d.customer_id = $1
       )
       SELECT c.code AS currency, e.date, e.detail, e.charge::numeric(15,2)::text AS charge, e.credit::numeric(15,2)::text AS credit,
         sum(e.charge - e.credit) OVER (PARTITION BY e.currency_id ORDER BY e.date, e.sort, e.charge DESC ROWS UNBOUNDED PRECEDING)::numeric(15,2)::text AS balance
       FROM entries e JOIN currencies c ON c.id = e.currency_id ORDER BY c.code, e.date, e.sort, e.charge DESC`,
    [customerId],
  );
  const within = rows.filter((row) => !to || row.date <= to);
  if (!from) return within;
  return [...new Set(within.map((row) => row.currency))].flatMap((currency) => {
    const mine = within.filter((row) => row.currency === currency);
    const before = mine.filter((row) => row.date < from).at(-1);
    const opening = before ? [{ currency, date: from, detail: 'Opening balance', charge: '0.00', credit: '0.00', balance: before.balance }] : [];
    return [...opening, ...mine.filter((row) => row.date >= from)];
  });
}

export async function recordPayment(
  client: pg.PoolClient,
  invoiceId: number,
  data: { amount: string; paidOn: string; mode: string; reference: string; note?: string },
  staffId: number | null,
) {
  const invoice = await lock(client, invoiceId);
  if (invoice.status !== 'sent') throw new HttpError(409, 'Payments can only be recorded on a sent invoice');
  const { balance } = await balanceOf(client, invoiceId);
  if (!(await exceeds(client, data.amount, '0')) || (await exceeds(client, data.amount, balance))) {
    throw new HttpError(400, `Enter an amount between 0.01 and the balance of ${balance}`);
  }
  const made = await client.query<{ id: number }>(
    'INSERT INTO payments (invoice_id, amount, paid_on, mode, reference, created_by, note) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id',
    [invoiceId, data.amount, data.paidOn, data.mode, data.reference, staffId, data.note ?? ''],
  );
  return made.rows[0].id;
}

export async function receiptFor(invoiceId: number, paymentId: number) {
  const receipt = await one<Parameters<typeof receiptPdf>[0]>(
    `SELECT 'RCT-' || lpad(p.id::text, 6, '0') AS number, d.full_number AS invoice, d.client_name AS customer,
       p.amount::text AS amount, c.code AS currency, p.paid_on AS "paidOn", p.mode, p.reference
     FROM payments p JOIN documents d ON d.id = p.invoice_id JOIN currencies c ON c.id = d.currency_id WHERE p.id = $1 AND d.id = $2`,
    [paymentId, invoiceId],
  );
  if (!receipt) throw new HttpError(404, 'Payment not found');
  return receipt;
}

const withoutPayments = <Printed extends object>(actor: Actor, data: Printed): Printed =>
  can(actor, 'payments', 'view') ? data : { ...data, payments: [] };

export async function salesRoutes(app: FastifyInstance) {
  const seen = async (request: FastifyRequest) => {
    const { actor, documentId } = await requireDocument(request, configFor(request), 'read');
    return { actor, recordId: documentId };
  };
  fileRoutesFor(app, '/:kind/:id', 'documents', seen);
  commentRoutesFor(app, '/:kind/:id', 'documents', seen);
  salesActionRoutes(app);

  const paymentFilters = z.object({
    search: text().optional(),
    customer: queryId.optional(),
    mode: text(60).optional(),
    from: z.iso.date().optional(),
    to: z.iso.date().optional(),
    page,
  });
  const paymentQuery = (request: FastifyRequest) => {
    const actor = requireActor(request);
    requirePermission(actor, 'payments', 'view');
    const filters = paymentFilters.parse(request.query);
    const params: unknown[] = [];
    const where = [visible(actor, 'invoices', params)];
    if (filters.search) {
      const term = bind(params, likeTerm(filters.search));
      where.push(`(d.full_number ILIKE ${term} OR d.client_name ILIKE ${term} OR p.reference ILIKE ${term} OR p.note ILIKE ${term})`);
    }
    if (filters.customer) where.push(`d.customer_id = ${bind(params, filters.customer)}`);
    if (filters.mode) where.push(`p.mode = ${bind(params, filters.mode)}`);
    if (filters.from) where.push(`p.paid_on >= ${bind(params, filters.from)}`);
    if (filters.to) where.push(`p.paid_on <= ${bind(params, filters.to)}`);
    const from = `FROM payments p JOIN documents d ON d.id = p.invoice_id JOIN currencies c ON c.id = d.currency_id WHERE ${where.join(' AND ')}`;
    const columns = `p.id, p.amount::text AS amount, p.paid_on AS "paidOn", p.mode, p.reference, p.note, d.id AS "invoiceId",
      d.full_number AS invoice, d.client_name AS "clientName", c.code AS currency`;
    return { filters, params, from, columns };
  };

  app.get('/payments', async (request) => {
    const { filters, params, from, columns } = paymentQuery(request);
    const total = (await one<{ total: number }>(`SELECT count(*)::int AS total ${from}`, params))!.total;
    const sums = await query(`SELECT c.code AS currency, sum(p.amount)::numeric(18,2)::text AS amount ${from} GROUP BY c.code ORDER BY c.code`, params);
    const items = await query(
      `SELECT ${columns} ${from} ORDER BY p.paid_on DESC, p.id DESC LIMIT ${PAGE_SIZE} OFFSET ${bind(params, (filters.page - 1) * PAGE_SIZE)}`,
      params,
    );
    return { total, page: filters.page, sums, items };
  });

  app.get('/payments/export', async (request, reply) => {
    const { params, from, columns } = paymentQuery(request);
    const rows = await query(`SELECT ${columns} ${from} ORDER BY p.paid_on DESC, p.id DESC LIMIT 20000`, params);
    return csv(reply, 'payments', [
      ['Date', 'paidOn'], ['Invoice', 'invoice'], ['Customer', 'clientName'], ['Currency', 'currency'], ['Amount', 'amount'],
      ['Method', 'mode'], ['Reference', 'reference'], ['Note', 'note'],
    ], rows);
  });

  /** Everything invoiced, paid and credited for one customer, per currency, with a running balance. */
  const statementFor = async (request: FastifyRequest, source: unknown) => {
    const actor = requireActor(request);
    requirePermission(actor, 'invoices', 'view');
    requirePermission(actor, 'payments', 'view');
    const { customer, from, to } = z.object({ customer: queryId, from: z.iso.date().optional(), to: z.iso.date().optional() }).parse(source);
    if (from && to && to < from) throw new HttpError(400, 'The end date is before the start date');
    if (!(await canSee(actor, 'customers', customer))) throw new HttpError(404, 'Customer not found');
    const { company } = (await one<{ company: string }>('SELECT company FROM customers WHERE id = $1', [customer]))!;
    const rows = await statementRows(customer, from ?? null, to ?? null);
    return { actor, customer, data: { company, from: from ?? null, to: to ?? null, rows } };
  };

  app.get('/statement', async (request) => (await statementFor(request, request.query)).data);

  /** Who a statement can be emailed to. */
  app.get('/statement/contacts', async (request) => {
    const { actor, customer } = await statementFor(request, request.query);
    requirePermission(actor, 'invoices', 'edit');
    return { connected: mailConnected(), recipients: await recipientsOf(customer), subject: '' };
  });

  app.get('/statement/pdf',async (request, reply) => pdf(reply, 'statement', await statementPdf((await statementFor(request, request.query)).data)));

  app.post('/statement/email', { config: { rateLimit: { max: 30, timeWindow: '10 minutes' } } }, async (request) => {
    const { customer, from, to, ...mail } = z
      .strictObject({ customer: id, from: z.iso.date().optional(), to: z.iso.date().optional(), ...mailShape() })
      .parse(request.body);
    const { actor, data } = await statementFor(request, { customer, from, to });
    requirePermission(actor, 'invoices', 'edit');
    requireMail();
    const sent = await sendStatement(customer, data, await statementPdf(data), mail);
    await logActivity(actor.id, 'statement.emailed', `${data.company} to ${sent.to}`);
    return sent;
  });

  const documentQuery = (request: FastifyRequest) => {
    const config = configFor(request);
    const actor = requireActor(request);
    const filters = z
      .object({
        search: text().optional(),
        state: text(30).optional(),
        customer: queryId.optional(),
        lead: queryId.optional(),
        salesPerson: queryId.optional(),
        project: queryId.optional(),
        from: z.iso.date().optional(),
        to: z.iso.date().optional(),
        page,
      })
      .parse(request.query);
    const params: unknown[] = [config.kind];
    const where = ['d.kind = $1', visible(actor, config.feature, params)];
    if (filters.search) {
      const term = bind(params, likeTerm(filters.search));
      where.push(`(d.client_name ILIKE ${term} OR d.subject ILIKE ${term} OR d.full_number ILIKE ${term})`);
    }
    if (filters.state) where.push(`(${STATE}) = ${bind(params, filters.state)}`);
    if (filters.customer) where.push(`d.customer_id = ${bind(params, filters.customer)}`);
    if (filters.lead) where.push(`d.lead_id = ${bind(params, filters.lead)}`);
    if (filters.salesPerson) where.push(`d.sales_person_id = ${bind(params, filters.salesPerson)}`);
    if (filters.project) where.push(`d.project_id = ${bind(params, filters.project)}`);
    if (filters.from) where.push(`d.issue_date >= ${bind(params, filters.from)}`);
    if (filters.to) where.push(`d.issue_date <= ${bind(params, filters.to)}`);
    return { config, filters, params, clause: where.join(' AND ') };
  };

  app.get('/:kind', async (request) => {
    const { config, filters, params, clause } = documentQuery(request);
    const total = (await one<{ total: number }>(`SELECT count(*)::int AS total FROM documents d WHERE ${clause}`, params))!.total;
    // What the whole filtered list adds up to, per currency.
    const totals =
      config.kind === 'invoice'
        ? await query(
            `SELECT c.code AS currency,
               COALESCE(sum(d.total - (${SETTLED})) FILTER (WHERE d.status = 'sent'), 0)::numeric(18,2)::text AS outstanding,
               COALESCE(sum(d.total - (${SETTLED})) FILTER (WHERE (${STATE}) = 'overdue'), 0)::numeric(18,2)::text AS overdue,
               COALESCE(sum((${SETTLED})), 0)::numeric(18,2)::text AS paid
             FROM documents d JOIN currencies c ON c.id = d.currency_id WHERE ${clause} GROUP BY c.code ORDER BY c.code`,
            params,
          )
        : [];
    const items = await query(
      `${select} WHERE ${clause} ORDER BY d.id DESC LIMIT ${PAGE_SIZE} OFFSET ${bind(params, (filters.page - 1) * PAGE_SIZE)}`,
      params,
    );
    return { total, page: filters.page, totals, items };
  });

  const pdf = (reply: FastifyReply, name: string, content: Buffer) =>
    reply
      .header('Content-Type', 'application/pdf')
      // A year token may put a slash or another awkward character in a number.
      .header('Content-Disposition', `attachment; filename="${name.replace(/[^A-Za-z0-9._-]+/g, '-')}.pdf"`)
      .send(content);
  const csv = (reply: FastifyReply, name: string, columns: [string, string][], rows: Record<string, unknown>[]) =>
    reply
      .header('Content-Type', 'text/csv; charset=utf-8')
      .header('Content-Disposition', `attachment; filename="${name}.csv"`)
      .send(
        toCsv(
          columns.map(([label]) => label),
          rows.map((row) => Object.fromEntries(columns.map(([label, key]) => [label, row[key]]))),
        ),
      );

  app.get('/:kind/export', async (request, reply) => {
    const { config, params, clause } = documentQuery(request);
    const rows = await query(
      `SELECT d.full_number AS number, d.issue_date AS date, d.due_date AS due, d.client_name AS customer, d.client_tax_no AS "taxNo", d.subject,
         c.code AS currency, d.subtotal::text AS subtotal, d.discount_total::text AS discount, d.tax_total::text AS tax, d.total::text AS total,
         (${SETTLED})::numeric(15,2)::text AS settled, (d.total - (${SETTLED}))::numeric(15,2)::text AS balance, ${STATE} AS state,
         (SELECT concat_ws(' ', s.first_name, s.last_name) FROM staff s WHERE s.id = d.sales_person_id) AS "salesPerson"
       FROM documents d JOIN currencies c ON c.id = d.currency_id WHERE ${clause} ORDER BY d.id DESC LIMIT 20000`,
      params,
    );
    const money = config.kind === 'invoice' || config.kind === 'credit_note';
    return csv(reply, (request.params as { kind: string }).kind, [
      ['Number', 'number'], ['Date', 'date'], ['Due or valid until', 'due'], ['Customer', 'customer'], ['Tax number', 'taxNo'], ['Subject', 'subject'],
      ['Currency', 'currency'], ['Subtotal', 'subtotal'], ['Discount', 'discount'], ['Tax', 'tax'], ['Total', 'total'],
      ...(money ? ([['Paid or used', 'settled'], ['Balance', 'balance']] as [string, string][]) : []),
      ['Status', 'state'], ['Sales person', 'salesPerson'],
    ], rows);
  });

  app.get('/:kind/:id/pdf', async (request, reply) => {
    const { actor, documentId } = await requireDocument(request, configFor(request), 'read');
    const data = withoutPayments(actor, await outsideDocument(documentId));
    return pdf(reply, String((data as { number?: unknown }).number), await documentsPdf([data as unknown as PrintedDocument]));
  });

  /** Several documents in one file, each on its own pages. */
  app.get('/:kind/pdf', async (request, reply) => {
    const config = configFor(request);
    const actor = requireActor(request);
    const { ids } = z.object({ ids: z.string().regex(/^\d{1,9}(,\d{1,9}){0,49}$/, 'Choose up to 50 documents') }).parse(request.query);
    const documents: PrintedDocument[] = [];
    for (const documentId of ids.split(',').map(Number)) {
      const params: unknown[] = [documentId, config.kind];
      const where = `d.id = $1 AND d.kind = $2 AND ${visible(actor, config.feature, params)}`;
      if (!(await one(`SELECT 1 FROM documents d WHERE ${where}`, params))) throw new HttpError(404, 'Document not found');
      documents.push(withoutPayments(actor, await outsideDocument(documentId)) as unknown as PrintedDocument);
    }
    return pdf(reply, (request.params as { kind: string }).kind, await documentsPdf(documents));
  });

  app.get('/invoices/:id/payments/:paymentId/receipt', async (request, reply) => {
    const { actor, documentId } = await requireDocument(request, KINDS.invoices, 'read');
    requirePermission(actor, 'payments', 'view');
    const receipt = await receiptFor(documentId, paramId(request, 'paymentId'));
    return pdf(reply, receipt.number, await receiptPdf(receipt));
  });

  app.post('/invoices/:id/payments/:paymentId/email', { config: { rateLimit: { max: 30, timeWindow: '10 minutes' } } }, async (request) => {
    const { actor, documentId } = await requireDocument(request, KINDS.invoices, 'edit');
    requirePermission(actor, 'payments', 'view');
    const mail = z.strictObject(mailShape()).parse(request.body ?? {});
    const sent = await sendReceipt(documentId, paramId(request, 'paymentId'), mail);
    await logActivity(actor.id, 'payment.receipt_emailed', `${sent.number} to ${sent.to}`);
    return sent;
  });

  app.get('/:kind/:id', async (request) => {
    const { actor, documentId } = await requireDocument(request, configFor(request), 'read');
    return detail(actor, documentId);
  });

  app.post('/:kind', async (request, reply) => {
    const config = configFor(request);
    const actor = requireActor(request);
    requirePermission(actor, config.feature, 'create');
    const input = documentSchema.parse(request.body);
    const prepared = await prepare(actor, config.kind, input);
    const documentId = await transaction((client) => insertDocument(client, config, actor.id, input, prepared));
    await logActivity(actor.id, `${config.kind}.created`, `#${documentId}`);
    return reply.code(201).send({ id: documentId });
  });

  app.put('/:kind/:id', async (request) => {
    const config = configFor(request);
    const { actor, documentId } = await requireDocument(request, config, 'edit');
    const input = documentSchema.parse(request.body);
    const before = (await one<{ customerId: number | null; leadId: number | null }>(
      'SELECT customer_id AS "customerId", lead_id AS "leadId" FROM documents WHERE id = $1',
      [documentId],
    ))!;
    const prepared = await prepare(actor, config.kind, input, before.customerId, before.leadId);
    await transaction(async (client) => {
      await lock(client, documentId);
      if (!(await editability(documentId, client)).editable) throw new HttpError(409, 'This document can no longer be changed');
      const billed = await client.query(
        `SELECT (SELECT count(*)::int FROM document_lines WHERE document_id = $1) AS lines,
           EXISTS (SELECT 1 FROM time_entries WHERE invoice_id = $1) OR EXISTS (SELECT 1 FROM expenses WHERE invoice_id = $1) AS linked`,
        [documentId],
      );
      if (billed.rows[0].linked && input.lines.length < billed.rows[0].lines) {
        throw new HttpError(409, 'This draft bills time or expenses. To remove a line, delete the draft and bill again.');
      }
      const moved = input.customerId !== before.customerId || input.leadId !== before.leadId;
      const deployed = await client.query('SELECT 1 FROM deployment_invoices WHERE document_id = $1', [documentId]);
      if (moved && (billed.rows[0].linked || deployed.rowCount)) {
        throw new HttpError(409, 'This draft bills work done for this client. Delete it and bill again instead of changing the client.');
      }
      if (moved) {
        await client.query('UPDATE documents SET view_token_hash = NULL, view_expires_at = NULL, project_id = NULL WHERE id = $1', [documentId]);
        await client.query('DELETE FROM document_links WHERE document_id = $1', [documentId]);
      }
      await client.query(
        `UPDATE documents SET ${VALUE_COLUMNS.map((column, i) => `${column} = $${i + 2}`).join(', ')}, updated_at = now() WHERE id = $1`,
        [documentId, ...values(input, prepared)],
      );
      await writeLines(client, documentId, prepared);
    });
    await logActivity(actor.id, `${config.kind}.updated`, `#${documentId}`);
    return detail(actor, documentId);
  });

  app.delete('/:kind/:id', async (request) => {
    const config = configFor(request);
    const { actor, documentId } = await requireDocument(request, config, 'delete');
    await deleteWithFiles('documents', documentId, () =>
      transaction(async (client) => {
        await lock(client, documentId);
        if (!(await editability(documentId, client)).deletable) throw new HttpError(409, 'Only unused drafts can be deleted. Cancel it instead.');
        await client.query('DELETE FROM documents WHERE id = $1', [documentId]);
      }),
    );
    await logActivity(actor.id, `${config.kind}.deleted`, `#${documentId}`);
    return { ok: true };
  });

  app.post('/:kind/:id/status', async (request) => {
    const config = configFor(request);
    const { actor, documentId } = await requireDocument(request, config, 'edit');
    const { status } = z.strictObject({ status: z.enum(config.statuses) }).parse(request.body);
    await transaction(async (client) => {
      const current = await lock(client, documentId);
      if (current.status === 'cancelled') throw new HttpError(409, 'A cancelled document cannot be reopened');
      if (status === 'cancelled' && (await editability(documentId, client)).used) {
        throw new HttpError(409, 'Remove its payments, credits or refunds before cancelling');
      }
      if ((await editability(documentId, client)).converted && status !== 'accepted') {
        throw new HttpError(409, 'It has already been converted');
      }
      await client.query('UPDATE documents SET status = $2, updated_at = now() WHERE id = $1', [documentId, status]);
      if (status === 'cancelled') {
        await client.query('UPDATE time_entries SET invoice_id = NULL WHERE invoice_id = $1', [documentId]);
        await client.query('UPDATE expenses SET invoice_id = NULL WHERE invoice_id = $1', [documentId]);
        // The month of a deployment can be billed again.
        await client.query('DELETE FROM deployment_invoices WHERE document_id = $1', [documentId]);
      }
    });
    await logActivity(actor.id, `${config.kind}.${status}`, `#${documentId}`);
    return detail(actor, documentId);
  });

  /** Copies a document: proposal → estimate or invoice, estimate → invoice, invoice → credit note. */
  app.post('/:kind/:id/convert', async (request, reply) => {
    const config = configFor(request);
    const { actor, documentId } = await requireDocument(request, config, 'read');
    const { to } = z.strictObject({ to: z.enum(['estimate', 'invoice', 'credit_note']) }).parse(request.body);
    const allowed: Record<Kind, string[]> = { proposal: ['estimate', 'invoice'], estimate: ['invoice'], invoice: ['credit_note'], credit_note: [] };
    if (!allowed[config.kind].includes(to)) throw new HttpError(400, 'That conversion is not possible');
    const target = KINDS[pathOf(to)];
    requirePermission(actor, target.feature, 'create');
    if (config.kind !== 'invoice') requirePermission(actor, config.feature, 'edit');

    const createdId = await transaction(async (client) => {
      const source = await lock(client, documentId);
      if (['declined', 'cancelled'].includes(source.status)) throw new HttpError(409, 'A declined or cancelled document cannot be converted');
      if (config.kind === 'invoice' && source.status !== 'sent') throw new HttpError(409, 'Mark the invoice as sent first');
      if (!source.customerId) throw new HttpError(409, 'Convert the lead to a customer, then choose that customer on this proposal');
      if (config.kind !== 'invoice' && (await editability(documentId, client)).converted) throw new HttpError(409, 'It has already been converted');

      const created = await copyDocument(client, documentId, to, actor.id);
      if (config.kind !== 'invoice') await client.query(`UPDATE documents SET status = 'accepted' WHERE id = $1`, [documentId]);
      return created;
    });
    await logActivity(actor.id, `${config.kind}.converted`, `#${documentId} to #${createdId}`);
    return reply.code(201).send({ id: createdId, path: pathOf(to) });
  });

  /** Several invoices in one go. Either every payment is recorded or none is. */
  /** Sets or clears the day a draft is marked sent and emailed. */
  app.put('/:kind/:id/schedule', async (request) => {
    const config = configFor(request);
    const { actor, documentId } = await requireDocument(request, config, 'edit');
    const { sendOn } = z.strictObject({ sendOn: z.iso.date().nullable() }).parse(request.body);
    if (config.kind === 'credit_note') throw new HttpError(400, 'Credit notes are not sent on a schedule');
    const updated = await one("UPDATE documents SET send_on = $2 WHERE id = $1 AND status = 'draft' RETURNING id", [documentId, sendOn]);
    if (!updated) throw new HttpError(409, 'Only a draft can be scheduled');
    await logActivity(actor.id, `${config.kind}.scheduled`, `#${documentId} ${sendOn ?? 'cleared'}`);
    return detail(actor, documentId);
  });

  /**
   * Joins draft invoices of one customer into a new draft. Drafts with a discount or an
   * adjustment are refused, because there is no honest way to combine those.
   */
  app.post('/invoices/merge', async (request, reply) => {
    const actor = requireActor(request);
    requirePermission(actor, 'invoices', 'create');
    requirePermission(actor, 'invoices', 'delete');
    const { ids } = z.strictObject({ ids: z.array(id).min(2).max(20).refine((list) => new Set(list).size === list.length, 'Repeated invoice') }).parse(request.body);
    for (const invoiceId of ids) {
      const params: unknown[] = [invoiceId];
      if (!(await one(`SELECT 1 FROM documents d WHERE d.id = $1 AND d.kind = 'invoice' AND ${visible(actor, 'invoices', params)}`, params))) {
        throw new HttpError(404, 'Invoice not found');
      }
    }

    const createdId = await transaction(async (client) => {
      const sorted = [...ids].sort((a, b) => a - b);
      const found = (
        await client.query(
          `SELECT id, status, customer_id AS "customerId", currency_id AS "currencyId", discount_total::text AS discount, adjustment::text AS adjustment
           FROM documents WHERE id = ANY($1) ORDER BY id FOR UPDATE`,
          [sorted],
        )
      ).rows;
      if (found.length !== ids.length || found.some((row) => row.status !== 'draft')) throw new HttpError(409, 'Only drafts can be merged');
      const tied = await client.query(
        `SELECT 1 FROM documents WHERE id = ANY($1)
           AND (project_id IS NOT NULL OR subscription_id IS NOT NULL OR source_id IS NOT NULL OR repeat_every IS NOT NULL OR repeated_from IS NOT NULL)`,
        [sorted],
      );
      if (tied.rowCount) {
        throw new HttpError(409, 'Drafts from a project, subscription, estimate or repeat schedule cannot be merged');
      }
      if (new Set(found.map((row) => `${row.customerId}/${row.currencyId}`)).size > 1) {
        throw new HttpError(409, 'The invoices must be for one customer and one currency');
      }
      if (found.some((row) => Number(row.discount) !== 0 || Number(row.adjustment) !== 0)) {
        throw new HttpError(409, 'Remove discounts and adjustments first');
      }

      const created = await copyDocument(client, sorted[0], 'invoice', actor.id);
      const lines = (
        await client.query(
          `SELECT name, description, hsn, quantity::text AS quantity, unit, rate::text AS rate, taxes FROM document_lines
           WHERE document_id = ANY($1) ORDER BY document_id, position`,
          [sorted],
        )
      ).rows;
      if (lines.length > 200) throw new HttpError(409, 'Too many lines for one invoice');
      const totals = calculate(lines, { type: 'percent', value: '0' }, '0');
      await client.query('DELETE FROM document_lines WHERE document_id = $1', [created]);
      for (const [index, line] of lines.entries()) {
        await client.query(
          `INSERT INTO document_lines (document_id, position, name, description, quantity, unit, rate, taxes, amount, hsn)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [created, index, line.name, line.description, line.quantity, line.unit, line.rate, JSON.stringify(line.taxes), totals.amounts[index], line.hsn],
        );
      }
      await client.query(
        `UPDATE documents SET source_id = NULL, subtotal = $2, discount_total = $3, tax_lines = $4, tax_total = $5, total = $6,
           discount_value = 0, adjustment = 0 WHERE id = $1`,
        [created, totals.subtotal, totals.discountTotal, JSON.stringify(totals.taxLines), totals.taxTotal, totals.total],
      );
      // Whatever the old drafts billed or held now belongs to the new one.
      // Deployment months and reminders would otherwise go with the old drafts, and the months be billed again.
      for (const [table, column] of [['time_entries', 'invoice_id'], ['expenses', 'invoice_id'], ['attachments', 'document_id'], ['record_comments', 'document_id'], ['deployment_invoices', 'document_id'], ['reminders', 'document_id']]) {
        await client.query(`UPDATE ${table} SET ${column} = $1 WHERE ${column} = ANY($2)`, [created, sorted]);
      }
      await client.query('DELETE FROM documents WHERE id = ANY($1)', [sorted]);
      return created;
    });
    await logActivity(actor.id, 'invoice.merged', `${ids.join(', ')} into #${createdId}`);
    return reply.code(201).send({ id: createdId });
  });

  app.post('/payments/batch', async (request, reply) => {
    const actor = requireActor(request);
    requirePermission(actor, 'payments', 'create');
    const { mode, paidOn, reference, payments } = z
      .strictObject({
        mode: text(60).min(1),
        paidOn: z.iso.date(),
        reference: text().default(''),
        payments: z.array(z.strictObject({ invoiceId: id, amount })).min(1).max(100),
      })
      .parse(request.body);
    for (const { invoiceId } of payments) {
      const params: unknown[] = [invoiceId];
      if (!(await one(`SELECT 1 FROM documents d WHERE d.id = $1 AND d.kind = 'invoice' AND ${visible(actor, 'invoices', params)}`, params))) {
        throw new HttpError(404, 'Invoice not found');
      }
    }
    const made = await transaction(async (client) => {
      const created: number[] = [];
      // A fixed order, so two batches cannot wait on each other.
      for (const payment of [...payments].sort((a, b) => a.invoiceId - b.invoiceId)) {
        created.push(await recordPayment(client, payment.invoiceId, { amount: payment.amount, paidOn, mode, reference }, actor.id));
      }
      return created;
    });
    await logActivity(actor.id, 'payment.batch', `${payments.length} payments`);
    // Receipts for many invoices are sent after the answer, one by one.
    void (async () => {
      for (const paymentId of made) await paymentRecorded(paymentId, actor.id);
    })().catch(() => {});
    return reply.code(201).send({ recorded: payments.length });
  });

  app.post('/invoices/:id/payments', async (request, reply) => {
    const { actor, documentId } = await requireDocument(request, KINDS.invoices, 'read');
    requirePermission(actor, 'payments', 'create');
    const data = z
      .strictObject({ amount, paidOn: z.iso.date(), mode: text(60).min(1), reference: text().default(''), note: text(2000).default('') })
      .parse(request.body);
    const paymentId = await transaction((client) => recordPayment(client, documentId, data, actor.id));
    await logActivity(actor.id, 'payment.recorded', `${data.amount} on #${documentId}`);
    await paymentRecorded(paymentId, actor.id);
    return reply.code(201).send(await detail(actor, documentId));
  });

  /** Corrects a payment. It amounts to deleting and recording again, so it needs both rights. */
  app.put('/invoices/:id/payments/:paymentId', async (request) => {
    const { actor, documentId } = await requireDocument(request, KINDS.invoices, 'read');
    requirePermission(actor, 'payments', 'create');
    requirePermission(actor, 'payments', 'delete');
    const paymentId = paramId(request, 'paymentId');
    const data = z
      .strictObject({ amount, paidOn: z.iso.date(), mode: text(60).min(1), reference: text().default(''), note: text(2000).default('') })
      .parse(request.body);
    const before = await transaction(async (client) => {
      const invoice = await lock(client, documentId);
      if (invoice.status !== 'sent') throw new HttpError(409, 'Payments can only be changed on a sent invoice');
      const old = (
        await client.query<{ amount: string; paidOn: string; mode: string; reference: string; online: boolean }>(
          `SELECT p.amount::text AS amount, p.paid_on AS "paidOn", p.mode, p.reference,
             EXISTS (SELECT 1 FROM payment_attempts a WHERE a.invoice_id = p.invoice_id AND a.status = 'paid' AND p.reference <> ''
               AND a.payment_ref = p.reference) AS online
           FROM payments p WHERE p.id = $1 AND p.invoice_id = $2`,
          [paymentId, documentId],
        )
      ).rows[0];
      if (!old) throw new HttpError(404, 'Payment not found');
      if (
        old.online &&
        (toUnits(data.amount, 2) !== toUnits(old.amount, 2) || data.paidOn !== old.paidOn || data.mode !== old.mode || data.reference !== old.reference)
      ) {
        throw new HttpError(409, 'This was paid online. Only its note can be changed.');
      }
      const { balance } = await balanceOf(client, documentId);
      const room = toUnits(balance, 2) + toUnits(old.amount, 2);
      if (toUnits(data.amount, 2) <= 0n || toUnits(data.amount, 2) > room) {
        throw new HttpError(400, 'The amount must be above zero and no more than what was owed without this payment');
      }
      await client.query('UPDATE payments SET amount = $2, paid_on = $3, mode = $4, reference = $5, note = $6 WHERE id = $1', [
        paymentId,
        data.amount,
        data.paidOn,
        data.mode,
        data.reference,
        data.note,
      ]);
      return old;
    });
    await logActivity(actor.id, 'payment.edited', `${before.amount} to ${data.amount} on #${documentId}`);
    return detail(actor, documentId);
  });

  app.delete('/invoices/:id/payments/:paymentId', async (request) => {
    const { actor, documentId } = await requireDocument(request, KINDS.invoices, 'read');
    requirePermission(actor, 'payments', 'delete');
    const removed = await one<{ amount: string }>('DELETE FROM payments WHERE id = $1 AND invoice_id = $2 RETURNING amount::text', [
      paramId(request, 'paymentId'),
      documentId,
    ]);
    if (!removed) throw new HttpError(404, 'Payment not found');
    await logActivity(actor.id, 'payment.deleted', `${removed.amount} on #${documentId}`);
    return detail(actor, documentId);
  });

  app.post('/credit-notes/:id/apply', async (request) => {
    const { actor, documentId } = await requireDocument(request, KINDS['credit-notes'], 'edit');
    const data = z.strictObject({ invoiceId: id, amount }).parse(request.body);
    const params: unknown[] = [data.invoiceId];
    const seen = await one(`SELECT 1 FROM documents d WHERE d.id = $1 AND d.kind = 'invoice' AND ${visible(actor, 'invoices', params)}`, params);
    if (!seen) throw new HttpError(404, 'Invoice not found');

    await transaction(async (client) => {
      // Always lock in the same order so two of these cannot deadlock.
      const locked = new Map<number, Locked>();
      for (const target of [documentId, data.invoiceId].sort((a, b) => a - b)) locked.set(target, await lock(client, target));
      const note = locked.get(documentId)!;
      const invoice = locked.get(data.invoiceId)!;
      if (note.status !== 'sent' || invoice.status !== 'sent') throw new HttpError(409, 'Both the credit note and the invoice must be sent');
      if (note.customerId !== invoice.customerId || note.currencyId !== invoice.currencyId) {
        throw new HttpError(400, 'The invoice must have the same customer and currency');
      }
      const credit = (await balanceOf(client, documentId)).balance;
      const owing = (await balanceOf(client, data.invoiceId)).balance;
      if (!(await exceeds(client, data.amount, '0')) || (await exceeds(client, data.amount, credit)) || (await exceeds(client, data.amount, owing))) {
        throw new HttpError(400, `Credit left is ${credit} and the invoice balance is ${owing}`);
      }
      await client.query('INSERT INTO credit_applications (credit_note_id, invoice_id, amount) VALUES ($1, $2, $3)', [
        documentId,
        data.invoiceId,
        data.amount,
      ]);
    });
    await logActivity(actor.id, 'credit_note.applied', `${data.amount} from #${documentId} to #${data.invoiceId}`);
    return detail(actor, documentId);
  });

  app.delete('/credit-notes/:id/apply/:applicationId', async (request) => {
    const { actor, documentId } = await requireDocument(request, KINDS['credit-notes'], 'edit');
    const removed = await one('DELETE FROM credit_applications WHERE id = $1 AND credit_note_id = $2 RETURNING id', [
      paramId(request, 'applicationId'),
      documentId,
    ]);
    if (!removed) throw new HttpError(404, 'Not found');
    await logActivity(actor.id, 'credit_note.unapplied', `#${documentId}`);
    return detail(actor, documentId);
  });

  app.post('/credit-notes/:id/refunds', async (request, reply) => {
    const { actor, documentId } = await requireDocument(request, KINDS['credit-notes'], 'edit');
    requirePermission(actor, 'payments', 'create');
    const data = z.strictObject({ amount, refundedOn: z.iso.date(), mode: text(60).min(1), note: text().default('') }).parse(request.body);
    await transaction(async (client) => {
      const note = await lock(client, documentId);
      if (note.status !== 'sent') throw new HttpError(409, 'Mark the credit note as sent first');
      const { balance } = await balanceOf(client, documentId);
      if (!(await exceeds(client, data.amount, '0')) || (await exceeds(client, data.amount, balance))) {
        throw new HttpError(400, `Enter an amount between 0.01 and the credit left of ${balance}`);
      }
      await client.query('INSERT INTO refunds (credit_note_id, amount, refunded_on, mode, note) VALUES ($1, $2, $3, $4, $5)', [
        documentId,
        data.amount,
        data.refundedOn,
        data.mode,
        data.note,
      ]);
    });
    await logActivity(actor.id, 'credit_note.refunded', `${data.amount} from #${documentId}`);
    return reply.code(201).send(await detail(actor, documentId));
  });
}
