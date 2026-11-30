// Company-wide reports. Money is always grouped by currency and never added across them.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { toCsv } from '../lib/csv.js';
import { query } from '../lib/db.js';
import { allow, HttpError, requireActor } from '../lib/http.js';
import { can, type Actor, type Feature } from '../lib/permissions.js';

interface Report {
  title: string;
  group: string;
  columns: [key: string, label: string][];
  /** A report about people or resources also needs this, not only access to reports. */
  needs?: Feature | Feature[];
  /**
   * What the report can also be narrowed by: the column for each, put where the SQL says
   * the marker. `status` lists the values that may be chosen.
   */
  filters?: { currency?: string; staff?: string; status?: { column: string; values: string[] } };
  /** $1 = from date, $2 = to date. */
  sql: string;
}

const NARROW = '/*narrow*/';
const BY_SALES = { currency: 'c.code', staff: 'd.sales_person_id' };
const QUOTE_STATUS = { column: 'd.status', values: ['draft', 'sent', 'accepted', 'declined'] };
const SELLER = `(SELECT concat_ws(' ', s.first_name, s.last_name) FROM staff s WHERE s.id = d.sales_person_id)`;
const quoteList = (kind: 'estimate' | 'proposal', title: string): Report => ({
  title,
  group: 'Sales',
  columns: [['number', 'Number'], ['date', 'Date'], ['until', 'Valid until'], ['client', 'For'], ['person', 'Sales person'], ['currency', 'Currency'], ['total', 'Value'], ['status', 'Status']],
  filters: { ...BY_SALES, status: QUOTE_STATUS },
  sql: `SELECT d.full_number AS number, d.issue_date AS date, d.due_date AS until, d.client_name AS client, ${SELLER} AS person, c.code AS currency,
    d.total::text AS total, d.status FROM documents d JOIN currencies c ON c.id = d.currency_id
    WHERE d.kind = '${kind}' AND d.issue_date BETWEEN $1 AND $2 ${NARROW} ORDER BY d.issue_date, d.id`,
});

const money = (expression: string) => `(${expression})::numeric(18,2)::text`;
const month = (column: string) => `to_char(${column}, 'YYYY-MM')`;
const SENT = (kind: string) => `d.kind = '${kind}' AND d.status = 'sent' AND d.issue_date BETWEEN $1 AND $2 /*narrow*/`;
const CURRENCY = 'JOIN currencies c ON c.id = d.currency_id';
const PAID = `(COALESCE((SELECT sum(p.amount) FROM payments p WHERE p.invoice_id = d.id), 0)
  + COALESCE((SELECT sum(a.amount) FROM credit_applications a WHERE a.invoice_id = d.id), 0))`;
const NUMBER = `d.full_number`;

