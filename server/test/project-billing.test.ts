import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/lib/crypto.js';
import { migrate, one, pool } from '../src/lib/db.js';

let app: Awaited<ReturnType<typeof buildApp>>;
const password = 'test-password-123';
const cookies: Record<string, string> = {};
let customerId = 0;
let currencyId = 0;

const call = async (who: string, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object) => {
  const response = await app.inject({ method, url: `/api${url}`, payload, headers: { cookie: cookies[who] } });
  return { status: response.statusCode, body: response.json() };
};

async function addPerson(who: string, permissions: object | null) {
  const role = permissions
    ? (await one<{ id: number }>('INSERT INTO roles (name, permissions) VALUES ($1, $2) RETURNING id', [who, permissions]))!.id
    : null;
  await one(
    `INSERT INTO staff (email, first_name, last_name, password_hash, is_admin, role_id) VALUES ($1, $2, 'P', $3, $4, $5) RETURNING id`,
    [`${who}@example.test`, who, await hashPassword(password), who === 'admin', role],
  );
  const response = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: `${who}@example.test`, password } });
  cookies[who] = `crm_session=${response.cookies[0].value}`;
}

const logHours = (task: number, from: string, to: string) =>
  call('admin', 'POST', `/tasks/${task}/time`, { startedAt: `2026-03-01T${from}:00Z`, endedAt: `2026-03-01T${to}:00Z` });

before(async () => {
  process.env.WEB_ORIGIN = 'http://localhost:4100';
  await migrate();
  app = await buildApp();
  await addPerson('admin', null);
  await addPerson('member', { projects: ['view'] });
  customerId = (await call('admin', 'POST', '/customers', { company: 'Bill Me' })).body.id;
  currencyId = (await one<{ id: number }>('SELECT id FROM currencies ORDER BY id LIMIT 1'))!.id;
});

after(async () => {
  await app.close();
  await pool.end();
});

describe('project billing', () => {
  it('bills time and expenses once, and frees them when the draft is deleted', async () => {
    const project = (await call('admin', 'POST', '/projects', { name: 'Build', customerId, billingType: 'project_hours', billingRate: '100', currencyId })).body.id;
    const task = (await call('admin', 'POST', '/tasks', { title: 'Design', projectId: project })).body.id;
    const free = (await call('admin', 'POST', '/tasks', { title: 'Free', projectId: project, billable: false })).body.id;
    await logHours(task, '09:00', '10:30');
    await logHours(free, '11:00', '12:00');
    const categoryId = (await one<{ id: number }>('SELECT id FROM expense_categories LIMIT 1'))!.id;
    await call('admin', 'POST', '/expenses', { categoryId, currencyId, amount: '25', spentOn: '2026-03-01', projectId: project, customerId, billable: true });

    assert.equal((await call('member', 'GET', `/projects/${project}`)).body.billing, undefined);
    assert.equal((await call('member', 'POST', `/projects/${project}/invoice`, {})).status, 403);

    const made = await call('admin', 'POST', `/projects/${project}/invoice`, {});
    assert.equal(made.status, 201);
    const invoice = (await call('admin', 'GET', `/sales/invoices/${made.body.invoiceId}`)).body;
    assert.equal(invoice.total, '175.00');
    assert.equal(invoice.lines.length, 2);
    assert.equal((await call('admin', 'POST', `/projects/${project}/invoice`, {})).status, 409);

    const entry = (await call('admin', 'GET', `/tasks/${task}`)).body.time[0];
    assert.equal((await call('admin', 'DELETE', `/tasks/${task}/time/${entry.id}`)).status, 409);

    assert.equal((await call('admin', 'DELETE', `/sales/invoices/${made.body.invoiceId}`)).status, 200);
    assert.equal((await call('admin', 'POST', `/projects/${project}/invoice`, {})).status, 201);
  });

  it('uses each task’s rate, and bills a fixed price only once', async () => {
    const project = (await call('admin', 'POST', '/projects', { name: 'Rates', customerId, billingType: 'task_hours', currencyId })).body.id;
    const task = (await call('admin', 'POST', '/tasks', { title: 'Senior', projectId: project, hourlyRate: '200' })).body.id;
    await logHours(task, '09:00', '09:30');
    const made = (await call('admin', 'POST', `/projects/${project}/invoice`, {})).body.invoiceId;
    assert.equal((await call('admin', 'GET', `/sales/invoices/${made}`)).body.total, '100.00');

    const fixed = (await call('admin', 'POST', '/projects', { name: 'Fixed', customerId, billingType: 'fixed', billingRate: '900', currencyId })).body.id;
    assert.equal((await call('admin', 'POST', `/projects/${fixed}/invoice`, {})).status, 201);
    assert.equal((await call('admin', 'POST', `/projects/${fixed}/invoice`, {})).status, 409);
  });
});
