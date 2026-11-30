'use client';

// The authorised signatory's picture, printed on invoices, quotes, credit notes and contracts.
import { useState } from 'react';
import { Alert, Form } from '@/components/ui';
import { api, useApi } from '@/lib/api';

export function SignatureSetting() {
  const current = useApi<{ image: string | null }>('/settings/signature');
  const [error, setError] = useState('');

  return (
    <div className="card max-w-lg space-y-3">
      <h2 className="font-semibold">Authorised signature</h2>
      <p className="text-sm text-slate-500">
        Printed on documents and contracts above “Authorised signatory”, so customers who can see a document see it. PNG or JPEG, up to 1 MB.
      </p>
      {current.data?.image ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={current.data.image} alt="Authorised signature" className="max-h-20" />
      ) : (
        <p className="text-sm">No signature picture.</p>
      )}
      <Alert>{current.error || error}</Alert>
      <Form
        submit="Upload signature"
        done="Saved."
        onSubmit={async (_, form) => {
          await api('/settings/signature', 'POST', new FormData(form));
          form.reset();
          await current.reload();
        }}
      >
        <input className="block text-sm" type="file" name="file" accept="image/png,image/jpeg" required aria-label="Signature file" />
      </Form>
      {current.data?.image && (
        <button
          className="text-sm text-red-700 hover:underline"
          onClick={async () => {
            if (!window.confirm('Remove the signature?')) return;
            await api('/settings/signature', 'DELETE').catch((reason: Error) => setError(reason.message));
            await current.reload();
          }}
        >
          Remove signature
        </button>
      )}
    </div>
  );
}
