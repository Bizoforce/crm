'use client';

import { useParams } from 'next/navigation';
import { Field, Form } from '@/components/ui';
import { api } from '@/lib/api';

export default function PortalSetup() {
  const { token } = useParams<{ token: string }>();
  return (
    <main className="mx-auto mt-24 max-w-sm px-4">
      <meta name="referrer" content="no-referrer" />
      <div className="card space-y-4">
        <h1 className="text-xl font-semibold">Choose your password</h1>
        <Form
          submit="Save and sign in"
          onSubmit={async (values) => {
            if (values.password !== values.again) throw new Error('The passwords do not match');
            await api(`/portal/setup/${token}`, 'POST', { password: values.password });
            window.location.assign('/portal');
          }}
        >
          <Field label="New password (at least 10 characters)">
            <input className="input" name="password" type="password" required minLength={10} autoComplete="new-password" />
          </Field>
          <Field label="Type it again">
            <input className="input" name="again" type="password" required minLength={10} autoComplete="new-password" />
          </Field>
        </Form>
      </div>
    </main>
  );
}
