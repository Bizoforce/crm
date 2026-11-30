import type { FastifyInstance, FastifyRequest } from 'fastify';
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
  paramId,
  queryId,
  requireRecord,
  setTags,
  tagsInput,
  tagsSql,
  text,
  updateRow,
  visibleSql,
} from '../lib/records.js';
import { attachmentRoutes, deleteWithFiles } from './attachments.js';
import { vaultRoutes } from './vault.js';
import { smsRoutes } from './sms.js';
import { notify } from '../lib/notify.js';
import { csvFields, putCustom, splitList, staffFinder, takeCustom } from '../lib/csv-extras.js';
import { visible as visibleDocuments } from './sales.js';

const COLUMNS = {
  company: 'company',
  vat: 'vat',
  phone: 'phone',
  website: 'website',
  address: 'address',
  city: 'city',
  state: 'state',
  zip: 'zip',
  country: 'country',
  billingAddress: 'billing_address',
  shippingAddress: 'shipping_address',
  active: 'active',
  custom: 'custom',
  createdBy: 'created_by',
};
const shape = {
  company: text().min(1),
  vat: text(50),
  phone: text(50),
  website: text(),
  address: text(1000),
  city: text(100),
  state: text(100),
  zip: text(20),
  country: text(100),
  billingAddress: text(1000),
  shippingAddress: text(1000),
  active: z.boolean(),
  groupIds: z.array(id).max(50),
  adminIds: z.array(id).max(50),
  tags: tagsInput,
  custom: customInput,
};
const createSchema = z.strictObject(shape).partial().required({ company: true });
const updateSchema = z.strictObject(shape).partial();

const CONTACT_COLUMNS = {
  customerId: 'customer_id',
  firstName: 'first_name',
  lastName: 'last_name',
  email: 'email',
  phone: 'phone',
  title: 'title',
  isPrimary: 'is_primary',
  active: 'active',
  custom: 'custom',
};
const contactShape = {
  firstName: text(100).min(1),
  lastName: text(100),
  email,
  phone: text(50),
  title: text(100),
  isPrimary: z.boolean(),
  active: z.boolean(),
  custom: customInput,
};
const contactCreate = z.strictObject(contactShape).partial().required({ firstName: true });
const contactUpdate = z.strictObject(contactShape).partial();

const contactSelect = `SELECT k.id, k.customer_id AS "customerId", k.first_name AS "firstName", k.last_name AS "lastName", k.email,
  k.phone, k.title, k.is_primary AS "isPrimary", k.active, k.custom FROM contacts k`;

const listContacts = (customerId: number) => query(`${contactSelect} WHERE k.customer_id = $1 ORDER BY k.is_primary DESC, k.id`, [customerId]);

const baseColumns = 'c.id, c.company, c.vat, c.phone, c.website, c.address, c.city, c.state, c.zip, c.country, c.active';

const filterSchema = z.object({
  search: text().optional(),
  group: queryId.optional(),
  active: z.enum(['true', 'false']).optional(),
  tag: text(40).optional(),
  admin: queryId.optional(),
  sort: z.enum(['company', 'city', 'contact', 'added']).default('company'),
  dir: z.enum(['asc', 'desc']).optional(),
  page,
});

// Column names come only from this list, never from the request.
const SORTS = {
  company: 'lower(c.company)',
  city: "NULLIF(lower(c.city), '')",
  contact: '(SELECT lower(k.first_name) FROM contacts k WHERE k.customer_id = c.id AND k.is_primary)',
  added: 'c.created_at',
};

