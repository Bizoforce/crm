import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/lib/crypto.js';
import { migrate, one, pool, query } from '../src/lib/db.js';
import { repeatExpenses, repeatInvoices } from '../src/modules/recurring.js';

let app: Awaited<ReturnType<typeof buildApp>>;
const password = 'test-password-123';
let cookie = '';
let customerId = 0;
let currencyId = 0;

const call = async (method: 'GET' | 'POST' | 'PUT', url: string, payload?: object) => {
  const response = await app.inject({ method, url: `/api${url}`, payload, headers: { cookie } });
  return { status: response.statusCode, body: response.json() };
};

before(async () => {
  process.env.WEB_ORIGIN = 'http://localhost:4100';
  await migrate();
  app = await buildApp();
  await query(`INSERT INTO staff (email, first_name, last_name, password_hash, is_admin) VALUES ('a@example.test', 'A', 'B', $1, true)`, [
    await hashPassword(password),
  ]);
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'a@example.test', password } });
  cookie = `crm_session=${login.cookies[0].value}`;
  customerId = (await call('POST', '/customers', { company: 'Repeat Ltd' })).body.id;
  currencyId = (await one<{ id: number }>('SELECT id FROM currencies ORDER BY id LIMIT 1'))!.id;
});

after(async () => {
  await app.close();
  await pool.end();
});

const copies = (table: string, source: number) =>
  query<{ id: number; date: string; due: string | null }>(
    table === 'documents'
      ? 'SELECT id, issue_date AS date, due_date AS due FROM documents WHERE repeated_from = $1 ORDER BY id'
      : 'SELECT id, spent_on AS date, NULL AS due FROM expenses WHERE repeated_from = $1 ORDER BY id',
    [source],
  );

describe('repeating invoices', () => {
  it('copies on schedule, keeps month ends, and stops at the last date', async () => {
    const id = (
      await call('POST', '/sales/invoices', {
        customerId,
        currencyId,
        issueDate: '2099-01-31',
        dueDate: '2099-02-10',
        lines: [{ name: 'Retainer', quantity: '1', rate: '500' }],
      })
    ).body.id;
    assert.equal((await call('PUT', `/recurring/invoices/${id}`, { every: 1, unit: 'month', until: '2099-04-15' })).status, 200);

    await repeatInvoices('2099-02-27');
    assert.equal((await copies('documents', id)).length, 0);
    await repeatInvoices('2099-02-28');
    await repeatInvoices('2099-02-28');
    await repeatInvoices('2099-12-31');
    await repeatInvoices('2099-12-31');
    const made = await copies('documents', id);
    assert.deepEqual(
      made.map((row) => [row.date, row.due]),
      [
        ['2099-02-28', '2099-03-10'],
        ['2099-03-31', '2099-04-10'],
      ],
    );
    const copy = (await call('GET', `/sales/invoices/${made[0].id}`)).body;
    assert.equal(copy.total, '500.00');
    assert.equal(copy.status, 'draft');
    assert.equal(copy.repeatEvery, null);
    assert.equal((await call('PUT', `/recurring/invoices/${made[0].id}`, { every: 1, unit: 'month' })).status, 409);
  });

  it('does not create the past all at once', async () => {
    const id = (await call('POST', '/sales/invoices', { customerId, currencyId, issueDate: '2020-01-15', lines: [{ name: 'Old', quantity: '1', rate: '5' }] }))
      .body.id;
    await call('PUT', `/recurring/invoices/${id}`, { every: 1, unit: 'month' });
    const today = (await one<{ today: string }>('SELECT company_today() AS today'))!.today;
    await repeatInvoices(today);
    assert.ok((await copies('documents', id)).length <= 1);
    assert.ok((await copies('documents', id)).every((row) => row.date >= today));
  });
});

describe('repeating expenses', () => {
  it('copies without the receipt and can be switched off', async () => {
    const categoryId = (await one<{ id: number }>('SELECT id FROM expense_categories LIMIT 1'))!.id;
    const id = (await call('POST', '/expenses', { categoryId, currencyId, amount: '20', spentOn: '2099-01-01', vendor: 'Host' })).body.id;
    await call('PUT', `/recurring/expenses/${id}`, { every: 2, unit: 'week' });
    await repeatExpenses('2099-01-15');
    assert.deepEqual((await copies('expenses', id)).map((row) => row.date), ['2099-01-15']);
    await call('PUT', `/recurring/expenses/${id}`, { every: null });
    await repeatExpenses('2099-06-01');
    assert.equal((await copies('expenses', id)).length, 1);
  });
});
