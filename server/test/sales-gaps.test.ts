import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/lib/crypto.js';
import { migrate, one, pool, query } from '../src/lib/db.js';
import { setTransport, type Transport } from '../src/lib/mail.js';
import { amountInWords } from '../src/lib/words.js';
import { repeatInvoices } from '../src/modules/recurring.js';
import { salesReminders } from '../src/modules/sales-reminders.js';
import { runSubscriptions } from '../src/modules/subscriptions.js';

let app: Awaited<ReturnType<typeof buildApp>>;
const password = 'test-password-123';
let cookie = '';
let adminId = 0;
let sellerId = 0;
let customerId = 0;
let contactId = 0;
let secondContactId = 0;
let currencyId = 0;
let categoryId = 0;
const outbox: Parameters<Transport>[0][] = [];
const mailOn = () => setTransport(async (message) => void outbox.push(message));

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

const call = async (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: object, signedIn = true) => {
  const response = await app.inject({ method, url: `/api${url}`, payload, headers: signedIn ? { cookie } : {} });
  const json = String(response.headers['content-type']).includes('application/json');
  return { status: response.statusCode, body: json ? response.json() : response.body, headers: response.headers };
};

function upload(url: string, filename: string, content: Buffer, fields: Record<string, string> = {}, signedIn = true) {
  const boundary = 'x-boundary';
  const parts = Object.entries(fields).map(([name, value]) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`);
  return app.inject({
    method: 'POST',
    url: `/api${url}`,
    headers: { ...(signedIn ? { cookie } : {}), 'content-type': `multipart/form-data; boundary=${boundary}` },
    payload: Buffer.concat([
      Buffer.from(`${parts.join('')}--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
      content,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]),
  });
}

const line = (rate: string, extra: object = {}) => ({ name: 'Placement fee', quantity: '1', rate, ...extra });
const make = async (kind: string, rate = '100', extra: object = {}) => {
  const response = await call('POST', `/sales/${kind}`, { customerId, currencyId, issueDate: '2099-01-10', lines: [line(rate)], ...extra });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body.id as number;
};
const get = async (kind: string, id: number) => (await call('GET', `/sales/${kind}/${id}`)).body;
const send = (kind: string, id: number) => call('POST', `/sales/${kind}/${id}/status`, { status: 'sent' });
const sentInvoice = async (rate = '100', extra: object = {}) => {
  const id = await make('invoices', rate, extra);
  await send('invoices', id);
  return id;
};

before(async () => {
  process.env.WEB_ORIGIN = 'http://localhost:4100';
  await migrate();
  app = await buildApp();
  const hash = await hashPassword(password);
  adminId = (await one<{ id: number }>(
    `INSERT INTO staff (email, first_name, last_name, password_hash, is_admin) VALUES ('a@example.test', 'Admin', 'One', $1, true) RETURNING id`,
    [hash],
  ))!.id;
  sellerId = (await one<{ id: number }>(
    `INSERT INTO staff (email, first_name, last_name, password_hash) VALUES ('s@example.test', 'Sela', 'Seller', $1) RETURNING id`,
    [hash],
  ))!.id;
  await query(`UPDATE staff SET permissions = '{"invoices": ["view_own"]}' WHERE id = $1`, [sellerId]);
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'a@example.test', password } });
  cookie = `crm_session=${login.cookies[0].value}`;
  customerId = (await call('POST', '/customers', { company: 'Client Co', address: '1 Road', city: 'Pune' })).body.id;
  const contact = async (name: string, primary: boolean) =>
    (await one<{ id: number }>(
      `INSERT INTO contacts (customer_id, first_name, email, is_primary) VALUES ($1, $2, $3, $4) RETURNING id`,
      [customerId, name, `${name.toLowerCase()}@client.test`, primary],
    ))!.id;
  contactId = await contact('Priya', true);
  secondContactId = await contact('Sameer', false);
  currencyId = (await one<{ id: number }>('SELECT id FROM currencies WHERE is_base'))!.id;
  categoryId = (await one<{ id: number }>('SELECT id FROM expense_categories LIMIT 1'))!.id;
});

after(async () => {
  setTransport(null);
  await app.close();
  await pool.end();
});

