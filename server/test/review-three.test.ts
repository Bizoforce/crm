import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { buildApp } from '../src/app.js';
import { toCsv } from '../src/lib/csv.js';
import { hashPassword } from '../src/lib/crypto.js';
import { migrate, one, pool, query } from '../src/lib/db.js';

let app: Awaited<ReturnType<typeof buildApp>>;
const password = 'test-password-123';
const cookies: Record<string, string> = {};
const ids: Record<string, number> = {};
let currencyId = 0;

const call = async (who: string, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: object) => {
  const response = await app.inject({ method, url: `/api${url}`, payload, headers: { cookie: cookies[who] } });
  const json = response.headers['content-type']?.toString().includes('json');
  return { status: response.statusCode, body: json ? response.json() : response.body };
};

async function addPerson(who: string, permissions: object | null) {
  const role = permissions
    ? (await one<{ id: number }>('INSERT INTO roles (name, permissions) VALUES ($1, $2) RETURNING id', [`t-${who}`, permissions]))!.id
    : null;
  ids[who] = (await one<{ id: number }>(
    `INSERT INTO staff (email, first_name, last_name, password_hash, is_admin, role_id) VALUES ($1, $2, 'P', $3, $4, $5) RETURNING id`,
    [`${who}@example.test`, who, await hashPassword(password), who === 'admin', role],
  ))!.id;
  const response = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: `${who}@example.test`, password } });
  cookies[who] = `crm_session=${response.cookies[0].value}`;
}

const client = async (company: string) => (await call('admin', 'POST', '/customers', { company })).body.id as number;

async function deployed(customerId: number, name: string) {
  const candidateId = (await call('admin', 'POST', '/resources/candidates', { name })).body.id;
  const start = (await one<{ d: string }>("SELECT (date_trunc('month', company_today()) - interval '2 months')::date::text AS d"))!.d;
  const made = await call('admin', 'POST', '/resources/deployments', { candidateId, customerId, startDate: start, billRate: '1000', currencyId });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  return { id: made.body.id as number, candidateId, start };
}
const monthOf = async (ago: number) =>
  (await one<{ m: string }>("SELECT to_char(company_today() - make_interval(months => $1), 'YYYY-MM') AS m", [ago]))!.m;

before(async () => {
  process.env.WEB_ORIGIN = 'http://localhost:4100';
  process.env.APP_SECRET = 'a-test-secret-that-is-long-enough-123';
  await migrate();
  app = await buildApp();
  await addPerson('admin', null);
  await addPerson('sales', { resources: ['view', 'edit', 'create'], rates: ['edit'], reports: ['view'], customers: ['view', 'edit'], invoices: ['view'] });
  currencyId = (await one<{ id: number }>('SELECT id FROM currencies ORDER BY id LIMIT 1'))!.id;
});

after(async () => {
  await app.close();
  await pool.end();
});

describe('billing a deployment', () => {
  it('survives merging, frees the month on cancel and cannot be forgotten by deleting', async () => {
    const customerId = await client('Billing Co');
    const deployment = await deployed(customerId, 'Bill Me');
    const bill = async (ago: number) => call('admin', 'POST', `/resources/deployments/${deployment.id}/invoice`, { month: await monthOf(ago), quantity: '1' });
    const first = (await bill(1)).body.invoiceId;
    const second = (await bill(0)).body.invoiceId;
    const merged = await call('admin', 'POST', '/sales/invoices/merge', { ids: [first, second] });
    assert.equal(merged.status, 201, JSON.stringify(merged.body));
    assert.equal((await bill(1)).status, 409);
    assert.equal((await bill(0)).status, 409);
    assert.equal((await call('admin', 'DELETE', `/resources/deployments/${deployment.id}`)).status, 409);
    assert.equal((await call('admin', 'POST', `/sales/invoices/${merged.body.id}/status`, { status: 'cancelled' })).status, 200);
    assert.equal((await bill(0)).status, 201);
    // Billed work stays with its client.
    const other = await client('Elsewhere Co');
    const invoice = (await one<{ id: number }>('SELECT document_id AS id FROM deployment_invoices LIMIT 1'))!.id;
    const draft = (await call('admin', 'GET', `/sales/invoices/${invoice}`)).body;
    const put = await call('admin', 'PUT', `/sales/invoices/${invoice}`, {
      customerId: other,
      currencyId: draft.currencyId,
      issueDate: draft.issueDate,
      lines: [{ name: 'x', quantity: '1', rate: '1' }],
    });
    assert.equal(put.status, 409, JSON.stringify(put.body));
  });
});

