'use client';

// Email choices, consent record and data copy for one contact at a time.
import { useState } from 'react';
import { Panel } from '@/components/crm';
import { Alert, Field, Form, useCan, when } from '@/components/ui';
import { api, useApi } from '@/lib/api';

export const EMAIL_KINDS = [
  ['documents', 'Quotes and invoices'],
  ['reminders', 'Reminders'],
  ['tickets', 'Support replies'],
] as const;

interface Privacy {
  optOut: string[];
  consents: { id: number; purpose: string; granted: boolean; note: string; recordedAt: string; recordedBy: string | null }[];
}

function One({ base }: { base: string }) {
  const can = useCan();
  const data = useApi<Privacy>(`${base}/privacy`);
  const [error, setError] = useState('');
  const edit = can('customers', 'edit');
  if (!data.data) return <Alert>{data.error}</Alert>;
  const optOut = data.data.optOut;

  return (
    <div className="space-y-3 text-sm">
      <Alert>{error}</Alert>
      <fieldset disabled={!edit} className="space-y-1">
        <legend className="font-medium">Send this contact</legend>
        {EMAIL_KINDS.map(([key, label]) => (
          <label key={key} className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={!optOut.includes(key)}
              onChange={async (event) => {
                const next = event.target.checked ? optOut.filter((item) => item !== key) : [...optOut, key];
                await api(`${base}/email-choices`, 'PUT', { optOut: next }).catch((reason: Error) => setError(reason.message));
                await data.reload();
              }}
            />
            {label}
          </label>
        ))}
      </fieldset>
      <div>
        <p className="font-medium">Consent record</p>
        <ul>
          {data.data.consents.map((item) => (
            <li key={item.id}>
              {item.granted ? 'Agreed' : 'Withdrew'}: {item.purpose} {item.note && `· ${item.note}`}
              <span className="ml-2 text-xs text-slate-500">
                {item.recordedBy} · {when(item.recordedAt)}
              </span>
            </li>
          ))}
        </ul>
      </div>
      {edit && (
        <>
          <Form
            submit="Record"
            onSubmit={async (values, form) => {
              await api(`${base}/consents`, 'POST', { purpose: values.purpose, granted: values.granted === 'yes', note: values.note });
              form.reset();
              await data.reload();
            }}
          >
            <div className="grid gap-2 sm:grid-cols-3">
              <input className="input" name="purpose" required placeholder="Purpose, such as newsletter" aria-label="Purpose" />
              <select className="input" name="granted" aria-label="Answer">
                <option value="yes">Agreed</option>
                <option value="no">Withdrew</option>
              </select>
              <input className="input" name="note" placeholder="How we know" aria-label="Note" />
            </div>
          </Form>
          <a className="text-indigo-700 hover:underline" href={`/api${base}/export`}>
            Download everything held about this contact
          </a>
        </>
      )}
    </div>
  );
}

export function ContactPrivacy({ customerId, contacts }: { customerId: number; contacts: { id: number; firstName: string; lastName: string }[] }) {
  const [chosen, setChosen] = useState('');
  if (contacts.length === 0) return null;
  return (
    <Panel title="Email choices and privacy">
      <Field label="Contact">
        <select className="input" value={chosen} onChange={(event) => setChosen(event.target.value)}>
          <option value="">Choose…</option>
          {contacts.map((contact) => (
            <option key={contact.id} value={contact.id}>
              {contact.firstName} {contact.lastName}
            </option>
          ))}
        </select>
      </Field>
      {chosen && <One key={chosen} base={`/customers/${customerId}/contacts/${chosen}`} />}
      {chosen && (
        <Form
          key={`sms${chosen}`}
          submit="Send text message"
          done="Sent."
          onSubmit={async (values, form) => {
            await api(`/customers/${customerId}/contacts/${chosen}/sms`, 'POST', { message: values.message });
            form.reset();
          }}
        >
          <textarea className="input" name="message" rows={2} maxLength={600} required aria-label="Text message" placeholder="Text message to their phone" />
        </Form>
      )}
    </Panel>
  );
}
