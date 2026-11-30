import { copyFile, stat } from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { fromCsv, toCsv } from '../lib/csv.js';
import { randomToken } from '../lib/crypto.js';
import { one, pool, query, transaction } from '../lib/db.js';
import { allow, HttpError, logActivity, requireActor } from '../lib/http.js';
import { can, type Action, type Actor } from '../lib/permissions.js';
import { bind, canSee, id, insertRow, likeTerm, page, PAGE_SIZE, paramId, queryId, staffName, text, updateRow } from '../lib/records.js';
import { companyToday } from '../lib/company.js';
import { assertStorageRoom, removeUpload, saveUpload, sendUpload, uploadDir } from './files.js';
import { amount } from './sales-setup.js';
import { draftInvoice } from './sales.js';

const COLUMNS = {
  categoryId: 'category_id',
  amount: 'amount',
  currencyId: 'currency_id',
  spentOn: 'spent_on',
  vendor: 'vendor',
  reference: 'reference',
  note: 'note',
  customerId: 'customer_id',
  projectId: 'project_id',
  billable: 'billable',
  taxAmount: 'tax_amount',
  title: 'title',
  paymentMode: 'payment_mode',
  createdBy: 'created_by',
};
const shape = {
  categoryId: id,
  amount: amount.refine((value) => Number(value) > 0, 'Enter an amount above zero'),
  currencyId: id,
  spentOn: z.iso.date(),
  vendor: text(),
  reference: text(),
  note: text(2000),
  customerId: id.nullable(),
  projectId: id.nullable(),
  billable: z.boolean(),
  taxAmount: amount,
  title: text(),
  paymentMode: text(60),
};
const createSchema = z.strictObject(shape).partial().required({ categoryId: true, amount: true, currencyId: true, spentOn: true });
const updateSchema = z.strictObject(shape).partial();

const filterSchema = z.object({
  search: text().optional(),
  category: queryId.optional(),
  customer: queryId.optional(),
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  page,
});

function listWhere(actor: Actor, filters: z.infer<typeof filterSchema>, params: unknown[]) {
  const where = [visible(actor, params)];
  if (filters.search) {
    const term = bind(params, likeTerm(filters.search));
    where.push(`(e.title ILIKE ${term} OR e.vendor ILIKE ${term} OR e.note ILIKE ${term} OR e.reference ILIKE ${term})`);
  }
  if (filters.category) where.push(`e.category_id = ${bind(params, filters.category)}`);
  if (filters.customer) where.push(`e.customer_id = ${bind(params, filters.customer)}`);
  if (filters.from) where.push(`e.spent_on >= ${bind(params, filters.from)}`);
  if (filters.to) where.push(`e.spent_on <= ${bind(params, filters.to)}`);
  return where.join(' AND ');
}

/** One line on an invoice for one expense. */
const invoiceLine = (expense: { title: string; category: string; vendor: string; spentOn: string; amount: string }) => ({
  name: expense.title || `${expense.category} expense`,
  description: [expense.vendor, expense.spentOn].filter(Boolean).join(', '),
  quantity: '1',
  rate: expense.amount,
});

/**
 * Copies expense receipts onto the invoice as its own files, so later changes to either do not
 * affect the other. They are not shown to the customer until someone shares them.
 */
async function carryReceipts(invoiceId: number, receipts: { name: string | null; stored: string | null }[], staffId: number) {
  for (const receipt of receipts) {
    if (!receipt.stored) continue;
    const copy = randomToken();
    try {
      await assertStorageRoom();
      await copyFile(path.join(uploadDir(), receipt.stored), path.join(uploadDir(), copy));
      const { size } = await stat(path.join(uploadDir(), copy));
      await query('INSERT INTO attachments (document_id, name, stored_name, size, uploaded_by) VALUES ($1, $2, $3, $4, $5)', [
        invoiceId,
        receipt.name,
        copy,
        size,
        staffId,
      ]);
    } catch (error) {
      // The invoice stands without it; the receipt is still on the expense.
      await removeUpload(copy);
      await logActivity(staffId, 'expense.receipt_not_copied', `#${invoiceId}: ${(error as Error).message.slice(0, 200)}`);
    }
  }
}