function whereFor(actor: Actor, filters: z.infer<typeof filterSchema>, params: unknown[]) {
  const where = [visibleSql(actor, 'customers', 'c', params)];
  if (filters.search) {
    const term = bind(params, likeTerm(filters.search));
    where.push(`(c.company ILIKE ${term} OR c.phone ILIKE ${term} OR c.city ILIKE ${term} OR EXISTS (
      SELECT 1 FROM contacts k WHERE k.customer_id = c.id AND (k.email ILIKE ${term} OR concat_ws(' ', k.first_name, k.last_name) ILIKE ${term})))`);
  }
  if (filters.group) {
    where.push(`EXISTS (SELECT 1 FROM customer_group_members m WHERE m.customer_id = c.id AND m.group_id = ${bind(params, filters.group)})`);
  }
  if (filters.active) where.push(`c.active = ${bind(params, filters.active === 'true')}`);
  if (filters.tag) {
    where.push(`EXISTS (SELECT 1 FROM customer_tags x JOIN tags t ON t.id = x.tag_id
      WHERE x.customer_id = c.id AND t.name = ${bind(params, filters.tag.toLowerCase())})`);
  }
  if (filters.admin) {
    where.push(`EXISTS (SELECT 1 FROM customer_admins a WHERE a.customer_id = c.id AND a.staff_id = ${bind(params, filters.admin)})`);
  }
  return where.join(' AND ');
}

async function detail(customerId: number) {
  const customer = await one(
    `SELECT ${baseColumns}, c.billing_address AS "billingAddress", c.shipping_address AS "shippingAddress", c.custom, c.created_at AS "createdAt", ${tagsSql('customers', 'c')} AS tags,
       COALESCE((SELECT json_agg(m.group_id) FROM customer_group_members m WHERE m.customer_id = c.id), '[]') AS "groupIds",
       COALESCE((SELECT json_agg(a.staff_id) FROM customer_admins a WHERE a.customer_id = c.id), '[]') AS "adminIds"
     FROM customers c WHERE c.id = $1`,
    [customerId],
  );
  return { ...customer, contacts: await listContacts(customerId), notes: await listNotes('customers', customerId) };
}

/** Deciding who looks after a customer controls who can see it. */
function assertMayAssign(actor: Actor, adminIds: number[] | undefined) {
  if (adminIds !== undefined && !(can(actor, 'customers', 'view') && can(actor, 'customers', 'edit'))) {
    throw new HttpError(403, 'You cannot choose who looks after customers');
  }
}

async function setMembers(client: pg.PoolClient, table: 'customer_group_members' | 'customer_admins', customerId: number, ids?: number[]) {
  if (ids === undefined) return;
  const column = table === 'customer_admins' ? 'staff_id' : 'group_id';
  await client.query(`DELETE FROM ${table} WHERE customer_id = $1`, [customerId]);
  for (const value of new Set(ids)) await client.query(`INSERT INTO ${table} (customer_id, ${column}) VALUES ($1, $2)`, [customerId, value]);
}

async function requireContact(request: FastifyRequest) {
  const { actor, recordId } = await requireRecord(request, 'customers', 'edit');
  const contact = await one<{ id: number; custom: Record<string, unknown>; isPrimary: boolean }>(
    'SELECT id, custom, is_primary AS "isPrimary" FROM contacts WHERE id = $1 AND customer_id = $2',
    [paramId(request, 'contactId'), recordId],
  );
  if (!contact) throw new HttpError(404, 'Contact not found');
  return { actor, recordId, contact };
}

const tellCaretakers = (staffIds: number[] | undefined, company: string, customerId: number, actorId: number) =>
  notify(staffIds ?? [], `You now look after the customer ${company}`, `/customers/${customerId}`, { except: actorId, email: true });

const CSV_HEADERS = ['company', 'vat', 'phone', 'website', 'address', 'city', 'state', 'zip', 'country'];
// The primary contact travels with the company, in columns of their own.
const CONTACT_HEADERS = ['contact first name', 'contact last name', 'contact email', 'contact phone', 'contact title'];
const EXTRA_HEADERS = ['tags', 'caretakers'];
const allHeaders = [...CSV_HEADERS, ...CONTACT_HEADERS, ...EXTRA_HEADERS];