describe('1. emailing documents', () => {
  it('attaches the PDF and a private link to chosen contacts, and never queues the link', async () => {
    const id = await make('estimates', '500');
    assert.equal((await call('POST', `/sales/estimates/${id}/email`, {})).status, 409, 'a draft is not emailed');
    await send('estimates', id);
    assert.equal((await call('POST', `/sales/estimates/${id}/email`, {})).status, 409, 'no mail service');
    mailOn();
    const compose = (await call('GET', `/sales/estimates/${id}/email`)).body;
    assert.equal(compose.recipients.length, 2);

    outbox.length = 0;
    const sent = await call('POST', `/sales/estimates/${id}/email`, {
      contactIds: [contactId, secondContactId],
      cc: ['boss@client.test'],
      message: 'Please review.',
    });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    const [message] = outbox;
    assert.equal(message.to, 'priya@client.test, sameer@client.test');
    assert.equal(outbox[1].to, 'boss@client.test');
    assert.ok(!outbox[1].body.includes('/view/'), 'a copy carries no private link');
    assert.match(message.body, /Please review\./);
    assert.equal(message.attachments![0].content.subarray(0, 4).toString(), '%PDF');
    const token = message.body.match(/\/view\/([A-Za-z0-9_-]{43})/)![1];
    assert.equal((await call('GET', `/public/documents/${token}`, undefined, false)).status, 200);
    assert.equal((await query("SELECT 1 FROM email_queue WHERE body LIKE '%/view/%'")).length, 0);

    // A second email keeps the first link working; a new staff link replaces both.
    await call('POST', `/sales/estimates/${id}/email`, {});
    assert.equal((await call('GET', `/public/documents/${token}`, undefined, false)).status, 200);
    await call('POST', `/access/documents/${id}/link`);
    assert.equal((await call('GET', `/public/documents/${token}`, undefined, false)).status, 404);

    assert.equal((await call('POST', `/sales/estimates/${id}/email`, { contactIds: [999999] })).status, 400);
    await query(`UPDATE contacts SET email_opt_out = '["documents"]' WHERE id = $1`, [secondContactId]);
    assert.equal((await call('POST', `/sales/estimates/${id}/email`, { contactIds: [secondContactId] })).status, 409);
    await query(`UPDATE contacts SET email_opt_out = '[]' WHERE id = $1`, [secondContactId]);
    setTransport(null);
  });
});

describe('2 and 6. receipts and editing payments', () => {
  it('sends a receipt by button and automatically, tells the sales person, and corrects a payment', async () => {
    mailOn();
    assert.equal((await call('PUT', '/finance/sales-settings', { paymentReceiptEmail: 'yes' })).status, 200);
    const id = await sentInvoice('1000', { salesPersonId: sellerId });
    outbox.length = 0;
    const paid = await call('POST', `/sales/invoices/${id}/payments`, { amount: '400', paidOn: '2099-01-11', mode: 'UPI', note: 'First half' });
    assert.equal(paid.status, 201);
    const paymentId = paid.body.payments[0].id;
    assert.equal(paid.body.payments[0].note, 'First half');
    assert.equal(outbox.length, 1);
    assert.match(outbox[0].attachments![0].filename, /^RCT-/);
    assert.equal((await query('SELECT 1 FROM notifications WHERE staff_id = $1 AND text LIKE $2', [sellerId, 'Payment of%'])).length, 1);

    assert.equal((await call('POST', `/sales/invoices/${id}/payments/${paymentId}/email`, { contactIds: [secondContactId] })).status, 200);
    assert.equal(outbox.at(-1)!.to, 'sameer@client.test');

    const edit = (amount: string) =>
      call('PUT', `/sales/invoices/${id}/payments/${paymentId}`, { amount, paidOn: '2099-01-12', mode: 'Cash', reference: 'R1', note: '' });
    assert.equal((await edit('1000.01')).status, 400);
    const edited = await edit('1000');
    assert.equal(edited.status, 200);
    assert.equal(edited.body.state, 'paid');
    assert.equal(edited.body.payments[0].mode, 'Cash');
    await call('PUT', '/finance/sales-settings', { paymentReceiptEmail: 'no' });
    setTransport(null);
  });
});

