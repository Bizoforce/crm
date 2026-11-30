// Portal pages beyond documents and tickets: shared files, upcoming dates, company details,
// and asking for an account. Every query is limited to the signed-in contact's customer.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { one, query, transaction } from '../lib/db.js';
import { HttpError, logActivity } from '../lib/http.js';
import { notify } from '../lib/notify.js';
import { bind, email, paramId, text } from '../lib/records.js';
import { sendUpload } from './files.js';
import { signedInContact } from './portal.js';
import { requireCaptcha } from './integrations.js';

type Contact = Awaited<ReturnType<typeof signedInContact>>;

/** A shared file is shown only through a section the contact may open. */
function sharedFiles(contact: Contact, params: unknown[]) {
  const customer = bind(params, contact.customerId);
  const may = (section: Contact['access'][number]) => (contact.access.includes(section) ? 'TRUE' : 'FALSE');
  return `a.shared AND (
    a.customer_id = ${customer}
    OR (${may('projects')} AND a.project_id IN (SELECT id FROM projects WHERE customer_id = ${customer} AND portal_visible))
    OR (${may('contracts')} AND a.contract_id IN (SELECT id FROM contracts WHERE customer_id = ${customer} AND status IN ('sent', 'signed')))
    OR (${may('invoices')} AND a.document_id IN (SELECT id FROM documents WHERE customer_id = ${customer} AND kind = 'invoice' AND status = 'sent'))
    OR (${may('estimates')} AND a.document_id IN
      (SELECT id FROM documents WHERE customer_id = ${customer} AND kind = 'estimate' AND status IN ('sent', 'accepted', 'declined')))
    OR (${may('proposals')} AND a.document_id IN
      (SELECT id FROM documents WHERE customer_id = ${customer} AND kind = 'proposal' AND status IN ('sent', 'accepted', 'declined')))
  )`;
}

export async function portalExtraRoutes(app: FastifyInstance) {
  app.get('/files', async (request) => {
    const params: unknown[] = [];
    const where = sharedFiles(await signedInContact(request), params);
    return query(`SELECT a.id, a.name, a.size, a.created_at AS "createdAt" FROM attachments a WHERE ${where} ORDER BY a.id DESC LIMIT 200`, params);
  });

  app.get('/files/:id', async (request, reply) => {
    const params: unknown[] = [paramId(request)];
    const where = sharedFiles(await signedInContact(request), params);
    const file = await one<{ name: string; storedName: string }>(
      `SELECT a.name, a.stored_name AS "storedName" FROM attachments a WHERE a.id = $1 AND ${where}`,
      params,
    );
    if (!file) throw new HttpError(404, 'File not found');
    return sendUpload(reply, file.storedName, file.name);
  });

  /** Dates still ahead, or overdue invoices, from the sections the contact may open. */
  app.get('/dates', async (request) => {
    const contact = await signedInContact(request);
    const parts: string[] = [];
    if (contact.access.includes('invoices')) {
      parts.push(`SELECT d.due_date AS date, 'Invoice ' || d.full_number || ' due' AS label FROM documents d
        WHERE d.customer_id = $1 AND d.kind = 'invoice' AND d.status = 'sent' AND d.due_date IS NOT NULL
        AND d.total > COALESCE((SELECT sum(p.amount) FROM payments p WHERE p.invoice_id = d.id), 0)
          + COALESCE((SELECT sum(a.amount) FROM credit_applications a WHERE a.invoice_id = d.id), 0)`);
    }
    if (contact.access.includes('estimates')) {
      parts.push(`SELECT d.due_date, 'Estimate ' || d.full_number || ' expires' FROM documents d
        WHERE d.customer_id = $1 AND d.kind = 'estimate' AND d.status = 'sent' AND d.due_date >= company_today()`);
    }
    if (contact.access.includes('contracts')) {
      parts.push(`SELECT end_date, 'Contract "' || subject || '" ends' FROM contracts
        WHERE customer_id = $1 AND status IN ('sent', 'signed') AND end_date >= company_today()`);
    }
    if (contact.access.includes('projects')) {
      parts.push(`SELECT deadline, 'Project "' || name || '" deadline' FROM projects
        WHERE customer_id = $1 AND portal_visible AND deadline >= company_today()`);
      parts.push(`SELECT m.due_date, p.name || ': ' || m.name FROM milestones m JOIN projects p ON p.id = m.project_id
        WHERE p.customer_id = $1 AND p.portal_visible AND m.due_date >= company_today()`);
    }
    if (parts.length === 0) return [];
    return query(`SELECT date, label FROM (${parts.join(' UNION ALL ')}) x ORDER BY date LIMIT 100`, [contact.customerId]);
  });

  const COMPANY = 'phone, website, address, city, state, zip, country, billing_address AS "billingAddress", shipping_address AS "shippingAddress"';
  const requirePrimary = (contact: Contact) => {
    if (!contact.isPrimary) throw new HttpError(403, 'Only your company’s primary contact can change these');
  };

  app.get('/company', async (request) => {
    const contact = await signedInContact(request);
    requirePrimary(contact);
    return one(`SELECT ${COMPANY} FROM customers WHERE id = $1`, [contact.customerId]);
  });

  // The company name and tax number stay in staff hands: they are what documents are issued to.
  app.put('/company', async (request) => {
    const contact = await signedInContact(request);
    requirePrimary(contact);
    const data = z
      .strictObject({
        phone: text(50),
        website: text(),
        address: text(1000),
        city: text(100),
        state: text(100),
        zip: text(20),
        country: text(100),
        billingAddress: text(1000),
        shippingAddress: text(1000),
      })
      .parse(request.body);
    await query(
      `UPDATE customers SET phone = $2, website = $3, address = $4, city = $5, state = $6, zip = $7, country = $8,
         billing_address = $9, shipping_address = $10, updated_at = now() WHERE id = $1`,
      [contact.customerId, data.phone, data.website, data.address, data.city, data.state, data.zip, data.country, data.billingAddress, data.shippingAddress],
    );
    const admins = await query<{ id: number }>('SELECT staff_id AS id FROM customer_admins WHERE customer_id = $1', [contact.customerId]);
    await notify(admins.map((row) => row.id), `${contact.name} updated ${contact.company}'s details`, `/customers/${contact.customerId}`);
    await logActivity(null, 'portal.company_updated', contact.company);
    return { ok: true };
  });
}

