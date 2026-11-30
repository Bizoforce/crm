// The staffing side: vendors, candidates (who are not staff), their deployments with clients,
// and the purchase orders behind them.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { one, pool, query, transaction } from '../lib/db.js';
import { allow, HttpError, logActivity, requireActor, signedIn } from '../lib/http.js';
import { importRows, rowError } from '../lib/import.js';
import { can, type Action, type Feature } from '../lib/permissions.js';
import { bind, email, id, insertRow, likeTerm, page, PAGE_SIZE, paramId, queryId, staffName, text, updateRow } from '../lib/records.js';
import { deleteWithFiles, fileRoutesFor } from './attachments.js';
import { draftInvoice } from './sales.js';
import { checkRates, hideRates, rateShape } from '../lib/rates.js';

const date = z.iso.date();
const optionalDate = z.union([date, z.literal('')]).transform((value) => value || null);
const money = z.union([z.string().regex(/^\d{1,13}(\.\d{1,2})?$/, 'Enter an amount such as 1500 or 1500.50'), z.literal('')]).transform((value) => value || null);

/** A deployment that is running today. */
export const ACTIVE = `d.status = 'active' AND d.start_date <= company_today() AND (d.end_date IS NULL OR d.end_date >= company_today())`;

const vendorColumns = { name: 'name', contactName: 'contact_name', email: 'email', phone: 'phone', address: 'address', taxNumber: 'tax_number', notes: 'notes', active: 'active' };
const vendorShape = z.strictObject({
  name: text().min(1),
  contactName: text().default(''),
  email: email.default(''),
  phone: text(50).default(''),
  address: text(1000).default(''),
  taxNumber: text(50).default(''),
  notes: text(5000).default(''),
  active: z.boolean().default(true),
});

const candidateColumns = {
  name: 'name',
  email: 'email',
  phone: 'phone',
  title: 'title',
  skills: 'skills',
  experienceYears: 'experience_years',
  location: 'location',
  source: 'source',
  status: 'status',
  payroll: 'payroll',
  vendorId: 'vendor_id',
  notes: 'notes',
  createdBy: 'created_by',
};
const candidateShape = z.strictObject({
  name: text().min(1),
  email: email.default(''),
  phone: text(50).default(''),
  title: text(100).default(''),
  skills: z.array(text(40).min(1)).max(40).default([]),
  experienceYears: z.number().min(0).max(70).nullable().default(null),
  location: text(100).default(''),
  source: text(100).default(''),
  status: z.enum(['available', 'shortlisted', 'not_available']).default('available'),
  payroll: z.enum(['vendor', 'company', 'other']).default('vendor'),
  vendorId: id.nullable().default(null),
  notes: text(5000).default(''),
});

export const RESOURCE_COLUMNS = ['name', 'email', 'phone', 'title', 'skills', 'experience_years', 'location', 'source', 'availability', 'payroll', 'vendor', 'notes'];
const PAYROLL_WORDS: Record<string, string> = { '': 'vendor', vendor: 'vendor', company: 'company', our: 'company', other: 'other' };

/** Who this is, for spotting someone already listed: the email, or else the name and phone. */
const identity = (person: { email: string; name: string; phone: string }) =>
  (person.email || `${person.name}|${person.phone.replace(/\D/g, '')}`).toLowerCase();

