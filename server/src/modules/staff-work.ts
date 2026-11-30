// Handing a deactivated person's open work to someone else. Administrators only: it decides who
// can see the records that move.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { one, transaction } from '../lib/db.js';
import { HttpError, logActivity, requireActor } from '../lib/http.js';
import { notify } from '../lib/notify.js';
import { id, paramId } from '../lib/records.js';

/** One person's place on a list of people (members, assignees, caretakers) passes to another. */
const swapMember = (table: string, key: string, condition: string) => ({
  count: `SELECT count(*)::int AS n FROM ${table} x WHERE x.staff_id = $1 ${condition}`,
  move: [
    `INSERT INTO ${table} (${key}, staff_id) SELECT x.${key}, $2 FROM ${table} x WHERE x.staff_id = $1 ${condition} ON CONFLICT DO NOTHING`,
    `DELETE FROM ${table} x WHERE x.staff_id = $1 ${condition}`,
  ],
});

const swapOwner = (table: string, column: string, condition: string) => ({
  count: `SELECT count(*)::int AS n FROM ${table} WHERE ${column} = $1 AND ${condition}`,
  move: [`UPDATE ${table} SET ${column} = $2 WHERE ${column} = $1 AND ${condition}`],
});

// Finished, closed, converted and lost things stay as history.
const WORK = {
  leads: swapOwner('leads', 'assigned_to', 'converted_at IS NULL AND NOT lost AND NOT junk'),
  customers: swapMember('customer_admins', 'customer_id', ''),
  tasks: swapMember('task_assignees', 'task_id', "AND x.task_id IN (SELECT id FROM tasks WHERE status <> 'complete')"),
  projects: swapMember('project_members', 'project_id', "AND x.project_id IN (SELECT id FROM projects WHERE status NOT IN ('finished', 'cancelled'))"),
  tickets: swapOwner('tickets', 'assigned_to', 'status_id IN (SELECT id FROM ticket_statuses WHERE NOT is_closed)'),
  opportunities: swapOwner('opportunities', 'owner_id', "stage NOT IN ('won', 'lost')"),
  submissions: swapOwner('submissions', 'owner_id', "stage NOT IN ('joined', 'rejected', 'withdrawn')"),
  purchaseOrders: swapOwner('purchase_orders', 'owner_id', "status = 'open'"),
  reminders: swapOwner('reminders', 'staff_id', 'dismissed_at IS NULL'),
};

async function requireLeaver(request: FastifyRequest) {
  const actor = requireActor(request);
  if (!actor.isAdmin) throw new HttpError(403, 'Only an administrator can hand over a person’s work');
  const person = await one<{ id: number; active: boolean; email: string }>('SELECT id, active, email FROM staff WHERE id = $1', [paramId(request)]);
  if (!person) throw new HttpError(404, 'Staff member not found');
  return { actor, person };
}

const counts = async (client: pg.PoolClient, staffId: number) => {
  const result: Record<string, number> = {};
  for (const [name, work] of Object.entries(WORK)) result[name] = (await client.query(work.count, [staffId])).rows[0].n;
  return result;
};

export async function staffWorkRoutes(app: FastifyInstance) {
  app.get('/:id/open-work', async (request) => {
    const { person } = await requireLeaver(request);
    return transaction((client) => counts(client, person.id));
  });

  app.post('/:id/reassign', async (request) => {
    const { actor, person } = await requireLeaver(request);
    const { toId } = z.strictObject({ toId: id }).parse(request.body);
    if (person.active) throw new HttpError(409, 'Deactivate this person first');
    if (!(await one('SELECT 1 FROM staff WHERE id = $1 AND active', [toId]))) throw new HttpError(400, 'Choose an active member of staff');
    const moved = await transaction(async (client) => {
      const before = await counts(client, person.id);
      for (const work of Object.values(WORK)) {
        for (const [index, sql] of work.move.entries()) {
          // A trailing delete only needs the person leaving.
          await client.query(sql, work.move.length > 1 && index === 1 ? [person.id] : [person.id, toId]);
        }
      }
      return before;
    });
    const total = Object.values(moved).reduce((sum, value) => sum + value, 0);
    await logActivity(actor.id, 'staff.work_reassigned', `${person.email} to staff #${toId}: ${total} item(s)`);
    if (total) await notify([toId], `${total} open item(s) were handed over to you`, '/', { except: actor.id, email: true });
    return moved;
  });
}
