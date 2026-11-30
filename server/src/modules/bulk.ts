// One action on many leads or tasks at once. Records the person may not see are skipped,
// and the reply says how many were actually changed.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { one, query, transaction } from '../lib/db.js';
import { HttpError, logActivity, requireActor } from '../lib/http.js';
import { can, type Action } from '../lib/permissions.js';
import { bind, id, visibleSql } from '../lib/records.js';
import { deleteWithFiles } from './attachments.js';
import { removeUpload } from './files.js';
import { visible as visibleExpenses } from './expenses.js';
import { visible as visibleTickets } from './tickets.js';
import { TASK_STATUSES, tellTaskStatus } from './tasks.js';
import { notify } from '../lib/notify.js';

const ids = z.array(id).min(1).max(200);

async function allowedIds(request: FastifyRequest, kind: 'leads' | 'tasks' | 'customers', action: Action, wanted: number[]) {
  const actor = requireActor(request);
  if (!can(actor, kind, action)) throw new HttpError(403, 'You do not have permission for this');
  const params: unknown[] = [];
  const where = visibleSql(actor, kind, 'r', params);
  const rows = await query<{ id: number }>(`SELECT r.id FROM ${kind} r WHERE ${where} AND r.id = ANY(${bind(params, wanted)})`, params);
  return { actor, found: rows.map((row) => row.id) };
}

