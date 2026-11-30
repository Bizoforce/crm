// One search box over the records that have a screen of their own. Each section applies the
// same "who may see this" rule as that section's list, and is left out without permission.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { query } from '../lib/db.js';
import { requireActor } from '../lib/http.js';
import { can, type Actor, type Feature } from '../lib/permissions.js';
import { likeTerm, visibleSql } from '../lib/records.js';
import { visible as visibleContracts } from './contracts.js';
import { visible as visibleDocuments } from './sales.js';
import { visible as visibleExpenses } from './expenses.js';
import { visible as visibleTickets } from './tickets.js';
import { visibleOpportunities } from './opportunities.js';

const LIMIT = 8;

interface Section {
  title: string;
  feature: Feature;
  /** Returns id, label, detail and link. `term` is the placeholder holding the search pattern. */
  sql: (actor: Actor, params: unknown[], term: string) => string;
}

const documentSection = (title: string, feature: Feature, kind: string, path: string): Section => ({
  title,
  feature,
  sql: (actor, params, term) => {
    const number = 'd.full_number';
    return `SELECT d.id, ${number} AS label, concat_ws(' · ', d.client_name, NULLIF(d.subject, '')) AS detail, '/sales/${path}/' || d.id AS link
      FROM documents d WHERE d.kind = '${kind}' AND ${visibleDocuments(actor, feature, params)}
        AND (${number} ILIKE ${term} OR d.client_name ILIKE ${term} OR d.subject ILIKE ${term})
      ORDER BY d.number DESC`;
  },
});

