import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { fromCsv, toCsv } from '../lib/csv.js';
import { one, query, transaction } from '../lib/db.js';
import { allow, HttpError, logActivity, requireActor } from '../lib/http.js';
import { can, type Actor } from '../lib/permissions.js';
import {
  addNote,
  bind,
  checkCustom,
  customInput,
  deleteNote,
  editNote,
  email,
  id,
  insertRow,
  likeTerm,
  listNotes,
  page,
  PAGE_SIZE,
  queryId,
  requireRecord,
  setTags,
  staffName,
  tagsInput,
  tagsSql,
  text,
  updateRow,
  visibleSql,
} from '../lib/records.js';
import { attachmentRoutes, deleteWithFiles } from './attachments.js';
import { notify } from '../lib/notify.js';
import { csvFields, phoneKey, phoneSql, putCustom, splitList, staffFinder, takeCustom } from '../lib/csv-extras.js';
import { companyToday } from '../lib/company.js';

const COLUMNS = {
  name: 'name',
  company: 'company',
  title: 'title',
  email: 'email',
  phone: 'phone',
  website: 'website',
  address: 'address',
  city: 'city',
  state: 'state',
  zip: 'zip',
  country: 'country',
  value: 'value',
  description: 'description',
  statusId: 'status_id',
  sourceId: 'source_id',
  assignedTo: 'assigned_to',
  lost: 'lost',
  junk: 'junk',
  custom: 'custom',
  createdBy: 'created_by',
};
// Money travels as a string so it is never rounded as a floating point number.
const money = z.string().regex(/^\d{1,13}(\.\d{1,2})?$/, 'Enter an amount such as 1500 or 1500.50');
const shape = {
  name: text().min(1),
  company: text(),
  title: text(100),
  email,
  phone: text(50),
  website: text(),
  address: text(1000),
  city: text(100),
  state: text(100),
  zip: text(20),
  country: text(100),
  value: money,
  description: text(5000),
  statusId: id,
  sourceId: id.nullable(),
  assignedTo: id.nullable(),
  lost: z.boolean(),
  junk: z.boolean(),
  tags: tagsInput,
  custom: customInput,
};
const createSchema = z.strictObject(shape).partial().required({ name: true });
const updateSchema = z.strictObject(shape).partial();

const convertSchema = z.strictObject({
  company: text().min(1),
  firstName: text(100).min(1),
  lastName: text(100),
  email,
});

const select = `SELECT l.id, l.name, l.company, l.title, l.email, l.phone, l.website, l.address, l.city, l.state, l.zip, l.country,
  l.value::text AS value, l.description, l.status_id AS "statusId", l.source_id AS "sourceId", l.assigned_to AS "assignedTo",
  l.lost, l.junk, l.custom, l.last_contacted_at AS "lastContactedAt", l.customer_id AS "customerId", l.converted_at AS "convertedAt", l.created_at AS "createdAt",
  st.name AS status, st.color AS "statusColor", so.name AS source, ${staffName('a')} AS assignee, ${tagsSql('leads', 'l')} AS tags
  FROM leads l JOIN lead_statuses st ON st.id = l.status_id
  LEFT JOIN lead_sources so ON so.id = l.source_id LEFT JOIN staff a ON a.id = l.assigned_to`;

const filterSchema = z.object({
  search: text().optional(),
  status: queryId.optional(),
  source: queryId.optional(),
  assigned: queryId.optional(),
  tag: text(40).optional(),
  state: z.enum(['open', 'lost', 'junk', 'converted', 'all']).default('open'),
  contact: z.enum(['today', 'not_today', 'never']).optional(),
  contactedBefore: z.iso.date().optional(),
  addedFrom: z.iso.date().optional(),
  addedTo: z.iso.date().optional(),
  sort: z.enum(['created', 'lastContact', 'name', 'company', 'value', 'status', 'assignee']).default('created'),
  dir: z.enum(['asc', 'desc']).optional(),
  page,
});

