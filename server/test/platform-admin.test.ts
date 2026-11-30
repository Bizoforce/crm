// The super admin: who may get in, what is shown, and what can be done. Companies get real
// databases of their own, made here and dropped again at the end.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { buildApp } from '../src/app.js';
import { hashPassword, totpCode } from '../src/lib/crypto.js';
import { platformPool, pool, query } from '../src/lib/db.js';
import { inviteAdmin, listAdmins, removeAdmin } from '../src/lib/platform-admin.js';
import { adoptDatabase, createTenant, findTenant, migratePlatform } from '../src/lib/platform.js';
import { inTenant } from '../src/lib/tenant.js';

const prefix = `crm_testa_${Date.now()}_`;
process.env.MULTI_TENANT = 'yes';
process.env.TENANT_DB_PREFIX = prefix;
process.env.WEB_ORIGIN = 'http://crm.example:4100';
process.env.APP_SECRET = 'a-test-secret-that-is-long-enough-123';
process.env.UPLOAD_DIR = `uploads-test/pa-${Date.now()}`;

let app: Awaited<ReturnType<typeof buildApp>>;
const password = 'test-password-123';
const operatorPassword = 'operator-password-123';
const email = 'owner@platform.test';
const origin = 'http://crm.example:4100';
let secret = '';
let cookie = '';

type Extra = { slug?: string; cookie?: string; origin?: string | null };
const call = async (method: 'GET' | 'POST' | 'PUT', url: string, payload?: object, extra: Extra = {}) => {
  const from = extra.origin === undefined ? (extra.slug ? `http://${extra.slug}.crm.example:4100` : origin) : extra.origin;
  const response = await app.inject({
    method,
    url: `/api${url}`,
    payload,
    headers: {
      host: extra.slug ? `${extra.slug}.crm.example:4100` : 'crm.example:4100',
      cookie: extra.cookie ?? cookie,
      ...(from && method !== 'GET' ? { origin: from } : {}),
    },
  });
  return { status: response.statusCode, body: response.json(), response };
};
const admin = (method: 'GET' | 'POST' | 'PUT', url: string, payload?: object, extra: Extra = {}) => call(method, `/platform/admin${url}`, payload, extra);

/** A code from the authenticator: 0 is now, -1 the one just gone, 1 the next. */
const code = (offset: number) => totpCode(secret, Math.floor(Date.now() / 30_000) + offset);
// Each code works once; tests that need several in one half minute forget the last one used.
const forgetUsedCodes = () => platformPool.query('UPDATE platform_admins SET totp_last_step = NULL');

async function setUp(link: string) {
  const token = link.split('#')[1];
  const started = await admin('POST', '/setup/start', { token });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  secret = started.body.secret;
  return { token, started };
}

const signIn = async () => {
  await forgetUsedCodes();
  const response = await admin('POST', '/login', { email, password: operatorPassword, code: code(0) }, { cookie: '' });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  cookie = `platform_session=${response.response.cookies[0].value}`;
};

before(async () => {
  await migratePlatform();
  app = await buildApp();
  await createTenant({ slug: 'alpha', company: 'Alpha Staffing', email: 'owner@alpha.test', firstName: 'A', lastName: 'L', passwordHash: await hashPassword(password) });
  await inTenant((await findTenant('alpha'))!, () => query("INSERT INTO customers (company) VALUES ('Secret Client')"));
});

after(async () => {
  await app.close();
  // Only the databases this run made, recognised by its own prefix.
  const { rows } = await platformPool.query<{ datname: string }>('SELECT datname FROM pg_database WHERE datname LIKE $1', [`${prefix}%`]);
  await pool.end();
  const cleaner = new (await import('pg')).default.Client({ connectionString: process.env.DATABASE_URL });
  await cleaner.connect();
  for (const { datname } of rows) await cleaner.query(`DROP DATABASE ${datname} WITH (FORCE)`);
  const roles = await cleaner.query<{ rolname: string }>('SELECT rolname FROM pg_roles WHERE rolname LIKE $1', [`${prefix}%_user`]);
  for (const { rolname } of roles.rows) await cleaner.query(`DROP ROLE ${rolname}`);
  await cleaner.end();
});

