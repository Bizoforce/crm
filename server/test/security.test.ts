// One test for each problem found in the security review, so none can quietly come back.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/lib/crypto.js';
import { migrate, one, pool, query } from '../src/lib/db.js';
import { setGatewayHttp } from '../src/lib/gateways.js';
import { pngWithin, redactUrl } from '../src/lib/guard.js';
import { confirmAttempt } from '../src/modules/online-payments.js';
import { processInbound } from '../src/modules/inbox.js';

let app: Awaited<ReturnType<typeof buildApp>>;
const password = 'test-password-123';
const cookies: Record<string, string> = {};
let customerId = 0;
let contactId = 0;
let currencyId = 0;
let otherCurrency = 0;
let address = 0;

const call = async (who: string, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: object) => {
  const response = await app.inject({ method, url: `/api${url}`, payload, headers: { cookie: cookies[who] ?? '' }, remoteAddress: `10.9.${address++ >> 8}.${address % 250}` });
  const json = String(response.headers['content-type']).includes('json');
  return { status: response.statusCode, body: json ? response.json() : response.body, cookies: response.cookies };
};

async function addPerson(who: string, permissions: object | null) {
  const role = permissions
    ? (await one<{ id: number }>('INSERT INTO roles (name, permissions) VALUES ($1, $2) RETURNING id', [who, permissions]))!.id
    : null;
  await query(`INSERT INTO staff (email, first_name, last_name, password_hash, is_admin, role_id) VALUES ($1, $2, 'P', $3, $4, $5)`, [
    `${who}@example.test`,
    who,
    await hashPassword(password),
    who === 'admin',
    role,
  ]);
  const response = await call('', 'POST', '/auth/login', { email: `${who}@example.test`, password });
  cookies[who] = `crm_session=${response.cookies[0].value}`;
}

const invoice = async (rate = '100') => {
  const id = (await call('admin', 'POST', '/sales/invoices', { customerId, currencyId, issueDate: '2026-01-01', lines: [{ name: 'x', quantity: '1', rate }] })).body.id;
  return id as number;
};
const png = (width: number, height: number) => {
  const bytes = Buffer.alloc(33);
  Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(bytes);
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
};

before(async () => {
  process.env.WEB_ORIGIN = 'http://localhost:4100';
  process.env.APP_SECRET = 'a-test-secret-that-is-long-enough-123';
  await migrate();
  app = await buildApp();
  await addPerson('admin', null);
  await addPerson('clerk', { customers: ['view', 'edit'], tickets: ['view'], payments: ['view', 'create'], invoices: ['view_own'], projects: ['view'] });
  await addPerson('quoter', { estimates: ['view'], invoices: ['view', 'create'] });
  customerId = (await call('admin', 'POST', '/customers', { company: 'Safe Co' })).body.id;
  contactId = (await call('admin', 'POST', `/customers/${customerId}/contacts`, { firstName: 'Sol', email: 'sol@example.test' })).body[0].id;
  currencyId = (await one<{ id: number }>('SELECT id FROM currencies ORDER BY id LIMIT 1'))!.id;
  await call('admin', 'POST', '/finance/currencies', { code: 'XTS', symbol: 'x' });
  otherCurrency = (await one<{ id: number }>("SELECT id FROM currencies WHERE code = 'XTS'"))!.id;
});

after(async () => {
  await app.close();
  await pool.end();
});

