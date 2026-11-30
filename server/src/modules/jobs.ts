// Scheduled work. Every job can be run twice without doing anything twice.
import { companyName, deliverQueued, portalUrl, queueEmail } from '../lib/mail.js';
import { one, query, transaction } from '../lib/db.js';
import { notify } from '../lib/notify.js';
import { companyProfile, companyToday, formatDate } from '../lib/company.js';
import { runSubscriptions } from './subscriptions.js';
import { repeatExpenses, repeatInvoices } from './recurring.js';
import { sendScheduled } from './sales.js';
import { salesReminders } from './sales-reminders.js';
import { checkPendingPayments } from './online-payments.js';
import { checkInbox } from './inbox.js';
import { smsOverdue } from './sms.js';
import { REMINDER_HREF } from './reminders.js';
import { webOrigin } from '../lib/tenant.js';

/** A numeric setting; 0 or unset means the automation is off. */
const days = async (key: string) => Number((await one<{ value: string }>('SELECT value FROM settings WHERE key = $1', [key]))?.value ?? 0) || 0;

const BALANCE = `(d.total - COALESCE((SELECT sum(p.amount) FROM payments p WHERE p.invoice_id = d.id), 0)
  - COALESCE((SELECT sum(a.amount) FROM credit_applications a WHERE a.invoice_id = d.id), 0))`;
const PRIMARY = 'JOIN contacts k ON k.customer_id = d.customer_id AND k.is_primary AND k.active';

interface Due {
  id: number;
  number: string;
  email: string;
  name: string;
  money: string;
  dueDate: string;
  createdBy: number | null;
  period: number;
  noReminders?: boolean;
}

/** Tells the owner about overdue invoices, and emails the customer every N days if enabled. */
async function overdueInvoices(asOf: string) {
  const every = await days('overdueReminderDays');
  const rows = await query<Due>(
    `SELECT d.id, d.full_number AS number, k.email, k.first_name AS name,
       c.code || ' ' || ${BALANCE}::numeric(15,2) AS money, d.due_date AS "dueDate", d.created_by AS "createdBy", d.no_reminders AS "noReminders",
       CASE WHEN $2 > 0 THEN ($1::date - d.due_date) / $2 ELSE 0 END AS period
     FROM documents d ${PRIMARY} JOIN currencies c ON c.id = d.currency_id
     WHERE d.kind = 'invoice' AND d.status = 'sent' AND d.due_date < $1::date AND ${BALANCE} > 0`,
    [asOf, every],
  );
  const company = await companyName();
  const { dateFormat } = await companyProfile();
  for (const row of rows) {
    await notify([row.createdBy], `Invoice ${row.number} is overdue`, `/sales/invoices/${row.id}`, { dedupeKey: `overdue:${row.id}` });
    // The first email goes once N days have passed, then once per further N days.
    if (every > 0 && row.period >= 1 && !row.noReminders) {
      await queueEmail(
        'invoice_overdue',
        row.email,
        { name: row.name, company, number: row.number, balance: row.money, dueDate: formatDate(row.dueDate, dateFormat), portalUrl: portalUrl() },
        `overdue:${row.id}:${row.period}`,
      );
    }
  }
}

async function expiringEstimates(asOf: string) {
  const before = await days('estimateReminderDays');
  if (before <= 0) return;
  const rows = await query<Due>(
    `SELECT d.id, d.full_number AS number, k.email, k.first_name AS name,
       c.code || ' ' || d.total AS money, d.due_date AS "dueDate"
     FROM documents d ${PRIMARY} JOIN currencies c ON c.id = d.currency_id
     WHERE d.kind = 'estimate' AND d.status = 'sent' AND d.due_date BETWEEN $1::date AND $1::date + $2::int`,
    [asOf, before],
  );
  const company = await companyName();
  const { dateFormat } = await companyProfile();
  for (const row of rows) {
    await queueEmail(
      'estimate_expiring',
      row.email,
      { name: row.name, company, number: row.number, total: row.money, dueDate: formatDate(row.dueDate, dateFormat), portalUrl: portalUrl() },
      `expiring:${row.id}`,
    );
  }
}

