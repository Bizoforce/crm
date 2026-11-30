import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/lib/crypto.js';
import { migrate, one, pool, query } from '../src/lib/db.js';
import { REPORTS } from '../src/modules/reports.js';

let app: Awaited<ReturnType<typeof buildApp>>;
const password = 'test-password-123';
const cookies: Record<string, string> = {};
let currencyId = 0;
let customerId = 0;

const call = async (who: string, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object) => {
  const response = await app.inject({ method, url: `/api${url}`, payload, headers: who ? { cookie: cookies[who] } : {} });
  return { status: response.statusCode, body: response.json() };
};

async function addPerson(who: string, admin: boolean) {
  await query(`INSERT INTO staff (email, first_name, last_name, password_hash, is_admin) VALUES ($1, $2, 'P', $3, $4)`, [
    `${who}@example.test`,
    who,
    await hashPassword(password),
    admin,
  ]);
  const response = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: `${who}@example.test`, password } });
  cookies[who] = `crm_session=${response.cookies[0].value}`;
}

const invoice = async (rate: string) => {
  const id = (await call('admin', 'POST', '/sales/invoices', { customerId, currencyId, issueDate: '2026-01-01', lines: [{ name: 'x', quantity: '1', rate }] }))
    .body.id;
  await call('admin', 'POST', `/sales/invoices/${id}/status`, { status: 'sent' });
  return id as number;
};

before(async () => {
  process.env.WEB_ORIGIN = 'http://localhost:4100';
  await migrate();
  app = await buildApp();
  await addPerson('admin', true);
  await addPerson('other', false);
  currencyId = (await one<{ id: number }>('SELECT id FROM currencies LIMIT 1'))!.id;
  customerId = (await call('admin', 'POST', '/customers', { company: 'Pays' })).body.id;
});

after(async () => {
  await app.close();
  await pool.end();
});

describe('batch payments', () => {
  it('records all or none', async () => {
    const first = await invoice('100');
    const second = await invoice('50');
    const send = (amount: string) =>
      call('admin', 'POST', '/sales/payments/batch', {
        mode: 'Cash',
        paidOn: '2026-01-02',
        payments: [
          { invoiceId: first, amount: '100' },
          { invoiceId: second, amount },
        ],
      });
    assert.equal((await send('60')).status, 400);
    assert.equal((await query('SELECT 1 FROM payments')).length, 0);
    assert.equal((await send('50')).status, 201);
    assert.equal((await query('SELECT 1 FROM payments')).length, 2);
  });
});

describe('public help articles', () => {
  it('are off until switched on, and never include drafts or internal ones', async () => {
    await call('admin', 'POST', '/knowledge/groups', { name: 'Start' });
    const groupId = (await one<{ id: number }>('SELECT id FROM kb_groups'))!.id;
    const add = async (title: string, published: boolean, internal: boolean) =>
      (await call('admin', 'POST', '/knowledge', { groupId, title, published, internal })).body.id;
    const open = await add('Open', true, false);
    const draft = await add('Draft', false, false);
    const inside = await add('Inside', true, true);

    assert.equal((await call('', 'GET', '/public/knowledge')).status, 404);
    assert.equal((await call('', 'GET', `/public/knowledge/${open}`)).status, 404);
    await app.inject({ method: 'PUT', url: '/api/settings', payload: { publicKnowledgeBase: 'yes' }, headers: { cookie: cookies.admin } });
    assert.deepEqual((await call('', 'GET', '/public/knowledge')).body.articles.map((a: { title: string }) => a.title), ['Open']);
    for (const hidden of [draft, inside]) assert.equal((await call('', 'GET', `/public/knowledge/${hidden}`)).status, 404);
  });
});

describe('notes, custom fields, filters, subscriptions and reports', () => {
  it('keeps project notes and project fields', async () => {
    assert.equal((await call('admin', 'POST', '/crm/setup/fields', { entity: 'task', label: 'Room', type: 'text', required: true })).status, 400);
    const field = (await call('admin', 'POST', '/crm/setup/fields', { entity: 'project', label: 'Site', type: 'text' })).body.id;
    const project = (await call('admin', 'POST', '/projects', { name: 'P' })).body.id;
    const saved = await call('admin', 'PATCH', `/projects/${project}`, { custom: { [field]: 'North' } });
    assert.equal(saved.body.custom[field], 'North');
    assert.equal((await call('admin', 'POST', `/projects/${project}/notes`, { body: 'Remember' })).body.length, 1);
    assert.equal((await call('other', 'POST', `/projects/${project}/notes`, { body: 'no' })).status, 403);
  });

  it('keeps saved filters private to their owner', async () => {
    const [saved] = (await call('admin', 'POST', '/saved-filters', { page: 'leads', name: 'Mine', filters: { state: 'lost' } })).body;
    assert.deepEqual((await call('other', 'GET', '/saved-filters?page=leads')).body, []);
    assert.equal((await call('other', 'DELETE', `/saved-filters/${saved.id}`)).status, 404);
  });

  it('edits what a subscription bills without touching the days to pay', async () => {
    const created = await call('admin', 'POST', '/subscriptions', {
      name: 'Care',
      customerId,
      currencyId,
      intervalMonths: 1,
      startDate: '2099-01-01',
      dueDays: 7,
      lines: [{ name: 'Care', quantity: '1', rate: '10' }],
    });
    assert.equal((await call('admin', 'PATCH', `/subscriptions/${created.body.id}`, { name: 'Care plus', lines: [{ name: 'Care', quantity: '1', rate: '20' }] })).status, 200);
    const [row] = (await call('admin', 'GET', '/subscriptions')).body;
    assert.equal(row.name, 'Care plus');
    assert.equal(row.lines[0].rate, '20');
    assert.equal(row.dueDays, 7);
  });

  it('runs every report', async () => {
    for (const key of Object.keys(REPORTS)) {
      assert.equal((await call('admin', 'GET', `/reports/${key}?from=2026-01-01&to=2026-12-31`)).status, 200, key);
    }
  });
});
