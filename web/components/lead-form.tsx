'use client';

import { useState } from 'react';

import { CustomInputs, readCustom, readTags, type Custom, type Lookups } from '@/components/crm';
import { Field, Form } from '@/components/ui';
import { api } from '@/lib/api';

export interface Lead {
  id: number;
  name: string;
  company: string;
  title: string;
  email: string;
  phone: string;
  website: string;
  address: string;
  city: string;
  state: string;
  zip: string;
  country: string;
  value: string;
  description: string;
  statusId: number;
  sourceId: number | null;
  assignedTo: number | null;
  status: string;
  statusColor: string;
  source: string | null;
  assignee: string | null;
  lost: boolean;
  junk: boolean;
  tags: string[];
  custom: Custom;
  customerId: number | null;
  convertedAt: string | null;
  createdAt: string;
  lastContactedAt: string | null;
}

const TEXT_FIELDS = [
  ['name', 'Name'],
  ['company', 'Company'],
  ['title', 'Job title'],
  ['email', 'Email'],
  ['phone', 'Phone'],
  ['website', 'Website'],
  ['address', 'Address'],
  ['city', 'City'],
  ['state', 'State'],
  ['zip', 'Postal code'],
  ['country', 'Country'],
] as const;

export function LeadForm({
  lookups,
  lead,
  readOnly,
  defaultAssignee,
  onSaved,
}: {
  lookups: Lookups;
  lead?: Lead;
  readOnly?: boolean;
  defaultAssignee?: number;
  onSaved: (id: number) => void;
}) {
  const [same, setSame] = useState<{ leads: { id: number; name: string }[]; contacts: { customerId: number; name: string }[] } | null>(null);
  /** A warning only: the lead can still be saved. */
  const checkDuplicates = async (form: HTMLFormElement) => {
    const data = new FormData(form);
    const query = new URLSearchParams({ email: String(data.get('email') ?? ''), phone: String(data.get('phone') ?? '') });
    if (lead) query.set('exclude', String(lead.id));
    setSame(await api<NonNullable<typeof same>>(`/leads/duplicates?${query}`).catch(() => null));
  };
  return (
    <Form
      submit="Save lead"
      done={lead ? 'Saved.' : undefined}
      onSubmit={async (values, form) => {
        const body = {
          ...Object.fromEntries(TEXT_FIELDS.map(([key]) => [key, values[key]])),
          value: values.value || '0',
          description: values.description,
          statusId: Number(values.statusId),
          sourceId: values.sourceId ? Number(values.sourceId) : null,
          assignedTo: values.assignedTo ? Number(values.assignedTo) : null,
          tags: readTags(values.tags),
          custom: readCustom(lookups, 'lead', form),
        };
        const saved = await api<{ id: number }>(lead ? `/leads/${lead.id}` : '/leads', lead ? 'PATCH' : 'POST', body);
        onSaved(saved.id);
      }}
    >
      <fieldset
        disabled={readOnly}
        className="space-y-3"
        onBlur={(event) => {
          const input = event.target as unknown as HTMLInputElement;
          if (input.name === 'email' || input.name === 'phone') checkDuplicates(input.form!);
        }}
      >
        {same && same.leads.length + same.contacts.length > 0 && (
          <p role="status" className="rounded-md bg-amber-100 p-2 text-sm">
            Same email or phone already on:{' '}
            {same.leads.map((item) => (
              <a key={`l${item.id}`} className="mr-2 underline" href={`/leads/${item.id}`} target="_blank" rel="noreferrer">
                lead {item.name}
              </a>
            ))}
            {same.contacts.map((item, index) => (
              <a key={`c${index}`} className="mr-2 underline" href={`/customers/${item.customerId}`} target="_blank" rel="noreferrer">
                contact {item.name}
              </a>
            ))}
          </p>
        )}
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Status">
            <select className="input" name="statusId" defaultValue={lead?.statusId ?? lookups.statuses[0]?.id}>
              {lookups.statuses.map((status) => (
                <option key={status.id} value={status.id}>
                  {status.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Source">
            <select className="input" name="sourceId" defaultValue={lead?.sourceId ?? ''}>
              <option value="">—</option>
              {lookups.sources.map((source) => (
                <option key={source.id} value={source.id}>
                  {source.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Assigned to">
            <select className="input" name="assignedTo" defaultValue={(lead ? lead.assignedTo : defaultAssignee) ?? ''}>
              <option value="">Nobody</option>
              {lookups.staff.map((person) => (
                <option key={person.id} value={person.id}>
                  {person.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Expected value">
            <input className="input" name="value" inputMode="decimal" pattern="\d{1,13}(\.\d{1,2})?" defaultValue={lead?.value} />
          </Field>
          {TEXT_FIELDS.map(([key, label]) => (
            <Field key={key} label={label}>
              <input className="input" name={key} type={key === 'email' ? 'email' : 'text'} required={key === 'name'} defaultValue={lead?.[key]} />
            </Field>
          ))}
          <Field label="Tags (comma separated)">
            <input className="input" name="tags" defaultValue={lead?.tags.join(', ')} />
          </Field>
        </div>
        <Field label="Description">
          <textarea className="input" name="description" rows={3} defaultValue={lead?.description} />
        </Field>
        <CustomInputs lookups={lookups} entity="lead" values={lead?.custom} />
      </fieldset>
    </Form>
  );
}