// Column names come only from this list, never from the request.
const SORTS = {
  created: 'l.id',
  lastContact: 'l.last_contacted_at',
  name: 'lower(l.name)',
  company: 'lower(l.company)',
  value: 'l.value',
  status: 'st.position',
  assignee: 'lower(a.first_name)',
};

const STATE_SQL = {
  open: 'NOT l.lost AND NOT l.junk AND l.converted_at IS NULL',
  lost: 'l.lost',
  junk: 'l.junk',
  converted: 'l.converted_at IS NOT NULL',
  all: 'TRUE',
};

function whereFor(actor: Actor, filters: z.infer<typeof filterSchema>, params: unknown[]) {
  const where = [visibleSql(actor, 'leads', 'l', params), STATE_SQL[filters.state]];
  if (filters.search) {
    const term = bind(params, likeTerm(filters.search));
    where.push(`(l.name ILIKE ${term} OR l.company ILIKE ${term} OR l.email ILIKE ${term} OR l.phone ILIKE ${term})`);
  }
  if (filters.status) where.push(`l.status_id = ${bind(params, filters.status)}`);
  if (filters.source) where.push(`l.source_id = ${bind(params, filters.source)}`);
  if (filters.assigned) where.push(`l.assigned_to = ${bind(params, filters.assigned)}`);
  if (filters.tag) {
    where.push(`EXISTS (SELECT 1 FROM lead_tags x JOIN tags t ON t.id = x.tag_id
      WHERE x.lead_id = l.id AND t.name = ${bind(params, filters.tag.toLowerCase())})`);
  }
  const contacted = 'company_date(l.last_contacted_at)';
  if (filters.contact === 'today') where.push(`${contacted} = company_today()`);
  if (filters.contact === 'not_today') where.push(`${contacted} IS DISTINCT FROM company_today()`);
  if (filters.contact === 'never') where.push('l.last_contacted_at IS NULL');
  // Includes those never contacted: they are the ones waiting longest.
  if (filters.contactedBefore) where.push(`l.last_contacted_at IS NULL OR ${contacted} < ${bind(params, filters.contactedBefore)}`);
  if (filters.addedFrom) where.push(`company_date(l.created_at) >= ${bind(params, filters.addedFrom)}`);
  if (filters.addedTo) where.push(`company_date(l.created_at) <= ${bind(params, filters.addedTo)}`);
  return where.map((part) => `(${part})`).join(' AND ');
}

const findLead = async (leadId: number) => (await one(`${select} WHERE l.id = $1`, [leadId]))!;

async function detail(leadId: number) {
  const events = await query(
    `SELECT e.id, e.detail, e.manual, e.created_at AS "createdAt", ${staffName('s')} AS author
     FROM lead_events e LEFT JOIN staff s ON s.id = e.staff_id WHERE e.lead_id = $1 ORDER BY e.id DESC LIMIT 100`,
    [leadId],
  );
  return { ...(await findLead(leadId)), notes: await listNotes('leads', leadId), events };
}

const addEvent = (client: pg.PoolClient, leadId: number, staffId: number, detailText: string) =>
  client.query('INSERT INTO lead_events (lead_id, staff_id, detail) VALUES ($1, $2, $3)', [leadId, staffId, detailText]);

/**
 * Custom fields with a customer field of the same name are copied to it. Everything else a customer
 * record has no place for (source, value, description, other custom fields) goes into a note.
 */
