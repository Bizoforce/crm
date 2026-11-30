// Reminders to clients about what is due or running out: on a timer, and "send reminder now".
// They are queued, so they never carry a private link.
import { companyProfile, companyToday, formatDate } from '../lib/company.js';
import { one, query } from '../lib/db.js';
import { HttpError } from '../lib/http.js';
import { companyName, mailConnected, portalUrl, queueEmail } from '../lib/mail.js';
import { settingValues } from '../lib/sales-settings.js';
import { grouped } from '../lib/words.js';

const BALANCE = `(d.total - COALESCE((SELECT sum(p.amount) FROM payments p WHERE p.invoice_id = d.id), 0)
  - COALESCE((SELECT sum(a.amount) FROM credit_applications a WHERE a.invoice_id = d.id), 0))`;

/** The customer's primary contact, or for a proposal to a lead, the lead. */
const DOCUMENT = `SELECT d.id, d.kind, d.status, d.full_number AS number, d.due_date AS "dueDate", c.code AS currency, d.total::text AS total,
    ${BALANCE}::numeric(15,2)::text AS balance, COALESCE(k.email, l.email, '') AS email, COALESCE(k.first_name, l.name, '') AS name
  FROM documents d JOIN currencies c ON c.id = d.currency_id
  LEFT JOIN contacts k ON k.customer_id = d.customer_id AND k.is_primary AND k.active
  LEFT JOIN leads l ON l.id = d.lead_id`;

interface Row {
  id: number;
  kind: 'invoice' | 'estimate' | 'proposal' | 'credit_note';
  status: string;
  number: string;
  dueDate: string | null;
  currency: string;
  total: string;
  balance: string;
  email: string;
  name: string;
}

async function queueFor(row: Row, template: string, dedupeKey: string | null) {
  const { dateFormat } = await companyProfile();
  const money = (value: string) => `${row.currency} ${grouped(value, row.currency)}`;
  return queueEmail(
    template,
    row.email,
    {
      name: row.name,
      company: await companyName(),
      kind: row.kind === 'invoice' ? 'Invoice' : row.kind === 'estimate' ? 'Estimate' : 'Proposal',
      number: row.number,
      total: money(row.total),
      balance: money(row.balance),
      dueDate: formatDate(row.dueDate, dateFormat),
      portalUrl: portalUrl(),
    },
    dedupeKey,
  );
}

const refused = () => new HttpError(409, 'Nothing was queued: the email template is switched off, or the contact has asked not to be reminded');

/** One reminder, now, about an unpaid invoice or an unanswered quote. */
export async function remindDocument(documentId: number) {
  const row = (await one<Row>(`${DOCUMENT} WHERE d.id = $1`, [documentId]))!;
  const invoice = row.kind === 'invoice';
  if (row.status !== 'sent' || row.kind === 'credit_note' || (invoice && Number(row.balance) <= 0)) {
    throw new HttpError(409, 'Reminders are for unpaid invoices and unanswered quotes that have been sent');
  }
  const today = await companyToday();
  if (!invoice && row.dueDate && row.dueDate < today) throw new HttpError(409, 'This offer has expired. Change its date first.');
  if (!row.email) throw new HttpError(409, 'There is nobody with an email address to remind');
  // This is a reminder whichever wording is used, so that choice applies.
  if (await one(`SELECT 1 FROM contacts WHERE lower(email) = lower($1) AND email_opt_out ? 'reminders'`, [row.email])) throw refused();
  const template = !row.dueDate
    ? 'document'
    : invoice
      ? row.dueDate < today ? 'invoice_overdue' : 'invoice_due_soon'
      : `${row.kind}_expiring`;
  if (!(await queueFor(row, template, null))) throw refused();
  return { recipient: row.email, held: !mailConnected() };
}

const CONTRACT = `SELECT x.id, x.subject, x.end_date AS "endDate", x.status, k.email, k.first_name AS name
  FROM contracts x JOIN contacts k ON k.customer_id = x.customer_id AND k.is_primary AND k.active`;