async function dueWork(asOf: string) {
  const { dateFormat } = await companyProfile();
  const tasks = await query<{ id: number; title: string; staffId: number; dueDate: string }>(
    `SELECT t.id, t.title, a.staff_id AS "staffId", t.due_date AS "dueDate" FROM tasks t JOIN task_assignees a ON a.task_id = t.id
     WHERE t.status <> 'complete' AND t.due_date BETWEEN $1::date AND $1::date + 1`,
    [asOf],
  );
  for (const task of tasks) {
    await notify([task.staffId], `Task due ${formatDate(task.dueDate, dateFormat)}: ${task.title}`, `/tasks/${task.id}`, { dedupeKey: `due:${task.id}:${task.dueDate}` });
  }
  const contracts = await query<{ id: number; subject: string; createdBy: number | null; endDate: string }>(
    `SELECT id, subject, created_by AS "createdBy", end_date AS "endDate" FROM contracts
     WHERE status = 'signed' AND end_date BETWEEN $1::date AND $1::date + 30`,
    [asOf],
  );
  for (const contract of contracts) {
    await notify([contract.createdBy], `Contract "${contract.subject}" ends ${formatDate(contract.endDate, dateFormat)}`, `/contracts/${contract.id}`, {
      dedupeKey: `ending:${contract.id}:${contract.endDate}`,
    });
  }
}

/**
 * Tells the owner and the administrators that a purchase order is about to end: once at each of
 * the chosen number of days before, and once on the day. A day when the jobs did not run is caught up.
 */
async function expiringOrders(asOf: string) {
  const setting = (await one<{ value: string }>(`SELECT value FROM settings WHERE key = 'poReminderDays'`))?.value ?? '30,15,7';
  if (setting === '') return;
  const steps = [0, ...setting.split(',').map(Number)].sort((a, b) => a - b);
  const orders = await query<{ id: number; number: string; party: string; endDate: string; left: number; ownerId: number | null }>(
    `SELECT o.id, o.number, COALESCE(k.company, v.name) AS party, o.end_date AS "endDate", o.end_date - $1::date AS left, o.owner_id AS "ownerId"
     FROM purchase_orders o LEFT JOIN customers k ON k.id = o.customer_id LEFT JOIN vendors v ON v.id = o.vendor_id
     WHERE o.status = 'open' AND o.end_date BETWEEN $1::date - 30 AND $1::date + $2::int`,
    [asOf, steps.at(-1)],
  );
  if (orders.length === 0) return;
  const { dateFormat } = await companyProfile();
  // An owner who may not see purchase orders is not told about one.
  const people = await query<{ id: number; email: string; name: string; isAdmin: boolean; sees: boolean }>(
    `SELECT s.id, s.email, s.first_name AS name, s.is_admin AS "isAdmin",
       COALESCE(COALESCE(s.permissions, r.permissions) -> 'purchase_orders' ? 'view', false) AS sees
     FROM staff s LEFT JOIN roles r ON r.id = s.role_id WHERE s.active`,
  );
  for (const order of orders) {
    const step = steps.find((days) => order.left <= days)!;
    const key = `po:${order.id}:${order.endDate}:${step}`;
    const text = `Purchase order ${order.number} (${order.party}) ${order.left < 0 ? 'ended' : 'ends'} ${formatDate(order.endDate, dateFormat)}`;
    const told = people.filter((person) => person.isAdmin || (person.id === order.ownerId && person.sees));
    await notify(told.map((person) => person.id), text, '/purchase-orders', { dedupeKey: key });
    for (const person of told) {
      await queueEmail('staff_reminder', person.email, { name: person.name, text, url: `${webOrigin()}/purchase-orders` }, `${key}:${person.id}`);
    }
  }
}

async function reminders() {
  const due = await query<{ id: number; text: string; staffId: number; email: string; name: string; href: string }>(
    `SELECT r.id, r.text, r.staff_id AS "staffId", s.email, s.first_name AS name,
       ${REMINDER_HREF} AS href
     FROM reminders r JOIN staff s ON s.id = r.staff_id AND s.active WHERE r.dismissed_at IS NULL AND r.remind_at <= now()`,
  );
  for (const item of due) {
    await notify([item.staffId], `Reminder: ${item.text}`, item.href, { dedupeKey: `reminder:${item.id}` });
    await queueEmail('staff_reminder', item.email, { name: item.name, text: item.text, url: `${webOrigin()}${item.href}` }, `reminder:${item.id}`);
  }
}

