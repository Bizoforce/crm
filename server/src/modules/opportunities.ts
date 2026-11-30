// Possible business with an existing client. "View own" means the ones a person owns or added.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { one, query, transaction } from '../lib/db.js';
import { allow, HttpError, logActivity, requireActor, signedIn } from '../lib/http.js';
import { can, type Action, type Actor } from '../lib/permissions.js';
import { bind, canSee, id, insertRow, likeTerm, page, PAGE_SIZE, paramId, queryId, staffName, text, updateRow, visibleSql } from '../lib/records.js';

export const STAGES = ['open', 'qualified', 'proposal', 'won', 'lost'] as const;

const COLUMNS = {
  customerId: 'customer_id',
  title: 'title',
  stage: 'stage',
  value: 'value',
  currencyId: 'currency_id',
  positions: 'positions',
  location: 'location',
  minExperience: 'min_experience',
  skills: 'skills',
  expectedClose: 'expected_close',
  ownerId: 'owner_id',
  notes: 'notes',
  createdBy: 'created_by',
};
const shape = z
  .strictObject({
    customerId: id,
    title: text().min(1),
    stage: z.enum(STAGES).default('open'),
    value: z.union([z.string().regex(/^\d{1,13}(\.\d{1,2})?$/, 'Enter an amount such as 1500 or 1500.50'), z.literal('')]).transform((v) => v || null).default(null),
    currencyId: id.nullable().default(null),
    positions: z.number().int().min(1).max(10_000).nullable().default(null),
    skills: text(500).default(''),
    location: text(100).default(''),
    minExperience: z.number().min(0).max(70).nullable().default(null),
    expectedClose: z.union([z.iso.date(), z.literal('')]).transform((v) => v || null).default(null),
    ownerId: id.nullable().optional(),
    notes: text(5000).default(''),
  })
  .refine((data) => !data.value || !!data.currencyId, 'Choose the currency of the value');

const select = `SELECT o.id, o.customer_id AS "customerId", k.company AS customer, o.title, o.stage, o.value::text AS value, o.currency_id AS "currencyId",
  c.code AS currency, o.positions, o.skills, o.location, o.min_experience::float AS "minExperience",
  (SELECT count(*)::int FROM submissions x WHERE x.opportunity_id = o.id AND x.stage NOT IN ('rejected', 'withdrawn')) AS candidates,
  (SELECT count(*)::int FROM submissions x WHERE x.opportunity_id = o.id AND x.stage = 'joined') AS joined,
  o.expected_close AS "expectedClose", o.owner_id AS "ownerId", ${staffName('s')} AS owner, o.notes,
  (SELECT min(r.remind_at) FROM reminders r WHERE r.opportunity_id = o.id AND r.dismissed_at IS NULL) AS "nextFollowUp"
  FROM opportunities o JOIN customers k ON k.id = o.customer_id LEFT JOIN currencies c ON c.id = o.currency_id LEFT JOIN staff s ON s.id = o.owner_id`;

export function visibleOpportunities(actor: Actor, params: unknown[]) {
  if (can(actor, 'opportunities', 'view')) return 'TRUE';
  if (!can(actor, 'opportunities', 'view_own')) throw new HttpError(403, 'You do not have permission for this');
  const me = bind(params, actor.id);
  return `(o.owner_id = ${me} OR o.created_by = ${me})`;
}

/** Hidden ones look missing. */
export async function seenOpportunity(actor: Actor, recordId: number) {
  const params: unknown[] = [recordId];
  const row = await one<{ id: number; title: string; customerId: number }>(
    `SELECT o.id, o.title, o.customer_id AS "customerId" FROM opportunities o WHERE o.id = $1 AND ${visibleOpportunities(actor, params)}`,
    params,
  );
  if (!row) throw new HttpError(404, 'Opportunity not found');
  return row;
}

async function mine(request: FastifyRequest, action: Action) {
  const actor = requireActor(request);
  if (!can(actor, 'opportunities', action)) throw new HttpError(403, 'You do not have permission for this');
  return { actor, record: await seenOpportunity(actor, paramId(request)) };
}

async function checkCustomer(actor: Actor, customerId: number, current?: number) {
  if (customerId !== current && !(await canSee(actor, 'customers', customerId))) throw new HttpError(400, 'You cannot use that client');
}