export function visible(actor: Actor, params: unknown[]) {
  if (can(actor, 'expenses', 'view')) return 'TRUE';
  if (!can(actor, 'expenses', 'view_own')) throw new HttpError(403, 'You do not have permission for this');
  return `e.created_by = ${bind(params, actor.id)}`;
}

interface Expense {
  id: number;
  amount: string;
  currencyId: number;
  customerId: number | null;
  billable: boolean;
  invoiceId: number | null;
  receiptName: string | null;
  receiptStored: string | null;
  category: string;
  vendor: string;
  spentOn: string;
  title: string;
}

export async function requireExpense(request: FastifyRequest, action: Action | 'read') {
  const actor = requireActor(request);
  if (action !== 'read' && !can(actor, 'expenses', action)) throw new HttpError(403, 'You do not have permission for this');
  const params: unknown[] = [paramId(request)];
  const expense = await one<Expense>(
    `SELECT e.id, e.amount::text AS amount, e.currency_id AS "currencyId", e.customer_id AS "customerId", e.billable,
       e.invoice_id AS "invoiceId", e.receipt_name AS "receiptName", e.receipt_stored AS "receiptStored", k.name AS category,
       e.vendor, e.spent_on AS "spentOn", e.title
     FROM expenses e JOIN expense_categories k ON k.id = e.category_id WHERE e.id = $1 AND ${visible(actor, params)}`,
    params,
  );
  if (!expense) throw new HttpError(404, 'Expense not found');
  return { actor, expense };
}

async function assertLinks(actor: Actor, data: { customerId?: number | null; projectId?: number | null }) {
  if (data.customerId && !(await canSee(actor, 'customers', data.customerId))) throw new HttpError(400, 'You cannot link to that customer');
  if (data.projectId && !(await canSee(actor, 'projects', data.projectId))) throw new HttpError(400, 'You cannot link to that project');
}

const assertUnbilled = (expense: Expense) => {
  if (expense.invoiceId) throw new HttpError(409, 'This expense is already on an invoice');
};

