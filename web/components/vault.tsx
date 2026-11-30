'use client';

import { useState } from 'react';
import { Panel } from '@/components/crm';
import { Alert, Form, useCan } from '@/components/ui';
import { api, useApi } from '@/lib/api';

interface Entry {
  id: number;
  label: string;
  username: string;
  note: string;
  addedBy: string | null;
}

function Entries({ base }: { base: string }) {
  const list = useApi<Entry[]>(base);
  // Shown only until the page is left; never kept anywhere else.
  const [shown, setShown] = useState<Record<number, string>>({});
  const [error, setError] = useState('');
  const run = async (work: () => Promise<unknown>) => {
    setError('');
    await work().catch((reason: Error) => setError(reason.message));
  };

  return (
    <Panel title="Vault">
      <p className="text-xs text-slate-500">Stored encrypted. Each time someone reveals a secret, the activity log records it.</p>
      <Alert>{list.error || error}</Alert>
      <ul className="space-y-2 text-sm">
        {list.data?.map((entry) => (
          <li key={entry.id} className="border-t border-slate-100 pt-2">
            <p className="font-medium">{entry.label}</p>
            <p className="text-slate-500">
              {entry.username} {entry.note && `· ${entry.note}`}
            </p>
            {shown[entry.id] !== undefined && <code className="block break-all rounded bg-slate-100 p-1">{shown[entry.id]}</code>}
            <button
              className="mr-3 text-indigo-700 hover:underline"
              onClick={() =>
                run(async () => {
                  if (shown[entry.id] !== undefined) return setShown(({ [entry.id]: _, ...rest }) => rest);
                  const result = await api<{ secret: string }>(`${base}/${entry.id}/reveal`, 'POST');
                  setShown((current) => ({ ...current, [entry.id]: result.secret }));
                })
              }
            >
              {shown[entry.id] !== undefined ? 'Hide' : 'Reveal'}
            </button>
            <button
              className="text-red-700 hover:underline"
              onClick={() =>
                window.confirm(`Delete "${entry.label}"?`) &&
                run(async () => {
                  await api(`${base}/${entry.id}`, 'DELETE');
                  await list.reload();
                })
              }
            >
              Delete
            </button>
          </li>
        ))}
      </ul>
      <Form
        submit="Add to vault"
        onSubmit={async (values, form) => {
          await api(base, 'POST', values);
          form.reset();
          await list.reload();
        }}
      >
        <div className="grid gap-2 sm:grid-cols-2">
          <input className="input" name="label" required placeholder="What it is for" aria-label="Label" />
          <input className="input" name="username" placeholder="Username" aria-label="Username" autoComplete="off" />
          <input className="input" name="secret" type="password" required placeholder="Password or key" aria-label="Secret" autoComplete="new-password" />
          <input className="input" name="note" placeholder="Note" aria-label="Note" />
        </div>
      </Form>
    </Panel>
  );
}

export function Vault({ customerId }: { customerId: number }) {
  return useCan()('customers', 'edit') ? <Entries base={`/customers/${customerId}/vault`} /> : null;
}
