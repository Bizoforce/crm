import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/lib/crypto.js';
import { migrate, one, pool, query } from '../src/lib/db.js';

let app: Awaited<ReturnType<typeof buildApp>>;
const password = 'test-password-123';
const cookies: Record<string, string> = {};
const ids: Record<string, number> = {};

const call = async (who: string, method: 'GET' | 'POST' | 'PUT', url: string, payload?: object) => {
  const response = await app.inject({ method, url: `/api${url}`, payload, headers: { cookie: cookies[who] } });
  return { status: response.statusCode, body: response.json() };
};

async function upload(url: string, csv: string) {
  const boundary = 'boundary-for-tests';
  const payload = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.csv"\r\nContent-Type: text/csv\r\n\r\n${csv}\r\n--${boundary}--\r\n`;
  const response = await app.inject({
    method: 'POST',
    url: `/api${url}`,
    payload,
    headers: { cookie: cookies.admin, 'content-type': `multipart/form-data; boundary=${boundary}` },
  });
  return { status: response.statusCode, body: response.json() };
}

async function addPerson(who: string, permissions: object | null) {
  const role = permissions
    ? (await one<{ id: number }>('INSERT INTO roles (name, permissions) VALUES ($1, $2) RETURNING id', [who, permissions]))!.id
    : null;
  ids[who] = (await one<{ id: number }>(
    `INSERT INTO staff (email, first_name, last_name, password_hash, is_admin, role_id) VALUES ($1, $2, 'P', $3, $4, $5) RETURNING id`,
    [`${who}@example.test`, who, await hashPassword(password), who === 'admin', role],
  ))!.id;
  const response = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: `${who}@example.test`, password } });
  cookies[who] = `crm_session=${response.cookies[0].value}`;
}

before(async () => {
  process.env.WEB_ORIGIN = 'http://localhost:4100';
  await migrate();
  app = await buildApp();
  await addPerson('admin', null);
  await addPerson('manager', { staff: ['view', 'edit'], leads: ['view'] });
  await addPerson('clerk', { leads: ['view'] });
});

after(async () => {
  await app.close();
  await pool.end();
});

describe('one person’s own permissions', () => {
  const set = (who: string, target: string, permissions: object | null) => call(who, 'PUT', `/staff/${ids[target]}/permissions`, { permissions });

  it('replace the role at once, and can be removed', async () => {
    assert.equal((await call('clerk', 'GET', '/customers')).status, 403);
    assert.equal((await set('admin', 'clerk', { customers: ['view'] })).status, 200);
    assert.equal((await call('clerk', 'GET', '/customers')).status, 200);
    assert.equal((await call('clerk', 'GET', '/leads')).status, 403);
    await set('admin', 'clerk', null);
    assert.equal((await call('clerk', 'GET', '/leads')).status, 200);
  });

  it('cannot be used to hand out access the editor lacks, or to change oneself or an administrator', async () => {
    assert.equal((await set('manager', 'clerk', { invoices: ['view'] })).status, 403);
    assert.equal((await set('manager', 'clerk', { leads: ['view'] })).status, 200);
    assert.equal((await set('manager', 'manager', { leads: ['view'] })).status, 400);
    assert.equal((await set('admin', 'admin', {})).status, 400);
    // Someone holding more than the editor is out of reach.
    await set('admin', 'clerk', { invoices: ['view'] });
    assert.equal((await set('manager', 'clerk', null)).status, 403);
    assert.equal((await set('clerk', 'manager', {})).status, 403);
  });
});

describe('bulk actions and imports', () => {
  it('keeps customers that have invoices', async () => {
    const billed = (await call('admin', 'POST', '/customers', { company: 'Billed' })).body.id;
    const plain = (await call('admin', 'POST', '/customers', { company: 'Plain' })).body.id;
    const currencyId = (await one<{ id: number }>('SELECT id FROM currencies LIMIT 1'))!.id;
    await call('admin', 'POST', '/sales/invoices', { customerId: billed, currencyId, issueDate: '2026-01-01', lines: [{ name: 'a', quantity: '1', rate: '1' }] });
    assert.deepEqual((await call('admin', 'POST', '/bulk/customers', { action: 'delete', ids: [billed, plain] })).body, { changed: 1, kept: 1 });
  });

  it('imports all rows or none', async () => {
    const bad = await upload('/expenses/import', 'date,category,amount\n2026-01-01,Travel,10\n2026-01-02,Nope,5');
    assert.equal(bad.status, 400);
    assert.equal((await query('SELECT 1 FROM expenses')).length, 0);
    assert.deepEqual((await upload('/expenses/import', 'date,category,amount,vendor\n2026-01-01,travel,10,Cab')).body, { imported: 1 });
    assert.deepEqual((await upload('/finance/items/import', 'name,rate,group\nSetup,100,Services\nHelp,50,Services')).body, { imported: 2 });
    assert.equal((await query('SELECT 1 FROM item_groups')).length, 1);
  });
});
