'use client';

// Reached from the emailed link. The key is the part after "#".
import Link from 'next/link';
import { useState } from 'react';
import { Alert, Field, Form } from '@/components/ui';
import { api } from '@/lib/api';

export default function ResetPassword() {
  const [done, setDone] = useState(false);
  return (
    <main className="mx-auto mt-24 max-w-sm px-4">
      <div className="card space-y-4">
        <h1 className="text-xl font-semibold">Choose a new password</h1>
        {done ? (
          <Alert kind="ok">Password changed. Sign in with the new one.</Alert>
        ) : (
          <Form
            submit="Change password"
            onSubmit={async (values) => {
              if (values.password !== values.again) throw new Error('The two passwords are not the same');
              await api('/auth/reset', 'POST', { token: window.location.hash.slice(1), password: values.password });
              setDone(true);
            }}
          >
            <Field label="New password (at least 10 characters)">
              <input className="input" name="password" type="password" required minLength={10} autoComplete="new-password" />
            </Field>
            <Field label="The same again">
              <input className="input" name="again" type="password" required minLength={10} autoComplete="new-password" />
            </Field>
          </Form>
        )}
        <Link className="block text-sm text-indigo-700 hover:underline" href={done ? '/login' : '/forgot'}>
          {done ? 'Sign in' : 'Ask for a new link'}
        </Link>
      </div>
    </main>
  );
}
