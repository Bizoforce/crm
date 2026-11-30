'use client';

import { useState } from 'react';
import { Alert, Field, Form } from '@/components/ui';
import { api, useApi } from '@/lib/api';
import { Captcha } from '@/components/captcha';

export default function PortalRegister() {
  const state = useApi<{ open: boolean }>('/public/register');
  const [done, setDone] = useState(false);
  return (
    <main className="mx-auto mt-16 max-w-sm px-4">
      <div className="card space-y-4">
        <h1 className="text-xl font-semibold">Ask for an account</h1>
        <Alert>{state.error}</Alert>
        {state.data && !state.data.open && <p className="text-sm">Registration is not available. Ask your contact with us for a link.</p>}
        {done && <Alert kind="ok">Thank you. We will check your request and send you a link to choose a password.</Alert>}
        {state.data?.open && !done && (
          <Form
            submit="Send request"
            onSubmit={async (values) => {
              await api('/public/register', 'POST', values);
              setDone(true);
            }}
          >
            <Field label="Company">
              <input className="input" name="company" required />
            </Field>
            <Field label="First name">
              <input className="input" name="firstName" required />
            </Field>
            <Field label="Last name">
              <input className="input" name="lastName" />
            </Field>
            <Field label="Email">
              <input className="input" type="email" name="email" required />
            </Field>
            <Field label="Phone">
              <input className="input" name="phone" />
            </Field>
            <Captcha />
            {/* Hidden from people; bots tend to fill it in. */}
            <input type="text" name="website" tabIndex={-1} autoComplete="off" aria-hidden="true" className="absolute -left-[9999px]" />
          </Form>
        )}
        <a className="block text-sm text-indigo-700 hover:underline" href="/legal">
          Privacy notice and terms
        </a>
      </div>
    </main>
  );
}
