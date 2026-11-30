import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { after, before, describe, it } from 'node:test';
import { buildApp } from '../src/app.js';
import { base32Encode, hashPassword, totpCode } from '../src/lib/crypto.js';
import { migrate, one, pool, query } from '../src/lib/db.js';

let app: Awaited<ReturnType<typeof buildApp>>;
const password = 'test-password-123';

async function call(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, cookie?: string, payload?: object) {
  const response = await app.inject({ method, url, payload, headers: cookie ? { cookie } : {} });
  return { status: response.statusCode, body: response.headers['content-type']?.toString().includes('json') ? response.json() : response.body, response };
}

async function login(email: string, secret = password) {
  const { response } = await call('POST', '/api/auth/login', undefined, { email, password: secret });
  const session = response.cookies.find((item) => item.name === 'crm_session');
  return session ? `crm_session=${session.value}` : undefined;
}

function upload(cookie: string, filename: string, content: string) {
  const boundary = 'x-test-boundary';
  return app.inject({
    method: 'POST',
    url: '/api/files',
    headers: { cookie, 'content-type': `multipart/form-data; boundary=${boundary}` },
    payload: `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: text/html\r\n\r\n${content}\r\n--${boundary}--\r\n`,
  });
}

async function addStaff(email: string, passwordHash: string, extra: { isAdmin?: boolean; roleId?: number } = {}) {
  const row = await one<{ id: number }>(
    `INSERT INTO staff (email, first_name, last_name, password_hash, is_admin, role_id)
     VALUES ($1, 'Test', 'Person', $2, $3, $4) RETURNING id`,
    [email, passwordHash, extra.isAdmin ?? false, extra.roleId ?? null],
  );
  return row!.id;
}

async function addRole(name: string, permissions: object) {
  return (await one<{ id: number }>('INSERT INTO roles (name, permissions) VALUES ($1, $2) RETURNING id', [name, permissions]))!.id;
}

let admin: string;
let manager: string;
let managerRoleId: number;
let powerRoleId: number;
let adminId: number;

before(async () => {
  process.env.WEB_ORIGIN = 'http://localhost:4100';
  await migrate();
  app = await buildApp();
  const passwordHash = await hashPassword(password);
  adminId = await addStaff('admin@example.test', passwordHash, { isAdmin: true });
  managerRoleId = await addRole('Manager', { staff: ['view', 'create', 'edit'], roles: ['view', 'create', 'edit'], files: ['view_own', 'create'] });
  powerRoleId = await addRole('Power', { settings: ['view', 'edit'] });
  await addStaff('manager@example.test', passwordHash, { roleId: managerRoleId });
  admin = (await login('admin@example.test'))!;
  manager = (await login('manager@example.test'))!;
});

after(async () => {
  await app.close();
  await pool.end();
  await rm('uploads-test', { recursive: true, force: true });
});

describe('totp', () => {
  it('matches the RFC 6238 SHA-1 test vector', () => {
    const secret = base32Encode(Buffer.from('12345678901234567890'));
    assert.equal(totpCode(secret, Math.floor(59 / 30)), '287082');
  });
});

describe('sign-in', () => {
  it('rejects a wrong password and unknown email the same way', async () => {
    const wrong = await call('POST', '/api/auth/login', undefined, { email: 'admin@example.test', password: 'nope' });
    const unknown = await call('POST', '/api/auth/login', undefined, { email: 'nobody@example.test', password: 'nope' });
    assert.equal(wrong.status, 401);
    assert.deepEqual(wrong.body, unknown.body);
  });

  it('requires a session', async () => {
    assert.equal((await call('GET', '/api/auth/me')).status, 401);
    assert.equal((await call('GET', '/api/staff')).status, 401);
    assert.equal((await call('GET', '/api/files')).status, 401);
  });

  it('refuses writes from another origin', async () => {
    const response = await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie: admin, origin: 'https://evil.example' } });
    assert.equal(response.statusCode, 403);
  });

  it('asks for a code once two-factor is on, and refuses a reused code', async () => {
    const passwordHash = await hashPassword(password);
    await addStaff('otp@example.test', passwordHash);
    const cookie = (await login('otp@example.test'))!;
    const { body } = await call('POST', '/api/auth/2fa/setup', cookie);
    const code = totpCode(body.secret, Math.floor(Date.now() / 30_000));
    assert.equal((await call('POST', '/api/auth/2fa/enable', cookie, { code })).status, 200);

    const first = await call('POST', '/api/auth/login', undefined, { email: 'otp@example.test', password });
    assert.deepEqual(first.body, { twoFactorRequired: true });
    assert.equal(first.response.cookies.length, 0);
    const replay = await call('POST', '/api/auth/login', undefined, { email: 'otp@example.test', password, code });
    assert.equal(replay.status, 401);
  });
});