/** Adds resources from a file, all rows or none. Vendors not yet listed are added too. */
async function importResources(request: FastifyRequest) {
  const actor = requireActor(request);
  const rows = await importRows(request, RESOURCE_COLUMNS, ['name']);

  return transaction(async (client) => {
    // Two imports at once could both think a person or vendor is new.
    await client.query('SELECT pg_advisory_xact_lock(727303)');
    const vendors = new Map<string, number>(
      (await client.query('SELECT id, name FROM vendors')).rows.map((row) => [row.name.toLowerCase(), row.id]),
    );
    const known = new Set((await client.query('SELECT email, name, phone FROM candidates')).rows.map(identity));
    const newVendors: string[] = [];

    for (const [index, row] of rows.entries()) {
      const experience = row.experience_years ?? '';
      const payroll = PAYROLL_WORDS[(row.payroll ?? '').toLowerCase()];
      if (!payroll) throw rowError(index, 'payroll is vendor, company, other or empty');
      if (experience && !/^\d{1,2}(\.\d)?$/.test(experience)) throw rowError(index, 'experience_years is a number such as 4 or 4.5');
      const parsed = candidateShape.safeParse({
        name: row.name ?? '',
        email: row.email ?? '',
        phone: row.phone ?? '',
        title: row.title ?? '',
        skills: (row.skills ?? '').split(/[;,|]/).map((skill) => skill.trim()).filter(Boolean),
        experienceYears: experience ? Number(experience) : null,
        location: row.location ?? '',
        source: row.source ?? '',
        status: (row.availability ?? '').toLowerCase().replace(/ /g, '_') || 'available',
        payroll,
        notes: row.notes ?? '',
      });
      if (!parsed.success) {
        const field = String(parsed.error.issues[0].path[0]);
        const column = { status: 'availability', experienceYears: 'experience_years' }[field] ?? field;
        throw rowError(index, `${column} is missing, too long or not valid`);
      }
      const person = parsed.data;
      if (known.has(identity(person))) throw rowError(index, `${person.email || person.name} is already listed`);
      known.add(identity(person));

      const vendorName = (row.vendor ?? '').trim();
      let vendorId = vendors.get(vendorName.toLowerCase()) ?? null;
      if (vendorName && !vendorId) {
        if (!can(actor, 'vendors', 'create')) throw rowError(index, `vendor "${vendorName}" is not listed, and you cannot add vendors`);
        if (vendorName.length > 200) throw rowError(index, 'vendor is too long');
        vendorId = await insertRow(client, 'vendors', vendorColumns, { name: vendorName });
        vendors.set(vendorName.toLowerCase(), vendorId);
        newVendors.push(vendorName);
      }
      await insertRow(client, 'candidates', candidateColumns, { ...person, vendorId, createdBy: actor.id });
    }
    return { added: rows.length, newVendors };
  });
}

const orderColumns = {
  number: 'number',
  customerId: 'customer_id',
  vendorId: 'vendor_id',
  title: 'title',
  startDate: 'start_date',
  endDate: 'end_date',
  amount: 'amount',
  currencyId: 'currency_id',
  status: 'status',
  ownerId: 'owner_id',
  notes: 'notes',
};
const orderShape = z
  .strictObject({
    number: text(60).min(1),
    customerId: id.nullable().default(null),
    vendorId: id.nullable().default(null),
    title: text().default(''),
    startDate: optionalDate.default(null),
    endDate: date,
    amount: money.default(null),
    currencyId: id.nullable().default(null),
    status: z.enum(['open', 'closed', 'cancelled']).default('open'),
    ownerId: id.nullable().optional(),
    notes: text(5000).default(''),
  })
  .refine((data) => !!data.customerId !== !!data.vendorId, 'Choose either a client or a vendor')
  .refine((data) => !data.startDate || data.startDate <= data.endDate, 'The end date is before the start date')
  .refine((data) => !data.amount || !!data.currencyId, 'Choose the currency of the amount');

