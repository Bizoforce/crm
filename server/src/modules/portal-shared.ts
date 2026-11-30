// What people outside the company may see of a document, and how they answer a quote.
import { one, query, transaction } from '../lib/db.js';
import { HttpError, logActivity } from '../lib/http.js';
import { notify } from '../lib/notify.js';
import { companyProfile } from '../lib/company.js';
import { select } from './sales.js';
import { amountInWords } from '../lib/words.js';
import { authorisedSignature } from './branding.js';
import { availableProviders } from './online-payments.js';
import { webOrigin } from '../lib/tenant.js';

const PATHS = { proposal: 'proposals', estimate: 'estimates', invoice: 'invoices', credit_note: 'credit-notes' } as const;

/** What the printed page carries besides the document itself: words, how to pay and the signature. */
export async function printExtras(document: { kind: string; status: string; total: string; balance: string; currency: string }, documentId: number) {
  const invoice = document.kind === 'invoice';
  const owing = invoice && document.status === 'sent' && Number(document.balance) > 0;
  return {
    amountInWords: amountInWords(document.total, document.currency),
    payments: invoice
      ? await query<{ paidOn: string; mode: string; reference: string; amount: string }>(
          'SELECT paid_on AS "paidOn", mode, reference, amount::text AS amount FROM payments WHERE invoice_id = $1 ORDER BY paid_on, id',
          [documentId],
        )
      : [],
    paymentInstructions:
      invoice && document.status !== 'cancelled' && Number(document.balance) > 0
        ? await query<{ name: string; description: string }>(
            "SELECT name, description FROM payment_modes WHERE active AND on_invoice AND description <> '' ORDER BY id",
          )
        : [],
    authorisedSignature: await authorisedSignature(),
    // The portal by default; an emailed copy or a private link replaces it with the link itself.
    payUrl: owing && (await availableProviders(document.currency)).length > 0 ? `${webOrigin()}/portal` : '',
  };
}

/** Only the fields printed on the document. Nothing about staff, leads or linked records. */
export async function outsideDocument(documentId: number) {
  const summary = (await one<Record<string, unknown> & { kind: keyof typeof PATHS }>(`${select} WHERE d.id = $1`, [documentId]))!;
  const { customerId: _customer, leadId: _lead, id: _id, currencyId: _currency, ...shown } = summary;
  const body = await one(
    `SELECT client_address AS "clientAddress", client_tax_no AS "clientTaxNo", ship_to AS "shipTo", subtotal::text AS subtotal,
       discount_total::text AS "discountTotal", tax_lines AS "taxLines", adjustment::text AS adjustment, notes, terms,
       responded_by AS "respondedBy", signature_image AS "signatureImage", updated_at::text AS version, body AS "body"
     FROM documents WHERE id = $1`,
    [documentId],
  );
  const lines = await query(
    `SELECT name, description, hsn, quantity::text AS quantity, unit, rate::text AS rate, amount::text AS amount, taxes
     FROM document_lines WHERE document_id = $1 ORDER BY position`,
    [documentId],
  );
  const company = await companyProfile();
  const extras = await printExtras(summary as unknown as Parameters<typeof printExtras>[0], documentId);
  return { ...shown, ...body, ...extras, path: PATHS[summary.kind], lines, company };
}

/** Accepts or declines a sent estimate or proposal, once. */
export async function respond(documentId: number, answer: 'accepted' | 'declined', name: string, ip: string, signature = '', version = '') {
  await transaction(async (client) => {
    const row = (
      await client.query(
        `SELECT kind, status, (due_date IS NOT NULL AND due_date < company_today()) AS expired, updated_at::text AS version FROM documents WHERE id = $1 FOR UPDATE`,
        [documentId],
      )
    ).rows[0];
    if (!['estimate', 'proposal'].includes(row.kind)) throw new HttpError(409, 'This document cannot be answered');
    if (row.status !== 'sent') throw new HttpError(409, 'This has already been answered');
    if (version && version !== row.version) throw new HttpError(409, 'This was changed after you opened it. Reload and read it again.');
    if (row.expired) throw new HttpError(409, 'This offer has expired');
    await client.query(
      'UPDATE documents SET status = $2, responded_by = $3, responded_at = now(), responded_ip = $4, signature_image = $5 WHERE id = $1',
      [documentId, answer, name, ip, signature || null],
    );
  });
  await logActivity(null, `document.${answer}`, `#${documentId} by ${name}`);
  const doc = (await one<{ createdBy: number | null; kind: keyof typeof PATHS }>('SELECT created_by AS "createdBy", kind FROM documents WHERE id = $1', [documentId]))!;
  await notify([doc.createdBy], `${name} ${answer} your ${doc.kind}`, `/sales/${PATHS[doc.kind]}/${documentId}`);
}