export async function opportunityRoutes(app: FastifyInstance) {
  app.addHook('preHandler', signedIn);

  app.get('/lookups', async (request) => {
    const actor = requireActor(request);
    const params: unknown[] = [];
    visibleOpportunities(actor, []); // refuses people with no access at all
    const customers =
      can(actor, 'customers', 'view') || can(actor, 'customers', 'view_own')
        ? await query(`SELECT r.id, r.company AS name FROM customers r WHERE ${visibleSql(actor, 'customers', 'r', params)} ORDER BY lower(r.company) LIMIT 2000`, params)
        : [];
    return {
      customers,
      staff: await query(`SELECT id, ${staffName('s')} AS name FROM staff s WHERE active ORDER BY name`),
      currencies: await query('SELECT id, code AS name FROM currencies ORDER BY id'),
    };
  });

  app.get('/', async (request) => {
    const actor = requireActor(request);
    const filters = z
      .object({ search: text().optional(), stage: z.enum([...STAGES, 'current', 'all']).default('current'), customer: queryId.optional(), page })
      .parse(request.query);
    const params: unknown[] = [];
    const where = [visibleOpportunities(actor, params)];
    if (filters.stage === 'current') where.push(`o.stage NOT IN ('won', 'lost')`);
    else if (filters.stage !== 'all') where.push(`o.stage = ${bind(params, filters.stage)}`);
    if (filters.customer) where.push(`o.customer_id = ${bind(params, filters.customer)}`);
    if (filters.search) {
      const term = bind(params, likeTerm(filters.search));
      where.push(`(o.title ILIKE ${term} OR k.company ILIKE ${term} OR o.skills ILIKE ${term})`);
    }
    const condition = where.join(' AND ');
    const total = (
      await one<{ total: number }>(`SELECT count(*)::int AS total FROM opportunities o JOIN customers k ON k.id = o.customer_id WHERE ${condition}`, params)
    )!.total;
    const items = await query(`${select} WHERE ${condition} ORDER BY o.updated_at DESC, o.id DESC LIMIT ${PAGE_SIZE} OFFSET ${bind(params, (filters.page - 1) * PAGE_SIZE)}`, params);
    return { total, page: filters.page, items };
  });

  app.get('/:id', async (request) => {
    const record = await seenOpportunity(requireActor(request), paramId(request));
    return one(`${select} WHERE o.id = $1`, [record.id]);
  });

  app.post('/', { preHandler: allow('opportunities', 'create') }, async (request, reply) => {
    const actor = requireActor(request);
    const data = shape.parse(request.body);
    await checkCustomer(actor, data.customerId);
    const rowId = await transaction((client) =>
      insertRow(client, 'opportunities', COLUMNS, { ...data, ownerId: data.ownerId === undefined ? actor.id : data.ownerId, createdBy: actor.id }),
    );
    await logActivity(actor.id, 'opportunity.created', data.title);
    return reply.code(201).send({ id: rowId });
  });

  app.put('/:id', async (request) => {
    const { actor, record } = await mine(request, 'edit');
    const data = shape.parse(request.body);
    await checkCustomer(actor, data.customerId, record.customerId);
    await transaction(async (client) => {
      // Candidates, rates and history would otherwise move to another client.
      await client.query('SELECT 1 FROM opportunities WHERE id = $1 FOR UPDATE', [record.id]);
      if (data.customerId !== record.customerId && (await client.query('SELECT 1 FROM submissions WHERE opportunity_id = $1', [record.id])).rowCount) {
        throw new HttpError(409, 'Candidates have been put forward, so the client cannot change. Add a new requirement.');
      }
      await updateRow(client, 'opportunities', COLUMNS, record.id, data);
      await client.query('UPDATE opportunities SET updated_at = now() WHERE id = $1', [record.id]);
    });
    await logActivity(actor.id, 'opportunity.updated', `${data.title} (${data.stage})`);
    return { id: record.id };
  });

  app.delete('/:id', async (request) => {
    const { actor, record } = await mine(request, 'delete');
    await query('DELETE FROM opportunities WHERE id = $1', [record.id]);
    await logActivity(actor.id, 'opportunity.deleted', record.title);
    return { ok: true };
  });
}
