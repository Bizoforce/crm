'use client';

// Guided mailbox setup. Administrators only; the server enforces it.
import { useState } from 'react';
import { Panel } from '@/components/crm';
import { Alert, Field, Form, useMe } from '@/components/ui';
import { api, useApi } from '@/lib/api';

interface Settings {
  enabled: boolean;
  host: string;
  port: number;
  encryption: 'tls' | 'ssl' | 'none';
  username: string;
  fromEmail: string;
  fromName: string;
  bcc: string;
  signature: string;
  authMethod: 'password' | 'google' | 'microsoft';
  hasPassword: boolean;
}
interface Connection {
  redirectUri: string;
  settings: Settings | null;
}
type Kind = 'google' | 'microsoft' | 'other';

const KINDS: Record<Kind, { title: string; hint: string; host: string }> = {
  google: { title: 'Gmail / Google Workspace', hint: 'Addresses hosted by Google', host: 'smtp.gmail.com' },
  microsoft: { title: 'Microsoft 365 / Outlook', hint: 'Addresses hosted by Microsoft', host: 'smtp.office365.com' },
  other: { title: 'Other mail server', hint: 'Any SMTP server', host: '' },
};

const External = ({ href, children }: { href: string; children: React.ReactNode }) => (
  <a className="text-indigo-700 underline" href={href} target="_blank" rel="noreferrer">
    {children}
  </a>
);

/** The quick way: address and password. Nothing is saved unless a test message gets through. */
function PasswordForm({ kind, current, myEmail, onDone }: { kind: Kind; current: Settings | null; myEmail: string; onDone: () => Promise<void> }) {
  const [address, setAddress] = useState(current?.fromEmail ?? '');
  const preset = KINDS[kind].host;
  const same = current && (preset ? current.host === preset : true) ? current : null;

  return (
    <Form
      submit="Send a test and turn on"
      done="It works. Sending is on."
      onSubmit={async (values) => {
        await api('/mail/connect', 'POST', {
          host: preset || values.host,
          port: preset ? 587 : Number(values.port),
          encryption: preset ? 'tls' : values.encryption,
          username: preset ? values.fromEmail : values.username,
          password: values.password,
          fromEmail: values.fromEmail,
          fromName: values.fromName,
          bcc: values.bcc,
          signature: values.signature,
          testTo: values.testTo,
        });
        await onDone();
      }}
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Send from this address">
          <input className="input" name="fromEmail" type="email" required value={address} onChange={(e) => setAddress(e.target.value)} />
        </Field>
        <Field label={kind === 'google' ? 'App password (16 letters)' : same?.hasPassword ? 'Password (leave empty to keep)' : 'Password'}>
          <input className="input" name="password" type="password" autoComplete="new-password" required={!!preset && !same?.hasPassword} />
        </Field>
        <Field label="Name customers see">
          <input className="input" name="fromName" defaultValue={current?.fromName} placeholder="Your company" />
        </Field>
        <Field label="Send the test to">
          <input className="input" name="testTo" type="email" required defaultValue={myEmail} />
        </Field>
      </div>

      {!preset && (
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="SMTP server">
            <input className="input" name="host" required defaultValue={same?.host} placeholder="smtp.example.com" />
          </Field>
          <Field label="Username (often the same address)">
            <input className="input" name="username" autoComplete="off" defaultValue={same?.username ?? address} />
          </Field>
          <Field label="Port">
            <input className="input" name="port" type="number" min={1} max={65535} required defaultValue={same?.port ?? 587} />
          </Field>
          <Field label="Encryption">
            <select className="input" name="encryption" defaultValue={same?.encryption ?? 'tls'}>
              <option value="tls">TLS (usually port 587)</option>
              <option value="ssl">SSL (usually port 465)</option>
              <option value="none">None</option>
            </select>
          </Field>
        </div>
      )}

      <details className="text-sm">
        <summary className="cursor-pointer text-slate-600">Signature and hidden copy (optional)</summary>
        <div className="mt-2 space-y-3">
          <Field label="Send a hidden copy (BCC) to">
            <input className="input" name="bcc" type="email" defaultValue={current?.bcc} />
          </Field>
          <Field label="Signature added to every message">
            <textarea className="input" name="signature" rows={3} defaultValue={current?.signature} />
          </Field>
        </div>
      </details>
    </Form>
  );
}

