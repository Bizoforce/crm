// The monthly billing run for deployed people.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/lib/crypto.js';
import { migrate, one, pool, query } from '../src/lib/db.js';

let app: Awaited<ReturnType<typeof buildApp>>;
const password = 'test-password-123';
const cookies: Record<string, string> = {};
const deployment: Record<string, number> = {};
let currencyId = 0;

const call = async (who: string, method: 'GET' | 'POST' | 'PUT', url: string, payload?: object) => {
  const response = await app.inject({ method, url: `/api${url}`, payload, headers: { cookie: cookies[who] } });
  return { status: response.statusCode, body: response.json() };
};

async function addPerson(who: string, permissions: object | null) {
  const role = permissions
    ? (await one<{ id: number }>('INSERT INTO roles (name, permissions) VALUES ($1, $2) RETURNING id', [`b-${who}`, permissions]))!.id
    : null;
  await query(`INSERT INTO staff (email, first_name, last_name, password_hash, is_admin, role_id) VALUES ($1, $2, 'P', $3, $4, $5)`, [
    `${who}@billing.test`,
    who,
    await hashPassword(password),
    who === 'admin',
    role,
  ]);
  const response = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: `${who}@billing.test`, password } });
  cookies[who] = `crm_session=${response.cookies[0].value}`;
}

before(async () => {
  process.env.WEB_ORIGIN = 'http://localhost:4100';
  await migrate();
  app = await buildApp();
  await addPerson('admin', null);
  await addPerson('recruiter', { resources: ['view', 'create', 'edit'], customers: ['view'] });
  currencyId = (await one<{ id: number }>('SELECT id FROM currencies ORDER BY id LIMIT 1'))!.id;
  const customerId = (await call('admin', 'POST', '/customers', { company: 'Buyer Ltd' })).body.id;
  const po = (
    await call('admin', 'POST', '/resources/purchase-orders', { number: 'PO-77', customerId, endDate: '2026-04-20', amount: '500000', currencyId })
  ).body.id;
  const place = async (name: string, extra: object) => {
    const candidateId = (await call('admin', 'POST', '/resources/candidates', { name })).body.id;
    const made = await call('admin', 'POST', '/resources/deployments', {
      candidateId,
      customerId,
      startDate: '2026-01-01',
      billRate: '90000',
      rateUnit: 'month',
      currencyId,
      ...extra,
    });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    deployment[name] = made.body.id;
  };
  await place('Full', { poId: po });
  await place('Joiner', { startDate: '2026-04-16' });
  await place('Daily', { billRate: '5000', rateUnit: 'day' });
  await place('Hourly', { billRate: '800', rateUnit: 'hour' });
  await place('Unrated', { billRate: '' });
  await place('Left', { endDate: '2026-02-28', status: 'ended' });
  await place('Later', { startDate: '2026-06-01', status: 'proposed' });
  // A weekday holiday is not a working day.
  await query("INSERT INTO holidays (day, name) VALUES ('2026-04-03', 'Holiday')");
});

after(async () => {
  await app.close();
  await pool.end();
});

const preview = async () => {
  const response = await call('admin', 'GET', '/resources/billing?month=2026-04');
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return Object.fromEntries(response.body.map((row: { candidate: string }) => [row.candidate, row]));
};
const total = async (invoiceId: number) => (await call('admin', 'GET', `/sales/invoices/${invoiceId}`)).body;

