// Leads, customers, notes, tasks and the list filters.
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
  const json = String(response.headers['content-type']).includes('json');
  return { status: response.statusCode, body: json ? response.json() : (response.body as never) };
};

async function upload(who: string, url: string, content: string) {
  const form = new FormData();
  form.append('file', new Blob([content]), 'in.csv');
  const request = new Request('http://x', { method: 'POST', body: form });
  const response = await app.inject({
    method: 'POST',
    url: `/api${url}`,
    payload: Buffer.from(await request.arrayBuffer()),
    headers: { cookie: cookies[who], 'content-type': request.headers.get('content-type')! },
  });
  return { status: response.statusCode, body: response.json() };
}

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
  await addPerson('sam', { leads: ['view_own', 'create', 'edit'], customers: ['view_own'], tasks: ['view_own', 'create'] });
});

after(async () => {
  await app.close();
  await pool.end();
});

describe('leads', () => {
  it('records contact and activity, and sorts and filters by them', async () => {
    const old = (await call('admin', 'POST', '/leads', { name: 'Old', email: 'old@x.test', phone: '+91 98111 22233' })).body.id;
    await call('admin', 'POST', '/leads', { name: 'New' });
    assert.equal((await call('sam', 'POST', `/leads/${old}/contacted`)).status, 404);
    const contacted = (await call('admin', 'POST', `/leads/${old}/contacted`)).body;
    assert.ok(contacted.lastContactedAt);
    const noted = (await call('admin', 'POST', `/leads/${old}/activity`, { detail: 'Left a message' })).body;
    assert.equal(noted.events[0].detail, 'Left a message');
    assert.equal(noted.events[0].manual, true);
    assert.deepEqual((await call('admin', 'GET', '/leads?contact=today')).body.items.map((l: { name: string }) => l.name), ['Old']);
    assert.deepEqual((await call('admin', 'GET', '/leads?contact=never')).body.items.map((l: { name: string }) => l.name), ['New']);
    assert.equal((await call('admin', 'GET', '/leads?sort=lastContact&dir=desc')).body.items[0].name, 'Old');
    assert.equal((await call('admin', 'GET', '/leads?sort=name&dir=asc')).body.items[0].name, 'New');
    assert.equal((await call('admin', 'GET', '/leads?addedFrom=2999-01-01')).body.total, 0);
    assert.equal((await call('admin', 'GET', '/leads?sort=password')).status, 400);

    // Duplicates are found by email or by the last ten digits, only among visible records.
    const found = (await call('admin', 'GET', '/leads/duplicates?phone=9811122233')).body;
    assert.equal(found.leads[0].name, 'Old');
    assert.equal((await call('sam', 'GET', '/leads/duplicates?email=old@x.test')).body.leads.length, 0);
  });

  it('checks a file without keeping it, then imports with tags, assignee and custom fields', async () => {
    assert.equal((await call('admin', 'POST', '/crm/setup/fields', { entity: 'lead', label: 'Skill', type: 'text' })).status, 201);
    const file = 'name,email,tags,assignee,skill\nRita,old@x.test,hot; java,sam@example.test,Java\nBad,not-an-email,,,\n';
    const dry = (await upload('admin', '/leads/import?dryRun=true', file)).body;
    assert.equal(dry.imported, 1);
    assert.match(dry.errors[0], /Row 3: email/);
    assert.match(dry.warnings[0], /Row 2: same email/);
    assert.equal((await call('admin', 'GET', '/leads?search=Rita')).body.total, 0);
    assert.equal((await upload('admin', '/leads/import', file)).status, 400);
    assert.equal((await upload('admin', '/leads/import', file.split('\nBad')[0])).body.imported, 1);
    const [rita] = (await call('admin', 'GET', '/leads?search=Rita')).body.items;
    assert.equal(rita.assignedTo, people.sam);
    assert.deepEqual(rita.tags, ['hot', 'java']);
    const csv = (await call('admin', 'GET', '/leads/export?search=Rita')).body as string;
    assert.match(csv, /tags,assignee,added,last contacted,skill/);
    assert.match(csv, /hot; java,sam P/);
  });

  it('carries value, source, description and custom fields to the customer', async () => {
    assert.equal((await call('admin', 'POST', '/crm/setup/fields', { entity: 'customer', label: 'Skill', type: 'text' })).status, 201);
    const fields = (await call('admin', 'GET', '/crm/lookups')).body.fields as { id: number; entity: string; label: string }[];
    const id = (entity: string) => fields.find((f) => f.entity === entity && f.label === 'Skill')!.id;
    const lead = (await call('admin', 'POST', '/leads', { name: 'Conv Person', value: '5000', description: 'Needs two testers', custom: { [id('lead')]: 'QA' } })).body.id;
    const customer = (await call('admin', 'POST', `/leads/${lead}/convert`, { company: 'Conv Ltd', firstName: 'Conv' })).body.customerId;
    const detail = (await call('admin', 'GET', `/customers/${customer}`)).body;
    assert.equal(detail.custom[id('customer')], 'QA');
    assert.match(detail.notes[0].body, /Expected value: 5000\.00\nDescription: Needs two testers/);
  });
});

