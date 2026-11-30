'use client';

import { EMAIL_KINDS } from '@/components/contact-privacy';
import { Panel } from '@/components/crm';
import { Field, Form, Page } from '@/components/ui';
import { api, useApi } from '@/lib/api';

const FIELDS = [
  ['phone', 'Phone'],
  ['website', 'Website'],
  ['address', 'Address'],
  ['city', 'City'],
  ['state', 'State'],
  ['zip', 'Postal code'],
  ['country', 'Country'],
  ['billingAddress', 'Billing address (if different)'],
  ['shippingAddress', 'Shipping address (if goods go elsewhere)'],
] as const;

/** Only the primary contact may load these, so others simply do not see the panel. */
function CompanyDetails() {
  const company = useApi<Record<string, string>>('/portal/company');
  if (!company.data) return null;
  return (
    <div className="max-w-2xl">
      <Panel title="Company details">
        <Form submit="Save details" done="Saved." onSubmit={(values) => api('/portal/company', 'PUT', values)}>
          <div className="grid gap-3 sm:grid-cols-2">
            {FIELDS.map(([key, label]) => (
              <Field key={key} label={label}>
                <input className="input" name={key} defaultValue={company.data![key]} />
              </Field>
            ))}
          </div>
        </Form>
      </Panel>
    </div>
  );
}

function EmailChoices() {
  const data = useApi<{ optOut: string[] }>('/portal/email-choices');
  if (!data.data) return null;
  const optOut = data.data.optOut;
  return (
    <div className="max-w-md">
      <Panel title="Emails I receive">
        {EMAIL_KINDS.map(([key, label]) => (
          <label key={key} className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={!optOut.includes(key)}
              onChange={async (event) => {
                await api('/portal/email-choices', 'PUT', { optOut: event.target.checked ? optOut.filter((item) => item !== key) : [...optOut, key] });
                await data.reload();
              }}
            />
            {label}
          </label>
        ))}
        <a className="block text-sm text-indigo-700 hover:underline" href="/legal">
          Privacy notice and terms
        </a>
      </Panel>
    </div>
  );
}

function MyDetails() {
  const profile = useApi<{ firstName: string; lastName: string; email: string; phone: string }>('/portal/profile');
  if (!profile.data) return null;
  const me = profile.data;
  return (
    <div className="max-w-md">
      <Panel title="My details">
        <p className="text-sm text-slate-500">You sign in with {me.email}. Ask us to change it.</p>
        <Form
          submit="Save my details"
          done="Saved."
          onSubmit={(values) => api('/portal/profile', 'PUT', { firstName: values.firstName, lastName: values.lastName, phone: values.phone })}
        >
          <Field label="First name">
            <input className="input" name="firstName" required defaultValue={me.firstName} />
          </Field>
          <Field label="Last name">
            <input className="input" name="lastName" defaultValue={me.lastName} />
          </Field>
          <Field label="Phone">
            <input className="input" name="phone" defaultValue={me.phone} />
          </Field>
        </Form>
      </Panel>
    </div>
  );
}

export default function PortalAccount() {
  return (
    <Page title="My account">
      <MyDetails />
      <CompanyDetails />
      <EmailChoices />
      <div className="max-w-md">
        <Panel title="Change password">
          <Form
            submit="Change password"
            done="Password changed."
            onSubmit={async (values, form) => {
              await api('/portal/password', 'PUT', values);
              form.reset();
            }}
          >
            <Field label="Current password">
              <input className="input" type="password" name="current" required autoComplete="current-password" />
            </Field>
            <Field label="New password (at least 10 characters)">
              <input className="input" type="password" name="next" required minLength={10} autoComplete="new-password" />
            </Field>
          </Form>
        </Panel>
      </div>
    </Page>
  );
}