describe('rates and reports', () => {
  it('needs sight of rates to set them, and the right access for staffing reports', async () => {
    const customerId = await client('Rates Co');
    const deployment = await deployed(customerId, 'Rate Me');
    const body = { candidateId: deployment.candidateId, customerId, startDate: deployment.start, billRate: '', currencyId: null };
    assert.equal((await call('sales', 'PUT', `/resources/deployments/${deployment.id}`, body)).status, 403);
    assert.equal((await one<{ r: string }>('SELECT bill_rate::text AS r FROM deployments WHERE id = $1', [deployment.id]))!.r, '1000.00');
    const range = '?from=2026-01-01&to=2027-12-31';
    for (const report of ['submissions', 'deployment-margin']) {
      assert.equal((await call('sales', 'GET', `/reports/${report}${range}`)).status, 403, report);
      assert.equal((await call('admin', 'GET', `/reports/${report}${range}`)).status, 200, report);
    }
  });

  it('keeps a requirement with its client once candidates are on it', async () => {
    const customerId = await client('Fixed Co');
    const other = await client('Moved Co');
    const requirement = (await call('admin', 'POST', '/opportunities', { customerId, title: 'Role' })).body.id;
    const candidateId = (await call('admin', 'POST', '/resources/candidates', { name: 'Put Forward' })).body.id;
    const submission = (await call('admin', 'POST', '/submissions', { opportunityId: requirement, candidateId })).body.id;
    assert.equal((await call('admin', 'PUT', `/opportunities/${requirement}`, { customerId: other, title: 'Role' })).status, 409);

    // One interview reminder, which goes when the submission is closed.
    const at = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
    const set = (stage: string, interviewAt: string | null) => call('admin', 'PUT', `/submissions/${submission}`, { stage, interviewAt });
    const waiting = async () => (await query('SELECT 1 FROM reminders WHERE submission_id = $1 AND dismissed_at IS NULL', [submission])).length;
    await set('interview', at(3));
    await set('interview', at(4));
    assert.equal(await waiting(), 1);
    await set('rejected', at(4));
    assert.equal(await waiting(), 0);
    assert.equal((await call('admin', 'POST', `/submissions/${submission}/deploy`, { startDate: '2026-01-01' })).status, 409);
  });
});

describe('private links and portal access', () => {
  it('ends links when a contract moves to another client', async () => {
    const customerId = await client('First Co');
    const other = await client('Second Co');
    const contract = (await call('admin', 'POST', '/contracts', { customerId, currencyId, subject: 'Terms', content: 'x', value: '10', startDate: '2026-01-01' })).body.id;
    const link = (await call('admin', 'POST', `/contracts/${contract}/sign-link`)).body.path as string;
    assert.equal((await call('admin', 'PATCH', `/contracts/${contract}`, { customerId: other })).status, 200);
    assert.equal((await call('admin', 'GET', `/public/contracts/${link.split('/').pop()}`)).status, 404);
  });

  it('does not give back access that was removed, except through an administrator', async () => {
    const customerId = await client('Portal Co');
    const contact = (await one<{ id: number }>(`INSERT INTO contacts (customer_id, first_name, email) VALUES ($1, 'Gone', 'gone@portal.test') RETURNING id`, [customerId]))!.id;
    const url = `/access/customers/${customerId}/contacts/${contact}`;
    assert.equal((await call('admin', 'POST', url, { access: ['invoices'] })).status, 200);
    assert.equal((await call('admin', 'DELETE', url)).status, 200);
    assert.equal((await call('sales', 'POST', url, { access: ['invoices'] })).status, 403);
    assert.equal((await call('admin', 'POST', url, { access: ['invoices'] })).status, 200);
    // A waiting link does not survive the contact becoming the primary one.
    await query('UPDATE contacts SET is_primary = true WHERE id = $1', [contact]);
    assert.equal((await one<{ t: string | null }>('SELECT setup_token_hash AS t FROM contacts WHERE id = $1', [contact]))!.t, null);
  });

  it('guards column names in exports', () => {
    assert.equal(toCsv(['=cmd', 'a,b'], []), `'=cmd,"a,b"`);
  });
});

describe('attendance corrections', () => {
  it('cannot be laid over someone who is still punched in', async () => {
    const at = (hoursAgo: number) => new Date(Date.now() - hoursAgo * 3_600_000).toISOString();
    await query(`INSERT INTO attendance (staff_id, day, punch_in) VALUES ($1, company_today(), $2)`, [ids.sales, at(6)]);
    assert.equal((await call('admin', 'POST', `/hr/employees/${ids.sales}/attendance`, { punchIn: at(5), punchOut: at(4), note: 'x' })).status, 409);
    assert.equal((await call('admin', 'POST', `/hr/employees/${ids.sales}/attendance`, { punchIn: at(9), punchOut: at(7), note: 'x' })).status, 201);
    const old = (await one<{ id: number }>(
      `INSERT INTO attendance (staff_id, day, punch_in, punch_out) VALUES ($1, company_today() - 300, now() - interval '300 days', now() - interval '299 days 16 hours') RETURNING id`,
      [ids.sales],
    ))!.id;
    const ask = { entryId: old, punchIn: at(30), punchOut: at(28), reason: 'x' };
    assert.equal((await call('sales', 'POST', '/hr/me/corrections', ask)).status, 400);
  });
});
