'use client';

// Shared by the proposal, estimate, invoice and credit note screens.
import { useState } from 'react';
import { Alert, Field } from '@/components/ui';
import { today } from '@/components/work';
import { api } from '@/lib/api';
import type { Named } from '@/components/crm';
import { TemplateBar } from '@/components/templates';

export const KINDS = {
  proposals: { title: 'Proposals', one: 'proposal', feature: 'proposals', due: 'Open until', states: ['draft', 'sent', 'accepted', 'declined', 'expired'] },
  estimates: { title: 'Estimates', one: 'estimate', feature: 'estimates', due: 'Valid until', states: ['draft', 'sent', 'accepted', 'declined', 'expired'] },
  invoices: { title: 'Invoices', one: 'invoice', feature: 'invoices', due: 'Due date', states: ['draft', 'unpaid', 'partially_paid', 'paid', 'overdue', 'cancelled'] },
  'credit-notes': { title: 'Credit notes', one: 'credit note', feature: 'credit_notes', due: null, states: ['draft', 'open', 'closed', 'cancelled'] },
} as const;
export type KindPath = keyof typeof KINDS;
export const isKind = (value: string): value is KindPath => Object.hasOwn(KINDS, value);

export const STATE_LABEL: Record<string, string> = {
  draft: 'Draft',
  sent: 'Sent',
  accepted: 'Accepted',
  declined: 'Declined',
  expired: 'Expired',
  unpaid: 'Unpaid',
  partially_paid: 'Partly paid',
  paid: 'Paid',
  overdue: 'Overdue',
  open: 'Open',
  closed: 'Closed',
  cancelled: 'Cancelled',
};
const TONE: Record<string, string> = {
  paid: 'bg-green-50 text-green-700',
  accepted: 'bg-green-50 text-green-700',
  overdue: 'bg-red-50 text-red-700',
  declined: 'bg-red-50 text-red-700',
  partially_paid: 'bg-amber-50 text-amber-700',
};
export const State = ({ state }: { state: string }) => (
  <span className={`rounded px-1.5 py-0.5 text-xs ${TONE[state] ?? 'bg-slate-100 text-slate-700'}`}>{STATE_LABEL[state] ?? state}</span>
);

export interface Lookups {
  currencies: { id: number; code: string; symbol: string; isBase: boolean }[];
  taxes: { id: number; name: string; rate: string }[];
  modes: { id: number; name: string; active: boolean; description: string; onInvoice: boolean }[];
  items: { id: number; name: string; description: string; rate: string; unit: string; taxIds: number[]; hsn: string }[];
  customers: Named[];
  leads: Named[];
  company: Record<string, string>;
  staff: Named[];
  defaults: Record<'proposal' | 'estimate' | 'invoice' | 'credit_note', { dueDays: number | null; terms: string; note: string }> & { taxIds: number[] };
}

export interface Doc {
  id: number;
  number: string;
  status: string;
  state: string;
  customerId: number | null;
  leadId: number | null;
  clientName: string;
  clientAddress: string;
  shipTo: string;
  repeatEvery: number | null;
  repeatUnit: 'day' | 'week' | 'month' | 'year' | null;
  repeatUntil: string | null;
  repeatedFrom: number | null;
  noReminders: boolean;
  sendOn: string | null;
  signatureImage: string | null;
  respondedBy: string | null;
  clientTaxNo: string;
  subject: string;
  currencyId: number;
  currency: string;
  issueDate: string;
  dueDate: string | null;
  discountType: 'percent' | 'amount';
  discountValue: string;
  adjustment: string;
  subtotal: string;
  discountTotal: string;
  taxLines: { name: string; rate: string; amount: string }[];
  taxTotal: string;
  total: string;
  settled: string;
  balance: string;
  notes: string;
  terms: string;
  lines: { name: string; description: string; hsn: string; quantity: string; unit: string; rate: string; amount: string; taxes: { name: string; rate: string }[] }[];
  payments: { id: number; amount: string; paidOn: string; mode: string; reference: string; note: string }[];
  salesPersonId: number | null;
  salesPerson: string | null;
  /** Addresses typed for this document only; empty means the customer's own. */
  billingAddress: string;
  shippingAddress: string;
  internalNote: string;
  body: string;
  repeatAutoSend: boolean;
  projectId: number | null;
  project: string | null;
  projectByHand: boolean;
  amountInWords: string;
  paymentInstructions: { name: string; description: string }[];
  authorisedSignature: string | null;
  payUrl: string;
  credits: { id: number; amount: string; creditNoteId: number; invoiceId: number; creditNote: string; invoice: string }[];
  refunds: { id: number; amount: string; refundedOn: string; mode: string; note: string }[];
  linked: { href: string; number: string }[];
  editable: boolean;
  deletable: boolean;
  used: boolean;
  converted: boolean;
}

