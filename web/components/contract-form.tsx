'use client';

import type { Lookups } from '@/components/sales';
import { TemplateBar } from '@/components/templates';
import { Field, Form } from '@/components/ui';
import { today } from '@/components/work';
import { api } from '@/lib/api';

export interface Contract {
  id: number;
  subject: string;
  customerId: number;
  customer: string;
  typeId: number | null;
  type: string | null;
  value: string;
  currencyId: number;
  currency: string;
  startDate: string;
  endDate: string | null;
  status: 'draft' | 'sent' | 'signed' | 'cancelled';
  expired: boolean;
  signedName: string | null;
  signedAt: string | null;
  content: string;
}
export type ContractLookups = Lookups & { contractTypes: { id: number; name: string }[] };

export function ContractForm({
  lookups,
  contract,
  readOnly,
  onSaved,
}: {
  lookups: ContractLookups;
  contract?: Contract;
  readOnly?: boolean;
  onSaved: (id: number) => void;
}) {
  return (
    <Form
      submit="Save contract"
      done={contract ? 'Saved.' : undefined}
      onSubmit={async (values) => {
        const saved = await api<{ id: number }>(contract ? `/contracts/${contract.id}` : '/contracts', contract ? 'PATCH' : 'POST', {
          subject: values.subject,
          customerId: Number(values.customerId),
          typeId: values.typeId ? Number(values.typeId) : null,
          value: values.value || '0',
          currencyId: Number(values.currencyId),
          startDate: values.startDate,
          endDate: values.endDate || null,
          content: values.content,
        });
        onSaved(saved.id);
      }}
    >
      <fieldset disabled={readOnly} className="space-y-3">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Subject">
            <input className="input" name="subject" required defaultValue={contract?.subject} />
          </Field>
          <Field label="Customer">
            <select className="input" name="customerId" required defaultValue={contract?.customerId ?? ''}>
              <option value="">Choose…</option>
              {contract && !lookups.customers.some((c) => c.id === contract.customerId) && <option value={contract.customerId}>{contract.customer}</option>}
              {lookups.customers.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Type">
            <select className="input" name="typeId" defaultValue={contract?.typeId ?? ''}>
              <option value="">None</option>
              {lookups.contractTypes.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
          </Field>
          <div className="grid grid-cols-[2fr_1fr] gap-2">
            <Field label="Value">
              <input className="input" name="value" inputMode="decimal" defaultValue={contract?.value ?? '0'} />
            </Field>
            <Field label="Currency">
              <select className="input" name="currencyId" defaultValue={contract?.currencyId ?? lookups.currencies[0]?.id}>
                {lookups.currencies.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.code}
                  </option>
                ))}
              </select>
            </Field>
          </div>
          <Field label="Start">
            <input className="input" type="date" name="startDate" required defaultValue={contract?.startDate ?? today()} />
          </Field>
          <Field label="End">
            <input className="input" type="date" name="endDate" defaultValue={contract?.endDate ?? ''} />
          </Field>
        </div>
        <TemplateBar kind="contract" target="content" />
        <Field label="Contract text">
          <textarea className="input" name="content" rows={14} defaultValue={contract?.content} />
        </Field>
        <p className="text-xs text-slate-500">
          These are filled in when you save: {'{{customer}} {{customerAddress}} {{company}} {{companyAddress}} {{subject}} {{value}} {{startDate}} {{endDate}} {{today}}'}
        </p>
      </fieldset>
    </Form>
  );
}
