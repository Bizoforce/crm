import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/lib/crypto.js';
import { migrate, one, pool, query } from '../src/lib/db.js';
import { setTransport } from '../src/lib/mail.js';

let app: Awaited<ReturnType<typeof buildApp>>;
const password = 'test-password-123';
const cookies: Record<string, string> = {};
const sent: { to: string; subject: string; body: string }[] = [];
let customerId = 0;
let currencyId = 0;
let candidateId = 0;
let requirementId = 0;
let submissionId = 0;
let contactId = 0;
let deploymentId = 0;

const call = async (who: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) => {
  const response = await app.inject({ method, url: `/api${url}`, payload, headers: { cookie: cookies[who] } });
  return { status: response.statusCode, body: response.json() };
};

async function addPerson(who: string, permissions: object | null) {
  const role = permissions
    ? (await one<{ id: number }>('INSERT INTO roles (name, permissions) VALUES ($1, $2) RETURNING id', [`t-${who}`, permissions]))!.id
    : null;
  await query(`INSERT INTO staff (email, first_name, last_name, password_hash, is_admin, role_id) VALUES ($1, $2, 'P', $3, $4, $5)`, [
    `${who}@example.test`,
    who,
    await hashPassword(password),
    who === 'admin',
    role,
  ]);
  const response = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: `${who}@example.test`, password } });
  cookies[who] = `crm_session=${response.cookies[0].value}`;
}

before(async () => {
  process.env.WEB_ORIGIN = 'http://localhost:4100';
  process.env.APP_SECRET = 'a-test-secret-that-is-long-enough-123';
  await migrate();
  app = await buildApp();
  await addPerson('admin', null);
  await addPerson('recruiter', { resources: ['view', 'create', 'edit'], opportunities: ['view', 'create'], customers: ['view'] });
  currencyId = (await one<{ id: number }>('SELECT id FROM currencies ORDER BY id LIMIT 1'))!.id;
  customerId = (await call('admin', 'POST', '/customers', { company: 'Buyer Ltd' })).body.id;
  contactId = (
    await one<{ id: number }>(`INSERT INTO contacts (customer_id, first_name, email, is_primary) VALUES ($1, 'Hira', 'hira@buyer.test', true) RETURNING id`, [customerId])
  )!.id;
  candidateId = (
    await call('admin', 'POST', '/resources/candidates', { name: 'Dev Kumar', email: 'dev@secret.test', phone: '99999 00000', skills: ['Java', 'AWS'], experienceYears: 6 })
  ).body.id;
  await call('admin', 'POST', '/resources/candidates', { name: 'Other Person', skills: ['Cobol'] });
});

after(async () => {
  setTransport(null);
  await app.close();
  await pool.end();
});