export const REPORTS: Record<string, Report> = {
  'attendance-summary': {
    title: 'Attendance by employee',
    group: 'Employees',
    needs: 'employees',
    columns: [['person', 'Employee'], ['days', 'Days present'], ['hours', 'Hours'], ['missing', 'Missing punch-outs'], ['leave', 'Approved leave days']],
    // Leave is counted by the first day of each request.
    sql: `SELECT concat_ws(' ', s.first_name, s.last_name) AS person, COALESCE(a.days, 0)::int AS days, COALESCE(a.hours, 0)::numeric(10,2)::text AS hours,
      COALESCE(a.missing, 0)::int AS missing,
      COALESCE((SELECT sum(l.days) FROM leave_requests l WHERE l.staff_id = s.id AND l.status = 'approved' AND l.from_date BETWEEN $1 AND $2), 0)::text AS leave
      FROM staff s LEFT JOIN employee_profiles p ON p.staff_id = s.id
      LEFT JOIN (SELECT staff_id, count(DISTINCT day) AS days, sum(EXTRACT(EPOCH FROM punch_out - punch_in)) / 3600.0 AS hours,
                   count(*) FILTER (WHERE punch_out IS NULL AND punch_in <= now() - interval '20 hours') AS missing
                 FROM attendance WHERE day BETWEEN $1 AND $2 GROUP BY staff_id) a ON a.staff_id = s.id
      WHERE COALESCE(p.tracks_attendance, true) AND (s.active OR a.days IS NOT NULL) ORDER BY 1`,
  },
  'attendance-register': {
    title: 'Attendance by day',
    group: 'Employees',
    needs: 'employees',
    columns: [['date', 'Date'], ['person', 'Employee'], ['in', 'First in'], ['out', 'Last out'], ['hours', 'Hours']],
    sql: `SELECT a.day AS date, concat_ws(' ', s.first_name, s.last_name) AS person,
      to_char(min(a.punch_in) AT TIME ZONE company_zone(), 'HH24:MI') AS "in", to_char(max(a.punch_out) AT TIME ZONE company_zone(), 'HH24:MI') AS "out",
      (COALESCE(sum(EXTRACT(EPOCH FROM a.punch_out - a.punch_in)), 0) / 3600.0)::numeric(10,2)::text AS hours
      FROM attendance a JOIN staff s ON s.id = a.staff_id WHERE a.day BETWEEN $1 AND $2 GROUP BY a.day, s.id ORDER BY 1, 2`,
  },
  leave: {
    title: 'Leave requests',
    group: 'Employees',
    needs: 'employees',
    columns: [['person', 'Employee'], ['type', 'Type'], ['from', 'From'], ['to', 'To'], ['days', 'Days'], ['status', 'Status']],
    sql: `SELECT concat_ws(' ', s.first_name, s.last_name) AS person, t.name AS type, r.from_date AS "from", r.to_date AS "to", r.days::text AS days, r.status
      FROM leave_requests r JOIN staff s ON s.id = r.staff_id JOIN leave_types t ON t.id = r.type_id
      WHERE r.from_date <= $2 AND r.to_date >= $1 ORDER BY r.from_date, 1`,
  },
  'salary-register': {
    title: 'Salary register',
    group: 'Employees',
    needs: 'salaries',
    columns: [['month', 'Month'], ['person', 'Employee'], ['currency', 'Currency'], ['gross', 'Earnings'], ['deductions', 'Deductions'], ['net', 'Net pay'], ['status', 'Status']],
    // A month is listed when any of it falls in the period.
    sql: `SELECT to_char(x.month, 'YYYY-MM') AS month, concat_ws(' ', s.first_name, s.last_name) AS person, c.code AS currency,
      x.gross::text AS gross, x.total_deductions::text AS deductions, x.net::text AS net, x.status
      FROM salary_slips x JOIN staff s ON s.id = x.staff_id JOIN currencies c ON c.id = x.currency_id
      WHERE x.month BETWEEN date_trunc('month', $1::date)::date AND $2::date ORDER BY x.month, 2`,
  },
  deployments: {
    title: 'Deployments in the period',
    group: 'Staffing',
    needs: 'resources',
    columns: [['resource', 'Resource'], ['client', 'Client'], ['vendor', 'Vendor'], ['role', 'Role'], ['start', 'Start'], ['end', 'End'], ['status', 'Status'], ['po', 'PO']],
    sql: `SELECT c.name AS resource, k.company AS client, v.name AS vendor, d.role, d.start_date AS start, d.end_date AS "end", d.status, o.number AS po
      FROM deployments d JOIN candidates c ON c.id = d.candidate_id JOIN customers k ON k.id = d.customer_id
      LEFT JOIN vendors v ON v.id = d.vendor_id LEFT JOIN purchase_orders o ON o.id = d.po_id
      WHERE d.start_date <= $2 AND COALESCE(d.end_date, 'infinity') >= $1 AND d.status <> 'cancelled' ORDER BY k.company, c.name`,
  },
  submissions: {
    title: 'Candidates put forward, by client',
    group: 'Staffing',
    needs: ['resources', 'opportunities'],
    columns: [['client', 'Client'], ['role', 'Role'], ['total', 'Put forward'], ['interview', 'In interview'], ['selected', 'Selected or offered'], ['joined', 'Joined'], ['rejected', 'Rejected']],
    // Counted by the day the person was added to the requirement.
    sql: `SELECT k.company AS client, o.title AS role, count(*)::int AS total, count(*) FILTER (WHERE x.stage = 'interview')::int AS interview,
      count(*) FILTER (WHERE x.stage IN ('selected', 'offered'))::int AS selected, count(*) FILTER (WHERE x.stage = 'joined')::int AS joined,
      count(*) FILTER (WHERE x.stage = 'rejected')::int AS rejected
      FROM submissions x JOIN opportunities o ON o.id = x.opportunity_id JOIN customers k ON k.id = o.customer_id
      WHERE company_date(x.created_at) BETWEEN $1 AND $2 GROUP BY k.company, o.id, o.title ORDER BY 1, 2`,
  },
  'deployment-margin': {
    title: 'Rates and margin of deployments in the period',
    group: 'Staffing',
    needs: ['rates', 'resources'],
    columns: [['resource', 'Resource'], ['client', 'Client'], ['currency', 'Currency'], ['unit', 'Per'], ['bill', 'Charged'], ['pay', 'Paid'], ['margin', 'Margin'], ['percent', 'Margin %']],
    sql: `SELECT c.name AS resource, k.company AS client, cu.code AS currency, d.rate_unit AS unit, d.bill_rate::text AS bill, d.pay_rate::text AS pay,
      (d.bill_rate - d.pay_rate)::text AS margin,
      CASE WHEN d.bill_rate > 0 THEN round((d.bill_rate - d.pay_rate) * 100 / d.bill_rate, 1)::text END AS percent
      FROM deployments d JOIN candidates c ON c.id = d.candidate_id JOIN customers k ON k.id = d.customer_id LEFT JOIN currencies cu ON cu.id = d.currency_id
      WHERE d.status IN ('active', 'ended') AND d.start_date <= $2 AND COALESCE(d.end_date, 'infinity') >= $1 ORDER BY k.company, c.name`,
  },
  'po-expiry': {
    title: 'Purchase orders ending in the period',
    group: 'Staffing',
    needs: 'purchase_orders',
    columns: [['number', 'PO'], ['party', 'Client or vendor'], ['kind', 'Type'], ['end', 'Ends'], ['currency', 'Currency'], ['amount', 'Amount'], ['status', 'Status']],
    sql: `SELECT o.number, COALESCE(k.company, v.name) AS party, CASE WHEN o.customer_id IS NULL THEN 'Vendor' ELSE 'Client' END AS kind,
      o.end_date AS "end", c.code AS currency, o.amount::text AS amount, o.status
      FROM purchase_orders o LEFT JOIN customers k ON k.id = o.customer_id LEFT JOIN vendors v ON v.id = o.vendor_id
      LEFT JOIN currencies c ON c.id = o.currency_id WHERE o.end_date BETWEEN $1 AND $2 ORDER BY o.end_date, o.number`,
  },
  'sales-by-month': {
    title: 'Sales by month',
    group: 'Sales',
    columns: [['month', 'Month'], ['currency', 'Currency'], ['invoices', 'Invoices'], ['net', 'Before tax'], ['tax', 'Tax'], ['total', 'Total']],
    filters: BY_SALES,
    sql: `SELECT ${month('d.issue_date')} AS month, c.code AS currency, count(*)::int AS invoices,
      ${money('sum(d.subtotal - d.discount_total)')} AS net, ${money('sum(d.tax_total)')} AS tax, ${money('sum(d.total)')} AS total
      FROM documents d ${CURRENCY} WHERE ${SENT('invoice')} GROUP BY 1, 2 ORDER BY 1, 2`,
  },
  'sales-by-customer': {
    title: 'Sales by customer',
    group: 'Sales',
    columns: [['customer', 'Customer'], ['currency', 'Currency'], ['invoices', 'Invoices'], ['total', 'Invoiced'], ['paid', 'Paid or credited']],
    filters: BY_SALES,
    sql: `SELECT k.company AS customer, c.code AS currency, count(*)::int AS invoices, ${money('sum(d.total)')} AS total, ${money(`sum(${PAID})`)} AS paid
      FROM documents d ${CURRENCY} JOIN customers k ON k.id = d.customer_id WHERE ${SENT('invoice')} GROUP BY k.id, 1, 2 ORDER BY sum(d.total) DESC`,
  },
  'sales-by-salesperson': {
    title: 'Sales by sales person',
    group: 'Sales',
    columns: [['person', 'Sales person'], ['currency', 'Currency'], ['invoices', 'Invoices'], ['net', 'Before tax'], ['total', 'Invoiced'], ['paid', 'Paid or credited']],
    filters: BY_SALES,
    sql: `SELECT COALESCE(${SELLER}, 'Nobody') AS person, c.code AS currency, count(*)::int AS invoices,
      ${money('sum(d.subtotal - d.discount_total)')} AS net, ${money('sum(d.total)')} AS total, ${money(`sum(${PAID})`)} AS paid
      FROM documents d ${CURRENCY} WHERE ${SENT('invoice')} GROUP BY d.sales_person_id, 2 ORDER BY 1, 2`,
  },
  'sales-by-customer-group': {
    // A customer in two groups is counted in both, so the rows do not add up to total sales.
    title: 'Sales by customer group (a customer counts in each of its groups)',
    group: 'Sales',
    columns: [['group', 'Group'], ['currency', 'Currency'], ['invoices', 'Invoices'], ['total', 'Invoiced'], ['paid', 'Paid or credited']],
    filters: BY_SALES,
    sql: `SELECT COALESCE(g.name, 'No group') AS "group", c.code AS currency, count(*)::int AS invoices,
      ${money('sum(d.total)')} AS total, ${money(`sum(${PAID})`)} AS paid
      FROM documents d ${CURRENCY} LEFT JOIN customer_group_members m ON m.customer_id = d.customer_id
      LEFT JOIN customer_groups g ON g.id = m.group_id WHERE ${SENT('invoice')} GROUP BY 1, 2 ORDER BY 1, 2`,
  },
  'credit-notes': {
    title: 'Credit notes',
    group: 'Sales',
    columns: [['number', 'Number'], ['date', 'Date'], ['customer', 'Customer'], ['currency', 'Currency'], ['total', 'Total'], ['used', 'Used or refunded'], ['left', 'Left'], ['status', 'Status']],
    filters: { ...BY_SALES, status: { column: 'd.status', values: ['draft', 'sent', 'cancelled'] } },
    sql: `SELECT d.full_number AS number, d.issue_date AS date, d.client_name AS customer, c.code AS currency, d.total::text AS total,
      ${money('u.used')} AS used, ${money("CASE WHEN d.status = 'cancelled' THEN 0 ELSE d.total - u.used END")} AS "left", d.status
      FROM documents d ${CURRENCY}
      CROSS JOIN LATERAL (SELECT COALESCE((SELECT sum(a.amount) FROM credit_applications a WHERE a.credit_note_id = d.id), 0)
        + COALESCE((SELECT sum(r.amount) FROM refunds r WHERE r.credit_note_id = d.id), 0) AS used) u
      WHERE d.kind = 'credit_note' AND d.issue_date BETWEEN $1 AND $2 /*narrow*/ ORDER BY d.issue_date, d.id`,
  },
  'estimate-list': quoteList('estimate', 'Estimates'),
  'proposal-list': quoteList('proposal', 'Proposals'),
  'expense-detail': {
    title: 'Expenses in detail',
    group: 'Money',
    needs: 'expenses',
    columns: [['date', 'Date'], ['title', 'Title'], ['category', 'Category'], ['customer', 'Customer'], ['vendor', 'Vendor'], ['method', 'Payment method'], ['currency', 'Currency'], ['amount', 'Amount'], ['tax', 'Of which tax'], ['billing', 'Billing'], ['person', 'Added by']],
    filters: {
      currency: 'c.code',
      staff: 'e.created_by',
      status: {
        column: "CASE WHEN e.invoice_id IS NOT NULL THEN 'invoiced' WHEN e.billable THEN 'unbilled' ELSE 'not_billable' END",
        values: ['invoiced', 'unbilled', 'not_billable'],
      },
    },
    sql: `SELECT e.spent_on AS date, e.title, k.name AS category, u.company AS customer, e.vendor, e.payment_mode AS method, c.code AS currency,
      e.amount::text AS amount, e.tax_amount::text AS tax,
      CASE WHEN e.invoice_id IS NOT NULL THEN 'Invoiced' WHEN e.billable THEN 'Not yet invoiced' ELSE 'Not billable' END AS billing,
      concat_ws(' ', s.first_name, s.last_name) AS person
      FROM expenses e JOIN expense_categories k ON k.id = e.category_id JOIN currencies c ON c.id = e.currency_id
      LEFT JOIN customers u ON u.id = e.customer_id LEFT JOIN staff s ON s.id = e.created_by
      WHERE e.spent_on BETWEEN $1 AND $2 /*narrow*/ ORDER BY e.spent_on, e.id`,
  },
  'leads-by-staff': {
    title: 'Leads by assigned staff',
    group: 'Work',
    columns: [['person', 'Assigned to'], ['leads', 'Leads'], ['open', 'Open'], ['converted', 'Converted'], ['lost', 'Lost'], ['junk', 'Junk']],
    filters: { staff: 'l.assigned_to' },
    sql: `SELECT COALESCE(NULLIF(concat_ws(' ', s.first_name, s.last_name), ''), 'Nobody') AS person, count(*)::int AS leads,
      count(*) FILTER (WHERE l.converted_at IS NULL AND NOT l.lost AND NOT l.junk)::int AS open, count(l.converted_at)::int AS converted,
      count(*) FILTER (WHERE l.lost)::int AS lost, count(*) FILTER (WHERE l.junk)::int AS junk
      FROM leads l LEFT JOIN staff s ON s.id = l.assigned_to WHERE company_date(l.created_at) BETWEEN $1 AND $2 /*narrow*/
      GROUP BY s.id ORDER BY 1`,
  },
  'sales-by-item': {
    title: 'Sales by item',
    group: 'Sales',
    columns: [['item', 'Item'], ['currency', 'Currency'], ['quantity', 'Quantity'], ['amount', 'Amount before discount']],
    sql: `SELECT l.name AS item, c.code AS currency, sum(l.quantity)::text AS quantity, ${money('sum(l.amount)')} AS amount
      FROM document_lines l JOIN documents d ON d.id = l.document_id ${CURRENCY} WHERE ${SENT('invoice')} GROUP BY 1, 2 ORDER BY sum(l.amount) DESC`,
  },
  'invoice-register': {
    title: 'Invoice register',
    group: 'Sales',
    columns: [['number', 'Number'], ['date', 'Date'], ['due', 'Due'], ['customer', 'Customer'], ['taxNo', 'Customer tax number'], ['currency', 'Currency'], ['net', 'Before tax'], ['tax', 'Tax'], ['total', 'Total'], ['balance', 'Balance']],
    filters: BY_SALES,
    sql: `SELECT ${NUMBER} AS number, d.issue_date AS date, d.due_date AS due, d.client_name AS customer, d.client_tax_no AS "taxNo", c.code AS currency,
      ${money('d.subtotal - d.discount_total')} AS net, ${money('d.tax_total')} AS tax, ${money('d.total')} AS total, ${money(`d.total - ${PAID}`)} AS balance
      FROM documents d ${CURRENCY} WHERE ${SENT('invoice')} ORDER BY d.number`,
  },
  outstanding: {
    title: 'Unpaid invoices by age',
    group: 'Sales',
    columns: [['currency', 'Currency'], ['age', 'Days overdue'], ['invoices', 'Invoices'], ['balance', 'Balance']],
    sql: `SELECT c.code AS currency,
      CASE WHEN d.due_date IS NULL OR d.due_date >= company_today() THEN 'Not yet due'
        WHEN company_today() - d.due_date <= 30 THEN '1 to 30' WHEN company_today() - d.due_date <= 60 THEN '31 to 60'
        WHEN company_today() - d.due_date <= 90 THEN '61 to 90' ELSE 'Over 90' END AS age,
      count(*)::int AS invoices, ${money(`sum(d.total - ${PAID})`)} AS balance
      FROM documents d ${CURRENCY} WHERE ${SENT('invoice')} AND d.total > ${PAID} GROUP BY 1, 2 ORDER BY 1, min(COALESCE(company_today() - d.due_date, 0))`,
  },
  'tax-summary': {
    title: 'Tax summary (invoices less credit notes)',
    group: 'Sales',
    columns: [['currency', 'Currency'], ['tax', 'Tax'], ['rate', 'Rate %'], ['amount', 'Tax amount']],
    sql: `SELECT c.code AS currency, t->>'name' AS tax, t->>'rate' AS rate,
      ${money("sum((t->>'amount')::numeric * CASE d.kind WHEN 'credit_note' THEN -1 ELSE 1 END)")} AS amount
      FROM documents d ${CURRENCY}, jsonb_array_elements(d.tax_lines) t
      WHERE d.kind IN ('invoice', 'credit_note') AND d.status = 'sent' AND d.issue_date BETWEEN $1 AND $2 GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`,
  },
  payments: {
    title: 'Payments received',
    group: 'Sales',
    columns: [['month', 'Month'], ['currency', 'Currency'], ['mode', 'Method'], ['payments', 'Payments'], ['amount', 'Amount']],
    sql: `SELECT ${month('p.paid_on')} AS month, c.code AS currency, p.mode, count(*)::int AS payments, ${money('sum(p.amount)')} AS amount
      FROM payments p JOIN documents d ON d.id = p.invoice_id ${CURRENCY} WHERE p.paid_on BETWEEN $1 AND $2 GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`,
  },
  quotes: {
    title: 'Proposals and estimates by status',
    group: 'Sales',
    columns: [['kind', 'Type'], ['status', 'Status'], ['currency', 'Currency'], ['count', 'Count'], ['total', 'Value']],
    sql: `SELECT d.kind, d.status, c.code AS currency, count(*)::int AS count, ${money('sum(d.total)')} AS total
      FROM documents d ${CURRENCY} WHERE d.kind IN ('proposal', 'estimate') AND d.issue_date BETWEEN $1 AND $2 GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`,
  },
  expenses: {
    title: 'Expenses by category',
    group: 'Money',
    columns: [['month', 'Month'], ['currency', 'Currency'], ['category', 'Category'], ['count', 'Count'], ['amount', 'Amount'], ['tax', 'Of which tax']],
    sql: `SELECT ${month('e.spent_on')} AS month, c.code AS currency, k.name AS category, count(*)::int AS count, ${money('sum(e.amount)')} AS amount, ${money('sum(e.tax_amount)')} AS tax
      FROM expenses e JOIN expense_categories k ON k.id = e.category_id JOIN currencies c ON c.id = e.currency_id
      WHERE e.spent_on BETWEEN $1 AND $2 GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`,
  },
  'income-vs-expenses': {
    title: 'Money received against money spent',
    group: 'Money',
    columns: [['month', 'Month'], ['currency', 'Currency'], ['received', 'Received'], ['refunded', 'Refunded'], ['spent', 'Spent'], ['net', 'Net']],
    sql: `WITH moves AS (
        SELECT ${month('p.paid_on')} AS month, d.currency_id, p.amount AS received, 0::numeric AS refunded, 0::numeric AS spent
          FROM payments p JOIN documents d ON d.id = p.invoice_id WHERE p.paid_on BETWEEN $1 AND $2
        UNION ALL SELECT ${month('r.refunded_on')}, d.currency_id, 0, r.amount, 0
          FROM refunds r JOIN documents d ON d.id = r.credit_note_id WHERE r.refunded_on BETWEEN $1 AND $2
        UNION ALL SELECT ${month('e.spent_on')}, e.currency_id, 0, 0, e.amount FROM expenses e WHERE e.spent_on BETWEEN $1 AND $2)
      SELECT m.month, c.code AS currency, ${money('sum(m.received)')} AS received, ${money('sum(m.refunded)')} AS refunded,
        ${money('sum(m.spent)')} AS spent, ${money('sum(m.received - m.refunded - m.spent)')} AS net
      FROM moves m JOIN currencies c ON c.id = m.currency_id GROUP BY 1, 2 ORDER BY 1, 2`,
  },
  'quotes-by-month': {
    title: 'Proposals and estimates by month',
    group: 'Sales',
    columns: [['month', 'Month'], ['kind', 'Type'], ['currency', 'Currency'], ['count', 'Count'], ['total', 'Value'], ['accepted', 'Accepted value']],
    sql: `SELECT ${month('d.issue_date')} AS month, d.kind, c.code AS currency, count(*)::int AS count, ${money('sum(d.total)')} AS total,
      ${money("COALESCE(sum(d.total) FILTER (WHERE d.status = 'accepted'), 0)")} AS accepted
      FROM documents d ${CURRENCY} WHERE d.kind IN ('proposal', 'estimate') AND d.status <> 'draft' AND d.issue_date BETWEEN $1 AND $2
      GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`,
  },
  'expenses-by-customer': {
    title: 'Expenses by customer',
    group: 'Money',
    columns: [['customer', 'Customer'], ['currency', 'Currency'], ['count', 'Count'], ['amount', 'Amount'], ['unbilled', 'Billable, not invoiced']],
    sql: `SELECT COALESCE(k.company, 'No customer') AS customer, c.code AS currency, count(*)::int AS count, ${money('sum(e.amount)')} AS amount,
      ${money('COALESCE(sum(e.amount) FILTER (WHERE e.billable AND e.invoice_id IS NULL), 0)')} AS unbilled
      FROM expenses e JOIN currencies c ON c.id = e.currency_id LEFT JOIN customers k ON k.id = e.customer_id
      WHERE e.spent_on BETWEEN $1 AND $2 GROUP BY 1, 2 ORDER BY 1, 2`,
  },
  'leads-by-month': {
    title: 'Leads by month',
    group: 'Work',
    columns: [['month', 'Month received'], ['leads', 'Leads'], ['converted', 'Converted'], ['lost', 'Lost']],
    sql: `SELECT ${month('company_date(l.created_at)')} AS month, count(*)::int AS leads, count(l.converted_at)::int AS converted,
      count(*) FILTER (WHERE l.lost)::int AS lost FROM leads l WHERE NOT l.junk AND company_date(l.created_at) BETWEEN $1 AND $2 GROUP BY 1 ORDER BY 1`,
  },
  'new-customers': {
    title: 'New customers by month',
    group: 'Work',
    columns: [['month', 'Month'], ['customers', 'Customers']],
    sql: `SELECT ${month('company_date(created_at)')} AS month, count(*)::int AS customers FROM customers
      WHERE company_date(created_at) BETWEEN $1 AND $2 GROUP BY 1 ORDER BY 1`,
  },
  timesheet: {
    title: 'Timesheet by person and day',
    group: 'Work',
    columns: [['date', 'Date'], ['person', 'Person'], ['task', 'Task'], ['hours', 'Hours']],
    sql: `SELECT company_date(e.started_at) AS date, concat_ws(' ', s.first_name, s.last_name) AS person, t.title AS task,
      round(sum(EXTRACT(EPOCH FROM e.ended_at - e.started_at)) / 3600.0, 2)::text AS hours
      FROM time_entries e JOIN staff s ON s.id = e.staff_id JOIN tasks t ON t.id = e.task_id
      WHERE e.ended_at IS NOT NULL AND company_date(e.started_at) BETWEEN $1 AND $2 GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`,
  },
  leads: {
    title: 'Leads by source and outcome',
    group: 'Work',
    columns: [['source', 'Source'], ['leads', 'Leads'], ['converted', 'Converted'], ['lost', 'Lost'], ['junk', 'Junk']],
    sql: `SELECT COALESCE(s.name, 'No source') AS source, count(*)::int AS leads, count(l.converted_at)::int AS converted,
      count(*) FILTER (WHERE l.lost)::int AS lost, count(*) FILTER (WHERE l.junk)::int AS junk
      FROM leads l LEFT JOIN lead_sources s ON s.id = l.source_id WHERE company_date(l.created_at) BETWEEN $1 AND $2 GROUP BY 1 ORDER BY 2 DESC`,
  },
  tickets: {
    title: 'Tickets by department and status',
    group: 'Work',
    columns: [['department', 'Department'], ['status', 'Status'], ['tickets', 'Tickets']],
    sql: `SELECT d.name AS department, s.name AS status, count(*)::int AS tickets FROM tickets t
      JOIN departments d ON d.id = t.department_id JOIN ticket_statuses s ON s.id = t.status_id
      WHERE company_date(t.created_at) BETWEEN $1 AND $2 GROUP BY 1, 2, s.position ORDER BY 1, s.position`,
  },
  time: {
    title: 'Time logged',
    group: 'Work',
    columns: [['person', 'Person'], ['project', 'Project'], ['hours', 'Hours']],
    sql: `SELECT concat_ws(' ', s.first_name, s.last_name) AS person, COALESCE(p.name, 'No project') AS project,
      round(sum(EXTRACT(EPOCH FROM e.ended_at - e.started_at)) / 3600.0, 2)::text AS hours
      FROM time_entries e JOIN staff s ON s.id = e.staff_id JOIN tasks t ON t.id = e.task_id LEFT JOIN projects p ON p.id = t.project_id
      WHERE e.ended_at IS NOT NULL AND company_date(e.started_at) BETWEEN $1 AND $2 GROUP BY 1, 2 ORDER BY 1, 2`,
  },
};

