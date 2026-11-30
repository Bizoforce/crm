'use client';

import { useState } from 'react';
import { Field, Form, Page, useMe, when } from '@/components/ui';
import { api } from '@/lib/api';
import { BrowserNotifications } from '@/components/browser-notifications';

function CalendarLink() {
  const [link, setLink] = useState('');
  return (
    <div className="card max-w-lg space-y-3 text-sm">
      <h2 className="text-base font-semibold">Calendar in Google or Outlook</h2>
      <p className="text-slate-500">
        A private address carrying your events, task due dates and reminders. In Google Calendar choose “Other calendars → From URL”. Google can read it
        only once the CRM is on a public web address.
      </p>
      <div className="flex gap-3">
        <button className="btn-light" onClick={async () => setLink(`${window.location.origin}${(await api<{ path: string }>('/auth/calendar-link', 'POST')).path}`)}>
          Make a new address
        </button>
        <button
          className="text-red-700 hover:underline"
          onClick={async () => {
            await api('/auth/calendar-link', 'DELETE');
            setLink('');
          }}
        >
          Stop sharing
        </button>
      </div>
      {link && (
        <Field label="Copy this now. Anyone with it can read these entries; making a new one cancels it.">
          <input className="input" readOnly value={link} onFocus={(event) => event.target.select()} />
        </Field>
      )}
    </div>
  );
}

export default function ProfilePage() {
  const { me, reload } = useMe();
  const [setup, setSetup] = useState<{ secret: string; qr: string } | null>(null);

  return (
    <Page title="My profile">
      <div className="card max-w-lg space-y-3">
        <h2 className="font-semibold">My details</h2>
        <p className="text-sm text-slate-500">
          You sign in with {me.email}. Only an administrator can change it.
          {me.lastLoginAt && ` Last sign-in: ${when(me.lastLoginAt)}.`}
        </p>
        <Form
          submit="Save details"
          done="Saved."
          onSubmit={async (values) => {
            await api('/auth/profile', 'PUT', {
              firstName: values.firstName,
              lastName: values.lastName,
              phone: values.phone,
              emailNotifications: !!values.emailNotifications,
            });
            await reload();
          }}
        >
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="First name">
              <input className="input" name="firstName" required defaultValue={me.firstName} />
            </Field>
            <Field label="Last name">
              <input className="input" name="lastName" required defaultValue={me.lastName} />
            </Field>
            <Field label="Phone">
              <input className="input" name="phone" maxLength={50} defaultValue={me.phone} />
            </Field>
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" name="emailNotifications" defaultChecked={me.emailNotifications} /> Also email me my notifications
          </label>
        </Form>
      </div>

      <div className="card max-w-lg space-y-3">
        <h2 className="font-semibold">Change password</h2>
        <Form
          submit="Change password"
          done="Password changed. Other devices were signed out."
          onSubmit={async (values, form) => {
            await api('/auth/password', 'PUT', values);
            form.reset();
          }}
        >
          <Field label="Current password">
            <input className="input" name="current" type="password" required autoComplete="current-password" />
          </Field>
          <Field label="New password (at least 10 characters)">
            <input className="input" name="next" type="password" required minLength={10} autoComplete="new-password" />
          </Field>
        </Form>
      </div>

      <div className="card max-w-lg space-y-3">
        <h2 className="font-semibold">Picture</h2>
        {me.photo && (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={`/api/auth/photo/${me.id}?v=${me.photo}`} alt="Your picture" className="h-20 w-20 rounded-full object-cover" />
        )}
        <Form
          submit="Upload picture"
          onSubmit={async (_, form) => {
            await api('/auth/photo', 'POST', new FormData(form));
            form.reset();
            await reload();
          }}
        >
          <input className="block text-sm" type="file" name="file" accept="image/png,image/jpeg" required aria-label="Picture file" />
        </Form>
        {me.photo && (
          <button
            className="text-sm text-red-700 hover:underline"
            onClick={async () => {
              await api('/auth/photo', 'DELETE');
              await reload();
            }}
          >
            Remove picture
          </button>
        )}
      </div>

      <CalendarLink />

      <div className="card max-w-lg space-y-3">
        <h2 className="font-semibold">Browser notifications</h2>
        <p className="text-sm text-slate-500">Pops up on this computer when something new arrives, while the CRM is open in a tab.</p>
        <BrowserNotifications />
      </div>

      <div className="card max-w-lg space-y-3">
        <h2 className="font-semibold">Ticket signature</h2>
        <p className="text-sm text-slate-500">Added under your ticket replies when they are emailed.</p>
        <Form
          submit="Save signature"
          done="Saved."
          onSubmit={async (values) => {
            await api('/auth/signature', 'PUT', { signature: values.signature });
            await reload();
          }}
        >
          <textarea className="input" name="signature" rows={4} maxLength={1000} aria-label="Signature" defaultValue={me.signature} />
        </Form>
      </div>

      <div className="card max-w-lg space-y-3">
        <h2 className="font-semibold">Two-factor sign-in</h2>
        <p className="text-sm text-slate-500">{me.totpEnabled ? 'On. A code is required each time you sign in.' : 'Off.'}</p>

        {me.totpEnabled ? (
          <Form
            key="off"
            submit="Turn off"
            onSubmit={async (values) => {
              await api('/auth/2fa/disable', 'POST', values);
              await reload();
            }}
          >
            <Field label="Your password">
              <input className="input" name="password" type="password" required />
            </Field>
          </Form>
        ) : setup ? (
          <Form
            key="confirm"
            submit="Turn on"
            onSubmit={async (values) => {
              await api('/auth/2fa/enable', 'POST', values);
              setSetup(null);
              await reload();
            }}
          >
            <p className="text-sm">Scan this with an authenticator app, or type the key in by hand.</p>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={setup.qr} alt="Two-factor QR code" width={180} height={180} />
            <code className="block break-all text-xs">{setup.secret}</code>
            <Field label="6 digit code">
              <input className="input" name="code" inputMode="numeric" pattern="\d{6}" required />
            </Field>
          </Form>
        ) : (
          <button className="btn" onClick={async () => setSetup(await api('/auth/2fa/setup', 'POST'))}>
            Set up two-factor
          </button>
        )}
      </div>
    </Page>
  );
}
