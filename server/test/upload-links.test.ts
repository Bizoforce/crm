// Private upload links: who may make one, and the little that its holder may do.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/lib/crypto.js';
import { migrate, one, pool, query } from '../src/lib/db.js';

let app: Awaited<ReturnType<typeof buildApp>>;
const password = 'test-password-123';
const cookies: Record<string, string> = {};
const ids: Record<string, number> = {};
let candidateId = 0;
let visitor = 0;

const call = async (who: string, method: 'GET' | 'POST' | 'DELETE', url: string) => {
  const response = await app.inject({ method, url: `/api${url}`, headers: { cookie: cookies[who] ?? '' } });
  return { status: response.statusCode, body: response.json() };
};

/** What the holder of a link does: no cookie, only the key. */
async function holder(key: string, upload?: { category: string; name?: string; content?: string }) {
  const boundary = 'link-boundary';
  const crlf = String.fromCharCode(13, 10);
  const body = upload
    ? Buffer.from(
        [
          `--${boundary}`,
          `Content-Disposition: form-data; name="file"; filename="${upload.name ?? 'pan.pdf'}"`,
          'Content-Type: application/pdf',
          '',
          upload.content ?? '%PDF-1.4 test',
          `--${boundary}--`,
          '',
        ].join(crlf),
      )
    : undefined;
  const response = await app.inject({
    method: upload ? 'POST' : 'GET',
    url: `/api/public/uploads${upload ? `?category=${encodeURIComponent(upload.category)}` : ''}`,
    // Each request from its own address, so that rate limits do not meet these tests.
    remoteAddress: `203.0.113.${(visitor++ % 250) + 1}`,
    headers: { 'x-upload-key': key, ...(upload ? { 'content-type': `multipart/form-data; boundary=${boundary}` } : {}) },
    payload: body,
  });
  return { status: response.statusCode, body: response.json() };
}

const keyOf = (url: string) => url.split('#')[1];
const makeLink = async (url: string) => {
  const made = await call('admin', 'POST', `${url}/upload-link`);
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.match(made.body.url, /\/upload#[A-Za-z0-9_-]{43}$/);
  return keyOf(made.body.url);
};

before(async () => {
  process.env.WEB_ORIGIN = 'http://localhost:4100';
  await migrate();
  app = await buildApp();
  for (const who of ['admin', 'worker']) {
    await query(`INSERT INTO staff (email, first_name, last_name, password_hash, is_admin) VALUES ($1, $2, 'L', $3, $4)`, [
      `${who}@links.test`,
      who,
      await hashPassword(password),
      who === 'admin',
    ]);
    ids[who] = (await one<{ id: number }>('SELECT id FROM staff WHERE email = $1', [`${who}@links.test`]))!.id;
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: `${who}@links.test`, password } });
    cookies[who] = `crm_session=${login.cookies[0].value}`;
  }
  candidateId = (await one<{ id: number }>("INSERT INTO candidates (name) VALUES ('Asha Rao') RETURNING id"))!.id;
});

after(async () => {
  await app.close();
  await pool.end();
});

describe('an employee’s upload link', () => {
  const base = () => `/hr/employees/${ids.worker}`;
  let key = '';

  it('is made only by someone who may edit the record, and kept as a hash', async () => {
    // Hidden rather than refused, as the rest of an employee's record is.
    assert.equal((await call('worker', 'POST', `${base()}/upload-link`)).status, 404);
    assert.equal((await call('nobody', 'POST', `${base()}/upload-link`)).status, 401);
    key = await makeLink(base());
    const stored = await one<{ hash: string }>('SELECT token_hash AS hash FROM upload_links');
    assert.notEqual(stored!.hash, key);
    assert.ok((await call('admin', 'GET', `${base()}/upload-link`)).body.expiresAt);
  });

  it('shows only a first name and what to send, and takes documents', async () => {
    // A file HR added is never shown to the holder.
    await query("INSERT INTO attachments (employee_id, name, stored_name, size) VALUES ($1, 'secret-review.pdf', 'x-secret', 1)", [ids.worker]);
    const page = await holder(key);
    assert.equal(page.status, 200, JSON.stringify(page.body));
    assert.equal(page.body.firstName, 'worker');
    assert.ok(page.body.categories.includes('ID proof'));
    assert.ok(!page.body.categories.includes('Offer letter'));
    assert.deepEqual(page.body.files, []);
    assert.ok(!JSON.stringify(page.body).includes('links.test'));

    const sent = await holder(key, { category: 'ID proof' });
    assert.equal(sent.status, 201, JSON.stringify(sent.body));
    assert.deepEqual(sent.body.map((f: { name: string }) => f.name), ['pan.pdf']);
    const listed = (await call('admin', 'GET', `${base()}/attachments`)).body;
    const mine = listed.find((f: { name: string }) => f.name === 'pan.pdf');
    assert.equal(mine.category, 'ID proof');
    assert.equal(mine.byOwner, true);
    assert.ok(await one("SELECT 1 FROM notifications WHERE staff_id = $1 AND text LIKE '%upload link%'", [ids.admin]));
  });

  it('refuses other kinds of file and other categories', async () => {
    assert.equal((await holder(key, { category: 'Offer letter' })).status, 400);
    assert.equal((await holder(key, { category: 'ID proof', name: 'page.html', content: '<script>' })).status, 400);
    assert.equal((await holder(key, { category: 'ID proof', name: 'fake.pdf', content: '<script>' })).status, 400);
    assert.equal((await holder(key)).body.files.length, 1);
  });

  it('stops after thirty files', async () => {
    for (let i = 1; i < 30; i++) assert.equal((await holder(key, { category: 'Other' })).status, 201);
    assert.equal((await holder(key, { category: 'Other' })).status, 409);
  });

  it('stops working when replaced, turned off, expired or the person has left', async () => {
    const second = await makeLink(base());
    assert.equal((await holder(key)).status, 404);
    assert.equal((await holder(second)).status, 200);
    assert.equal((await call('admin', 'DELETE', `${base()}/upload-link`)).status, 200);
    assert.equal((await holder(second, { category: 'Other' })).status, 404);

    const third = await makeLink(base());
    await query("UPDATE upload_links SET expires_at = now() - interval '1 minute' WHERE revoked_at IS NULL");
    assert.equal((await holder(third)).status, 404);
    const fourth = await makeLink(base());
    await query('UPDATE staff SET active = false WHERE id = $1', [ids.worker]);
    assert.equal((await holder(fourth)).status, 404);
    for (const wrong of ['', 'x', 'a'.repeat(43)]) assert.equal((await holder(wrong)).status, 404);
  });
});

describe('a candidate’s upload link', () => {
  it('takes a resume and marks it as one', async () => {
    const key = await makeLink(`/resources/candidates/${candidateId}`);
    const page = await holder(key);
    assert.equal(page.body.firstName, 'Asha');
    assert.ok(page.body.categories.includes('Resume'));
    assert.equal((await holder(key, { category: 'Resume', name: 'asha.pdf' })).status, 201);
    const [file] = (await call('admin', 'GET', `/resources/candidates/${candidateId}/attachments`)).body;
    assert.equal(file.resume, true);
    assert.equal(file.category, 'Resume');
  });
});
