// The portal's self-service: a contact only ever reaches their own company, and never hands
// out more than they have.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/lib/crypto.js';
import { migrate, one, pool, query } from '../src/lib/db.js';

let app: Awaited<ReturnType<typeof buildApp>>;
const password = 'test-password-123';
const cookies: Record<string, string> = {};
const ids: Record<string, number> = {};

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
async function call(who: string | null, method: Method, url: string, payload?: object) {
  const response = await app.inject({ method, url: `/api${url}`, payload, headers: who ? { cookie: cookies[who] } : {} });
  return { status: response.statusCode, body: response.json(), cookies: response.cookies };
}

async function setUp(who: string, path: string) {
  const done = await call(null, 'POST', `/portal/setup/${path.split('/').pop()}`, { password });
  cookies[who] = `crm_portal=${done.cookies[0].value}`;
}

async function customerWithContact(name: string, access: string[]) {
  const customer = (await call('admin', 'POST', '/customers', { company: name })).body.id;
  await call('admin', 'POST', `/customers/${customer}/contacts`, { firstName: name, email: `${name}@example.test` });
  const contact = (await one<{ id: number }>('SELECT id FROM contacts WHERE customer_id = $1', [customer]))!.id;
  await setUp(name, (await call('admin', 'POST', `/access/customers/${customer}/contacts/${contact}`, { access })).body.path);
  return { customer, contact };
}

before(async () => {
  process.env.WEB_ORIGIN = 'http://localhost:4100';
  await migrate();
  app = await buildApp();
  await query(`INSERT INTO staff (email, first_name, last_name, password_hash, is_admin) VALUES ('admin@example.test', 'A', 'B', $1, true)`, [
    await hashPassword(password),
  ]);
  const login = await call(null, 'POST', '/auth/login', { email: 'admin@example.test', password });
  cookies.admin = `crm_session=${login.cookies[0].value}`;
  const alpha = await customerWithContact('alpha', ['tickets', 'invoices']);
  const beta = await customerWithContact('beta', ['tickets']);
  Object.assign(ids, { alpha: alpha.customer, alphaContact: alpha.contact, beta: beta.customer, betaContact: beta.contact });
});

after(async () => {
  await app.close();
  await pool.end();
});

describe('own details and colleagues', () => {
  it('lets a contact change their name and phone only', async () => {
    assert.equal((await call('alpha', 'PUT', '/portal/profile', { firstName: 'Alfa', lastName: '', phone: '1' })).status, 200);
    assert.equal((await call('alpha', 'GET', '/portal/profile')).body.firstName, 'Alfa');
    assert.equal((await call('alpha', 'PUT', '/portal/profile', { firstName: 'A', lastName: '', phone: '', email: 'x@y.test' })).status, 400);
    assert.equal((await call('admin', 'GET', '/portal/profile')).status, 401);
  });

  it('lets only the primary contact add colleagues, within their own access and company', async () => {
    const more = { firstName: 'Col', email: 'col@example.test', access: ['contracts'] };
    assert.equal((await call('alpha', 'POST', '/portal/colleagues', more)).status, 403);
    assert.equal((await call('alpha', 'POST', '/portal/colleagues', { ...more, email: 'beta@example.test', access: [] })).status, 409);
    const made = await call('alpha', 'POST', '/portal/colleagues', { ...more, access: ['tickets'] });
    assert.equal(made.status, 201);
    // Email is not set up in tests, so the link comes back to be passed on.
    await setUp('col', made.body.invitation.path);
    const id = made.body.colleagues.find((c: { email: string }) => c.email === 'col@example.test').id;
    assert.equal((await call('col', 'GET', '/portal/colleagues')).status, 403);
    assert.equal((await call('alpha', 'POST', `/portal/colleagues/${id}/invite`, { access: [] })).status, 409);
    assert.equal((await call('beta', 'PATCH', `/portal/colleagues/${id}`, { firstName: 'Stolen' })).status, 404);
    assert.equal((await call('alpha', 'PATCH', `/portal/colleagues/${ids.betaContact}`, { firstName: 'Stolen' })).status, 404);
    assert.equal((await call('alpha', 'PATCH', `/portal/colleagues/${ids.alphaContact}`, { active: false })).status, 404);
    // Access staff gave beyond the primary's own is kept, and the primary cannot add to it.
    await query(`UPDATE contacts SET portal_access = '["tickets", "contracts"]' WHERE id = $1`, [id]);
    assert.equal((await call('alpha', 'PATCH', `/portal/colleagues/${id}`, { access: ['contracts'] })).status, 403);
    const changed = (await call('alpha', 'PATCH', `/portal/colleagues/${id}`, { access: ['invoices'] })).body;
    assert.deepEqual(changed.find((c: { id: number }) => c.id === id).access.sort(), ['contracts', 'invoices']);
    await call('alpha', 'PATCH', `/portal/colleagues/${id}`, { active: false });
    assert.equal((await call('col', 'GET', '/portal/me')).status, 401);
    assert.equal((await call('alpha', 'PATCH', `/portal/colleagues/${id}`, { active: true })).status, 400);
  });
});

