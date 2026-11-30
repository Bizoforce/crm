// New staff, last sign-in, and handing over a deactivated person's work.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/lib/crypto.js';
import { migrate, one, pool, query } from '../src/lib/db.js';

let app: Awaited<ReturnType<typeof buildApp>>;
const password = 'test-password-123';
const cookies: Record<string, string> = {};

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
const call = async (who: string, method: Method, url: string, payload?: object) => {
  const response = await app.inject({ method, url: `/api${url}`, payload, headers: { cookie: cookies[who] } });
  return { status: response.statusCode, body: response.json() };
};
async function signIn(who: string) {
  const response = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: `${who}@example.test`, password } });
  cookies[who] = `crm_session=${response.cookies[0].value}`;
}

before(async () => {
  process.env.WEB_ORIGIN = 'http://localhost:4100';
  await migrate();
  app = await buildApp();
  await query(`INSERT INTO staff (email, first_name, last_name, password_hash, is_admin) VALUES ('admin@example.test', 'A', 'B', $1, true)`, [
    await hashPassword(password),
  ]);
  await signIn('admin');
});

after(async () => {
  await app.close();
  await pool.end();
});

describe('staff', () => {
  it('welcomes new staff without their password, then hands over their work when they leave', async () => {
    const person = { firstName: 'Lee', lastName: 'V', email: 'lee@example.test', password };
    const lee = (await call('admin', 'POST', '/staff', person)).body.id;
    const mail = (await one<{ body: string }>("SELECT body FROM email_queue WHERE template = 'staff_welcome'"))!;
    assert.match(mail.body, /lee@example\.test/);
    assert.ok(!mail.body.includes(password));
    const kim = (await call('admin', 'POST', '/staff', { ...person, firstName: 'Kim', email: 'kim@example.test' })).body.id;
    await signIn('kim');
    const list = (await call('admin', 'GET', '/staff')).body;
    assert.ok(list.find((s: { id: number }) => s.id === kim).lastLoginAt);
    assert.equal(list.find((s: { id: number }) => s.id === lee).lastLoginAt, null);

    const lead = (await call('admin', 'POST', '/leads', { name: 'L', assignedTo: lee })).body.id;
    const task = (await call('admin', 'POST', '/tasks', { title: 'T', assigneeIds: [lee, kim] })).body.id;
    const done = (await call('admin', 'POST', '/tasks', { title: 'Done', assigneeIds: [lee], status: 'complete' })).body.id;
    const customer = (await call('admin', 'POST', '/customers', { company: 'C', adminIds: [lee] })).body.id;

    assert.equal((await call('kim', 'POST', `/staff/${lee}/reassign`, { toId: kim })).status, 403);
    assert.equal((await call('admin', 'POST', `/staff/${lee}/reassign`, { toId: kim })).status, 409);
    await call('admin', 'PATCH', `/staff/${lee}`, { active: false });
    const open = (await call('admin', 'GET', `/staff/${lee}/open-work`)).body;
    assert.deepEqual([open.leads, open.tasks, open.customers], [1, 1, 1]);
    assert.equal((await call('admin', 'POST', `/staff/${lee}/reassign`, { toId: lee })).status, 400);
    assert.equal((await call('admin', 'POST', `/staff/${lee}/reassign`, { toId: kim })).status, 200);
    assert.equal((await call('admin', 'GET', `/leads/${lead}`)).body.assignedTo, kim);
    assert.deepEqual((await call('admin', 'GET', `/tasks/${task}`)).body.assignees.map((a: { id: number }) => a.id), [kim]);
    assert.deepEqual((await call('admin', 'GET', `/tasks/${done}`)).body.assignees.map((a: { id: number }) => a.id), [lee]);
    assert.deepEqual((await call('admin', 'GET', `/customers/${customer}`)).body.adminIds, [kim]);
  });
});