describe('customers', () => {
  it('imports contacts with companies and exports them', async () => {
    const file = 'company,contact first name,contact email,tags\nZed Ltd,Zoya,zoya@z.test,it\n';
    assert.equal((await upload('admin', '/customers/import?dryRun=true', file)).body.imported, 1);
    assert.equal((await call('admin', 'GET', '/customers?search=Zed')).body.total, 0);
    assert.equal((await upload('admin', '/customers/import', file)).body.imported, 1);
    assert.match((await upload('admin', '/customers/import?dryRun=true', file)).body.errors[0], /already exists/);
    assert.match((await call('admin', 'GET', '/customers/export?search=Zed')).body as string, /Zed Ltd,.*Zoya,,zoya@z\.test/);
    assert.match((await call('admin', 'GET', '/customers/contacts/export')).body as string, /Zed Ltd,Zoya/);
    assert.doesNotMatch((await call('sam', 'GET', '/customers/contacts/export')).body as string, /Zoya/);
    assert.equal((await call('admin', 'GET', `/customers?admin=${people.admin}&search=Zed&sort=added&dir=desc`)).body.total, 1);
    assert.equal((await call('admin', 'GET', `/customers?admin=${people.sam}&search=Zed`)).body.total, 0);
  });

  it('shows payments and subscriptions only with permission, and edits notes only by their author', async () => {
    const customer = (await call('admin', 'POST', '/customers', { company: 'Money Co', adminIds: [people.sam] })).body.id;
    assert.deepEqual((await call('admin', 'GET', `/customers/${customer}/money`)).body, { payments: [], subscriptions: [] });
    assert.deepEqual((await call('sam', 'GET', `/customers/${customer}/money`)).body, { payments: null, subscriptions: null });

    const [note] = (await call('admin', 'POST', `/customers/${customer}/notes`, { body: 'First' })).body;
    assert.equal((await call('sam', 'PATCH', `/customers/${customer}/notes/${note.id}`, { body: 'x' })).status, 404);
    assert.equal((await call('admin', 'PATCH', `/customers/${customer}/notes/${note.id}`, { body: 'Second' })).body[0].body, 'Second');
  });
});

