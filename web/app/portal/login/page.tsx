'use client';

import { Field, Form } from '@/components/ui';
import { api } from '@/lib/api';

export default function PortalLogin() {
  return (
    <main className="mx-auto mt-24 max-w-sm px-4">
      <div className="card space-y-4">
        <h1 className="text-xl font-semibold">Customer sign-in</h1>
        <Form
          submit="Sign in"
          onSubmit={async (values) => {
            await api('/portal/login', 'POST', values);
            window.location.assign('/portal');
          }}
        >
          <Field label="Email">
            <input className="input" name="email" type="email" required autoComplete="username" />
          </Field>
          <Field label="Password">
            <input className="input" name="password" type="password" required autoComplete="current-password" />
          </Field>
        </Form>
        <p className="text-sm text-slate-500">Forgot your password? Ask your contact with us for a link.</p>
        <a className="block text-sm text-indigo-700 hover:underline" href="/portal/register">
          New here? Ask for an account
        </a>
      </div>
    </main>
  );
}