describe('the monthly billing run', () => {
  it('is only for people who may invoice and see rates', async () => {
    assert.equal((await call('recruiter', 'GET', '/resources/billing?month=2026-04')).status, 403);
    assert.equal((await call('recruiter', 'POST', '/resources/billing', { month: '2026-04', lines: [{ deploymentId: deployment.Full, quantity: '30' }] })).status, 403);
    assert.equal((await call('admin', 'GET', '/resources/billing?month=2026-13')).status, 400);
  });

  it('lists who ran in the month, with the days or hours proposed', async () => {
    const rows = await preview();
    assert.deepEqual(Object.keys(rows).sort(), ['Daily', 'Full', 'Hourly', 'Joiner', 'Unrated']);
    assert.equal(rows.Full.quantity, '30');
    assert.equal(rows.Full.po, 'PO-77');
    assert.equal(rows.Full.poEndsEarly, '2026-04-20');
    assert.equal(rows.Joiner.quantity, '15');
    assert.equal(rows.Joiner.from, '2026-04-16');
    // April 2026 has 22 weekdays; one is a holiday.
    assert.equal(rows.Daily.quantity, '21');
    assert.equal(rows.Hourly.quantity, '');
    assert.equal(rows.Unrated.problem, 'No rate');
  });

  it('drafts them together, sharing a monthly rate by days, and reports those it cannot', async () => {
    const lines = [
      { deploymentId: deployment.Full, quantity: '30' },
      { deploymentId: deployment.Joiner, quantity: '15' },
      { deploymentId: deployment.Daily, quantity: '21' },
      { deploymentId: deployment.Hourly, quantity: '160.5' },
      { deploymentId: deployment.Unrated, quantity: '30' },
      { deploymentId: deployment.Left, quantity: '30' },
      { deploymentId: deployment.Later, quantity: '30' },
      { deploymentId: 999999, quantity: '1' },
    ];
    const run = await call('admin', 'POST', '/resources/billing', { month: '2026-04', lines });
    assert.equal(run.status, 201, JSON.stringify(run.body));
    assert.equal(run.body.made.length, 4);
    assert.equal(run.body.failed.length, 4);
    const made = Object.fromEntries(run.body.made.map((item: { deploymentId: number; invoiceId: number }) => [item.deploymentId, item.invoiceId]));
    const full = await total(made[deployment.Full]);
    assert.equal(full.total, '90000.00');
    assert.equal(full.status, 'draft');
    assert.ok(full.lines[0].description.includes('Purchase order PO-77'));
    const joiner = await total(made[deployment.Joiner]);
    assert.equal(joiner.total, '45000.00');
    assert.ok(joiner.lines[0].description.includes('15 of 30 days'));
    assert.equal((await total(made[deployment.Daily])).total, '105000.00');
    assert.equal((await total(made[deployment.Hourly])).total, '128400.00');
  });

  it('never bills a month twice, and never more days than ran', async () => {
    const again = await call('admin', 'POST', '/resources/billing', { month: '2026-04', lines: [{ deploymentId: deployment.Full, quantity: '30' }] });
    assert.equal(again.body.made.length, 0);
    assert.match(again.body.failed[0].error, /already has an invoice/);
    assert.equal((await call('admin', 'POST', `/resources/deployments/${deployment.Full}/invoice`, { month: '2026-04', quantity: '1' })).status, 409);
    assert.ok((await preview()).Full.invoiceId);
    const much = await call('admin', 'POST', '/resources/billing', { month: '2026-05', lines: [{ deploymentId: deployment.Joiner, quantity: '32' }] });
    assert.match(much.body.failed[0].error, /Only 31 days/);
    // A share that does not divide evenly is rounded to the paisa.
    const part = await call('admin', 'POST', '/resources/billing', { month: '2026-05', lines: [{ deploymentId: deployment.Joiner, quantity: '10' }] });
    assert.equal((await total(part.body.made[0].invoiceId)).total, '29032.26');
  });
});

