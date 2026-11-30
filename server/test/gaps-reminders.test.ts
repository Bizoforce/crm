// Reminders on records, and what the calendar shows.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/lib/crypto.js';
import { migrate, one, pool } from '../src/lib/db.js';

let app: Awaited<ReturnType<typeof buildApp>>;
const password = 'test-password-123';
const cookies: Record<string, string> = {};
const people: Record<string, number> = {};

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
const call = async (who: string, method: Method, url: string, payload?: object) => {
  const response = await app.inject({ method, url: `/api${url}`, payload, headers: { cookie: cookies[who] } });
  return { status: response.statusCode, body: response.json() };
};

async function addPerson(who: string, permissions: object | null) {
  const role = permissions
    ? (await one<{ id: number }>('INSERT INTO roles (name, permissions) VALUES ($1, $2) RETURNING id', [who, permissions]))!.id
    : null;
  people[who] = (await one<{ id: number }>(
    `INSERT INTO staff (email, first_name, last_name, password_hash, is_admin, role_id) VALUES ($1, $2, 'P', $3, $4, $5) RETURNING id`,
    [`${who}@example.test`, who, await hashPassword(password), who === 'admin', role],
  ))!.id;
  const response = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: `${who}@example.test`, password } });
  cookies[who] = `crm_session=${response.cookies[0].value}`;
}

before(async () => {
  process.env.WEB_ORIGIN = 'http://localhost:4100';
  await migrate();
  app = await buildApp();
  await addPerson('admin', null);
  await addPerson('sam', { leads: ['view_own'] });
});

after(async () => {
  await app.close();
  await pool.end();
});

describe('reminders', () => {
  it('are listed, changed and removed only by those entitled', async () => {
    const lead = (await call('admin', 'POST', '/leads', { name: 'Hidden' })).body.id;
    const body = { text: 'Ring', remindAt: '2030-01-05T10:00:00.000Z', leadId: lead };
    assert.equal((await call('sam', 'POST', '/reminders', body)).status, 404);
    assert.equal((await call('sam', 'GET', `/reminders?leadId=${lead}`)).status, 404);
    const [made] = (await call('admin', 'POST', '/reminders', body)).body;
    assert.equal(made.text, 'Ring');
    assert.equal((await call('sam', 'PATCH', `/reminders/${made.id}`, { text: 'Mine now' })).status, 404);
    assert.equal((await call('sam', 'DELETE', `/reminders/${made.id}`)).status, 404);
    assert.equal((await call('admin', 'PATCH', `/reminders/${made.id}`, { text: 'Ring twice' })).status, 200);
    assert.equal((await call('admin', 'GET', `/reminders?leadId=${lead}`)).body[0].text, 'Ring twice');
    assert.equal((await call('admin', 'DELETE', `/reminders/${made.id}`)).status, 200);
  });

  it('go on sales documents and contracts, and show on the calendar with their dates', async () => {
    const customer = (await call('admin', 'POST', '/customers', { company: 'Acme' })).body.id;
    const currency = (await one<{ id: number }>('SELECT id FROM currencies WHERE is_base'))!.id;
    const invoice = (
      await call('admin', 'POST', '/sales/invoices', {
        customerId: customer,
        currencyId: currency,
        issueDate: '2030-01-01',
        dueDate: '2030-01-20',
        lines: [{ name: 'Work', quantity: '1', rate: '100' }],
      })
    ).body.id;
    await call('admin', 'POST', `/sales/invoices/${invoice}/status`, { status: 'sent' });
    const contract = (await call('admin', 'POST', '/contracts', { subject: 'Staffing', customerId: customer, currencyId: currency, startDate: '2030-01-02', endDate: '2030-01-28' })).body.id;

    const remind = { text: 'Chase', remindAt: '2030-01-10T06:00:00.000Z' };
    assert.equal((await call('sam', 'POST', '/reminders', { ...remind, documentId: invoice })).status, 404);
    assert.equal((await call('sam', 'POST', '/reminders', { ...remind, contractId: contract })).status, 404);
    assert.equal((await call('admin', 'POST', '/reminders', { ...remind, documentId: invoice })).status, 201);
    assert.equal((await call('admin', 'POST', '/reminders', { ...remind, contractId: contract })).status, 201);
    assert.equal((await call('admin', 'GET', '/planner/reminders')).body.find((item: { href: string }) => item.href === `/sales/invoices/${invoice}`).text, 'Chase');

    const month = '/planner/calendar?from=2030-01-01&to=2030-01-31';
    const calendar = (await call('admin', 'GET', month)).body;
    assert.equal(calendar.reminders.length, 2);
    assert.equal(calendar.invoices[0].date, '2030-01-20');
    assert.deepEqual(calendar.contracts.map((item: { what: string }) => item.what), ['starts', 'ends']);
    const theirs = (await call('sam', 'GET', month)).body;
    assert.deepEqual([theirs.reminders, theirs.invoices, theirs.contracts], [[], [], []]);
  });

  it('keeps event times and descriptions and lets only the owner edit', async () => {
    const event = { title: 'Interview', from: '2030-02-01', to: '2030-02-01', startTime: '11:00', endTime: '12:00', description: 'Room 2', isPublic: true };
    const id = (await call('admin', 'POST', '/planner/events', event)).body.id;
    assert.equal((await call('sam', 'PUT', `/planner/events/${id}`, event)).status, 404);
    assert.equal((await call('admin', 'PUT', `/planner/events/${id}`, { ...event, title: 'Interviews' })).status, 200);
    const [shown] = (await call('sam', 'GET', '/planner/calendar?from=2030-02-01&to=2030-02-02')).body.events;
    assert.deepEqual([shown.title, shown.startTime, shown.description], ['Interviews', '11:00', 'Room 2']);
    assert.equal((await call('admin', 'POST', '/planner/events', { ...event, endTime: '09:00' })).status, 400);
  });

  it('keeps to-dos in the order chosen', async () => {
    await call('admin', 'POST', '/planner/todos', { text: 'one' });
    const [first, second] = (await call('admin', 'POST', '/planner/todos', { text: 'two' })).body;
    const ordered = (await call('admin', 'POST', '/planner/todos/order', { ids: [second.id, first.id] })).body;
    assert.deepEqual(ordered.map((item: { text: string }) => item.text), ['two', 'one']);
    const edited = (await call('admin', 'PATCH', `/planner/todos/${first.id}`, { text: 'uno' })).body;
    assert.equal(edited[1].text, 'uno');
    await call('sam', 'POST', '/planner/todos/order', { ids: [first.id] });
    assert.equal((await call('admin', 'GET', '/planner/todos')).body[1].text, 'uno');
  });
});

describe('dashboard status overview', () => {
  it('counts documents by state, only for those who may see them', async () => {
    const mine = (await call('admin', 'GET', '/dashboard/sales-overview')).body;
    assert.equal(mine.invoices.reduce((sum: number, group: { count: number }) => sum + group.count, 0), 1);
    assert.deepEqual((await call('sam', 'GET', '/dashboard/sales-overview')).body, { invoices: null, estimates: null });
  });
});