describe('putting a candidate forward', () => {
  it('suggests people by skill and takes each only once', async () => {
    requirementId = (await call('admin', 'POST', '/opportunities', { customerId, title: 'Java developer', skills: 'java, spring', minExperience: 5, positions: 1 })).body.id;
    const matches = (await call('recruiter', 'GET', `/submissions/matches/${requirementId}`)).body;
    assert.deepEqual(matches.map((m: { name: string }) => m.name), ['Dev Kumar']);
    const made = await call('recruiter', 'POST', '/submissions', { opportunityId: requirementId, candidateId });
    assert.equal(made.status, 201);
    submissionId = made.body.id;
    assert.equal((await call('recruiter', 'POST', '/submissions', { opportunityId: requirementId, candidateId })).status, 409);
    assert.equal((await call('recruiter', 'GET', `/submissions/matches/${requirementId}`)).body.length, 0);
    assert.equal((await call('admin', 'GET', `/opportunities/${requirementId}`)).body.candidates, 1);
    assert.equal((await call('admin', 'DELETE', `/opportunities/${requirementId}`)).status, 409);
  });

  it('knows which file of a candidate is the resume', async () => {
    const boundary = 'resume-test';
    const upload = async (url: string) => {
      // A multipart body needs CRLF line ends.
      const payload = [`--${boundary}`, 'content-disposition: form-data; name="file"; filename="cv.pdf"', 'content-type: application/pdf', '', 'cv', `--${boundary}--`, ''].join(
        String.fromCharCode(13, 10),
      );
      const headers = { cookie: cookies.admin, 'content-type': `multipart/form-data; boundary=${boundary}` };
      const response = await app.inject({ method: 'POST', url: `/api${url}`, headers, payload });
      return { status: response.statusCode, body: response.json() };
    };
    const has = async () => (await call('recruiter', 'GET', `/resources/candidates/${candidateId}`)).body.hasResume;
    assert.equal(await has(), false);
    const added = await upload(`/resources/candidates/${candidateId}/attachments?resume=1`);
    assert.equal(added.status, 201);
    assert.equal(added.body[0].resume, true);
    assert.equal(await has(), true);
    assert.equal((await call('recruiter', 'GET', `/submissions/${submissionId}`)).body.files[0].resume, true);
    const file = `/resources/candidates/${candidateId}/attachments/${added.body[0].id}`;
    assert.equal((await app.inject({ method: 'PATCH', url: `/api${file}`, headers: { cookie: cookies.recruiter }, payload: { resume: false } })).statusCode, 200);
    assert.equal(await has(), false);
    assert.equal((await upload(`/customers/${customerId}/attachments?resume=1`)).status, 400);
    await call('admin', 'DELETE', file);
  });

  it('keeps rates from those without the permission', async () => {
    const rates = { stage: 'shortlisted', billRate: '150000', payRate: '110000', rateUnit: 'month', currencyId };
    assert.equal((await call('recruiter', 'PUT', `/submissions/${submissionId}`, rates)).status, 403);
    assert.equal((await call('admin', 'PUT', `/submissions/${submissionId}`, rates)).status, 200);
    const seen = (await call('recruiter', 'GET', `/submissions/${submissionId}`)).body;
    assert.equal(seen.billRate, null);
    assert.equal(seen.payRate, null);
    // Changing the stage without sending rates leaves them as they were.
    assert.equal((await call('recruiter', 'PUT', `/submissions/${submissionId}`, { stage: 'shortlisted', notes: 'x' })).status, 200);
    assert.equal((await call('admin', 'GET', `/submissions/${submissionId}`)).body.billRate, '150000.00');
  });

  it('emails the profile to the client without private details', async () => {
    const body = { contactIds: [contactId], message: 'Please see this profile.' };
    assert.equal((await call('admin', 'POST', `/submissions/${submissionId}/send`, body)).status, 409);
    setTransport(async (message) => void sent.push(message));
    assert.equal((await call('admin', 'POST', `/submissions/${submissionId}/send`, { ...body, contactIds: [contactId + 999] })).status, 400);
    assert.equal((await call('recruiter', 'POST', `/submissions/${submissionId}/send`, { ...body, includeRate: true })).status, 403);
    assert.equal((await call('admin', 'POST', `/submissions/${submissionId}/send`, body)).status, 200);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, 'hira@buyer.test');
    for (const secret of ['dev@secret.test', '99999', '110000', '150000']) assert.ok(!sent[0].body.includes(secret), secret);
    assert.match(sent[0].body, /Skills: Java, AWS/);
    const row = (await call('admin', 'GET', `/submissions/${submissionId}`)).body;
    assert.equal(row.stage, 'submitted');
    assert.ok(row.submittedOn);
  });

  it('reminds before an interview and deploys with the agreed rates', async () => {
    const interviewAt = new Date(Date.now() + 2 * 86_400_000).toISOString();
    assert.equal((await call('admin', 'PUT', `/submissions/${submissionId}`, { stage: 'interview', interviewAt })).status, 200);
    assert.ok(await one("SELECT 1 FROM reminders WHERE text LIKE 'Interview: Dev Kumar%'"));
    // Saved again as the screen would send it, without seconds: no second reminder.
    await call('admin', 'PUT', `/submissions/${submissionId}`, { stage: 'interview', interviewAt: `${interviewAt.slice(0, 16)}:00.000Z` });
    assert.equal((await query("SELECT 1 FROM reminders WHERE text LIKE 'Interview: Dev Kumar%'")).length, 1);
    const start = (await one<{ d: string }>("SELECT date_trunc('month', company_today())::date::text AS d"))!.d;
    const made = await call('admin', 'POST', `/submissions/${submissionId}/deploy`, { startDate: start });
    assert.equal(made.status, 201);
    deploymentId = made.body.id;
    assert.equal((await call('admin', 'POST', `/submissions/${submissionId}/deploy`, { startDate: start })).status, 409);
    const [deployment] = (await call('admin', 'GET', '/resources/deployments')).body.items;
    assert.deepEqual([deployment.billRate, deployment.payRate, deployment.candidate], ['150000.00', '110000.00', 'Dev Kumar']);
    assert.equal((await call('recruiter', 'GET', '/resources/deployments')).body.items[0].payRate, null);
    assert.equal((await call('admin', 'GET', `/opportunities/${requirementId}`)).body.joined, 1);
  });

  it('bills a month of a deployment once', async () => {
    const month = (await one<{ m: string }>("SELECT to_char(company_today(), 'YYYY-MM') AS m"))!.m;
    const bill = { month, quantity: '1' };
    assert.equal((await call('recruiter', 'POST', `/resources/deployments/${deploymentId}/invoice`, bill)).status, 403);
    assert.equal((await call('admin', 'POST', `/resources/deployments/${deploymentId}/invoice`, { month: '2000-01', quantity: '1' })).status, 400);
    const first = await call('admin', 'POST', `/resources/deployments/${deploymentId}/invoice`, bill);
    assert.equal(first.status, 201);
    assert.equal((await call('admin', 'GET', `/sales/invoices/${first.body.invoiceId}`)).body.total, '150000.00');
    assert.equal((await call('admin', 'POST', `/resources/deployments/${deploymentId}/invoice`, bill)).status, 409);
  });
});
