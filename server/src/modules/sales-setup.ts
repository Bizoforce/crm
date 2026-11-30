// Items, taxes, currencies, payment modes, and the choices the sales screens need.
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { fromCsv } from '../lib/csv.js';
import { one, pool, query, transaction } from '../lib/db.js';
import { companyProfile } from '../lib/company.js';
import { allow, HttpError, logActivity, requireActor } from '../lib/http.js';
import { can, type Actor } from '../lib/permissions.js';
import { bind, id, insertRow, likeTerm, page, paramId, staffName, text, updateRow, visibleSql } from '../lib/records.js';
import { DEFAULT_PREFIX, DOCUMENT_KINDS, numberFormat, salesDefaults, settingKey, settingValues } from '../lib/sales-settings.js';

export const amount = z.string().regex(/^\d{1,12}(\.\d{1,2})?$/, 'Enter an amount such as 1500 or 1500.50');

const itemShape = {
  name: text().min(1),
  description: text(2000),
  rate: amount,
  unit: text(30),
  groupId: id.nullable(),
  taxIds: z.array(id).max(5),
  hsn: text(20),
};
const ITEM_COLUMNS = { name: 'name', description: 'description', rate: 'rate', unit: 'unit', groupId: 'group_id', hsn: 'hsn' };

const days = z.union([z.literal(''), z.string().regex(/^\d{1,3}$/, 'Use a number of days')]);
const kindSettings = z.strictObject({
  prefix: z.string().max(20),
  padding: z.number().int().min(1).max(10),
  nextNumber: z.number().int().min(1).max(999_999_999),
  dueDays: days,
  terms: z.string().trim().max(5000),
  note: z.string().trim().max(5000),
});
const SIMPLE = ['paymentReceiptEmail', 'invoiceDueSoonDays', 'proposalReminderDays', 'contractExpiryReminderDays', 'contractSignReminderDays'] as const;

async function readSalesSettings() {
  const defaults = await salesDefaults();
  const stored = await settingValues([...SIMPLE, ...DOCUMENT_KINDS.flatMap((kind) => [settingKey(kind, 'Prefix'), settingKey(kind, 'Padding')])]);
  const counters = await query<{ kind: string; nextNumber: number }>('SELECT kind, next_number AS "nextNumber" FROM document_counters');
  const kinds = DOCUMENT_KINDS.map((kind) => [
    kind,
    {
      prefix: stored[settingKey(kind, 'Prefix')] ?? DEFAULT_PREFIX[kind],
      padding: Number(stored[settingKey(kind, 'Padding')] || 6),
      nextNumber: counters.find((row) => row.kind === kind)!.nextNumber,
      dueDays: defaults[kind].dueDays === null ? '' : String(defaults[kind].dueDays),
      terms: defaults[kind].terms,
      note: defaults[kind].note,
    },
  ]);
  return {
    ...Object.fromEntries(kinds),
    taxIds: defaults.taxIds,
    ...Object.fromEntries(SIMPLE.map((key) => [key, stored[key] ?? (key === 'paymentReceiptEmail' ? 'no' : '0')])),
  };
}

const taxSchema = z.strictObject({ name: text(40).min(1), rate: z.string().regex(/^(100(\.0{1,3})?|\d{1,2}(\.\d{1,3})?)$/, 'Enter a percentage') });
const currencySchema = z.strictObject({ code: z.string().regex(/^[A-Z]{3}$/, 'Use a three letter code'), symbol: text(5).min(1) });
const modeSchema = z.strictObject({ name: text(60).min(1) });

async function setItemTaxes(client: pg.PoolClient, itemId: number, taxIds?: number[]) {
  if (taxIds === undefined) return;
  await client.query('DELETE FROM item_taxes WHERE item_id = $1', [itemId]);
  for (const taxId of new Set(taxIds)) await client.query('INSERT INTO item_taxes (item_id, tax_id) VALUES ($1, $2)', [itemId, taxId]);
}

const SALES = ['proposals', 'estimates', 'invoices', 'credit_notes', 'expenses', 'subscriptions', 'contracts'] as const;
export const usesSales = (actor: Actor) =>
  SALES.some((feature) => ['view', 'view_own', 'create'].some((action) => can(actor, feature, action as 'view')));

