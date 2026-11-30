// Categories on an employee's documents.
import assert from 'node:assert/strict';
import { after, before, it } from 'node:test';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/lib/crypto.js';
import { migrate, one, pool, query } from '../src/lib/db.js';

let app: Awaited<ReturnType<typeof buildApp>>;
const password = 'test-password-123';
let cookie = '';
let staffId = 0;

const call = async (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object | Buffer, headers: Record<string, string> = {}) => {
  const response = await app.inject({ method, url: `/api${url}`, payload, headers: { cookie, ...headers } });
  return { status: response.statusCode, body: response.json() };
};

const upload = (url: string) => {
  const boundary = 'files-boundary';
  const crlf = String.fromCharCode(13, 10);
  const body = [`--${boundary}`, 'Content-Disposition: form-data; name="file"; filename="pan.pdf"', 'Content-Type: application/pdf', '', 'x', `--${boundary}--`, ''];
  return call('POST', url, Buffer.from(body.join(crlf)), { 'content-type': `multipart/form-data; boundary=${boundary}` });
};

before(async () => {
  process.env.WEB_ORIGIN = 'http://localhost:4100';
  await migrate();
  app = await buildApp();
  await query("INSERT INTO staff (email, first_name, last_name, password_hash, is_admin) VALUES ('boss@files.test', 'B', 'S', $1, true)", [
    await hashPassword(password),
  ]);
  staffId = (await one<{ id: number }>("SELECT id FROM staff WHERE email = 'boss@files.test'"))!.id;
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'boss@files.test', password } });
  cookie = `crm_session=${login.cookies[0].value}`;
});

after(async () => {
  await app.close();
  await pool.end();
});

it('keeps a category on each employee document, from the list only', async () => {
  const base = `/hr/employees/${staffId}/attachments`;
  const added = await upload(`${base}?category=${encodeURIComponent('ID proof')}`);
  assert.equal(added.status, 201, JSON.stringify(added.body));
  assert.equal(added.body[0].category, 'ID proof');
  assert.equal((await upload(`${base}?category=Anything`)).status, 400);
  const file = added.body[0].id;
  const changed = await call('PATCH', `${base}/${file}`, { category: 'Bank and tax' });
  assert.equal(changed.body[0].category, 'Bank and tax');
  assert.equal((await call('PATCH', `${base}/${file}`, { category: 'Anything' })).status, 400);
});

it('has categories for employees only', async () => {
  const customerId = (await call('POST', '/customers', { company: 'Buyer Ltd' })).body.id;
  assert.equal((await upload(`/customers/${customerId}/attachments?category=Other`)).status, 400);
  const added = await upload(`/customers/${customerId}/attachments`);
  assert.equal(added.status, 201);
  assert.equal((await call('PATCH', `/customers/${customerId}/attachments/${added.body[0].id}`, { category: 'Other' })).status, 400);
});
