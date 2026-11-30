import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { after, before, describe, it } from 'node:test';
import { buildApp } from '../src/app.js';
import { companyProfile, companyToday, formatDate } from '../src/lib/company.js';
import { hashPassword } from '../src/lib/crypto.js';
import { migrate, one, pool, query } from '../src/lib/db.js';

let app: Awaited<ReturnType<typeof buildApp>>;
const password = 'test-password-123';
const cookies: Record<string, string> = {};
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('picture')]);

async function call(who: string | null, method: 'GET' | 'PUT' | 'DELETE', url: string, payload?: object) {
  return app.inject({ method, url: `/api${url}`, payload, headers: who ? { cookie: cookies[who] } : {} });
}

function upload(who: string, filename: string, type: string, content: Buffer) {
  const boundary = 'x-boundary';
  return app.inject({
    method: 'POST',
    url: '/api/settings/logo',
    headers: { cookie: cookies[who], 'content-type': `multipart/form-data; boundary=${boundary}` },
    payload: Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${type}\r\n\r\n`),
      content,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]),
  });
}

before(async () => {
  process.env.WEB_ORIGIN = 'http://localhost:4100';
  await migrate();
  app = await buildApp();
  const hash = await hashPassword(password);
  await query(`INSERT INTO staff (email, first_name, last_name, password_hash, is_admin) VALUES ('admin@example.test', 'A', 'B', $1, true)`, [hash]);
  await query(`INSERT INTO staff (email, first_name, last_name, password_hash) VALUES ('plain@example.test', 'P', 'Q', $1)`, [hash]);
  for (const who of ['admin', 'plain']) {
    const response = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: `${who}@example.test`, password } });
    cookies[who] = `crm_session=${response.cookies[0].value}`;
  }
});

after(async () => {
  await app.close();
  await pool.end();
  await rm('uploads-test', { recursive: true, force: true });
});

describe('company time and date format', () => {
  it('takes "today" from the company time zone', async () => {
    const day = async (zone: string) => {
      assert.equal((await call('admin', 'PUT', '/settings', { timezone: zone })).statusCode, 200);
      return companyToday();
    };
    // These two zones are 25 hours apart, so they are never on the same date.
    assert.notEqual(await day('Pacific/Kiritimati'), await day('Pacific/Pago_Pago'));
    const date = await one<{ d: string }>("SELECT company_date('2030-01-01T10:00:00Z') AS d");
    assert.equal(date!.d, '2029-12-31');
    assert.equal((await call('admin', 'PUT', '/settings', { timezone: 'Mars/Base' })).statusCode, 400);
  });

  it('writes dates the chosen way and tells every signed-in person how', async () => {
    assert.equal(formatDate('2030-01-31', 'DD-MM-YYYY'), '31-01-2030');
    assert.equal(formatDate('2030-01-31', 'MM-DD-YYYY'), '01-31-2030');
    assert.equal(formatDate(null), '');
    await call('admin', 'PUT', '/settings', { dateFormat: 'MM-DD-YYYY', timezone: 'Asia/Kolkata' });
    const me = (await call('plain', 'GET', '/auth/me')).json();
    assert.equal(me.company.dateFormat, 'MM-DD-YYYY');
    assert.equal(me.company.timezone, 'Asia/Kolkata');
  });
});

describe('logo', () => {
  it('accepts only real pictures, from people allowed to change settings', async () => {
    assert.equal((await upload('plain', 'logo.png', 'image/png', PNG)).statusCode, 403);
    assert.equal((await upload('admin', 'logo.png', 'image/png', Buffer.from('<svg onload=alert(1)>'))).statusCode, 400);
    assert.equal((await upload('admin', 'big.png', 'image/png', Buffer.concat([PNG, Buffer.alloc(1024 * 1024)]))).statusCode, 400);
    assert.equal((await call(null, 'GET', '/public/logo')).statusCode, 404);
    assert.equal((await upload('admin', 'logo.svg', 'image/svg+xml', PNG)).statusCode, 200);
  });

  it('is served as the detected type without revealing the file name', async () => {
    const response = await call(null, 'GET', '/public/logo');
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers['content-type'], 'image/png');
    assert.equal(response.headers['x-content-type-options'], 'nosniff');
    const stored = (await one<{ value: string }>("SELECT value FROM settings WHERE key = 'logoFile'"))!.value;
    const profile = await companyProfile();
    assert.ok(profile.logo);
    assert.equal(JSON.stringify(profile).includes(stored), false);
    assert.equal((await call('admin', 'PUT', '/settings', { logoFile: '../../server/.env' })).statusCode, 400);
    assert.equal((await call('admin', 'DELETE', '/settings/logo')).statusCode, 200);
    assert.equal((await call(null, 'GET', '/public/logo')).statusCode, 404);
  });
});
