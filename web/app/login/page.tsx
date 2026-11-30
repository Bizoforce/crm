'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { Field, Form } from '@/components/ui';
import { api, useApi } from '@/lib/api';

export default function Login() {
  const [needsCode, setNeedsCode] = useState(false);
  const where = useApi<{ multi: boolean; company: string | null }>('/platform/where').data;
  // With many companies, the platform's own address is for signing up; each company signs in at its own.
  useEffect(() => {
    if (where?.multi && !where.company) window.location.replace('/signup');
  }, [where]);
  return (
    <main className="mx-auto mt-24 max-w-sm px-4">
      <div className="card space-y-4">
        <h1 className="text-xl font-semibold">Sign in to {where?.company ?? 'CRM'}</h1>
        <Form
          submit="Sign in"
          onSubmit={async (values) => {
            const result = await api<{ twoFactorRequired: boolean }>('/auth/login', 'POST', values);
            if (result.twoFactorRequired) setNeedsCode(true);
            else window.location.assign('/');
          }}
        >
          <Field label="Email">
            <input className="input" name="email" type="email" required autoComplete="username" />
          </Field>
          <Field label="Password">
            <input className="input" name="password" type="password" required autoComplete="current-password" />
          </Field>
          {needsCode && (
            <Field label="Code from your authenticator app">
              <input className="input" name="code" inputMode="numeric" autoComplete="one-time-code" required autoFocus />
            </Field>
          )}
        </Form>
        <Link className="block text-sm text-indigo-700 hover:underline" href="/forgot">
          Forgot your password?
        </Link>
      </div>
    </main>
  );
}
