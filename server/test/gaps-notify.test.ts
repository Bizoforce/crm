// Notifications: who is told, and when email goes with them.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/lib/crypto.js';
import { migrate, one, pool, query } from '../src/lib/db.js';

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

/** The texts of a person's notifications since the last call. */
async function told(who: string) {
  const rows = await query<{ text: string }>('DELETE FROM notifications WHERE staff_id = $1 RETURNING text', [people[who]]);
  return rows.map((row) => row.text).join(' | ');
}

before(async () => {
  process.env.WEB_ORIGIN = 'http://localhost:4100';
  await migrate();
  app = await buildApp();
  await addPerson('admin', null);
  await addPerson('sam', { leads: ['view_own'], tasks: ['view_own'], projects: ['view_own'], tickets: ['view_own'], customers: ['view_own'] });
});

after(async () => {
  await app.close();
  await pool.end();
});

describe('own profile', () => {
  it('changes name and phone but never the email', async () => {
    assert.equal((await call('sam', 'PUT', '/auth/profile', { phone: '98765', firstName: 'Samir' })).status, 200);
    const me = (await call('sam', 'GET', '/auth/me')).body;
    assert.equal(me.firstName, 'Samir');
    assert.equal(me.phone, '98765');
    assert.ok(me.lastLoginAt);
    assert.equal((await call('sam', 'PUT', '/auth/profile', { email: 'x@example.test' })).status, 400);
  });
});

describe('notifications', () => {
  it('tells people about leads, customers, tasks, projects, posts, announcements and tickets', async () => {
    const lead = (await call('admin', 'POST', '/leads', { name: 'Asha', assignedTo: people.sam })).body.id;
    assert.match(await told('sam'), /Lead assigned to you: Asha/);
    await call('admin', 'PATCH', `/leads/${lead}`, { assignedTo: people.sam });
    assert.equal(await told('sam'), '');

    const customer = (await call('admin', 'POST', '/customers', { company: 'Acme', adminIds: [people.sam] })).body.id;
    assert.match(await told('sam'), /look after the customer Acme/);
    await call('admin', 'PATCH', `/customers/${customer}`, { adminIds: [people.sam] });
    assert.equal(await told('sam'), '');

    const task = (await call('admin', 'POST', '/tasks', { title: 'Call', assigneeIds: [], followerIds: [people.sam] })).body.id;
    assert.match(await told('sam'), /following: Call/);
    await call('admin', 'POST', `/tasks/${task}/comments`, { body: 'Done?' });
    await call('admin', 'PATCH', `/tasks/${task}`, { status: 'in_progress' });
    assert.match(await told('sam'), /in progress.*New comment|New comment.*in progress/);

    const project = (await call('admin', 'POST', '/projects', { name: 'Rollout', memberIds: [people.sam] })).body.id;
    assert.match(await told('sam'), /added to the project Rollout/);
    await call('admin', 'POST', `/projects/${project}/discussions`, { subject: 'Plan' });
    assert.match(await told('sam'), /New project discussion: Plan/);

    const [post] = (await call('sam', 'POST', '/extras/posts', { body: 'Hello' })).body;
    await call('admin', 'POST', `/extras/posts/${post.id}/like`);
    await call('admin', 'POST', '/extras/posts', { body: 'Hi', parentId: post.id });
    const social = await told('sam');
    assert.match(social, /liked/);
    assert.match(social, /commented/);

    await call('admin', 'POST', '/extras/announcements', { title: 'Holiday', showStaff: true, showPortal: false });
    assert.match(await told('sam'), /Announcement: Holiday/);

    const department = (await one<{ id: number }>('SELECT id FROM departments LIMIT 1'))!.id;
    const ticket = (await call('admin', 'POST', '/tickets', { subject: 'Printer', message: 'Broken', departmentId: department, requesterName: 'R', assignedTo: people.sam })).body.id;
    assert.match(await told('sam'), /assigned to you: Printer/);
    await call('admin', 'POST', `/tickets/${ticket}/replies`, { body: 'Looking' });
    assert.match(await told('sam'), /replied on a ticket/);
  });

  it('emails only those who asked', async () => {
    const count = async () => (await one<{ n: number }>("SELECT count(*)::int AS n FROM email_queue WHERE template = 'staff_notification'"))!.n;
    assert.equal(await count(), 0);
    await call('sam', 'PUT', '/auth/profile', { emailNotifications: true });
    await call('admin', 'POST', '/leads', { name: 'Ravi', assignedTo: people.sam });
    assert.equal(await count(), 1);
  });
});