const SECTIONS: Section[] = [
  {
    title: 'Customers',
    feature: 'customers',
    sql: (actor, params, term) => `SELECT c.id, c.company AS label, concat_ws(' · ', NULLIF(c.city, ''), NULLIF(c.phone, '')) AS detail,
        '/customers/' || c.id AS link
      FROM customers c WHERE ${visibleSql(actor, 'customers', 'c', params)}
        AND (c.company ILIKE ${term} OR c.phone ILIKE ${term} OR c.city ILIKE ${term} OR c.vat ILIKE ${term})
      ORDER BY lower(c.company)`,
  },
  {
    title: 'Contacts',
    feature: 'customers',
    sql: (actor, params, term) => `SELECT k.id, concat_ws(' ', k.first_name, k.last_name) AS label,
        concat_ws(' · ', c.company, NULLIF(k.email, '')) AS detail, '/customers/' || c.id AS link
      FROM contacts k JOIN customers c ON c.id = k.customer_id WHERE ${visibleSql(actor, 'customers', 'c', params)}
        AND (concat_ws(' ', k.first_name, k.last_name) ILIKE ${term} OR k.email ILIKE ${term} OR k.phone ILIKE ${term})
      ORDER BY lower(k.first_name)`,
  },
  {
    title: 'Leads',
    feature: 'leads',
    sql: (actor, params, term) => `SELECT l.id, l.name AS label, concat_ws(' · ', NULLIF(l.company, ''), NULLIF(l.email, '')) AS detail,
        '/leads/' || l.id AS link
      FROM leads l WHERE ${visibleSql(actor, 'leads', 'l', params)}
        AND (l.name ILIKE ${term} OR l.company ILIKE ${term} OR l.email ILIKE ${term} OR l.phone ILIKE ${term})
      ORDER BY l.id DESC`,
  },
  {
    title: 'Projects',
    feature: 'projects',
    sql: (actor, params, term) => `SELECT p.id, p.name AS label, COALESCE(c.company, '') AS detail, '/projects/' || p.id AS link
      FROM projects p LEFT JOIN customers c ON c.id = p.customer_id
      WHERE ${visibleSql(actor, 'projects', 'p', params)} AND p.name ILIKE ${term} ORDER BY p.id DESC`,
  },
  {
    title: 'Tasks',
    feature: 'tasks',
    sql: (actor, params, term) => `SELECT t.id, t.title AS label, COALESCE(p.name, '') AS detail, '/tasks/' || t.id AS link
      FROM tasks t LEFT JOIN projects p ON p.id = t.project_id
      WHERE ${visibleSql(actor, 'tasks', 't', params)} AND t.title ILIKE ${term} ORDER BY t.id DESC`,
  },
  documentSection('Invoices', 'invoices', 'invoice', 'invoices'),
  documentSection('Estimates', 'estimates', 'estimate', 'estimates'),
  documentSection('Proposals', 'proposals', 'proposal', 'proposals'),
  documentSection('Credit notes', 'credit_notes', 'credit_note', 'credit-notes'),
  {
    title: 'Contracts',
    feature: 'contracts',
    sql: (actor, params, term) => `SELECT x.id, x.subject AS label, c.company AS detail, '/contracts/' || x.id AS link
      FROM contracts x JOIN customers c ON c.id = x.customer_id
      WHERE ${visibleContracts(actor, params)} AND (x.subject ILIKE ${term} OR c.company ILIKE ${term}) ORDER BY x.id DESC`,
  },
  {
    title: 'Expenses',
    feature: 'expenses',
    sql: (actor, params, term) => `SELECT e.id, concat_ws(' · ', NULLIF(e.vendor, ''), k.name) AS label, concat_ws(' · ', e.amount::text, e.spent_on::text) AS detail,
        '/expenses?search=' || replace(replace(replace(replace(COALESCE(NULLIF(e.vendor, ''), NULLIF(e.reference, ''), e.note), '%', '%25'), '&', '%26'), '#', '%23'), '+', '%2B') AS link
      FROM expenses e JOIN expense_categories k ON k.id = e.category_id
      WHERE ${visibleExpenses(actor, params)} AND (e.vendor ILIKE ${term} OR e.note ILIKE ${term} OR e.reference ILIKE ${term}) ORDER BY e.id DESC`,
  },
  {
    title: 'Knowledge base',
    feature: 'knowledge_base',
    sql: (actor, _params, term) => `SELECT a.id, a.title AS label, g.name AS detail, '/knowledge?article=' || a.id AS link
      FROM kb_articles a JOIN kb_groups g ON g.id = a.group_id
      WHERE ${can(actor, 'knowledge_base', 'create') || can(actor, 'knowledge_base', 'edit') ? 'TRUE' : 'a.published'}
        AND (a.title ILIKE ${term} OR a.body ILIKE ${term}) ORDER BY a.title`,
  },
  {
    title: 'Staff',
    feature: 'staff',
    sql: (_actor, _params, term) => `SELECT s.id, concat_ws(' ', s.first_name, s.last_name) AS label, s.email AS detail, '/staff' AS link
      FROM staff s WHERE concat_ws(' ', s.first_name, s.last_name) ILIKE ${term} OR s.email ILIKE ${term} ORDER BY lower(s.first_name)`,
  },
  {
    title: 'Resources',
    feature: 'resources',
    sql: (_actor, _params, term) => `SELECT c.id, c.name AS label, concat_ws(' · ', NULLIF(c.title, ''), NULLIF(array_to_string(c.skills, ', '), '')) AS detail,
        '/resources/' || c.id AS link
      FROM candidates c WHERE c.name ILIKE ${term} OR c.title ILIKE ${term} OR c.email ILIKE ${term} OR c.phone ILIKE ${term}
        OR array_to_string(c.skills, ' ') ILIKE ${term} ORDER BY lower(c.name)`,
  },
  {
    title: 'Vendors',
    feature: 'vendors',
    sql: (_actor, _params, term) => `SELECT v.id, v.name AS label, v.contact_name AS detail,
        '/vendors?search=' || replace(replace(replace(replace(v.name, '%', '%25'), '&', '%26'), '#', '%23'), '+', '%2B') AS link
      FROM vendors v WHERE v.name ILIKE ${term} OR v.contact_name ILIKE ${term} OR v.email ILIKE ${term} ORDER BY lower(v.name)`,
  },
  {
    title: 'Purchase orders',
    feature: 'purchase_orders',
    sql: (_actor, _params, term) => `SELECT o.id, o.number AS label, o.title AS detail,
        '/purchase-orders?search=' || replace(replace(replace(replace(o.number, '%', '%25'), '&', '%26'), '#', '%23'), '+', '%2B') AS link
      FROM purchase_orders o WHERE o.number ILIKE ${term} OR o.title ILIKE ${term} ORDER BY o.end_date DESC`,
  },
  {
    title: 'Requirements',
    feature: 'opportunities',
    sql: (actor, params, term) => `SELECT o.id, o.title AS label, k.company AS detail,
        '/opportunities/' || o.id AS link
      FROM opportunities o JOIN customers k ON k.id = o.customer_id
      WHERE ${visibleOpportunities(actor, params)} AND (o.title ILIKE ${term} OR k.company ILIKE ${term}) ORDER BY o.id DESC`,
  },
  {
    title: 'Tickets',
    feature: 'tickets',
    sql: (actor, params, term) => `SELECT t.id, t.subject AS label, concat_ws(' · ', '#' || t.id, NULLIF(t.requester_name, '')) AS detail,
        '/tickets/' || t.id AS link
      FROM tickets t WHERE ${visibleTickets(actor, params)}
        AND (t.subject ILIKE ${term} OR t.requester_name ILIKE ${term} OR t.requester_email ILIKE ${term} OR '%#' || t.id || '%' = ${term})
      ORDER BY t.id DESC`,
  },
  // Payments need both: the permission for payments, and sight of the invoice they were paid on.
  {
    title: 'Payments',
    feature: 'payments',
    sql: (actor, params, term) => {
      const invoices = can(actor, 'invoices', 'view') || can(actor, 'invoices', 'view_own') ? visibleDocuments(actor, 'invoices', params) : 'FALSE';
      return `SELECT p.id, 'RCT-' || lpad(p.id::text, 6, '0') AS label, concat_ws(' · ', d.full_number, d.client_name, p.amount::text, NULLIF(p.reference, '')) AS detail,
          '/sales/invoices/' || d.id AS link
        FROM payments p JOIN documents d ON d.id = p.invoice_id
        WHERE ${invoices} AND (p.reference ILIKE ${term} OR p.mode ILIKE ${term} OR d.full_number ILIKE ${term} OR d.client_name ILIKE ${term}
          OR 'RCT-' || lpad(p.id::text, 6, '0') ILIKE ${term})
        ORDER BY p.id DESC`;
    },
  },
  {
    title: 'Items',
    feature: 'items',
    sql: (_actor, _params, term) => `SELECT i.id, i.name AS label, i.description AS detail, '/items' AS link
      FROM items i WHERE i.name ILIKE ${term} OR i.description ILIKE ${term} ORDER BY lower(i.name)`,
  },
  {
    title: 'Ticket messages',
    feature: 'tickets',
    sql: (actor, params, term) => `SELECT r.id, t.subject AS label, left(r.body, 120) AS detail, '/tickets/' || t.id AS link
      FROM ticket_replies r JOIN tickets t ON t.id = r.ticket_id
      WHERE ${visibleTickets(actor, params)} AND r.body ILIKE ${term} ORDER BY r.id DESC`,
  },
];

export async function searchRoutes(app: FastifyInstance) {
  app.get('/', async (request) => {
    const actor = requireActor(request);
    const { q } = z.object({ q: z.string().trim().min(2, 'Type at least 2 characters').max(100) }).parse(request.query);
    const allowed = SECTIONS.filter((section) => can(actor, section.feature, 'view') || can(actor, section.feature, 'view_own'));
    const results = await Promise.all(
      allowed.map(async (section) => {
        const params: unknown[] = [likeTerm(q)];
        const items = await query(`${section.sql(actor, params, '$1')} LIMIT ${LIMIT}`, params);
        return { title: section.title, items };
      }),
    );
    return { sections: results.filter((section) => section.items.length > 0), limit: LIMIT };
  });
}
