'use client';

import { KINDS, money, taxLabel, type Doc, type KindPath } from '@/components/sales';
import { date } from '@/lib/format';
import { Logo } from '@/components/logo';

export type PaperDoc = Pick<
  Doc,
  | 'number' | 'issueDate' | 'dueDate' | 'status' | 'clientName' | 'clientAddress' | 'clientTaxNo' | 'shipTo' | 'signatureImage' | 'respondedBy' | 'subject' | 'lines'
  | 'subtotal' | 'discountTotal' | 'taxLines' | 'adjustment' | 'total' | 'currency' | 'settled' | 'balance' | 'notes' | 'terms'
  | 'body' | 'amountInWords' | 'paymentInstructions' | 'authorisedSignature' | 'payUrl'
> & { payments: Pick<Doc['payments'][number], 'paidOn' | 'mode' | 'reference' | 'amount'>[] };

/** The document as the customer sees it. This is also what prints. */
export function Paper({ kind, doc, company }: { kind: KindPath; doc: PaperDoc; company: Record<string, string> }) {
  const row = (label: string, value: string, strong = false) => (
    <div className={`flex justify-between gap-6 ${strong ? 'border-t border-slate-300 pt-1 font-semibold' : ''}`}>
      <span>{label}</span>
      <span>{value}</span>
    </div>
  );
  // The HSN/SAC column appears only when a line has a code.
  const coded = doc.lines.some((line) => line.hsn);
  // Grouped the same way as the totals (lakh and crore for rupees), without repeating the code.
  const figure = (value: string) => money(value, doc.currency).replace(`${doc.currency} `, '');

  return (
    <article className="card space-y-5 text-sm print:border-0 print:p-0">
      <header className="flex flex-wrap justify-between gap-4">
        <div>
          <Logo company={company} />
          <p className="text-lg font-semibold">{company.companyName || 'Your company name (set it in Settings)'}</p>
          <p className="whitespace-pre-wrap text-slate-600">{company.companyAddress}</p>
          <p className="text-slate-600">{company.companyPhone}</p>
          {company.companyTaxNumber && <p className="text-slate-600">Tax number: {company.companyTaxNumber}</p>}
        </div>
        <div className="text-right">
          <p className="text-lg font-semibold uppercase">{kind === 'invoices' ? 'Invoice' : KINDS[kind].one}</p>
          <p>{doc.number}</p>
          <p className="text-slate-600">Date: {date(doc.issueDate)}</p>
          {doc.dueDate && (
            <p className="text-slate-600">
              {KINDS[kind].due}: {date(doc.dueDate)}
            </p>
          )}
          {doc.status === 'draft' && <p className="font-semibold text-amber-700">DRAFT</p>}
          {doc.status === 'cancelled' && <p className="font-semibold text-red-700">CANCELLED</p>}
        </div>
      </header>
      <div className="flex flex-wrap gap-x-12 gap-y-3">
        <div>
          <p className="text-xs uppercase text-slate-500">To</p>
          <p className="font-medium">{doc.clientName}</p>
          <p className="whitespace-pre-wrap text-slate-600">{doc.clientAddress}</p>
          {doc.clientTaxNo && <p className="text-slate-600">Tax number: {doc.clientTaxNo}</p>}
        </div>
        {doc.shipTo && (
          <div>
            <p className="text-xs uppercase text-slate-500">Ship to</p>
            <p className="whitespace-pre-wrap text-slate-600">{doc.shipTo}</p>
          </div>
        )}
      </div>
      {doc.subject && <p className="font-medium">{doc.subject}</p>}
      {doc.body && <p className="whitespace-pre-wrap">{doc.body}</p>}
      <div className="overflow-x-auto">
        <table className="table">
          <thead>
            <tr>
              <th>Item</th>
              {coded && <th>HSN/SAC</th>}
              <th>Qty</th>
              <th>Rate</th>
              <th>Tax</th>
              <th className="text-right">Amount</th>
            </tr>
          </thead>
          <tbody>
            {doc.lines.map((line, index) => (
              <tr key={index}>
                <td>
                  {line.name}
                  {line.description && <span className="block text-xs text-slate-500">{line.description}</span>}
                </td>
                {coded && <td>{line.hsn}</td>}
                <td>
                  {line.quantity.replace(/\.?0+$/, '')} {line.unit}
                </td>
                <td>{figure(line.rate)}</td>
                <td>{line.taxes.map(taxLabel).join(', ') || '—'}</td>
                <td className="text-right">{figure(line.amount)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="ml-auto max-w-xs space-y-1">
        {row('Subtotal', figure(doc.subtotal))}
        {doc.discountTotal !== '0.00' && row('Discount', `−${figure(doc.discountTotal)}`)}
        {doc.taxLines.map((tax) => (
          <div key={`${tax.name}${tax.rate}`}>{row(taxLabel(tax), figure(tax.amount))}</div>
        ))}
        {doc.adjustment !== '0.00' && row('Adjustment', figure(doc.adjustment))}
        {row('Total', money(doc.total, doc.currency), true)}
        {(kind === 'invoices' || kind === 'credit-notes') && doc.settled !== '0.00' && (
          <>
            {row(kind === 'invoices' ? 'Paid or credited' : 'Used or refunded', figure(doc.settled))}
            {row(kind === 'invoices' ? 'Balance due' : 'Credit left', money(doc.balance, doc.currency), true)}
          </>
        )}
      </div>
      <p className="italic">Amount in words: {doc.amountInWords}</p>
      {doc.payments.length > 0 && (
        <div>
          <p className="text-xs uppercase text-slate-500">Payments received</p>
          <ul>
            {doc.payments.map((payment, index) => (
              <li key={index}>
                {[date(payment.paidOn), money(payment.amount, doc.currency), payment.mode, payment.reference].filter(Boolean).join(' · ')}
              </li>
            ))}
          </ul>
        </div>
      )}
      {doc.paymentInstructions.length > 0 && (
        <div>
          <p className="text-xs uppercase text-slate-500">How to pay</p>
          {doc.paymentInstructions.map((mode) => (
            <p key={mode.name} className="whitespace-pre-wrap">
              <span className="font-medium">{mode.name}</span>
              {'\n'}
              {mode.description}
            </p>
          ))}
        </div>
      )}
      {doc.payUrl && (
        <p>
          Pay online:{' '}
          <a className="text-indigo-700 hover:underline" href={doc.payUrl}>
            {doc.payUrl}
          </a>
        </p>
      )}
      {doc.notes && <p className="whitespace-pre-wrap">{doc.notes}</p>}
      {doc.terms && <p className="whitespace-pre-wrap text-slate-600">{doc.terms}</p>}
      {doc.signatureImage && (
        <div>
          <p className="text-xs uppercase text-slate-500">Signature{doc.respondedBy ? ` of ${doc.respondedBy}` : ''}</p>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={doc.signatureImage} alt="Drawn signature" className="max-h-24" />
        </div>
      )}
      {doc.authorisedSignature && (
        <div className="ml-auto w-48">
          <p className="font-medium">For {company.companyName}</p>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={doc.authorisedSignature} alt="Authorised signature" className="max-h-16" />
          <p>Authorised signatory</p>
        </div>
      )}
    </article>
  );
}
