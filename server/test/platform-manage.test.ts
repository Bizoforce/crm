// What the super admin controls beyond switching companies off: sign-up, approval, limits, a
// company's page, help for its administrators and the platform's own settings. Companies get
// real databases of their own, made here and dropped again at the end.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { buildApp } from '../src/app.js';
import { hashPassword, totpCode } from '../src/lib/crypto.js';
import { platformPool, pool, query } from '../src/lib/db.js';
import { setServiceHttp } from '../src/lib/integrations.js';
import { inviteAdmin } from '../src/lib/platform-admin.js';
import { setPlatformMail } from '../src/lib/platform-mail.js';
import { captchaMissing } from '../src/lib/platform-settings.js';
import { createTenant, findTenant, forgetTenants, migratePlatform, setLegalDocument } from '../src/lib/platform.js';
import { inTenant } from '../src/lib/tenant.js';
import { assertStorageRoom, uploadDir } from '../src/modules/files.js';

const prefix = `crm_testg_${Date.now()}_`;
process.env.MULTI_TENANT = 'yes';
process.env.TENANT_DB_PREFIX = prefix;
process.env.WEB_ORIGIN = 'http://crm.example:4100';
process.env.APP_SECRET = 'a-test-secret-that-is-long-enough-123';
process.env.UPLOAD_DIR = `uploads-test/pm-${Date.now()}`;
delete process.env.PLATFORM_CAPTCHA_SITE_KEY;
delete process.env.PLATFORM_CAPTCHA_SECRET;
delete process.env.PLATFORM_SMTP_URL;

let app: Awaited<ReturnType<typeof buildApp>>;
const password = 'test-password-123';
const operatorEmail = 'boss@platform.test';
const mails: { to: string; subject: string; body: string }[] = [];
let mailFails = false;
let secret = '';
let cookie = '';
let alphaCookie = '';
let visitor = 0;

type Extra = { slug?: string; cookie?: string };
const call = async (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: object, extra: Extra = {}) => {
  const host = extra.slug ? `${extra.slug}.crm.example:4100` : 'crm.example:4100';
  const response = await app.inject({
    method,
    url: `/api${url}`,
    payload,
    // Each request comes from its own address, so that rate limits do not meet these tests.
    remoteAddress: `198.51.100.${(visitor++ % 250) + 1}`,
    headers: { host, cookie: extra.cookie ?? (extra.slug ? alphaCookie : cookie), ...(method !== 'GET' ? { origin: `http://${host}` } : {}) },
  });
  return { status: response.statusCode, body: response.json(), response };
};
const admin = (method: Parameters<typeof call>[0], url: string, payload?: object) => call(method, `/platform/admin${url}`, payload);

