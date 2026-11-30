import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/lib/crypto.js';
import { migrate, one, pool, query } from '../src/lib/db.js';
import { REPORTS } from '../src/modules/reports.js';

let app: Awaited<ReturnType<typeof buildApp>>;
const password = 'test-password-123';
const cookies: Record<string, string> = {};
const ids: Record<string, number> = {};

async function call(who: string | null, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: object) {
  const response = await app.inject({ method, url: `/api${url}`, payload, headers: who ? { cookie: cookies[who] } : {} });
  const isJson = response.headers['content-type']?.toString().includes('json');
  return { status: response.statusCode, body: isJson ? response.json() : response.body };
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

const range = 'from=2030-01-01&to=2030-12-31';
const report = async (key: string) => (await call('admin', 'GET', `/reports/${key}?${range}`)).body.rows;

async function sent(kind: 'invoices' | 'credit-notes', rate: string) {
  const created = (
    await call('admin', 'POST', `/sales/${kind}`, {
      customerId: ids.customer,
      currencyId: ids.currency,
      issueDate: '2030-03-15',
      lines: [{ name: 'Work', quantity: '1', rate, taxIds: [ids.tax] }],
    })
  ).body.id;
  await call('admin', 'POST', `/sales/${kind}/${created}/status`, { status: 'sent' });
  return created as number;
}

before(async () => {
  process.env.WEB_ORIGIN = 'http://localhost:4100';
  await migrate();
  app = await buildApp();
  await addPerson('admin', null);
  await addPerson('plain', {});
  ids.customer = (await call('admin', 'POST', '/customers', { company: '=Acme' })).body.id;
  ids.currency = (await one<{ id: number }>('SELECT id FROM currencies WHERE is_base'))!.id;
  await call('admin', 'POST', '/finance/taxes', { name: 'GST', rate: '18' });
  ids.tax = (await one<{ id: number }>('SELECT id FROM taxes'))!.id;
  const invoice = await sent('invoices', '1000');
  await sent('credit-notes', '100');
  await call('admin', 'POST', `/sales/invoices/${invoice}/payments`, { amount: '500', paidOn: '2030-03-20', mode: 'UPI' });
  // A draft must not appear in any sales figure.
  await call('admin', 'POST', '/sales/invoices', {
    customerId: ids.customer,
    currencyId: ids.currency,
    issueDate: '2030-03-15',
    lines: [{ name: 'Draft', quantity: '1', rate: '99999' }],
  });
});

after(async () => {
  await app.close();
  await pool.end();
});

describe('reports', () => {
  it('runs every report and refuses people without permission', async () => {
    for (const key of Object.keys(REPORTS)) {
      assert.equal((await call('admin', 'GET', `/reports/${key}?${range}`)).status, 200, key);
      assert.equal((await call('plain', 'GET', `/reports/${key}?${range}`)).status, 403, key);
    }
    assert.equal((await call('admin', 'GET', `/reports/constructor?${range}`)).status, 404);
  });

  it('adds up sales, tax net of credit notes, and money received', async () => {
    assert.deepEqual(await report('sales-by-month'), [{ month: '2030-03', currency: 'INR', invoices: 1, net: '1000.00', tax: '180.00', total: '1180.00' }]);
    assert.equal((await report('tax-summary'))[0].amount, '162.00');
    assert.equal((await report('income-vs-expenses'))[0].net, '500.00');
    assert.equal((await report('invoice-register'))[0].balance, '680.00');
  });

  it('exports CSV without letting a name become a formula', async () => {
    const csv = (await call('admin', 'GET', `/reports/sales-by-customer?${range}&format=csv`)).body;
    assert.match(csv, /^Customer,Currency/);
    assert.ok(csv.includes("'=Acme"));
  });
});

describe('goals, announcements and newsfeed', () => {
  it('measures a goal from real records', async () => {
    const goal = { title: 'Q1', kind: 'collected', target: '1000', startDate: '2030-01-01', endDate: '2030-03-31' };
    assert.equal((await call('admin', 'POST', '/extras/goals', goal)).status, 400);
    await call('admin', 'POST', '/extras/goals', { ...goal, currencyId: ids.currency });
    const [found] = (await call('admin', 'GET', '/extras/goals')).body;
    assert.deepEqual([found.achieved, found.percent], ['500.00', 50]);
    assert.equal((await call('plain', 'GET', '/extras/goals')).status, 403);
  });

  it('lets only permitted people announce, and only authors remove posts', async () => {
    const notice = { title: 'Holiday', showStaff: true, showPortal: false };
    assert.equal((await call('plain', 'POST', '/extras/announcements', notice)).status, 403);
    await call('admin', 'POST', '/extras/announcements', notice);
    assert.equal((await call('plain', 'GET', '/extras/announcements')).body[0].dismissed, false);
    const feed = (await call('admin', 'POST', '/extras/posts', { body: 'Hello' })).body;
    assert.equal((await call('plain', 'DELETE', `/extras/posts/${feed[0].id}`)).status, 404);
    assert.equal((await call(null, 'GET', '/extras/posts')).status, 401);
  });
});

describe('surveys', () => {
  it('accepts only valid answers to its own questions', async () => {
    const created = await call('admin', 'POST', '/extras/surveys', {
      title: 'Feedback',
      questions: [
        { text: 'Rate us', type: 'rating', required: true },
        { text: 'Pick', type: 'choice', options: ['A', 'B'] },
      ],
    });
    const token = (await one<{ token: string }>('SELECT token FROM surveys'))!.token;
    const shown = (await call(null, 'GET', `/public/surveys/${token}`)).body;
    const [rating, pick] = shown.questions.map((q: { id: number }) => q.id);
    const answer = (answers: object, extra: object = {}) => call(null, 'POST', `/public/surveys/${token}`, { answers, ...extra });
    assert.equal((await answer({})).status, 400);
    assert.equal((await answer({ [rating]: '9' })).status, 400);
    assert.equal((await answer({ [rating]: '4', [pick]: 'C' })).status, 400);
    assert.equal((await answer({ [rating]: '4', 999999: 'x' })).status, 400);
    assert.equal((await answer({ [rating]: '4' }, { website: 'bot' })).status, 201);
    assert.equal((await answer({ [rating]: '4', [pick]: 'A' })).status, 201);
    const results = (await call('admin', 'GET', `/extras/surveys/${created.body.id}`)).body;
    assert.equal(results.total, 1);
    assert.deepEqual(results.results[0].counts, { 4: 1 });
    await call('admin', 'PATCH', `/extras/surveys/${created.body.id}`, { active: false });
    assert.equal((await call(null, 'GET', `/public/surveys/${token}`)).status, 404);
  });
});