export async function salesSetupRoutes(app: FastifyInstance) {
  app.get('/lookups', async (request) => {
    const actor = requireActor(request);
    if (!usesSales(actor) && !can(actor, 'items', 'view') && !can(actor, 'finance_setup', 'edit')) {
      throw new HttpError(403, 'You do not have permission for this');
    }
    const choices = async (kind: 'customers' | 'leads', column: string) => {
      if (!can(actor, kind, 'view') && !can(actor, kind, 'view_own')) return [];
      const params: unknown[] = [];
      return query(`SELECT r.id, r.${column} AS name FROM ${kind} r WHERE ${visibleSql(actor, kind, 'r', params)} ORDER BY r.${column} LIMIT 1000`, params);
    };
    const [currencies, taxes, modes, items, customers, leads] = await Promise.all([
      query('SELECT id, code, symbol, is_base AS "isBase" FROM currencies ORDER BY is_base DESC, code'),
      query('SELECT id, name, rate::text AS rate FROM taxes ORDER BY name, rate'),
      query('SELECT id, name, active, description, on_invoice AS "onInvoice" FROM payment_modes ORDER BY id'),
      query(
        `SELECT i.id, i.name, i.description, i.rate::text AS rate, i.unit, i.hsn,
           COALESCE((SELECT json_agg(x.tax_id) FROM item_taxes x WHERE x.item_id = i.id), '[]') AS "taxIds"
         FROM items i ORDER BY i.name LIMIT 1000`,
      ),
      choices('customers', 'company'),
      choices('leads', 'name'),
    ]);
    // Printed documents carry the company's own details, for people without access to Settings too.
    const company = await companyProfile();
    const [categories, contractTypes] = await Promise.all([
      query('SELECT id, name FROM expense_categories ORDER BY name'),
      query('SELECT id, name FROM contract_types ORDER BY name'),
    ]);
    const staff = usesSales(actor) ? await query(`SELECT s.id, ${staffName('s')} AS name FROM staff s WHERE s.active ORDER BY name`) : [];
    const defaults = await salesDefaults();
    return { currencies, taxes, modes, items, customers, leads, company, categories, contractTypes, staff, defaults };
  });

  app.get('/sales-settings', { preHandler: allow('finance_setup', 'edit') }, readSalesSettings);

  /** Numbering, document defaults, receipts and reminders. Only what is sent is changed. */
  app.put('/sales-settings', { preHandler: allow('finance_setup', 'edit') }, async (request) => {
    const actor = requireActor(request);
    const data = z
      .strictObject({
        proposal: kindSettings.partial(),
        estimate: kindSettings.partial(),
        invoice: kindSettings.partial(),
        credit_note: kindSettings.partial(),
        taxIds: z.array(id).max(5),
        paymentReceiptEmail: z.enum(['yes', 'no']),
        invoiceDueSoonDays: days,
        proposalReminderDays: days,
        contractExpiryReminderDays: days,
        contractSignReminderDays: days,
      })
      .partial()
      .parse(request.body);
    await transaction(async (client) => {
      const save = (key: string, value: string) =>
        client.query('INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [key, value]);
      for (const key of SIMPLE) {
        const value = data[key];
        if (value !== undefined) await save(key, value);
      }
      if (data.taxIds) await save('defaultTaxIds', [...new Set(data.taxIds)].join(','));
      for (const kind of DOCUMENT_KINDS) {
        const wanted = data[kind];
        if (!wanted) continue;
        if (wanted.prefix !== undefined) await save(settingKey(kind, 'Prefix'), wanted.prefix);
        if (wanted.padding !== undefined) await save(settingKey(kind, 'Padding'), String(wanted.padding));
        if (wanted.dueDays !== undefined) await save(settingKey(kind, 'DueDays'), wanted.dueDays);
        if (wanted.terms !== undefined) await save(settingKey(kind, 'Terms'), wanted.terms);
        if (wanted.note !== undefined) await save(settingKey(kind, 'Note'), wanted.note);
        if (wanted.nextNumber === undefined) continue;
        const counter = await client.query<{ next: number }>('SELECT next_number AS next FROM document_counters WHERE kind = $1 FOR UPDATE', [kind]);
        if (counter.rows[0].next === wanted.nextNumber) continue;
        // Refused when the number as it would be written today already exists. Later numbers
        // that collide are passed over when documents are made.
        const today = (await client.query<{ today: string }>('SELECT company_today() AS today')).rows[0].today;
        const label = (await numberFormat(client, kind, today)).label(wanted.nextNumber);
        if ((await client.query('SELECT 1 FROM documents WHERE kind = $1 AND full_number = $2', [kind, label])).rowCount) {
          throw new HttpError(409, `${label} already exists. Choose another next number.`);
        }
        await client.query('UPDATE document_counters SET next_number = $2 WHERE kind = $1', [kind, wanted.nextNumber]);
      }
    });
    await logActivity(actor.id, 'settings.sales', Object.keys(data).join(', '));
    return readSalesSettings();
  });

  app.get('/items', { preHandler: allow('items', 'view') }, async (request) => {
    const filters = z.object({ search: text().optional(), page }).parse(request.query);
    const params: unknown[] = [];
    const where = filters.search ? `i.name ILIKE ${bind(params, likeTerm(filters.search))}` : 'TRUE';
    const total = (await one<{ total: number }>(`SELECT count(*)::int AS total FROM items i WHERE ${where}`, params))!.total;
    const items = await query(
      `SELECT i.id, i.name, i.description, i.rate::text AS rate, i.unit, i.hsn, i.group_id AS "groupId",
         (SELECT g.name FROM item_groups g WHERE g.id = i.group_id) AS "group",
         COALESCE((SELECT json_agg(x.tax_id) FROM item_taxes x WHERE x.item_id = i.id), '[]') AS "taxIds"
       FROM items i WHERE ${where} ORDER BY i.name, i.id LIMIT 50 OFFSET ${bind(params, (filters.page - 1) * 50)}`,
      params,
    );
    const groups = await query('SELECT id, name FROM item_groups ORDER BY name');
    return { total, page: filters.page, items, groups };
  });

  /** Columns: name, rate, unit, description, group, hsn. All rows go in, or none do. */
  app.post('/items/import', { preHandler: allow('items', 'create') }, async (request) => {
    const upload = await request.file();
    if (!upload) throw new HttpError(400, 'Choose a CSV file');
    const rows = fromCsv((await upload.toBuffer()).toString('utf8'));
    await transaction(async (client) => {
      for (const [index, row] of rows.entries()) {
        const parsed = z
          .object({ name: itemShape.name, rate: itemShape.rate, unit: itemShape.unit, description: itemShape.description, hsn: itemShape.hsn })
          .safeParse({ name: row.name, rate: row.rate, unit: row.unit ?? '', description: row.description ?? '', hsn: row.hsn ?? '' });
        if (!parsed.success) throw new HttpError(400, `Row ${index + 2}: ${String(parsed.error.issues[0].path[0])} is not valid`);
        let groupId: number | null = null;
        if (row.group) {
          const group = await client.query<{ id: number }>(
            'INSERT INTO item_groups (name) VALUES ($1) ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name RETURNING id',
            [row.group.slice(0, 80)],
          );
          groupId = group.rows[0].id;
        }
        await insertRow(client, 'items', ITEM_COLUMNS, { ...parsed.data, groupId });
      }
    });
    await logActivity(requireActor(request).id, 'item.imported', `${rows.length} rows`);
    return { imported: rows.length };
  });

  app.post('/item-groups', { preHandler: allow('items', 'create') }, async (request, reply) => {
    const { name } = z.strictObject({ name: text(80).min(1) }).parse(request.body);
    await query('INSERT INTO item_groups (name) VALUES ($1)', [name]);
    return reply.code(201).send({ ok: true });
  });

  app.delete('/item-groups/:id', { preHandler: allow('items', 'delete') }, async (request) => {
    await query('DELETE FROM item_groups WHERE id = $1', [paramId(request)]);
    return { ok: true };
  });

  app.post('/items', { preHandler: allow('items', 'create') }, async (request, reply) => {
    const { taxIds, ...data } = z.strictObject(itemShape).partial().required({ name: true, rate: true }).parse(request.body);
    const itemId = await transaction(async (client) => {
      const created = await insertRow(client, 'items', ITEM_COLUMNS, data);
      await setItemTaxes(client, created, taxIds);
      return created;
    });
    await logActivity(requireActor(request).id, 'item.created', data.name);
    return reply.code(201).send({ id: itemId });
  });

  app.patch('/items/:id', { preHandler: allow('items', 'edit') }, async (request) => {
    const { taxIds, ...data } = z.strictObject(itemShape).partial().parse(request.body);
    const itemId = paramId(request);
    if (!(await one('SELECT 1 FROM items WHERE id = $1', [itemId]))) throw new HttpError(404, 'Item not found');
    await transaction(async (client) => {
      await updateRow(client, 'items', ITEM_COLUMNS, itemId, data);
      await setItemTaxes(client, itemId, taxIds);
    });
    await logActivity(requireActor(request).id, 'item.updated', `#${itemId}`);
    return { ok: true };
  });

  app.delete('/items/:id', { preHandler: allow('items', 'delete') }, async (request) => {
    // Documents keep their own copy of each line, so removing an item changes nothing already written.
    await query('DELETE FROM items WHERE id = $1', [paramId(request)]);
    await logActivity(requireActor(request).id, 'item.deleted', `#${paramId(request)}`);
    return { ok: true };
  });

  const setup = { preHandler: allow('finance_setup', 'edit') };

  for (const [path, table] of [['categories', 'expense_categories'], ['contract-types', 'contract_types']] as const) {
    app.post(`/${path}`, setup, async (request, reply) => {
      await insertRow(pool, table, { name: 'name' }, modeSchema.parse(request.body));
      return reply.code(201).send({ ok: true });
    });
    // Refused by the database while anything still uses it.
    app.delete(`/${path}/:id`, setup, async (request) => {
      await query(`DELETE FROM ${table} WHERE id = $1`, [paramId(request)]);
      return { ok: true };
    });
  }

  app.post('/taxes', setup, async (request, reply) => {
    const data = taxSchema.parse(request.body);
    await insertRow(pool, 'taxes', { name: 'name', rate: 'rate' }, data);
    return reply.code(201).send({ ok: true });
  });
  app.delete('/taxes/:id', setup, async (request) => {
    await query('DELETE FROM taxes WHERE id = $1', [paramId(request)]);
    return { ok: true };
  });

  app.post('/currencies', setup, async (request, reply) => {
    await insertRow(pool, 'currencies', { code: 'code', symbol: 'symbol' }, currencySchema.parse(request.body));
    return reply.code(201).send({ ok: true });
  });
  app.post('/currencies/:id/base', setup, async (request) => {
    const currencyId = paramId(request);
    await transaction(async (client) => {
      await client.query('UPDATE currencies SET is_base = false WHERE is_base');
      const result = await client.query('UPDATE currencies SET is_base = true WHERE id = $1', [currencyId]);
      if (result.rowCount === 0) throw new HttpError(404, 'Currency not found');
    });
    return { ok: true };
  });
  app.delete('/currencies/:id', setup, async (request) => {
    const removed = await one('DELETE FROM currencies WHERE id = $1 AND NOT is_base RETURNING id', [paramId(request)]);
    if (!removed) throw new HttpError(409, 'The base currency cannot be deleted');
    return { ok: true };
  });

  app.post('/modes', setup, async (request, reply) => {
    await insertRow(pool, 'payment_modes', { name: 'name' }, modeSchema.parse(request.body));
    return reply.code(201).send({ ok: true });
  });
  app.patch('/modes/:id', setup, async (request) => {
    const data = z.strictObject({ active: z.boolean(), description: z.string().trim().max(2000), onInvoice: z.boolean() }).partial().parse(request.body);
    await updateRow(pool, 'payment_modes', { active: 'active', description: 'description', onInvoice: 'on_invoice' }, paramId(request), data);
    return { ok: true };
  });
}
