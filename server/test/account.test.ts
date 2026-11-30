import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/lib/crypto.js';
import { migrate, one, pool, query } from '../src/lib/db.js';
import { setTransport } from '../src/lib/mail.js';

let app: Awaited<ReturnType<typeof buildApp>>;
const password = 'test-password-123';
const sent: { to: string; body: string }[] = [];
let admin = '';

const call = async (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object, cookie = '') => {
  // Each call comes from a new address so the sign-in rate limit does not decide the result.
  const response = await app.inject({ method, url: `/api${url}`, payload, headers: { cookie }, remoteAddress: nextAddress() });
  return { status: response.statusCode, body: response.json() };
};
let address = 0;
const nextAddress = () => `10.0.0.${++address}`;

const signIn = async (email: string, secret: string) => {
  const response = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: secret }, remoteAddress: nextAddress() });
  return { status: response.statusCode, cookie: response.cookies[0] ? `crm_session=${response.cookies[0].value}` : '' };
};

// The message is sent without waiting, so give it a moment.
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
const lastToken = () => sent.at(-1)!.body.match(/\/reset#([A-Za-z0-9_-]+)/)![1];

before(async () => {
  process.env.WEB_ORIGIN = 'http://localhost:4100';
  await migrate();
  app = await buildApp();
  await query(
    `INSERT INTO staff (email, first_name, last_name, password_hash, is_admin) VALUES ('boss@example.test', 'Boss', 'Person', $1, true)`,
    [await hashPassword(password)],
  );
  admin = (await signIn('boss@example.test', password)).cookie;
});

after(async () => {
  setTransport(null);
  await app.close();
  await pool.end();
});

describe('forgotten password', () => {
  it('says so when email is not set up', async () => {
    setTransport(null);
    assert.deepEqual((await call('POST', '/auth/forgot', { email: 'boss@example.test' })).body, { emailAvailable: false });
  });

  it('answers the same for unknown addresses and keeps the link out of the database', async () => {
    setTransport(async (message) => void sent.push(message));
    assert.deepEqual((await call('POST', '/auth/forgot', { email: 'nobody@example.test' })).body, { emailAvailable: true });
    await settle();
    assert.equal(sent.length, 0);

    assert.deepEqual((await call('POST', '/auth/forgot', { email: 'BOSS@example.test' })).body, { emailAvailable: true });
    await settle();
    assert.equal(sent.length, 1);
    const token = lastToken();
    assert.equal(await one('SELECT 1 FROM email_queue WHERE body LIKE $1', [`%${token}%`]), undefined);
    assert.equal(await one('SELECT 1 FROM staff WHERE reset_token_hash = $1', [token]), undefined);

    // A second request straight away sends nothing.
    await call('POST', '/auth/forgot', { email: 'boss@example.test' });
    await settle();
    assert.equal(sent.length, 1);
  });

  it('changes the password once and signs other sessions out', async () => {
    const token = lastToken();
    assert.equal((await call('POST', '/auth/reset', { token, password: 'short' })).status, 400);
    assert.equal((await call('POST', '/auth/reset', { token, password: 'a-new-password-456' })).status, 200);
    assert.equal((await call('GET', '/auth/me', undefined, admin)).status, 401);
    assert.equal((await signIn('boss@example.test', password)).status, 401);
    assert.equal((await signIn('boss@example.test', 'a-new-password-456')).status, 200);
    assert.equal((await call('POST', '/auth/reset', { token, password: 'another-password-789' })).status, 400);
  });

  it('cancels a link when it expires or the password changes another way', async () => {
    await call('POST', '/auth/forgot', { email: 'boss@example.test' });
    await settle();
    let token = lastToken();
    await query("UPDATE staff SET reset_expires_at = now() - interval '1 minute'");
    assert.equal((await call('POST', '/auth/reset', { token, password: 'another-password-789' })).status, 400);

    await call('POST', '/auth/forgot', { email: 'boss@example.test' });
    await settle();
    token = lastToken();
    await query('UPDATE staff SET password_hash = $1', [await hashPassword('set-by-someone-else')]);
    assert.equal((await call('POST', '/auth/reset', { token, password: 'another-password-789' })).status, 400);
  });
});

describe('billing and shipping addresses', () => {
  it('prints them on new documents and leaves issued ones alone', async () => {
    const cookie = (await signIn('boss@example.test', 'set-by-someone-else')).cookie;
    const customerId = (await call('POST', '/customers', { company: 'Acme', address: '1 Main Road', city: 'Pune' }, cookie)).body.id;
    const currencyId = (await one<{ id: number }>('SELECT id FROM currencies ORDER BY id LIMIT 1'))!.id;
    const invoice = { customerId, currencyId, issueDate: '2026-03-01', lines: [{ name: 'Work', quantity: '1', rate: '10' }] };

    const create = async () => {
      const { id } = (await call('POST', '/sales/invoices', invoice, cookie)).body;
      return (await call('GET', `/sales/invoices/${id}`, undefined, cookie)).body;
    };
    const before = await create();
    assert.equal(before.clientAddress, '1 Main Road, Pune');
    assert.equal(before.shipTo, '');

    await call('PATCH', `/customers/${customerId}`, { billingAddress: 'Accounts, 2 Bank Street', shippingAddress: 'Warehouse 7' }, cookie);
    const after = await create();
    assert.equal(after.clientAddress, 'Accounts, 2 Bank Street');
    assert.equal(after.shipTo, 'Warehouse 7');
    assert.equal((await call('GET', `/sales/invoices/${before.id}`, undefined, cookie)).body.clientAddress, '1 Main Road, Pune');
  });
});