describe('tasks and projects', () => {
  it('filters, sorts, exports, links later, copies and bulk assigns', async () => {
    const customer = (await call('admin', 'POST', '/customers', { company: 'Link Co' })).body.id;
    const late = (await call('admin', 'POST', '/tasks', { title: 'Late', dueDate: '2000-01-01', priority: 4, assigneeIds: [] })).body.id;
    await call('admin', 'POST', '/tasks', { title: 'Later', dueDate: '2999-01-01' });
    const titles = async (url: string) => (await call('admin', 'GET', url)).body.items.map((t: { title: string }) => t.title);
    assert.deepEqual(await titles('/tasks?due=overdue'), ['Late']);
    assert.deepEqual(await titles('/tasks?unassigned=true'), ['Late']);
    assert.deepEqual(await titles('/tasks?priority=4'), ['Late']);
    assert.deepEqual(await titles('/tasks?sort=title&dir=desc'), ['Later', 'Late']);
    assert.match((await call('admin', 'GET', '/tasks/export')).body as string, /Late,,not_started,Urgent/);
    assert.doesNotMatch((await call('sam', 'GET', '/tasks/export')).body as string, /Late/);

    assert.equal((await call('admin', 'PATCH', `/tasks/${late}`, { customerId: customer })).body.customerId, customer);
    assert.equal((await call('admin', 'PATCH', `/tasks/${late}`, { customerId: null })).body.customerId, null);

    await call('admin', 'POST', `/tasks/${late}/checklist`, { text: 'a' });
    const item = (await call('admin', 'GET', `/tasks/${late}`)).body.checklist[0];
    assert.equal((await call('admin', 'PATCH', `/tasks/${late}/checklist/${item.id}`, { text: 'b' })).body.checklist[0].text, 'b');
    const comment = (await call('admin', 'POST', `/tasks/${late}/comments`, { body: 'one' })).body.comments[0];
    assert.equal((await call('sam', 'PATCH', `/tasks/${late}/comments/${comment.id}`, { body: 'no' })).status, 404);
    assert.equal((await call('admin', 'PATCH', `/tasks/${late}/comments/${comment.id}`, { body: 'two' })).body.comments[0].body, 'two');

    assert.equal((await call('sam', 'POST', `/tasks/${late}/copy`, { title: 'Mine' })).status, 404);
    const copy = (await call('admin', 'POST', `/tasks/${late}/copy`, { title: 'Again' })).body.id;
    assert.equal((await call('admin', 'GET', `/tasks/${copy}`)).body.checklist[0].text, 'b');

    assert.equal((await call('admin', 'POST', '/bulk/tasks', { action: 'assign', ids: [late, copy], staffId: people.sam })).status, 200);
    assert.equal((await call('admin', 'GET', `/tasks/${late}`)).body.assignees[0].id, people.sam);

    // An assignee logs their own time but not a colleague's.
    const time = { startedAt: '2030-01-01T09:00:00Z', endedAt: '2030-01-01T10:00:00Z' };
    assert.equal((await call('sam', 'POST', `/tasks/${late}/time`, { ...time, staffId: people.admin })).status, 403);
    assert.equal((await call('admin', 'POST', `/tasks/${late}/time`, { ...time, staffId: people.sam })).body.time[0].staffId, people.sam);
  });

  it('narrows projects by customer and member, and pins them per person', async () => {
    const customer = (await call('admin', 'POST', '/customers', { company: 'Proj Co' })).body.id;
    const first = (await call('admin', 'POST', '/projects', { name: 'A', customerId: customer, memberIds: [people.sam] })).body.id;
    await call('admin', 'POST', '/projects', { name: 'B' });
    assert.equal((await call('admin', 'GET', `/projects?customer=${customer}`)).body.total, 1);
    assert.equal((await call('admin', 'GET', `/projects?member=${people.sam}`)).body.total, 1);
    assert.equal((await call('admin', 'POST', `/projects/${first}/pin`)).body.pinned, true);
    const list = (await call('admin', 'GET', '/projects?sort=name&dir=desc')).body.items;
    assert.deepEqual(list.map((p: { name: string }) => p.name), ['A', 'B']);
    assert.equal(list[0].pinned, true);
    assert.equal((await call('sam', 'POST', `/projects/${first}/pin`)).status, 403);
  });

  it('sorts and exports tickets', async () => {
    const department = (await one<{ id: number }>('SELECT id FROM departments LIMIT 1'))!.id;
    for (const subject of ['b', 'a']) {
      await call('admin', 'POST', '/tickets', { subject, message: 'm', departmentId: department, requesterName: 'R' });
    }
    assert.equal((await call('admin', 'GET', '/tickets?sort=subject&dir=asc')).body.items[0].subject, 'a');
    assert.match((await call('admin', 'GET', '/tickets/export')).body as string, /ticket,subject,department/);
    assert.equal((await call('sam', 'GET', '/tickets/export')).status, 403);
  });
});
