// The gateways here are stand-ins: they answer the way the real services document. This
// proves what we do with their answers, not that the real services answer that way.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/lib/crypto.js';
import { migrate, one, pool, query } from '../src/lib/db.js';
import { setGatewayHttp } from '../src/lib/gateways.js';
import { checkPendingPayments } from '../src/modules/online-payments.js';

let app: Awaited<ReturnType<typeof buildApp>>;
const password = 'test-password-123';
let admin = '';
let staff = '';
let customerId = 0;
let currencyId = 0;

/** What the stand-in gateway currently says has happened. */
let paid = false;
let reportedMinor: number | null = null;
const created: { url: string; body: any }[] = [];
let lastMinor = 0;
let lastReference = '';

const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

const standIn: typeof fetch = async (input, init) => {
  const url = String(input);
  const raw = init?.body;
  const body: any = raw instanceof URLSearchParams ? Object.fromEntries(raw) : raw ? JSON.parse(String(raw)) : undefined;
  if (init?.method === 'POST') created.push({ url, body });
  const minor = () => reportedMinor ?? lastMinor;
  const amount = () => (minor() / 100).toFixed(2);

  if (url === 'https://api.razorpay.com/v1/payment_links') {
    lastMinor = body.amount;
    return answer({ id: 'plink_1', short_url: 'https://rzp.test/pay' });
  }
  if (url.startsWith('https://api.razorpay.com/v1/payment_links/')) {
    return answer(paid ? { status: 'paid', amount_paid: minor(), currency: 'INR', payments: [{ payment_id: 'pay_1' }] } : { status: 'created' });
  }
  if (url.startsWith('https://api.razorpay.com/v1/payments')) return answer({ error: { description: 'Authentication failed' } }, 401);
  if (url === 'https://api.stripe.com/v1/checkout/sessions') {
    lastMinor = Number(body['line_items[0][price_data][unit_amount]']);
    return answer({ id: 'cs_1', url: 'https://stripe.test/pay' });
  }
  if (url.startsWith('https://api.stripe.com/v1/checkout/sessions/')) {
    return answer({ payment_status: paid ? 'paid' : 'unpaid', amount_total: minor(), currency: 'inr', payment_intent: 'pi_1' });
  }
  if (url.endsWith('/v1/oauth2/token')) return answer({ access_token: 't' });
  if (url.endsWith('/v2/checkout/orders')) {
    lastMinor = Math.round(Number(body.purchase_units[0].amount.value) * 100);
    return answer({ id: 'ORDER1', links: [{ rel: 'approve', href: 'https://paypal.test/pay' }] });
  }
  const capture = { status: 'COMPLETED', id: 'CAP1', amount: { value: amount(), currency_code: 'USD' } };
  if (url.endsWith('/capture')) return answer({ status: 'COMPLETED', purchase_units: [{ payments: { captures: [capture] } }] });
  if (url.includes('/v2/checkout/orders/')) return answer({ status: paid ? 'APPROVED' : 'CREATED', purchase_units: [{}] });
  if (url.endsWith('/pg/links')) {
    lastMinor = Math.round(body.link_amount * 100);
    return answer({ link_id: body.link_id, link_url: 'https://cashfree.test/pay' });
  }
  if (url.includes('/pg/links/')) {
    return answer(paid ? { link_status: 'PAID', link_amount_paid: amount(), link_currency: 'INR', cf_link_id: 77 } : { link_status: 'ACTIVE' });
  }
  if (url.includes('postservice.php')) {
    return answer({ transaction_details: { [body.var1]: paid ? { status: 'success', amt: amount(), mihpayid: 'M1' } : { status: 'Not Found' } } });
  }
  return answer({ message: 'unexpected' }, 404);
};

const call = async (cookie: string, method: 'GET' | 'POST' | 'PUT', url: string, payload?: object, headers: object = {}) => {
  const response = await app.inject({ method, url: `/api${url}`, payload, headers: { cookie, ...headers } });
  const json = String(response.headers['content-type']).includes('json');
  return { status: response.statusCode, body: json ? response.json() : response.body, cookies: response.cookies, headers: response.headers };
};

/** A sent invoice and the key of its private view link. */
async function sentInvoice(rate: string, currency = currencyId) {
  const id = (await call(admin, 'POST', '/sales/invoices', { customerId, currencyId: currency, issueDate: '2026-01-01', lines: [{ name: 'x', quantity: '1', rate }] }))
    .body.id as number;
  await call(admin, 'POST', `/sales/invoices/${id}/status`, { status: 'sent' });
  const link = (await call(admin, 'POST', `/access/documents/${id}/link`)).body.path as string;
  return { id, view: link.split('/').pop()! };
}

const pay = (view: string, provider: string, phone = '') => call('', 'POST', `/public/documents/${view}/pay`, { provider, phone });
const attemptFor = (invoice: number) =>
  one<{ id: number; status: string; note: string; reference: string }>(
    'SELECT id, status, note, reference FROM payment_attempts WHERE invoice_id = $1 ORDER BY id DESC LIMIT 1',
    [invoice],
  );