describe('becoming a super admin', () => {
  it('needs the link from the command line, and an authenticator', async () => {
    assert.equal((await admin('GET', '/companies')).status, 401);
    const link = await inviteAdmin(' Owner@Platform.test ');
    assert.ok(link.startsWith(`${origin}/platform/setup#`));
    assert.deepEqual((await listAdmins()).map((a) => [a.email, a.ready]), [[email, false]]);
    assert.equal((await admin('POST', '/setup/start', { token: 'x'.repeat(43) })).status, 400);
    const { token, started } = await setUp(link);
    assert.equal(started.body.email, email);
    // Reloading shows the same key.
    assert.equal((await admin('POST', '/setup/start', { token })).body.secret, secret);
    assert.equal((await admin('POST', '/setup/finish', { token, password: 'short', code: code(0) })).status, 400);
    assert.equal((await admin('POST', '/setup/finish', { token, password: operatorPassword, code: '000000' })).status, 400);
    assert.equal((await admin('POST', '/setup/finish', { token, password: operatorPassword, code: code(-1) })).status, 200);
    assert.equal((await admin('POST', '/setup/start', { token })).status, 400, 'a link works once');
    const stored = (await platformPool.query('SELECT totp_secret, password_hash FROM platform_admins')).rows[0];
    assert.ok(!stored.totp_secret.includes(secret));
    assert.ok(!stored.password_hash.includes(operatorPassword));
  });

  it('signs in with all three, and says no more than that when refusing', async () => {
    const used = code(0);
    const wrong = [
      { email, password: 'not-the-password', code: used },
      { email: 'nobody@platform.test', password: operatorPassword, code: used },
      { email, password: operatorPassword, code: '000000' },
    ];
    for (const body of wrong) {
      const response = await admin('POST', '/login', body);
      assert.equal(response.status, 401);
      assert.equal(response.body.error, 'Wrong email, password or code');
    }
    const first = await admin('POST', '/login', { email, password: operatorPassword, code: used });
    assert.equal(first.status, 200);
    const set = first.response.cookies[0];
    assert.equal(set.httpOnly, true);
    assert.equal(set.sameSite, 'Strict');
    assert.equal(set.domain, undefined, 'the cookie is not sent to company addresses');
    assert.equal((await admin('POST', '/login', { email, password: operatorPassword, code: used })).status, 401, 'a code works once');
    cookie = `platform_session=${set.value}`;
    assert.equal((await admin('GET', '/me')).body.email, email);
  });

  it('does not let a stranger lock the operator out', async () => {
    const guess = (ip: string, body: object) =>
      app.inject({ method: 'POST', url: '/api/platform/admin/login', headers: { host: 'crm.example:4100', origin }, remoteAddress: ip, payload: body });
    const wrong = { email, password: 'not-the-password', code: '000000' };
    for (let i = 0; i < 10; i++) assert.equal((await guess('203.0.113.9', wrong)).statusCode, 401);
    assert.equal((await guess('203.0.113.9', wrong)).statusCode, 429);
    await forgetUsedCodes();
    assert.equal((await guess('198.51.100.7', { email, password: operatorPassword, code: code(0) })).statusCode, 200);
  });

  it('answers only at the platform address, and only to its own sign-in and pages', async () => {
    assert.equal((await admin('GET', '/companies', undefined, { slug: 'alpha' })).status, 404);
    // A company's page is a sibling address: its requests are refused.
    assert.equal((await admin('POST', '/companies/alpha/suspend', undefined, { origin: 'http://alpha.crm.example:4100' })).status, 403);
    assert.equal((await admin('POST', '/companies/alpha/suspend', undefined, { origin: null })).status, 403);
    // The operator's session opens nothing inside a company, and a company's opens nothing here.
    assert.equal((await call('GET', '/customers', undefined, { slug: 'alpha' })).status, 401);
    const staff = await call('POST', '/auth/login', { email: 'owner@alpha.test', password }, { slug: 'alpha', cookie: '' });
    assert.equal(staff.status, 200);
    assert.equal((await admin('GET', '/companies', undefined, { cookie: `crm_session=${staff.response.cookies[0].value}` })).status, 401);
    assert.equal((await admin('GET', '/companies', undefined, { cookie: `platform_session=${staff.response.cookies[0].value}` })).status, 401);
  });
});