const deploymentColumns = {
  candidateId: 'candidate_id',
  customerId: 'customer_id',
  vendorId: 'vendor_id',
  poId: 'po_id',
  role: 'role',
  location: 'location',
  startDate: 'start_date',
  endDate: 'end_date',
  status: 'status',
  notes: 'notes',
  billRate: 'bill_rate',
  payRate: 'pay_rate',
  rateUnit: 'rate_unit',
  currencyId: 'currency_id',
};
const deploymentShape = z
  .strictObject({
    candidateId: id,
    customerId: id,
    vendorId: id.nullable().default(null),
    poId: id.nullable().default(null),
    role: text(100).default(''),
    location: text(100).default(''),
    startDate: date,
    endDate: optionalDate.default(null),
    status: z.enum(['proposed', 'active', 'ended', 'cancelled']).default('active'),
    notes: text(5000).default(''),
    // Left out, the rates already saved stay.
    ...rateShape,
  })
  .refine((data) => !data.endDate || data.startDate <= data.endDate, 'The end date is before the start date')
  .refine((data) => data.status !== 'ended' || !!data.endDate, 'Give the date it ended');

const candidateSelect = `SELECT c.id, c.name, c.email, c.phone, c.title, c.skills, c.experience_years::float AS "experienceYears", c.location, c.source,
  c.status, c.payroll, c.vendor_id AS "vendorId", v.name AS vendor, c.notes,
  EXISTS (SELECT 1 FROM attachments a WHERE a.candidate_id = c.id AND a.resume) AS "hasResume",
  (SELECT k.company FROM deployments d JOIN customers k ON k.id = d.customer_id WHERE d.candidate_id = c.id AND ${ACTIVE} ORDER BY d.start_date DESC LIMIT 1) AS "deployedAt"
  FROM candidates c LEFT JOIN vendors v ON v.id = c.vendor_id`;

const vendorSelect = `SELECT v.id, v.name, v.contact_name AS "contactName", v.email, v.phone, v.address, v.tax_number AS "taxNumber", v.notes, v.active FROM vendors v`;

const deploymentSelect = `SELECT d.id, d.candidate_id AS "candidateId", c.name AS candidate, d.customer_id AS "customerId", k.company AS customer,
  d.vendor_id AS "vendorId", v.name AS vendor, d.po_id AS "poId", o.number AS po, d.role, d.location, d.start_date AS "startDate",
  d.end_date AS "endDate", d.status, d.notes, (${ACTIVE}) AS running,
  d.bill_rate::text AS "billRate", d.pay_rate::text AS "payRate", d.rate_unit AS "rateUnit", d.currency_id AS "currencyId",
  (SELECT code FROM currencies x WHERE x.id = d.currency_id) AS currency,
  d.status = 'active' AND d.end_date < company_today() AS overdue
  FROM deployments d JOIN candidates c ON c.id = d.candidate_id JOIN customers k ON k.id = d.customer_id
  LEFT JOIN vendors v ON v.id = d.vendor_id LEFT JOIN purchase_orders o ON o.id = d.po_id`;

const orderSelect = `SELECT o.id, o.number, o.customer_id AS "customerId", k.company AS customer, o.vendor_id AS "vendorId", v.name AS vendor,
  o.title, o.start_date AS "startDate", o.end_date AS "endDate", o.end_date - company_today() AS "daysLeft", o.amount::text AS amount,
  o.currency_id AS "currencyId", cu.code AS currency, o.status, o.owner_id AS "ownerId", ${staffName('s')} AS owner, o.notes
  FROM purchase_orders o LEFT JOIN customers k ON k.id = o.customer_id LEFT JOIN vendors v ON v.id = o.vendor_id
  LEFT JOIN currencies cu ON cu.id = o.currency_id LEFT JOIN staff s ON s.id = o.owner_id`;

/** One page of a list, with how many there are in all. */
async function paged(select: string, from: string, where: string[], params: unknown[], order: string, pageNumber: number) {
  const condition = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = (await one<{ total: number }>(`SELECT count(*)::int AS total FROM ${from} ${condition}`, params))!.total;
  const items = await query(`${select} ${condition} ORDER BY ${order} LIMIT ${PAGE_SIZE} OFFSET ${bind(params, (pageNumber - 1) * PAGE_SIZE)}`, params);
  return { total, page: pageNumber, items };
}

async function found(select: string, alias: string, rowId: number, what: string) {
  const row = await one(`${select} WHERE ${alias}.id = $1`, [rowId]);
  if (!row) throw new HttpError(404, `${what} not found`);
  return row;
}

