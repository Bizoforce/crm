// Emails to clients about their money: documents with a PDF and a private link, receipts and
// statements. Anything holding a private link is sent at once and never queued.
import { z } from 'zod';
import { randomToken, sha256 } from '../lib/crypto.js';
import { companyProfile, formatDate } from '../lib/company.js';
import { one, query } from '../lib/db.js';
import { HttpError, logActivity } from '../lib/http.js';
import { companyName, mailConnected, portalUrl, queueEmail, sendUnqueued, type Attachment } from '../lib/mail.js';
import { notify } from '../lib/notify.js';
import { documentsPdf, receiptPdf, type PrintedDocument } from '../lib/pdf.js';
import { id, text } from '../lib/records.js';
import { settingValues } from '../lib/sales-settings.js';
import { explain } from '../lib/smtp.js';
import { grouped } from '../lib/words.js';
import { outsideDocument } from './portal-shared.js';
import { receiptFor } from './sales.js';
import { webOrigin } from '../lib/tenant.js';

export const mailShape = () => ({
  contactIds: z.array(id).max(10).default([]),
  cc: z.array(z.email()).max(5).default([]),
  subject: text(200).default(''),
  message: text(5000).default(''),
});
export type MailInput = { contactIds: number[]; cc: string[]; subject: string; message: string };
export const noMail: MailInput = { contactIds: [], cc: [], subject: '', message: '' };

/** Who may be written to about a customer's papers, or the lead a proposal is for. */
export function recipientsOf(customerId: number | null, leadId: number | null = null) {
  if (!customerId) {
    return query<{ id: number; name: string; email: string; primary: boolean; optedOut: boolean }>(
      `SELECT 0 AS id, name, email, true AS "primary", false AS "optedOut" FROM leads WHERE id = $1 AND email <> ''`,
      [leadId],
    );
  }
  return query<{ id: number; name: string; email: string; primary: boolean; optedOut: boolean }>(
    `SELECT id, concat_ws(' ', first_name, last_name) AS name, email, is_primary AS "primary", email_opt_out ? 'documents' AS "optedOut"
     FROM contacts WHERE customer_id = $1 AND active AND email <> '' ORDER BY is_primary DESC, id`,
    [customerId],
  );
}

/** The chosen contacts, or the primary one. Only contacts of this customer can be chosen. */
export async function chosenRecipients(customerId: number | null, leadId: number | null, contactIds: number[]) {
  const all = await recipientsOf(customerId, leadId);
  const chosen = customerId && contactIds.length ? all.filter((person) => contactIds.includes(person.id)) : all.filter((person) => person.primary);
  if (customerId && contactIds.length && chosen.length !== new Set(contactIds).size) {
    throw new HttpError(400, 'Choose active contacts of this customer who have an email address');
  }
  if (chosen.length === 0) throw new HttpError(409, 'There is nobody with an email address to send to');
  const refused = chosen.find((person) => person.optedOut);
  if (refused) throw new HttpError(409, `${refused.name} has asked not to receive documents by email`);
  return { to: chosen.map((person) => person.email).join(', '), names: chosen.map((person) => person.name).join(', ') };
}

export function requireMail() {
  if (!mailConnected()) throw new HttpError(409, 'No mail service is connected, so nothing can be sent. Set it up under Email.');
}

export async function deliver(to: string, subject: string, body: string, attachments: Attachment[], cc: string[] = []) {
  requireMail();
  try {
    await sendUnqueued(to, subject.replace(/[\r\n]+/g, ' ').slice(0, 300), body, attachments, cc);
  } catch (error) {
    throw new HttpError(502, explain(error));
  }
}

/** A new private view link. Only its hash is stored; links sent earlier keep working. */
export async function newViewLink(documentId: number, days = 60) {
  const token = randomToken();
  await query('DELETE FROM document_links WHERE document_id = $1 AND expires_at < now()', [documentId]);
  await query('INSERT INTO document_links (token_hash, document_id, expires_at) VALUES ($1, $2, now() + make_interval(days => $3))', [
    sha256(token),
    documentId,
    days,
  ]);
  return `${webOrigin()}/view/${token}`;
}

const LABEL: Record<string, string> = { proposals: 'Proposal', estimates: 'Estimate', invoices: 'Invoice', 'credit-notes': 'Credit note' };

/** Sends one document with its PDF. Quotes and invoices also carry a private link to view them. */
export async function sendDocument(documentId: number, input: MailInput) {
  requireMail();
  const owner = (await one<{ kind: string; customerId: number | null; leadId: number | null }>(
    'SELECT kind, customer_id AS "customerId", lead_id AS "leadId" FROM documents WHERE id = $1',
    [documentId],
  ))!;
  const { to, names } = await chosenRecipients(owner.customerId, owner.leadId, input.contactIds);
  const data = (await outsideDocument(documentId)) as unknown as PrintedDocument & { company: Record<string, string> };
  const link = owner.kind === 'credit_note' ? '' : await newViewLink(documentId);
  if (link && data.payUrl) data.payUrl = link;
  const company = data.company.companyName ?? '';
  const label = LABEL[data.path];
  const subject = input.subject || `${label} ${data.number} from ${company}`;
  const said = input.message || `${label} ${data.number} for ${data.currency} ${grouped(data.total, data.currency)} is attached.`;
  const text = (greeting: string, linked: string) => [greeting, said, linked, `Thank you,\n${company}`].filter(Boolean).join('\n\n');
  const filename = `${data.number.replace(/[\\/]+/g, '-')}.pdf`;
  const linked = link && `${data.payUrl ? 'See it and pay online' : 'See it online'} (this link is private to you):\n${link}`;
  await deliver(to, subject, text(`Hello ${names},`, linked), [{ filename, content: await documentsPdf([data]) }]);
  // Copies go separately, without the private link (it can accept or decline for the client), in the PDF too.
  if (input.cc.length) await deliver(input.cc.join(', '), subject, text('Hello,', ''), [{ filename, content: await documentsPdf([{ ...data, payUrl: undefined }]) }]);
  return { to, number: data.number };
}

