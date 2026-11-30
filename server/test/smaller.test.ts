import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/lib/crypto.js';
import { migrate, one, pool } from '../src/lib/db.js';

let app: Awaited<ReturnType<typeof buildApp>>;
const password = 'test-password-123';
const cookies: Record<string, string> = {};

const call = async (who: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) => {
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

before(async () => {
  process.env.WEB_ORIGIN = 'http://localhost:4100';
  await migrate();
  app = await buildApp();
  await addPerson('admin', null);
  await addPerson('own', { leads: ['view_own', 'create', 'edit', 'delete'], tasks: ['view_own', 'create'] });
});

after(async () => {
  await app.close();
  await pool.end();
});

describe('bulk actions', () => {
  it('changes only what the person may see', async () => {
    const theirs = (await call('admin', 'POST', '/leads', { name: 'Not yours' })).body.id;
    const mine = (await call('own', 'POST', '/leads', { name: 'Yours' })).body.id;
    const result = await call('own', 'POST', '/bulk/leads', { action: 'delete', ids: [theirs, mine] });
    assert.equal(result.body.changed, 1);
    assert.equal((await call('admin', 'GET', `/leads/${theirs}`)).status, 200);
    assert.equal((await call('admin', 'GET', `/leads/${mine}`)).status, 404);
    assert.equal((await call('own', 'POST', '/bulk/tasks', { action: 'delete', ids: [1] })).status, 403);
  });
});

describe('templates, copies, likes and groups', () => {
  it('adds a saved checklist and copies a project with it', async () => {
    await call('admin', 'POST', '/templates', { kind: 'checklist', name: 'Start', body: 'Call\n\nSend plan' });
    const [template] = (await call('admin', 'GET', '/templates?kind=checklist')).body;
    const project = (await call('admin', 'POST', '/projects', { name: 'Original' })).body.id;
    const task = (await call('admin', 'POST', '/tasks', { title: 'Kick off', projectId: project })).body.id;
    const filled = await call('admin', 'POST', `/tasks/${task}/checklist/template`, { templateId: template.id });
    assert.deepEqual(filled.body.checklist.map((item: { text: string }) => item.text), ['Call', 'Send plan']);

    const copy = (await call('admin', 'POST', `/projects/${project}/copy`, { name: 'Again' })).body.id;
    const tasks = (await call('admin', 'GET', `/tasks?status=all&project=${copy}`)).body.items;
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].checklistTotal, 2);
    assert.equal((await call('own', 'GET', '/templates?kind=contract')).status, 403);
  });

  it('toggles a like and groups items', async () => {
    const [post] = (await call('admin', 'POST', '/extras/posts', { body: 'Hello' })).body;
    assert.equal((await call('admin', 'POST', `/extras/posts/${post.id}/like`)).body[0].likes, 1);
    assert.equal((await call('admin', 'POST', `/extras/posts/${post.id}/like`)).body[0].likes, 0);
    assert.equal((await call('own', 'POST', `/extras/posts/${post.id}/pin`)).status, 403);

    await call('admin', 'POST', '/finance/item-groups', { name: 'Services' });
    const group = (await call('admin', 'GET', '/finance/items')).body.groups[0];
    await call('admin', 'POST', '/finance/items', { name: 'Audit', rate: '10', groupId: group.id });
    assert.equal((await call('admin', 'GET', '/finance/items')).body.items[0].group, 'Services');
  });
});

describe('ticket links and blocked senders', () => {
  it('shows a ticket by link without internal notes, and drops blocked mail', async () => {
    const departmentId =
      (await one<{ id: number }>('SELECT id FROM departments LIMIT 1'))?.id ??
      (await call('admin', 'POST', '/support/setup/departments', { name: 'Help' }), (await one<{ id: number }>('SELECT id FROM departments LIMIT 1'))!.id);
    const ticket = (await call('admin', 'POST', '/tickets', { subject: 'Link me', departmentId, requesterName: 'R', requesterEmail: 'r@example.test', message: 'Hi' }))
      .body.id;
    await call('admin', 'POST', `/tickets/${ticket}/replies`, { body: 'secret note', kind: 'note' });
    const link = (await call('admin', 'POST', `/tickets/${ticket}/link`)).body.path as string;
    const url = `/api/public/tickets/${link.split('/').pop()}`;
    const shown = await app.inject({ method: 'GET', url });
    assert.equal(shown.statusCode, 200);
    assert.ok(!shown.body.includes('secret note'));
    assert.equal((await app.inject({ method: 'POST', url, payload: { message: 'Thanks' } })).statusCode, 201);
    assert.equal((await app.inject({ method: 'GET', url: `/api/public/tickets/${'x'.repeat(43)}` })).statusCode, 404);

    assert.deepEqual((await call('admin', 'POST', `/tickets/${ticket}/presence`)).body, []);

    await call('admin', 'POST', '/support/setup/blocked', { value: '@spam.test' });
    await call('admin', 'POST', '/access/forms', { name: 'Contact', kind: 'lead' });
    const { token } = (await one<{ token: string }>("SELECT token FROM web_forms WHERE kind = 'lead'"))!;
    const sent = await app.inject({ method: 'POST', url: `/api/public/forms/${token}`, payload: { name: 'S', email: 'bot@SPAM.test' } });
    assert.equal(sent.statusCode, 201);
    assert.equal(await one("SELECT 1 FROM leads WHERE email ILIKE 'bot@%'"), undefined);
  });
});

describe('merging tickets', () => {
  it('joins one requester’s tickets and refuses to mix two requesters', async () => {
    await call('admin', 'POST', '/support/setup/departments', { name: 'Help' });
    const departmentId = (await one<{ id: number }>('SELECT id FROM departments LIMIT 1'))!.id;
    const open = async (email: string) =>
      (await call('admin', 'POST', '/tickets', { subject: 'Help', departmentId, requesterName: 'R', requesterEmail: email, message: 'Hi' })).body.id;
    const first = await open('r@example.test');
    const second = await open('r@example.test');
    const other = await open('x@example.test');
    assert.equal((await call('admin', 'POST', `/tickets/${first}/merge`, { intoId: other })).status, 409);
    assert.equal((await call('admin', 'POST', `/tickets/${first}/merge`, { intoId: second })).status, 200);
    assert.equal((await call('admin', 'GET', `/tickets/${first}`)).status, 404);
    assert.equal((await call('admin', 'GET', `/tickets/${second}`)).body.replies.length, 3);
  });
});
