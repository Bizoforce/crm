import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/lib/crypto.js';
import { migrate, one, pool, query } from '../src/lib/db.js';
import { queueEmail } from '../src/lib/mail.js';

let app: Awaited<ReturnType<typeof buildApp>>;
let uploads: string;
const password = 'test-password-123';
let staff = '';
let customer = 0;
let contact = 0;
let portal = '';

const call = async (cookie: string, method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, payload?: object) => {
  const response = await app.inject({ method, url: `/api${url}`, payload, headers: { cookie } });
  const json = String(response.headers['content-type']).includes('json');
  return { status: response.statusCode, body: json ? response.json() : response.body, cookies: response.cookies };
};

async function attach(url: string, name: string) {
  const boundary = 'boundary-for-tests';
  const payload = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: text/plain\r\n\r\nhello\r\n--${boundary}--\r\n`;
  const response = await app.inject({
    method: 'POST',
    url: `/api${url}`,
    payload,
    headers: { cookie: staff, 'content-type': `multipart/form-data; boundary=${boundary}` },
  });
  return response.json()[0].id as number;
}

before(async () => {
  process.env.WEB_ORIGIN = 'http://localhost:4100';
  uploads = await mkdtemp(path.join(os.tmpdir(), 'crm-portal-'));
  process.env.UPLOAD_DIR = uploads;
  await migrate();
  app = await buildApp();
  await query(`INSERT INTO staff (email, first_name, last_name, password_hash, is_admin) VALUES ('a@example.test', 'A', 'B', $1, true)`, [
    await hashPassword(password),
  ]);
  const login = await call('', 'POST', '/auth/login', { email: 'a@example.test', password });
  staff = `crm_session=${login.cookies[0].value}`;
  customer = (await call(staff, 'POST', '/customers', { company: 'Portal Co' })).body.id;
  contact = (await call(staff, 'POST', `/customers/${customer}/contacts`, { firstName: 'Pia', email: 'pia@example.test' })).body[0].id;
  await query('UPDATE contacts SET password_hash = $2, portal_access = $3 WHERE id = $1', [contact, await hashPassword(password), JSON.stringify(['projects'])]);
  const signIn = await call('', 'POST', '/portal/login', { email: 'pia@example.test', password });
  portal = `crm_portal=${signIn.cookies[0].value}`;
});

after(async () => {
  await app.close();
  await pool.end();
  await rm(uploads, { recursive: true, force: true });
});

describe('shared files', () => {
  it('stay private until shared, and only within the contact’s own company and sections', async () => {
    const own = await attach(`/customers/${customer}/attachments`, 'own.txt');
    assert.deepEqual((await call(portal, 'GET', '/portal/files')).body, []);
    assert.equal((await call(portal, 'GET', `/portal/files/${own}`)).status, 404);
    await call(staff, 'PATCH', `/customers/${customer}/attachments/${own}`, { shared: true });
    assert.equal((await call(portal, 'GET', `/portal/files/${own}`)).body, 'hello');

    const other = (await call(staff, 'POST', '/customers', { company: 'Someone else' })).body.id;
    const theirs = await attach(`/customers/${other}/attachments`, 'theirs.txt');
    await call(staff, 'PATCH', `/customers/${other}/attachments/${theirs}`, { shared: true });
    assert.equal((await call(portal, 'GET', `/portal/files/${theirs}`)).status, 404);

    const project = (await call(staff, 'POST', '/projects', { name: 'Hidden', customerId: customer, portalVisible: false })).body.id;
    const inProject = await attach(`/projects/${project}/attachments`, 'p.txt');
    await call(staff, 'PATCH', `/projects/${project}/attachments/${inProject}`, { shared: true });
    assert.equal((await call(portal, 'GET', `/portal/files/${inProject}`)).status, 404);
    assert.deepEqual((await call(portal, 'GET', '/portal/projects')).body, []);
  });
});

describe('preview as a contact', () => {
  it('can look but not change', async () => {
    const preview = await call(staff, 'POST', `/access/customers/${customer}/contacts/${contact}/preview`);
    assert.equal(preview.status, 200);
    const cookie = `crm_portal=${preview.cookies[0].value}`;
    assert.equal((await call(cookie, 'GET', '/portal/me')).body.preview, true);
    assert.equal((await call(cookie, 'PUT', '/portal/password', { current: password, next: 'another-password-9' })).status, 403);
    assert.equal((await call(cookie, 'PUT', '/portal/company', {})).status, 403);
    assert.equal((await call(cookie, 'POST', '/portal/logout')).status, 200);
  });
});

describe('email choices and data copy', () => {
  it('stops mail the contact switched off, and exports without secrets', async () => {
    assert.equal((await call(portal, 'PUT', '/portal/email-choices', { optOut: ['reminders'] })).status, 200);
    assert.equal(await queueEmail('invoice_overdue', 'PIA@example.test', {}), false);
    assert.equal(await queueEmail('ticket_reply', 'pia@example.test', {}), true);

    const copy = await call(staff, 'GET', `/customers/${customer}/contacts/${contact}/export`);
    assert.equal(copy.body.person.email, 'pia@example.test');
    assert.ok(!JSON.stringify(copy.body).includes('scrypt'));
  });
});

describe('registration', () => {
  it('is off by default and creates only an inactive customer', async () => {
    const send = (email: string) => call('', 'POST', '/public/register', { company: 'New Co', firstName: 'N', email });
    assert.equal((await send('new@example.test')).status, 404);
    await call(staff, 'PUT', '/settings', { portalRegistration: 'yes' });
    assert.equal((await send('new@example.test')).status, 201);
    assert.equal((await send('PIA@example.test')).status, 201);
    const made = await query<{ active: boolean }>("SELECT active FROM customers WHERE company = 'New Co'");
    assert.deepEqual(made, [{ active: false }]);
    assert.equal((await one<{ hash: string | null }>("SELECT password_hash AS hash FROM contacts WHERE email = 'new@example.test'"))!.hash, null);
  });
});
