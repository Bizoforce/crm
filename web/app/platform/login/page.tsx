'use client';

// Sign-in for the operator of the whole installation. Separate from every company's sign-in.
import { Field, Form } from '@/components/ui';
import { api } from '@/lib/api';

export default function PlatformLoginPage() {
  return (
    <main className="mx-auto max-w-sm p-8">
      <div className="card space-y-3">
        <h1 className="text-xl font-semibold">Platform administration</h1>
        <Form
          submit="Sign in"
          onSubmit={async (values) => {
            await api('/platform/admin/login', 'POST', { email: values.email, password: values.password, code: values.code });
            window.location.assign('/platform');
          }}
        >
          <Field label="Email">
            <input className="input" name="email" type="email" autoComplete="username" required />
          </Field>
          <Field label="Password">
            <input className="input" name="password" type="password" autoComplete="current-password" required />
          </Field>
          <Field label="6 digit code from your authenticator">
            <input className="input" name="code" inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" maxLength={6} required />
          </Field>
        </Form>
      </div>
    </main>
  );
}
