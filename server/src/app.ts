import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import Fastify from 'fastify';
import { ZodError, z } from 'zod';
import { sha256 } from './lib/crypto.js';
import { one, platformPool, query } from './lib/db.js';
import { allow, HttpError } from './lib/http.js';
import type { Permissions } from './lib/permissions.js';
import { authRoutes, SESSION_COOKIE } from './modules/auth.js';
import { submissionRoutes } from './modules/submissions.js';
import { bulkRoutes } from './modules/bulk.js';
import { templateRoutes } from './modules/templates.js';
import { contractRoutes, publicContractRoutes } from './modules/contracts.js';
import { expenseRoutes } from './modules/expenses.js';
import { estimateRequestRoutes } from './modules/estimate-requests.js';
import { subscriptionRoutes } from './modules/subscriptions.js';
import { crmSetupRoutes } from './modules/crm-setup.js';
import { dashboardRoutes } from './modules/dashboard.js';
import { customerRoutes } from './modules/customers.js';
import { logoRoutes, publicLogoRoutes } from './modules/branding.js';
import { fileRoutes } from './modules/files.js';
import { leadRoutes } from './modules/leads.js';
import { plannerRoutes } from './modules/planner.js';
import { projectRoutes } from './modules/projects.js';
import { roleRoutes } from './modules/roles.js';
import { hrRoutes } from './modules/hr.js';
import { salaryRoutes } from './modules/salaries.js';
import { resourceRoutes } from './modules/resources.js';
import { opportunityRoutes } from './modules/opportunities.js';
import { salesSetupRoutes } from './modules/sales-setup.js';
import { salesRoutes } from './modules/sales.js';
import { searchRoutes } from './modules/search.js';
import { savedFilterRoutes } from './modules/saved-filters.js';
import { settingsRoutes } from './modules/settings.js';
import { staffRoutes } from './modules/staff.js';
import { taskRoutes } from './modules/tasks.js';
import { knowledgeRoutes, publicKnowledgeRoutes } from './modules/knowledge.js';
import { mailRoutes, notificationRoutes } from './modules/mailbox.js';
import { mailConnectionRoutes } from './modules/mail-connection.js';
import { portalRoutes } from './modules/portal.js';
import { captchaPublicRoutes, integrationRoutes } from './modules/integrations.js';
import { publicCalendarRoutes } from './modules/calendar-feed.js';
import { gatewayRoutes, publicPaymentRoutes } from './modules/online-payments.js';
import { legalRoutes, portalPrivacyRoutes, privacyRoutes } from './modules/privacy.js';
import { portalExtraRoutes, registrationRoutes } from './modules/portal-extras.js';
import { extraRoutes, publicSurveyRoutes } from './modules/extras.js';
import { reportRoutes } from './modules/reports.js';
import { billingRoutes } from './modules/billing.js';
import { publicUploadRoutes } from './modules/upload-links.js';
import { recurringRoutes } from './modules/recurring.js';
import { accessRoutes, publicRoutes } from './modules/public-access.js';
import { supportSetupRoutes, ticketRoutes } from './modules/tickets.js';
import { publicTicketRoutes } from './modules/ticket-extras.js';
import { redactUrl } from './lib/guard.js';
import { findTenant, isBroken } from './lib/platform.js';
import { currentTenant, inTenant, multiTenant, slugFromHost, webOrigin } from './lib/tenant.js';
import { platformRoutes } from './modules/platform.js';
import { platformAdminRoutes } from './modules/platform-admin.js';
import { reminderRoutes } from './modules/reminders.js';
import { likeTerm } from './lib/records.js';
import { staffWorkRoutes } from './modules/staff-work.js';
import { portalSelfRoutes } from './modules/portal-self.js';

