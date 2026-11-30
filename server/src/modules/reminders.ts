// Reminders attached to a record: list, add, change and remove them. A reminder is shown to the
// person it is for and whoever set it (an administrator sees all), and only while they can see
// the record it is about.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { one, query } from '../lib/db.js';
import { HttpError, requireActor, signedIn } from '../lib/http.js';
import type { Actor, Feature } from '../lib/permissions.js';
import { bind, canSee, id, paramId, queryId, staffName, text } from '../lib/records.js';
import { visible as visibleContracts } from './contracts.js';
import { visible as visibleExpenses } from './expenses.js';
import { visible as visibleDocuments } from './sales.js';

const DOCUMENT_PATHS: Record<string, string> = { proposal: 'proposals', estimate: 'estimates', invoice: 'invoices', credit_note: 'credit-notes' };

/** The page a reminder (aliased r) is about, as SQL. */
export const REMINDER_HREF = `COALESCE('/tasks/' || r.task_id, '/leads/' || r.lead_id, '/customers/' || r.customer_id, '/contracts/' || r.contract_id,
  (SELECT '/sales/' || CASE d.kind WHEN 'credit_note' THEN 'credit-notes' ELSE d.kind || 's' END || '/' || d.id FROM documents d WHERE d.id = r.document_id),
  CASE WHEN r.expense_id IS NOT NULL THEN '/expenses' WHEN r.opportunity_id IS NOT NULL THEN '/follow-ups' END, '/planner')`;

const KEYS = { taskId: 'task_id', leadId: 'lead_id', customerId: 'customer_id', documentId: 'document_id', expenseId: 'expense_id', contractId: 'contract_id' } as const;
type Key = keyof typeof KEYS;

async function canSeeLink(actor: Actor, key: Key, recordId: number) {
  if (key === 'taskId') return canSee(actor, 'tasks', recordId);
  if (key === 'leadId') return canSee(actor, 'leads', recordId);
  if (key === 'customerId') return canSee(actor, 'customers', recordId);
  const params: unknown[] = [recordId];
  try {
    if (key === 'contractId') return !!(await one(`SELECT 1 FROM contracts x WHERE x.id = $1 AND ${visibleContracts(actor, params)}`, params));
    if (key === 'expenseId') return !!(await one(`SELECT 1 FROM expenses e WHERE e.id = $1 AND ${visibleExpenses(actor, params)}`, params));
    const found = await one<{ kind: string }>('SELECT kind FROM documents WHERE id = $1', [recordId]);
    const feature = found && (DOCUMENT_PATHS[found.kind]?.replace('-', '_') as Feature | undefined);
    if (!feature) return false;
    return !!(await one(`SELECT 1 FROM documents d WHERE d.id = $1 AND ${visibleDocuments(actor, feature, params)}`, params));
  } catch (error) {
    // The visibility rules refuse with 403 when there is no permission at all.
    if (error instanceof HttpError && error.statusCode === 403) return false;
    throw error;
  }
}

async function requireLink(actor: Actor, key: Key, recordId: number) {
  if (!(await canSeeLink(actor, key, recordId))) throw new HttpError(404, 'Record not found');
}

const linkShape = {
  taskId: queryId.optional(),
  leadId: queryId.optional(),
  customerId: queryId.optional(),
  documentId: queryId.optional(),
  expenseId: queryId.optional(),
  contractId: queryId.optional(),
};

function oneLink(data: Partial<Record<Key, number>>) {
  const given = (Object.keys(KEYS) as Key[]).filter((key) => data[key] !== undefined);
  if (given.length !== 1) throw new HttpError(400, 'Say which one record the reminder is about');
  return [given[0], data[given[0]]!] as const;
}

async function list(actor: Actor, key: Key, recordId: number) {
  const params: unknown[] = [recordId];
  const mine = actor.isAdmin ? 'TRUE' : `(r.staff_id = ${bind(params, actor.id)} OR r.created_by = $2)`;
  return query(
    `SELECT r.id, r.text, r.remind_at AS "remindAt", r.staff_id AS "staffId", ${staffName('s')} AS person,
       r.dismissed_at IS NOT NULL AS done, r.remind_at <= now() AS due
     FROM reminders r JOIN staff s ON s.id = r.staff_id WHERE r.${KEYS[key]} = $1 AND ${mine}
     ORDER BY (r.dismissed_at IS NOT NULL), r.remind_at, r.id LIMIT 100`,
    params,
  );
}

