'use client';

import { useState } from 'react';
import { Logo } from '@/components/logo';
import { Alert, Form, useMe } from '@/components/ui';
import { api } from '@/lib/api';

export function LogoSetting({ canEdit }: { canEdit: boolean }) {
  const { me, reload } = useMe();
  const [error, setError] = useState('');

  return (
    <div className="card max-w-lg space-y-3">
      <h2 className="font-semibold">Company logo</h2>
      <p className="text-sm text-slate-500">Shown on invoices, estimates, the customer portal and signing pages. PNG or JPEG, up to 1 MB.</p>
      <Logo company={me.company} />
      {!me.company.logo && <p className="text-sm">No logo yet.</p>}
      <Alert>{error}</Alert>
      {canEdit && (
        <Form
          submit="Upload logo"
          done="Logo saved."
          onSubmit={async (_, form) => {
            await api('/settings/logo', 'POST', new FormData(form));
            form.reset();
            await reload();
          }}
        >
          <input className="block text-sm" type="file" name="file" accept="image/png,image/jpeg" required aria-label="Logo file" />
        </Form>
      )}
      {canEdit && me.company.logo && (
        <button
          className="text-sm text-red-700 hover:underline"
          onClick={async () => {
            if (!window.confirm('Remove the logo?')) return;
            await api('/settings/logo', 'DELETE').catch((reason: Error) => setError(reason.message));
            await reload();
          }}
        >
          Remove logo
        </button>
      )}
    </div>
  );
}