/** Files on a record: reading needs view, adding or removing needs edit. */
function filesFor(app: FastifyInstance, base: string, owner: 'candidates' | 'vendors' | 'purchase_orders', feature: Feature, table: string) {
  fileRoutesFor(app, base, owner, async (request: FastifyRequest) => {
    const actor = requireActor(request);
    const action: Action = request.method === 'GET' ? 'view' : 'edit';
    if (!can(actor, feature, action)) throw new HttpError(403, 'You do not have permission for this');
    const recordId = paramId(request);
    if (!(await one(`SELECT 1 FROM ${table} WHERE id = $1`, [recordId]))) throw new HttpError(404, 'Record not found');
    return { actor, recordId };
  });
}

/** The vendor and purchase order must belong with the rest of the deployment. */
async function checkDeployment(client: pg.PoolClient, data: z.infer<typeof deploymentShape>, own: number) {
  // Locking the person stops two overlapping placements being saved at once.
  const person = await client.query('SELECT 1 FROM candidates WHERE id = $1 FOR UPDATE', [data.candidateId]);
  if (!person.rowCount) throw new HttpError(400, 'Resource not found');
  if (data.poId) {
    const order = (await client.query('SELECT customer_id, vendor_id FROM purchase_orders WHERE id = $1 FOR SHARE', [data.poId])).rows[0];
    if (!order) throw new HttpError(400, 'Purchase order not found');
    const fits = order.customer_id ? order.customer_id === data.customerId : order.vendor_id === data.vendorId;
    if (!fits) throw new HttpError(400, 'That purchase order belongs to another client or vendor');
  }
  if (data.status !== 'active') return;
  const clash = await client.query(
    `SELECT 1 FROM deployments WHERE candidate_id = $1 AND id <> $2 AND status = 'active'
       AND start_date <= COALESCE($4::date, 'infinity') AND COALESCE(end_date, 'infinity') >= $3::date`,
    [data.candidateId, own, data.startDate, data.endDate],
  );
  if (clash.rowCount) throw new HttpError(409, 'This resource is already deployed in that period. End the other deployment first');
}

/** Saves a new deployment after the same checks as one typed in. */
export async function createDeployment(client: pg.PoolClient, input: z.input<typeof deploymentShape>) {
  const data = deploymentShape.parse(input);
  await checkDeployment(client, data, 0);
  return insertRow(client, 'deployments', deploymentColumns, data);
}

const listQuery = z.object({ search: text().optional(), page, status: z.string().max(30).optional() });