interface ContractRow {
  id: number;
  subject: string;
  endDate: string | null;
  status: string;
  email: string;
  name: string;
}

async function queueContract(row: ContractRow, template: 'contract_expiring' | 'contract_unsigned', dedupeKey: string | null) {
  const { dateFormat } = await companyProfile();
  return queueEmail(
    template,
    row.email,
    { name: row.name, company: await companyName(), subject: row.subject, endDate: formatDate(row.endDate, dateFormat), portalUrl: portalUrl() },
    dedupeKey,
  );
}

export async function remindContract(contractId: number) {
  const row = await one<ContractRow>(`${CONTRACT} WHERE x.id = $1`, [contractId]);
  if (!row?.email) throw new HttpError(409, 'There is nobody with an email address to remind');
  const template = row.status === 'sent' ? 'contract_unsigned' : row.status === 'signed' && row.endDate ? 'contract_expiring' : null;
  if (!template) throw new HttpError(409, 'Reminders are for contracts awaiting a signature, or signed ones with an end date');
  if (!(await queueContract(row, template, null))) throw refused();
  return { recipient: row.email, held: !mailConnected() };
}

/** Run on the timer. Each reminder is queued once; a setting of 0 or none switches it off. */
export async function salesReminders(asOf: string) {
  const settings = await settingValues([
    'invoiceDueSoonDays',
    'proposalReminderDays',
    'contractExpiryReminderDays',
    'contractSignReminderDays',
  ]);
  const days = (key: string) => Number(settings[key] ?? 0) || 0;

  if (days('invoiceDueSoonDays') > 0) {
    const rows = await query<Row>(
      `${DOCUMENT} WHERE d.kind = 'invoice' AND d.status = 'sent' AND NOT d.no_reminders AND ${BALANCE} > 0
         AND d.due_date BETWEEN $1::date AND $1::date + $2::int`,
      [asOf, days('invoiceDueSoonDays')],
    );
    for (const row of rows) await queueFor(row, 'invoice_due_soon', `duesoon:${row.id}:${row.dueDate}`);
  }
  if (days('proposalReminderDays') > 0) {
    const rows = await query<Row>(
      `${DOCUMENT} WHERE d.kind = 'proposal' AND d.status = 'sent' AND d.due_date BETWEEN $1::date AND $1::date + $2::int`,
      [asOf, days('proposalReminderDays')],
    );
    for (const row of rows) await queueFor(row, 'proposal_expiring', `proposal:${row.id}:${row.dueDate}`);
  }
  if (days('contractExpiryReminderDays') > 0) {
    const rows = await query<ContractRow>(`${CONTRACT} WHERE x.status = 'signed' AND x.end_date BETWEEN $1::date AND $1::date + $2::int`, [
      asOf,
      days('contractExpiryReminderDays'),
    ]);
    for (const row of rows) await queueContract(row, 'contract_expiring', `contract-end:${row.id}:${row.endDate}`);
  }
  const every = days('contractSignReminderDays');
  if (every > 0) {
    const rows = await query<ContractRow & { period: number; sentOn: string }>(
      `SELECT x.id, x.subject, x.end_date AS "endDate", x.status, k.email, k.first_name AS name,
         ($1::date - company_date(x.sent_at)) / $2::int AS period, company_date(x.sent_at) AS "sentOn"
       FROM contracts x JOIN contacts k ON k.customer_id = x.customer_id AND k.is_primary AND k.active
       WHERE x.status = 'sent' AND x.sent_at IS NOT NULL AND $1::date - company_date(x.sent_at) >= $2::int
         AND (x.end_date IS NULL OR x.end_date >= $1::date)`,
      [asOf, every],
    );
    for (const row of rows) await queueContract(row, 'contract_unsigned', `unsigned:${row.id}:${row.sentOn}:${row.period}`);
  }
}
