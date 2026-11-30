// Customer isolation: one customer must never reach another's data, and portal and staff
// sessions must never work on each other's routes.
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

async function customerWithContact(name: string, access: string[]) {
  const customer = (await call('admin', 'POST', '/customers', { company: name })).body.id;
  await call('admin', 'POST', `/customers/${customer}/contacts`, { firstName: name, email: `${name}@example.test` });
  const contact = (await one<{ id: number }>('SELECT id FROM contacts WHERE customer_id = $1', [customer]))!.id;
  const invite = await call('admin', 'POST', `/access/customers/${customer}/contacts/${contact}`, { access });
  const token = invite.body.path.split('/').pop();
  const setup = await call(null, 'POST', `/portal/setup/${token}`, { password });
  cookies[name] = `crm_portal=${setup.cookies[0].value}`;
  assert.equal((await call(null, 'POST', `/portal/setup/${token}`, { password })).status, 404, 'link works once');
  return { customer, contact };
}

async function sent(kind: 'invoices' | 'estimates', customerId: number) {
  const created = (
    await call('admin', 'POST', `/sales/${kind}`, {
      customerId,
      currencyId: ids.currency,
      issueDate: '2030-01-01',
      lines: [{ name: 'Work', quantity: '1', rate: '100' }],
    })
  ).body.id;
  await call('admin', 'POST', `/sales/${kind}/${created}/status`, { status: 'sent' });
  return created as number;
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
  ids.currency = (await one<{ id: number }>('SELECT id FROM currencies WHERE is_base'))!.id;
  const all = ['invoices', 'estimates', 'proposals', 'contracts', 'projects', 'tickets'];
  const alpha = await customerWithContact('alpha', all);
  const beta = await customerWithContact('beta', ['tickets']);
  Object.assign(ids, { alpha: alpha.customer, alphaContact: alpha.contact, beta: beta.customer, betaContact: beta.contact });
});

after(async () => {
  await app.close();
  await pool.end();
});

describe('separation of sign-ins', () => {
  it('never accepts one kind of session for the other', async () => {
    for (const url of ['/auth/me', '/customers', '/tickets', '/sales/invoices', '/finance/lookups', '/planner/todos']) {
      assert.equal((await call('alpha', 'GET', url)).status, 401, url);
    }
    for (const url of ['/portal/me', '/portal/documents/invoices', '/portal/tickets']) {
      assert.equal((await call('admin', 'GET', url)).status, 401, url);
      assert.equal((await call(null, 'GET', url)).status, 401, url);
    }
  });
});

describe('documents', () => {
  it('shows a customer only their own, sent documents, and only permitted sections', async () => {
    const mine = await sent('invoices', ids.alpha);
    const theirs = await sent('invoices', ids.beta);
    const draft = (
      await call('admin', 'POST', '/sales/invoices', {
        customerId: ids.alpha,
        currencyId: ids.currency,
        issueDate: '2030-01-01',
        lines: [{ name: 'Draft', quantity: '1', rate: '1' }],
      })
    ).body.id;
    const list = (await call('alpha', 'GET', '/portal/documents/invoices')).body;
    assert.deepEqual(list.map((d: { id: number }) => d.id), [mine]);
    const shown = (await call('alpha', 'GET', `/portal/documents/invoices/${mine}`)).body;
    assert.equal(shown.total, '100.00');
    assert.equal(shown.leadId, undefined);
    assert.equal((await call('alpha', 'GET', `/portal/documents/invoices/${theirs}`)).status, 404);
    assert.equal((await call('alpha', 'GET', `/portal/documents/invoices/${draft}`)).status, 404);
    assert.equal((await call('alpha', 'GET', `/portal/documents/estimates/${mine}`)).status, 404);
    assert.equal((await call('beta', 'GET', '/portal/documents/invoices')).status, 403);
  });

  it('answers a quote once, from the portal or a private link', async () => {
    const estimate = await sent('estimates', ids.alpha);
    const link = (await call('admin', 'POST', `/access/documents/${estimate}/link`)).body.path.split('/').pop();
    assert.equal((await call(null, 'GET', `/public/documents/${link}`)).body.state, 'sent');
    assert.equal((await call(null, 'GET', '/public/documents/nope')).status, 404);
    assert.equal((await call('alpha', 'POST', `/portal/documents/estimates/${estimate}/respond`, { answer: 'accepted' })).status, 200);
    const again = await call(null, 'POST', `/public/documents/${link}/respond`, { answer: 'declined', name: 'Someone' });
    assert.equal(again.status, 409);
    const draft = (
      await call('admin', 'POST', '/sales/estimates', {
        customerId: ids.alpha,
        currencyId: ids.currency,
        issueDate: '2030-01-01',
        lines: [{ name: 'x', quantity: '1', rate: '1' }],
      })
    ).body.id;
    assert.equal((await call('admin', 'POST', `/access/documents/${draft}/link`)).status, 409);
  });
});

