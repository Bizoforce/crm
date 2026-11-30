import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { buildApp } from '../src/app.js';
import { fromCsv, toCsv } from '../src/lib/csv.js';
import { hashPassword } from '../src/lib/crypto.js';
import { migrate, one, pool, query } from '../src/lib/db.js';

let app: Awaited<ReturnType<typeof buildApp>>;
const password = 'test-password-123';
const cookies: Record<string, string> = {};
const ids: Record<string, number> = {};

async function call(who: string, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object) {
  const response = await app.inject({ method, url: `/api${url}`, payload, headers: { cookie: cookies[who] } });
  const isJson = response.headers['content-type']?.toString().includes('json');
  return { status: response.statusCode, body: isJson ? response.json() : response.body };
}

async function importCsv(who: string, url: string, content: string) {
  const boundary = 'x-boundary';
  const response = await app.inject({
    method: 'POST',
    url: `/api${url}`,
    headers: { cookie: cookies[who], 'content-type': `multipart/form-data; boundary=${boundary}` },
    payload: `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="in.csv"\r\nContent-Type: text/csv\r\n\r\n${content}\r\n--${boundary}--\r\n`,
  });
  return { status: response.statusCode, body: response.json() };
}

async function addPerson(who: string, permissions: object | null) {
  const role = permissions
    ? (await one<{ id: number }>('INSERT INTO roles (name, permissions) VALUES ($1, $2) RETURNING id', [who, permissions]))!.id
    : null;
  ids[who] = (await one<{ id: number }>(
    `INSERT INTO staff (email, first_name, last_name, password_hash, is_admin, role_id) VALUES ($1, $2, 'Person', $3, $4, $5) RETURNING id`,
    [`${who}@example.test`, who, await hashPassword(password), who === 'admin', role],
  ))!.id;
  const response = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: `${who}@example.test`, password } });
  cookies[who] = `crm_session=${response.cookies[0].value}`;
}

before(async () => {
  process.env.WEB_ORIGIN = 'http://localhost:4100';
  await migrate();
  app = await buildApp();
  const own = ['view_own', 'create', 'edit', 'delete'];
  await addPerson('admin', null);
  await addPerson('alice', { customers: own, leads: own });
  await addPerson('bob', { customers: own, leads: own });
  await addPerson('nobody', {});
});

after(async () => {
  await app.close();
  await pool.end();
});

describe('csv', () => {
  it('round-trips quotes, commas and formula-like text safely', () => {
    const rows = [{ name: 'A, "B"\nC', phone: '+91 555', note: '=HYPERLINK("x")' }];
    const text = toCsv(['name', 'phone', 'note'], rows);
    assert.ok(text.includes("'+91 555") && text.includes("'=HYPERLINK"));
    assert.deepEqual(fromCsv(text), rows);
  });
});

describe('visibility', () => {
  it('hides other people’s records from view-own staff, in lists and by id', async () => {
    const customer = await call('alice', 'POST', '/customers', { company: 'Alice Co' });
    const lead = await call('alice', 'POST', '/leads', { name: 'Alice lead', value: '10.50' });
    assert.equal(customer.status, 201);
    assert.equal(lead.status, 201);
    ids.customer = customer.body.id;
    ids.lead = lead.body.id;

    assert.equal((await call('bob', 'GET', '/customers')).body.total, 0);
    assert.equal((await call('bob', 'GET', '/leads')).body.total, 0);
    for (const url of [`/customers/${ids.customer}`, `/leads/${ids.lead}`]) {
      assert.equal((await call('bob', 'GET', url)).status, 404);
      assert.equal((await call('bob', 'PATCH', url, { phone: '1' })).status, 404);
      assert.equal((await call('bob', 'DELETE', url)).status, 404);
      assert.equal((await call('bob', 'POST', `${url}/notes`, { body: 'x' })).status, 404);
    }
    assert.equal((await call('bob', 'GET', '/customers/export')).body.includes('Alice Co'), false);
    assert.equal((await call('bob', 'GET', '/leads/board')).body.reduce((sum: number, column: { count: number }) => sum + column.count, 0), 0);
    assert.equal((await call('admin', 'GET', '/leads')).body.total, 1);
  });

  it('refuses people with no access', async () => {
    for (const url of ['/customers', '/leads', '/crm/lookups', '/customers/contacts', '/leads/export']) {
      assert.equal((await call('nobody', 'GET', url)).status, 403, url);
    }
    assert.equal((await call('alice', 'POST', '/crm/setup/groups', { name: 'VIP' })).status, 403);
  });

  it('does not let view-own staff hand a customer to others', async () => {
    assert.equal((await call('alice', 'PATCH', `/customers/${ids.customer}`, { adminIds: [ids.bob] })).status, 403);
    assert.equal((await call('admin', 'PATCH', `/customers/${ids.customer}`, { adminIds: [ids.alice, ids.bob] })).status, 200);
    assert.equal((await call('bob', 'GET', `/customers/${ids.customer}`)).status, 200);
  });
});