/** Formats a decimal string with digit grouping, without turning it into a float first. */
export const money = (value: string, currency?: string) => {
  const [whole, paise = '00'] = value.replace('-', '').split('.');
  const format = currency === 'INR' ? 'en-IN' : 'en-US';
  return `${value.startsWith('-') ? '−' : ''}${currency ? `${currency} ` : ''}${BigInt(whole).toLocaleString(format)}.${paise}`;
};

const trim = (value: string) => value.replace(/\.?0+$/, '');
export const taxLabel = (tax: { name: string; rate: string }) => `${tax.name} ${tax.rate.includes('.') ? trim(tax.rate) : tax.rate}%`;

interface Line {
  key: number;
  name: string;
  description: string;
  quantity: string;
  unit: string;
  rate: string;
  taxIds: number[];
  hsn: string;
}
let nextKey = 1;
const blank = (taxIds: number[] = []): Line => ({ key: nextKey++, name: '', description: '', quantity: '1', unit: '', rate: '', taxIds, hsn: '' });
const daysAfter = (date: string, days: number) => new Date(Date.parse(date) + days * 86_400_000).toISOString().slice(0, 10);
const KIND_KEY = { proposals: 'proposal', estimates: 'estimate', invoices: 'invoice', 'credit-notes': 'credit_note' } as const;