/** A reminder the person may change: it is theirs or they set it (or they are an administrator). */
async function requireReminder(actor: Actor, reminderId: number) {
  const row = await one<Record<Key, number | null> & { staffId: number; createdBy: number | null; remindAt: Date }>(
    `SELECT staff_id AS "staffId", created_by AS "createdBy", remind_at AS "remindAt",
       ${(Object.keys(KEYS) as Key[]).map((key) => `${KEYS[key]} AS "${key}"`).join(', ')}
     FROM reminders WHERE id = $1 AND opportunity_id IS NULL`,
    [reminderId],
  );
  if (!row || (!actor.isAdmin && row.staffId !== actor.id && row.createdBy !== actor.id)) throw new HttpError(404, 'Reminder not found');
  const key = (Object.keys(KEYS) as Key[]).find((name) => row[name] !== null);
  if (key) await requireLink(actor, key, row[key]!);
  return row;
}

export async function reminderRoutes(app: FastifyInstance) {
  app.addHook('preHandler', signedIn);

  app.get('/', async (request) => {
    const actor = requireActor(request);
    const [key, recordId] = oneLink(z.object(linkShape).parse(request.query));
    await requireLink(actor, key, recordId);
    return list(actor, key, recordId);
  });

  app.get('/staff', () => query(`SELECT id, ${staffName('s')} AS name FROM staff s WHERE active ORDER BY name`));

  app.post('/', async (request, reply) => {
    const actor = requireActor(request);
    const data = z
      .strictObject({
        text: text(500).min(1),
        remindAt: z.iso.datetime(),
        staffId: id.optional(),
        taskId: id.optional(),
        leadId: id.optional(),
        customerId: id.optional(),
        documentId: id.optional(),
        expenseId: id.optional(),
        contractId: id.optional(),
      })
      .parse(request.body);
    const [key, recordId] = oneLink(data);
    await requireLink(actor, key, recordId);
    await query(`INSERT INTO reminders (staff_id, remind_at, text, created_by, ${KEYS[key]}) VALUES ($1, $2, $3, $4, $5)`, [
      data.staffId ?? actor.id,
      data.remindAt,
      data.text,
      actor.id,
      recordId,
    ]);
    return reply.code(201).send(await list(actor, key, recordId));
  });

  app.patch('/:id', async (request) => {
    const actor = requireActor(request);
    const reminderId = paramId(request);
    const data = z.strictObject({ text: text(500).min(1), remindAt: z.iso.datetime(), staffId: id }).partial().parse(request.body);
    const before = await requireReminder(actor, reminderId);
    const again =
      (data.remindAt !== undefined && Date.parse(data.remindAt) !== new Date(before.remindAt).getTime()) ||
      (data.staffId !== undefined && data.staffId !== before.staffId);
    await query(
      `UPDATE reminders SET text = COALESCE($2, text), remind_at = COALESCE($3, remind_at), staff_id = COALESCE($4, staff_id),
         dismissed_at = CASE WHEN $5 THEN NULL ELSE dismissed_at END WHERE id = $1`,
      [reminderId, data.text ?? null, data.remindAt ?? null, data.staffId ?? null, again],
    );
    // A moved reminder has to be able to announce itself again.
    if (again) {
      await query('UPDATE notifications SET dedupe_key = NULL WHERE dedupe_key = $1', [`reminder:${reminderId}`]);
      await query('UPDATE email_queue SET dedupe_key = NULL WHERE dedupe_key = $1', [`reminder:${reminderId}`]);
    }
    return { ok: true };
  });

  app.delete('/:id', async (request) => {
    const actor = requireActor(request);
    const reminderId = paramId(request);
    await requireReminder(actor, reminderId);
    await query('DELETE FROM reminders WHERE id = $1', [reminderId]);
    return { ok: true };
  });
}
