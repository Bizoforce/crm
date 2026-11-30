// The dashboard's figures and charts. Company-wide totals need full view of their records.
import type { FastifyInstance } from 'fastify';
import { query } from '../lib/db.js';
import { requireActor } from '../lib/http.js';
import { can } from '../lib/permissions.js';
import { visibleSql } from '../lib/records.js';
import { TRACKED } from './hr.js';
import { followUps } from './planner.js';
import { ACTIVE } from './resources.js';
import { select as documentSelect, visible as visibleDocuments } from './sales.js';
import { visibleOpportunities } from './opportunities.js';

export async function dashboardRoutes(app: FastifyInstance) {
  /** Each figure is null for someone who may not see what it counts. */
  app.get('/summary', async (request) => {
    const actor = requireActor(request);
    const attendance = can(actor, 'employees', 'view')
      ? (
          await query(
            `WITH people AS (
               SELECT s.id, EXISTS (SELECT 1 FROM attendance a WHERE a.staff_id = s.id
                   AND (a.day = company_today() OR (a.punch_out IS NULL AND a.punch_in > now() - interval '20 hours'))) AS present,
                 EXISTS (SELECT 1 FROM leave_requests l WHERE l.staff_id = s.id AND l.status = 'approved' AND company_today() BETWEEN l.from_date AND l.to_date) AS leave
               FROM staff s LEFT JOIN employee_profiles p ON p.staff_id = s.id WHERE s.active AND ${TRACKED})
             SELECT count(*)::int AS employees, count(*) FILTER (WHERE present)::int AS present,
               count(*) FILTER (WHERE leave AND NOT present)::int AS "onLeave", count(*) FILTER (WHERE NOT present AND NOT leave)::int AS "notIn",
               (SELECT count(*)::int FROM leave_requests WHERE status = 'pending') AS "pendingLeave",
               (SELECT count(*)::int FROM attendance_requests WHERE status = 'pending') AS "pendingCorrections" FROM people`,
          )
        )[0]
      : null;
    const count = async (sql: string, params: unknown[] = []) => (await query<{ n: number }>(sql, params))[0].n;
    const resources = can(actor, 'resources', 'view')
      ? {
          active: await count(`SELECT count(DISTINCT d.candidate_id)::int AS n FROM deployments d WHERE ${ACTIVE}`),
          available: await count(
            `SELECT count(*)::int AS n FROM candidates c WHERE c.status = 'available' AND NOT EXISTS (SELECT 1 FROM deployments d WHERE d.candidate_id = c.id AND ${ACTIVE})`,
          ),
        }
      : null;
    // "New" means added in the last seven days. Only their own when that is all a person may see.
    let newLeads: number | null = null;
    if (can(actor, 'leads', 'view') || can(actor, 'leads', 'view_own')) {
      const params: unknown[] = [];
      const where = visibleSql(actor, 'leads', 'l', params);
      newLeads = await count(
        `SELECT count(*)::int AS n FROM leads l WHERE ${where} AND NOT l.junk AND company_date(l.created_at) > company_today() - 7`,
        params,
      );
    }
    const due = await followUps(actor.isAdmin ? null : actor.id);
    const orders = can(actor, 'purchase_orders', 'view')
      ? await query(
          `SELECT o.id, o.number, COALESCE(k.company, v.name) AS party, o.end_date AS "endDate", o.end_date - company_today() AS "daysLeft"
           FROM purchase_orders o LEFT JOIN customers k ON k.id = o.customer_id LEFT JOIN vendors v ON v.id = o.vendor_id
           WHERE o.status = 'open' AND o.end_date <= company_today() + 30 ORDER BY o.end_date, o.id LIMIT 20`,
        )
      : null;
    // Candidates on their way through, only for requirements the person may see.
    let pipeline: { requirements: number; inProgress: number; interviews: number } | null = null;
    if (can(actor, 'resources', 'view') && (can(actor, 'opportunities', 'view') || can(actor, 'opportunities', 'view_own'))) {
      const params: unknown[] = [];
      const where = visibleOpportunities(actor, params);
      pipeline = (
        await query<{ requirements: number; inProgress: number; interviews: number }>(
          `SELECT count(DISTINCT o.id) FILTER (WHERE o.stage NOT IN ('won', 'lost'))::int AS requirements,
             count(x.id) FILTER (WHERE x.stage NOT IN ('joined', 'rejected', 'withdrawn'))::int AS "inProgress",
             count(x.id) FILTER (WHERE x.stage NOT IN ('joined', 'rejected', 'withdrawn') AND company_date(x.interview_at) BETWEEN company_today() AND company_today() + 7)::int AS interviews
           FROM opportunities o LEFT JOIN submissions x ON x.opportunity_id = o.id WHERE ${where}`,
          params,
        )
      )[0];
    }
    return { pipeline, attendance, resources, newLeads, followUps: { pending: due.length, overdue: due.filter((item) => item.overdue).length }, orders };
  });

  /** Invoices and estimates by state and currency, only those the person may see. Null without permission. */
  app.get('/sales-overview', async (request) => {
    const actor = requireActor(request);
    const overview = async (feature: 'invoices' | 'estimates', kind: 'invoice' | 'estimate') => {
      if (!can(actor, feature, 'view') && !can(actor, feature, 'view_own')) return null;
      const params: unknown[] = [kind];
      const where = visibleDocuments(actor, feature, params);
      return query(
        `SELECT x.state, x.currency, count(*)::int AS count, sum(x.total::numeric)::text AS total
         FROM (${documentSelect} WHERE d.kind = $1 AND ${where}) x GROUP BY x.state, x.currency ORDER BY x.state, x.currency`,
        params,
      );
    };
    return { invoices: await overview('invoices', 'invoice'), estimates: await overview('estimates', 'estimate') };
  });

  app.get('/charts', async (request) => {
    const actor = requireActor(request);
    // Both are needed: these are company-wide totals of money on invoices.
    const received = can(actor, 'payments', 'view') && can(actor, 'invoices', 'view')
      ? await query(
          `SELECT c.code AS currency, to_char(m.month, 'YYYY-MM') AS month, COALESCE(sum(p.amount), 0)::numeric(18,2)::text AS amount
           FROM (SELECT DISTINCT currency_id FROM documents d JOIN payments x ON x.invoice_id = d.id) used
           JOIN currencies c ON c.id = used.currency_id
           CROSS JOIN generate_series(date_trunc('month', company_today()) - interval '11 months', date_trunc('month', company_today()), interval '1 month') m(month)
           LEFT JOIN (payments p JOIN documents d ON d.id = p.invoice_id)
             ON d.currency_id = c.id AND p.paid_on >= m.month AND p.paid_on < m.month + interval '1 month'
           GROUP BY c.code, m.month ORDER BY c.code, m.month`,
        )
      : null;
    const leads = can(actor, 'leads', 'view')
      ? await query(
          `SELECT s.name AS status, s.color, count(l.id)::int AS count FROM lead_statuses s
           LEFT JOIN leads l ON l.status_id = s.id AND NOT l.lost AND NOT l.junk AND l.converted_at IS NULL
           GROUP BY s.id ORDER BY s.position, s.id`,
        )
      : null;
    return { received, leads };
  });
}
