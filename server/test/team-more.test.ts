import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/lib/crypto.js';
import { migrate, one, pool, query } from '../src/lib/db.js';
import { asHtml } from '../src/lib/smtp.js';

let app: Awaited<ReturnType<typeof buildApp>>;
const password = 'test-password-123';
const cookies: Record<string, string> = {};
let customerId = 0;

const call = async (who: string, method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object) => {
  const response = await app.inject({ method, url: `/api${url}`, payload, headers: { cookie: cookies[who] } });
  return { status: response.statusCode, body: response.json() };
};

async function addPerson(who: string, permissions: object | null) {
  const role = permissions
    ? (await one<{ id: number }>('INSERT INTO roles (name, permissions) VALUES ($1, $2) RETURNING id', [who, permissions]))!.id
    : null;
  await query(`INSERT INTO staff (email, first_name, last_name, password_hash, is_admin, role_id) VALUES ($1, $2, 'P', $3, $4, $5)`, [
    `${who}@example.test`,
    who,
    await hashPassword(password),
    who === 'admin',
    role,
  ]);
  const response = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: `${who}@example.test`, password } });
  cookies[who] = `crm_session=${response.cookies[0].value}`;
}

before(async () => {
  process.env.WEB_ORIGIN = 'http://localhost:4100';
  process.env.APP_SECRET = 'a-test-secret-that-is-long-enough-123';
  await migrate();
  app = await buildApp();
  await addPerson('admin', null);
  await addPerson('viewer', { customers: ['view'] });
  customerId = (await call('admin', 'POST', '/customers', { company: 'Keys Ltd' })).body.id;
});

after(async () => {
  await app.close();
  await pool.end();
});

describe('customer vault', () => {
  it('stores secrets encrypted, never lists them, and records each reveal', async () => {
    const [entry] = (await call('admin', 'POST', `/customers/${customerId}/vault`, { label: 'Server', secret: 'hunter2-hunter2' })).body;
    assert.ok(!JSON.stringify(entry).includes('hunter2'));
    assert.ok(!(await one<{ s: string }>('SELECT secret_enc AS s FROM vault_entries'))!.s.includes('hunter2'));
    const url = `/customers/${customerId}/vault`;
    assert.equal((await call('viewer', 'GET', url)).status, 403);
    assert.equal((await call('viewer', 'POST', `${url}/${entry.id}/reveal`)).status, 403);
    assert.equal((await call('admin', 'POST', `${url}/${entry.id}/reveal`)).body.secret, 'hunter2-hunter2');
    assert.ok(await one("SELECT 1 FROM activity_log WHERE action = 'vault.revealed'"));
  });
});

describe('surveys, goals, activity and email layout', () => {
  it('queues one survey invitation per contact', async () => {
    await call('admin', 'POST', `/customers/${customerId}/contacts`, { firstName: 'K', email: 'k@example.test' });
    const survey = (await call('admin', 'POST', '/extras/surveys', { title: 'How was it', questions: [{ text: 'Well?', type: 'text' }] })).body.id;
    assert.equal((await call('admin', 'POST', `/extras/surveys/${survey}/send`, {})).body.queued, 1);
    assert.equal((await call('admin', 'POST', `/extras/surveys/${survey}/send`, {})).body.queued, 0);
  });

  it('counts the new kinds of goal and shows project activity', async () => {
    for (const kind of ['new_leads', 'tasks_completed', 'tickets_opened']) {
      const made = await call('admin', 'POST', '/extras/goals', { title: kind, kind, target: '1', startDate: '2020-01-01', endDate: '2099-01-01' });
      assert.equal(made.status, 201);
    }
    assert.equal((await call('admin', 'GET', '/extras/goals')).body.length, 3);
    const project = (await call('admin', 'POST', '/projects', { name: 'Active' })).body.id;
    await call('admin', 'POST', '/tasks', { title: 'First', projectId: project });
    assert.equal((await call('admin', 'GET', `/projects/${project}/activity`)).body[0].text, 'Task added: First');
  });

  it('escapes anything that looks like markup in email', () => {
    const html = asHtml('<script>x</script>\nSee http://localhost/a?b=1&c="2"');
    assert.ok(!html.includes('<script>'));
    assert.ok(html.includes('&lt;script&gt;'));
    assert.ok(!html.includes('c="2"'));
  });
});
