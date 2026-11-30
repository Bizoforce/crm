'use client';

// One company's page: what it is using, its limits, notes, administrators and history.
import { useState } from 'react';
import { Panel } from '@/components/crm';
import { Alert, Field, Form } from '@/components/ui';
import { api, useApi } from '@/lib/api';
import { CodeField, Entries, moment, size, STATUS, type Entry } from './shared';

interface Administrator {
  id: number;
  email: string;
  name: string;
  active: boolean;
  twoFactor: boolean;
  lastSignIn: string | null;
}

interface Detail {
  slug: string;
  name: string;
  address: string;
  status: keyof typeof STATUS;
  ownerEmail: string;
  createdAt: string;
  termsVersion: string;
  termsAcceptedAt: string | null;
  notes: string;
  maxUsers: number | null;
  storageMb: number | null;
  defaultStorageMb: number;
  people: number | null;
  activePeople: number | null;
  lastSignIn: string | null;
  databaseBytes: number | null;
  fileBytes: number | null;
  administrators: Administrator[] | null;
  history: Entry[];
}

export function CompanyPage({ slug, onBack }: { slug: string; onBack: () => void }) {
  const company = useApi<Detail>(`/platform/admin/companies/${slug}`);
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [resetting, setResetting] = useState<Administrator | null>(null);
  const data = company.data;
  const base = `/platform/admin/companies/${slug}/administrators`;

  const sendPassword = async (person: Administrator) => {
    if (!window.confirm(`Email ${person.email} a link to choose a new password?`)) return;
    setError('');
    setNote('');
    try {
      await api(`${base}/${person.id}/reset-password`, 'POST');
      setNote(`A password link was sent to ${person.email}. It works for one hour.`);
      await company.reload();
    } catch (reason) {
      setError((reason as Error).message);
    }
  };

  return (
    <>
      <button className="text-sm text-indigo-700 hover:underline" onClick={onBack}>
        ← All companies
      </button>
      <Alert>{company.error}</Alert>
      {data && (
        <>
          <Panel title={data.name}>
            <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
              {[
                ['Address', data.address],
                ['Status', STATUS[data.status]],
                ['Owner', data.ownerEmail || '—'],
                ['Signed up', moment(data.createdAt)],
                ['Terms accepted', data.termsAcceptedAt ? `${data.termsVersion}, ${moment(data.termsAcceptedAt)}` : 'None'],
                ['Last sign-in', moment(data.lastSignIn)],
                ['Active users', data.people === null ? '—' : `${data.activePeople} of ${data.maxUsers ?? 'no limit'} (${data.people} in all)`],
                ['Files', `${size(data.fileBytes)} of ${data.storageMb ?? data.defaultStorageMb} MB`],
                ['Database', size(data.databaseBytes)],
              ].map(([label, value]) => (
                <div key={label}>
                  <dt className="text-slate-500">{label}</dt>
                  <dd className="break-all">{value}</dd>
                </div>
              ))}
            </dl>
          </Panel>

          <Panel title="Limits and notes">
            <Form
              submit="Save"
              done="Saved."
              onSubmit={async (values) => {
                await api(`/platform/admin/companies/${slug}`, 'PUT', {
                  notes: values.notes,
                  maxUsers: values.maxUsers ? Number(values.maxUsers) : null,
                  storageMb: values.storageMb ? Number(values.storageMb) : null,
                });
                await company.reload();
              }}
            >
              <Field label="Most active users (empty for no limit)">
                <input className="input block max-w-sm" name="maxUsers" type="number" min={1} max={100000} defaultValue={data.maxUsers ?? ''} />
              </Field>
              <Field label={`File storage in MB (empty for the usual ${data.defaultStorageMb})`}>
                <input className="input block max-w-sm" name="storageMb" type="number" min={1} max={1000000} defaultValue={data.storageMb ?? ''} />
              </Field>
              <Field label="Your notes (the company cannot see them)">
                <textarea className="input" name="notes" rows={4} maxLength={5000} defaultValue={data.notes} />
              </Field>
            </Form>
          </Panel>

          <Panel title="Administrators">
            <p className="text-sm text-slate-500">
              Help someone who cannot sign in. Check who is asking first. You never see their password, and each action is recorded in
              their company’s activity log too.
            </p>
            <Alert>{error}</Alert>
            <Alert kind="ok">{note}</Alert>
            {data.administrators === null && <p className="text-sm">The accounts cannot be read.</p>}
            {!!data.administrators?.length && (
              <div className="overflow-x-auto">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Name</th>
                      <th>Email</th>
                      <th>Two-factor</th>
                      <th>Last sign-in</th>
                      <th></th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.administrators.map((person) => (
                      <tr key={person.id}>
                        <td>
                          {person.name}
                          {!person.active && <span className="block text-xs text-slate-500">Deactivated</span>}
                        </td>
                        <td>{person.email}</td>
                        <td>{person.twoFactor ? 'On' : 'Off'}</td>
                        <td>{moment(person.lastSignIn)}</td>
                        <td className="space-x-2 whitespace-nowrap">
                          {person.active && data.status === 'active' && (
                            <>
                              <button className="btn-light" onClick={() => sendPassword(person)}>
                                Send password link
                              </button>
                              {person.twoFactor && (
                                <button className="btn-light" onClick={() => setResetting(person)}>
                                  Turn off two-factor
                                </button>
                              )}
                            </>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Panel>

          {resetting && (
            <Panel title={`Turn off two-factor for ${resetting.email}`} onClose={() => setResetting(null)}>
              <p className="text-sm text-red-700">
                Do this only when you are sure it is them. They are signed out everywhere and told by email. Their password stays the
                same.
              </p>
              <Form
                key={resetting.id}
                submit="Turn off two-factor"
                onSubmit={async (values) => {
                  const done = await api<{ told: boolean }>(`${base}/${resetting.id}/reset-2fa`, 'POST', { code: values.code });
                  setNote(`Two-factor is off for ${resetting.email}.${done.told ? '' : ' The email telling them could not be sent.'}`);
                  setResetting(null);
                  await company.reload();
                }}
              >
                <CodeField />
              </Form>
            </Panel>
          )}

          <Panel title="History">
            {data.history.length ? <Entries entries={data.history} /> : <p className="text-sm text-slate-500">Nothing yet.</p>}
          </Panel>
        </>
      )}
    </>
  );
}
