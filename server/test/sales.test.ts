import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/lib/crypto.js';
import { migrate, one, pool, query } from '../src/lib/db.js';
import { calculate, fromUnits, roundDiv } from '../src/lib/money.js';

let app: Awaited<ReturnType<typeof buildApp>>;
const password = 'test-password-123';
const cookies: Record<string, string> = {};
const ids: Record<string, number> = {};

async function call(who: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) {
  const response = await app.inject({ method, url: `/api${url}`, payload, headers: { cookie: cookies[who] } });
  return { status: response.statusCode, body: response.json() };
}

async function addPerson(who: string, permissions: object | null) {
  const role = permissions
    ? (await one<{ id: number }>('INSERT INTO roles (name, permissions) VALUES ($1, $2) RETURNING id', [who, permissions]))!.id
    : null;
  await query(`INSERT INTO staff (email, first_name, last_name, password_hash, is_admin, role_id) VALUES ($1, $2, 'P', $3, $4, $5)`, [
    `${who}@example.test`,
    who,
    await hashPassword(password),
    who === 'admin',
    role,
  ]);
  const response = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: `${who}@example.test`, password } });
  cookies[who] = `crm_session=${response.cookies[0].value}`;
}

const doc = (extra: object = {}, line: object = {}) => ({
  customerId: ids.customer,
  currencyId: ids.currency,
  issueDate: '2030-01-10',
  lines: [{ name: 'Service', quantity: '1', rate: '1000', ...line }],
  ...extra,
});

async function sentInvoice(rate = '1000') {
  const created = (await call('admin', 'POST', '/sales/invoices', doc({}, { rate }))).body.id;
  await call('admin', 'POST', `/sales/invoices/${created}/status`, { status: 'sent' });
  return created as number;
}
const pay = (invoice: number, amount: string) =>
  call('admin', 'POST', `/sales/invoices/${invoice}/payments`, { amount, paidOn: '2030-01-11', mode: 'UPI' });

before(async () => {
  process.env.WEB_ORIGIN = 'http://localhost:4100';
  await migrate();
  app = await buildApp();
  await addPerson('admin', null);
  await addPerson('seller', { invoices: ['view_own', 'create', 'edit', 'delete'], customers: ['view_own', 'create'] });
  ids.customer = (await call('admin', 'POST', '/customers', { company: 'Acme', city: 'Pune' })).body.id;
  ids.currency = (await one<{ id: number }>("SELECT id FROM currencies WHERE code = 'INR'"))!.id;
  for (const [name, rate] of [['CGST', '9'], ['SGST', '9']]) await call('admin', 'POST', '/finance/taxes', { name, rate });
  ids.cgst = (await one<{ id: number }>("SELECT id FROM taxes WHERE name = 'CGST'"))!.id;
  ids.sgst = (await one<{ id: number }>("SELECT id FROM taxes WHERE name = 'SGST'"))!.id;
});

after(async () => {
  await app.close();
  await pool.end();
});

describe('money rules', () => {
  const gst = [{ name: 'CGST', rate: '9' }, { name: 'SGST', rate: '9' }];

  it('rounds halves away from zero', () => {
    assert.equal(roundDiv(15n, 10n), 2n);
    assert.equal(roundDiv(-15n, 10n), -2n);
    assert.equal(fromUnits(-5n), '-0.05');
  });

  it('avoids floating point errors', () => {
    const result = calculate(
      [{ quantity: '3', rate: '0.10', taxes: [] }, { quantity: '1', rate: '0.20', taxes: [] }],
      { type: 'percent', value: '0' },
      '0',
    );
    assert.equal(result.total, '0.50');
    assert.equal(calculate([{ quantity: '1.005', rate: '100', taxes: [] }], { type: 'percent', value: '0' }, '0').total, '100.50');
  });

  it('discounts before tax and rounds each tax once over all lines', () => {
    const lines = [{ quantity: '1', rate: '33.35', taxes: gst }, { quantity: '1', rate: '33.35', taxes: gst }];
    const result = calculate(lines, { type: 'percent', value: '10' }, '-0.04');
    assert.equal(result.subtotal, '66.70');
    assert.equal(result.discountTotal, '6.67');
    assert.deepEqual(result.taxLines.map((t) => t.amount), ['5.40', '5.40']);
    assert.equal(result.total, '70.79');
  });

  it('refuses a discount above the subtotal and a negative total', () => {
    const lines = [{ quantity: '1', rate: '10', taxes: [] }];
    assert.throws(() => calculate(lines, { type: 'amount', value: '11' }, '0'));
    assert.throws(() => calculate(lines, { type: 'percent', value: '0' }, '-11'));
  });
});

