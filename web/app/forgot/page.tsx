'use client';

import Link from 'next/link';
import { useState } from 'react';
import { Alert, Field, Form } from '@/components/ui';
import { api } from '@/lib/api';

export default function ForgotPassword() {
  const [result, setResult] = useState<{ emailAvailable: boolean } | null>(null);
  return (
    <main className="mx-auto mt-24 max-w-sm px-4">
      <div className="card space-y-4">
        <h1 className="text-xl font-semibold">Forgot your password?</h1>
        {!result && (
          <Form submit="Email me a link" onSubmit={async (values) => setResult(await api('/auth/forgot', 'POST', values))}>
            <Field label="Email">
              <input className="input" name="email" type="email" required autoComplete="username" />
            </Field>
          </Form>
        )}
        {result?.emailAvailable && (
          <Alert kind="ok">If that address belongs to an account, a link is on its way. It works for one hour.</Alert>
        )}
        {result && !result.emailAvailable && <Alert>This system cannot send email yet. Ask an administrator to set a new password for you.</Alert>}
        <Link className="block text-sm text-indigo-700 hover:underline" href="/login">
          Back to sign in
        </Link>
      </div>
    </main>
  );
}
