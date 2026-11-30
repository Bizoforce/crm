'use client';

import { useState } from 'react';
import { Panel } from '@/components/crm';
import { Alert, Field, Form, Page } from '@/components/ui';
import { api, useApi } from '@/lib/api';
import { date } from '@/lib/format';
import { SignaturePad } from '@/components/signature-pad';

interface Row {
  id: number;
  subject: string;
  status: string;
  startDate: string;
  endDate: string | null;
}
type Detail = Row & { content: string; value: string; currency: string; signedName: string | null; fingerprint: string };

export default function PortalContracts() {
  const list = useApi<Row[]>('/portal/contracts');
  const [open, setOpen] = useState<Detail | null>(null);
  const [error, setError] = useState('');
  const read = (id: number) =>
    api<Detail>(`/portal/contracts/${id}`)
      .then(setOpen)
      .catch((reason: Error) => setError(reason.message));

  return (
    <Page title="Contracts">
      <Alert>{list.error || error}</Alert>
      <div className="card">
        <ul className="space-y-1 text-sm">
          {list.data?.map((row) => (
            <li key={row.id}>
              <button className="text-indigo-700 hover:underline" onClick={() => read(row.id)}>
                {row.subject}
              </button>
              <span className="ml-2 text-xs text-slate-500">{row.status === 'sent' ? 'Awaiting signature' : 'Signed'}</span>
            </li>
          ))}
        </ul>
        {list.data?.length === 0 && <p className="text-sm text-slate-500">No contracts.</p>}
      </div>
      {open && (
        <Panel title={open.subject} onClose={() => setOpen(null)}>
          <p className="text-sm text-slate-500">
            {open.currency} {open.value} · from {date(open.startDate)} {open.endDate && `to ${date(open.endDate)}`}
          </p>
          <div className="whitespace-pre-wrap text-sm">{open.content}</div>
          {open.status === 'signed' ? (
            <Alert kind="ok">Signed by {open.signedName}.</Alert>
          ) : (
            <Form
              key={open.fingerprint}
              submit="Sign contract"
              onSubmit={async (values) => {
                await api(`/portal/contracts/${open.id}/sign`, 'POST', { name: values.name, agree: true, fingerprint: open.fingerprint, signature: values.signature });
                await Promise.all([read(open.id), list.reload()]);
              }}
            >
              <Field label="Type your full name">
                <input className="input" name="name" required minLength={2} />
              </Field>
              <SignaturePad />
              <label className="flex gap-2 text-sm">
                <input type="checkbox" required /> I have read this, I agree to it, and I am authorised to sign.
              </label>
            </Form>
          )}
        </Panel>
      )}
    </Page>
  );
}