const paymentsOn = (invoice: number) => query<{ amount: string; mode: string }>('SELECT amount::text AS amount, mode FROM payments WHERE invoice_id = $1', [invoice]);
const returnToken = () => {
  const text = JSON.stringify(created);
  return [...text.matchAll(/attempt=([A-Za-z0-9_-]{43})/g)].at(-1)![1];
};

async function signIn(email: string) {
  const response = await call('', 'POST', '/auth/login', { email, password });
  return `crm_session=${response.cookies[0].value}`;
}

before(async () => {
  process.env.WEB_ORIGIN = 'http://localhost:4100';
  process.env.APP_SECRET = 'a-test-secret-that-is-long-enough-123';
  setGatewayHttp(standIn);
  await migrate();
  app = await buildApp();
  const hash = await hashPassword(password);
  const role = (await one<{ id: number }>("INSERT INTO roles (name, permissions) VALUES ('money', $1) RETURNING id", [
    { finance_setup: ['edit'], payments: ['view', 'create'], invoices: ['view'] },
  ]))!.id;
  await query(`INSERT INTO staff (email, first_name, last_name, password_hash, is_admin) VALUES ('a@example.test', 'A', 'B', $1, true)`, [hash]);
  await query(`INSERT INTO staff (email, first_name, last_name, password_hash, role_id) VALUES ('s@example.test', 'S', 'B', $1, $2)`, [hash, role]);
  admin = await signIn('a@example.test');
  staff = await signIn('s@example.test');
  customerId = (await call(admin, 'POST', '/customers', { company: 'Payer Ltd' })).body.id;
  currencyId = (await one<{ id: number }>("SELECT id FROM currencies WHERE code = 'INR'"))?.id ?? 0;
  if (!currencyId) {
    await call(admin, 'POST', '/finance/currencies', { code: 'INR', symbol: '₹' });
    currencyId = (await one<{ id: number }>("SELECT id FROM currencies WHERE code = 'INR'"))!.id;
  }
});

after(async () => {
  await app.close();
  await pool.end();
});

const KEYS: Record<string, Record<string, string>> = {
  razorpay: { keyId: 'rzp_test_abc', keySecret: 'secret-one' },
  stripe: { secretKey: 'sk_test_abc' },
  paypal: { clientId: 'client', clientSecret: 'secret-two' },
  cashfree: { appId: 'app', secretKey: 'secret-three' },
  payu: { merchantKey: 'mk', salt: 'salt-four' },
};

describe('setting up', () => {
  it('is for administrators, never returns secrets and stores them encrypted', async () => {
    const save = (cookie: string, provider: string, keys: object, mode = 'test') =>
      call(cookie, 'PUT', `/gateways/${provider}`, { enabled: true, mode, keys });
    assert.equal((await save(staff, 'razorpay', KEYS.razorpay)).status, 403);
    assert.equal((await call(staff, 'GET', '/gateways')).status, 403);
    assert.equal((await save(admin, 'razorpay', KEYS.razorpay, 'live')).status, 400);
    assert.equal((await save(admin, 'stripe', { secretKey: 'sk_live_x' })).status, 400);
    for (const [provider, keys] of Object.entries(KEYS)) assert.equal((await save(admin, provider, keys)).status, 200);

    const listed = JSON.stringify((await call(admin, 'GET', '/gateways')).body);
    assert.ok(!/secret-one|secret-two|secret-three|salt-four|sk_test_abc/.test(listed));
    const raw = JSON.stringify(await query('SELECT config_enc FROM payment_gateways'));
    assert.ok(!raw.includes('secret-one') && !raw.includes('rzp_test_abc'));
    // Saving with empty boxes keeps what was there.
    assert.equal((await save(admin, 'razorpay', { keyId: '', keySecret: '' })).status, 200);
    assert.equal((await call(admin, 'POST', '/gateways/razorpay/test')).status, 502);

    const offered = (await call('', 'GET', '/public/payments/providers?currency=INR')).body;
    assert.deepEqual(offered.map((p: { key: string }) => p.key), ['razorpay', 'stripe', 'cashfree', 'payu']);
    assert.equal(offered[0].recommended, true);
  });
});

