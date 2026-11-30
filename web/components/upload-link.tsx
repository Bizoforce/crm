'use client';

// Makes the private link on which an employee or candidate adds their own documents.
import { useState } from 'react';
import { Alert } from '@/components/ui';
import { api, useApi } from '@/lib/api';
import { when } from '@/lib/format';

export function UploadLink({ path }: { path: string }) {
  const link = useApi<{ expiresAt: string | null }>(`${path}/upload-link`);
  // The address is shown only right after making it: the server keeps no readable copy.
  const [address, setAddress] = useState('');
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState('');

  const act = async (work: () => Promise<unknown>) => {
    setError('');
    try {
      await work();
      await link.reload();
    } catch (reason) {
      setError((reason as Error).message);
    }
  };

  return (
    <div className="space-y-2 rounded-md border border-indigo-200 bg-indigo-50 p-3 text-sm">
      <p className="font-medium">Let them upload their own documents</p>
      <Alert>{link.error || error}</Alert>
      {link.data?.expiresAt && <p className="text-slate-600">A link is working until {when(link.data.expiresAt)}.</p>}
      {address && (
        <>
          <input className="input" readOnly value={address} aria-label="Upload link" onFocus={(event) => event.target.select()} />
          <p className="text-slate-600">
            Copy it now and send it to this person only. Anyone who has it can add files to this record. It cannot be shown again.
          </p>
        </>
      )}
      <div className="flex flex-wrap gap-2">
        {address && (
          <button
            type="button"
            className="btn"
            onClick={() =>
              navigator.clipboard.writeText(address).then(
                () => setCopied(true),
                () => setError('Select the link and copy it yourself'),
              )
            }
          >
            {copied ? 'Copied' : 'Copy link'}
          </button>
        )}
        <button
          type="button"
          className="btn-light"
          onClick={() => {
            if (link.data?.expiresAt && !window.confirm('Make a new link? The one sent before stops working.')) return;
            act(async () => {
              const made = await api<{ url: string }>(`${path}/upload-link`, 'POST');
              setAddress(made.url);
              setCopied(false);
            });
          }}
        >
          {link.data?.expiresAt ? 'Make a new link' : 'Create upload link'}
        </button>
        {link.data?.expiresAt && (
          <button
            type="button"
            className="text-red-700 hover:underline"
            onClick={() =>
              act(async () => {
                await api(`${path}/upload-link`, 'DELETE');
                setAddress('');
              })
            }
          >
            Turn the link off
          </button>
        )}
      </div>
    </div>
  );
}
