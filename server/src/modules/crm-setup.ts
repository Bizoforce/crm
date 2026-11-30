import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { pool, query } from '../lib/db.js';
import { allow, HttpError, logActivity, requireActor } from '../lib/http.js';
import { can } from '../lib/permissions.js';
import { id, insertRow, paramId, staffName, text, updateRow } from '../lib/records.js';

const name = text(80).min(1);
const position = z.number().int().min(0).max(10_000);

const fieldShape = {
  label: name,
  options: z.array(text(100).min(1)).max(50),
  required: z.boolean(),
  active: z.boolean(),
  position,
};

// Each list that can be managed: its table, columns, and what may be sent.
const LISTS = {
  groups: {
    table: 'customer_groups',
    columns: { name: 'name' },
    create: z.strictObject({ name }),
    update: z.strictObject({ name }),
  },
  sources: {
    table: 'lead_sources',
    columns: { name: 'name' },
    create: z.strictObject({ name }),
    update: z.strictObject({ name }),
  },
  statuses: {
    table: 'lead_statuses',
    columns: { name: 'name', color: 'color', position: 'position' },
    create: z.strictObject({ name, color: z.string().regex(/^#[0-9a-f]{6}$/i), position }).partial().required({ name: true }),
    update: z.strictObject({ name, color: z.string().regex(/^#[0-9a-f]{6}$/i), position }).partial(),
  },
  fields: {
    table: 'custom_fields',
    columns: { entity: 'entity', label: 'label', type: 'type', options: 'options', required: 'required', active: 'active', position: 'position' },
    create: z
      .strictObject({
        entity: z.enum(['customer', 'contact', 'lead', 'project', 'task', 'ticket']),
        type: z.enum(['text', 'textarea', 'number', 'date', 'select', 'checkbox']),
        ...fieldShape,
      })
      .partial()
      .required({ entity: true, type: true, label: true })
      .refine((field) => field.type !== 'select' || (field.options?.length ?? 0) > 0, 'A select field needs options')
      .refine((field) => !field.required || !['project', 'task', 'ticket'].includes(field.entity!), 'Project, task and ticket fields cannot be required'),
    // Entity and type are fixed once values exist.
    update: z.strictObject(fieldShape).partial(),
  },
} as const;

function listFor(key: string) {
  if (!Object.hasOwn(LISTS, key)) throw new HttpError(404, 'Unknown list');
  return LISTS[key as keyof typeof LISTS];
}

// node-postgres would send a JavaScript array as a PostgreSQL array; the column is JSON.
const forStorage = (data: Record<string, unknown>) =>
  data.options === undefined ? data : { ...data, options: JSON.stringify(data.options) };

export async function crmSetupRoutes(app: FastifyInstance) {
  /** Choices needed by customer and lead screens. */
  app.get('/lookups', async (request) => {
    const actor = requireActor(request);
    const allowed =
      (['customers', 'leads'] as const).some((kind) => ['view', 'view_own', 'create'].some((action) => can(actor, kind, action as 'view'))) ||
      can(actor, 'crm_setup', 'edit');
    if (!allowed) throw new HttpError(403, 'You do not have permission for this');
    const [staff, groups, statuses, sources, fields, tags] = await Promise.all([
      query(`SELECT id, ${staffName('s')} AS name FROM staff s WHERE active ORDER BY name`),
      query('SELECT id, name FROM customer_groups ORDER BY name'),
      query('SELECT id, name, color, position FROM lead_statuses ORDER BY position, id'),
      query('SELECT id, name FROM lead_sources ORDER BY name'),
      query('SELECT id, entity, label, type, options, required, active, position FROM custom_fields ORDER BY entity, position, id'),
      query('SELECT name FROM tags ORDER BY name'),
    ]);
    return { staff, groups, statuses, sources, fields, tags: tags.map((row) => row.name) };
  });

  app.post('/setup/:list', { preHandler: allow('crm_setup', 'edit') }, async (request, reply) => {
    const list = listFor((request.params as { list: string }).list);
    const data = list.create.parse(request.body) as Record<string, unknown>;
    const rowId = await insertRow(pool, list.table, list.columns, forStorage(data));
    await logActivity(requireActor(request).id, `setup.${list.table}.created`, String(data.name ?? data.label));
    return reply.code(201).send({ id: rowId });
  });

  app.patch('/setup/:list/:id', { preHandler: allow('crm_setup', 'edit') }, async (request) => {
    const list = listFor((request.params as { list: string }).list);
    const rowId = id.parse(paramId(request));
    const changes = list.update.parse(request.body) as Record<string, unknown>;
    if (list.table === 'custom_fields' && changes.required) {
      const [field] = await query<{ entity: string }>('SELECT entity FROM custom_fields WHERE id = $1', [rowId]);
      if (['project', 'task', 'ticket'].includes(field?.entity)) throw new HttpError(400, 'Project, task and ticket fields cannot be required');
    }
    await updateRow(pool, list.table, list.columns, rowId, forStorage(changes));
    await logActivity(requireActor(request).id, `setup.${list.table}.updated`, String(rowId));
    return { ok: true };
  });

  app.delete('/setup/:list/:id', { preHandler: allow('crm_setup', 'edit') }, async (request) => {
    const key = (request.params as { list: string }).list;
    const list = listFor(key);
    // Deleting a custom field would orphan stored values; switch it off instead.
    if (key === 'fields') throw new HttpError(400, 'Turn the field off instead of deleting it');
    const rowId = paramId(request);
    // A status or source that leads still use is refused by the database.
    await query(`DELETE FROM ${list.table} WHERE id = $1`, [rowId]);
    await logActivity(requireActor(request).id, `setup.${list.table}.deleted`, String(rowId));
    return { ok: true };
  });
}