async function carryOver(
  client: pg.PoolClient,
  lead: { value: string; description: string; source_id: number | null; custom: Record<string, unknown> },
  customerId: number,
  staffId: number,
) {
  const fields = (
    await client.query<{ id: number; entity: string; label: string; type: string; options: string[] }>(
      "SELECT id, entity, label, type, options FROM custom_fields WHERE entity IN ('lead', 'customer') AND active ORDER BY position, id",
    )
  ).rows;
  const lines: string[] = [];
  const copied: Record<string, unknown> = {};
  if (lead.source_id) {
    const source = (await client.query('SELECT name FROM lead_sources WHERE id = $1', [lead.source_id])).rows[0];
    lines.push(`Source: ${source.name}`);
  }
  if (Number(lead.value) > 0) lines.push(`Expected value: ${lead.value}`);
  if (lead.description) lines.push(`Description: ${lead.description}`);
  for (const field of fields.filter((item) => item.entity === 'lead')) {
    const value = lead.custom[String(field.id)];
    if (value === undefined || value === false) continue;
    const target = fields.find(
      (item) => item.entity === 'customer' && item.label.toLowerCase() === field.label.toLowerCase() && item.type === field.type,
    );
    if (target && (target.type !== 'select' || target.options.includes(value as string))) copied[String(target.id)] = value;
    else lines.push(`${field.label}: ${value === true ? 'yes' : value}`);
  }
  await client.query('UPDATE customers SET custom = $2 WHERE id = $1', [customerId, copied]);
  if (lines.length) {
    await client.query('INSERT INTO notes (customer_id, body, created_by) VALUES ($1, $2, $3)', [
      customerId,
      `From the lead:\n${lines.join('\n')}`,
      staffId,
    ]);
  }
}

const firstStatus = async () => {
  const status = await one<{ id: number }>('SELECT id FROM lead_statuses ORDER BY position, id LIMIT 1');
  if (!status) throw new HttpError(400, 'Add a lead status in CRM setup first');
  return status.id;
};

const CSV_HEADERS = [
  'name', 'company', 'title', 'email', 'phone', 'website', 'address', 'city', 'state', 'zip', 'country', 'value', 'description', 'status', 'source',
];
const EXTRA_HEADERS = ['tags', 'assignee'];
const EXPORT_ONLY = ['added', 'last contacted'];

/** Who last spoke to a lead may be recorded by whoever looks after it, or may edit leads. */
async function mayMarkContact(actor: Actor, leadId: number) {
  return can(actor, 'leads', 'edit') || !!(await one('SELECT 1 FROM leads WHERE id = $1 AND assigned_to = $2', [leadId, actor.id]));
}

/** Leads and contacts with the same email or phone, among those this person may see. */
async function duplicates(actor: Actor, email_: string, phone: string, exclude?: number) {
  const address = email_.trim().toLowerCase();
  const digits = phoneKey(phone);
  const none = { leads: [] as { id: number; name: string }[], contacts: [] as { customerId: number; name: string }[] };
  if (!address && !digits) return none;
  const match = (emailColumn: string, phoneColumn: string, params: unknown[]) => {
    const parts = [];
    if (address) parts.push(`lower(${emailColumn}) = ${bind(params, address)}`);
    if (digits) parts.push(`${phoneSql(phoneColumn)} = ${bind(params, digits)}`);
    return parts.join(' OR ');
  };
  if (can(actor, 'leads', 'view') || can(actor, 'leads', 'view_own')) {
    const params: unknown[] = [exclude ?? 0];
    const matches = match('l.email', 'l.phone', params);
    none.leads = await query(
      `SELECT l.id, l.name FROM leads l WHERE l.id <> $1 AND (${matches}) AND ${visibleSql(actor, 'leads', 'l', params)} ORDER BY l.id DESC LIMIT 5`,
      params,
    );
  }
  if (can(actor, 'customers', 'view') || can(actor, 'customers', 'view_own')) {
    const params: unknown[] = [];
    const matches = match('k.email', 'k.phone', params);
    none.contacts = await query(
      `SELECT c.id AS "customerId", concat_ws(' ', k.first_name, k.last_name) || ' (' || c.company || ')' AS name
       FROM contacts k JOIN customers c ON c.id = k.customer_id WHERE (${matches}) AND ${visibleSql(actor, 'customers', 'c', params)} LIMIT 5`,
      params,
    );
  }
  return none;
}