const registrationOpen = async () =>
  (await one<{ value: string }>("SELECT value FROM settings WHERE key = 'portalRegistration'"))?.value === 'yes';

/**
 * Asking for an account. Nothing here can sign in: the customer is created inactive and a
 * member of staff has to activate it and hand out a password link.
 */
export async function registrationRoutes(app: FastifyInstance) {
  app.get('/', { config: { rateLimit: { max: 60, timeWindow: '5 minutes' } } }, async () => ({ open: await registrationOpen() }));

  app.post('/', { config: { rateLimit: { max: 5, timeWindow: '1 hour' } } }, async (request, reply) => {
    if (!(await registrationOpen())) throw new HttpError(404, 'Registration is not available');
    const data = z
      .strictObject({
        company: text(200).min(1),
        firstName: text(100).min(1),
        lastName: text(100).default(''),
        email: email.refine((value) => value !== '', 'Give your email'),
        phone: text(50).default(''),
        // A field people never see. Anything in it came from a bot.
        website: z.string().max(200).default(''),
        captcha: z.string().max(4000).default(''),
      })
      .parse(request.body);
    const done = () => reply.code(201).send({ ok: true });
    if (data.website) return done();
    await requireCaptcha(data.captcha, request.ip);
    // Answering the same way for a known address does not reveal who is a customer.
    if (await one('SELECT 1 FROM contacts WHERE lower(email) = lower($1)', [data.email])) return done();

    const customerId = await transaction(async (client) => {
      const customer = (await client.query<{ id: number }>('INSERT INTO customers (company, phone, active) VALUES ($1, $2, false) RETURNING id', [data.company, data.phone])).rows[0].id;
      await client.query(
        'INSERT INTO contacts (customer_id, first_name, last_name, email, phone, is_primary) VALUES ($1, $2, $3, $4, $5, true)',
        [customer, data.firstName, data.lastName, data.email, data.phone],
      );
      return customer;
    });
    const admins = await query<{ id: number }>('SELECT id FROM staff WHERE is_admin AND active');
    await notify(admins.map((row) => row.id), `Registration awaiting approval: ${data.company}`, `/customers/${customerId}`);
    await logActivity(null, 'portal.registration', data.company);
    return done();
  });
}