describe('files, tickets and subscriptions', () => {
  it('stores a customer upload where only that customer and staff see it', async () => {
    const form = new FormData();
    form.append('file', new Blob(['hello']), 'po.txt');
    const request = new Request('http://x', { method: 'POST', body: form });
    const payload = Buffer.from(await request.arrayBuffer());
    const response = await app.inject({
      method: 'POST',
      url: '/api/portal/files',
      payload,
      headers: { cookie: cookies.alpha, 'content-type': request.headers.get('content-type')! },
    });
    assert.equal(response.statusCode, 201);
    const [file] = (await call('alpha', 'GET', '/portal/files')).body;
    assert.equal(file.name, 'po.txt');
    assert.deepEqual((await call('beta', 'GET', '/portal/files')).body, []);
    assert.equal((await call('beta', 'GET', `/portal/files/${file.id}`)).status, 404);
    assert.match((await call('admin', 'GET', `/customers/${ids.alpha}/attachments`)).body[0].uploader, /\(customer\)/);
  });

  it('opens a ticket with priority and closes only their own', async () => {
    const department = (await one<{ id: number }>('SELECT id FROM departments LIMIT 1'))!.id;
    const made = (await call('alpha', 'POST', '/portal/tickets', { subject: 'S', message: 'M', departmentId: department, priority: 4 })).body;
    assert.ok(made.replyId);
    assert.equal((await call('alpha', 'GET', `/portal/tickets/${made.id}`)).body.priority, 4);
    assert.equal((await call('beta', 'POST', `/portal/tickets/${made.id}/close`)).status, 404);
    assert.equal((await call('alpha', 'POST', `/portal/tickets/${made.id}/close`)).status, 200);
    assert.equal((await call('alpha', 'GET', `/portal/tickets/${made.id}`)).body.closed, true);
  });

  it('shows subscriptions only with invoice access, and searches help articles', async () => {
    assert.deepEqual((await call('alpha', 'GET', '/portal/subscriptions')).body, []);
    assert.equal((await call('beta', 'GET', '/portal/subscriptions')).status, 403);
    await call('admin', 'POST', '/knowledge/groups', { name: 'How' });
    const group = (await one<{ id: number }>('SELECT id FROM kb_groups LIMIT 1'))!.id;
    const open = (await call('admin', 'POST', '/knowledge', { groupId: group, title: 'Timesheets', published: true, internal: false })).body.id;
    const hidden = (await call('admin', 'POST', '/knowledge', { groupId: group, title: 'Internal timesheets', published: true, internal: true })).body.id;
    assert.deepEqual((await call('alpha', 'GET', '/portal/knowledge?search=timesheet')).body.map((a: { id: number }) => a.id), [open]);
    await call('alpha', 'POST', `/portal/knowledge/${open}/view`);
    await call('alpha', 'POST', `/portal/knowledge/${hidden}/view`);
    const views = await query<{ views: number }>('SELECT views FROM kb_articles WHERE id = ANY($1) ORDER BY id', [[open, hidden]]);
    assert.deepEqual(views.map((row) => row.views), [1, 0]);
  });
});