describe('access', () => {
  it('keeps a staff preview read-only whatever is added to the address', async () => {
    await query('UPDATE contacts SET password_hash = $2, portal_access = $3 WHERE id = $1', [contactId, await hashPassword(password), '["tickets"]']);
    const preview = await call('admin', 'POST', `/access/customers/${customerId}/contacts/${contactId}/preview`);
    cookies.preview = `crm_portal=${preview.cookies[0].value}`;
    assert.equal((await call('preview', 'PUT', '/portal/email-choices?x=/logout', { optOut: [] })).status, 403);
  });

  it('does not let a clerk issue more portal access than they hold, or reset someone’s sign-in', async () => {
    const invite = (who: string, access: string[]) => call(who, 'POST', `/access/customers/${customerId}/contacts/${contactId}`, { access });
    assert.equal((await invite('clerk', ['contracts'])).status, 403);
    assert.equal((await invite('clerk', ['tickets'])).status, 403);
    assert.equal((await invite('admin', ['tickets'])).status, 200);
  });

  it('cancels a setup link when the email changes', async () => {
    await call('admin', 'PATCH', `/customers/${customerId}/contacts/${contactId}`, { email: 'sol2@example.test' });
    assert.equal(await one('SELECT 1 FROM contacts WHERE id = $1 AND setup_token_hash IS NOT NULL', [contactId]), undefined);
  });

  it('will not cancel a signed contract', async () => {
    const id = (await call('admin', 'POST', '/contracts', { subject: 'Signed', customerId, currencyId, startDate: '2026-01-01' })).body.id;
    await query("UPDATE contracts SET status = 'signed' WHERE id = $1", [id]);
    assert.equal((await call('admin', 'POST', `/contracts/${id}/cancel`)).status, 409);
    assert.equal((await call('admin', 'DELETE', `/contracts/${id}`)).status, 409);
  });

  it('limits money views and conversions to what the person may see and change', async () => {
    assert.equal((await call('clerk', 'GET', '/dashboard/charts')).body.received, null);
    assert.deepEqual((await call('clerk', 'GET', '/gateways/attempts')).body, []);
    const project = (await call('admin', 'POST', '/projects', { name: 'P' })).body.id;
    await call('admin', 'POST', '/tasks', { title: 'Secret task', projectId: project });
    assert.deepEqual((await call('clerk', 'GET', `/projects/${project}/activity`)).body, []);
    const estimate = (await call('admin', 'POST', '/sales/estimates', { customerId, currencyId, issueDate: '2026-01-01', lines: [{ name: 'a', quantity: '1', rate: '1' }] })).body.id;
    assert.equal((await call('quoter', 'POST', `/sales/estimates/${estimate}/convert`, { to: 'invoice' })).status, 403);
  });

  it('stops guessing at one account from many addresses', async () => {
    const guess = (secret: string) => call('', 'POST', '/auth/login', { email: 'quoter@example.test', password: secret });
    for (let index = 0; index < 10; index++) assert.equal((await guess('wrong-password')).status, 401);
    assert.equal((await guess(password)).status, 429);
  });
});

