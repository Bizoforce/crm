'use client';

// People who asked for a company and do not have one yet.
import { useState } from 'react';
import { Panel } from '@/components/crm';
import { Alert } from '@/components/ui';
import { api, useApi } from '@/lib/api';
import { moment } from './shared';

interface Signup {
  id: number;
  slug: string;
  company: string;
  email: string;
  name: string;
  confirmedAt: string | null;
  expiresAt: string;
}

export function Signups() {
  const list = useApi<Signup[]>('/platform/admin/signups');
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(0);

  const act = async (signup: Signup, path: string, method: string, ask: string, done: (answer: { told?: boolean }) => string) => {
    if (ask && !window.confirm(ask)) return;
    setError('');
    setNote('');
    setBusy(signup.id);
    try {
      setNote(done(await api<{ told?: boolean }>(`/platform/admin/signups/${signup.id}${path}`, method)));
    } catch (reason) {
      setError((reason as Error).message);
    }
    await list.reload();
    setBusy(0);
  };

  return (
    <Panel title="Waiting sign-ups">
      <Alert>{list.error || error}</Alert>
      <Alert kind="ok">{note}</Alert>
      {list.data?.length === 0 && <p className="text-sm text-slate-500">Nobody is waiting.</p>}
      {!!list.data?.length && (
        <div className="overflow-x-auto">
          <table className="table">
            <thead>
              <tr>
                <th>Company</th>
                <th>Person</th>
                <th>Waiting for</th>
                <th>Until</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {list.data.map((signup) => (
                <tr key={signup.id}>
                  <td>
                    {signup.company}
                    <span className="block text-xs text-slate-500">{signup.slug}</span>
                  </td>
                  <td>
                    {signup.name}
                    <span className="block text-xs text-slate-500">{signup.email}</span>
                  </td>
                  <td>{signup.confirmedAt ? 'Your approval' : 'Them to confirm their email'}</td>
                  <td>{moment(signup.expiresAt)}</td>
                  <td className="space-x-2 whitespace-nowrap">
                    {signup.confirmedAt ? (
                      <button
                        className="btn"
                        disabled={busy === signup.id}
                        onClick={() =>
                          act(signup, '/approve', 'POST', `Create ${signup.company} now?`, ({ told }) =>
                            told ? `${signup.company} was created and emailed.` : `${signup.company} was created, but the email could not be sent.`,
                          )
                        }
                      >
                        Approve
                      </button>
                    ) : (
                      <button
                        className="btn-light"
                        disabled={busy === signup.id}
                        onClick={() => act(signup, '/resend', 'POST', '', () => `A new link was sent to ${signup.email}.`)}
                      >
                        Send link again
                      </button>
                    )}
                    <button
                      className="text-sm text-red-700 hover:underline"
                      disabled={busy === signup.id}
                      onClick={() =>
                        act(signup, '', 'DELETE', `Remove the request from ${signup.company}? They are not told.`, () => 'Removed.')
                      }
                    >
                      Remove
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}
