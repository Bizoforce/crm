'use client';

import { useState } from 'react';
import { Logo } from '@/components/logo';
import { Alert, Form, useMe } from '@/components/ui';
import { api } from '@/lib/api';

/**
 * Makes any picture the browser can show into a PNG small enough to store, so that a large photo
 * or another format is not turned away. Only the redrawn PNG is sent.
 */
async function asLogo(file: File) {
  const address = URL.createObjectURL(file);
  try {
    const picture = new Image();
    picture.src = address;
    await picture.decode().catch(() => {
      throw new Error('That file is not a picture this browser can open. Choose a PNG or JPEG.');
    });
    // A drawing without a size of its own (some SVG files) is given one.
    const width = picture.naturalWidth || 600;
    const height = picture.naturalHeight || 200;
    const scale = Math.min(1, 800 / width, 400 / height);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    canvas.getContext('2d')!.drawImage(picture, 0, 0, canvas.width, canvas.height);
    const small = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
    if (!small) throw new Error('The picture could not be read');
    return new File([small], 'logo.png', { type: 'image/png' });
  } finally {
    URL.revokeObjectURL(address);
  }
}

export function LogoSetting({ canEdit }: { canEdit: boolean }) {
  const { me, reload } = useMe();
  const [error, setError] = useState('');

  return (
    <div className="card max-w-lg space-y-3">
      <h2 className="font-semibold">Company logo</h2>
      <p className="text-sm text-slate-500">
        Shown on invoices, estimates, the customer portal and signing pages. Any picture will do: it is made smaller if needed.
      </p>
      <Logo company={me.company} />
      {!me.company.logo && <p className="text-sm">No logo yet.</p>}
      <Alert>{error}</Alert>
      {canEdit && (
        <Form
          submit="Upload logo"
          done="Logo saved."
          onSubmit={async (_, form) => {
            const chosen = new FormData(form).get('file') as File;
            const data = new FormData();
            data.set('file', await asLogo(chosen));
            await api('/settings/logo', 'POST', data);
            form.reset();
            await reload();
          }}
        >
          <input className="block text-sm" type="file" name="file" accept="image/*" required aria-label="Logo file" />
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