describe('tickets and knowledge', () => {
  it('keeps other customers’ tickets and all internal notes out', async () => {
    const department = (await one<{ id: number }>('SELECT id FROM departments LIMIT 1'))!.id;
    const ticket = (await call('alpha', 'POST', '/portal/tickets', { subject: 'Help', message: 'Broken', departmentId: department })).body.id;
    await call('admin', 'POST', `/tickets/${ticket}/replies`, { body: 'SECRET internal note', kind: 'note' });
    await call('admin', 'POST', `/tickets/${ticket}/replies`, { body: 'We are on it' });
    const view = (await call('alpha', 'GET', `/portal/tickets/${ticket}`)).body;
    assert.equal(JSON.stringify(view).includes('SECRET'), false);
    assert.equal(view.replies.length, 2);
    assert.equal((await call('beta', 'GET', `/portal/tickets/${ticket}`)).status, 404);
    assert.equal((await call('beta', 'POST', `/portal/tickets/${ticket}/replies`, { body: 'x' })).status, 404);
    assert.equal((await call('beta', 'GET', '/portal/tickets')).body.tickets.length, 0);
  });

  it('shows only published, non-internal articles', async () => {
    await call('admin', 'POST', '/knowledge/groups', { name: 'G' });
    const group = (await one<{ id: number }>('SELECT id FROM kb_groups'))!.id;
    const add = (title: string, published: boolean, internal: boolean) =>
      call('admin', 'POST', '/knowledge', { groupId: group, title, published, internal });
    const hidden = (await add('Internal', true, true)).body.id;
    await add('Draft', false, false);
    await add('Public', true, false);
    assert.deepEqual((await call('alpha', 'GET', '/portal/knowledge')).body.map((a: { title: string }) => a.title), ['Public']);
    assert.equal((await call('alpha', 'POST', `/portal/knowledge/${hidden}/vote`, { helpful: true })).status, 404);
  });
});

describe('removing access', () => {
  it('takes effect immediately', async () => {
    await call('admin', 'DELETE', `/access/customers/${ids.beta}/contacts/${ids.betaContact}`);
    assert.equal((await call('beta', 'GET', '/portal/me')).status, 401);
    await call('admin', 'PATCH', `/customers/${ids.alpha}`, { active: false });
    assert.equal((await call('alpha', 'GET', '/portal/me')).status, 401);
    assert.equal((await call(null, 'POST', '/portal/login', { email: 'alpha@example.test', password })).status, 401);
  });
});

describe('web forms', () => {
  it('creates a lead, ignores bots, and stops when switched off', async () => {
    assert.equal((await call('admin', 'POST', '/access/forms', { name: 'Support', kind: 'ticket' })).status, 400);
    await call('admin', 'POST', '/access/forms', { name: 'Website', kind: 'lead' });
    const form = (await call('admin', 'GET', '/access/forms')).body.forms[0];
    const count = async () => (await query('SELECT id FROM leads')).length;
    const before = await count();
    assert.equal((await call(null, 'POST', `/public/forms/${form.token}`, { name: 'Bot', email: '', website: 'spam' })).status, 201);
    assert.equal(await count(), before);
    assert.equal((await call(null, 'POST', `/public/forms/${form.token}`, { name: 'Real', email: 'r@example.test', message: 'Hi' })).status, 201);
    assert.equal(await count(), before + 1);
    assert.equal((await call(null, 'POST', `/public/forms/${form.token}`, { name: 'x', email: '', assignedTo: 1 })).status, 400);
    await call('admin', 'PATCH', `/access/forms/${form.id}`, { active: false });
    assert.equal((await call(null, 'GET', `/public/forms/${form.token}`)).status, 404);
  });
});