export async function customerRoutes(app: FastifyInstance) {
  attachmentRoutes(app, 'customers');
  vaultRoutes(app);
  smsRoutes(app);

  app.get('/', async (request) => {
    const filters = filterSchema.parse(request.query);
    const params: unknown[] = [];
    const where = whereFor(requireActor(request), filters, params);
    const total = (await one<{ total: number }>(`SELECT count(*)::int AS total FROM customers c WHERE ${where}`, params))!.total;
    const items = await query(
      `SELECT ${baseColumns}, ${tagsSql('customers', 'c')} AS tags,
         (SELECT concat_ws(' ', k.first_name, k.last_name) FROM contacts k WHERE k.customer_id = c.id AND k.is_primary) AS "primaryContact",
         (SELECT k.email FROM contacts k WHERE k.customer_id = c.id AND k.is_primary) AS "primaryEmail"
       FROM customers c WHERE ${where} ORDER BY ${SORTS[filters.sort]} ${filters.dir === 'desc' ? 'DESC' : 'ASC'} NULLS LAST, c.id
       LIMIT ${PAGE_SIZE} OFFSET ${bind(params, (filters.page - 1) * PAGE_SIZE)}`,
      params,
    );
    return { total, page: filters.page, items };
  });

  app.get('/contacts', async (request) => {
    const filters = z.object({ search: text().optional(), page }).parse(request.query);
    const params: unknown[] = [];
    let where = visibleSql(requireActor(request), 'customers', 'c', params);
    if (filters.search) {
      const term = bind(params, likeTerm(filters.search));
      where += ` AND (concat_ws(' ', k.first_name, k.last_name) ILIKE ${term} OR k.email ILIKE ${term} OR c.company ILIKE ${term})`;
    }
    const from = `FROM contacts k JOIN customers c ON c.id = k.customer_id WHERE ${where}`;
    const total = (await one<{ total: number }>(`SELECT count(*)::int AS total ${from}`, params))!.total;
    const items = await query(
      `SELECT k.id, k.customer_id AS "customerId", c.company, concat_ws(' ', k.first_name, k.last_name) AS name, k.email, k.phone, k.title
       ${from} ORDER BY lower(k.first_name), k.id LIMIT ${PAGE_SIZE} OFFSET ${bind(params, (filters.page - 1) * PAGE_SIZE)}`,
      params,
    );
    return { total, page: filters.page, items };
  });

  app.get('/export', async (request, reply) => {
    const params: unknown[] = [];
    const where = whereFor(requireActor(request), filterSchema.parse(request.query), params);
    const rows = await query(
      `SELECT ${baseColumns}, c.custom, k.first_name AS "contact first name", k.last_name AS "contact last name", k.email AS "contact email",
         k.phone AS "contact phone", k.title AS "contact title",
         (SELECT string_agg(t.name, '; ' ORDER BY t.name) FROM customer_tags x JOIN tags t ON t.id = x.tag_id WHERE x.customer_id = c.id) AS tags,
         (SELECT string_agg(s.email, '; ' ORDER BY s.id) FROM customer_admins a JOIN staff s ON s.id = a.staff_id WHERE a.customer_id = c.id) AS caretakers
       FROM customers c LEFT JOIN contacts k ON k.customer_id = c.id AND k.is_primary WHERE ${where} ORDER BY lower(c.company)`,
      params,
    );
    const fields = await csvFields('customer', allHeaders);
    for (const row of rows) putCustom(row, fields, row.custom as Record<string, unknown>);
    reply.header('Content-Type', 'text/csv; charset=utf-8').header('Content-Disposition', 'attachment; filename="customers.csv"');
    return toCsv([...allHeaders, ...fields.map((field) => field.header)], rows);
  });

  /** Every contact of the customers this person may see. */
  app.get('/contacts/export', async (request, reply) => {
    const params: unknown[] = [];
    const where = visibleSql(requireActor(request), 'customers', 'c', params);
    const rows = await query(
      `SELECT c.company, k.first_name AS "first name", k.last_name AS "last name", k.email, k.phone, k.title,
         CASE WHEN k.is_primary THEN 'yes' ELSE 'no' END AS "primary", CASE WHEN k.active THEN 'yes' ELSE 'no' END AS active
       FROM contacts k JOIN customers c ON c.id = k.customer_id WHERE ${where} ORDER BY lower(c.company), k.id`,
      params,
    );
    reply.header('Content-Type', 'text/csv; charset=utf-8').header('Content-Disposition', 'attachment; filename="contacts.csv"');    return toCsv(['company', 'first name', 'last name', 'email', 'phone', 'title', 'primary', 'active'], rows);
  });

  app.post('/import', { preHandler: allow('customers', 'create') }, async (request) => {
    const actor = requireActor(request);
    // A dry run reports what would happen, every wrong row included, and keeps nothing.
    const { dryRun } = z.object({ dryRun: z.enum(['true', 'false']).default('false') }).parse(request.query);
    const dry = dryRun === 'true';
    const upload = await request.file();
    if (!upload) throw new HttpError(400, 'Choose a CSV file');
    const rows = fromCsv((await upload.toBuffer()).toString('utf8'));
    const rowSchema = z.object(Object.fromEntries(CSV_HEADERS.map((key) => [key, shape[key as 'company']])));

    const fields = await csvFields('customer', allHeaders);
    const findStaff = await staffFinder();
    const errors: string[] = [];
    const warnings: string[] = [];
    const emails = new Set<string>();
    const rolledBack = new Error('dry run');

    const readRow = async (row: Record<string, string>) => {
      const parsed = rowSchema.safeParse(Object.fromEntries(CSV_HEADERS.map((key) => [key, row[key] ?? ''])));
      if (!parsed.success) throw new HttpError(400, `${String(parsed.error.issues[0].path[0])} is not valid`);
      const [firstName, lastName, address, phone, title] = CONTACT_HEADERS.map((key) => row[key] ?? '');
      let contact = null;
      if (firstName || lastName || address || phone || title) {
        const checked = contactCreate.safeParse({ firstName, lastName, email: address, phone, title });
        if (!checked.success) throw new HttpError(400, `the contact's ${String(checked.error.issues[0].path[0])} is not valid`);
        const lower = address.toLowerCase();
        if (lower && (emails.has(lower) || (await one('SELECT 1 FROM contacts WHERE lower(email) = $1', [lower])))) {
          throw new HttpError(400, `a contact with the email ${address} already exists`);
        }
        if (lower) emails.add(lower);
        contact = checked.data;
      }
      const tags = tagsInput.safeParse(splitList(row.tags));
      if (!tags.success) throw new HttpError(400, 'tags are not valid');
      let adminIds = [actor.id];
      const named = splitList(row.caretakers);
      if (named.length) {
        adminIds = named.map((value) => {
          const found = findStaff(value);
          if (!found) throw new HttpError(400, `unknown caretaker "${value}"`);
          return found;
        });
        // Naming yourself is what happens anyway; naming others is deciding who may see the customer.
        if (adminIds.some((staffId) => staffId !== actor.id)) assertMayAssign(actor, adminIds);
      }
      const given = takeCustom(row, fields);
      const custom = given ? await checkCustom('customer', given) : {};
      return { data: { ...parsed.data, custom, createdBy: actor.id }, contact, tags: tags.data, adminIds };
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
          if (!dry) throw new HttpError(error.statusCode, message);
          errors.push(message);
          continue;
        }
        const company = String((parsed.data as { company?: string }).company);
        const params: unknown[] = [company];
        const same = await client.query(
          `SELECT 1 FROM customers c WHERE lower(c.company) = lower($1) AND ${
            can(actor, 'customers', 'view') || can(actor, 'customers', 'view_own') ? visibleSql(actor, 'customers', 'c', params) : 'FALSE'
          }`,
          params,
        );
        if (same.rowCount) warnings.push(`Row ${index + 2}: a customer named ${company} already exists`);
        const customerId = await insertRow(client, 'customers', COLUMNS, parsed.data);
        await setMembers(client, 'customer_admins', customerId, parsed.adminIds);
        await setTags(client, 'customers', customerId, parsed.tags);
        if (parsed.contact) await insertRow(client, 'contacts', CONTACT_COLUMNS, { ...parsed.contact, isPrimary: true, customerId });
      }
      if (dry) throw rolledBack;
    }).catch((error) => {
      if (error !== rolledBack) throw error;
    });
    if (dry) return { dryRun: true, imported: rows.length - errors.length, errors: errors.slice(0, 50), warnings: warnings.slice(0, 50) };
    await logActivity(actor.id, 'customer.imported', `${rows.length} rows`);
    return { imported: rows.length, ...(warnings.length ? { warnings: warnings.slice(0, 50) } : {}) };
  });

  app.get('/:id', async (request) => detail((await requireRecord(request, 'customers', 'read')).recordId));

  /**
   * The customer's payments and subscriptions, whose own lists cannot be narrowed to one customer.
   * Each is null for someone who may not see it, and follows that list's rule for "view own".
   */
  app.get('/:id/money', async (request) => {
    const { actor, recordId } = await requireRecord(request, 'customers', 'read');
    let payments = null;
    if (can(actor, 'payments', 'view') && (can(actor, 'invoices', 'view') || can(actor, 'invoices', 'view_own'))) {
      const params: unknown[] = [recordId];
      payments = await query(
        `SELECT p.id, p.amount::text AS amount, c.code AS currency, p.paid_on AS "paidOn", p.mode, d.id AS "invoiceId",
           d.full_number AS invoice
         FROM payments p JOIN documents d ON d.id = p.invoice_id JOIN currencies c ON c.id = d.currency_id
         WHERE d.customer_id = $1 AND ${visibleDocuments(actor, 'invoices', params)} ORDER BY p.paid_on DESC, p.id DESC LIMIT 100`,
        params,
      );
    }
    let subscriptions = null;
    if (can(actor, 'subscriptions', 'view') || can(actor, 'subscriptions', 'view_own')) {
      subscriptions = await query(
        `SELECT s.id, s.name, s.status, s.interval_months AS "intervalMonths", s.interval_unit AS "intervalUnit", s.start_date AS "startDate"
         FROM subscriptions s
         WHERE s.customer_id = $1 AND ($2 OR s.created_by = $3
           OR EXISTS (SELECT 1 FROM customer_admins a WHERE a.customer_id = s.customer_id AND a.staff_id = $3))
         ORDER BY s.id DESC LIMIT 100`,
        [recordId, can(actor, 'subscriptions', 'view'), actor.id],
      );
    }
    return { payments, subscriptions };
  });

  app.post('/', { preHandler: allow('customers', 'create') }, async (request, reply) => {
    const actor = requireActor(request);
    const { groupIds, adminIds, tags, custom, ...data } = createSchema.parse(request.body);
    assertMayAssign(actor, adminIds);
    const values = await checkCustom('customer', custom);
    const customerId = await transaction(async (client) => {
      const created = await insertRow(client, 'customers', COLUMNS, { ...data, custom: values, createdBy: actor.id });
      await setMembers(client, 'customer_group_members', created, groupIds);
      await setMembers(client, 'customer_admins', created, adminIds ?? [actor.id]);
      await setTags(client, 'customers', created, tags);
      return created;
    });
    await logActivity(actor.id, 'customer.created', data.company);
    await tellCaretakers(adminIds, data.company, customerId, actor.id);
    return reply.code(201).send({ id: customerId });
  });

  app.patch('/:id', async (request) => {
    const { actor, recordId } = await requireRecord(request, 'customers', 'edit');
    const { groupIds, adminIds, tags, custom, ...data } = updateSchema.parse(request.body);
    assertMayAssign(actor, adminIds);
    const existing = (await one<{ company: string; custom: Record<string, unknown>; adminIds: number[] }>(
      `SELECT company, custom, COALESCE((SELECT json_agg(a.staff_id) FROM customer_admins a WHERE a.customer_id = c.id), '[]') AS "adminIds"
       FROM customers c WHERE c.id = $1`,
      [recordId],
    ))!;
    const values = custom === undefined ? undefined : await checkCustom('customer', custom, existing.custom);
    await transaction(async (client) => {
      await updateRow(client, 'customers', COLUMNS, recordId, { ...data, custom: values });
      await setMembers(client, 'customer_group_members', recordId, groupIds);
      await setMembers(client, 'customer_admins', recordId, adminIds);
      await setTags(client, 'customers', recordId, tags);
    });
    await logActivity(actor.id, 'customer.updated', `#${recordId}`);
    await tellCaretakers(adminIds?.filter((staffId) => !existing.adminIds.includes(staffId)), data.company ?? existing.company, recordId, actor.id);
    return { id: recordId };
  });

  app.delete('/:id', async (request) => {
    const { actor, recordId } = await requireRecord(request, 'customers', 'delete');
    const removed = await deleteWithFiles('customers', recordId, () =>
      one<{ company: string }>('DELETE FROM customers WHERE id = $1 RETURNING company', [recordId]),
    );
    await logActivity(actor.id, 'customer.deleted', removed?.company);
    return { ok: true };
  });

  app.post('/:id/contacts', async (request, reply) => {
    const { actor, recordId } = await requireRecord(request, 'customers', 'edit');
    const { custom, ...data } = contactCreate.parse(request.body);
    const values = await checkCustom('contact', custom);
    await transaction(async (client) => {
      await client.query('SELECT id FROM customers WHERE id = $1 FOR UPDATE', [recordId]);
      const hasPrimary = (await client.query('SELECT 1 FROM contacts WHERE customer_id = $1 AND is_primary', [recordId])).rowCount! > 0;
      const isPrimary = data.isPrimary || !hasPrimary;
      if (isPrimary) await client.query('UPDATE contacts SET is_primary = false WHERE customer_id = $1', [recordId]);
      await insertRow(client, 'contacts', CONTACT_COLUMNS, { ...data, custom: values, isPrimary, customerId: recordId });
    });
    await logActivity(actor.id, 'contact.created', data.firstName);
    return reply.code(201).send(await listContacts(recordId));
  });

  app.patch('/:id/contacts/:contactId', async (request) => {
    const { actor, recordId, contact } = await requireContact(request);
    const { custom, ...data } = contactUpdate.parse(request.body);
    if (contact.isPrimary && data.isPrimary === false) throw new HttpError(400, 'Make another contact primary instead');
    const values = custom === undefined ? undefined : await checkCustom('contact', custom, contact.custom);
    await transaction(async (client) => {
      if (data.isPrimary) await client.query('UPDATE contacts SET is_primary = false WHERE customer_id = $1', [recordId]);
      await updateRow(client, 'contacts', CONTACT_COLUMNS, contact.id, { ...data, custom: values });
    });
    await logActivity(actor.id, 'contact.updated', `#${contact.id}`);
    return listContacts(recordId);
  });

  app.delete('/:id/contacts/:contactId', async (request) => {
    const { actor, recordId, contact } = await requireContact(request);
    await transaction(async (client) => {
      await client.query('DELETE FROM contacts WHERE id = $1', [contact.id]);
      if (contact.isPrimary) {
        await client.query('UPDATE contacts SET is_primary = true WHERE id = (SELECT min(id) FROM contacts WHERE customer_id = $1)', [recordId]);
      }
    });
    await logActivity(actor.id, 'contact.deleted', `#${contact.id}`);
    return listContacts(recordId);
  });

  app.post('/:id/notes', (request) => addNote(request, 'customers'));
  app.patch('/:id/notes/:noteId', (request) => editNote(request, 'customers'));
  app.delete('/:id/notes/:noteId', (request) => deleteNote(request, 'customers'));

}