export async function bulkRoutes(app: FastifyInstance) {
  app.post('/leads', async (request) => {
    const body = z
      .discriminatedUnion('action', [
        z.strictObject({ action: z.literal('assign'), ids, assignedTo: id.nullable() }),
        z.strictObject({ action: z.literal('status'), ids, statusId: id }),
        z.strictObject({ action: z.literal('delete'), ids }),
      ])
      .parse(request.body);
    const { actor, found } = await allowedIds(request, 'leads', body.action === 'delete' ? 'delete' : 'edit', body.ids);
    let changed = 0;

    if (body.action === 'delete') {
      for (const leadId of found) {
        await deleteWithFiles('leads', leadId, () => query('DELETE FROM leads WHERE id = $1', [leadId]));
        changed++;
      }
    } else {
      const status = body.action === 'status' ? await one<{ name: string }>('SELECT name FROM lead_statuses WHERE id = $1', [body.statusId]) : null;
      if (body.action === 'status' && !status) throw new HttpError(400, 'Unknown status');
      const column = body.action === 'assign' ? 'assigned_to' : 'status_id';
      const value = body.action === 'assign' ? body.assignedTo : body.statusId;
      await transaction(async (client) => {
        // Converted leads are history and are left alone.
        const updated = await client.query<{ id: number }>(
          `UPDATE leads SET ${column} = $2, updated_at = now()
           WHERE id = ANY($1) AND converted_at IS NULL AND ${column} IS DISTINCT FROM $2 RETURNING id`,
          [found, value],
        );
        for (const row of updated.rows) {
          await client.query('INSERT INTO lead_events (lead_id, staff_id, detail) VALUES ($1, $2, $3)', [
            row.id,
            actor.id,
            body.action === 'assign' ? 'Assignee changed' : `Status: ${status!.name}`,
          ]);
        }
        changed = updated.rowCount ?? 0;
      });
      if (body.action === 'assign' && changed > 0) {
        await notify([body.assignedTo], `${changed} lead(s) were assigned to you`, '/leads', { except: actor.id, email: true });
      }
    }
    await logActivity(actor.id, `lead.bulk_${body.action}`, `${changed} leads`);
    return { changed };
  });

  app.post('/customers', async (request) => {
    const body = z
      .discriminatedUnion('action', [
        z.strictObject({ action: z.literal('active'), ids, active: z.boolean() }),
        z.strictObject({ action: z.literal('group'), ids, groupId: id }),
        z.strictObject({ action: z.literal('delete'), ids }),
      ])
      .parse(request.body);
    const { actor, found } = await allowedIds(request, 'customers', body.action === 'delete' ? 'delete' : 'edit', body.ids);
    let changed = 0;
    let kept = 0;
    if (body.action === 'delete') {
      for (const customerId of found) {
        try {
          await deleteWithFiles('customers', customerId, () => query('DELETE FROM customers WHERE id = $1', [customerId]));
          changed++;
        } catch (error) {
          // 23503: invoices, contracts or similar still belong to this customer.
          if ((error as { code?: string }).code !== '23503') throw error;
          kept++;
        }
      }
    } else if (body.action === 'active') {
      await query('UPDATE customers SET active = $2, updated_at = now() WHERE id = ANY($1)', [found, body.active]);
      changed = found.length;
    } else {
      if (!(await one('SELECT 1 FROM customer_groups WHERE id = $1', [body.groupId]))) throw new HttpError(400, 'Unknown group');
      for (const customerId of found) {
        await query('INSERT INTO customer_group_members (customer_id, group_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [customerId, body.groupId]);
      }
      changed = found.length;
    }
    await logActivity(actor.id, `customer.bulk_${body.action}`, `${changed} customers`);
    return { changed, kept };
  });

  app.post('/tickets', async (request) => {
    const body = z
      .discriminatedUnion('action', [
        z.strictObject({ action: z.literal('status'), ids, statusId: id }),
        z.strictObject({ action: z.literal('priority'), ids, priority: z.number().int().min(1).max(4) }),
        z.strictObject({ action: z.literal('assign'), ids, assignedTo: id.nullable() }),
        z.strictObject({ action: z.literal('department'), ids, departmentId: id }),
        z.strictObject({ action: z.literal('delete'), ids }),
      ])
      .parse(request.body);
    const actor = requireActor(request);
    if (!can(actor, 'tickets', body.action === 'delete' ? 'delete' : 'edit')) throw new HttpError(403, 'You do not have permission for this');
    const params: unknown[] = [];
    const where = visibleTickets(actor, params);
    const found = (await query<{ id: number }>(`SELECT t.id FROM tickets t WHERE ${where} AND t.id = ANY(${bind(params, body.ids)})`, params)).map(
      (row) => row.id,
    );
    let changed = found.length;

    if (body.action === 'delete') {
      const files = await query<{ storedName: string }>(
        'SELECT f.stored_name AS "storedName" FROM ticket_files f JOIN ticket_replies r ON r.id = f.reply_id WHERE r.ticket_id = ANY($1)',
        [found],
      );
      await query('DELETE FROM tickets WHERE id = ANY($1)', [found]);
      await Promise.all(files.map((file) => removeUpload(file.storedName)));
    } else {
      const [column, value] =
        body.action === 'status'
          ? (['status_id', body.statusId] as const)
          : body.action === 'priority'
            ? (['priority', body.priority] as const)
            : body.action === 'assign'
              ? (['assigned_to', body.assignedTo] as const)
              : (['department_id', body.departmentId] as const);
      const updated = await query(
        `UPDATE tickets SET ${column} = $2, updated_at = now() WHERE id = ANY($1) AND ${column} IS DISTINCT FROM $2 RETURNING id`,
        [found, value],
      );
      changed = updated.length;
      if (body.action === 'assign' && changed) {
        await notify([body.assignedTo], `${changed} ticket(s) were assigned to you`, '/tickets', { except: actor.id, email: true });
      }
    }
    await logActivity(actor.id, `ticket.bulk_${body.action}`, `${changed} tickets`);
    return { changed };
  });

  /** Expenses already on an invoice are never touched. */
  app.post('/expenses', async (request) => {
    const body = z
      .discriminatedUnion('action', [
        z.strictObject({ action: z.literal('category'), ids, categoryId: id }),
        z.strictObject({ action: z.literal('delete'), ids }),
      ])
      .parse(request.body);
    const actor = requireActor(request);
    if (!can(actor, 'expenses', body.action === 'delete' ? 'delete' : 'edit')) throw new HttpError(403, 'You do not have permission for this');
    const params: unknown[] = [];
    const where = visibleExpenses(actor, params);
    const found = (
      await query<{ id: number }>(`SELECT e.id FROM expenses e WHERE ${where} AND e.invoice_id IS NULL AND e.id = ANY(${bind(params, body.ids)})`, params)
    ).map((row) => row.id);

    if (body.action === 'delete') {
      const removed = await query<{ receipt: string | null }>(
        'DELETE FROM expenses WHERE id = ANY($1) AND invoice_id IS NULL RETURNING receipt_stored AS receipt',
        [found],
      );
      await Promise.all(removed.filter((row) => row.receipt).map((row) => removeUpload(row.receipt!)));
    } else {
      if (!(await one('SELECT 1 FROM expense_categories WHERE id = $1', [body.categoryId]))) throw new HttpError(400, 'Unknown category');
      await query('UPDATE expenses SET category_id = $2 WHERE id = ANY($1) AND invoice_id IS NULL', [found, body.categoryId]);
    }
    await logActivity(actor.id, `expense.bulk_${body.action}`, `${found.length} expenses`);
    return { changed: found.length, kept: body.ids.length - found.length };
  });

  app.post('/tasks', async (request) => {
    const body = z
      .discriminatedUnion('action', [
        z.strictObject({ action: z.literal('status'), ids, status: z.enum(TASK_STATUSES) }),
        z.strictObject({ action: z.literal('priority'), ids, priority: z.number().int().min(1).max(4) }),
        // Adds one person to each task; those already on them stay.
        z.strictObject({ action: z.literal('assign'), ids, staffId: id }),
        z.strictObject({ action: z.literal('delete'), ids }),
      ])
      .parse(request.body);
    const { actor, found } = await allowedIds(request, 'tasks', body.action === 'delete' ? 'delete' : 'edit', body.ids);

    if (body.action === 'delete') {
      for (const taskId of found) await deleteWithFiles('tasks', taskId, () => query('DELETE FROM tasks WHERE id = $1', [taskId]));
    } else if (body.action === 'assign') {
      if (!(await one('SELECT 1 FROM staff WHERE id = $1 AND active', [body.staffId]))) throw new HttpError(400, 'That person cannot be chosen');
      const added = await query(
        `INSERT INTO task_assignees (task_id, staff_id) SELECT t.id, $2 FROM tasks t WHERE t.id = ANY($1) ON CONFLICT DO NOTHING RETURNING task_id`,
        [found, body.staffId],
      );
      if (added.length) await notify([body.staffId], `${added.length} task(s) were assigned to you`, '/tasks', { except: actor.id, email: true });
    } else if (body.action === 'priority') {
      await query('UPDATE tasks SET priority = $2, updated_at = now() WHERE id = ANY($1)', [found, body.priority]);
    } else {
      const changing = await query<{ id: number; title: string }>('SELECT id, title FROM tasks WHERE id = ANY($1) AND status <> $2', [found, body.status]);
      await transaction(async (client) => {
        await client.query(
          `UPDATE tasks SET status = $2, completed_at = CASE WHEN $2 = 'complete' THEN COALESCE(completed_at, now()) END, updated_at = now()
           WHERE id = ANY($1)`,
          [found, body.status],
        );
        // Nothing should keep counting against a finished task.
        if (body.status === 'complete') {
          await client.query('UPDATE time_entries SET ended_at = now() WHERE task_id = ANY($1) AND ended_at IS NULL', [found]);
        }
      });
      for (const task of changing) await tellTaskStatus(task.id, task.title, body.status, actor.id);
    }
    await logActivity(actor.id, `task.bulk_${body.action}`, `${found.length} tasks`);
    return { changed: found.length };
  });
}
