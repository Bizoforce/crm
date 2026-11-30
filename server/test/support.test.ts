import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/lib/crypto.js';
import { migrate, one, pool, query } from '../src/lib/db.js';

let app: Awaited<ReturnType<typeof buildApp>>;
const password = 'test-password-123';
const cookies: Record<string, string> = {};
const ids: Record<string, number> = {};

async function call(who: string, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object) {
  const response = await app.inject({ method, url: `/api${url}`, payload, headers: { cookie: cookies[who] } });
  const isJson = response.headers['content-type']?.toString().includes('json');
  return { status: response.statusCode, body: isJson ? response.json() : response.body, headers: response.headers };
}

async function addPerson(who: string, permissions: object | null) {
  const role = permissions
    ? (await one<{ id: number }>('INSERT INTO roles (name, permissions) VALUES ($1, $2) RETURNING id', [who, permissions]))!.id
    : null;
  ids[who] = (await one<{ id: number }>(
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
  await addPerson('agent', { tickets: ['view_own'], knowledge_base: ['view'] });
  await addPerson('watcher', { tickets: ['view'] });
  ids.department = (await one<{ id: number }>('SELECT id FROM departments LIMIT 1'))!.id;
  ids.customer = (await call('admin', 'POST', '/customers', { company: 'Acme' })).body.id;
  await call('admin', 'POST', `/customers/${ids.customer}/contacts`, { firstName: 'Cara', email: 'cara@example.test' });
  ids.contact = (await one<{ id: number }>('SELECT id FROM contacts LIMIT 1'))!.id;
});

after(async () => {
  await app.close();
  await pool.end();
});

const status = async (ticket: number) => (await call('admin', 'GET', `/tickets/${ticket}`)).body.status;

describe('tickets', () => {
  it('opens for a contact of the chosen customer only', async () => {
    const base = { subject: 'Cannot sign in', message: 'Help', departmentId: ids.department };
    assert.equal((await call('admin', 'POST', '/tickets', base)).status, 400); // nobody asking
    const other = (await call('admin', 'POST', '/customers', { company: 'Other' })).body.id;
    assert.equal((await call('admin', 'POST', '/tickets', { ...base, customerId: other, contactId: ids.contact })).status, 400);
    const created = await call('admin', 'POST', '/tickets', { ...base, customerId: ids.customer, contactId: ids.contact });
    assert.equal(created.status, 201);
    ids.ticket = created.body.id;
    const ticket = (await call('admin', 'GET', `/tickets/${ids.ticket}`)).body;
    assert.equal(ticket.requesterEmail, 'cara@example.test');
    assert.equal(ticket.replies[0].kind, 'requester');
    assert.equal(ticket.status, 'Open');
  });

  it('is visible to department members, and only people involved can reply', async () => {
    const url = `/tickets/${ids.ticket}`;
    assert.equal((await call('agent', 'GET', url)).status, 404);
    await call('admin', 'POST', `/support/departments/${ids.department}/staff`, { staffIds: [ids.agent] });
    assert.equal((await call('agent', 'GET', url)).status, 200);
    assert.equal((await call('watcher', 'GET', url)).status, 200);
    assert.equal((await call('watcher', 'POST', `${url}/replies`, { body: 'x' })).status, 403);
    assert.equal((await call('agent', 'PATCH', url, { assignedTo: ids.agent })).status, 403);
    assert.equal((await call('agent', 'DELETE', url)).status, 403);
    // A department member's own customer permission is not implied.
    assert.equal((await call('agent', 'GET', url)).body.customer, null);
  });

  it('moves status with replies but not with internal notes', async () => {
    const reply = (kind: string) => call('agent', 'POST', `/tickets/${ids.ticket}/replies`, { body: 'Text', kind });
    await reply('note');
    assert.equal(await status(ids.ticket), 'Open');
    await reply('staff');
    assert.equal(await status(ids.ticket), 'Answered');
    await reply('requester');
    assert.equal(await status(ids.ticket), 'Open');
  });

  it('serves attachments only through their own ticket', async () => {
    const replyId = (await call('agent', 'POST', `/tickets/${ids.ticket}/replies`, { body: 'See file' })).body.replyId;
    const boundary = 'x-boundary';
    const uploaded = await app.inject({
      method: 'POST',
      url: `/api/tickets/${ids.ticket}/replies/${replyId}/files`,
      headers: { cookie: cookies.agent, 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload: `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="log.html"\r\nContent-Type: text/html\r\n\r\n<script></script>\r\n--${boundary}--\r\n`,
    });
    assert.equal(uploaded.statusCode, 201);
    const file = (await one<{ id: number }>('SELECT id FROM ticket_files'))!.id;
    const got = await call('agent', 'GET', `/tickets/${ids.ticket}/files/${file}`);
    assert.equal(got.headers['content-type'], 'application/octet-stream');

    const second = (await call('admin', 'POST', '/tickets', { subject: 'B', message: 'm', departmentId: ids.department, requesterName: 'B' })).body.id;
    assert.equal((await call('admin', 'GET', `/tickets/${second}/files/${file}`)).status, 404);
    assert.equal((await call('admin', 'DELETE', `/tickets/${ids.ticket}`)).status, 200);
    assert.equal((await query('SELECT 1 FROM ticket_files')).length, 0);
  });

  it('keeps statuses the system relies on', async () => {
    const open = (await one<{ id: number }>("SELECT id FROM ticket_statuses WHERE role = 'new'"))!.id;
    assert.equal((await call('admin', 'DELETE', `/support/setup/statuses/${open}`)).status, 409);
    assert.equal((await call('agent', 'POST', '/support/setup/services', { name: 'x' })).status, 403);
    assert.equal((await call('admin', 'DELETE', '/support/setup/constructor/1')).status, 404);
  });
});

describe('knowledge base', () => {
  it('hides drafts from readers and keeps groups that are in use', async () => {
    await call('admin', 'POST', '/knowledge/groups', { name: 'Guides' });
    const group = (await one<{ id: number }>('SELECT id FROM kb_groups'))!.id;
    const article = (await call('admin', 'POST', '/knowledge', { groupId: group, title: 'Reset a password', body: 'Steps' })).body.id;
    assert.equal((await call('agent', 'GET', `/knowledge/${article}`)).status, 404);
    assert.equal((await call('agent', 'GET', '/knowledge?search=password')).body.articles.length, 0);
    await call('admin', 'PATCH', `/knowledge/${article}`, { published: true });
    assert.equal((await call('agent', 'GET', `/knowledge/${article}`)).body.body, 'Steps');
    assert.equal((await call('agent', 'POST', '/knowledge', { groupId: group, title: 'x' })).status, 403);
    assert.equal((await call('admin', 'DELETE', `/knowledge/groups/${group}`)).status, 409);
    assert.equal((await call('watcher', 'GET', '/knowledge')).status, 403);
  });
});