describe('contacts', () => {
  it('keeps exactly one primary contact', async () => {
    const url = `/customers/${ids.customer}/contacts`;
    await call('alice', 'POST', url, { firstName: 'One', email: 'one@example.test' });
    const two = (await call('alice', 'POST', url, { firstName: 'Two', isPrimary: true })).body;
    assert.deepEqual(two.map((c: { firstName: string; isPrimary: boolean }) => [c.firstName, c.isPrimary]), [['Two', true], ['One', false]]);
    const left = (await call('alice', 'DELETE', `${url}/${two[0].id}`)).body;
    assert.equal(left[0].isPrimary, true);
    assert.equal((await call('alice', 'POST', url, { firstName: 'Copy', email: 'ONE@example.test' })).status, 409);
  });

  it('cannot reach a contact through another customer', async () => {
    const other = (await call('bob', 'POST', '/customers', { company: 'Bob Co' })).body.id;
    const contact = (await one<{ id: number }>('SELECT id FROM contacts LIMIT 1'))!.id;
    assert.equal((await call('bob', 'PATCH', `/customers/${other}/contacts/${contact}`, { firstName: 'Taken' })).status, 404);
    assert.equal((await call('bob', 'DELETE', `/customers/${other}/contacts/${contact}`)).status, 404);
  });
});

describe('setup, custom fields and tags', () => {
  it('validates custom values and keeps them on partial edits', async () => {
    const size = (await call('admin', 'POST', '/crm/setup/fields', { entity: 'lead', type: 'select', label: 'Size', options: ['S', 'L'] })).body.id;
    const count = (await call('admin', 'POST', '/crm/setup/fields', { entity: 'lead', type: 'number', label: 'Seats' })).body.id;
    assert.equal((await call('admin', 'POST', '/crm/setup/fields', { entity: 'lead', type: 'select', label: 'Empty' })).status, 400);

    const url = `/leads/${ids.lead}`;
    assert.equal((await call('alice', 'PATCH', url, { custom: { [size]: 'XL' } })).status, 400);
    assert.equal((await call('alice', 'PATCH', url, { custom: { 999: 'x' } })).status, 400);
    assert.equal((await call('alice', 'PATCH', url, { custom: { [size]: 'L', [count]: '5' }, tags: ['Hot', 'hot', 'EU'] })).status, 200);
    await call('alice', 'PATCH', url, { custom: { [count]: '6' } });
    const lead = (await call('alice', 'GET', url)).body;
    assert.deepEqual(lead.custom, { [size]: 'L', [count]: '6' });
    assert.deepEqual(lead.tags, ['eu', 'hot']);
    assert.equal(lead.value, '10.50');
  });

  it('keeps a status that leads still use, and rejects bad amounts', async () => {
    const status = (await call('alice', 'GET', `/leads/${ids.lead}`)).body.statusId;
    assert.equal((await call('admin', 'DELETE', `/crm/setup/statuses/${status}`)).status, 409);
    assert.equal((await call('alice', 'PATCH', `/leads/${ids.lead}`, { value: '1.234' })).status, 400);
    assert.equal((await call('admin', 'DELETE', '/crm/setup/nothing/1')).status, 404);
    assert.equal((await call('admin', 'DELETE', '/crm/setup/constructor/1')).status, 404);
  });
});

describe('import', () => {
  it('imports all rows or none', async () => {
    const before = (await query('SELECT id FROM leads')).length;
    const bad = await importCsv('alice', '/leads/import', 'name,value\nGood,5\nBad,abc');
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /Row 3: value/);
    assert.equal((await query('SELECT id FROM leads')).length, before);

    const good = await importCsv('alice', '/leads/import', 'Name,Company,Status\n"Lee, Ann",Acme,contacted');
    assert.deepEqual(good.body, { imported: 1 });
    const customers = await importCsv('bob', '/customers/import', 'company,city\nImported Ltd,Pune');
    assert.deepEqual(customers.body, { imported: 1 });
    assert.equal((await call('bob', 'GET', '/customers?search=Imported')).body.total, 1);
  });
});

describe('conversion', () => {
  it('needs permission to create customers', async () => {
    await addPerson('carol', { leads: ['view', 'edit'] });
    assert.equal((await call('carol', 'POST', `/leads/${ids.lead}/convert`, { company: 'X', firstName: 'Y' })).status, 403);
  });

  it('creates the customer once, carrying notes and tags, then locks the lead', async () => {
    await call('alice', 'POST', `/leads/${ids.lead}/notes`, { body: 'Met at a fair' });
    const input = { company: 'Converted Co', firstName: 'Cara', email: 'cara@example.test' };
    const results = await Promise.all([
      call('alice', 'POST', `/leads/${ids.lead}/convert`, input),
      call('alice', 'POST', `/leads/${ids.lead}/convert`, input),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);

    const customerId = results.find((r) => r.status === 201)!.body.customerId;
    const customer = (await call('alice', 'GET', `/customers/${customerId}`)).body;
    assert.equal(customer.contacts[0].email, 'cara@example.test');
    assert.equal(customer.notes[0].body, 'Met at a fair');
    assert.deepEqual(customer.tags, ['eu', 'hot']);
    assert.equal((await call('alice', 'PATCH', `/leads/${ids.lead}`, { name: 'Changed' })).status, 409);
    assert.equal((await call('alice', 'GET', '/leads?state=converted')).body.total, 1);
  });

  it('leaves nothing behind when the contact email is taken', async () => {
    const lead = (await call('alice', 'POST', '/leads', { name: 'Second' })).body.id;
    const before = (await query('SELECT id FROM customers')).length;
    const result = await call('alice', 'POST', `/leads/${lead}/convert`, { company: 'Dup', firstName: 'D', email: 'cara@example.test' });
    assert.equal(result.status, 409);
    assert.equal((await query('SELECT id FROM customers')).length, before);
  });
});