export async function buildApp({ logger = false } = {}) {
  // Which proxy may say who the visitor is. Rate limits depend on this being right.
  // Production sets it to the private container network, where only the proxy can reach us.
  // Private links carry their key in the address, so addresses are cleaned before being logged.
  const serializers = { req: (request: { method: string; url: string; ip: string }) => ({ method: request.method, url: redactUrl(request.url), remoteAddress: request.ip }) };
  const app = Fastify({ logger: logger ? { serializers } : false, trustProxy: process.env.TRUST_PROXY || '127.0.0.1' });
  await app.register(helmet);
  await app.register(cookie);
  await app.register(multipart, { limits: { fileSize: 10 * 1024 * 1024, files: 1 } });
  // Counted for each company apart, so that one company's traffic does not use up another's allowance.
  await app.register(rateLimit, { max: 600, timeWindow: '1 minute', keyGenerator: (request) => `${multiTenant() ? (slugFromHost(request.host) ?? 'platform') : ''}|${request.ip}` });

  app.decorateRequest('actor', null);
  app.decorateRequest('tenant', null);
  app.decorateRequest('sessionHash', null);

  // Chooses the company from the address, before anything touches a database. A callback hook,
  // so that everything after it runs with that company chosen.
  app.addHook('onRequest', (request, reply, done) => {
    if (!multiTenant()) return done();
    const slug = slugFromHost(request.host);
    // The server's own checks arrive under internal names.
    const internal = request.url === '/api/health' || request.url.startsWith('/api/platform/tls-check?');
    if (!slug) {
      // Sign-up answers at the platform's own address only; no company is reached either way.
      if (internal || (slug === null && request.url.startsWith('/api/platform/'))) return done();
      // "Not signed in" sends the web app to its sign-in page, which leads on to sign-up.
      if (request.url === '/api/auth/me') return void reply.code(401).send({ error: 'Sign in to continue' });
      return void reply.code(404).send({ error: 'Use your company’s own address' });
    }
    findTenant(slug)
      .then((tenant) => {
        if (!tenant || tenant.status === 'creating') return void reply.code(404).send({ error: 'There is no company at this address' });
        if (tenant.status !== 'active') return void reply.code(403).send({ error: 'This company’s account is switched off' });
        if (isBroken(tenant.slug)) return void reply.code(503).send({ error: 'This account is being updated. Please try again shortly.' });
        request.tenant = tenant;
        inTenant(tenant, done);
      })
      .catch(done);
  });

  // Reading a request body can resume outside the context chosen above, so it is chosen again.
  app.addHook('preValidation', (request, _reply, done) => (request.tenant ? inTenant(request.tenant, done) : done()));

  app.addHook('onRequest', async (request) => {
    // Cross-site request forgery guard: browsers send Origin on every state-changing request.
    const origin = request.headers.origin;
    // The one exception: a gateway posting the payer's browser back. That route changes nothing.
    const gatewayReturn = request.method === 'POST' && request.url.startsWith('/api/public/payments/return?');
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method) && origin && origin !== webOrigin() && !gatewayReturn) {
      throw new HttpError(403, 'Request from an unknown origin');
    }

    const token = request.cookies[SESSION_COOKIE];
    // Sessions live in a company's database; the platform's own address has none.
    if (!token || (multiTenant() && !currentTenant())) return;
    const session = await one<{ tokenHash: string; id: number; isAdmin: boolean; permissions: Permissions | null }>(
      `SELECT x.token_hash AS "tokenHash", s.id, s.is_admin AS "isAdmin", COALESCE(s.permissions, r.permissions) AS permissions
       FROM sessions x JOIN staff s ON s.id = x.staff_id LEFT JOIN roles r ON r.id = s.role_id
       WHERE x.token_hash = $1 AND x.expires_at > now() AND s.active`,
      [sha256(token)],
    );
    if (!session) return;
    request.sessionHash = session.tokenHash;
    request.actor = { id: session.id, isAdmin: session.isAdmin, permissions: session.permissions ?? {} };
  });

  app.setErrorHandler((error: Error & { statusCode?: number; code?: string }, request, reply) => {
    if (error instanceof ZodError) {
      const issue = error.issues[0];
      // A rule about the whole form has no field to name.
      return reply.code(400).send({ error: issue.path.length ? `${issue.path.join('.')}: ${issue.message}` : issue.message });
    }
    // PostgreSQL: 23505 = duplicate value, 23503 = row still referenced or missing.
    if (error.code === '23505') return reply.code(409).send({ error: 'That value is already in use' });
    if (error.code === '23503') return reply.code(409).send({ error: 'That record is linked to something else' });
    // Class 22: a value the database cannot hold, such as year 0 or a null character.
    if (error.code?.startsWith('22')) return reply.code(400).send({ error: 'One of the values is not valid' });
    // HttpError messages are written by us for the person to read, whatever the code. Others
    // with a 5xx code may carry internal detail and are hidden.
    if (error instanceof HttpError || (error.statusCode && error.statusCode < 500)) {
      return reply.code(error.statusCode!).send({ error: error.message });
    }
    request.log.error(error);
    return reply.code(500).send({ error: 'Something went wrong' });
  });

  await app.register(platformRoutes, { prefix: '/api/platform' });
  await app.register(platformAdminRoutes, { prefix: '/api/platform/admin' });

  // For the host to check that the API and its database are working. Says nothing else.
  app.get('/api/health', async () => {
    // With many companies this checks the list of them.
    await platformPool.query('SELECT 1');
    return { ok: true };
  });

  await app.register(authRoutes, { prefix: '/api/auth' });
  await app.register(staffRoutes, { prefix: '/api/staff' });
  await app.register(staffWorkRoutes, { prefix: '/api/staff' });
  await app.register(roleRoutes, { prefix: '/api/roles' });
  await app.register(hrRoutes, { prefix: '/api/hr' });
  await app.register(salaryRoutes, { prefix: '/api/salaries' });
  await app.register(resourceRoutes, { prefix: '/api/resources' });
  await app.register(billingRoutes, { prefix: '/api/resources' });
  await app.register(opportunityRoutes, { prefix: '/api/opportunities' });
  await app.register(submissionRoutes, { prefix: '/api/submissions' });
  await app.register(settingsRoutes, { prefix: '/api/settings' });
  await app.register(logoRoutes, { prefix: '/api/settings' });
  await app.register(publicLogoRoutes, { prefix: '/api/public' });
  await app.register(fileRoutes, { prefix: '/api/files' });
  await app.register(searchRoutes, { prefix: '/api/search' });
  await app.register(savedFilterRoutes, { prefix: '/api/saved-filters' });
  await app.register(dashboardRoutes, { prefix: '/api/dashboard' });
  await app.register(bulkRoutes, { prefix: '/api/bulk' });
  await app.register(templateRoutes, { prefix: '/api/templates' });
  await app.register(crmSetupRoutes, { prefix: '/api/crm' });
  await app.register(customerRoutes, { prefix: '/api/customers' });
  await app.register(leadRoutes, { prefix: '/api/leads' });
  await app.register(projectRoutes, { prefix: '/api/projects' });
  await app.register(taskRoutes, { prefix: '/api/tasks' });
  await app.register(plannerRoutes, { prefix: '/api/planner' });
  await app.register(reminderRoutes, { prefix: '/api/reminders' });
  await app.register(salesSetupRoutes, { prefix: '/api/finance' });
  await app.register(salesRoutes, { prefix: '/api/sales' });
  await app.register(recurringRoutes, { prefix: '/api/recurring' });
  await app.register(expenseRoutes, { prefix: '/api/expenses' });
  await app.register(estimateRequestRoutes, { prefix: '/api/estimate-requests' });
  await app.register(subscriptionRoutes, { prefix: '/api/subscriptions' });
  await app.register(contractRoutes, { prefix: '/api/contracts' });
  await app.register(publicContractRoutes, { prefix: '/api/public/contracts' });
  await app.register(ticketRoutes, { prefix: '/api/tickets' });
  await app.register(publicTicketRoutes, { prefix: '/api/public/tickets' });
  await app.register(supportSetupRoutes, { prefix: '/api/support' });
  await app.register(knowledgeRoutes, { prefix: '/api/knowledge' });
  await app.register(publicKnowledgeRoutes, { prefix: '/api/public/knowledge' });
  await app.register(portalRoutes, { prefix: '/api/portal' });
  await app.register(integrationRoutes, { prefix: '/api/integrations' });
  await app.register(captchaPublicRoutes, { prefix: '/api/public/captcha' });
  await app.register(publicCalendarRoutes, { prefix: '/api/public/calendar' });
  await app.register(gatewayRoutes, { prefix: '/api/gateways' });
  await app.register(publicPaymentRoutes, { prefix: '/api/public/payments' });
  await app.register(portalPrivacyRoutes, { prefix: '/api/portal' });
  await app.register(privacyRoutes, { prefix: '/api/customers' });
  await app.register(legalRoutes, { prefix: '/api/public/legal' });
  await app.register(portalExtraRoutes, { prefix: '/api/portal' });
  await app.register(portalSelfRoutes, { prefix: '/api/portal' });
  await app.register(registrationRoutes, { prefix: '/api/public/register' });
  await app.register(accessRoutes, { prefix: '/api/access' });
  await app.register(publicRoutes, { prefix: '/api/public' });
  await app.register(publicUploadRoutes, { prefix: '/api/public/uploads' });
  await app.register(notificationRoutes, { prefix: '/api/notifications' });
  await app.register(mailRoutes, { prefix: '/api/mail' });
  await app.register(mailConnectionRoutes, { prefix: '/api/mail' });
  await app.register(reportRoutes, { prefix: '/api/reports' });
  await app.register(extraRoutes, { prefix: '/api/extras' });
  await app.register(publicSurveyRoutes, { prefix: '/api/public/surveys' });

  // The names to filter by, for people who may read the log but not the staff list.
  app.get('/api/activity/staff', { preHandler: allow('activity', 'view') }, () =>
    query("SELECT id, concat_ws(' ', first_name, last_name) AS name FROM staff ORDER BY name"),
  );

  app.get('/api/activity', { preHandler: allow('activity', 'view') }, async (request) => {
    const filters = z
      .object({
        page: z.coerce.number().int().positive().max(1_000_000).default(1),
        search: z.string().trim().max(100).optional(),
        staff: z.coerce.number().int().positive().max(2_147_483_647).optional(),
        from: z.iso.date().optional(),
        to: z.iso.date().optional(),
      })
      .parse(request.query);
    const { page } = filters;
    const where = `($1::text IS NULL OR a.action ILIKE $1 OR a.detail ILIKE $1) AND ($2::int IS NULL OR a.staff_id = $2)
      AND ($3::date IS NULL OR company_date(a.created_at) >= $3) AND ($4::date IS NULL OR company_date(a.created_at) <= $4)`;
    const values = [filters.search ? likeTerm(filters.search) : null, filters.staff ?? null, filters.from ?? null, filters.to ?? null];
    const [count, items] = await Promise.all([
      one<{ total: number }>(`SELECT count(*)::int AS total FROM activity_log a WHERE ${where}`, values),
      query(
        `SELECT a.id, a.action, a.detail, a.created_at AS "createdAt",
           CASE WHEN s.id IS NULL THEN NULL ELSE json_build_object('firstName', s.first_name, 'lastName', s.last_name) END AS staff
         FROM activity_log a LEFT JOIN staff s ON s.id = a.staff_id WHERE ${where}
         ORDER BY a.id DESC LIMIT 50 OFFSET $5`,
        [...values, (page - 1) * 50],
      ),
    ]);
    return { total: count!.total, page, items };
  });

  return app;
}
