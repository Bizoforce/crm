'use client';

import { useState } from 'react';
import Link from 'next/link';
import { Alert, Field, Form, Page, useMe, when } from '@/components/ui';
import { api, useApi } from '@/lib/api';

type Name = 'inbox' | 'sms' | 'ai' | 'captcha';
interface State {
  enabled: boolean;
  values: Record<string, string>;
  saved: string[];
}
type Data = Record<Name, State> & { departments: { id: number; name: string }[]; models: string[] };

function Service({
  name,
  title,
  help,
  state,
  reload,
  children,
  check,
}: {
  name: Name;
  title: string;
  help: React.ReactNode;
  state: State;
  reload: () => Promise<void>;
  children: React.ReactNode;
  check?: React.ReactNode;
}) {
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  return (
    <details className="card" open={state.enabled}>
      <summary className="cursor-pointer font-semibold">
        {title} <span className="ml-2 text-sm font-normal text-slate-500">{state.enabled ? 'On' : 'Off'}</span>
      </summary>
      <div className="max-w-md space-y-3 pt-3">
        <div className="text-sm text-slate-500">{help}</div>
        <Alert kind="ok">{note}</Alert>
        <Alert>{error}</Alert>
        <Form
          submit="Save"
          onSubmit={async (values, form) => {
            setNote('');
            const { enabled, ...rest } = values;
            await api(`/integrations/${name}`, 'PUT', { enabled: !!enabled, values: rest });
            form.querySelectorAll<HTMLInputElement>('input[type=password]').forEach((input) => (input.value = ''));
            await reload();
            setNote('Saved.');
          }}
        >
          {children}
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" name="enabled" defaultChecked={state.enabled} /> Switch on
          </label>
        </Form>
        {state.saved.length > 0 && (
          <div className="flex flex-wrap items-start gap-4">
            {check}
            <button
              className="text-sm text-red-700 hover:underline"
              onClick={async () => {
                if (!window.confirm(`Remove the saved ${title} settings?`)) return;
                setError('');
                await api(`/integrations/${name}`, 'DELETE').catch((reason: Error) => setError(reason.message));
                await reload();
              }}
            >
              Remove settings
            </button>
          </div>
        )}
      </div>
    </details>
  );
}

function Text({ state, name, label, secret, placeholder }: { state: State; name: string; label: string; secret?: boolean; placeholder?: string }) {
  return (
    <Field label={label}>
      <input
        className="input"
        name={name}
        type={secret ? 'password' : 'text'}
        autoComplete={secret ? 'new-password' : 'off'}
        defaultValue={secret ? '' : state.values[name]}
        placeholder={secret && state.saved.includes(name) ? 'Saved. Leave empty to keep it.' : placeholder}
      />
    </Field>
  );
}

function Check({ label, path }: { label: string; path: string }) {
  return (
    <Form submit={label} done="It works." onSubmit={() => api(path, 'POST', {})}>
      <span />
    </Form>
  );
}

function Logs() {
  const log = useApi<{
    email: { id: number; from: string; subject: string; outcome: string; href: string; createdAt: string }[];
    sms: { id: number; recipient: string; status: string; error: string; createdAt: string }[];
  }>('/integrations/log');
  return (
    <details className="card text-sm">
      <summary className="cursor-pointer font-semibold">Logs of incoming email and texts</summary>
      <ul className="space-y-1 pt-3">
        {log.data?.email.map((row) => (
          <li key={`e${row.id}`}>
            {when(row.createdAt)} · {row.from} · {row.subject} ·{' '}
            {row.href ? (
              <Link className="text-indigo-700 hover:underline" href={row.href}>
                {row.outcome}
              </Link>
            ) : (
              row.outcome
            )}
          </li>
        ))}
        {log.data?.sms.map((row) => (
          <li key={`s${row.id}`}>
            {when(row.createdAt)} · text to {row.recipient} · {row.status} {row.error}
          </li>
        ))}
      </ul>
    </details>
  );
}

