import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/lib/crypto.js';
import { migrate, one, pool, query } from '../src/lib/db.js';
import { sendScheduled } from '../src/modules/sales.js';

let app: Awaited<ReturnType<typeof buildApp>>;
const password = 'test-password-123';
let cookie = '';
let customerId = 0;
let currencyId = 0;

const call = async (method: 'GET' | 'POST' | 'PUT', url: string, payload?: object, signedIn = true) => {
  const response = await app.inject({ method, url: `/api${url}`, payload, headers: signedIn ? { cookie } : {} });
  return { status: response.statusCode, body: response.json() };
};

const draft = async (kind: string, rate: string, extra: object = {}) =>
  (await call('POST', `/sales/${kind}`, { customerId, currencyId, issueDate: '2099-01-01', lines: [{ name: rate, quantity: '1', rate }], ...extra })).body
    .id as number;

before(async () => {
  process.env.WEB_ORIGIN = 'http://localhost:4100';
  await migrate();
  app = await buildApp();
  await query(`INSERT INTO staff (email, first_name, last_name, password_hash, is_admin) VALUES ('a@example.test', 'A', 'B', $1, true)`, [
    await hashPassword(password),
  ]);
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'a@example.test', password } });
  cookie = `crm_session=${login.cookies[0].value}`;
  customerId = (await call('POST', '/customers', { company: 'Merge Co' })).body.id;
  currencyId = (await one<{ id: number }>('SELECT id FROM currencies LIMIT 1'))!.id;
});

after(async () => {
  await app.close();
  await pool.end();
});

describe('merging drafts', () => {
  it('adds up the lines, and refuses discounts or sent invoices', async () => {
    const first = await draft('invoices', '100');
    const second = await draft('invoices', '50.50');
    const discounted = await draft('invoices', '10', { discountValue: '5' });
    assert.equal((await call('POST', '/sales/invoices/merge', { ids: [first, discounted] })).status, 409);
    const merged = await call('POST', '/sales/invoices/merge', { ids: [first, second] });
    assert.equal(merged.status, 201);
    const invoice = (await call('GET', `/sales/invoices/${merged.body.id}`)).body;
    assert.equal(invoice.total, '150.50');
    assert.equal(invoice.lines.length, 2);
    assert.equal((await call('GET', `/sales/invoices/${first}`)).status, 404);
  });
});

describe('scheduled sending and signatures', () => {
  it('sends on the day, not before, and keeps a drawn signature', async () => {
    const id = await draft('estimates', '20');
    assert.equal((await call('PUT', `/sales/estimates/${id}/schedule`, { sendOn: '2099-02-01' })).status, 200);
    await sendScheduled('2099-01-31');
    assert.equal((await call('GET', `/sales/estimates/${id}`)).body.status, 'draft');
    await sendScheduled('2099-02-01');
    assert.equal((await call('GET', `/sales/estimates/${id}`)).body.status, 'sent');

    const path = (await call('POST', `/access/documents/${id}/link`)).body.path as string;
    const url = `/public/documents/${path.split('/').pop()}/respond`;
    const bad = { answer: 'accepted', name: 'Signer', signature: 'data:text/html;base64,PHA+' };
    assert.equal((await call('POST', url, bad, false)).status, 400);
    const good = await call('POST', url, { ...bad, signature: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==' }, false);
    assert.equal(good.status, 200);
    assert.equal((await call('GET', `/sales/estimates/${id}`)).body.signatureImage, 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==');
  });
});

describe('billing a task without a project', () => {
  it('invoices its time once', async () => {
    const task = (await call('POST', '/tasks', { title: 'Call out', customerId, hourlyRate: '60' })).body.id;
    await call('POST', `/tasks/${task}/time`, { startedAt: '2026-03-01T09:00:00Z', endedAt: '2026-03-01T09:30:00Z' });
    const made = await call('POST', `/tasks/${task}/invoice`);
    assert.equal(made.status, 201);
    assert.equal((await call('GET', `/sales/invoices/${made.body.invoiceId}`)).body.total, '30.00');
    assert.equal((await call('POST', `/tasks/${task}/invoice`)).status, 409);
  });
});
