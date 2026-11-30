import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { after, before, describe, it } from 'node:test';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/lib/crypto.js';
import { migrate, one, pool, query } from '../src/lib/db.js';
import { runSubscriptions } from '../src/modules/subscriptions.js';

let app: Awaited<ReturnType<typeof buildApp>>;
const password = 'test-password-123';
const cookies: Record<string, string> = {};
const ids: Record<string, number> = {};

async function call(who: string | null, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object) {
  const response = await app.inject({ method, url: `/api${url}`, payload, headers: who ? { cookie: cookies[who] } : {} });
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

before(async () => {
  process.env.WEB_ORIGIN = 'http://localhost:4100';
  await migrate();
  app = await buildApp();
  await addPerson('admin', null);
  await addPerson('staff', { expenses: ['view_own', 'create', 'edit', 'delete'], contracts: ['view_own'] });
  ids.customer = (await call('admin', 'POST', '/customers', { company: 'Acme' })).body.id;
  ids.currency = (await one<{ id: number }>('SELECT id FROM currencies WHERE is_base'))!.id;
  ids.category = (await one<{ id: number }>('SELECT id FROM expense_categories LIMIT 1'))!.id;
});

after(async () => {
  await app.close();
  await pool.end();
  await rm('uploads-test', { recursive: true, force: true });
});

const expense = (extra: object = {}) => ({ categoryId: ids.category, amount: '250.50', currencyId: ids.currency, spentOn: '2026-01-05', ...extra });

describe('expenses', () => {
  it('keeps own expenses private and bills one only once', async () => {
    const mine = (await call('admin', 'POST', '/expenses', expense({ billable: true, customerId: ids.customer }))).body.id;
    assert.equal((await call('staff', 'GET', '/expenses')).body.total, 0);
    assert.equal((await call('staff', 'PATCH', `/expenses/${mine}`, { vendor: 'x' })).status, 404);
    assert.equal((await call('staff', 'POST', '/expenses', expense({ customerId: ids.customer }))).status, 400);
    assert.equal((await call('admin', 'POST', '/expenses', expense({ billable: true }))).status, 400);

    const results = await Promise.all([1, 2].map(() => call('admin', 'POST', `/expenses/${mine}/invoice`)));
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
    assert.equal((await query("SELECT id FROM documents WHERE kind = 'invoice'")).length, 1);
    const invoice = (await call('admin', 'GET', `/sales/invoices/${results.find((r) => r.status === 201)!.body.invoiceId}`)).body;
    assert.equal(invoice.total, '250.50');
    assert.equal((await call('admin', 'PATCH', `/expenses/${mine}`, { amount: '1' })).status, 409);
    assert.equal((await call('admin', 'DELETE', `/expenses/${mine}`)).status, 409);
  });
});

describe('subscriptions', () => {
  it('bills each period once, keeping month ends, even if run twice at once', async () => {
    const created = await call('admin', 'POST', '/subscriptions', {
      name: 'Support',
      customerId: ids.customer,
      currencyId: ids.currency,
      intervalMonths: 1,
      startDate: '2026-01-31',
      lines: [{ name: 'Support', quantity: '1', rate: '5000' }],
    });
    assert.equal(created.status, 201);
    await Promise.all([runSubscriptions('2026-01-31'), runSubscriptions('2026-01-31')]);
    await runSubscriptions('2026-02-28');
    await runSubscriptions('2026-03-31');
    await runSubscriptions('2026-03-31');
    const dates = await query<{ date: string }>('SELECT issue_date AS date FROM documents WHERE subscription_id = $1 ORDER BY id', [created.body.id]);
    assert.deepEqual(dates.map((r) => r.date), ['2026-01-31', '2026-02-28', '2026-03-31']);
    assert.equal((await call('admin', 'DELETE', `/subscriptions/${created.body.id}`)).status, 409);

    await call('admin', 'POST', `/subscriptions/${created.body.id}/status`, { status: 'paused' });
    assert.equal(await runSubscriptions('2027-01-01'), 0);
    assert.equal((await call('staff', 'GET', '/subscriptions')).status, 403);
  });
});

describe('contract signing', () => {
  const sign = (token: string, body: object) => call(null, 'POST', `/public/contracts/${token}`, body);

  it('signs once through the link, only for the text that was shown', async () => {
    const id = (
      await call('admin', 'POST', '/contracts', {
        subject: 'Care plan',
        customerId: ids.customer,
        currencyId: ids.currency,
        startDate: '2026-01-01',
        endDate: '2026-12-31',
        content: 'Version one',
      })
    ).body.id;
    assert.equal((await call('staff', 'POST', `/contracts/${id}/sign-link`)).status, 403);

    const first = (await call('admin', 'POST', `/contracts/${id}/sign-link`)).body.path.split('/').pop();
    const token = (await call('admin', 'POST', `/contracts/${id}/sign-link`)).body.path.split('/').pop();
    assert.equal((await call(null, 'GET', `/public/contracts/${first}`)).status, 404);
    assert.equal((await call(null, 'GET', '/public/contracts/short')).status, 404);
    assert.equal((await query('SELECT 1 FROM contracts WHERE sign_token_hash = $1', [token])).length, 0);

    const shown = (await call(null, 'GET', `/public/contracts/${token}`)).body;
    assert.equal(shown.id, undefined);
    await call('admin', 'PATCH', `/contracts/${id}`, { content: 'Version two' });
    assert.equal((await sign(token, { name: 'Asha Rao', agree: true, fingerprint: shown.fingerprint })).status, 409);

    const fresh = (await call(null, 'GET', `/public/contracts/${token}`)).body;
    assert.equal((await sign(token, { name: 'Asha Rao', agree: false, fingerprint: fresh.fingerprint })).status, 400);
    assert.equal((await sign(token, { name: 'Asha Rao', agree: true, fingerprint: fresh.fingerprint })).status, 200);
    assert.equal((await sign(token, { name: 'Someone Else', agree: true, fingerprint: fresh.fingerprint })).status, 409);

    assert.equal((await call('admin', 'PATCH', `/contracts/${id}`, { content: 'Version three' })).status, 409);
    assert.equal((await call('admin', 'DELETE', `/contracts/${id}`)).status, 409);
    assert.equal((await call('admin', 'POST', `/contracts/${id}/renew`, { newEnd: '2026-06-01' })).status, 400);
    assert.equal((await call('admin', 'POST', `/contracts/${id}/renew`, { newEnd: '2027-12-31' })).body.endDate, '2027-12-31');
  });
});
