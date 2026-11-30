'use client';

// Numbering, document defaults, receipts and reminders. Shown under Finance setup.
import { useState } from 'react';
import { Panel } from '@/components/crm';
import { taxLabel, type Lookups } from '@/components/sales';
import { Alert, Field, Form } from '@/components/ui';
import { api, useApi } from '@/lib/api';

const KINDS = [
  ['invoice', 'Invoices', 'Days to pay'],
  ['estimate', 'Estimates', 'Days valid'],
  ['proposal', 'Proposals', 'Days open'],
  ['credit_note', 'Credit notes', null],
] as const;
type Kind = (typeof KINDS)[number][0];

interface KindSettings {
  prefix: string;
  padding: number;
  nextNumber: number;
  dueDays: string;
  terms: string;
  note: string;
}
type Settings = Record<Kind, KindSettings> & {
  taxIds: number[];
  paymentReceiptEmail: 'yes' | 'no';
  invoiceDueSoonDays: string;
  proposalReminderDays: string;
  contractExpiryReminderDays: string;
  contractSignReminderDays: string;
};

const REMINDERS = [
  ['invoiceDueSoonDays', 'Remind about an unpaid invoice … days before it is due'],
  ['proposalReminderDays', 'Remind about an unanswered proposal … days before it closes'],
  ['contractExpiryReminderDays', 'Tell the client a signed contract ends … days before'],
  ['contractSignReminderDays', 'Remind about an unsigned contract every … days'],
] as const;

export function SalesSettings({ taxes }: { taxes: Lookups['taxes'] }) {
  const settings = useApi<Settings>('/finance/sales-settings');
  const [kind, setKind] = useState<Kind>('invoice');
  const data = settings.data;
  if (!data) return <Alert>{settings.error}</Alert>;
  const current = data[kind];
  const days = KINDS.find(([key]) => key === kind)![2];
  const save = async (body: object) => {
    await api('/finance/sales-settings', 'PUT', body);
    await settings.reload();
  };

  return (
    <div className="grid items-start gap-4 lg:grid-cols-2">
      <Panel title="Numbering and defaults">
        <select className="input w-auto" aria-label="Document type" value={kind} onChange={(event) => setKind(event.target.value as Kind)}>
          {KINDS.map(([key, label]) => (
            <option key={key} value={key}>
              {label}
            </option>
          ))}
        </select>
        <Form
          key={`${kind}-${current.nextNumber}-${current.prefix}`}
          submit="Save"
          done="Saved."
          onSubmit={(values) =>
            save({
              [kind]: {
                prefix: values.prefix,
                padding: Number(values.padding),
                // Left alone unless changed, so documents made meanwhile are not counted back.
                ...(Number(values.nextNumber) !== current.nextNumber ? { nextNumber: Number(values.nextNumber) } : {}),
                ...(days ? { dueDays: values.dueDays } : {}),
                terms: values.terms,
                note: values.note,
              },
            })
          }
        >
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="Prefix">
              <input className="input" name="prefix" maxLength={20} defaultValue={current.prefix} />
            </Field>
            <Field label="Digits">
              <input className="input" type="number" name="padding" min={1} max={10} required defaultValue={current.padding} />
            </Field>
            <Field label="Next number">
              <input className="input" type="number" name="nextNumber" min={1} required defaultValue={current.nextNumber} />
            </Field>
          </div>
          <p className="text-xs text-slate-500">
            The prefix may hold {'{YYYY}'}, {'{YY}'} or {'{FY}'} (April to March, such as 2026-27), taken from the document’s date. Documents already
            made keep their number. A number that exists is never used again.
          </p>
          {days && (
            <Field label={`${days} (empty: no date is filled in)`}>
              <input className="input" type="number" name="dueDays" min={0} max={999} defaultValue={current.dueDays} />
            </Field>
          )}
          <Field label="Usual note">
            <textarea className="input" name="note" rows={2} maxLength={5000} defaultValue={current.note} />
          </Field>
          <Field label="Usual terms">
            <textarea className="input" name="terms" rows={3} maxLength={5000} defaultValue={current.terms} />
          </Field>
        </Form>
      </Panel>

      <Panel title="Default tax, receipts and reminders">
        <Form
          submit="Save"
          done="Saved."
          onSubmit={(values, form) =>
            save({
              taxIds: new FormData(form).getAll('taxIds').map(Number),
              paymentReceiptEmail: values.paymentReceiptEmail === 'on' ? 'yes' : 'no',
              ...Object.fromEntries(REMINDERS.map(([key]) => [key, values[key] || '0'])),
            })
          }
        >
          <fieldset className="flex flex-wrap gap-3 text-sm">
            <legend className="font-medium">Taxes ticked on a new line</legend>
            {taxes.map((tax) => (
              <label key={tax.id} className="flex items-center gap-1">
                <input type="checkbox" name="taxIds" value={tax.id} defaultChecked={data.taxIds.includes(tax.id)} />
                {taxLabel(tax)}
              </label>
            ))}
          </fieldset>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" name="paymentReceiptEmail" defaultChecked={data.paymentReceiptEmail === 'yes'} /> Email a receipt to the client
            whenever a payment is recorded, including online payments
          </label>
          {REMINDERS.map(([key, label]) => (
            <Field key={key} label={`${label} (0: off)`}>
              <input className="input w-28" type="number" name={key} min={0} max={999} defaultValue={data[key]} />
            </Field>
          ))}
        </Form>
      </Panel>
    </div>
  );
}