export function DocumentForm({
  kind,
  lookups,
  doc,
  preset,
  onSaved,
}: {
  kind: KindPath;
  lookups: Lookups;
  doc?: Doc;
  preset?: { customerId?: number; leadId?: number };
  onSaved: (id: number) => void;
}) {
  // A saved line remembers tax names and rates; match them back to today's tax list.
  const taxIdsFor = (taxes: { name: string; rate: string }[]) =>
    taxes.flatMap((tax) => lookups.taxes.filter((t) => t.name === tax.name && Number(t.rate) === Number(tax.rate)).map((t) => t.id));
  const missingTax = doc?.lines.some((line) => taxIdsFor(line.taxes).length !== line.taxes.length);

  // The company's usual wording, due days and tax, offered on a new document.
  const defaults = doc ? null : lookups.defaults[KIND_KEY[kind]];
  const defaultTaxes = doc ? [] : lookups.defaults.taxIds.filter((taxId) => lookups.taxes.some((tax) => tax.id === taxId));

  const [lines, setLines] = useState<Line[]>(() =>
    doc
      ? doc.lines.map((line) => ({
          key: nextKey++,
          name: line.name,
          description: line.description,
          quantity: trim(line.quantity),
          unit: line.unit,
          rate: line.rate,
          taxIds: taxIdsFor(line.taxes),
          hsn: line.hsn,
        }))
      : [blank(defaultTaxes)],
  );
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const update = (key: number, change: Partial<Line>) => setLines((all) => all.map((line) => (line.key === key ? { ...line, ...change } : line)));
  const move = (index: number, by: -1 | 1) =>
    setLines((all) => {
      const next = [...all];
      [next[index], next[index + by]] = [next[index + by], next[index]];
      return next;
    });

  return (
    <form
      className="space-y-4"
      onSubmit={async (event) => {
        event.preventDefault();
        const values = Object.fromEntries(new FormData(event.currentTarget)) as Record<string, string>;
        setBusy(true);
        setError('');
        try {
          const [type, partyId] = (values.party ?? '').split(':');
          const body = {
            customerId: type === 'c' ? Number(partyId) : null,
            leadId: type === 'l' ? Number(partyId) : null,
            subject: values.subject,
            currencyId: Number(values.currencyId),
            issueDate: values.issueDate,
            dueDate: values.dueDate || null,
            discountType: values.discountType,
            discountValue: values.discountValue || '0',
            adjustment: values.adjustment || '0',
            notes: values.notes,
            terms: values.terms,
            salesPersonId: values.salesPersonId ? Number(values.salesPersonId) : null,
            billingAddress: values.billingAddress,
            shippingAddress: values.shippingAddress,
            internalNote: values.internalNote,
            body: values.body ?? '',
            lines: lines.map(({ key: _key, ...line }) => line),
          };
          const saved = await api<{ id: number }>(doc ? `/sales/${kind}/${doc.id}` : `/sales/${kind}`, doc ? 'PUT' : 'POST', body);
          onSaved(saved.id);
        } catch (reason) {
          setError((reason as Error).message);
        } finally {
          setBusy(false);
        }
      }}
    >
      {missingTax && <Alert>A tax used here no longer exists. Choose taxes again before saving.</Alert>}
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label={kind === 'proposals' ? 'Customer or lead' : 'Customer'}>
          <select
            className="input"
            name="party"
            required
            defaultValue={
              doc?.customerId ? `c:${doc.customerId}` : doc?.leadId ? `l:${doc.leadId}` : preset?.customerId ? `c:${preset.customerId}` : preset?.leadId ? `l:${preset.leadId}` : ''
            }
          >
            <option value="">Choose…</option>
            <optgroup label="Customers">
              {lookups.customers.map((c) => (
                <option key={c.id} value={`c:${c.id}`}>
                  {c.name}
                </option>
              ))}
            </optgroup>
            {kind === 'proposals' && (
              <optgroup label="Leads">
                {lookups.leads.map((l) => (
                  <option key={l.id} value={`l:${l.id}`}>
                    {l.name}
                  </option>
                ))}
              </optgroup>
            )}
          </select>
        </Field>
        <Field label="Subject">
          <input className="input" name="subject" defaultValue={doc?.subject} />
        </Field>
        <Field label="Date">
          <input className="input" type="date" name="issueDate" required defaultValue={doc?.issueDate ?? today()} />
        </Field>
        {KINDS[kind].due && (
          <Field label={KINDS[kind].due!}>
            <input
              className="input"
              type="date"
              name="dueDate"
              defaultValue={doc ? (doc.dueDate ?? '') : defaults?.dueDays != null ? daysAfter(today(), defaults.dueDays) : ''}
            />
          </Field>
        )}
        <Field label="Sales person">
          <select className="input" name="salesPersonId" defaultValue={doc?.salesPersonId ?? ''}>
            <option value="">None</option>
            {doc?.salesPersonId && !lookups.staff.some((person) => person.id === doc.salesPersonId) && (
              <option value={doc.salesPersonId}>{doc.salesPerson}</option>
            )}
            {lookups.staff.map((person) => (
              <option key={person.id} value={person.id}>
                {person.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Currency">
          <select className="input" name="currencyId" defaultValue={doc?.currencyId ?? lookups.currencies[0]?.id}>
            {lookups.currencies.map((currency) => (
              <option key={currency.id} value={currency.id}>
                {currency.code}
              </option>
            ))}
          </select>
        </Field>
      </div>
      <details open={!!(doc?.billingAddress || doc?.shippingAddress)}>
        <summary className="cursor-pointer text-sm font-medium">Different billing or shipping address for this document</summary>
        <div className="mt-2 grid gap-3 sm:grid-cols-2">
          <Field label="Billing address (empty: the customer's)">
            <textarea className="input" name="billingAddress" rows={2} maxLength={1000} defaultValue={doc?.billingAddress} />
          </Field>
          <Field label="Shipping address (empty: the customer's)">
            <textarea className="input" name="shippingAddress" rows={2} maxLength={1000} defaultValue={doc?.shippingAddress} />
          </Field>
        </div>
      </details>
      {kind === 'proposals' && (
        <Field label="Proposal text">
          <textarea className="input" name="body" rows={10} defaultValue={doc?.body} />
          <span className="block text-xs text-slate-500">
            Plain text. These are filled in when you save: {'{{customer}} {{customerAddress}} {{company}} {{subject}} {{value}} {{startDate}} {{endDate}} {{today}}'}
          </span>
        </Field>
      )}

      <div className="space-y-3">
        {lines.map((line, index) => (
          <fieldset key={line.key} className="space-y-2 rounded-md border border-slate-200 p-3">
            <legend className="px-1 text-sm font-medium">Line {index + 1}</legend>
            {lookups.items.length > 0 && (
              <select
                className="input"
                aria-label={`Fill line ${index + 1} from an item`}
                value=""
                onChange={(event) => {
                  const item = lookups.items.find((i) => i.id === Number(event.target.value));
                  if (item) {
                    update(line.key, { name: item.name, description: item.description, rate: item.rate, unit: item.unit, taxIds: item.taxIds, hsn: item.hsn });
                  }
                }}
              >
                <option value="">Fill from an item…</option>
                {lookups.items.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name} ({item.rate})
                  </option>
                ))}
              </select>
            )}
            <div className="grid gap-2 sm:grid-cols-[3fr_1fr_1fr_1fr]">
              <input className="input" required placeholder="Item" aria-label="Item" value={line.name} onChange={(e) => update(line.key, { name: e.target.value })} />
              <input className="input" required placeholder="Qty" aria-label="Quantity" inputMode="decimal" value={line.quantity} onChange={(e) => update(line.key, { quantity: e.target.value })} />
              <input className="input" placeholder="Unit" aria-label="Unit" value={line.unit} onChange={(e) => update(line.key, { unit: e.target.value })} />
              <input className="input" required placeholder="Rate" aria-label="Rate" inputMode="decimal" value={line.rate} onChange={(e) => update(line.key, { rate: e.target.value })} />
            </div>
            <div className="grid gap-2 sm:grid-cols-[4fr_1fr]">
              <input className="input" placeholder="Description" aria-label="Description" value={line.description} onChange={(e) => update(line.key, { description: e.target.value })} />
              <input className="input" placeholder="HSN/SAC" aria-label="HSN or SAC code" maxLength={20} value={line.hsn} onChange={(e) => update(line.key, { hsn: e.target.value })} />
            </div>
            <div className="flex flex-wrap items-center gap-3 text-sm">
              {lookups.taxes.map((tax) => (
                <label key={tax.id} className="flex items-center gap-1">
                  <input
                    type="checkbox"
                    checked={line.taxIds.includes(tax.id)}
                    onChange={(e) => update(line.key, { taxIds: e.target.checked ? [...line.taxIds, tax.id] : line.taxIds.filter((t) => t !== tax.id) })}
                  />
                  {taxLabel(tax)}
                </label>
              ))}
              {lines.length > 1 && (
                <span className="ml-auto flex gap-3">
                  {index > 0 && (
                    <button type="button" className="text-indigo-700 hover:underline" aria-label={`Move line ${index + 1} up`} onClick={() => move(index, -1)}>
                      Move up
                    </button>
                  )}
                  {index < lines.length - 1 && (
                    <button type="button" className="text-indigo-700 hover:underline" aria-label={`Move line ${index + 1} down`} onClick={() => move(index, 1)}>
                      Move down
                    </button>
                  )}
                  <button type="button" className="text-red-700 hover:underline" onClick={() => setLines(lines.filter((l) => l.key !== line.key))}>
                    Remove line
                  </button>
                </span>
              )}
            </div>
          </fieldset>
        ))}
        <button type="button" className="btn-light" onClick={() => setLines([...lines, blank(defaultTaxes)])}>
          Add line
        </button>
      </div>

      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Discount type">
          <select className="input" name="discountType" defaultValue={doc?.discountType ?? 'percent'}>
            <option value="percent">Percent</option>
            <option value="amount">Fixed amount</option>
          </select>
        </Field>
        <Field label="Discount (before tax)">
          <input className="input" name="discountValue" inputMode="decimal" defaultValue={doc?.discountValue ?? '0'} />
        </Field>
        <Field label="Adjustment (+ or −)">
          <input className="input" name="adjustment" inputMode="decimal" defaultValue={doc?.adjustment ?? '0'} />
        </Field>
      </div>
      <Field label="Notes">
        <textarea className="input" name="notes" rows={2} defaultValue={doc?.notes ?? defaults?.note} />
      </Field>
      <TemplateBar kind="terms" target="terms" />
      <Field label="Terms">
        <textarea className="input" name="terms" rows={2} defaultValue={doc?.terms ?? defaults?.terms} />
      </Field>
      <Field label="Internal note (staff only, never printed)">
        <textarea className="input" name="internalNote" rows={2} defaultValue={doc?.internalNote} />
      </Field>
      <Alert>{error}</Alert>
      <p className="text-xs text-slate-500">Totals are calculated when you save.</p>
      <button className="btn" disabled={busy}>
        {busy ? 'Working…' : 'Save'}
      </button>
    </form>
  );
}
