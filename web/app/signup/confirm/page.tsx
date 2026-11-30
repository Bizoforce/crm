'use client';

// Opened from the confirmation email. The key is after # in the address. The password is chosen
// here, by whoever received the email.
import { useEffect, useState } from 'react';
import { Alert, Field, Form } from '@/components/ui';
import { api } from '@/lib/api';

export default function ConfirmSignupPage() {
  const [pending, setPending] = useState<{ company: string; email: string; address: string } | null>(null);
  const [error, setError] = useState('');
  const [waiting, setWaiting] = useState(false);

  useEffect(() => {
    api<{ company: string; email: string; address: string }>('/platform/pending', 'POST', { token: window.location.hash.slice(1) })
      .then(setPending)
      .catch((reason: Error) => setError(reason.message));
  }, []);

  return (
    <main className="mx-auto max-w-sm p-8">
      <div className="card space-y-3">
        <h1 className="text-xl font-semibold">Set up your CRM</h1>
        <Alert>{error}</Alert>
        {waiting && (
          <p className="text-sm">
            Thank you. Your email is confirmed. We check each new company before creating it, and will email you when yours is ready.
          </p>
        )}
        {pending && !waiting && (
          <>
            <p className="text-sm">
              <strong>{pending.company}</strong> at {pending.address}, with the administrator {pending.email}.
            </p>
            <p className="text-sm text-slate-600">If you did not ask for this, close this page. Nothing is created.</p>
            {/* A form, not on opening: mail scanners that follow links must not use it up. */}
            <Form
              submit="Create my CRM"
              onSubmit={async (values) => {
                const made = await api<{ url?: string; waiting?: boolean }>('/platform/confirm', 'POST', {
                  token: window.location.hash.slice(1),
                  password: values.password,
                });
                if (made.url) window.location.assign(made.url);
                else setWaiting(true);
              }}
            >
              <Field label="Choose a password (at least 10 characters)">
                <input className="input" name="password" type="password" required minLength={10} autoComplete="new-password" />
              </Field>
            </Form>
          </>
        )}
      </div>
    </main>
  );
}