export async function leadRoutes(app: FastifyInstance) {
  attachmentRoutes(app, 'leads');

  app.get('/', async (request) => {
    const filters = filterSchema.parse(request.query);
    const params: unknown[] = [];
    const where = whereFor(requireActor(request), filters, params);
    const total = (await one<{ total: number }>(`SELECT count(*)::int AS total FROM leads l WHERE ${where}`, params))!.total;
    const items = await query(
      `${select} WHERE ${where} ORDER BY ${SORTS[filters.sort]} ${(filters.dir ?? 'desc') === 'asc' ? 'ASC' : 'DESC'} NULLS LAST, l.id DESC
       LIMIT ${PAGE_SIZE} OFFSET ${bind(params, (filters.page - 1) * PAGE_SIZE)}`,
      params,
    );
    return { total, page: filters.page, items };
  });

  /** Open leads grouped by status for the board; each column shows the 50 most recently changed. */
  app.get('/board', async (request) => {
    const filters = { ...filterSchema.parse(request.query), state: 'open' as const, status: undefined };
    const params: unknown[] = [];
    const where = whereFor(requireActor(request), filters, params);
    const statuses = await query<{ id: number; name: string; color: string }>('SELECT id, name, color FROM lead_statuses ORDER BY position, id');
    const totals = await query<{ statusId: number; count: number; value: string }>(
      `SELECT l.status_id AS "statusId", count(*)::int AS count, sum(l.value)::text AS value FROM leads l WHERE ${where} GROUP BY l.status_id`,
      params,
    );
    return Promise.all(
      statuses.map(async (status) => {
        const total = totals.find((row) => row.statusId === status.id);
        const items = await query(`${select} WHERE ${where} AND l.status_id = $${params.length + 1} ORDER BY l.updated_at DESC LIMIT 50`, [
          ...params,
          status.id,
        ]);
        return { ...status, count: total?.count ?? 0, value: total?.value ?? '0.00', items };
      }),
    );
  });

  app.get('/export', async (request, reply) => {
    const params: unknown[] = [];
    const where = whereFor(requireActor(request), filterSchema.parse(request.query), params);
    const rows = await query(
      `SELECT x.*, company_date(x."createdAt") AS added, company_date(x."lastContactedAt") AS "last contacted"
       FROM (${select} WHERE ${where}) x ORDER BY x.id`,
      params,
    );
    const fields = await csvFields('lead', [...CSV_HEADERS, ...EXTRA_HEADERS, ...EXPORT_ONLY]);
    for (const row of rows) {
      row.tags = (row.tags as string[]).join('; ');
      putCustom(row, fields, row.custom as Record<string, unknown>);
    }
    reply.header('Content-Type', 'text/csv; charset=utf-8').header('Content-Disposition', 'attachment; filename="leads.csv"');
    return toCsv([...CSV_HEADERS, ...EXTRA_HEADERS, ...EXPORT_ONLY, ...fields.map((field) => field.header)], rows);
  });

  app.get('/duplicates', async (request) => {
    const actor = requireActor(request);
    if (!can(actor, 'leads', 'create') && !can(actor, 'leads', 'edit')) throw new HttpError(403, 'You do not have permission for this');
    const data = z.object({ email: text().default(''), phone: text(50).default(''), exclude: queryId.optional() }).parse(request.query);
    return duplicates(actor, data.email, data.phone, data.exclude);
  });

  app.post('/import', { preHandler: allow('leads', 'create') }, async (request) => {
    const actor = requireActor(request);
    // A dry run reports what would happen, every wrong row included, and keeps nothing.
    const { dryRun } = z.object({ dryRun: z.enum(['true', 'false']).default('false') }).parse(request.query);
    const dry = dryRun === 'true';
    const upload = await request.file();
    if (!upload) throw new HttpError(400, 'Choose a CSV file');
    const rows = fromCsv((await upload.toBuffer()).toString('utf8'));
    const statuses = await query<{ id: number; name: string }>('SELECT id, name FROM lead_statuses');
    const sources = await query<{ id: number; name: string }>('SELECT id, name FROM lead_sources');
    const fallback = await firstStatus();
    const byName = (list: { id: number; name: string }[], value: string) => list.find((item) => item.name.toLowerCase() === value.toLowerCase())?.id;

    const fields = await csvFields('lead', [...CSV_HEADERS, ...EXTRA_HEADERS, ...EXPORT_ONLY]);
    const findStaff = await staffFinder();
    const errors: string[] = [];
    const warnings: string[] = [];
    const seen = new Map<string, number>();
    const assigned = new Map<number, number>();
    const rolledBack = new Error('dry run');

    const readRow = async (row: Record<string, string>) => {
      const data: Record<string, unknown> = {};
      for (const key of CSV_HEADERS.slice(0, -2)) {
        const raw = row[key] ?? '';
        if (key === 'value' && raw === '') continue;
        const parsed = shape[key as 'name'].safeParse(raw);
        if (!parsed.success) throw new HttpError(400, `${key} is not valid`);
        data[key] = parsed.data;
      }
      const statusId = row.status ? byName(statuses, row.status) : fallback;
      if (!statusId) throw new HttpError(400, `unknown status "${row.status}"`);
      const sourceId = row.source ? byName(sources, row.source) : null;
      if (sourceId === undefined) throw new HttpError(400, `unknown source "${row.source}"`);
      const assignedTo = row.assignee ? findStaff(row.assignee) : actor.id;
      if (!assignedTo) throw new HttpError(400, `unknown assignee "${row.assignee}"`);
      const tags = tagsInput.safeParse(splitList(row.tags));
      if (!tags.success) throw new HttpError(400, 'tags are not valid');
      const given = takeCustom(row, fields);
      const custom = given ? await checkCustom('lead', given) : {};
      return { data: { ...data, statusId, sourceId, assignedTo, custom, createdBy: actor.id }, tags: tags.data };
    };

    // All rows go in, or none do.
    await transaction(async (client) => {
      for (const [index, row] of rows.entries()) {
        let parsed;
        try {
          parsed = await readRow(row);
        } catch (error) {
          if (!(error instanceof HttpError)) throw error;
          const message = `Row ${index + 2}: ${error.message}`;
          if (!dry) throw new HttpError(400, message);
          errors.push(message);
          continue;
        }
        const found = await duplicates(actor, row.email ?? '', row.phone ?? '');
        const earlier = [(row.email ?? '').toLowerCase(), phoneKey(row.phone ?? '')].filter(Boolean);
        const repeat = earlier.map((key) => seen.get(key)).find(Boolean);
        for (const key of earlier) seen.set(key, index + 2);
        const same = [...found.leads.map((item) => `lead ${item.name}`), ...found.contacts.map((item) => `contact ${item.name}`)];
        if (repeat) same.push(`row ${repeat} of this file`);
        // A row just added by this import is not yet visible to the check, hence the file's own memory.
        if (same.length) warnings.push(`Row ${index + 2}: same email or phone as ${same.join(', ')}`);
        const leadId = await insertRow(client, 'leads', COLUMNS, parsed.data);
        await setTags(client, 'leads', leadId, parsed.tags);
        await addEvent(client, leadId, actor.id, 'Imported');
        const owner = parsed.data.assignedTo;
        assigned.set(owner, (assigned.get(owner) ?? 0) + 1);
      }
      if (dry) throw rolledBack;
    }).catch((error) => {
      if (error !== rolledBack) throw error;
    });
    if (dry) return { dryRun: true, imported: rows.length - errors.length, errors: errors.slice(0, 50), warnings: warnings.slice(0, 50) };
    await logActivity(actor.id, 'lead.imported', `${rows.length} rows`);
    for (const [staffId, count] of assigned) {
      await notify([staffId], `${count} imported lead(s) were assigned to you`, '/leads', { except: actor.id, email: true });
    }
    return { imported: rows.length, ...(warnings.length ? { warnings: warnings.slice(0, 50) } : {}) };
  });

  app.get('/:id', async (request) => detail((await requireRecord(request, 'leads', 'read')).recordId));

  app.post('/', { preHandler: allow('leads', 'create') }, async (request, reply) => {
    const actor = requireActor(request);
    const { tags, custom, statusId, ...data } = createSchema.parse(request.body);
    const values = await checkCustom('lead', custom);
    const status = statusId ?? (await firstStatus());
    const leadId = await transaction(async (client) => {
      const created = await insertRow(client, 'leads', COLUMNS, {
        ...data,
        // The creator owns a new lead unless another assignee, or none, is chosen.
        assignedTo: data.assignedTo === undefined ? actor.id : data.assignedTo,
        statusId: status,
        custom: values,
        createdBy: actor.id,
      });
      await setTags(client, 'leads', created, tags);
      await addEvent(client, created, actor.id, 'Lead created');
      return created;
    });
    await logActivity(actor.id, 'lead.created', data.name);
    const owner = data.assignedTo === undefined ? actor.id : data.assignedTo;
    await notify([owner], `Lead assigned to you: ${data.name}`, `/leads/${leadId}`, { except: actor.id, email: true });
    return reply.code(201).send({ id: leadId });
  });

  app.patch('/:id', async (request) => {
    const { actor, recordId } = await requireRecord(request, 'leads', 'edit');
    const { tags, custom, ...data } = updateSchema.parse(request.body);
    const before = await findLead(recordId);
    if (before.convertedAt) throw new HttpError(409, 'This lead is already a customer and can no longer be changed');
    const values = custom === undefined ? undefined : await checkCustom('lead', custom, before.custom);

    await transaction(async (client) => {
      await updateRow(client, 'leads', COLUMNS, recordId, { ...data, custom: values });
      await setTags(client, 'leads', recordId, tags);
      const changes: string[] = [];
      if (data.statusId !== undefined && data.statusId !== before.statusId) {
        const status = await client.query('SELECT name FROM lead_statuses WHERE id = $1', [data.statusId]);
        changes.push(`Status: ${before.status} → ${status.rows[0].name}`);
      }
      if (data.assignedTo !== undefined && data.assignedTo !== before.assignedTo) changes.push('Assignee changed');
      if (data.lost !== undefined && data.lost !== before.lost) changes.push(data.lost ? 'Marked as lost' : 'No longer lost');
      if (data.junk !== undefined && data.junk !== before.junk) changes.push(data.junk ? 'Marked as junk' : 'No longer junk');
      for (const change of changes) await addEvent(client, recordId, actor.id, change);
    });
    await logActivity(actor.id, 'lead.updated', before.name);
    if (data.assignedTo !== undefined && data.assignedTo !== before.assignedTo) {
      await notify([data.assignedTo], `Lead assigned to you: ${before.name}`, `/leads/${recordId}`, { except: actor.id, email: true });
    }
    return { id: recordId };
  });

  app.delete('/:id', async (request) => {
    const { actor, recordId } = await requireRecord(request, 'leads', 'delete');
    const removed = await deleteWithFiles('leads', recordId, () =>
      one<{ name: string }>('DELETE FROM leads WHERE id = $1 RETURNING name', [recordId]),
    );
    await logActivity(actor.id, 'lead.deleted', removed?.name);
    return { ok: true };
  });

  /** Creates the customer and its first contact, and moves the lead's notes across. */
  app.post('/:id/convert', async (request, reply) => {
    const { actor, recordId } = await requireRecord(request, 'leads', 'edit');
    if (!can(actor, 'customers', 'create')) throw new HttpError(403, 'You cannot create customers');
    const input = convertSchema.partial({ lastName: true, email: true }).parse(request.body);

    let owner: number | null = null;
    const customerId = await transaction(async (client) => {
      // The lock stops two requests converting the same lead twice.
      const lead = (await client.query('SELECT * FROM leads WHERE id = $1 FOR UPDATE', [recordId])).rows[0];
      if (lead.converted_at) throw new HttpError(409, 'This lead is already a customer');

      const customer = (
        await client.query(
          `INSERT INTO customers (company, phone, website, address, city, state, zip, country, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
          [input.company, lead.phone, lead.website, lead.address, lead.city, lead.state, lead.zip, lead.country, actor.id],
        )
      ).rows[0].id as number;

      const contactEmail = input.email ?? lead.email;
      const taken = contactEmail && (await client.query('SELECT 1 FROM contacts WHERE lower(email) = lower($1)', [contactEmail])).rowCount;
      if (taken) throw new HttpError(409, 'A contact with that email already exists. Use a different email or leave it empty.');
      await client.query(
        `INSERT INTO contacts (customer_id, first_name, last_name, email, phone, title, is_primary)
         VALUES ($1, $2, $3, $4, $5, $6, true)`,
        [customer, input.firstName, input.lastName ?? '', contactEmail, lead.phone, lead.title],
      );

      // The lead's owner looks after the new customer, as does whoever converted it.
      owner = lead.assigned_to;
      for (const staffId of new Set([actor.id, lead.assigned_to].filter(Boolean))) {
        await client.query('INSERT INTO customer_admins (customer_id, staff_id) VALUES ($1, $2)', [customer, staffId]);
      }
      await client.query('INSERT INTO customer_tags (customer_id, tag_id) SELECT $1, tag_id FROM lead_tags WHERE lead_id = $2', [customer, recordId]);
      await carryOver(client, lead, customer, actor.id);
      await client.query(
        `INSERT INTO notes (customer_id, body, created_by, created_at)
         SELECT $1, body, created_by, created_at FROM notes WHERE lead_id = $2 ORDER BY id`,
        [customer, recordId],
      );
      await client.query('UPDATE attachments SET customer_id = $1, lead_id = NULL WHERE lead_id = $2', [customer, recordId]);
      await client.query(
        'UPDATE leads SET customer_id = $2, converted_at = now(), lost = false, junk = false, updated_at = now() WHERE id = $1',
        [recordId, customer],
      );
      await addEvent(client, recordId, actor.id, 'Converted to customer');
      return customer;
    });
    await logActivity(actor.id, 'lead.converted', input.company);
    await notify([owner], `You now look after the customer ${input.company}`, `/customers/${customerId}`, { except: actor.id, email: true });
    return reply.code(201).send({ customerId });
  });

  /** Something a person did about the lead, optionally counting as having contacted them. */
  app.post('/:id/activity', async (request, reply) => {
    const { actor, recordId } = await requireRecord(request, 'leads', 'read');
    const data = z.strictObject({ detail: text(1000).min(1), contacted: z.boolean().default(false) }).parse(request.body);
    if (data.contacted && !(await mayMarkContact(actor, recordId))) throw new HttpError(403, 'You do not have permission for this');
    await query('INSERT INTO lead_events (lead_id, staff_id, detail, manual) VALUES ($1, $2, $3, true)', [recordId, actor.id, data.detail]);
    if (data.contacted) await query('UPDATE leads SET last_contacted_at = now(), updated_at = now() WHERE id = $1', [recordId]);
    return reply.code(201).send(await detail(recordId));
  });

  /** "Contacted today". Pressing it again the same day changes only the time. */
  app.post('/:id/contacted', async (request) => {
    const { actor, recordId } = await requireRecord(request, 'leads', 'read');
    if (!(await mayMarkContact(actor, recordId))) throw new HttpError(403, 'You do not have permission for this');
    const before = (await one<{ day: string | null }>('SELECT company_date(last_contacted_at) AS day FROM leads WHERE id = $1', [recordId]))!;
    await query('UPDATE leads SET last_contacted_at = now(), updated_at = now() WHERE id = $1', [recordId]);
    if (before.day !== (await companyToday())) {
      await query("INSERT INTO lead_events (lead_id, staff_id, detail, manual) VALUES ($1, $2, 'Contacted', true)", [recordId, actor.id]);
    }
    return detail(recordId);
  });

  app.post('/:id/notes', (request) => addNote(request, 'leads'));
  app.patch('/:id/notes/:noteId', (request) => editNote(request, 'leads'));
  app.delete('/:id/notes/:noteId', (request) => deleteNote(request, 'leads'));
}