const receiptOwner = (paymentId: number) =>
  one<{ invoiceId: number; customerId: number | null; createdBy: number | null; salesPersonId: number | null; number: string; amount: string; currency: string }>(
    `SELECT d.id AS "invoiceId", d.customer_id AS "customerId", d.created_by AS "createdBy", d.sales_person_id AS "salesPersonId",
       d.full_number AS number, p.amount::text AS amount, c.code AS currency
     FROM payments p JOIN documents d ON d.id = p.invoice_id JOIN currencies c ON c.id = d.currency_id WHERE p.id = $1`,
    [paymentId],
  );

/** The receipt PDF by email. */
export async function sendReceipt(invoiceId: number, paymentId: number, input: MailInput) {
  requireMail();
  const receipt = await receiptFor(invoiceId, paymentId);
  const payment = (await receiptOwner(paymentId))!;
  const { to, names } = await chosenRecipients(payment.customerId, null, input.contactIds);
  const company = await companyName();
  const body = [
    `Hello ${names},`,
    input.message || `We have received ${receipt.currency} ${grouped(receipt.amount, receipt.currency)} for invoice ${receipt.invoice}. The receipt is attached.`,
    `Thank you,\n${company}`,
  ].join('\n\n');
  await deliver(
    to,
    input.subject || `Receipt ${receipt.number} from ${company}`,
    body,
    [{ filename: `${receipt.number}.pdf`, content: await receiptPdf(receipt) }],
    input.cc,
  );
  return { to, number: receipt.number };
}

/**
 * After money is recorded: tells the staff concerned and, when switched on, sends the client a
 * receipt. Nothing here can undo or fail the payment.
 */
export async function paymentRecorded(paymentId: number, actorId: number | null, tellStaff = true) {
  try {
    const payment = await receiptOwner(paymentId);
    if (!payment) return;
    if (tellStaff) {
      const allowed = await query<{ id: number }>(
        `SELECT s.id FROM staff s LEFT JOIN roles r ON r.id = s.role_id WHERE s.id = ANY($1)
           AND (s.is_admin OR COALESCE(s.permissions, r.permissions) -> 'invoices' ?| array['view', 'view_own'])`,
        [[payment.createdBy, payment.salesPersonId].filter(Boolean)],
      );
      await notify(
        allowed.map((person) => person.id),
        `Payment of ${payment.currency} ${grouped(payment.amount, payment.currency)} recorded on ${payment.number}`,
        `/sales/invoices/${payment.invoiceId}`,
        { except: actorId ?? undefined, dedupeKey: `payment:${paymentId}`, email: true },
      );
    }
    if ((await settingValues(['paymentReceiptEmail'])).paymentReceiptEmail !== 'yes') return;
    const contact = await one<{ email: string; name: string; optedOut: boolean }>(
      `SELECT email, first_name AS name, email_opt_out ? 'documents' AS "optedOut" FROM contacts
       WHERE customer_id = $1 AND is_primary AND active`,
      [payment.customerId],
    );
    if (!contact?.email || contact.optedOut) return;
    if (mailConnected()) {
      await sendReceipt(payment.invoiceId, paymentId, noMail);
      await logActivity(null, 'payment.receipt_emailed', `${payment.number} to ${contact.email}`);
    } else {
      // Without a mailbox the text is held for a person to release, like other notices.
      await queueEmail(
        'payment_receipt',
        contact.email,
        {
          name: contact.name,
          company: await companyName(),
          number: payment.number,
          amount: `${payment.currency} ${grouped(payment.amount, payment.currency)}`,
          receipt: (await receiptFor(payment.invoiceId, paymentId)).number,
          portalUrl: portalUrl(),
        },
        `receipt:${paymentId}`,
      );
    }
  } catch (error) {
    await logActivity(null, 'payment.receipt_not_sent', `payment #${paymentId}: ${(error as Error).message.slice(0, 200)}`);
  }
}

export interface StatementData {
  company: string;
  from: string | null;
  to: string | null;
  rows: { currency: string; date: string; detail: string; charge: string; credit: string; balance: string }[];
}

export async function sendStatement(customerId: number, data: StatementData, pdf: Buffer, input: MailInput) {
  const { to, names } = await chosenRecipients(customerId, null, input.contactIds);
  const { companyName: company = '', dateFormat } = await companyProfile();
  const period = data.from || data.to ? ` for ${formatDate(data.from, dateFormat) || 'the start'} to ${formatDate(data.to, dateFormat) || 'today'}` : '';
  await deliver(
    to,
    input.subject || `Statement of account from ${company}`,
    [`Hello ${names},`, input.message || `Your statement of account${period} is attached.`, `Thank you,\n${company}`].join('\n\n'),
    [{ filename: 'statement.pdf', content: pdf }],
    input.cc,
  );
  return { to };
}
