import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/lib/crypto.js';
import { migrate, one, pool, query } from '../src/lib/db.js';
import { deliverQueued, queueEmail, render, setTransport } from '../src/lib/mail.js';
import { runJobs } from '../src/modules/jobs.js';

let app: Awaited<ReturnType<typeof buildApp>>;
const password = 'test-password-123';
const cookies: Record<string, string> = {};
const ids: Record<string, number> = {};

async function call(who: string, method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, payload?: object) {
  const response = await app.inject({ method, url: `/api${url}`, payload, headers: { cookie: cookies[who] } });
  return { status: response.statusCode, body: response.json() };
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

const queue = () => query<{ recipient: string; template: string; status: string; subject: string; body: string }>('SELECT * FROM email_queue ORDER BY id');
const notes = async (who: string) => (await call(who, 'GET', '/notifications')).body.map((n: { text: string }) => n.text) as string[];

before(async () => {
  process.env.WEB_ORIGIN = 'http://localhost:4100';
  await migrate();
  app = await buildApp();
  await addPerson('admin', null);
  await addPerson('worker', { tasks: ['view_own'] });
  ids.customer = (await call('admin', 'POST', '/customers', { company: 'Acme' })).body.id;
  await call('admin', 'POST', `/customers/${ids.customer}/contacts`, { firstName: 'Cara', email: 'cara@example.test' });
});

after(async () => {
  setTransport(null);
  await app.close();
  await pool.end();
});

describe('mail queue', () => {
  it('fills fields, keeps subjects to one line and ignores unknown fields', async () => {
    assert.equal(render('Hi {{name}} {{constructor}}{{missing}}', { name: 'A' }), 'Hi A ');
    await queueEmail('staff_reminder', 'x@example.test', { name: 'X', text: 'line one\r\nBcc: other@example.test', url: '' });
    assert.equal(/[\r\n]/.test((await queue()).at(-1)!.subject), false);
    assert.equal(await queueEmail('staff_reminder', 'not an address', {}), false);
  });

  it('never sends held mail by itself once a service is connected', async () => {
    const sentTo: string[] = [];
    setTransport(async (message) => void sentTo.push(message.to));
    assert.equal(await deliverQueued(), 0);
    await queueEmail('staff_reminder', 'new@example.test', { name: 'N', text: 'now', url: '' });
    await Promise.all([deliverQueued(), deliverQueued()]);
    assert.deepEqual(sentTo, ['new@example.test']);
    setTransport(null);
  });

  it('gives up after three failed attempts', async () => {
    setTransport(async () => {
      throw new Error('mail server down');
    });
    await queueEmail('staff_reminder', 'down@example.test', { name: 'D', text: 'x', url: '' });
    for (let attempt = 0; attempt < 4; attempt++) await deliverQueued();
    const row = (await queue()).at(-1)!;
    assert.equal(row.status, 'failed');
    setTransport(null);
  });

  it('queues replies to requesters but never internal notes', async () => {
    const department = (await one<{ id: number }>('SELECT id FROM departments LIMIT 1'))!.id;
    const ticket = (
      await call('admin', 'POST', '/tickets', { subject: 'Help', message: 'm', departmentId: department, requesterName: 'R', requesterEmail: 'r@example.test' })
    ).body.id;
    const before = (await queue()).length;
    await call('admin', 'POST', `/tickets/${ticket}/replies`, { body: 'SECRET', kind: 'note' });
    assert.equal((await queue()).length, before);
    await call('admin', 'POST', `/tickets/${ticket}/replies`, { body: 'Fixed now', kind: 'staff' });
    const mail = (await queue()).at(-1)!;
    assert.equal(mail.recipient, 'r@example.test');
    assert.equal(mail.status, 'held');
  });
});

describe('scheduled jobs', () => {
  it('reminds about overdue invoices only when switched on, once per period', async () => {
    const currency = (await one<{ id: number }>('SELECT id FROM currencies WHERE is_base'))!.id;
    const invoice = (
      await call('admin', 'POST', '/sales/invoices', {
        customerId: ids.customer,
        currencyId: currency,
        issueDate: '2030-01-01',
        dueDate: '2030-01-10',
        lines: [{ name: 'Work', quantity: '1', rate: '100' }],
      })
    ).body.id;
    await call('admin', 'POST', `/sales/invoices/${invoice}/status`, { status: 'sent' });
    const reminders = async () => (await queue()).filter((m) => m.template === 'invoice_overdue').length;

    assert.deepEqual(await runJobs('2030-01-20'), []);
    assert.equal(await reminders(), 0);
    assert.equal((await notes('admin')).filter((text) => text.includes('overdue')).length, 1);

    await call('admin', 'PUT', '/settings', { overdueReminderDays: '7' });
    await runJobs('2030-01-12');
    assert.equal(await reminders(), 0);
    await runJobs('2030-01-18');
    await runJobs('2030-01-19');
    assert.equal(await reminders(), 1);
    await runJobs('2030-01-25');
    assert.equal(await reminders(), 2);
    assert.equal((await notes('admin')).filter((text) => text.includes('overdue')).length, 1);
  });

  it('copies a repeating task once per date, with fresh checklist and people', async () => {
    const task = (
      await call('admin', 'POST', '/tasks', {
        title: 'Monthly report',
        startDate: '2030-01-31',
        dueDate: '2030-02-02',
        assigneeIds: [ids.worker],
        repeatEvery: 1,
        repeatUnit: 'month',
      })
    ).body.id;
    await call('admin', 'POST', `/tasks/${task}/checklist`, { text: 'Collect figures' });
    const item = (await call('admin', 'GET', `/tasks/${task}`)).body.checklist[0].id;
    await call('admin', 'PATCH', `/tasks/${task}/checklist/${item}`, { done: true });

    await runJobs('2030-02-27');
    await Promise.all([runJobs('2030-02-28'), runJobs('2030-02-28')]);
    await runJobs('2030-02-28');
    const copies = await query<{ id: number; start: string; due: string }>(
      "SELECT id, start_date AS start, due_date AS due FROM tasks WHERE title = 'Monthly report' AND id <> $1",
      [task],
    );
    assert.deepEqual(copies.map((c) => [c.start, c.due]), [['2030-02-28', '2030-03-02']]);
    const copy = (await call('admin', 'GET', `/tasks/${copies[0].id}`)).body;
    assert.equal(copy.checklist[0].done, false);
    assert.equal(copy.assignees[0].id, ids.worker);
    assert.equal(copy.repeatEvery, null);

    // Saving the task again must not restart the count.
    await call('admin', 'PATCH', `/tasks/${task}`, { title: 'Monthly report', repeatEvery: 1, repeatUnit: 'month' });
    await runJobs('2030-02-28');
    assert.equal((await query("SELECT 1 FROM tasks WHERE title = 'Monthly report'")).length, 2);
  });

  it('closes quiet answered tickets only after the set days', async () => {
    const state = () => query<{ name: string }>('SELECT s.name FROM tickets t JOIN ticket_statuses s ON s.id = t.status_id ORDER BY t.id LIMIT 1');
    await query("UPDATE tickets SET last_reply_at = now() - interval '10 days'");
    await runJobs();
    assert.equal((await state())[0].name, 'Answered');
    await call('admin', 'PUT', '/settings', { ticketAutoCloseDays: '7' });
    await runJobs();
    assert.equal((await state())[0].name, 'Closed');
  });
});

describe('notifications', () => {
  it('tells the person assigned, not the person assigning, and stays private', async () => {
    await call('admin', 'POST', '/tasks', { title: 'Call back', assigneeIds: [ids.worker, ids.admin] });
    assert.ok((await notes('worker')).includes('You were assigned: Call back'));
    assert.ok(!(await notes('admin')).includes('You were assigned: Call back'));
    assert.ok((await call('worker', 'GET', '/notifications/unread')).body.count > 0);
    await call('worker', 'POST', '/notifications/read');
    assert.equal((await call('worker', 'GET', '/notifications/unread')).body.count, 0);
    assert.equal((await call('worker', 'GET', '/mail/queue')).status, 403);
  });
});
