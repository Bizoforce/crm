import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/lib/crypto.js';
import { migrate, one, pool } from '../src/lib/db.js';

let app: Awaited<ReturnType<typeof buildApp>>;
let uploads: string;
const password = 'test-password-123';
const cookies: Record<string, string> = {};

async function call(who: string, method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object) {
  const response = await app.inject({ method, url: `/api${url}`, payload, headers: { cookie: cookies[who] ?? '' } });
  const json = String(response.headers['content-type']).includes('json');
  return { status: response.statusCode, body: json ? response.json() : response.body };
}

async function attach(who: string, url: string, name: string, content: string) {
  const boundary = 'boundary-for-tests';
  const payload = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: text/plain\r\n\r\n${content}\r\n--${boundary}--\r\n`;
  const response = await app.inject({
    method: 'POST',
    url: `/api${url}`,
    payload,
    headers: { cookie: cookies[who], 'content-type': `multipart/form-data; boundary=${boundary}` },
  });
  return { status: response.statusCode, body: response.json() };
}

async function addPerson(who: string, permissions: object | null) {
  const role = permissions
    ? (await one<{ id: number }>('INSERT INTO roles (name, permissions) VALUES ($1, $2) RETURNING id', [who, permissions]))!.id
    : null;
  await one(
    `INSERT INTO staff (email, first_name, last_name, password_hash, is_admin, role_id) VALUES ($1, $2, 'Person', $3, $4, $5) RETURNING id`,
    [`${who}@example.test`, who, await hashPassword(password), who === 'admin', role],
  );
  const response = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: `${who}@example.test`, password } });
  cookies[who] = `crm_session=${response.cookies[0].value}`;
}

const stored = async () => (existsSync(uploads) ? (await readdir(uploads)).length : 0);

before(async () => {
  process.env.WEB_ORIGIN = 'http://localhost:4100';
  uploads = await mkdtemp(path.join(os.tmpdir(), 'crm-attach-'));
  process.env.UPLOAD_DIR = uploads;
  await migrate();
  app = await buildApp();
  await addPerson('admin', null);
  await addPerson('own', { customers: ['view_own', 'create'], projects: ['view_own', 'create'], tasks: ['view_own', 'create'] });
  await addPerson('nothing', {});
});

after(async () => {
  await app.close();
  await pool.end();
  await rm(uploads, { recursive: true, force: true });
});

describe('search', () => {
  it('shows each person only what their lists would show', async () => {
    await call('admin', 'POST', '/customers', { company: 'Zebra Holdings' });
    await call('own', 'POST', '/customers', { company: 'Zebra Mine' });
    await call('admin', 'POST', '/leads', { name: 'Zebra lead' });
    const titles = (body: { sections: { title: string; items: { label: string }[] }[] }) =>
      body.sections.flatMap((section) => section.items.map((item) => item.label)).sort();
    assert.deepEqual(titles((await call('admin', 'GET', '/search?q=zebra')).body), ['Zebra Holdings', 'Zebra Mine', 'Zebra lead']);
    assert.deepEqual(titles((await call('own', 'GET', '/search?q=zebra')).body), ['Zebra Mine']);
    assert.deepEqual((await call('nothing', 'GET', '/search?q=zebra')).body.sections, []);
  });

  it('treats wildcard characters as ordinary text and asks for two characters', async () => {
    assert.deepEqual((await call('admin', 'GET', '/search?q=%25%25')).body.sections, []);
    assert.equal((await call('admin', 'GET', '/search?q=z')).status, 400);
    assert.equal((await call('signedout', 'GET', '/search?q=zebra')).status, 401);
  });

  it('runs every section', async () => {
    // A term matching nothing still has to be valid SQL for each section.
    assert.equal((await call('admin', 'GET', '/search?q=qqqqqq')).status, 200);
    assert.equal((await call('admin', 'GET', '/dashboard/charts')).status, 200);
    assert.deepEqual((await call('nothing', 'GET', '/dashboard/charts')).body, { received: null, leads: null });
  });
});

describe('attachments', () => {
  it('follows who can see the record', async () => {
    const hidden = (await call('admin', 'POST', '/projects', { name: 'Hidden' })).body.id;
    const added = await attach('admin', `/projects/${hidden}/attachments`, 'plan.txt', 'secret plan');
    assert.equal(added.status, 201);
    const file = `/projects/${hidden}/attachments/${added.body[0].id}`;
    assert.equal((await call('own', 'GET', `/projects/${hidden}/attachments`)).status, 404);
    assert.equal((await call('own', 'GET', file)).status, 404);
    assert.equal((await attach('own', `/projects/${hidden}/attachments`, 'x.txt', 'x')).status, 404);
    assert.equal((await call('admin', 'GET', file)).body, 'secret plan');

    // The file cannot be reached through a record the person can see.
    const mine = (await call('own', 'POST', '/projects', { name: 'Mine' })).body.id;
    assert.equal((await call('own', 'GET', `/projects/${mine}/attachments/${added.body[0].id}`)).status, 404);
  });

  it('lets only the uploader or an administrator delete', async () => {
    const task = (await call('own', 'POST', '/tasks', { title: 'Shared' })).body.id;
    const url = `/tasks/${task}/attachments`;
    const byAdmin = (await attach('admin', url, 'a.txt', 'a')).body[0].id;
    assert.equal((await call('own', 'DELETE', `${url}/${byAdmin}`)).status, 403);
    const before = await stored();
    assert.equal((await call('admin', 'DELETE', `${url}/${byAdmin}`)).status, 200);
    assert.equal(await stored(), before - 1);
  });

  it('removes stored files with the record, including the tasks of a project', async () => {
    const project = (await call('admin', 'POST', '/projects', { name: 'Short lived' })).body.id;
    const task = (await call('admin', 'POST', '/tasks', { title: 'Inside', projectId: project })).body.id;
    await attach('admin', `/projects/${project}/attachments`, 'p.txt', 'p');
    await attach('admin', `/tasks/${task}/attachments`, 't.txt', 't');
    const before = await stored();
    assert.equal((await call('admin', 'DELETE', `/projects/${project}`)).status, 200);
    assert.equal(await stored(), before - 2);
  });

  it('moves a lead’s files to the customer it becomes', async () => {
    const lead = (await call('admin', 'POST', '/leads', { name: 'Convert me' })).body.id;
    await attach('admin', `/leads/${lead}/attachments`, 'brief.txt', 'brief');
    const customerId = (await call('admin', 'POST', `/leads/${lead}/convert`, { company: 'Converted Ltd', firstName: 'Asha' })).body.customerId;
    assert.equal((await call('admin', 'GET', `/customers/${customerId}/attachments`)).body[0].name, 'brief.txt');
  });
});
