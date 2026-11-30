// Issues a draft invoice and emails it with its PDF and a private link where it can be paid.
import { one, query } from '../lib/db.js';
import { mailConnected, sendUnqueued } from '../lib/mail.js';
import { logActivity } from '../lib/http.js';
import { documentsPdf, type PrintedDocument } from '../lib/pdf.js';
import { emailDocument } from './document-email.js';
import { outsideDocument } from './portal-shared.js';
import { newViewLink } from './sales-mail.js';

export async function issueAndEmail(invoiceId: number) {
  await query("UPDATE documents SET status = 'sent', updated_at = now() WHERE id = $1 AND status = 'draft'", [invoiceId]);
  // Without a mailbox the usual notice is held for a person to release; it carries no private link.
  if (!mailConnected()) {
    await emailDocument(invoiceId);
    return 'held';
  }
  const contact = await one<{ email: string; name: string; optedOut: boolean }>(
    `SELECT k.email, k.first_name AS name, k.email_opt_out ? 'documents' AS "optedOut"
     FROM documents d JOIN contacts k ON k.customer_id = d.customer_id AND k.is_primary AND k.active WHERE d.id = $1`,
    [invoiceId],
  );
  if (!contact?.email || contact.optedOut) return 'skipped';

  const link = await newViewLink(invoiceId);
  const data = (await outsideDocument(invoiceId)) as unknown as PrintedDocument & { company: Record<string, string> };
  const company = data.company.companyName ?? '';
  if (data.payUrl) data.payUrl = link;
  // Sent at once and not queued: the queue keeps its text, and this text opens the invoice.
  await sendUnqueued(
    contact.email,
    `Invoice ${data.number} from ${company}`.replace(/[\r\n]+/g, ' '),
    `Hello ${contact.name},\n\nInvoice ${data.number} for ${data.currency} ${data.total} is attached.\n\nSee it, and pay online where available:\n${link}\n\nThank you,\n${company}`,
    [{ filename: `${data.number.replace(/[\\/]+/g, '-')}.pdf`, content: await documentsPdf([data]) }],
  );
  await logActivity(null, 'invoice.emailed_automatically', `${data.number} to ${contact.email}`);
  return 'sent';
}
