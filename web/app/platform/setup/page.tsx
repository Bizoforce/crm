'use client';

// Opened from the link the command line prints: choose a password and add the authenticator.
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { Alert, Field, Form } from '@/components/ui';
import { api } from '@/lib/api';

export default function PlatformSetupPage() {
  const [found, setFound] = useState<{ email: string; secret: string; qr: string } | null>(null);
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);
  // The key sits after "#", which browsers never send to a server.
  const token = () => window.location.hash.slice(1);

  useEffect(() => {
    api<{ email: string; secret: string; qr: string }>('/platform/admin/setup/start', 'POST', { token: token() })
      .then(setFound)
      .catch((reason: Error) => setError(reason.message));
  }, []);

  return (
    <main className="mx-auto max-w-sm p-8">
      <div className="card space-y-3">
        <h1 className="text-xl font-semibold">Set up your administrator sign-in</h1>
        <Alert>{error}</Alert>
        {done ? (
          <p className="text-sm">
            Done.{' '}
            <Link className="text-indigo-700 hover:underline" href="/platform/login">
              Sign in
            </Link>
          </p>
        ) : (
          found && (
            <>
              <p className="text-sm">For {found.email}. Scan this with an authenticator app, such as Microsoft or Google Authenticator.</p>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={found.qr} alt="Code to scan with your authenticator app" className="mx-auto" width={200} height={200} />
              <p className="break-all text-xs text-slate-500">Or type this key into the app: {found.secret}</p>
              <Form
                submit="Finish"
                onSubmit={async (values) => {
                  if (values.password !== values.again) throw new Error('The two passwords are not the same');
                  await api('/platform/admin/setup/finish', 'POST', { token: token(), password: values.password, code: values.code });
                  setDone(true);
                }}
              >
                <Field label="Password (at least 12 characters)">
                  <input className="input" name="password" type="password" autoComplete="new-password" minLength={12} required />
                </Field>
                <Field label="The same again">
                  <input className="input" name="again" type="password" autoComplete="new-password" minLength={12} required />
                </Field>
                <Field label="6 digit code the app now shows">
                  <input className="input" name="code" inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" maxLength={6} required />
                </Field>
              </Form>
            </>
          )
        )}
      </div>
    </main>
  );
}