export async function expenseRoutes(app: FastifyInstance) {
  /** Columns: date, category, amount, currency, vendor, reference, note. All rows go in, or none do. */
  app.post('/import', { preHandler: allow('expenses', 'create') }, async (request) => {
    const actor = requireActor(request);
    const upload = await request.file();
    if (!upload) throw new HttpError(400, 'Choose a CSV file');
    const rows = fromCsv((await upload.toBuffer()).toString('utf8'));
    const categories = await query<{ id: number; name: string }>('SELECT id, name FROM expense_categories');
    const currencies = await query<{ id: number; code: string }>('SELECT id, code FROM currencies ORDER BY is_base DESC, id');

    await transaction(async (client) => {
      for (const [index, row] of rows.entries()) {
        const fail = (what: string) => new HttpError(400, `Row ${index + 2}: ${what}`);
        const category = categories.find((item) => item.name.toLowerCase() === (row.category ?? '').toLowerCase());
        if (!category) throw fail(`unknown category "${row.category ?? ''}"`);
        const currency = row.currency ? currencies.find((item) => item.code === row.currency.toUpperCase()) : currencies[0];
        if (!currency) throw fail(`unknown currency "${row.currency}"`);
        const parsed = z
          .object({
            amount: shape.amount,
            spentOn: shape.spentOn,
            vendor: shape.vendor,
            reference: shape.reference,
            note: shape.note,
            title: shape.title,
            paymentMode: shape.paymentMode,
          })
          .safeParse({
            amount: row.amount,
            spentOn: row.date,
            vendor: row.vendor ?? '',
            reference: row.reference ?? '',
            note: row.note ?? '',
            title: row.title ?? '',
            paymentMode: row['payment method'] ?? '',
          });
        if (!parsed.success) {
          const field = String(parsed.error.issues[0].path[0]);
          throw fail(`${field === 'spentOn' ? 'date (use YYYY-MM-DD)' : field} is not valid`);
        }
        await insertRow(client, 'expenses', COLUMNS, { ...parsed.data, categoryId: category.id, currencyId: currency.id, createdBy: actor.id });
      }
    });
    await logActivity(actor.id, 'expense.imported', `${rows.length} rows`);
    return { imported: rows.length };
  });

  app.get('/', async (request) => {
    const actor = requireActor(request);
    const filters = filterSchema.parse(request.query);
    const params: unknown[] = [];
    const clause = listWhere(actor, filters, params);
    const total = (await one<{ total: number }>(`SELECT count(*)::int AS total FROM expenses e WHERE ${clause}`, params))!.total;
    const sums = await query(
      `SELECT c.code AS currency, sum(e.amount)::text AS amount FROM expenses e JOIN currencies c ON c.id = e.currency_id
       WHERE ${clause} GROUP BY c.code ORDER BY c.code`,
      params,
    );
    const items = await query(
      `SELECT e.id, e.category_id AS "categoryId", k.name AS category, e.amount::text AS amount, e.currency_id AS "currencyId",
         c.code AS currency, e.spent_on AS "spentOn", e.vendor, e.reference, e.note, e.customer_id AS "customerId",
         e.project_id AS "projectId", e.billable, e.invoice_id AS "invoiceId", e.tax_amount::text AS "taxAmount",
         e.title, e.payment_mode AS "paymentMode",
         e.repeat_every AS "repeatEvery", e.repeat_unit AS "repeatUnit", e.repeat_until AS "repeatUntil", e.repeated_from AS "repeatedFrom", e.receipt_name AS "receiptName", ${staffName('s')} AS "addedBy"
       FROM expenses e JOIN expense_categories k ON k.id = e.category_id JOIN currencies c ON c.id = e.currency_id
       LEFT JOIN staff s ON s.id = e.created_by
       WHERE ${clause} ORDER BY e.spent_on DESC, e.id DESC LIMIT ${PAGE_SIZE} OFFSET ${bind(params, (filters.page - 1) * PAGE_SIZE)}`,
      params,
    );
    return { total, page: filters.page, sums, items };
  });

  app.get('/export', async (request, reply) => {
    const params: unknown[] = [];
    const clause = listWhere(requireActor(request), filterSchema.parse(request.query), params);
    const rows = await query(
      `SELECT e.spent_on AS "Date", e.title AS "Title", k.name AS "Category", c.code AS "Currency", e.amount::text AS "Amount",
         e.tax_amount::text AS "Tax", e.payment_mode AS "Payment method", e.vendor AS "Vendor", e.reference AS "Reference", e.note AS "Note",
         u.company AS "Customer", CASE WHEN e.billable THEN 'Yes' ELSE 'No' END AS "Billable", d.full_number AS "Invoice",
         ${staffName('s')} AS "Added by"
       FROM expenses e JOIN expense_categories k ON k.id = e.category_id JOIN currencies c ON c.id = e.currency_id
       LEFT JOIN customers u ON u.id = e.customer_id LEFT JOIN documents d ON d.id = e.invoice_id LEFT JOIN staff s ON s.id = e.created_by
       WHERE ${clause} ORDER BY e.spent_on DESC, e.id DESC LIMIT 20000`,
      params,
    );
    const headers = ['Date', 'Title', 'Category', 'Currency', 'Amount', 'Tax', 'Payment method', 'Vendor', 'Reference', 'Note', 'Customer', 'Billable', 'Invoice', 'Added by'];
    return reply
      .header('Content-Type', 'text/csv; charset=utf-8')
      .header('Content-Disposition', 'attachment; filename="expenses.csv"')
      .send(toCsv(headers, rows));
  });

  /** A copy dated today, without the receipt, the schedule or any invoice. */
  app.post('/:id/copy', async (request, reply) => {
    const { actor, expense } = await requireExpense(request, 'read');
    if (!can(actor, 'expenses', 'create')) throw new HttpError(403, 'You do not have permission for this');
    const copy = (await one<{ id: number }>(
      `INSERT INTO expenses (category_id, amount, tax_amount, currency_id, spent_on, vendor, reference, note, customer_id, project_id, billable, created_by, title, payment_mode)
       SELECT category_id, amount, tax_amount, currency_id, company_today(), vendor, reference, note, customer_id, project_id, billable, $2, title, payment_mode
       FROM expenses WHERE id = $1 RETURNING id`,
      [expense.id, actor.id],
    ))!;
    await logActivity(actor.id, 'expense.copied', `#${expense.id} to #${copy.id}`);
    return reply.code(201).send(copy);
  });

  /** Puts several unbilled expenses of one customer and currency on a single draft invoice. */
  app.post('/invoice', async (request, reply) => {
    const actor = requireActor(request);
    if (!can(actor, 'expenses', 'edit')) throw new HttpError(403, 'You do not have permission for this');
    if (!can(actor, 'invoices', 'create')) throw new HttpError(403, 'You cannot create invoices');
    const { ids } = z.strictObject({ ids: z.array(id).min(1).max(100).refine((list) => new Set(list).size === list.length, 'Repeated expense') }).parse(request.body);
    const params: unknown[] = [ids];
    const found = await query<{
      id: number;
      title: string;
      category: string;
      vendor: string;
      spentOn: string;
      amount: string;
      currencyId: number;
      customerId: number | null;
      billable: boolean;
      invoiceId: number | null;
      name: string | null;
      stored: string | null;
    }>(
      `SELECT e.id, e.title, k.name AS category, e.vendor, e.spent_on AS "spentOn", e.amount::text AS amount, e.currency_id AS "currencyId",
         e.customer_id AS "customerId", e.billable, e.invoice_id AS "invoiceId", e.receipt_name AS name, e.receipt_stored AS stored
       FROM expenses e JOIN expense_categories k ON k.id = e.category_id
       WHERE e.id = ANY($1) AND ${visible(actor, params)} ORDER BY e.spent_on, e.id`,
      params,
    );
    if (found.length !== ids.length) throw new HttpError(404, 'Expense not found');
    if (found.some((item) => item.invoiceId)) throw new HttpError(409, 'Some of these are already on an invoice');
    if (found.some((item) => !item.billable || !item.customerId)) throw new HttpError(409, 'Mark each one as billable to a customer first');
    if (new Set(found.map((item) => `${item.customerId}/${item.currencyId}`)).size > 1) {
      throw new HttpError(409, 'Choose expenses of one customer and one currency');
    }

    const create = await draftInvoice(actor, {
      customerId: found[0].customerId,
      currencyId: found[0].currencyId,
      issueDate: await companyToday(),
      lines: found.map(invoiceLine),
    });
    const invoiceId = await transaction(async (client) => {
      const created = await create(client, actor.id);
      // Only still unbilled rows are claimed, so the same expense cannot be billed twice.
      const claimed = await client.query('UPDATE expenses SET invoice_id = $1 WHERE id = ANY($2) AND invoice_id IS NULL', [created, ids]);
      if (claimed.rowCount !== ids.length) throw new HttpError(409, 'Something was billed meanwhile. Try again.');
      return created;
    });
    await carryReceipts(invoiceId, found, actor.id);
    await logActivity(actor.id, 'expense.invoiced', `${ids.length} expenses to #${invoiceId}`);
    return reply.code(201).send({ invoiceId });
  });

  app.post('/', { preHandler: allow('expenses', 'create') }, async (request, reply) => {
    const actor = requireActor(request);
    const data = createSchema.parse(request.body);
    await assertLinks(actor, data);
    if (Number(data.taxAmount ?? 0) > Number(data.amount)) throw new HttpError(400, 'The tax cannot be more than the amount');
    if (data.billable && !data.customerId) throw new HttpError(400, 'A billable expense needs a customer');
    const expenseId = await insertRow(pool, 'expenses', COLUMNS, { ...data, createdBy: actor.id });
    await logActivity(actor.id, 'expense.created', `${data.amount}`);
    return reply.code(201).send({ id: expenseId });
  });

  app.patch('/:id', async (request) => {
    const { actor, expense } = await requireExpense(request, 'edit');
    assertUnbilled(expense);
    const data = updateSchema.parse(request.body);
    await assertLinks(actor, {
      customerId: data.customerId !== expense.customerId ? data.customerId : null,
      projectId: data.projectId,
    });
    const customerId = data.customerId === undefined ? expense.customerId : data.customerId;
    if (data.taxAmount !== undefined && Number(data.taxAmount) > Number(data.amount ?? expense.amount)) {
      throw new HttpError(400, 'The tax cannot be more than the amount');
    }
    if ((data.billable ?? expense.billable) && !customerId) throw new HttpError(400, 'A billable expense needs a customer');
    await transaction(async (client) => {
      // Checked again under a lock: an invoice may have been raised since the first look.
      const row = (await client.query('SELECT invoice_id FROM expenses WHERE id = $1 FOR UPDATE', [expense.id])).rows[0];
      if (!row || row.invoice_id) throw new HttpError(409, 'This expense is already on an invoice');
      await updateRow(client, 'expenses', COLUMNS, expense.id, data);
    });
    await logActivity(actor.id, 'expense.updated', `#${expense.id}`);
    return { id: expense.id };
  });

  app.delete('/:id', async (request) => {
    const { actor, expense } = await requireExpense(request, 'delete');
    assertUnbilled(expense);
    if (!(await one('DELETE FROM expenses WHERE id = $1 AND invoice_id IS NULL RETURNING id', [expense.id]))) {
      throw new HttpError(409, 'This expense is already on an invoice');
    }
    if (expense.receiptStored) await removeUpload(expense.receiptStored);
    await logActivity(actor.id, 'expense.deleted', `#${expense.id}`);
    return { ok: true };
  });

  app.post('/:id/receipt', async (request) => {
    const { expense } = await requireExpense(request, 'edit');
    const upload = await saveUpload(request);
    await query('UPDATE expenses SET receipt_name = $2, receipt_stored = $3 WHERE id = $1', [expense.id, upload.name, upload.storedName]).catch(async (error) => {
      await removeUpload(upload.storedName);
      throw error;
    });
    if (expense.receiptStored) await removeUpload(expense.receiptStored);
    return { ok: true };
  });

  app.get('/:id/receipt', async (request, reply) => {
    const { expense } = await requireExpense(request, 'read');
    if (!expense.receiptStored) throw new HttpError(404, 'No receipt');
    return sendUpload(reply, expense.receiptStored, expense.receiptName!);
  });

  /** Puts a billable expense on a new draft invoice. Taxes can be added by editing the draft. */
  app.post('/:id/invoice', async (request, reply) => {
    const { actor, expense } = await requireExpense(request, 'edit');
    if (!can(actor, 'invoices', 'create')) throw new HttpError(403, 'You cannot create invoices');
    assertUnbilled(expense);
    if (!expense.billable || !expense.customerId) throw new HttpError(409, 'Mark it as billable to a customer first');

    const create = await draftInvoice(actor, {
      customerId: expense.customerId,
      currencyId: expense.currencyId,
      issueDate: await companyToday(),
      lines: [invoiceLine(expense)],
    });
    const invoiceId = await transaction(async (client) => {
      // The lock stops the same expense being billed twice.
      const row = (await client.query('SELECT invoice_id FROM expenses WHERE id = $1 FOR UPDATE', [expense.id])).rows[0];
      if (row.invoice_id) throw new HttpError(409, 'This expense is already on an invoice');
      const created = await create(client, actor.id);
      await client.query('UPDATE expenses SET invoice_id = $2 WHERE id = $1', [expense.id, created]);
      return created;
    });
    await carryReceipts(invoiceId, [{ name: expense.receiptName, stored: expense.receiptStored }], actor.id);
    await logActivity(actor.id, 'expense.invoiced', `#${expense.id} to #${invoiceId}`);
    return reply.code(201).send({ invoiceId });
  });
}