export async function resourceRoutes(app: FastifyInstance) {
  app.addHook('preHandler', signedIn);

  /** Names for the drop-down lists, to anyone who works with any of these screens. */
  app.get('/lookups', async (request) => {
    const actor = requireActor(request);
    if (!(['resources', 'vendors', 'purchase_orders'] as const).some((feature) => can(actor, feature, 'view'))) {
      throw new HttpError(403, 'You do not have permission for this');
    }
    // Client names and order numbers only for the screens that choose them.
    const places = can(actor, 'resources', 'view') || can(actor, 'purchase_orders', 'view');
    return {
      customers: places ? await query('SELECT id, company AS name FROM customers WHERE active ORDER BY lower(company) LIMIT 2000') : [],
      vendors: await query('SELECT id, name FROM vendors WHERE active ORDER BY lower(name) LIMIT 2000'),
      candidates: can(actor, 'resources', 'view') ? await query('SELECT id, name FROM candidates ORDER BY lower(name) LIMIT 5000') : [],
      orders: places
        ? await query(`SELECT id, number, customer_id AS "customerId", vendor_id AS "vendorId" FROM purchase_orders WHERE status = 'open' ORDER BY number LIMIT 2000`)
        : [],
      staff: await query(`SELECT id, ${staffName('s')} AS name FROM staff s WHERE active ORDER BY name`),
      currencies: await query('SELECT id, code AS name FROM currencies ORDER BY id'),
    };
  });

  // ---- Vendors ----

  app.get('/vendors', { preHandler: allow('vendors', 'view') }, (request) => {
    const filters = listQuery.parse(request.query);
    const params: unknown[] = [];
    const where: string[] = [];
    if (filters.search) {
      const term = bind(params, likeTerm(filters.search));
      where.push(`(v.name ILIKE ${term} OR v.contact_name ILIKE ${term} OR v.email ILIKE ${term} OR v.phone ILIKE ${term})`);
    }
    return paged(vendorSelect, 'vendors v', where, params, 'v.active DESC, lower(v.name)', filters.page);
  });
  app.get('/vendors/:id', { preHandler: allow('vendors', 'view') }, (request) => found(vendorSelect, 'v', paramId(request), 'Vendor'));
  app.post('/vendors', { preHandler: allow('vendors', 'create') }, async (request, reply) => {
    const data = vendorShape.parse(request.body);
    const rowId = await insertRow(pool, 'vendors', vendorColumns, data);
    await logActivity(requireActor(request).id, 'vendor.created', data.name);
    return reply.code(201).send({ id: rowId });
  });
  app.put('/vendors/:id', { preHandler: allow('vendors', 'edit') }, async (request) => {
    const rowId = paramId(request);
    const data = vendorShape.parse(request.body);
    await found(vendorSelect, 'v', rowId, 'Vendor');
    await transaction((client) => updateRow(client, 'vendors', vendorColumns, rowId, data));
    await logActivity(requireActor(request).id, 'vendor.updated', data.name);
    return { id: rowId };
  });
  app.delete('/vendors/:id', { preHandler: allow('vendors', 'delete') }, async (request) => {
    const rowId = paramId(request);
    const row = await deleteWithFiles('vendors', rowId, () => one<{ name: string }>('DELETE FROM vendors WHERE id = $1 RETURNING name', [rowId]));
    if (!row) throw new HttpError(404, 'Vendor not found');
    await logActivity(requireActor(request).id, 'vendor.deleted', row.name);
    return { ok: true };
  });
  filesFor(app, '/vendors/:id', 'vendors', 'vendors', 'vendors');

  // ---- Resources (candidates) ----

  app.get('/candidates', { preHandler: allow('resources', 'view') }, (request) => {
    const filters = listQuery.extend({ vendor: queryId.optional() }).parse(request.query);
    const params: unknown[] = [];
    const where: string[] = [];
    if (filters.search) {
      // Several words must all be found, so "java pune" narrows rather than widens.
      for (const word of filters.search.split(/\s+/).slice(0, 6)) {
        const term = bind(params, likeTerm(word));
        where.push(`(c.name ILIKE ${term} OR c.title ILIKE ${term} OR c.location ILIKE ${term} OR c.email ILIKE ${term}
          OR c.phone ILIKE ${term} OR array_to_string(c.skills, ' ') ILIKE ${term})`);
      }
    }
    const deployed = `EXISTS (SELECT 1 FROM deployments d WHERE d.candidate_id = c.id AND ${ACTIVE})`;
    if (filters.status === 'deployed') where.push(deployed);
    else if (filters.status) where.push(`c.status = ${bind(params, filters.status)} AND NOT ${deployed}`);
    if (filters.vendor) where.push(`c.vendor_id = ${bind(params, filters.vendor)}`);
    return paged(candidateSelect, 'candidates c', where, params, 'lower(c.name), c.id', filters.page);
  });
  app.post('/candidates/import', { preHandler: allow('resources', 'create') }, async (request) => {
    const result = await importResources(request);
    await logActivity(requireActor(request).id, 'resource.imported', `${result.added} added, ${result.newVendors.length} new vendors`);
    return result;
  });

  app.get('/candidates/:id', { preHandler: allow('resources', 'view') }, async (request) => {
    const rowId = paramId(request);
    const person = await found(candidateSelect, 'c', rowId, 'Resource');
    const deployments = await query(`${deploymentSelect} WHERE d.candidate_id = $1 ORDER BY d.start_date DESC, d.id DESC`, [rowId]);
    return { ...person, deployments: hideRates(requireActor(request), deployments) };
  });
  app.post('/candidates', { preHandler: allow('resources', 'create') }, async (request, reply) => {
    const actor = requireActor(request);
    const data = candidateShape.parse(request.body);
    const rowId = await transaction((client) => insertRow(client, 'candidates', candidateColumns, { ...data, createdBy: actor.id }));
    await logActivity(actor.id, 'resource.created', data.name);
    return reply.code(201).send({ id: rowId });
  });
  app.put('/candidates/:id', { preHandler: allow('resources', 'edit') }, async (request) => {
    const rowId = paramId(request);
    const data = candidateShape.parse(request.body);
    await found(candidateSelect, 'c', rowId, 'Resource');
    await transaction((client) => updateRow(client, 'candidates', candidateColumns, rowId, data));
    await logActivity(requireActor(request).id, 'resource.updated', data.name);
    return { id: rowId };
  });
  app.delete('/candidates/:id', { preHandler: allow('resources', 'delete') }, async (request) => {
    const rowId = paramId(request);
    const row = await deleteWithFiles('candidates', rowId, () => one<{ name: string }>('DELETE FROM candidates WHERE id = $1 RETURNING name', [rowId]));
    if (!row) throw new HttpError(404, 'Resource not found');
    await logActivity(requireActor(request).id, 'resource.deleted', row.name);
    return { ok: true };
  });
  filesFor(app, '/candidates/:id', 'candidates', 'resources', 'candidates');

  // ---- Deployments (part of the resources permission) ----

  app.get('/deployments', { preHandler: allow('resources', 'view') }, async (request) => {
    const filters = listQuery.extend({ customer: queryId.optional() }).parse(request.query);
    const params: unknown[] = [];
    const where: string[] = [];
    if (filters.search) {
      const term = bind(params, likeTerm(filters.search));
      where.push(`(c.name ILIKE ${term} OR k.company ILIKE ${term} OR d.role ILIKE ${term} OR v.name ILIKE ${term})`);
    }
    if (filters.status === 'running') where.push(ACTIVE);
    else if (filters.status) where.push(`d.status = ${bind(params, filters.status)}`);
    if (filters.customer) where.push(`d.customer_id = ${bind(params, filters.customer)}`);
    const result = await paged(
      deploymentSelect,
      'deployments d JOIN candidates c ON c.id = d.candidate_id JOIN customers k ON k.id = d.customer_id LEFT JOIN vendors v ON v.id = d.vendor_id',
      where,
      params,
      'd.start_date DESC, d.id DESC',
      filters.page,
    );
    return { ...result, items: hideRates(requireActor(request), result.items) };
  });
  app.post('/deployments', { preHandler: allow('resources', 'create') }, async (request, reply) => {
    const data = deploymentShape.parse(request.body);
    checkRates(requireActor(request), data);
    const rowId = await transaction(async (client) => {
      await checkDeployment(client, data, 0);
      return insertRow(client, 'deployments', deploymentColumns, data);
    });
    await logActivity(requireActor(request).id, 'deployment.created', `#${rowId}`);
    return reply.code(201).send({ id: rowId });
  });
  app.put('/deployments/:id', { preHandler: allow('resources', 'edit') }, async (request) => {
    const rowId = paramId(request);
    const data = deploymentShape.parse(request.body);
    checkRates(requireActor(request), data);
    const before = (await found(deploymentSelect, 'd', rowId, 'Deployment')) as unknown as { customerId: number; candidateId: number; billRate: string | null; payRate: string | null };
    const actor = requireActor(request);
    const repointed = before.customerId !== data.customerId || before.candidateId !== data.candidateId;
    if (repointed && (before.billRate || before.payRate) && !can(actor, 'rates', 'edit')) {
      throw new HttpError(403, 'This deployment has rates, so someone allowed to set rates has to change who it is for');
    }
    await transaction(async (client) => {
      await checkDeployment(client, data, rowId);
      if (repointed && (await client.query('SELECT 1 FROM deployment_invoices WHERE deployment_id = $1', [rowId])).rowCount) {
        throw new HttpError(409, 'This deployment has been invoiced. End it and add a new one.');
      }
      await updateRow(client, 'deployments', deploymentColumns, rowId, data);
    });
    await logActivity(requireActor(request).id, 'deployment.updated', `#${rowId} ${data.status}`);
    return { id: rowId };
  });
  app.delete('/deployments/:id', { preHandler: allow('resources', 'delete') }, async (request) => {
    // Deleting would forget which months were billed.
    if (await one('SELECT 1 FROM deployment_invoices WHERE deployment_id = $1', [paramId(request)])) {
      throw new HttpError(409, 'This deployment has invoices. Set it to Ended instead.');
    }
    if (!(await one('DELETE FROM deployments WHERE id = $1 RETURNING id', [paramId(request)]))) throw new HttpError(404, 'Deployment not found');
    await logActivity(requireActor(request).id, 'deployment.deleted', `#${paramId(request)}`);
    return { ok: true };
  });

  /**
   * A draft invoice for one month of a deployment. The quantity (months, days or hours) is typed in;
   * taxes are added on the draft. The same month is not billed twice.
   */
  app.post('/deployments/:id/invoice', { preHandler: allow('invoices', 'create') }, async (request, reply) => {
    const actor = requireActor(request);
    if (!can(actor, 'resources', 'view') || !can(actor, 'rates', 'view')) throw new HttpError(403, 'You do not have permission for this');
    const rowId = paramId(request);
    const data = z
      .strictObject({
        month: z.string().regex(/^(19|20)\d{2}-(0[1-9]|1[0-2])$/, 'Choose a month'),
        quantity: z.string().regex(/^\d{1,5}(\.\d{1,2})?$/, 'Enter a quantity such as 1 or 22'),
      })
      .parse(request.body);
    const row = (await found(deploymentSelect, 'd', rowId, 'Deployment')) as unknown as {
      candidate: string;
      customerId: number;
      role: string;
      billRate: string | null;
      currencyId: number | null;
      status: string;
      startDate: string;
      endDate: string | null;
    };
    if (!row.billRate || !row.currencyId) throw new HttpError(409, 'Enter the rate charged to the client on this deployment first');
    if (row.status === 'proposed' || row.status === 'cancelled') throw new HttpError(409, 'This deployment never started');
    if (data.month < row.startDate.slice(0, 7) || (row.endDate && data.month > row.endDate.slice(0, 7))) {
      throw new HttpError(400, 'The deployment did not run in that month');
    }
    if (Number(data.quantity) <= 0) throw new HttpError(400, 'The quantity must be more than nothing');
    const first = `${data.month}-01`;
    const monthName = new Date(`${first}T00:00:00Z`).toLocaleString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
    const today = (await one<{ today: string }>('SELECT company_today() AS today'))!.today;
    const insert = await draftInvoice(actor, {
      customerId: row.customerId,
      currencyId: row.currencyId,
      issueDate: today,
      subject: `${row.candidate}, ${monthName}`.slice(0, 200),
      lines: [{ name: `${row.candidate}${row.role ? `, ${row.role}` : ''}`.slice(0, 200), description: monthName, quantity: data.quantity, rate: row.billRate }],
    });
    const invoiceId = await transaction(async (client) => {
      await client.query('SELECT 1 FROM deployments WHERE id = $1 FOR UPDATE', [rowId]);
      if ((await client.query('SELECT 1 FROM deployment_invoices WHERE deployment_id = $1 AND month = $2', [rowId, first])).rowCount) {
        throw new HttpError(409, 'That month already has an invoice for this deployment');
      }
      const made = await insert(client, actor.id);
      const documentId = made;
      await client.query('INSERT INTO deployment_invoices (deployment_id, month, document_id) VALUES ($1, $2, $3)', [rowId, first, documentId]);
      return documentId;
    });
    await logActivity(actor.id, 'deployment.invoiced', `#${rowId} ${data.month}`);
    return reply.code(201).send({ invoiceId });
  });

  // ---- Purchase orders ----

  app.get('/purchase-orders', { preHandler: allow('purchase_orders', 'view') }, (request) => {
    const filters = listQuery.extend({ within: z.coerce.number().int().min(0).max(366).optional() }).parse(request.query);
    const params: unknown[] = [];
    const where: string[] = [];
    if (filters.search) {
      const term = bind(params, likeTerm(filters.search));
      where.push(`(o.number ILIKE ${term} OR o.title ILIKE ${term} OR k.company ILIKE ${term} OR v.name ILIKE ${term})`);
    }
    if (filters.status === 'expired') where.push(`o.status = 'open' AND o.end_date < company_today()`);
    else if (filters.status) where.push(`o.status = ${bind(params, filters.status)}`);
    if (filters.within !== undefined) where.push(`o.status = 'open' AND o.end_date <= company_today() + ${bind(params, filters.within)}::int`);
    return paged(
      orderSelect,
      'purchase_orders o LEFT JOIN customers k ON k.id = o.customer_id LEFT JOIN vendors v ON v.id = o.vendor_id',
      where,
      params,
      "(o.status <> 'open'), o.end_date, o.id",
      filters.page,
    );
  });
  app.post('/purchase-orders', { preHandler: allow('purchase_orders', 'create') }, async (request, reply) => {
    const actor = requireActor(request);
    const data = orderShape.parse(request.body);
    const rowId = await transaction((client) =>
      insertRow(client, 'purchase_orders', orderColumns, { ...data, ownerId: data.ownerId === undefined ? actor.id : data.ownerId }),
    );
    await logActivity(actor.id, 'po.created', data.number);
    return reply.code(201).send({ id: rowId });
  });
  app.put('/purchase-orders/:id', { preHandler: allow('purchase_orders', 'edit') }, async (request) => {
    const rowId = paramId(request);
    const data = orderShape.parse(request.body);
    await found(orderSelect, 'o', rowId, 'Purchase order');
    await transaction(async (client) => {
      await client.query('SELECT 1 FROM purchase_orders WHERE id = $1 FOR UPDATE', [rowId]);
      // Deployments already quoting this order must still belong to it.
      const stray = await client.query(
        `SELECT 1 FROM deployments WHERE po_id = $1 AND NOT COALESCE(customer_id = $2::int, vendor_id = $3::int, false)`,
        [rowId, data.customerId, data.vendorId],
      );
      if (stray.rowCount) throw new HttpError(409, 'Deployments use this order, so its client or vendor cannot change');
      await updateRow(client, 'purchase_orders', orderColumns, rowId, data);
    });
    await logActivity(requireActor(request).id, 'po.updated', data.number);
    return { id: rowId };
  });
  app.delete('/purchase-orders/:id', { preHandler: allow('purchase_orders', 'delete') }, async (request) => {
    const rowId = paramId(request);
    const row = await deleteWithFiles('purchase_orders', rowId, () =>
      one<{ number: string }>('DELETE FROM purchase_orders WHERE id = $1 RETURNING number', [rowId]),
    );
    if (!row) throw new HttpError(404, 'Purchase order not found');
    await logActivity(requireActor(request).id, 'po.deleted', row.number);
    return { ok: true };
  });
  filesFor(app, '/purchase-orders/:id', 'purchase_orders', 'purchase_orders', 'purchase_orders');
}
