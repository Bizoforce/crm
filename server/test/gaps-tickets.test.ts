// Ticket message editing, bulk actions, tasks from tickets and the requester's other tickets.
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

let department = 0;
before(async () => {
  process.env.WEB_ORIGIN = 'http://localhost:4100';
  await migrate();
  app = await buildApp();
  await addPerson('admin', null);
  await addPerson('sam', { tickets: ['view_own'] });
  department = (await one<{ id: number }>('SELECT id FROM departments LIMIT 1'))!.id;
});

after(async () => {
  await app.close();
  await pool.end();
});

const open = async (subject: string, extra: object = {}) =>
  (await call('admin', 'POST', '/tickets', { subject, message: 'help', departmentId: department, requesterName: 'R', requesterEmail: 'r@x.test', ...extra })).body;

describe('tickets', () => {
  it('lets the writer or an editor change a message, never removing the first', async () => {
    const ticket = await open('One', { assignedTo: people.sam });
    assert.ok(ticket.replyId);
    const theirs = (await call('admin', 'POST', `/tickets/${ticket.id}/replies`, { body: 'From admin' })).body.replyId;
    const mine = (await call('sam', 'POST', `/tickets/${ticket.id}/replies`, { body: 'From sam' })).body.replyId;
    assert.equal((await call('sam', 'PATCH', `/tickets/${ticket.id}/replies/${theirs}`, { body: 'x' })).status, 403);
    assert.equal((await call('sam', 'PATCH', `/tickets/${ticket.id}/replies/${ticket.replyId}`, { body: 'x' })).status, 403);
    assert.equal((await call('sam', 'PATCH', `/tickets/${ticket.id}/replies/${mine}`, { body: 'Fixed' })).status, 200);
    assert.equal((await call('sam', 'DELETE', `/tickets/${ticket.id}/replies/${mine}`)).body.replies.length, 2);
    assert.equal((await call('admin', 'DELETE', `/tickets/${ticket.id}/replies/${ticket.replyId}`)).status, 409);
  });

  it('shows other tickets, makes tasks and acts on many at once, within permission', async () => {
    const first = await open('Two', { assignedTo: people.sam });
    const second = await open('Three');
    const others = (await call('admin', 'GET', `/tickets/${first.id}/others`)).body.map((t: { subject: string }) => t.subject);
    assert.ok(others.includes('Three'));
    // Only what this person may see.
    const seen = (await call('sam', 'GET', `/tickets/${first.id}/others`)).body.map((t: { subject: string }) => t.subject);
    assert.ok(!seen.includes('Three'));

    assert.equal((await call('sam', 'POST', `/tickets/${first.id}/task`, { title: 'Follow up' })).status, 403);
    const task = (await call('admin', 'POST', `/tickets/${first.id}/task`, { title: 'Follow up' })).body.id;
    assert.match((await call('admin', 'GET', `/tasks/${task}`)).body.related[0].label, /Ticket #/);
    assert.equal((await call('admin', 'GET', `/tasks?ticket=${first.id}`)).body.total, 1);

    const group = (await call('admin', 'POST', '/knowledge/groups', { name: 'How' })).status;
    assert.equal(group, 201);
    const groupId = (await one<{ id: number }>('SELECT id FROM kb_groups LIMIT 1'))!.id;
    await call('admin', 'POST', '/knowledge', { groupId, title: 'Reset', published: true, internal: false });
    await call('admin', 'POST', '/knowledge', { groupId, title: 'Secret', published: true, internal: true });
    const articles = (await call('admin', 'GET', `/tickets/${first.id}/articles`)).body;
    assert.deepEqual(articles.map((a: { title: string }) => a.title), ['Reset']);

    assert.equal((await call('sam', 'POST', '/bulk/tickets', { action: 'delete', ids: [first.id] })).status, 403);
    const changed = await call('admin', 'POST', '/bulk/tickets', { action: 'priority', ids: [first.id, second.id], priority: 4 });
    assert.equal(changed.body.changed, 2);
    assert.equal((await call('admin', 'POST', '/bulk/tickets', { action: 'delete', ids: [second.id] })).body.changed, 1);
    assert.equal((await call('admin', 'GET', `/tickets/${second.id}`)).status, 404);
  });
});