/** "Sign in with…": one-time app registration, then the provider's own sign-in page. */
function SignInForm({ provider, redirectUri, current }: { provider: 'google' | 'microsoft'; redirectUri: string; current: Settings | null }) {
  const name = provider === 'google' ? 'Google' : 'Microsoft';
  const [copied, setCopied] = useState(false);

  return (
    <div className="space-y-3">
      <p className="text-sm">
        No mailbox password is stored. Someone who manages your {name} account registers the CRM once, then anyone setting it up just signs in.
      </p>
      <ol className="list-decimal space-y-1 pl-5 text-sm">
        {provider === 'google' ? (
          <>
            <li>
              Open <External href="https://console.cloud.google.com/apis/credentials">Google Cloud credentials</External> and pick or create a project.
            </li>
            <li>Set up the consent screen. Choose “Internal” if you use Google Workspace.</li>
            <li>Create an “OAuth client ID” of type “Web application”.</li>
            <li>Add the address below as an authorised redirect URI, then copy the client ID and secret.</li>
          </>
        ) : (
          <>
            <li>
              Open <External href="https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade">Microsoft Entra app registrations</External>{' '}
              and choose “New registration”.
            </li>
            <li>Add a “Web” redirect URI using the address below.</li>
            <li>Under “API permissions” add the delegated permissions SMTP.Send and offline_access.</li>
            <li>Under “Certificates & secrets” create a client secret. Copy its value, the application ID and the directory ID.</li>
            <li>Make sure “Authenticated SMTP” is switched on for the mailbox.</li>
          </>
        )}
      </ol>
      <div className="flex gap-2">
        <input className="input" readOnly aria-label="Redirect address" value={redirectUri} onFocus={(e) => e.target.select()} />
        <button
          type="button"
          className="btn-light"
          onClick={async () => {
            await navigator.clipboard.writeText(redirectUri);
            setCopied(true);
          }}
        >
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      {provider === 'google' && (
        <p className="text-xs text-slate-500">
          If the consent screen is “External” and still in testing, Google ends the connection after 7 days and you would have to sign in again.
        </p>
      )}
      <Form
        submit={`Sign in with ${name}`}
        onSubmit={async (values) => {
          const result = await api<{ url: string }>('/mail/oauth/start', 'POST', {
            provider,
            clientId: values.clientId,
            clientSecret: values.clientSecret,
            tenant: values.tenant ?? '',
            fromEmail: values.fromEmail,
            fromName: values.fromName,
          });
          window.location.assign(result.url);
        }}
      >
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Send from this address">
            <input className="input" name="fromEmail" type="email" required defaultValue={current?.fromEmail} />
          </Field>
          <Field label="Name customers see">
            <input className="input" name="fromName" defaultValue={current?.fromName} />
          </Field>
          <Field label={provider === 'google' ? 'Client ID' : 'Application (client) ID'}>
            <input className="input" name="clientId" required autoComplete="off" />
          </Field>
          <Field label="Client secret">
            <input className="input" name="clientSecret" type="password" required autoComplete="new-password" />
          </Field>
          {provider === 'microsoft' && (
            <Field label="Directory (tenant) ID">
              <input className="input" name="tenant" autoComplete="off" />
            </Field>
          )}
        </div>
      </Form>
    </div>
  );
}

export function MailSetup({ onSaved }: { onSaved: () => void }) {
  const { me } = useMe();
  return me.isAdmin ? <Setup myEmail={me.email} onSaved={onSaved} /> : <p className="text-sm text-slate-500">An administrator sets up the mailbox.</p>;
}