describe('money', () => {
  const stripe = (paid: boolean) =>
    setGatewayHttp(async (url) => {
      const text = String(url);
      if (text.endsWith('/sessions')) return new Response(JSON.stringify({ id: 'cs', url: 'https://x.test' }));
      return new Response(JSON.stringify({ payment_status: paid ? 'paid' : 'unpaid', amount_total: 10000, currency: 'inr', payment_intent: 'pi' }));
    });

  async function startedAttempt() {
    const id = await invoice();
    await call('admin', 'POST', `/sales/invoices/${id}/status`, { status: 'sent' });
    const link = (await call('admin', 'POST', `/access/documents/${id}/link`)).body.path as string;
    const started = await call('', 'POST', `/public/documents/${link.split('/').pop()}/pay`, { provider: 'stripe' });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    return { id, attempt: (await one<{ id: number }>('SELECT max(id) AS id FROM payment_attempts'))!.id };
  }

  before(async () => {
    await call('admin', 'PUT', '/gateways/stripe', { enabled: true, mode: 'test', keys: { secretKey: 'sk_test_x' } });
  });

  it('holds a payment when the invoice changed currency after checkout began', async () => {
    stripe(false);
    const { id, attempt } = await startedAttempt();
    await call('admin', 'PUT', `/sales/invoices/${id}`, { customerId, currencyId: otherCurrency, issueDate: '2026-01-01', lines: [{ name: 'x', quantity: '1', rate: '100' }] });
    stripe(true);
    assert.equal(await confirmAttempt(attempt), 'review');
    assert.equal(await one('SELECT 1 FROM payments WHERE invoice_id = $1', [id]), undefined);
  });

  it('records nothing for a test payment on the live system, even after the keys are removed', async () => {
    stripe(false);
    const { id, attempt } = await startedAttempt();
    stripe(true);
    await call('admin', 'DELETE', '/gateways/stripe');
    process.env.NODE_ENV = 'production';
    try {
      assert.equal(await confirmAttempt(attempt), 'test');
    } finally {
      delete process.env.NODE_ENV;
    }
    assert.equal(await one('SELECT 1 FROM payments WHERE invoice_id = $1', [id]), undefined);
  });

  it('keeps work from being billed twice or stranded', async () => {
    const project = (await call('admin', 'POST', '/projects', { name: 'Fixed', customerId, currencyId, billingType: 'fixed', billingRate: '50' })).body.id;
    const billed = (await call('admin', 'POST', `/projects/${project}/invoice`, {})).body.invoiceId;
    assert.equal((await call('admin', 'POST', '/sales/invoices/merge', { ids: [billed, await invoice()] })).status, 409);
  });

  it('does not bill the paused months when a subscription resumes', async () => {
    const id = (await call('admin', 'POST', '/subscriptions', { name: 'S', customerId, currencyId, intervalMonths: 1, startDate: '2020-01-01', lines: [{ name: 'a', quantity: '1', rate: '1' }] })).body.id;
    await call('admin', 'POST', `/subscriptions/${id}/status`, { status: 'paused' });
    await call('admin', 'POST', `/subscriptions/${id}/status`, { status: 'active' });
    const row = (await call('admin', 'GET', '/subscriptions')).body.find((item: { id: number }) => item.id === id);
    const today = (await one<{ d: string }>('SELECT company_today() AS d'))!.d;
    assert.ok(row.nextDate >= today);
  });

  it('refuses an answer to a quote that changed after it was opened', async () => {
    const id = (await call('admin', 'POST', '/sales/estimates', { customerId, currencyId, issueDate: '2099-01-01', lines: [{ name: 'a', quantity: '1', rate: '1' }] })).body.id;
    await call('admin', 'POST', `/sales/estimates/${id}/status`, { status: 'sent' });
    const path = ((await call('admin', 'POST', `/access/documents/${id}/link`)).body.path as string).split('/').pop();
    const seen = (await call('', 'GET', `/public/documents/${path}`)).body.version;
    await query("UPDATE documents SET total = 999, updated_at = now() + interval '1 second' WHERE id = $1", [id]);
    assert.equal((await call('', 'POST', `/public/documents/${path}/respond`, { answer: 'accepted', name: 'Sol', version: seen })).status, 409);
  });
});

describe('untrusted input', () => {
  it('refuses an image that claims to be enormous', () => {
    assert.ok(pngWithin(png(500, 150), 1200, 600));
    assert.ok(!pngWithin(png(16000, 16000), 1200, 600));
    assert.ok(!pngWithin(Buffer.from('not a png at all, really not'), 1200, 600));
  });

  it('copes with email that would break the database', async () => {
    await call('admin', 'POST', '/support/setup/departments', { name: 'Mail' });
    const departmentId = String((await one<{ id: number }>('SELECT id FROM departments'))!.id);
    const mail = { messageId: `<${'z'.repeat(4000)}\u0000>`, from: 'n@example.test', name: 'N\u0000', subject: 'S\u0000', text: 'T\u0000', headers: {}, attachments: [{ name: 'a\u0000.txt', content: Buffer.from('a') }] };
    assert.equal(await processInbound(mail, { departmentId }), 'ticket');
    const failing = { ...mail, messageId: '<fail@x>' };
    for (let tries = 0; tries < 4; tries++) await assert.rejects(processInbound(failing, { departmentId: '999999' }));
    assert.equal(await processInbound(failing, { departmentId: '999999' }), 'ignored');
  });

  it('keeps private keys out of logged addresses', () => {
    const key = 'A'.repeat(43);
    for (const url of [`/api/public/documents/${key}/pdf`, `/api/public/calendar/${key}.ics`, `/api/public/payments/confirm?attempt=${key}`]) {
      assert.ok(!redactUrl(url).includes(key), url);
    }
  });
});