describe('clients who approve a timesheet', () => {
  const sheet = (name: string, extra: object = {}) =>
    call('admin', 'PUT', '/resources/billing/timesheets', {
      deploymentId: deployment[name],
      month: '2026-04',
      quantity: '20',
      approvedBy: 'Hira at Buyer',
      approvedOn: '2026-05-04',
      ...extra,
    });
  const run = (name: string, quantity = '30') =>
    call('admin', 'POST', '/resources/billing', { month: '2026-04', lines: [{ deploymentId: deployment[name], quantity }] });

  before(async () => {
    const customerId = (await one<{ id: number }>('SELECT id FROM customers LIMIT 1'))!.id;
    for (const [name, extra] of [
      ['Sheet', {}],
      ['SheetDaily', { billRate: '5000', rateUnit: 'day' }],
      ['NoSheet', { needsTimesheet: false }],
    ] as const) {
      const candidateId = (await call('admin', 'POST', '/resources/candidates', { name })).body.id;
      const made = await call('admin', 'POST', '/resources/deployments', {
        candidateId,
        customerId,
        startDate: '2026-01-01',
        billRate: '90000',
        rateUnit: 'month',
        currencyId,
        needsTimesheet: true,
        ...extra,
      });
      deployment[name] = made.body.id;
    }
  });

  it('bills nothing until the approval is recorded', async () => {
    const waiting = (await preview()).Sheet;
    assert.equal(waiting.needsTimesheet, true);
    assert.equal(waiting.quantity, '');
    assert.equal(waiting.workingDays, 21);
    // A quantity sent from outside changes nothing.
    assert.match((await run('Sheet')).body.failed[0].error, /Waiting for the client/);
    const single = await call('admin', 'POST', `/resources/deployments/${deployment.Sheet}/invoice`, { month: '2026-04', quantity: '1' });
    assert.equal(single.status, 409);
  });

  it('checks the approval and bills exactly what it says', async () => {
    assert.equal((await sheet('Sheet', { quantity: '22' })).status, 400, 'more than the working days');
    assert.equal((await sheet('Sheet', { quantity: '0' })).status, 400);
    assert.equal((await sheet('Sheet', { approvedBy: ' ' })).status, 400);
    assert.equal((await sheet('Sheet', { approvedOn: '2999-01-01' })).status, 400);
    assert.equal((await sheet('NoSheet')).status, 409);
    assert.equal((await call('recruiter', 'PUT', '/resources/billing/timesheets', {})).status, 403);
    assert.equal((await sheet('Sheet', { quantity: '19' })).status, 200);
    assert.equal((await sheet('Sheet')).status, 200, 'it can be changed before invoicing');
    assert.equal((await sheet('SheetDaily', { quantity: '18' })).status, 200);
    assert.equal((await preview()).Sheet.quantity, '20');

    const monthly = (await run('Sheet', '1')).body.made[0];
    const invoice = await total(monthly.invoiceId);
    assert.equal(invoice.total, '85714.29');
    assert.ok(invoice.lines[0].description.includes('20 of 21 working days, approved by Hira at Buyer'));
    assert.equal((await total((await run('SheetDaily', '1')).body.made[0].invoiceId)).total, '90000.00');
    assert.equal((await sheet('Sheet', { quantity: '21' })).status, 409, 'invoiced');
  });
});

describe('nobody joins without being billed', () => {
  let submissionId = 0;
  const stage = (value: string) => call('admin', 'PUT', `/submissions/${submissionId}`, { stage: value });
  const missed = async () => (await call('admin', 'GET', '/resources/billing/missed')).body;
  const names = (list: { candidate: string }[]) => list.map((item) => item.candidate).sort();

  before(async () => {
    const customerId = (await one<{ id: number }>('SELECT id FROM customers LIMIT 1'))!.id;
    const opportunityId = (await call('admin', 'POST', '/opportunities', { customerId, title: 'Tester' })).body.id;
    const candidateId = (await call('admin', 'POST', '/resources/candidates', { name: 'Newcomer' })).body.id;
    submissionId = (await call('admin', 'POST', '/submissions', { opportunityId, candidateId })).body.id;
  });

  it('cannot be marked joined without a deployment, which carries the timesheet choice', async () => {
    assert.equal((await stage('offered')).status, 200);
    const refused = await stage('joined');
    assert.equal(refused.status, 409);
    assert.match(refused.body.error, /create their deployment/);
    assert.equal((await call('admin', 'GET', `/submissions/${submissionId}`)).body.hasDeployment, false);
    const made = await call('admin', 'POST', `/submissions/${submissionId}/deploy`, { startDate: '2026-01-05', needsTimesheet: true });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const after = (await call('admin', 'GET', `/submissions/${submissionId}`)).body;
    assert.equal(after.stage, 'joined');
    assert.equal(after.hasDeployment, true);
    assert.equal((await one<{ on: boolean }>('SELECT needs_timesheet AS on FROM deployments WHERE id = $1', [made.body.id]))!.on, true);
    // Saving the page again, still joined, is allowed.
    assert.equal((await stage('joined')).status, 200);
  });

  it('lists who would otherwise be missed', async () => {
    assert.equal((await call('recruiter', 'GET', '/resources/billing/missed')).status, 403);
    // Newcomer has no rate yet; Unrated never had one; Later was due to start.
    let found = await missed();
    assert.deepEqual(names(found.joined), []);
    assert.deepEqual(names(found.unrated), ['Newcomer', 'Unrated']);
    assert.deepEqual(names(found.proposed), ['Later']);
    // An older record: joined, with its deployment cancelled.
    await query("UPDATE deployments SET status = 'cancelled' WHERE submission_id = $1", [submissionId]);
    found = await missed();
    assert.deepEqual(names(found.joined), ['Newcomer']);
    assert.deepEqual(names(found.unrated), ['Unrated']);
  });
});
