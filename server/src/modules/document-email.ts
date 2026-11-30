// The "here is your document" email, used by the button and by scheduled sending.
import { companyProfile, formatDate } from '../lib/company.js';
import { one } from '../lib/db.js';
import { companyName, portalUrl, queueEmail } from '../lib/mail.js';

const LABEL: Record<string, string> = { proposal: 'Proposal', estimate: 'Estimate', invoice: 'Invoice' };

/** Queues it to the customer's primary contact. Returns the address, or null if nothing was queued. */
export async function emailDocument(documentId: number) {
  const document = await one<{ kind: string; customerId: number | null; number: string; total: string; dueDate: string | null }>(
    `SELECT d.kind, d.customer_id AS "customerId", d.full_number AS number, c.code || ' ' || d.total AS total,
       d.due_date AS "dueDate" FROM documents d JOIN currencies c ON c.id = d.currency_id WHERE d.id = $1`,
    [documentId],
  );
  if (!document || !LABEL[document.kind]) return null;
  const contact = await one<{ email: string; name: string }>(
    'SELECT email, first_name AS name FROM contacts WHERE customer_id = $1 AND is_primary AND active',
    [document.customerId],
  );
  if (!contact?.email) return null;
  const queued = await queueEmail('document', contact.email, {
    name: contact.name,
    company: await companyName(),
    kind: LABEL[document.kind],
    number: document.number,
    total: document.total,
    dueDate: formatDate(document.dueDate, (await companyProfile()).dateFormat),
    portalUrl: portalUrl(),
  });
  return queued ? contact.email : null;
}