/** Closes tickets that were answered and then heard nothing for N days. */
async function closeQuietTickets() {
  const after = await days('ticketAutoCloseDays');
  if (after <= 0) return;
  await query(
    `UPDATE tickets SET status_id = (SELECT id FROM ticket_statuses WHERE role = 'closed'), updated_at = now()
     WHERE status_id = (SELECT id FROM ticket_statuses WHERE role = 'answered') AND last_reply_at < now() - make_interval(days => $1)`,
    [after],
  );
}

const STEP = `make_interval(
  days => CASE t.repeat_unit WHEN 'day' THEN 1 WHEN 'week' THEN 7 ELSE 0 END * t.repeat_every * (t.repeat_count + 1),
  months => CASE t.repeat_unit WHEN 'month' THEN 1 WHEN 'year' THEN 12 ELSE 0 END * t.repeat_every * (t.repeat_count + 1))`;
const NEXT = `(t.repeat_anchor + ${STEP})::date`;

/** Makes at most one new copy per repeating task per run. */
async function repeatTasks(asOf: string) {
  const ids = await query<{ id: number }>(`SELECT t.id FROM tasks t WHERE t.repeat_every IS NOT NULL AND ${NEXT} <= $1`, [asOf]);
  for (const { id } of ids) {
    await transaction(async (client) => {
      const row = (
        await client.query(`SELECT ${NEXT} AS next, t.due_date - t.start_date AS length, t.start_date FROM tasks t
          WHERE t.id = $1 AND t.repeat_every IS NOT NULL AND ${NEXT} <= $2 FOR UPDATE SKIP LOCKED`, [id, asOf])
      ).rows[0];
      if (!row) return;
      const start = row.start_date ? row.next : null;
      const copy = (
        await client.query(
          `INSERT INTO tasks (title, description, priority, project_id, customer_id, lead_id, created_by, billable, hourly_rate, custom, start_date, due_date)
           SELECT title, description, priority, project_id, customer_id, lead_id, created_by, billable, hourly_rate, custom, $2::date, $3::date + $4::int
           FROM tasks WHERE id = $1 RETURNING id`,
          [id, start, row.next, start ? (row.length ?? 0) : 0],
        )
      ).rows[0].id;
      await client.query('INSERT INTO task_assignees SELECT $2, staff_id FROM task_assignees WHERE task_id = $1', [id, copy]);
      await client.query('INSERT INTO task_followers SELECT $2, staff_id FROM task_followers WHERE task_id = $1', [id, copy]);
      await client.query('INSERT INTO checklist_items (task_id, text) SELECT $2, text FROM checklist_items WHERE task_id = $1 ORDER BY id', [id, copy]);
      await client.query('UPDATE tasks SET repeat_count = repeat_count + 1 WHERE id = $1', [id]);
    });
  }
}

/** Runs every job. One that fails is reported and does not stop the others. */
export async function runJobs(day?: string) {
  const asOf = day ?? (await companyToday());
  const jobs: [string, () => Promise<unknown>][] = [
    ['subscriptions', () => runSubscriptions(asOf)],
    ['repeating tasks', () => repeatTasks(asOf)],
    ['repeating invoices', () => repeatInvoices(asOf)],
    ['repeating expenses', () => repeatExpenses(asOf)],
    ['scheduled sending', () => sendScheduled(asOf)],
    ['online payments', checkPendingPayments],
    ['incoming email', checkInbox],
    ['overdue texts', () => smsOverdue(asOf)],
    ['overdue invoices', () => overdueInvoices(asOf)],
    ['expiring estimates', () => expiringEstimates(asOf)],
    ['client reminders', () => salesReminders(asOf)],
    ['due work', () => dueWork(asOf)],
    ['expiring purchase orders', () => expiringOrders(asOf)],
    ['reminders', reminders],
    ['quiet tickets', closeQuietTickets],
    ['expired sessions', () => query('DELETE FROM sessions WHERE expires_at < now()')],
    ['expired portal sessions', () => query('DELETE FROM portal_sessions WHERE expires_at < now()')],
    ['mail', () => deliverQueued()],
  ];
  const failed: string[] = [];
  for (const [name, job] of jobs) {
    try {
      await job();
    } catch (error) {
      failed.push(`${name}: ${(error as Error).message}`);
    }
  }
  return failed;
}
