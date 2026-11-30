'use client';

// The super admin screen: every company on this installation, its terms, and what was done here.
import { useState } from 'react';
import { Panel } from '@/components/crm';
import { Alert, Field, Form } from '@/components/ui';
import { api, useApi } from '@/lib/api';
import { setCompanyFormat, when } from '@/lib/format';

interface Company {
  slug: string;
  name: string;
  address: string;
  status: 'creating' | 'active' | 'suspended';
  needsUpdate: boolean;
  ownerEmail: string;
  createdAt: string;
  termsVersion: string;
  termsAcceptedAt: string | null;
  people: number | null;
  activePeople: number | null;
  lastSignIn: string | null;
  databaseBytes: number | null;
  fileBytes: number | null;
}

const STATUS = { creating: 'Not finished', active: 'On', suspended: 'Switched off' };
const size = (bytes: number | null) => (bytes === null ? '—' : bytes < 1024 * 1024 ? `${Math.ceil(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);
const moment = (value: string | null) => (value ? when(value) : '—');

function Companies() {
  const list = useApi<Company[]>('/platform/admin/companies');
  const [error, setError] = useState('');
  const [removing, setRemoving] = useState<Company | null>(null);
  const [busy, setBusy] = useState('');

  const change = async (company: Company, action: 'suspend' | 'activate') => {
    if (action === 'suspend' && !window.confirm(`Switch off ${company.name}? Everyone there is signed out and cannot sign in.`)) return;
    setError('');
    setBusy(company.slug);
    await api(`/platform/admin/companies/${company.slug}/${action}`, 'POST').catch((reason: Error) => setError(reason.message));
    await list.reload();
    setBusy('');
  };

  return (
    <>
      <Panel title={`Companies${list.data ? ` (${list.data.length})` : ''}`}>
        <Alert>{list.error || error}</Alert>
        {!list.data && !list.error && <p className="text-sm text-slate-500">Loading…</p>}
        {list.data?.length === 0 && <p className="text-sm text-slate-500">No company has signed up yet.</p>}
        {!!list.data?.length && (
          <div className="overflow-x-auto">
            <table className="table">
              <thead>
                <tr>
                  <th>Company</th>
                  <th>Owner</th>
                  <th>Signed up</th>
                  <th>People</th>
                  <th>Last sign-in</th>
                  <th>Data / files</th>
                  <th>Status</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {list.data.map((company) => (
                  <tr key={company.slug}>
                    <td>
                      {company.name}
                      <a className="block text-xs text-indigo-700 hover:underline" href={company.address} target="_blank" rel="noopener noreferrer">
                        {company.address}
                      </a>
                    </td>
                    <td>{company.ownerEmail || '—'}</td>
                    <td>
                      {when(company.createdAt)}
                      <span className="block text-xs text-slate-500">{company.termsAcceptedAt ? `Terms ${company.termsVersion}` : 'No terms accepted'}</span>
                    </td>
                    <td>{company.people === null ? '—' : `${company.activePeople} active of ${company.people}`}</td>
                    <td>{moment(company.lastSignIn)}</td>
                    <td>
                      {size(company.databaseBytes)} / {size(company.fileBytes)}
                    </td>
                    <td>
                      {STATUS[company.status]}
                      {company.needsUpdate && <span className="block text-xs text-red-700">Update failed: see the server log</span>}
                    </td>
                    <td className="space-x-2 whitespace-nowrap">
                      {company.status === 'active' && (
                        <button className="btn-light" disabled={busy === company.slug} onClick={() => change(company, 'suspend')}>
                          Switch off
                        </button>
                      )}
                      {company.status === 'suspended' && (
                        <button className="btn-light" disabled={busy === company.slug} onClick={() => change(company, 'activate')}>
                          Switch on
                        </button>
                      )}
                      {company.status !== 'active' && (
                        <button className="text-sm text-red-700 hover:underline" onClick={() => setRemoving(company)}>
                          Delete
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      {removing && (
        <Panel title={`Delete ${removing.name}`} onClose={() => setRemoving(null)}>
          <p className="text-sm text-red-700">
            This removes its database and files for good. It cannot be undone. Backups already made still contain it until they expire.
          </p>
          <Form
            key={removing.slug}
            submit="Delete for good"
            onSubmit={async (values) => {
              await api(`/platform/admin/companies/${removing.slug}/delete`, 'POST', { confirm: values.confirm, code: values.code });
              setRemoving(null);
              await list.reload();
            }}
          >
            <Field label={`Type ${removing.slug} to confirm`}>
              <input className="input max-w-sm" name="confirm" autoComplete="off" required />
            </Field>
            <Field label="6 digit code from your authenticator (a new one)">
              <input className="input max-w-sm" name="code" inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" maxLength={6} required />
            </Field>
          </Form>
        </Panel>
      )}
    </>
  );
}

function Terms() {
  const legal = useApi<{ terms: string; privacy: string; version: string }>('/platform/admin/legal');
  if (!legal.data) return <Alert>{legal.error}</Alert>;
  return (
    <Panel title="Your terms and privacy notice">
      <p className="text-sm text-slate-500">
        {legal.data.version ? `Sign-up is open. Version ${legal.data.version}.` : 'Sign-up stays closed until both are saved.'} Companies already signed
        up are not asked to accept a new version.
      </p>
      {(
        [
          ['terms', 'Terms of use'],
          ['privacy', 'Privacy notice'],
        ] as const
      ).map(([key, title]) => (
        <Form
          key={key}
          submit={`Save ${title.toLowerCase()}`}
          done="Saved."
          onSubmit={async (values) => {
            await api(`/platform/admin/legal/${key}`, 'PUT', { text: values.text });
            await legal.reload();
          }}
        >
          <Field label={title}>
            <textarea className="input" name="text" rows={8} minLength={200} required defaultValue={legal.data![key]} />
          </Field>
        </Form>
      ))}
    </Panel>
  );
}

function History() {
  const entries = useApi<{ id: number; at: string; email: string; action: string; detail: string }[]>('/platform/admin/activity');
  return (
    <Panel title="What was done here">
      <Alert>{entries.error}</Alert>
      <ul className="space-y-1 text-sm">
        {entries.data?.map((entry) => (
          <li key={entry.id}>
            {entry.action} {entry.detail}
            <span className="text-xs text-slate-500">
              {' '}
              · {entry.email} · {when(entry.at)}
            </span>
          </li>
        ))}
      </ul>
    </Panel>
  );
}

const TABS = { companies: 'Companies', terms: 'Terms', history: 'History' } as const;

export default function PlatformPage() {
  // No company's date settings apply here: times are shown in this computer's zone.
  setCompanyFormat({ timezone: Intl.DateTimeFormat().resolvedOptions().timeZone });
  const me = useApi<{ email: string }>('/platform/admin/me');
  const [tab, setTab] = useState<keyof typeof TABS>('companies');
  if (!me.data) {
    return (
      <main className="mx-auto max-w-sm p-8">
        <Alert>{me.error}</Alert>
      </main>
    );
  }
  return (
    <main className="mx-auto max-w-6xl space-y-4 p-4 md:p-8">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-xl font-semibold">Platform administration</h1>
        <div className="flex items-center gap-3 text-sm">
          <span>{me.data.email}</span>
          <button
            className="btn-light"
            onClick={async () => {
              await api('/platform/admin/logout', 'POST');
              window.location.assign('/platform/login');
            }}
          >
            Sign out
          </button>
        </div>
      </div>
      <div className="flex gap-2">
        {(Object.keys(TABS) as (keyof typeof TABS)[]).map((key) => (
          <button key={key} className={key === tab ? 'btn' : 'btn-light'} onClick={() => setTab(key)}>
            {TABS[key]}
          </button>
        ))}
      </div>
      {tab === 'companies' && <Companies />}
      {tab === 'terms' && <Terms />}
      {tab === 'history' && <History />}
    </main>
  );
}
