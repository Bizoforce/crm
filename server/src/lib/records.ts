// Shared by customers and leads: who may see a record, safe inserts and updates,
// custom fields, tags and notes.
import type { FastifyRequest } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { one, query } from './db.js';
import { HttpError, requireActor } from './http.js';
import { can, type Action, type Actor } from './permissions.js';
import { pngWithin } from './guard.js';

export type Kind = 'customers' | 'leads' | 'projects' | 'tasks';
const singular = { customers: 'customer', leads: 'lead', projects: 'project', tasks: 'task' } as const;

export const text = (max = 200) => z.string().trim().max(max);
export const email = z.union([z.literal(''), z.email()]);
export const id = z.number().int().positive().max(2_147_483_647);
export const queryId = z.coerce.number().int().positive().max(2_147_483_647);
export const page = z.coerce.number().int().positive().max(100_000).default(1);
export const PAGE_SIZE = 50;

export const likeTerm = (value: string) => `%${value.replace(/[\\%_]/g, '\\$&')}%`;

export const paramId = (request: FastifyRequest, name = 'id') => queryId.parse((request.params as Record<string, string>)[name]);

/** Adds a value to `params` and returns its placeholder. */
export const bind = (params: unknown[], value: unknown) => `$${params.push(value)}`;

/** SQL condition limiting rows to what the actor may see. */
export function visibleSql(actor: Actor, kind: Kind, alias: string, params: unknown[]) {
  if (can(actor, kind, 'view')) return 'TRUE';
  if (!can(actor, kind, 'view_own')) throw new HttpError(403, 'You do not have permission for this');
  const me = bind(params, actor.id);
  const member = (table: string, column: string, value = `${alias}.id`) =>
    `EXISTS (SELECT 1 FROM ${table} m WHERE m.${column} = ${value} AND m.staff_id = ${me})`;
  const own = {
    leads: [`${alias}.assigned_to = ${me}`],
    customers: [member('customer_admins', 'customer_id')],
    projects: [member('project_members', 'project_id')],
    tasks: [member('task_assignees', 'task_id'), member('task_followers', 'task_id'), member('project_members', 'project_id', `${alias}.project_id`)],
  }[kind];
  return `(${[`${alias}.created_by = ${me}`, ...own].join(' OR ')})`;
}

/** Whether the actor may see one record. Never throws for missing permission. */
export async function canSee(actor: Actor, kind: Kind, recordId: number) {
  if (!can(actor, kind, 'view') && !can(actor, kind, 'view_own')) return false;
  const params: unknown[] = [recordId];
  return !!(await one(`SELECT id FROM ${kind} r WHERE r.id = $1 AND ${visibleSql(actor, kind, 'r', params)}`, params));
}

/** Checks the action, then that this record is visible. Hidden records look missing. */
export async function requireRecord(request: FastifyRequest, kind: Kind, action: Action | 'read') {
  const actor = requireActor(request);
  if (action !== 'read' && !can(actor, kind, action)) throw new HttpError(403, 'You do not have permission for this');
  const recordId = paramId(request);
  const params: unknown[] = [recordId];
  const found = await one(`SELECT id FROM ${kind} r WHERE r.id = $1 AND ${visibleSql(actor, kind, 'r', params)}`, params);
  if (!found) throw new HttpError(404, `${singular[kind][0].toUpperCase()}${singular[kind].slice(1)} not found`);
  return { actor, recordId };
}

type Columns = Record<string, string>;
const picked = (columns: Columns, data: Record<string, unknown>) =>
  Object.entries(columns)
    .filter(([key]) => data[key] !== undefined)
    .map(([key, column]) => ({ column, value: data[key] }));

// Table and column names come only from constants in the code, never from a request.
export async function insertRow(client: pg.PoolClient | pg.Pool, table: string, columns: Columns, data: Record<string, unknown>) {
  const items = picked(columns, data);
  const result = await client.query<{ id: number }>(
    `INSERT INTO ${table} (${items.map((item) => item.column).join(', ')})
     VALUES (${items.map((_, index) => `$${index + 1}`).join(', ')}) RETURNING id`,
    items.map((item) => item.value),
  );
  return result.rows[0].id;
}

export async function updateRow(client: pg.PoolClient | pg.Pool, table: string, columns: Columns, rowId: number, data: Record<string, unknown>) {
  const items = picked(columns, data);
  const sets = items.map((item, index) => `${item.column} = $${index + 2}`);
  if (['customers', 'leads', 'projects', 'tasks', 'tickets'].includes(table)) sets.push('updated_at = now()');
  if (sets.length === 0) return;
  await client.query(`UPDATE ${table} SET ${sets.join(', ')} WHERE id = $1`, [rowId, ...items.map((item) => item.value)]);
}

interface CustomField {
  id: number;
  label: string;
  type: 'text' | 'textarea' | 'number' | 'date' | 'select' | 'checkbox';
  options: string[];
  required: boolean;
}

export const customInput = z.record(z.string(), z.union([z.string().max(5000), z.boolean()])).optional();

