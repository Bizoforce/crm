import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/lib/crypto.js';
import { migrate, one, pool, query } from '../src/lib/db.js';

let app: Awaited<ReturnType<typeof buildApp>>;
const password = 'test-password-123';
let cookie = '';

const call = async (method: 'GET' | 'POST', url: string, payload?: object, signedIn = true) => {
  const response = await app.inject({ method, url: `/api${url}`, payload, headers: signedIn ? { cookie } : {} });
  return { status: response.statusCode, body: response.json() };
};

before(async () => {
  process.env.WEB_ORIGIN = 'http://localhost:4100';
  await migrate();
  app = await buildApp();
  await query(`INSERT INTO staff (email, first_name, last_name, password_hash, is_admin) VALUES ('a@example.test', 'A', 'B', $1, true)`, [
    await hashPassword(password),
  ]);
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'a@example.test', password } });
  cookie = `crm_session=${login.cookies[0].value}`;
});

after(async () => {
  await app.close();
  await pool.end();
});

describe('estimate requests', () => {
  it('arrive from a public form and become a lead once', async () => {
    await call('POST', '/access/forms', { name: 'Get a price', kind: 'estimate' });
    const { token } = (await one<{ token: string }>("SELECT token FROM web_forms WHERE kind = 'estimate'"))!;
    const send = (body: object) => call('POST', `/public/forms/${token}`, { name: 'Ravi', email: 'ravi@example.test', ...body }, false);
    assert.equal((await send({})).status, 400);
    assert.equal((await send({ subject: 'Website', message: 'Five pages' })).status, 201);
    assert.equal((await call('GET', '/estimate-requests', undefined, false)).status, 401);

    const [request] = (await call('GET', '/estimate-requests')).body.items;
    assert.equal(request.details, 'Five pages');
    const made = await call('POST', `/estimate-requests/${request.id}/lead`);
    assert.equal(made.status, 201);
    assert.equal((await call('GET', `/leads/${made.body.leadId}`)).body.email, 'ravi@example.test');
    assert.equal((await call('POST', `/estimate-requests/${request.id}/lead`)).status, 409);
    assert.equal((await call('GET', '/estimate-requests')).body.items[0].status, 'in_progress');
  });
});
