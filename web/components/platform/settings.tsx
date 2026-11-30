'use client';

// Whether sign-up is open, the platform's mail server and the "I am human" check.
import { useState } from 'react';
import { Turnstile } from '@/components/captcha';
import { Panel } from '@/components/crm';
import { Alert, Field, Form } from '@/components/ui';
import { api, useApi } from '@/lib/api';
import { CodeField } from './shared';

interface Settings {
  signup: { open: boolean; approval: boolean };
  mail: { source: 'screen' | 'file' | 'none'; host: string; port: number; secure: boolean; user: string; from: string };
  captcha: { source: 'screen' | 'file' | 'none'; siteKey: string };
}

const SOURCE = { screen: 'Saved here.', file: 'Taken from the server’s settings file.', none: 'Not set up.' };

function Removal({ path, label, onDone }: { path: string; label: string; onDone: () => Promise<void> }) {
  return (
    <details className="text-sm">
      <summary className="cursor-pointer text-red-700">{label}</summary>
      <div className="pt-2">
        <Form
          submit={label}
          onSubmit={async (values) => {
            await api(path, 'POST', { code: values.code });
            await onDone();
          }}
        >
          <CodeField />
        </Form>
      </div>
    </details>
  );
}

function SignupSettings({ settings, reload }: { settings: Settings; reload: () => Promise<void> }) {
  return (
    <Panel title="Sign-up">
      <Form
        submit="Save"
        done="Saved."
        onSubmit={async (values) => {
          await api('/platform/admin/settings/signup', 'PUT', { open: !!values.open, approval: !!values.approval });
          await reload();
        }}
      >
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" name="open" className="mt-1" defaultChecked={settings.signup.open} />
          <span>New companies can sign up. Your terms and privacy notice must be saved too.</span>
        </label>
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" name="approval" className="mt-1" defaultChecked={settings.signup.approval} />
          <span>I approve each company before it is created. You are emailed when one is waiting.</span>
        </label>
      </Form>
    </Panel>
  );
}

function MailSettings({ settings, reload }: { settings: Settings; reload: () => Promise<void> }) {
  const [test, setTest] = useState('');
  const [error, setError] = useState('');
  const { mail } = settings;
  return (
    <Panel title="Platform mail server">
      <p className="text-sm text-slate-500">
        {SOURCE[mail.source]} Sends sign-up links, approvals and password help. Companies set up their own mail separately.
      </p>
      <Form
        submit="Send a test message and save"
        done="The test message was sent to you, and the settings are saved."
        onSubmit={async (values, form) => {
          await api('/platform/admin/settings/mail', 'PUT', {
            host: values.host,
            port: Number(values.port),
            secure: !!values.secure,
            user: values.user,
            password: values.password,
            from: values.from,
            code: values.code,
          });
          for (const name of ['password', 'code']) (form.elements.namedItem(name) as HTMLInputElement).value = '';
          await reload();
        }}
      >
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Server">
            <input className="input" name="host" required defaultValue={mail.host} placeholder="smtp.example.com" />
          </Field>
          <Field label="Port">
            <input className="input" name="port" type="number" required min={1} max={65535} defaultValue={mail.port} />
          </Field>
          <Field label="User name (empty if none)">
            <input className="input" name="user" defaultValue={mail.user} autoComplete="off" />
          </Field>
          <Field label={mail.source === 'screen' ? 'Password (empty keeps the saved one)' : 'Password'}>
            <input className="input" name="password" type="password" autoComplete="new-password" />
          </Field>
          <Field label="Sender">
            <input className="input" name="from" required defaultValue={mail.from} placeholder="CRM <no-reply@example.com>" />
          </Field>
        </div>
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" name="secure" className="mt-1" defaultChecked={mail.secure} />
          <span>Encrypted from the start (usual for port 465). Otherwise the connection is upgraded to encrypted.</span>
        </label>
        <CodeField />
      </Form>
      <Alert>{error}</Alert>
      <Alert kind="ok">{test}</Alert>
      <button
        className="btn-light"
        onClick={async () => {
          setError('');
          setTest('');
          try {
            const sent = await api<{ to: string }>('/platform/admin/settings/mail/test', 'POST');
            setTest(`A test message was sent to ${sent.to}. On a developer’s computer with no mail server it is printed in the log.`);
          } catch (reason) {
            setError((reason as Error).message);
          }
        }}
      >
        Send a test with the current settings
      </button>
      {mail.source === 'screen' && <Removal path="/platform/admin/settings/mail/remove" label="Remove these mail settings" onDone={reload} />}
    </Panel>
  );
}

function CaptchaSettings({ settings, reload }: { settings: Settings; reload: () => Promise<void> }) {
  const [siteKey, setSiteKey] = useState('');
  // A solved box can be used once, so every try draws a new one.
  const [attempt, setAttempt] = useState(0);
  const { captcha } = settings;
  return (
    <Panel title="“I am human” check on sign-up">
      <p className="text-sm text-slate-500">
        {SOURCE[captcha.source]} {captcha.siteKey && `Site key ${captcha.siteKey}.`} Keys come from Cloudflare Turnstile.
      </p>
      <Form
        submit="Check and save"
        done="The check passed, and the keys are saved."
        onSubmit={async (values, form) => {
          try {
            await api('/platform/admin/settings/captcha', 'PUT', {
              siteKey,
              secret: values.secret,
              answer: values.captcha ?? '',
              code: values.code,
            });
            form.reset();
            setSiteKey('');
            await reload();
          } finally {
            setAttempt((count) => count + 1);
          }
        }}
      >
        <Field label="Site key">
          <input className="input" required minLength={10} maxLength={200} value={siteKey} onChange={(e) => setSiteKey(e.target.value.trim())} />
        </Field>
        <Field label="Secret key">
          <input className="input" name="secret" type="password" required minLength={10} autoComplete="new-password" />
        </Field>
        {siteKey.length >= 10 && <Turnstile key={`${siteKey}-${attempt}`} siteKey={siteKey} />}
        <CodeField />
      </Form>
      {captcha.source === 'screen' && <Removal path="/platform/admin/settings/captcha/remove" label="Remove these keys" onDone={reload} />}
    </Panel>
  );
}

export function PlatformSettings() {
  const settings = useApi<Settings>('/platform/admin/settings');
  if (!settings.data) return <Alert>{settings.error}</Alert>;
  const props = { settings: settings.data, reload: settings.reload };
  return (
    <>
      <SignupSettings {...props} />
      <MailSettings {...props} />
      <CaptchaSettings {...props} />
    </>
  );
}
