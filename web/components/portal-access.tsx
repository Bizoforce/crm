'use client';

// Staff control over which contacts of a customer can use the portal.
import { useState } from 'react';
import { Panel } from '@/components/crm';
import { Alert, Field, useCan, useMe } from '@/components/ui';
import { api, useApi } from '@/lib/api';

const SECTIONS = ['invoices', 'estimates', 'proposals', 'contracts', 'projects', 'tickets'];

interface Contact {
  id: number;
  name: string;
  email: string;
  access: string[];
  enabled: boolean;
  invited: boolean;
}

export function PortalAccess({ customerId }: { customerId: number }) {
  return useCan()('customers', 'edit') ? <AccessList customerId={customerId} /> : null;
}

function AccessList({ customerId }: { customerId: number }) {
  const contacts = useApi<Contact[]>(`/access/customers/${customerId}`);
  const [link, setLink] = useState('');
  const [error, setError] = useState('');
  const { me } = useMe();

  const act = async (work: () => Promise<unknown>) => {
    setError('');
    await work().catch((reason: Error) => setError(reason.message));
    await contacts.reload();
  };

  return (
    <Panel title="Customer portal">
      <Alert>{contacts.error || error}</Alert>
      {contacts.data?.map((contact) => (
        <form
          key={`${contact.id}-${contact.access.join()}`}
          className="space-y-2 border-t border-slate-100 pt-2 text-sm"
          onSubmit={(event) => {
            event.preventDefault();
            const access = new FormData(event.currentTarget).getAll('access');
            act(async () => {
              const result = await api<{ path: string }>(`/access/customers/${customerId}/contacts/${contact.id}`, 'POST', { access });
              setLink(`${window.location.origin}${result.path}`);
            });
          }}
        >
          <p>
            <span className="font-medium">{contact.name}</span> {contact.email}
            <span className="ml-2 text-xs text-slate-500">{contact.enabled ? 'Can sign in' : contact.invited ? 'Invited' : 'No access'}</span>
          </p>
          <div className="flex flex-wrap gap-3">
            {SECTIONS.map((section) => (
              <label key={section} className="flex items-center gap-1 capitalize">
                <input type="checkbox" name="access" value={section} defaultChecked={contact.access.includes(section)} />
                {section}
              </label>
            ))}
          </div>
          <div className="flex gap-3">
            <button className="btn-light" disabled={!contact.email}>
              Save access and get a password link
            </button>
            {contact.enabled && me.isAdmin && (
              <button
                type="button"
                className="text-indigo-700 hover:underline"
                onClick={() =>
                  act(async () => {
                    await api(`/access/customers/${customerId}/contacts/${contact.id}/preview`, 'POST');
                    window.open('/portal', '_blank', 'noopener');
                  })
                }
              >
                View as this contact
              </button>
            )}
            {(contact.enabled || contact.invited) && (
              <button
                type="button"
                className="text-red-700 hover:underline"
                onClick={() => window.confirm(`Remove portal access for ${contact.name}?`) && act(() => api(`/access/customers/${customerId}/contacts/${contact.id}`, 'DELETE'))}
              >
                Remove
              </button>
            )}
          </div>
        </form>
      ))}
      {contacts.data?.length === 0 && <p className="text-sm text-slate-500">Add a contact with an email first.</p>}
      {link && (
        <Field label="Send this to the contact. It works once, for 7 days, and is not shown again.">
          <input className="input" readOnly value={link} onFocus={(e) => e.target.select()} />
        </Field>
      )}
    </Panel>
  );
}