describe('3 and 4. numbering and defaults', () => {
  it('writes a financial year token with padding and never repeats a number', async () => {
    const saved = await call('PUT', '/finance/sales-settings', {
      invoice: { prefix: 'INV/{FY}/', padding: 3, nextNumber: 500, dueDays: '10', terms: 'Pay promptly', note: 'Thank you' },
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const march = await get('invoices', await make('invoices', '1', { issueDate: '2099-03-31' }));
    assert.equal(march.number, 'INV/2098-99/500');
    const april = await get('invoices', await make('invoices', '1', { issueDate: '2099-04-01' }));
    assert.equal(april.number, 'INV/2099-00/501');
    // Dated today in the same financial year as one that exists: refused up front.
    await query(`UPDATE documents SET prefix = 'DUP-' WHERE full_number = 'INV/2098-99/500'`);
    await call('PUT', '/finance/sales-settings', { invoice: { prefix: 'DUP-', nextNumber: 900 } });
    assert.equal((await call('PUT', '/finance/sales-settings', { invoice: { nextNumber: 500 } })).status, 409);
    // The counter moved onto a taken number is stepped over when the document is made.
    await query(`UPDATE document_counters SET next_number = 500 WHERE kind = 'invoice'`);
    assert.equal((await get('invoices', await make('invoices'))).number, 'DUP-501');

    const lookups = (await call('GET', '/finance/lookups')).body;
    assert.equal(lookups.defaults.invoice.dueDays, 10);
    const expense = (await call('POST', '/expenses', { categoryId, amount: '50', currencyId, spentOn: '2099-01-01', billable: true, customerId })).body.id;
    const billed = await call('POST', `/expenses/${expense}/invoice`);
    const invoice = await get('invoices', billed.body.invoiceId);
    assert.equal(invoice.terms, 'Pay promptly');
    assert.equal(invoice.notes, 'Thank you');
    assert.equal(Date.parse(invoice.dueDate) - Date.parse(invoice.issueDate), 10 * 86_400_000);
    await call('PUT', '/finance/sales-settings', { invoice: { prefix: 'INV-', padding: 6, dueDays: '', terms: '', note: '' } });
  });
});

describe('5, 15, 16 and 19. what is printed', () => {
  it('writes amounts in words', () => {
    assert.equal(amountInWords('12345678.50', 'INR'), 'Rupees One Crore Twenty Three Lakh Forty Five Thousand Six Hundred Seventy Eight and Fifty Paise Only');
    assert.equal(amountInWords('100000.00', 'INR'), 'Rupees One Lakh Only');
    assert.equal(amountInWords('1000005.07', 'USD'), 'USD One Million Five and 07/100 Only');
    assert.equal(amountInWords('0.00', 'INR'), 'Rupees Zero Only');
  });

  it('carries HSN, signature, payment details, addresses and proposal wording, but not the internal note', async () => {
    assert.equal((await upload('/settings/signature', 'x.png', Buffer.from('<svg></svg>'))).statusCode, 400);
    assert.equal((await upload('/settings/signature', 'sign.png', PNG)).statusCode, 200);
    const mode = (await one<{ id: number }>("SELECT id FROM payment_modes WHERE name = 'Bank transfer'"))!.id;
    assert.equal((await call('PATCH', `/finance/modes/${mode}`, { description: 'Account 123, IFSC TEST0001', onInvoice: true })).status, 200);

    const id = await make('invoices', '118000', {
      lines: [line('118000', { hsn: '998513' })],
      billingAddress: 'Billing office, Mumbai',
      shippingAddress: 'Site, Nashik',
      internalNote: 'SECRET margin note',
    });
    await send('invoices', id);
    const invoice = await get('invoices', id);
    assert.equal(invoice.lines[0].hsn, '998513');
    assert.equal(invoice.clientAddress, 'Billing office, Mumbai');
    assert.equal(invoice.shipTo, 'Site, Nashik');
    assert.match(invoice.amountInWords, /One Lakh Eighteen Thousand/);
    assert.match(invoice.authorisedSignature, /^data:image\/png;base64,/);
    assert.equal(invoice.paymentInstructions[0].name, 'Bank transfer');
    const pdf = await app.inject({ method: 'GET', url: `/api/sales/invoices/${id}/pdf`, headers: { cookie } });
    assert.equal(pdf.rawPayload.subarray(0, 4).toString(), '%PDF');

    const link = (await call('POST', `/access/documents/${id}/link`)).body.path.split('/').pop();
    const outside = await call('GET', `/public/documents/${link}`, undefined, false);
    assert.ok(!JSON.stringify(outside.body).includes('SECRET'));
    assert.equal(outside.body.salesPersonId, undefined);

    const proposal = await make('proposals', '5000', { subject: 'Staffing', body: 'Dear {{customer}}, our price is {{value}}. {{unknown}}' });
    assert.equal((await get('proposals', proposal)).body, 'Dear Client Co, our price is INR 5,000.00. {{unknown}}');
  });
});

describe('7. copying', () => {
  it('copies documents, a lead proposal, a contract and an expense', async () => {
    const invoice = await sentInvoice('75');
    const copy = await call('POST', `/sales/invoices/${invoice}/copy`);
    assert.equal(copy.status, 201, JSON.stringify(copy.body));
    const made = await get('invoices', copy.body.id);
    assert.equal(made.status, 'draft');
    assert.equal(made.total, '75.00');
    assert.equal(made.linked.length, 0);

    const lead = (await call('POST', '/leads', { name: 'Lead Person' })).body.id;
    const proposal = (await call('POST', '/sales/proposals', { leadId: lead, currencyId, issueDate: '2099-01-01', lines: [line('9')] })).body.id;
    const again = await call('POST', `/sales/proposals/${proposal}/copy`);
    assert.equal((await get('proposals', again.body.id)).leadId, lead);

    const expense = (await call('POST', '/expenses', { categoryId, amount: '20', currencyId, spentOn: '2020-01-01', title: 'Taxi', paymentMode: 'UPI' })).body.id;
    const copied = await call('POST', `/expenses/${expense}/copy`);
    assert.equal(copied.status, 201);
    const row = (await call('GET', '/expenses?search=Taxi')).body.items.find((item: { id: number }) => item.id === copied.body.id);
    assert.equal(row.paymentMode, 'UPI');
  });
});

describe('8. contracts', () => {
  it('merges fields, prints, emails, reminds and records a paper signature', async () => {
    const created = await call('POST', '/contracts', {
      subject: 'Supply of staff',
      customerId,
      currencyId,
      value: '250000',
      startDate: '2099-01-01',
      endDate: '2099-12-31',
      content: 'Between us and {{customer}} for {{value}} until {{endDate}}.',
    });
    const id = created.body.id;
    assert.equal((await call('GET', `/contracts/${id}`)).body.content, 'Between us and Client Co for INR 2,50,000.00 until 31-12-2099.');
    const pdf = await app.inject({ method: 'GET', url: `/api/contracts/${id}/pdf`, headers: { cookie } });
    assert.equal(pdf.rawPayload.subarray(0, 4).toString(), '%PDF');

    setTransport(async () => {
      throw new Error('mail server down');
    });
    assert.equal((await call('POST', `/contracts/${id}/email`, {})).status, 502);
    assert.equal((await call('GET', `/contracts/${id}`)).body.status, 'draft');
    mailOn();
    outbox.length = 0;
    assert.equal((await call('POST', `/contracts/${id}/email`, {})).status, 200);
    const token = outbox[0].body.match(/\/sign\/([A-Za-z0-9_-]{43})/)![1];
    assert.equal((await call('GET', `/public/contracts/${token}`, undefined, false)).status, 200);
    assert.equal((await query("SELECT 1 FROM email_queue WHERE body LIKE '%/sign/%'")).length, 0);
    setTransport(null);

    assert.equal((await call('POST', `/contracts/${id}/remind`)).status, 200);
    await call('PUT', '/finance/sales-settings', { contractSignReminderDays: '3', contractExpiryReminderDays: '30' });
    const later = (await one<{ day: string }>('SELECT (company_today() + 7)::text AS day'))!.day;
    await salesReminders(later);
    await salesReminders(later);
    assert.equal((await query("SELECT 1 FROM email_queue WHERE dedupe_key LIKE 'unsigned:%'")).length, 1);

    const paper = await call('POST', `/contracts/${id}/signed-on-paper`, { name: 'Priya Sharma', signedOn: '2020-05-05' });
    assert.equal(paper.status, 200, JSON.stringify(paper.body));
    assert.equal(paper.body.status, 'signed');
    assert.equal(paper.body.signedOnPaper, true);
    assert.equal((await call('POST', `/contracts/${id}/signed-on-paper`, { name: 'Again', signedOn: '2020-05-05' })).status, 409);
    await salesReminders('2099-12-15');
    assert.equal((await query("SELECT 1 FROM email_queue WHERE dedupe_key LIKE 'contract-end:%'")).length, 1);

    const copy = await call('POST', `/contracts/${id}/copy`);
    assert.equal((await call('GET', `/contracts/${copy.body.id}`)).body.status, 'draft');
  });
});

describe('9. reminders to clients', () => {
  it('queues due-soon and proposal reminders once, and one on demand', async () => {
    await call('PUT', '/finance/sales-settings', { invoiceDueSoonDays: '5', proposalReminderDays: '5' });
    const invoice = await sentInvoice('10', { issueDate: '2098-06-01', dueDate: '2098-06-20' });
    const proposal = await make('proposals', '10', { issueDate: '2098-06-01', dueDate: '2098-06-19' });
    await send('proposals', proposal);
    await salesReminders('2098-06-17');
    await salesReminders('2098-06-18');
    const count = async (key: string) => (await query('SELECT 1 FROM email_queue WHERE dedupe_key = $1', [key])).length;
    assert.equal(await count(`duesoon:${invoice}:2098-06-20`), 1);
    assert.equal(await count(`proposal:${proposal}:2098-06-19`), 1);
    const now = await call('POST', `/sales/invoices/${invoice}/remind`);
    assert.equal(now.status, 200);
    assert.equal(now.body.held, true);
    await call('POST', `/sales/invoices/${invoice}/payments`, { amount: '10', paidOn: '2098-06-18', mode: 'Cash' });
    assert.equal((await call('POST', `/sales/invoices/${invoice}/remind`)).status, 409);
  });
});

describe('10. statements', () => {
  it('carries an opening balance into a date range, as a PDF and by email', async () => {
    const other = (await call('POST', '/customers', { company: 'Statement Co' })).body.id;
    await query(`INSERT INTO contacts (customer_id, first_name, email, is_primary) VALUES ($1, 'Stu', 'stu@client.test', true)`, [other]);
    const old = await sentInvoice('300', { customerId: other, issueDate: '2090-01-01' });
    await call('POST', `/sales/invoices/${old}/payments`, { amount: '100', paidOn: '2090-02-01', mode: 'Cash' });
    await sentInvoice('50', { customerId: other, issueDate: '2090-06-01' });
    await sentInvoice('999', { customerId: other, issueDate: '2091-01-01' });
    const range = `customer=${other}&from=2090-03-01&to=2090-12-31`;
    const statement = (await call('GET', `/sales/statement?${range}`)).body;
    assert.deepEqual(
      statement.rows.map((row: { detail: string; balance: string }) => [row.detail.split(' ')[0], row.balance]),
      [['Opening', '200.00'], ['Invoice', '250.00']],
    );
    const pdf = await app.inject({ method: 'GET', url: `/api/sales/statement/pdf?${range}`, headers: { cookie } });
    assert.equal(pdf.rawPayload.subarray(0, 4).toString(), '%PDF');
    mailOn();
    outbox.length = 0;
    assert.equal((await call('POST', '/sales/statement/email', { customer: other, from: '2090-03-01' })).status, 200);
    assert.equal(outbox[0].attachments![0].filename, 'statement.pdf');
    setTransport(null);
  });
});

describe('11. repeating invoices sent automatically', () => {
  it('issues and emails the copy', async () => {
    const id = await sentInvoice('40', { issueDate: '2097-01-01' });
    assert.equal((await call('PUT', `/recurring/invoices/${id}`, { every: 1, unit: 'month', autoSend: true })).status, 200);
    mailOn();
    outbox.length = 0;
    await repeatInvoices('2097-02-01');
    const copy = (await one<{ id: number; status: string }>('SELECT id, status FROM documents WHERE repeated_from = $1', [id]))!;
    assert.equal(copy.status, 'sent');
    assert.equal(outbox.length, 1);
    setTransport(null);
  });
});

describe('12, 13 and 14. lists, exports and sales person', () => {
  it('totals and filters the lists, exports them and reports by sales person', async () => {
    const buyer = (await call('POST', '/customers', { company: '=Filter, Co' })).body.id;
    const first = await sentInvoice('200', { customerId: buyer, issueDate: '2020-01-01', dueDate: '2020-01-15', salesPersonId: sellerId });
    await sentInvoice('100', { customerId: buyer, issueDate: '2099-05-01' });
    await call('POST', `/sales/invoices/${first}/payments`, { amount: '50', paidOn: '2020-01-02', mode: 'Cash', reference: 'FIND-ME' });

    const list = (await call('GET', `/sales/invoices?customer=${buyer}`)).body;
    assert.deepEqual(list.totals, [{ currency: 'INR', outstanding: '250.00', overdue: '150.00', paid: '50.00' }]);
    assert.equal((await call('GET', `/sales/invoices?customer=${buyer}&from=2099-01-01`)).body.total, 1);
    assert.equal((await call('GET', `/sales/invoices?salesPerson=${sellerId}&customer=${buyer}`)).body.total, 1);
    assert.equal((await call('GET', '/sales/payments?search=find-me')).body.total, 1);
    assert.equal((await call('GET', `/sales/payments?customer=${buyer}&from=2021-01-01`)).body.total, 0);

    const invoices = await call('GET', `/sales/invoices/export?customer=${buyer}`);
    assert.match(String(invoices.headers['content-type']), /text\/csv/);
    assert.match(invoices.body as string, /"'=Filter, Co"/);
    assert.equal((invoices.body as string).split('\r\n').length, 3);
    assert.match((await call('GET', '/sales/payments/export?search=FIND-ME')).body as string, /FIND-ME/);
    assert.match((await call('GET', '/expenses/export?search=Taxi')).body as string, /Taxi/);

    const report = (await call('GET', `/reports/sales-by-salesperson?from=2020-01-01&to=2020-12-31&staff=${sellerId}&currency=INR`)).body;
    assert.deepEqual(report.rows.map((row: { person: string; total: string }) => [row.person, row.total]), [['Sela Seller', '200.00']]);

    // Sales person and note stay open on a document that can no longer be edited.
    const details = await call('PUT', `/sales/invoices/${first}/details`, { salesPersonId: adminId, internalNote: 'chase' });
    assert.equal(details.status, 200, JSON.stringify(details.body));
    assert.equal(details.body.salesPersonId, adminId);
  });
});

describe('17. reports', () => {
  it('runs every sales and money report, with filters', async () => {
    const list = (await call('GET', '/reports')).body as { key: string; filters: { currency: boolean; staff: boolean; status: string[] } }[];
    for (const key of ['credit-notes', 'sales-by-customer-group', 'expense-detail', 'estimate-list', 'proposal-list', 'leads-by-staff', 'sales-by-month', 'invoice-register', 'sales-by-customer']) {
      const { filters } = list.find((item) => item.key === key)!;
      const query_ = new URLSearchParams({ from: '2000-01-01', to: '2100-01-01' });
      if (filters.currency) query_.set('currency', 'INR');
      if (filters.staff) query_.set('staff', String(adminId));
      if (filters.status.length) query_.set('status', filters.status[0]);
      const response = await call('GET', `/reports/${key}?${query_}`);
      assert.equal(response.status, 200, `${key}: ${JSON.stringify(response.body)}`);
    }
    assert.equal((await call('GET', '/reports/leads-by-staff?from=2000-01-01&to=2100-01-01&currency=INR')).status, 400);
    assert.equal((await call('GET', '/reports/choices')).body.currencies[0], 'INR');
  });
});

describe('18. several expenses on one invoice', () => {
  it('bills them once and carries receipts', async () => {
    const add = async (amount: string, extra: object = {}) =>
      (await call('POST', '/expenses', { categoryId, amount, currencyId, spentOn: '2099-01-01', billable: true, customerId, ...extra })).body.id as number;
    const first = await add('10', { title: 'Visa fee' });
    const second = await add('15');
    assert.equal((await upload(`/expenses/${first}/receipt`, 'receipt.pdf', Buffer.from('%PDF-1.4 receipt'))).statusCode, 200);
    const unbillable = (await call('POST', '/expenses', { categoryId, amount: '1', currencyId, spentOn: '2099-01-01' })).body.id;
    assert.equal((await call('POST', '/expenses/invoice', { ids: [first, unbillable] })).status, 409);
    const made = await call('POST', '/expenses/invoice', { ids: [first, second] });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const invoice = await get('invoices', made.body.invoiceId);
    assert.equal(invoice.total, '25.00');
    assert.equal(invoice.lines[0].name, 'Visa fee');
    const files = (await call('GET', `/sales/invoices/${made.body.invoiceId}/attachments`)).body;
    assert.equal(files.length, 1);
    assert.equal(files[0].shared, false);
    assert.equal((await call('POST', '/expenses/invoice', { ids: [first] })).status, 409);
  });
});

describe('20. estimate requests', () => {
  it('takes a safe file, acknowledges, and becomes a draft', async () => {
    await call('POST', '/access/forms', { name: 'Get a price', kind: 'estimate', assignedTo: adminId });
    const { token } = (await one<{ token: string }>("SELECT token FROM web_forms WHERE kind = 'estimate'"))!;
    const fields = { name: 'Ravi', email: 'ravi@example.test', subject: 'Two testers', message: 'Need two testers' };
    assert.equal((await upload(`/public/forms/${token}`, 'run.exe', Buffer.from('MZ'), fields, false)).statusCode, 400);
    assert.equal((await upload(`/public/forms/${token}`, 'big.pdf', Buffer.alloc(6 * 1024 * 1024), fields, false)).statusCode, 413);
    const ok = await upload(`/public/forms/${token}`, 'needs.pdf', Buffer.from('%PDF needs'), fields, false);
    assert.equal(ok.statusCode, 201, ok.body);
    const [request] = (await call('GET', '/estimate-requests')).body.items;
    assert.equal(request.fileName, 'needs.pdf');
    assert.equal((await query("SELECT 1 FROM email_queue WHERE template = 'estimate_request_received' AND recipient = 'ravi@example.test'")).length, 1);
    const file = await app.inject({ method: 'GET', url: `/api/estimate-requests/${request.id}/file`, headers: { cookie } });
    assert.equal(file.headers['content-type'], 'application/octet-stream');
    assert.match(String(file.headers['content-disposition']), /^attachment/);
    assert.equal((await call('GET', `/estimate-requests/${request.id}/file`, undefined, false)).status, 401);

    assert.equal((await call('POST', `/estimate-requests/${request.id}/document`, { to: 'estimate' })).status, 400);
    const made = await call('POST', `/estimate-requests/${request.id}/document`, { to: 'proposal' });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const proposal = await get('proposals', made.body.id);
    assert.ok(proposal.leadId);
    assert.match(proposal.internalNote, /Need two testers/);
    assert.equal((await call('POST', `/estimate-requests/${request.id}/document`, { to: 'proposal' })).status, 409);
    assert.equal((await call('DELETE', `/estimate-requests/${request.id}`)).status, 200);
  });
});

describe('21. project links and weekly subscriptions', () => {
  it('links by hand to a project of the same customer only', async () => {
    const project = (await call('POST', '/projects', { name: 'Rollout', customerId })).body.id;
    const stranger = (await call('POST', '/customers', { company: 'Other' })).body.id;
    const elsewhere = (await call('POST', '/projects', { name: 'Not theirs', customerId: stranger })).body.id;
    const id = await sentInvoice('5');
    assert.equal((await call('PUT', `/sales/invoices/${id}/details`, { projectId: elsewhere })).status, 400);
    const linked = await call('PUT', `/sales/invoices/${id}/details`, { projectId: project });
    assert.equal(linked.body.project, 'Rollout');
    assert.equal((await call('PUT', `/sales/invoices/${id}/details`, { projectId: null })).body.projectId, null);
  });

  it('bills a subscription weekly with several lines', async () => {
    const made = await call('POST', '/subscriptions', {
      name: 'Weekly cover',
      customerId,
      currencyId,
      intervalMonths: 1,
      intervalUnit: 'week',
      startDate: '2095-01-01',
      lines: [
        { name: 'Guard', description: 'Night shift', quantity: '2', unit: 'week', rate: '100' },
        { name: 'Supervision', quantity: '1', rate: '50' },
      ],
    });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    await runSubscriptions('2095-01-01');
    await runSubscriptions('2095-01-07');
    await runSubscriptions('2095-01-08');
    const row = (await call('GET', '/subscriptions')).body.find((item: { id: number }) => item.id === made.body.id);
    assert.equal(row.periodsBilled, 2);
    assert.equal(row.nextDate, '2095-01-15');
    assert.equal(row.invoices.length, 2);
  });
});
