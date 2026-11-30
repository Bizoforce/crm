'use client';

import { CustomInputs, readCustom, readTags, type Custom, type Lookups } from '@/components/crm';
import { Field, Form, useCan } from '@/components/ui';
import { api } from '@/lib/api';

export interface Customer {
  id: number;
  company: string;
  vat: string;
  phone: string;
  website: string;
  address: string;
  city: string;
  state: string;
  zip: string;
  country: string;
  billingAddress: string;
  shippingAddress: string;
  active: boolean;
  custom: Custom;
  tags: string[];
  groupIds: number[];
  adminIds: number[];
}

const TEXT_FIELDS = [
  ['company', 'Company'],
  ['vat', 'Tax number'],
  ['phone', 'Phone'],
  ['website', 'Website'],
  ['address', 'Address'],
  ['city', 'City'],
  ['state', 'State'],
  ['zip', 'Postal code'],
  ['country', 'Country'],
] as const;

export function CustomerForm({ lookups, customer, onSaved }: { lookups: Lookups; customer?: Customer; onSaved: (id: number) => void }) {
  const can = useCan();
  const mayAssign = can('customers', 'view') && can('customers', 'edit');
  const readOnly = !!customer && !can('customers', 'edit');

  return (
    <Form
      submit="Save customer"
      done={customer ? 'Saved.' : undefined}
      onSubmit={async (values, form) => {
        const data = new FormData(form);
        const body = {
          ...Object.fromEntries(TEXT_FIELDS.map(([key]) => [key, values[key]])),
          billingAddress: values.billingAddress,
          shippingAddress: values.shippingAddress,
          active: data.has('active'),
          groupIds: data.getAll('groupIds').map(Number),
          ...(mayAssign && (customer || data.has('adminIds')) ? { adminIds: data.getAll('adminIds').map(Number) } : {}),
          tags: readTags(values.tags),
          custom: readCustom(lookups, 'customer', form),
        };
        const saved = await api<{ id: number }>(customer ? `/customers/${customer.id}` : '/customers', customer ? 'PATCH' : 'POST', body);
        onSaved(saved.id);
      }}
    >
      <fieldset disabled={readOnly} className="space-y-3">
        <div className="grid gap-3 sm:grid-cols-2">
          {TEXT_FIELDS.map(([key, label]) => (
            <Field key={key} label={label}>
              <input className="input" name={key} required={key === 'company'} defaultValue={customer?.[key]} />
            </Field>
          ))}
          <Field label="Tags (comma separated)">
            <input className="input" name="tags" defaultValue={customer?.tags.join(', ')} />
          </Field>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Billing address (if different)">
            <textarea className="input" name="billingAddress" rows={3} maxLength={1000} defaultValue={customer?.billingAddress} />
          </Field>
          <Field label="Shipping address (if goods go elsewhere)">
            <textarea className="input" name="shippingAddress" rows={3} maxLength={1000} defaultValue={customer?.shippingAddress} />
          </Field>
        </div>
        <p className="text-xs text-slate-500">New and re-saved documents use these. Documents already issued keep the address they had.</p>
        <CustomInputs lookups={lookups} entity="customer" values={customer?.custom} />
        {lookups.groups.length > 0 && (
          <fieldset className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
            <legend className="mb-1 font-medium">Groups</legend>
            {lookups.groups.map((group) => (
              <label key={group.id} className="flex items-center gap-1">
                <input type="checkbox" name="groupIds" value={group.id} defaultChecked={customer?.groupIds.includes(group.id)} />
                {group.name}
              </label>
            ))}
          </fieldset>
        )}
        {mayAssign && (
          <fieldset className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
            <legend className="mb-1 font-medium">Looked after by{customer ? '' : ' (you, if none chosen)'}</legend>
            {lookups.staff.map((person) => (
              <label key={person.id} className="flex items-center gap-1">
                <input type="checkbox" name="adminIds" value={person.id} defaultChecked={customer?.adminIds.includes(person.id)} />
                {person.name}
              </label>
            ))}
          </fieldset>
        )}
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" name="active" defaultChecked={customer?.active ?? true} /> Active
        </label>
      </fieldset>
    </Form>
  );
}