describe('documents', () => {
  it('works out totals on the server and ignores none sent by the client', async () => {
    const refused = await call('admin', 'POST', '/sales/invoices', { ...doc(), total: '1' });
    assert.equal(refused.status, 400);
    const created = await call('admin', 'POST', '/sales/invoices', doc({}, { quantity: '2', taxIds: [ids.cgst, ids.sgst] }));
    const invoice = (await call('admin', 'GET', `/sales/invoices/${created.body.id}`)).body;
    assert.equal(invoice.total, '2360.00');
    assert.equal(invoice.state, 'draft');
    assert.match(invoice.number, /^INV-\d{6}$/);
    assert.equal(invoice.clientAddress, 'Pune');
  });

  it('numbers without gaps or duplicates under concurrency, and a failed save uses none', async () => {
    const before = (await one<{ n: number }>("SELECT next_number AS n FROM document_counters WHERE kind = 'estimate'"))!.n;
    assert.equal((await call('admin', 'POST', '/sales/estimates', doc({ currencyId: 999 }))).status, 409);
    const made = await Promise.all(Array.from({ length: 8 }, () => call('admin', 'POST', '/sales/estimates', doc())));
    assert.ok(made.every((r) => r.status === 201));
    const numbers = await query<{ number: number }>("SELECT number FROM documents WHERE kind = 'estimate' ORDER BY number");
    assert.deepEqual(numbers.map((r) => r.number), Array.from({ length: 8 }, (_, i) => before + i));
  });

  it('hides documents from view-own staff and from the wrong kind', async () => {
    const invoice = await sentInvoice();
    assert.equal((await call('seller', 'GET', `/sales/invoices/${invoice}`)).status, 404);
    assert.equal((await call('seller', 'GET', '/sales/invoices')).body.total, 0);
    assert.equal((await call('seller', 'POST', '/sales/invoices', doc())).status, 400); // not their customer
    assert.equal((await call('seller', 'GET', '/sales/estimates')).status, 403);
    assert.equal((await call('admin', 'GET', `/sales/estimates/${invoice}`)).status, 404);
    assert.equal((await call('admin', 'GET', '/sales/constructor')).status, 404);
  });

  it('converts an estimate to an invoice only once, then locks it', async () => {
    const estimate = (await call('admin', 'POST', '/sales/estimates', doc())).body.id;
    const results = await Promise.all([1, 2].map(() => call('admin', 'POST', `/sales/estimates/${estimate}/convert`, { to: 'invoice' })));
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
    assert.equal((await call('admin', 'PUT', `/sales/estimates/${estimate}`, doc())).status, 409);
    assert.equal((await call('admin', 'DELETE', `/sales/estimates/${estimate}`)).status, 409);
    assert.equal((await call('admin', 'GET', `/sales/estimates/${estimate}`)).body.state, 'accepted');
  });
});

describe('payments and credit', () => {
  it('never takes more than the balance, even from simultaneous requests', async () => {
    const draft = (await call('admin', 'POST', '/sales/invoices', doc())).body.id;
    assert.equal((await pay(draft, '10')).status, 409);

    const invoice = await sentInvoice();
    assert.equal((await pay(invoice, '1000.01')).status, 400);
    assert.equal((await pay(invoice, '0')).status, 400);
    const both = await Promise.all([pay(invoice, '700'), pay(invoice, '700')]);
    assert.deepEqual(both.map((r) => r.status).sort(), [201, 400]);
    let state = (await call('admin', 'GET', `/sales/invoices/${invoice}`)).body;
    assert.equal(state.balance, '300.00');
    assert.equal(state.state, 'partially_paid');
    assert.equal((await call('admin', 'POST', `/sales/invoices/${invoice}/status`, { status: 'cancelled' })).status, 409);
    assert.equal((await call('admin', 'PUT', `/sales/invoices/${invoice}`, doc())).status, 409);
    await pay(invoice, '300');
    state = (await call('admin', 'GET', `/sales/invoices/${invoice}`)).body;
    assert.equal(state.state, 'paid');
  });

  it('applies and refunds credit within both limits, and the statement adds up', async () => {
    ids.customer = (await call('admin', 'POST', '/customers', { company: 'Statement Co' })).body.id;
    const invoice = await sentInvoice('1000');
    const note = (await call('admin', 'POST', '/sales/credit-notes', doc({}, { rate: '400' }))).body.id;
    const apply = (amount: string, invoiceId = invoice) => call('admin', 'POST', `/sales/credit-notes/${note}/apply`, { invoiceId, amount });
    assert.equal((await apply('100')).status, 409); // still a draft
    await call('admin', 'POST', `/sales/credit-notes/${note}/status`, { status: 'sent' });
    assert.equal((await apply('401')).status, 400);
    assert.equal((await apply('300')).status, 200);
    const refund = (amount: string) =>
      call('admin', 'POST', `/sales/credit-notes/${note}/refunds`, { amount, refundedOn: '2030-01-12', mode: 'UPI' });
    assert.equal((await refund('101')).status, 400);
    assert.equal((await refund('100')).status, 201);
    assert.equal((await call('admin', 'GET', `/sales/credit-notes/${note}`)).body.state, 'closed');
    await pay(invoice, '700');

    const statement = (await call('admin', 'GET', `/sales/statement?customer=${ids.customer}`)).body;
    // 1000 invoiced − 400 credited + 100 refunded − 700 paid
    assert.equal(statement.rows.at(-1).balance, '0.00');
    assert.equal((await call('admin', 'DELETE', `/customers/${ids.customer}`)).status, 409);
  });
});