/** Returns the values to store: the old ones with the new ones applied and checked. */
export async function checkCustom(
  entity: 'customer' | 'contact' | 'lead' | 'project' | 'task' | 'ticket',
  input: Record<string, string | boolean> | undefined,
  existing: Record<string, unknown> = {},
) {
  const fields = await query<CustomField>('SELECT id, label, type, options, required FROM custom_fields WHERE entity = $1 AND active', [entity]);
  const known = new Set(fields.map((field) => String(field.id)));
  if (Object.keys(input ?? {}).some((key) => !known.has(key))) throw new HttpError(400, 'Unknown custom field');

  const values: Record<string, unknown> = { ...existing };
  for (const field of fields) {
    const key = String(field.id);
    const value = input?.[key];
    if (value !== undefined) {
      const fail = () => new HttpError(400, `${field.label}: that value is not valid`);
      if (field.type === 'checkbox') {
        if (typeof value !== 'boolean') throw fail();
        values[key] = value;
      } else {
        if (typeof value !== 'string') throw fail();
        const trimmed = value.trim();
        if (trimmed === '') delete values[key];
        else {
          if (field.type === 'number' && !Number.isFinite(Number(trimmed))) throw fail();
          if (field.type === 'date' && !z.iso.date().safeParse(trimmed).success) throw fail();
          if (field.type === 'select' && !field.options.includes(trimmed)) throw fail();
          if (field.type !== 'textarea' && trimmed.length > 500) throw fail();
          values[key] = trimmed;
        }
      }
    }
    const missing = field.type === 'checkbox' ? values[key] !== true : values[key] === undefined;
    if (field.required && missing) throw new HttpError(400, `${field.label} is required`);
  }
  return values;
}

/** A drawn signature: only a PNG data URL, of bounded size. Empty means none was drawn. */
export const signatureInput = z
  .union([
    z.literal(''),
    z
      .string()
      .max(200_000)
      .regex(/^data:image\/png;base64,[A-Za-z0-9+/=]+$/)
      .refine((value) => pngWithin(Buffer.from(value.slice(value.indexOf(',') + 1), 'base64'), 1200, 600), 'That signature image is not usable'),
  ])
  .optional();

export const tagsInput = z.array(text(40).min(1)).max(20).optional();

export async function setTags(client: pg.PoolClient, kind: Kind, recordId: number, names: string[] | undefined) {
  if (names === undefined) return;
  const table = `${singular[kind]}_tags`;
  const column = `${singular[kind]}_id`;
  await client.query(`DELETE FROM ${table} WHERE ${column} = $1`, [recordId]);
  for (const name of new Set(names.map((value) => value.toLowerCase()))) {
    const tag = await client.query<{ id: number }>(
      'INSERT INTO tags (name) VALUES ($1) ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name RETURNING id',
      [name],
    );
    await client.query(`INSERT INTO ${table} (${column}, tag_id) VALUES ($1, $2)`, [recordId, tag.rows[0].id]);
  }
}

export const tagsSql = (kind: Kind, alias: string) =>
  `COALESCE((SELECT json_agg(t.name ORDER BY t.name) FROM ${singular[kind]}_tags x JOIN tags t ON t.id = x.tag_id
     WHERE x.${singular[kind]}_id = ${alias}.id), '[]')`;

export const staffName = (alias: string) => `NULLIF(concat_ws(' ', ${alias}.first_name, ${alias}.last_name), '')`;

export const listNotes = (kind: Kind, recordId: number) =>
  query(
    `SELECT n.id, n.body, n.created_at AS "createdAt", n.created_by AS "createdBy", ${staffName('s')} AS author
     FROM notes n LEFT JOIN staff s ON s.id = n.created_by WHERE n.${singular[kind]}_id = $1 ORDER BY n.id DESC`,
    [recordId],
  );

/** Anyone who can see a record can add a note; only its author or an administrator removes it. */
export async function addNote(request: FastifyRequest, kind: Kind) {
  const { actor, recordId } = await requireRecord(request, kind, 'read');
  const { body } = z.object({ body: text(5000).min(1) }).parse(request.body);
  await query(`INSERT INTO notes (${singular[kind]}_id, body, created_by) VALUES ($1, $2, $3)`, [recordId, body, actor.id]);
  return listNotes(kind, recordId);
}

/** A note is rewritten only by its author or an administrator. */
export async function editNote(request: FastifyRequest, kind: Kind) {
  const { actor, recordId } = await requireRecord(request, kind, 'read');
  const { body } = z.strictObject({ body: text(5000).min(1) }).parse(request.body);
  const changed = await one(
    `UPDATE notes SET body = $5 WHERE id = $1 AND ${singular[kind]}_id = $2 AND ($3 OR created_by = $4) RETURNING id`,
    [paramId(request, 'noteId'), recordId, actor.isAdmin, actor.id, body],
  );
  if (!changed) throw new HttpError(404, 'Note not found');
  return listNotes(kind, recordId);
}

export async function deleteNote(request: FastifyRequest, kind: Kind) {
  const { actor, recordId } = await requireRecord(request, kind, 'read');
  const removed = await one(
    `DELETE FROM notes WHERE id = $1 AND ${singular[kind]}_id = $2 AND ($3 OR created_by = $4) RETURNING id`,
    [paramId(request, 'noteId'), recordId, actor.isAdmin, actor.id],
  );
  if (!removed) throw new HttpError(404, 'Note not found');
  return listNotes(kind, recordId);
}
