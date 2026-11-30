'use client';

import { ContactPrivacy } from '@/components/contact-privacy';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { CustomInputs, DeleteRecord, Notes, Panel, readCustom, type Custom, type Lookups, type Note } from '@/components/crm';
import { CustomerForm, type Customer } from '@/components/customer-form';
import { PortalAccess } from '@/components/portal-access';
import { CustomerTickets } from '@/components/support';
import { RelatedWork } from '@/components/work';
import { Alert, Field, Form, Page, useCan } from '@/components/ui';
import { api, useApi } from '@/lib/api';
import { Attachments } from '@/components/attachments';
import { Vault } from '@/components/vault';
import { CustomerRecords } from '@/components/related';

interface Contact {
  id: number;
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  title: string;
  isPrimary: boolean;
  active: boolean;
  custom: Custom;
}
type Detail = Customer & { contacts: Contact[]; notes: Note[] };

function Contacts({ customer, lookups, reload }: { customer: Detail; lookups: Lookups; reload: () => void }) {
  const can = useCan();
  const [editing, setEditing] = useState<Contact | 'new' | null>(null);
  const [error, setError] = useState('');
  const current = editing === 'new' ? null : editing;
  const base = `/customers/${customer.id}/contacts`;

  return (
    <Panel title="Contacts">
      <Alert>{error}</Alert>
      <div className="overflow-x-auto">
        <ul className="space-y-2 text-sm">
          {customer.contacts.map((contact) => (
            <li key={contact.id} className="flex flex-wrap items-start justify-between gap-2 border-t border-slate-100 pt-2">
              <span className="min-w-0">
                <span className="font-medium">
                  {contact.firstName} {contact.lastName}
                </span>
                {contact.isPrimary && <span className="ml-2 rounded bg-indigo-50 px-1.5 text-xs text-indigo-700">Primary</span>}
                {!contact.active && <span className="ml-2 text-xs text-slate-500">Inactive</span>}
                <span className="block break-words text-slate-500">{[contact.title, contact.email, contact.phone].filter(Boolean).join(' · ')}</span>
              </span>
              {can('customers', 'edit') && (
                <span className="space-x-3 whitespace-nowrap">
                  <button className="text-indigo-700 hover:underline" onClick={() => setEditing(contact)}>
                    Edit
                  </button>
                  <button
                    className="text-red-700 hover:underline"
                    onClick={async () => {
                      if (!window.confirm(`Delete contact ${contact.firstName}?`)) return;
                      setError('');
                      await api(`${base}/${contact.id}`, 'DELETE').catch((reason: Error) => setError(reason.message));
                      reload();
                    }}
                  >
                    Delete
                  </button>
                </span>
              )}
            </li>
          ))}
        </ul>
      </div>
      {can('customers', 'edit') && !editing && (
        <button className="btn-light" onClick={() => setEditing('new')}>
          Add contact
        </button>
      )}
      {editing && (
        <div className="space-y-3 border-t border-slate-200 pt-3">
          <h3 className="text-sm font-semibold">{current ? 'Edit contact' : 'New contact'}</h3>
          <Form
            key={current?.id ?? 'new'}
            submit="Save contact"
            onSubmit={async (values, form) => {
              const data = new FormData(form);
              await api(current ? `${base}/${current.id}` : base, current ? 'PATCH' : 'POST', {
                firstName: values.firstName,
                lastName: values.lastName,
                email: values.email,
                phone: values.phone,
                title: values.title,
                // A primary contact stays primary until another one takes over.
                ...(data.has('isPrimary') ? { isPrimary: true } : {}),
                active: data.has('active'),
                custom: readCustom(lookups, 'contact', form),
              });
              setEditing(null);
              reload();
            }}
          >
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="First name">
                <input className="input" name="firstName" required defaultValue={current?.firstName} />
              </Field>
              <Field label="Last name">
                <input className="input" name="lastName" defaultValue={current?.lastName} />
              </Field>
              <Field label="Email">
                <input className="input" name="email" type="email" defaultValue={current?.email} />
              </Field>
              <Field label="Phone">
                <input className="input" name="phone" defaultValue={current?.phone} />
              </Field>
              <Field label="Title">
                <input className="input" name="title" defaultValue={current?.title} />
              </Field>
            </div>
            <CustomInputs lookups={lookups} entity="contact" values={current?.custom} />
            {!current?.isPrimary && (
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" name="isPrimary" /> Make primary contact
              </label>
            )}
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" name="active" defaultChecked={current?.active ?? true} /> Active
            </label>
          </Form>
          <button className="btn-light" onClick={() => setEditing(null)}>
            Cancel
          </button>
        </div>
      )}
    </Panel>
  );
}

export default function CustomerPage() {
  const { id } = useParams<{ id: string }>();
  const can = useCan();
  const customer = useApi<Detail>(`/customers/${id}`);
  const lookups = useApi<Lookups>('/crm/lookups');

  return (
    <Page
      title={customer.data?.company ?? 'Customer'}
      action={
        <div className="flex flex-wrap gap-2">
          {customer.data && can('invoices', 'view') && can('payments', 'view') && (
            <Link className="btn-light" href={`/sales/statement/${id}`}>
              Statement
            </Link>
          )}
          {customer.data && can('invoices', 'create') && (
            <Link className="btn-light" href={`/sales/invoices/new?customer=${id}`}>
              New invoice
            </Link>
          )}
          {customer.data && can('estimates', 'create') && (
            <Link className="btn-light" href={`/sales/estimates/new?customer=${id}`}>
              New estimate
            </Link>
          )}
          <Link className="btn-light" href="/customers">
            Back to customers
          </Link>
        </div>
      }
    >
      <Alert>{customer.error || lookups.error}</Alert>
      {customer.data && lookups.data && (
        <div className="grid items-start gap-4 xl:grid-cols-2">
          <div className="space-y-4">
            <Panel title="Details">
              {(customer.data.address || customer.data.city) && (
                <a
                  className="text-sm text-indigo-700 hover:underline"
                  href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent([customer.data.address, customer.data.city, customer.data.state, customer.data.zip, customer.data.country].filter(Boolean).join(', '))}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  Open address in Google Maps
                </a>
              )}
              <CustomerForm lookups={lookups.data} customer={customer.data} onSaved={() => customer.reload()} />
            </Panel>
            <DeleteRecord label={customer.data.company} feature="customers" path={`/customers/${id}`} back="/customers" />
          </div>
          <div className="space-y-4">
            <Contacts customer={customer.data} lookups={lookups.data} reload={customer.reload} />
            <Vault customerId={customer.data.id} />
            <ContactPrivacy customerId={customer.data.id} contacts={customer.data.contacts} />
            <PortalAccess key={customer.data.contacts.map((c) => `${c.id}${c.email}`).join()} customerId={customer.data.id} />
            <CustomerTickets customerId={customer.data.id} />
            <RelatedWork kind="customer" recordId={customer.data.id} />
            <CustomerRecords customerId={customer.data.id} />
            <Attachments path={`/customers/${id}`} />
            <Notes path={`/customers/${id}`} notes={customer.data.notes} onChange={customer.reload} />
          </div>
        </div>
      )}
    </Page>
  );
}
