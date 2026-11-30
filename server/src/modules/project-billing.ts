// Turns a project's unbilled time and expenses, or its fixed price, into a draft invoice.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { companyToday } from '../lib/company.js';
import { one, query, transaction } from '../lib/db.js';
import { HttpError, logActivity } from '../lib/http.js';
import { can, type Actor } from '../lib/permissions.js';
import { requireRecord } from '../lib/records.js';
import { visible as visibleExpenses } from './expenses.js';
import { draftInvoice } from './sales.js';

interface Project {
  name: string;
  customerId: number | null;
  type: 'none' | 'fixed' | 'project_hours' | 'task_hours';
  rate: string;
  currencyId: number | null;
}

interface Line {
  name: string;
  description?: string;
  quantity: string;
  unit?: string;
  rate: string;
}

/** Everything that would go on the next invoice, and which records it would use up. */
async function unbilled(actor: Actor, projectId: number, project: Project, includeExpenses: boolean) {
  const lines: Line[] = [];
  const timeIds: number[] = [];
  const expenseIds: number[] = [];

  if (project.type === 'fixed') {
    if (Number(project.rate) > 0) lines.push({ name: project.name, quantity: '1', rate: project.rate });
  } else {
    const tasks = await query<{ title: string; rate: string; seconds: number; ids: number[] }>(
      `SELECT t.title, t.hourly_rate::text AS rate, sum(EXTRACT(EPOCH FROM e.ended_at - e.started_at))::int AS seconds, array_agg(e.id) AS ids
       FROM time_entries e JOIN tasks t ON t.id = e.task_id
       WHERE t.project_id = $1 AND t.billable AND e.ended_at IS NOT NULL AND e.invoice_id IS NULL
       GROUP BY t.id ORDER BY t.id`,
      [projectId],
    );
    for (const task of tasks) {
      const hours = (Math.round(task.seconds / 36) / 100).toFixed(2);
      // Under 18 seconds rounds to nothing; it stays unbilled until there is more.
      if (Number(hours) === 0) continue;
      lines.push({ name: task.title, quantity: hours, unit: 'h', rate: project.type === 'task_hours' ? task.rate : project.rate });
      timeIds.push(...task.ids);
    }
  }

  if (includeExpenses && (can(actor, 'expenses', 'view') || can(actor, 'expenses', 'view_own'))) {
    const params: unknown[] = [projectId, project.currencyId, project.customerId];
    const expenses = await query<{ id: number; category: string; vendor: string; spentOn: string; amount: string }>(
      `SELECT e.id, k.name AS category, e.vendor, e.spent_on AS "spentOn", e.amount::text AS amount
       FROM expenses e JOIN expense_categories k ON k.id = e.category_id
       WHERE e.project_id = $1 AND e.currency_id = $2 AND e.customer_id = $3 AND e.billable AND e.invoice_id IS NULL
         AND ${visibleExpenses(actor, params)} ORDER BY e.spent_on, e.id`,
      params,
    );
    for (const expense of expenses) {
      lines.push({
        name: `${expense.category} expense`,
        description: [expense.vendor, expense.spentOn].filter(Boolean).join(', '),
        quantity: '1',
        rate: expense.amount,
      });
      expenseIds.push(expense.id);
    }
  }
  return { lines, timeIds, expenseIds };
}

export function projectBillingRoutes(app: FastifyInstance) {
  app.post('/:id/invoice', async (request, reply) => {
    const { actor, recordId } = await requireRecord(request, 'projects', 'read');
    if (!can(actor, 'invoices', 'create')) throw new HttpError(403, 'You cannot create invoices');
    const { includeExpenses } = z.strictObject({ includeExpenses: z.boolean().default(true) }).parse(request.body ?? {});
    const project = (await one<Project>(
      `SELECT name, customer_id AS "customerId", billing_type AS type, billing_rate::text AS rate, currency_id AS "currencyId"
       FROM projects WHERE id = $1`,
      [recordId],
    ))!;
    if (project.type === 'none') throw new HttpError(409, 'Choose how this project is billed first');
    if (!project.customerId) throw new HttpError(409, 'Link the project to a customer first');
    if (!project.currencyId) throw new HttpError(409, 'Choose the currency to bill in first');

    const found = await unbilled(actor, recordId, project, includeExpenses);
    if (found.lines.length === 0) throw new HttpError(409, 'There is nothing unbilled on this project');
    if (found.lines.length > 200) throw new HttpError(409, 'Too many lines for one invoice');

    const create = await draftInvoice(actor, {
      customerId: project.customerId,
      currencyId: project.currencyId,
      issueDate: await companyToday(),
      subject: project.name.slice(0, 200),
      lines: found.lines,
    });

    const invoiceId = await transaction(async (client) => {
      // One invoice at a time per project, so nothing is billed twice.
      await client.query('SELECT id FROM projects WHERE id = $1 FOR UPDATE', [recordId]);
      if (project.type === 'fixed') {
        const earlier = await client.query(`SELECT 1 FROM documents WHERE project_id = $1 AND kind = 'invoice' AND status <> 'cancelled'`, [recordId]);
        if (earlier.rowCount) throw new HttpError(409, 'The fixed price has already been invoiced');
      }
      const created = await create(client, actor.id);
      await client.query('UPDATE documents SET project_id = $2 WHERE id = $1', [created, recordId]);
      for (const [table, ids] of [['time_entries', found.timeIds], ['expenses', found.expenseIds]] as const) {
        const claimed = await client.query(`UPDATE ${table} SET invoice_id = $1 WHERE id = ANY($2) AND invoice_id IS NULL`, [created, ids]);
        if (claimed.rowCount !== ids.length) throw new HttpError(409, 'Something was billed meanwhile. Try again.');
      }
      return created;
    });
    await logActivity(actor.id, 'project.invoiced', `#${recordId} to #${invoiceId}`);
    return reply.code(201).send({ invoiceId });
  });
}