function Services() {
  const data = useApi<Data>('/integrations');
  const [auth, setAuth] = useState('');
  const [provider, setProvider] = useState('');
  const [checked, setChecked] = useState('');
  if (!data.data) return <Alert>{data.error}</Alert>;
  const { inbox, sms, ai, captcha, departments, models } = data.data;
  const signIn = auth || inbox.values.auth || 'password';
  const via = provider || sms.values.provider || 'twilio';

  return (
    <>
      <Service
        name="inbox"
        title="Incoming email"
        state={inbox}
        reload={data.reload}
        check={
          <>
            <Check label="Check the connection" path="/integrations/inbox/test" />
            <Form
              submit="Read new mail now"
              onSubmit={async () => {
                const result = await api<{ handled: number }>('/integrations/inbox/check', 'POST');
                setChecked(`${result.handled} message(s) handled.`);
              }}
            >
              <span className="text-sm">{checked}</span>
            </Form>
          </>
        }
        help={
          <>
            Unread mail is read every 15 minutes and then marked as read, so use a mailbox kept for this, such as support@. A reply to a ticket goes onto
            that ticket. For Microsoft 365, password sign-in is usually blocked: choose “same sign-in as sending”, add the IMAP.AccessAsUser.All permission in
            Entra, then sign in again under Email.
          </>
        }
      >
        <Field label="Sign in with">
          <select className="input" name="auth" value={signIn} onChange={(event) => setAuth(event.target.value)}>
            <option value="password">A mailbox password</option>
            <option value="sending">The same sign-in as sending (Microsoft or Google)</option>
          </select>
        </Field>
        {signIn === 'password' && <Text state={inbox} name="host" label="IMAP server" placeholder="imap.example.com" />}
        <Text state={inbox} name="port" label="Port" placeholder="993" />
        {signIn === 'password' && (
          <>
            <Text state={inbox} name="username" label="Username" />
            <Text state={inbox} name="password" label="Password or app password" secret />
          </>
        )}
        <Field label="New messages become">
          <select className="input" name="deliverAs" defaultValue={inbox.values.deliverAs ?? 'tickets'}>
            <option value="tickets">Support tickets</option>
            <option value="leads">Leads</option>
          </select>
        </Field>
        <Field label="Department for new tickets">
          <select className="input" name="departmentId" defaultValue={inbox.values.departmentId ?? ''}>
            <option value="">Choose…</option>
            {departments.map((department) => (
              <option key={department.id} value={department.id}>
                {department.name}
              </option>
            ))}
          </select>
        </Field>
      </Service>

      <Service
        name="sms"
        title="Text messages"
        state={sms}
        reload={data.reload}
        check={
          <Form submit="Send a test text" done="Sent." onSubmit={(values) => api('/integrations/sms/test', 'POST', { to: values.to })}>
            <input className="input" name="to" required placeholder="+919999999999" aria-label="Test number" />
          </Form>
        }
        help="In India, MSG91 needs a DLT-approved template with one variable called “message”. Providers charge for every text."
      >
        <Field label="Provider">
          <select className="input" name="provider" value={via} onChange={(event) => setProvider(event.target.value)}>
            <option value="twilio">Twilio</option>
            <option value="msg91">MSG91</option>
          </select>
        </Field>
        {via === 'twilio' ? (
          <>
            <Text state={sms} name="accountSid" label="Account SID" />
            <Text state={sms} name="authToken" label="Auth token" secret />
            <Text state={sms} name="from" label="Sending number" placeholder="+1…" />
          </>
        ) : (
          <>
            <Text state={sms} name="authKey" label="Auth key" secret />
            <Text state={sms} name="templateId" label="Template ID" />
          </>
        )}
        <Field label="Text customers about overdue invoices (once each)">
          <select className="input" name="reminders" defaultValue={sms.values.reminders ?? 'no'}>
            <option value="no">No</option>
            <option value="yes">Yes</option>
          </select>
        </Field>
      </Service>

      <Service
        name="ai"
        title="AI help (Claude)"
        state={ai}
        reload={data.reload}
        check={<Check label="Check the key" path="/integrations/ai/test" />}
        help="Adds “Summarise” and “Suggest a reply” to tickets. The ticket’s text is sent to Anthropic when someone presses a button, and Anthropic bills your key for it. Drafts are never sent by themselves."
      >
        <Text state={ai} name="apiKey" label="Anthropic API key" secret />
        <Field label="Model">
          <select className="input" name="model" defaultValue={ai.values.model ?? models[0]}>
            {models.map((model) => (
              <option key={model}>{model}</option>
            ))}
          </select>
        </Field>
      </Service>

      <Service
        name="captcha"
        title="CAPTCHA (Cloudflare Turnstile)"
        state={captcha}
        reload={data.reload}
        help="Adds an “I am human” check to public web forms and portal registration. Create a widget in the Cloudflare dashboard for your web address."
      >
        <Text state={captcha} name="siteKey" label="Site key" />
        <Text state={captcha} name="secretKey" label="Secret key" secret />
      </Service>
      <Logs />
    </>
  );
}

export default function IntegrationsPage() {
  const { me } = useMe();
  return (
    <Page title="Integrations">
      <p className="text-sm text-slate-500">
        Keys are stored encrypted and never shown again. Payment gateways and the sending mailbox have their own screens.
      </p>
      {me.isAdmin ? <Services /> : <Alert>Only an administrator can manage integrations.</Alert>}
    </Page>
  );
}
