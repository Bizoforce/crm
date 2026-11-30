// Invoices and expenses that repeat. Dates are always counted from the first one (the anchor),
// so a schedule on the 31st does not drift after a short month.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { query, transaction } from '../lib/db.js';
import { HttpError, logActivity } from '../lib/http.js';
import { notify } from '../lib/notify.js';
import { requireExpense } from './expenses.js';
import { copyDocument, KINDS, requireDocument } from './sales.js';
import { issueAndEmail } from './invoice-delivery.js';

const schedule = z.union([
  z.strictObject({ every: z.null(), autoSend: z.boolean().optional() }),
  z.strictObject({
    every: z.number().int().min(1).max(365),
    unit: z.enum(['day', 'week', 'month', 'year']),
    until: z.iso.date().nullable().default(null),
    /** Invoices only: mark each copy as sent and email it. */
    autoSend: z.boolean().default(false),
  }),
]);

/** The date of occurrence number `n` (an SQL expression) of row `r`. */
const occurrence = (n: string, every = 'r.repeat_every', unit = 'r.repeat_unit', anchor = 'r.repeat_anchor') =>
  `(${anchor} + make_interval(
     days => CASE ${unit} WHEN 'day' THEN 1 WHEN 'week' THEN 7 ELSE 0 END * ${every} * (${n}),
     months => CASE ${unit} WHEN 'month' THEN 1 WHEN 'year' THEN 12 ELSE 0 END * ${every} * (${n})))::date`;

const NEXT = occurrence('r.repeat_count + 1');
const DUE = `r.repeat_every IS NOT NULL AND ${NEXT} <= $1::date AND (r.repeat_until IS NULL OR ${NEXT} <= r.repeat_until)`;

/** Sets or clears a schedule. Periods already past are skipped, not created all at once. */
async function setSchedule(table: 'documents' | 'expenses', dateColumn: 'issue_date' | 'spent_on', recordId: number, input: z.infer<typeof schedule>) {
  if (input.every === null) {
    await query(`UPDATE ${table} SET repeat_every = NULL, repeat_unit = NULL, repeat_anchor = NULL, repeat_until = NULL, repeat_count = 0 WHERE id = $1`, [
      recordId,
    ]);
    return;
  }
  const passed = occurrence('n', '$2::int', '$3::text', dateColumn);
  await query(
    `UPDATE ${table} SET repeat_every = $2, repeat_unit = $3, repeat_until = $4, repeat_anchor = ${dateColumn},
       repeat_count = (SELECT count(*) FROM generate_series(1, 4000) n WHERE ${passed} < company_today())
     WHERE id = $1`,
    [recordId, input.every, input.unit, input.until],
  );
}

/** Makes at most one new copy per repeating record per run. */
async function run(table: 'documents' | 'expenses', asOf: string, make: (client: import('pg').PoolClient, id: number, date: string) => Promise<void>) {
  const due = await query<{ id: number }>(`SELECT r.id FROM ${table} r WHERE ${DUE}`, [asOf]);
  const failed: string[] = [];
  for (const { id } of due) {
    await transaction(async (client) => {
      // The lock, and checking again under it, stops two runs both making the copy.
      const row = (await client.query(`SELECT ${NEXT} AS next FROM ${table} r WHERE r.id = $2 AND ${DUE} FOR UPDATE SKIP LOCKED`, [asOf, id])).rows[0];
      if (!row) return;
      await make(client, id, row.next);
      await client.query(`UPDATE ${table} SET repeat_count = repeat_count + 1 WHERE id = $1`, [id]);
    }).catch((error: Error) => failed.push(`#${id}: ${error.message}`));
  }
  return failed;
}

export async function repeatInvoices(asOf: string) {
  const made: { id: number; owner: number | null; send: boolean }[] = [];
  const failed = await run('documents', asOf, async (client, sourceId, date) => {
    const source = (
      await client.query('SELECT status, created_by AS "createdBy", repeat_auto_send AS "autoSend" FROM documents WHERE id = $1', [sourceId])
    ).rows[0];
    // A cancelled invoice keeps its place in the schedule but produces nothing.
    if (source.status === 'cancelled') return;
    const created = await copyDocument(client, sourceId, 'invoice', source.createdBy, date);
    await client.query('UPDATE documents SET repeated_from = $2 WHERE id = $1', [created, sourceId]);
    made.push({ id: created, owner: source.createdBy, send: source.autoSend });
  });
  for (const invoice of made) {
    let text = 'A repeating invoice was created as a draft';
    if (invoice.send) {
      // The invoice exists either way; a mail problem is reported and does not undo it.
      const outcome = await issueAndEmail(invoice.id).catch((error: Error) => error.message);
      text =
        outcome === 'sent'
          ? 'A repeating invoice was created and emailed'
          : outcome === 'held'
            ? 'A repeating invoice was issued; its email is held because no mail service is connected'
            : `A repeating invoice was issued but not emailed: ${outcome === 'skipped' ? 'no contact to send to' : outcome}`;
    }
    await notify([invoice.owner], text, `/sales/invoices/${invoice.id}`, { dedupeKey: `repeated:${invoice.id}` });
  }
  // Reported after the ones that worked have been dealt with.
  if (failed.length) throw new Error(`could not repeat ${failed.join('; ')}`);
}

export async function repeatExpenses(asOf: string) {
  const failed = await run('expenses', asOf, async (client, sourceId, date) => {
    await client.query(
      `INSERT INTO expenses (category_id, amount, tax_amount, currency_id, spent_on, vendor, reference, note, customer_id, project_id, billable, created_by, title, payment_mode, repeated_from)
       SELECT category_id, amount, tax_amount, currency_id, $2, vendor, reference, note, customer_id, project_id, billable, created_by, title, payment_mode, id
       FROM expenses WHERE id = $1`,
      [sourceId, date],
    );
  });
  if (failed.length) throw new Error(`could not repeat ${failed.join('; ')}`);
}

export async function recurringRoutes(app: FastifyInstance) {
  app.put('/invoices/:id', async (request) => {
    const { actor, documentId } = await requireDocument(request, KINDS.invoices, 'edit');
    const input = schedule.parse(request.body);
    const [source] = await query<{ repeatedFrom: number | null }>('SELECT repeated_from AS "repeatedFrom" FROM documents WHERE id = $1', [documentId]);
    if (input.every !== null && source.repeatedFrom) throw new HttpError(409, 'This invoice is a copy. Change the schedule on the original.');
    await setSchedule('documents', 'issue_date', documentId, input);
    await query('UPDATE documents SET repeat_auto_send = $2 WHERE id = $1', [documentId, input.every !== null && !!input.autoSend]);
    await logActivity(actor.id, 'invoice.schedule', `#${documentId}`);
    return { ok: true };
  });

  app.put('/expenses/:id', async (request) => {
    const { actor, expense } = await requireExpense(request, 'edit');
    await setSchedule('expenses', 'spent_on', expense.id, schedule.parse(request.body));
    await logActivity(actor.id, 'expense.schedule', `#${expense.id}`);
    return { ok: true };
  });

  app.put('/invoices/:id/reminders', async (request) => {
    const { documentId } = await requireDocument(request, KINDS.invoices, 'edit');
    const { paused } = z.strictObject({ paused: z.boolean() }).parse(request.body);
    await query('UPDATE documents SET no_reminders = $2 WHERE id = $1', [documentId, paused]);
    return { ok: true };
  });
}