function Setup({ myEmail, onSaved }: { myEmail: string; onSaved: () => void }) {
  const connection = useApi<Connection>('/mail/connection');
  // The sign-in page sends people back here with the outcome in the address.
  const [outcome] = useState(() => new URLSearchParams(window.location.search));
  const [kind, setKind] = useState<Kind | null>(null);
  const [method, setMethod] = useState<'password' | 'signin' | null>(null);
  const [error, setError] = useState('');
  if (!connection.data) return <Alert>{connection.error}</Alert>;

  const current = connection.data.settings;
  const done = async () => {
    await connection.reload();
    onSaved();
  };
  const act = async (path: string, body: object) => {
    setError('');
    await api(path, 'POST', body).catch((reason: Error) => setError(reason.message));
    await done();
  };
  const choose = (next: Kind) => {
    setKind(next);
    // Microsoft usually blocks password sending, so signing in is offered first there.
    setMethod(next === 'microsoft' ? 'signin' : 'password');
  };

  return (
    <Panel title="Your sending mailbox">
      <Alert>{outcome.get('error') || error}</Alert>
      <Alert kind="ok">{outcome.get('connected') && `Connected ${outcome.get('connected')}. A test message was sent to it.`}</Alert>

      {current && (
        <div className="space-y-3 rounded-md border border-slate-200 p-3 text-sm">
          <p>
            <span className={`mr-2 rounded px-1.5 py-0.5 text-xs ${current.enabled ? 'bg-green-50 text-green-700' : 'bg-amber-50 text-amber-700'}`}>
              {current.enabled ? 'Sending is on' : 'Sending is off'}
            </span>
            {current.fromEmail} via {current.host} ({current.authMethod === 'password' ? 'password' : `signed in with ${current.authMethod}`})
          </p>
          <div className="flex flex-wrap gap-2">
            <button className="btn-light" onClick={() => act('/mail/sending', { enabled: !current.enabled })}>
              Turn sending {current.enabled ? 'off' : 'on'}
            </button>
          </div>
          <Form submit="Send test message" done="Sent. Check that inbox, including spam." onSubmit={(values) => api('/mail/test', 'POST', { to: values.to })}>
            <Field label="Send a test to">
              <input className="input max-w-sm" type="email" name="to" required defaultValue={myEmail} />
            </Field>
          </Form>
        </div>
      )}

      <p className="text-sm font-medium">{current ? 'Change mailbox' : 'Where is your email?'}</p>
      <div className="grid gap-2 sm:grid-cols-3">
        {(Object.keys(KINDS) as Kind[]).map((key) => (
          <button
            key={key}
            type="button"
            aria-pressed={kind === key}
            onClick={() => choose(key)}
            className={`rounded-lg border p-3 text-left text-sm ${kind === key ? 'border-indigo-500 bg-indigo-50' : 'border-slate-200 hover:bg-slate-50'}`}
          >
            <span className="block font-medium">{KINDS[key].title}</span>
            <span className="text-slate-500">{KINDS[key].hint}</span>
          </button>
        ))}
      </div>

      {kind && (
        <div className="max-w-2xl space-y-3 border-t border-slate-200 pt-3">
          {kind !== 'other' && (
            <div className="flex flex-wrap gap-4 text-sm">
              {(
                [
                  ['password', kind === 'google' ? 'App password (quickest)' : 'Mailbox password'],
                  ['signin', `Sign in with ${kind === 'google' ? 'Google' : 'Microsoft'}${kind === 'microsoft' ? ' (recommended)' : ''}`],
                ] as const
              ).map(([value, label]) => (
                <label key={value} className="flex items-center gap-1">
                  <input type="radio" name="method" checked={method === value} onChange={() => setMethod(value)} />
                  {label}
                </label>
              ))}
            </div>
          )}

          {method === 'password' && kind === 'google' && (
            <ol className="list-decimal space-y-1 pl-5 text-sm">
              <li>
                Turn on <External href="https://myaccount.google.com/signinoptions/two-step-verification">2-step verification</External> for the account.
              </li>
              <li>
                Create an <External href="https://myaccount.google.com/apppasswords">app password</External> and copy the 16 letters.
              </li>
              <li>Paste it below. Your normal Google password will not work.</li>
            </ol>
          )}
          {method === 'password' && kind === 'microsoft' && (
            <p className="text-sm text-amber-700">
              This works only if your Microsoft 365 administrator allows password sign-in for SMTP. If the test is refused, use “Sign in with Microsoft”.
            </p>
          )}

          {method === 'password' || kind === 'other' ? (
            <PasswordForm key={kind} kind={kind} current={current} myEmail={myEmail} onDone={done} />
          ) : (
            <SignInForm key={kind} provider={kind as 'google' | 'microsoft'} redirectUri={connection.data.redirectUri} current={current} />
          )}
        </div>
      )}
    </Panel>
  );
}