export async function reportRoutes(app: FastifyInstance) {
  const guard = { preHandler: allow('reports', 'view') };

  const open = (actor: Actor, report: Report) => [report.needs ?? []].flat().every((feature) => can(actor, feature, 'view'));

  app.get('/', guard, async (request) =>
    Object.entries(REPORTS)
      .filter(([, report]) => open(requireActor(request), report))
      .map(([key, report]) => ({
        key,
        title: report.title,
        group: report.group,
        filters: {
          currency: !!report.filters?.currency,
          staff: !!report.filters?.staff,
          status: report.filters?.status?.values ?? [],
        },
      })),
  );

  /** What the currency and staff filters can be set to. */
  app.get('/choices', guard, async () => ({
    currencies: (await query<{ code: string }>('SELECT code FROM currencies ORDER BY is_base DESC, code')).map((row) => row.code),
    staff: await query("SELECT id, concat_ws(' ', first_name, last_name) AS name FROM staff ORDER BY active DESC, name"),
  }));

  app.get('/:key', guard, async (request, reply) => {
    const { key } = z.object({ key: z.string().max(60) }).parse(request.params);
    if (!Object.hasOwn(REPORTS, key)) throw new HttpError(404, 'Unknown report');
    const filters = z
      .object({
        from: z.iso.date(),
        to: z.iso.date(),
        format: z.literal('csv').optional(),
        currency: z.string().regex(/^[A-Z]{3}$/).optional(),
        staff: z.coerce.number().int().positive().max(2_147_483_647).optional(),
        status: z.string().max(30).optional(),
      })
      .parse(request.query);
    const report = REPORTS[key];
    if (!open(requireActor(request), report)) throw new HttpError(403, 'You do not have permission for this');
    // Reports without a date filter still receive both values.
    const params: unknown[] = report.sql.includes('$1') ? [filters.from, filters.to] : [];
    // Columns are constants written above; only the values come from the request.
    let narrow = '';
    for (const name of ['currency', 'staff', 'status'] as const) {
      const value = filters[name];
      if (value === undefined) continue;
      const wanted = report.filters?.[name];
      if (!wanted || (typeof wanted !== 'string' && !wanted.values.includes(String(value)))) {
        throw new HttpError(400, `This report cannot be filtered by that ${name}`);
      }
      narrow += ` AND ${typeof wanted === 'string' ? wanted : wanted.column} = $${params.push(value)}`;
    }
    const rows = await query(report.sql.replaceAll(NARROW, narrow), params);
    if (filters.format === 'csv') {
      reply.header('Content-Type', 'text/csv; charset=utf-8').header('Content-Disposition', `attachment; filename="${key}.csv"`);
      const labelled = rows.map((row) => Object.fromEntries(report.columns.map(([column, label]) => [label, row[column]])));
      return toCsv(report.columns.map(([, label]) => label), labelled);
    }
    return { title: report.title, columns: report.columns, rows };
  });
}