describe('paying', () => {
  for (const [provider, phone] of [['razorpay', ''], ['stripe', ''], ['cashfree', '9999999999'], ['payu', '9999999999']] as const) {
    it(`records a ${provider} payment once, and only after the gateway says so`, async () => {
      paid = false;
      reportedMinor = null;
      const invoice = await sentInvoice('1234.50');
      const started = await pay(invoice.view, provider, phone);
      assert.equal(started.status, 200);
      const attempt = (await attemptFor(invoice.id))!;
      lastReference = attempt.reference;
      if (provider === 'payu') {
        const fields = started.body.form.fields;
        const expected = createHash('sha512')
          .update(`mk|${fields.txnid}|1234.50|${fields.productinfo}|${fields.firstname}|${fields.email}|||||||||||salt-four`)
          .digest('hex');
        assert.equal(fields.hash, expected);
        assert.equal(fields.txnid, lastReference);
        lastMinor = 123450;
      } else assert.ok(started.body.url.startsWith('https://'));

      // The same button again reuses the open page.
      assert.deepEqual((await pay(invoice.view, provider, phone)).body, started.body);

      const token = provider === 'payu' ? String(started.body.form.fields.surl.split('attempt=')[1]) : returnToken();
      const confirm = () => call('', 'POST', '/public/payments/confirm', { attempt: token });
      assert.equal((await confirm()).body.status, 'pending');
      assert.equal((await paymentsOn(invoice.id)).length, 0);

      paid = true;
      const both = await Promise.all([confirm(), confirm()]);
      // One does the work; the other either sees the result or is told to look again.
      assert.ok(both.some((r) => r.body.status === 'paid'));
      assert.ok(both.every((r) => r.status === 200 && ['paid', 'pending'].includes(r.body.status)));
      assert.equal((await confirm()).body.status, 'paid');
      await checkPendingPayments();
      const recorded = await paymentsOn(invoice.id);
      assert.equal(recorded.length, 1);
      assert.equal(recorded[0].amount, '1234.50');
      assert.ok(recorded[0].mode.endsWith('(test mode)'));
    });
  }

  it('captures a PayPal order only while the money is still owed', async () => {
    await call(admin, 'POST', '/finance/currencies', { code: 'USD', symbol: '$' });
    const usd = (await one<{ id: number }>("SELECT id FROM currencies WHERE code = 'USD'"))!.id;
    paid = false;
    const settled = await sentInvoice('10', usd);
    await pay(settled.view, 'paypal');
    await call(admin, 'POST', `/sales/invoices/${settled.id}/payments`, { amount: '10', paidOn: '2026-01-02', mode: 'Cash' });
    paid = true;
    const before = created.filter((item) => item.url.endsWith('/capture')).length;
    await checkPendingPayments();
    assert.equal(created.filter((item) => item.url.endsWith('/capture')).length, before);

    const owed = await sentInvoice('25', usd);
    await pay(owed.view, 'paypal');
    await checkPendingPayments();
    assert.equal((await attemptFor(owed.id))!.status, 'paid');
    assert.equal((await paymentsOn(owed.id)).length, 1);
  });

  it('holds money for a person when the invoice no longer needs it or the amount differs', async () => {
    paid = false;
    reportedMinor = null;
    const settled = await sentInvoice('100');
    await pay(settled.view, 'razorpay');
    await call(admin, 'POST', `/sales/invoices/${settled.id}/payments`, { amount: '100', paidOn: '2026-01-02', mode: 'Cash' });
    paid = true;
    await checkPendingPayments();
    assert.equal((await attemptFor(settled.id))!.status, 'review');
    assert.equal((await paymentsOn(settled.id)).length, 1);

    paid = false;
    const short = await sentInvoice('200');
    await pay(short.view, 'razorpay');
    paid = true;
    reportedMinor = 100;
    await checkPendingPayments();
    assert.equal((await attemptFor(short.id))!.status, 'review');
    assert.equal((await paymentsOn(short.id)).length, 0);
    reportedMinor = null;

    const attempt = (await attemptFor(short.id))!;
    assert.equal((await call(staff, 'POST', `/gateways/attempts/${attempt.id}/handled`)).status, 200);
  });

  it('refuses what cannot be paid, and ignores anything the return address claims', async () => {
    paid = false;
    const invoice = await sentInvoice('50');
    assert.equal((await pay(invoice.view, 'paypal')).status, 409);
    assert.equal((await pay(invoice.view, 'cashfree')).status, 400);
    await call(admin, 'POST', `/sales/invoices/${invoice.id}/payments`, { amount: '50', paidOn: '2026-01-02', mode: 'Cash' });
    assert.equal((await pay(invoice.view, 'razorpay')).status, 409);
    assert.equal((await call('', 'POST', '/public/payments/confirm', { attempt: 'x'.repeat(43) })).status, 404);

    // A gateway may post the browser back from its own site; other routes still refuse that.
    const origin = { origin: 'https://test.payu.in', 'content-type': 'application/x-www-form-urlencoded' };
    const back = await app.inject({ method: 'POST', url: `/api/public/payments/return?attempt=${'y'.repeat(43)}`, payload: 'status=success', headers: origin });
    assert.equal(back.statusCode, 303);
    assert.equal(back.headers.location, `http://localhost:4100/pay/return?attempt=${'y'.repeat(43)}`);
    assert.equal((await call('', 'POST', '/public/payments/confirm', { attempt: 'y'.repeat(43) }, { origin: 'https://test.payu.in' })).status, 403);
  });
});