/** A fresh authenticator code, forgetting that this half minute's was used. */
const code = async () => {
  await platformPool.query('UPDATE platform_admins SET totp_last_step = NULL');
  return totpCode(secret, Math.floor(Date.now() / 30_000));
};
const linkIn = (body: string) => body.match(/#([A-Za-z0-9_-]{43})/)![1];
const alphaDo = <Result>(work: () => Promise<Result>) => findTenant('alpha').then((tenant) => inTenant(tenant!, work));
const signIn = (slug: string, email: string, pass = password) => call('POST', '/auth/login', { email, password: pass }, { slug, cookie: '' });

const ask = async (slug: string, email: string) => {
  const { version } = (await call('GET', '/platform/legal')).body;
  return call('POST', '/platform/signup', { company: `${slug} Ltd`, slug, firstName: 'Sam', lastName: 'Lee', email, accept: version });
};

before(async () => {
  await migratePlatform();
  app = await buildApp();
  setPlatformMail(async (to, subject, body) => {
    if (mailFails) throw new Error('connection refused');
    mails.push({ to, subject, body });
  });
  await setLegalDocument('terms', 'Test terms. '.repeat(30));
  await setLegalDocument('privacy', 'Test privacy notice. '.repeat(30));
  await createTenant({ slug: 'alpha', company: 'Alpha Staffing', email: 'owner@alpha.test', firstName: 'A', lastName: 'L', passwordHash: await hashPassword(password) });
  await alphaDo(() => query("INSERT INTO customers (company) VALUES ('Secret Client')"));

  const token = (await inviteAdmin(operatorEmail)).split('#')[1];
  secret = (await call('POST', '/platform/admin/setup/start', { token })).body.secret;
  assert.equal((await admin('POST', '/setup/finish', { token, password: 'operator-password-123', code: await code() })).status, 200);
  const login = await admin('POST', '/login', { email: operatorEmail, password: 'operator-password-123', code: await code() });
  cookie = `platform_session=${login.response.cookies[0].value}`;
  alphaCookie = `crm_session=${(await signIn('alpha', 'owner@alpha.test')).response.cookies[0].value}`;
});

after(async () => {
  setPlatformMail(null);
  await app.close();
  const { rows } = await platformPool.query<{ datname: string }>('SELECT datname FROM pg_database WHERE datname LIKE $1', [`${prefix}%`]);
  await pool.end();
  const cleaner = new (await import('pg')).default.Client({ connectionString: process.env.DATABASE_URL });
  await cleaner.connect();
  for (const { datname } of rows) await cleaner.query(`DROP DATABASE ${datname} WITH (FORCE)`);
  const roles = await cleaner.query<{ rolname: string }>('SELECT rolname FROM pg_roles WHERE rolname LIKE $1', [`${prefix}%_user`]);
  for (const { rolname } of roles.rows) await cleaner.query(`DROP ROLE ${rolname}`);
  await cleaner.end();
});

it('keeps every new control to the signed-in operator', async () => {
  for (const [method, url] of [
    ['GET', '/companies/alpha'],
    ['PUT', '/companies/alpha'],
    ['POST', '/companies/alpha/administrators/1/reset-password'],
    ['POST', '/companies/alpha/administrators/1/reset-2fa'],
    ['GET', '/signups'],
    ['POST', '/signups/1/approve'],
    ['DELETE', '/signups/1'],
    ['GET', '/settings'],
    ['PUT', '/settings/signup'],
    ['PUT', '/settings/mail'],
    ['POST', '/settings/mail/remove'],
    ['PUT', '/settings/captcha'],
  ] as const) {
    const body = method === 'GET' || method === 'DELETE' ? undefined : { code: '000000', open: true, approval: false, notes: '', maxUsers: null, storageMb: null };
    const response = await call(method, `/platform/admin${url}`, body, { cookie: '' });
    // A body that does not fit may be refused first; nothing may succeed.
    assert.ok([400, 401].includes(response.status), `${method} ${url}: ${response.status}`);
    assert.equal((await call(method, `/platform/admin${url}`, body, { slug: 'alpha' })).status, 404, url);
  }
});

describe('sign-up control', () => {
  it('closes and opens sign-up', async () => {
    assert.equal((await admin('PUT', '/settings/signup', { open: false, approval: false })).status, 200);
    assert.equal((await call('GET', '/platform/where')).body.signupOpen, false);
    assert.equal((await ask('bravo', 'sam@bravo.test')).status, 503);
    await admin('PUT', '/settings/signup', { open: true, approval: true });
    assert.equal((await call('GET', '/platform/where')).body.signupOpen, true);
  });

  it('holds a company until it is approved', async () => {
    assert.equal((await ask('bravo', 'sam@bravo.test')).status, 202);
    const first = linkIn(mails.at(-1)!.body);
    // Sending again replaces the link.
    const [waiting] = (await admin('GET', '/signups')).body;
    assert.equal(waiting.confirmedAt, null);
    assert.equal((await admin('POST', `/signups/${waiting.id}/approve`)).status, 404, 'the address is not proved yet');
    assert.equal((await admin('POST', `/signups/${waiting.id}/resend`)).status, 200);
    const token = linkIn(mails.at(-1)!.body);
    assert.equal((await call('POST', '/platform/pending', { token: first })).status, 400);

    const confirmed = await call('POST', '/platform/confirm', { token, password });
    assert.equal(confirmed.status, 202);
    assert.equal(confirmed.body.waiting, true);
    assert.equal(mails.at(-1)!.to, operatorEmail, 'the operator is told');
    forgetTenants();
    assert.equal(await findTenant('bravo'), undefined);
    assert.equal((await call('POST', '/platform/confirm', { token, password })).status, 400, 'a link works once');
    assert.equal((await call('GET', '/platform/address/bravo')).body.available, false, 'the address is held');
    const stored = (await platformPool.query('SELECT chosen_password FROM signups')).rows[0].chosen_password;
    assert.ok(!stored.includes(password));
    const listed = (await admin('GET', '/signups')).body;
    assert.ok(listed[0].confirmedAt);
    assert.ok(!JSON.stringify(listed).includes('scrypt'));
    assert.equal((await admin('POST', `/signups/${waiting.id}/resend`)).status, 404);

    // Restarting the platform keeps what is waiting.
    await migratePlatform();
    assert.equal((await admin('POST', `/signups/${waiting.id}/approve`)).status, 200);
    assert.equal(mails.at(-1)!.to, 'sam@bravo.test');
    forgetTenants();
    assert.equal((await findTenant('bravo'))!.status, 'active');
    assert.equal((await signIn('bravo', 'sam@bravo.test')).status, 200);
    assert.deepEqual((await admin('GET', '/signups')).body, []);
    assert.equal((await admin('POST', `/signups/${waiting.id}/approve`)).status, 404);
  });

  it('removes a request', async () => {
    await ask('gamma', 'sam@gamma.test');
    const [waiting] = (await admin('GET', '/signups')).body;
    const token = linkIn(mails.at(-1)!.body);
    assert.equal((await admin('DELETE', `/signups/${waiting.id}`)).status, 200);
    assert.equal((await call('POST', '/platform/confirm', { token, password })).status, 400);
    await admin('PUT', '/settings/signup', { open: true, approval: false });
  });

  it('is not offered on a live server without the check, unless that was chosen', () => {
    const before = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    assert.equal(captchaMissing(null), true);
    process.env.PLATFORM_CAPTCHA = 'off';
    assert.equal(captchaMissing(null), false);
    delete process.env.PLATFORM_CAPTCHA;
    process.env.NODE_ENV = before;
  });
});

describe('a company', () => {
  const person = (n: number) => ({ email: `p${n}@alpha.test`, firstName: 'P', lastName: String(n), password });
  const limit = (maxUsers: number | null, storageMb: number | null = null) => admin('PUT', '/companies/alpha', { notes: 'Paid in advance', maxUsers, storageMb });

  it('may be limited to a number of active users', async () => {
    assert.equal((await limit(2)).status, 200);
    // Sent together: only one can take the last place.
    const both = await Promise.all([1, 2].map((n) => call('POST', '/staff', person(n), { slug: 'alpha' })));
    assert.deepEqual(both.map((r) => r.status).sort(), [201, 409]);
    const added = both.find((r) => r.status === 201)!.body;
    // Someone not active takes no place, until they are made active.
    const idle = await call('POST', '/staff', { ...person(3), active: false }, { slug: 'alpha' });
    assert.equal(idle.status, 201);
    assert.equal((await call('PATCH', `/staff/${idle.body.id}`, { active: true }, { slug: 'alpha' })).status, 409);
    assert.equal((await call('PATCH', `/staff/${added.id}`, { firstName: 'Q' }, { slug: 'alpha' })).status, 200);
    assert.equal((await call('PATCH', `/staff/${added.id}`, { active: false }, { slug: 'alpha' })).status, 200);
    assert.equal((await call('PATCH', `/staff/${idle.body.id}`, { active: true }, { slug: 'alpha' })).status, 200);
    await limit(null);
    assert.equal((await call('POST', '/staff', person(4), { slug: 'alpha' })).status, 201);
  });

  it('may be limited in file storage', async () => {
    await limit(null, 1);
    await alphaDo(async () => {
      await assertStorageRoom();
      await mkdir(uploadDir(), { recursive: true });
      await writeFile(path.join(uploadDir(), 'big'), Buffer.alloc(1024 * 1024));
      await assert.rejects(assertStorageRoom(), /file storage/);
    });
    await limit(null, null);
    await alphaDo(() => assertStorageRoom());
  });

  it('has a page with its figures, administrators and history, and no records', async () => {
    const page = (await admin('GET', '/companies/alpha')).body;
    assert.equal(page.notes, 'Paid in advance');
    assert.deepEqual(page.administrators.map((a: { email: string }) => a.email), ['owner@alpha.test']);
    assert.ok(page.history.some((entry: { action: string }) => entry.action === 'company.limits'));
    const text = JSON.stringify(page);
    for (const hidden of ['Secret Client', 'p1@alpha.test', 'scrypt']) assert.ok(!text.includes(hidden), hidden);
    assert.equal((await admin('GET', '/companies/nobody')).status, 404);
  });

  it('sends a password link to its administrator only', async () => {
    const [owner] = (await admin('GET', '/companies/alpha')).body.administrators;
    const ordinary = (await alphaDo(() => query<{ id: number }>("SELECT id FROM staff WHERE email = 'p4@alpha.test'")))[0];
    assert.equal((await admin('POST', `/companies/alpha/administrators/${ordinary.id}/reset-password`)).status, 404);
    const sent = await admin('POST', `/companies/alpha/administrators/${owner.id}/reset-password`);
    assert.equal(sent.status, 200);
    const mail = mails.at(-1)!;
    assert.equal(mail.to, 'owner@alpha.test');
    assert.ok(mail.body.includes('http://alpha.crm.example:4100/reset#'));
    assert.ok(!JSON.stringify(sent.body).includes('#'), 'the operator is not given the link');
    const next = 'another-password-123';
    assert.equal((await call('POST', '/auth/reset', { token: linkIn(mail.body), password: next }, { slug: 'alpha' })).status, 200);
    const login = await signIn('alpha', 'owner@alpha.test', next);
    assert.equal(login.status, 200);
    alphaCookie = `crm_session=${login.response.cookies[0].value}`;
    const logged = (await call('GET', '/activity', undefined, { slug: 'alpha' })).body.items.map((i: { action: string }) => i.action);
    assert.ok(logged.includes('platform.password_reset_sent'), 'the company can see it');
  });

  it('turns two-factor off only with a fresh code', async () => {
    const [owner] = (await admin('GET', '/companies/alpha')).body.administrators;
    await alphaDo(() => query("UPDATE staff SET totp_enabled = true, totp_secret = 'ABCDEFGH' WHERE id = $1", [owner.id]));
    const url = `/companies/alpha/administrators/${owner.id}/reset-2fa`;
    assert.equal((await admin('POST', url, { code: '000000' })).status, 400);
    assert.equal((await admin('POST', url, { code: await code() })).status, 200);
    const [now] = await alphaDo(() => query('SELECT totp_enabled AS on, totp_secret AS secret FROM staff WHERE id = $1', [owner.id]));
    assert.deepEqual(now, { on: false, secret: null });
    assert.equal((await call('GET', '/auth/me', undefined, { slug: 'alpha' })).status, 401, 'signed out');
    assert.equal(mails.at(-1)!.to, 'owner@alpha.test');
    await admin('POST', '/companies/alpha/suspend');
    assert.equal((await admin('POST', url, { code: await code() })).status, 409);
    await admin('POST', '/companies/alpha/activate');
  });
});

describe('platform settings', () => {
  const mail = { host: 'smtp.example.test', port: 587, secure: false, user: 'robot', password: 'mail-password-xyz', from: 'CRM <no-reply@example.test>' };
  const settings = async () => (await admin('GET', '/settings')).body;
  const stored = async () => (await platformPool.query('SELECT value FROM platform_settings')).rows.map((row) => row.value).join(' ');

  it('saves a mail server only with a code and a message that gets through', async () => {
    assert.equal((await admin('PUT', '/settings/mail', { ...mail, code: '000000' })).status, 400);
    mailFails = true;
    assert.equal((await admin('PUT', '/settings/mail', { ...mail, code: await code() })).status, 502);
    assert.equal((await settings()).mail.source, 'none');
    mailFails = false;
    assert.equal((await admin('PUT', '/settings/mail', { ...mail, code: await code() })).status, 200);
    assert.equal(mails.at(-1)!.to, operatorEmail);
    const shown = await settings();
    assert.equal(shown.mail.source, 'screen');
    assert.ok(!JSON.stringify(shown).includes(mail.password));
    assert.ok(!(await stored()).includes(mail.password), 'kept encrypted');
    // An empty password keeps the saved one, but never sends it to a different server.
    assert.equal((await admin('PUT', '/settings/mail', { ...mail, password: '', from: 'New <n@example.test>', code: await code() })).status, 200);
    assert.equal((await admin('PUT', '/settings/mail', { ...mail, host: 'elsewhere.test', password: '', code: await code() })).status, 400);
    assert.equal((await admin('POST', '/settings/mail/test')).status, 200);
    assert.equal((await admin('POST', '/settings/mail/remove', { code: await code() })).status, 200);
    assert.equal((await settings()).mail.source, 'none');
  });

  it('saves the "I am human" keys only when the check passes', async () => {
    let passes = false;
    setServiceHttp((async () => new Response(JSON.stringify({ success: passes }))) as typeof fetch);
    const keys = { siteKey: 'site-key-123456', secret: 'secret-key-123456', answer: 'solved' };
    assert.equal((await admin('PUT', '/settings/captcha', { ...keys, code: await code() })).status, 400);
    assert.equal((await settings()).captcha.source, 'none');
    passes = true;
    assert.equal((await admin('PUT', '/settings/captcha', { ...keys, code: await code() })).status, 200);
    assert.deepEqual((await settings()).captcha, { source: 'screen', siteKey: keys.siteKey });
    assert.equal((await call('GET', '/platform/where')).body.captcha, keys.siteKey);
    assert.ok(!(await stored()).includes(keys.secret));
    // Sign-up now needs it.
    passes = false;
    assert.equal((await ask('delta', 'sam@delta.test')).status, 400);
    assert.equal((await admin('POST', '/settings/captcha/remove', { code: await code() })).status, 200);
    assert.equal((await ask('delta', 'sam@delta.test')).status, 202);
  });
});