describe('managing companies', () => {
  const alpha = async () => (await admin('GET', '/companies')).body.find((c: { slug: string }) => c.slug === 'alpha');

  it('shows head counts and sizes, never records', async () => {
    const row = await alpha();
    assert.equal(row.name, 'Alpha Staffing');
    assert.equal(row.status, 'active');
    assert.equal(row.ownerEmail, 'owner@alpha.test');
    assert.equal(row.people, 1);
    assert.equal(row.activePeople, 1);
    assert.ok(row.lastSignIn);
    assert.ok(row.databaseBytes > 0);
    assert.equal(row.address, 'http://alpha.crm.example:4100');
    assert.ok(!JSON.stringify((await admin('GET', '/companies')).body).includes('Secret Client'));
  });

  it('never hands the platform database to a company', async () => {
    const name = (await platformPool.query('SELECT current_database() AS name')).rows[0].name;
    for (const database of [name, 'postgres', 'template1']) {
      await assert.rejects(adoptDatabase('intruder', database, 'Intruder'), /cannot belong to a company/);
    }
  });

  it('switches off and on, still showing the figures', async () => {
    assert.equal((await admin('POST', '/companies/alpha/suspend')).status, 200);
    assert.equal((await call('GET', '/auth/me', undefined, { slug: 'alpha' })).status, 403);
    assert.equal((await alpha()).status, 'suspended');
    assert.equal((await alpha()).people, 1);
    assert.equal((await admin('POST', '/companies/alpha/activate')).status, 200);
    assert.equal((await alpha()).status, 'active');
    assert.equal((await admin('POST', '/companies/nobody/suspend')).status, 409);
  });

  it('deletes only a switched-off company, confirmed by name and a fresh code', async () => {
    await forgetUsedCodes();
    assert.equal((await admin('POST', '/companies/alpha/delete', { confirm: 'alpha', code: code(0) })).status, 409);
    await admin('POST', '/companies/alpha/suspend');
    await forgetUsedCodes();
    assert.equal((await admin('POST', '/companies/alpha/delete', { confirm: 'alpah', code: code(0) })).status, 400);
    assert.equal((await admin('POST', '/companies/alpha/delete', { confirm: 'alpha', code: '000000' })).status, 400);
    assert.ok(await findTenant('alpha'));
    assert.equal((await admin('POST', '/companies/alpha/delete', { confirm: 'alpha', code: code(0) })).status, 200);
    assert.deepEqual((await admin('GET', '/companies')).body, []);
    assert.equal((await platformPool.query('SELECT 1 FROM pg_database WHERE datname = $1', [`${prefix}alpha`])).rowCount, 0);
  });

  it('sets the terms and keeps a record of what was done', async () => {
    assert.equal((await admin('PUT', '/legal/terms', { text: 'short' })).status, 409);
    assert.equal((await admin('PUT', '/legal/terms', { text: 'Test terms. '.repeat(30) })).status, 200);
    assert.equal((await admin('GET', '/legal')).body.version, '', 'both are needed');
    assert.equal((await admin('PUT', '/legal/privacy', { text: 'Test privacy notice. '.repeat(30) })).status, 200);
    assert.ok((await admin('GET', '/legal')).body.version);
    const actions = (await admin('GET', '/activity')).body.map((entry: { action: string }) => entry.action);
    for (const action of ['admin.invited', 'admin.login', 'company.suspended', 'company.activated', 'company.deleted', 'legal.terms']) {
      assert.ok(actions.includes(action), action);
    }
  });

  it('ends sessions when signing out, starting over or being removed', async () => {
    await admin('POST', '/logout');
    assert.equal((await admin('GET', '/me')).status, 401);
    await signIn();
    await inviteAdmin(email);
    assert.equal((await admin('GET', '/me')).status, 401);
    // Until the new link is used, the old password no longer works.
    assert.equal((await admin('POST', '/login', { email, password: operatorPassword, code: code(0) })).status, 401);
    await removeAdmin(email);
    await assert.rejects(removeAdmin(email), /no operator/);
    assert.deepEqual(await listAdmins(), []);
  });
});