describe('permissions', () => {
  const person = { email: 'new@example.test', firstName: 'N', lastName: 'Ew', password };

  it('blocks features the role does not include', async () => {
    assert.equal((await call('GET', '/api/settings', manager)).status, 403);
    assert.equal((await call('GET', '/api/activity', manager)).status, 403);
  });

  it('stops a non-admin escalating access', async () => {
    assert.equal((await call('POST', '/api/staff', manager, { ...person, isAdmin: true })).status, 403);
    assert.equal((await call('POST', '/api/staff', manager, { ...person, roleId: powerRoleId })).status, 403);
    assert.equal((await call('PATCH', `/api/staff/${adminId}`, manager, { password: 'taken-over-123' })).status, 403);
    assert.equal((await call('POST', '/api/roles', manager, { name: 'Sneaky', permissions: { settings: ['edit'] } })).status, 403);
    assert.equal((await call('PUT', `/api/roles/${managerRoleId}`, manager, { name: 'Manager', permissions: { activity: ['view'] } })).status, 403);
  });

  it('rejects unknown permissions', async () => {
    assert.equal((await call('POST', '/api/roles', admin, { name: 'Bad', permissions: { nothing: ['view'] } })).status, 400);
    assert.equal((await call('POST', '/api/roles', admin, { name: 'Bad2', permissions: { constructor: ['view'] } })).status, 400);
  });

  it('never returns password hashes or 2FA secrets', async () => {
    const { body } = await call('GET', '/api/staff', admin);
    assert.ok(!JSON.stringify(body).match(/passwordHash|totpSecret|scrypt/));
  });

  it('ends sessions when an account is deactivated', async () => {
    const created = await call('POST', '/api/staff', admin, person);
    assert.equal(created.status, 201);
    const cookie = (await login(person.email))!;
    await call('PATCH', `/api/staff/${created.body.id}`, admin, { active: false });
    assert.equal((await call('GET', '/api/auth/me', cookie)).status, 401);
    assert.equal(await login(person.email), undefined);
  });

  it('stops an admin locking themselves out, and a partial edit keeps other fields', async () => {
    assert.equal((await call('PATCH', `/api/staff/${adminId}`, admin, { active: false })).status, 400);
    const renamed = await call('PATCH', `/api/staff/${adminId}`, admin, { firstName: 'Renamed' });
    assert.equal(renamed.body.isAdmin, true);
    assert.equal(renamed.body.active, true);
  });

  it('will not delete a role that is in use', async () => {
    assert.equal((await call('DELETE', `/api/roles/${managerRoleId}`, admin)).status, 409);
  });
});

describe('settings, files, activity', () => {
  it('stores only known settings', async () => {
    assert.equal((await call('PUT', '/api/settings', admin, { companyName: 'Acme' })).body.companyName, 'Acme');
    assert.equal((await call('PUT', '/api/settings', admin, { secretKey: 'x' })).status, 400);
  });

  it('keeps own files private and serves them as downloads', async () => {
    const mine = await upload(manager, '..\\..\\page.html', '<script>alert(1)</script>');
    assert.equal(mine.statusCode, 201);
    assert.equal(mine.json().name.includes('/'), false);
    const theirs = await upload(admin, 'admin.txt', 'secret');
    assert.equal((await call('GET', `/api/files/${theirs.json().id}/download`, manager)).status, 404);
    assert.equal((await call('GET', '/api/files', manager)).body.length, 1);
    const download = await call('GET', `/api/files/${mine.json().id}/download`, manager);
    assert.equal(download.response.headers['content-type'], 'application/octet-stream');
    assert.match(String(download.response.headers['content-disposition']), /^attachment/);
  });

  it('refuses a file over 10 MB and keeps no record of it', async () => {
    const before = (await query('SELECT id FROM files')).length;
    assert.equal((await upload(admin, 'big.bin', 'x'.repeat(10 * 1024 * 1024 + 1))).statusCode, 413);
    assert.equal((await query('SELECT id FROM files')).length, before);
  });

  it('reports duplicates and unknown roles clearly', async () => {
    const duplicate = await call('POST', '/api/staff', admin, { email: 'admin@example.test', firstName: 'A', lastName: 'B', password });
    assert.equal(duplicate.status, 409);
    const role = await call('POST', '/api/staff', admin, { email: 'x@example.test', firstName: 'A', lastName: 'B', password, roleId: 9999 });
    assert.equal(role.status, 400);
  });

  it('returns the shapes the web screens read', async () => {
    const roles = (await call('GET', '/api/roles', admin)).body;
    assert.equal(typeof roles[0]._count.staff, 'number');
    const staff = (await call('GET', '/api/staff', admin)).body;
    assert.ok(staff.some((item: { role: { name: string } | null }) => item.role?.name === 'Manager'));
    assert.equal(typeof (await call('GET', '/api/files', admin)).body[0].uploader.firstName, 'string');
  });

  it('records activity', async () => {
    const { body } = await call('GET', '/api/activity', admin);
    assert.ok(body.items.some((item: { action: string }) => item.action === 'settings.updated'));
  });
});
