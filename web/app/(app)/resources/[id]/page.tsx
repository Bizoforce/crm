'use client';

import Link from 'next/link';
import { useParams, useSearchParams } from 'next/navigation';
import { Attachments } from '@/components/attachments';
import { DeleteRecord, Panel } from '@/components/crm';
import { RecordForm } from '@/components/record-form';
import { stageName } from '@/components/selling';
import { candidateFields, type Lookups } from '@/components/resource-fields';
import { Alert, Page, useCan } from '@/components/ui';
import { api, useApi } from '@/lib/api';
import { date } from '@/lib/format';

interface Candidate {
  id: number;
  name: string;
  deployedAt: string | null;
  hasResume: boolean;
  deployments: { id: number; customer: string; role: string; startDate: string; endDate: string | null; status: string; po: string | null }[];
}

function Submitted({ candidateId }: { candidateId: number }) {
  const can = useCan();
  if (!can('opportunities', 'view') && !can('opportunities', 'view_own')) return null;
  return <SubmittedList candidateId={candidateId} />;
}

function SubmittedList({ candidateId }: { candidateId: number }) {
  const list = useApi<{ items: { id: number; customer: string; requirement: string; stage: string }[] }>(`/submissions?candidate=${candidateId}&stage=all`);
  return (
    <Panel title="Put forward for">
      {list.data?.items.length === 0 && <p className="text-sm text-slate-500">Not put forward yet. Shortlist them from a requirement.</p>}
      <ul className="space-y-1 text-sm">
        {list.data?.items.map((item) => (
          <li key={item.id}>
            <Link className="text-indigo-700 hover:underline" href={`/submissions/${item.id}`}>
              {item.requirement}
            </Link>{' '}
            · {item.customer} · {stageName(item.stage)}
          </li>
        ))}
      </ul>
    </Panel>
  );
}

export default function ResourcePage() {
  const { id } = useParams<{ id: string }>();
  const can = useCan();
  const person = useApi<Candidate>(`/resources/candidates/${id}`);
  const lookups = useApi<Lookups>('/resources/lookups');
  const uploadFailed = useSearchParams().get('resume') === 'failed';
  if (!person.data || !lookups.data) return <Alert>{person.error || lookups.error}</Alert>;

  return (
    <Page
      title={person.data.name}
      action={
        <Link className="btn-light" href="/resources">
          Back to resources
        </Link>
      }
    >
      {person.data.deployedAt && <Alert kind="ok">Deployed at {person.data.deployedAt}</Alert>}
      {!person.data.hasResume && (
        <p className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">
          {uploadFailed ? 'The resume could not be uploaded. Add it under Files below.' : 'No resume yet. Add it under Files below.'}
        </p>
      )}
      <Panel title="Profile">
        <fieldset disabled={!can('resources', 'edit')}>
          <RecordForm
            done="Saved."
            fields={candidateFields(lookups.data)}
            values={person.data}
            onSave={async (values) => {
              await api(`/resources/candidates/${id}`, 'PUT', values);
              await person.reload();
            }}
          />
        </fieldset>
      </Panel>
      <Submitted candidateId={Number(id)} />
      <Panel title="Deployments">
        {person.data.deployments.length === 0 ? (
          <p className="text-sm text-slate-500">Never deployed.</p>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Client</th>
                <th>Role</th>
                <th>From</th>
                <th>To</th>
                <th>PO</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {person.data.deployments.map((item) => (
                <tr key={item.id}>
                  <td>{item.customer}</td>
                  <td>{item.role || '—'}</td>
                  <td>{date(item.startDate)}</td>
                  <td>{date(item.endDate) || '—'}</td>
                  <td>{item.po ?? '—'}</td>
                  <td className="capitalize">{item.status}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <Link className="text-sm text-indigo-700 hover:underline" href={`/deployments?search=${encodeURIComponent(person.data.name)}`}>
          Add or change deployments
        </Link>
      </Panel>
      <Attachments path={`/resources/candidates/${id}`} readOnly={!can('resources', 'edit')} onChange={person.reload} />
      <DeleteRecord label={person.data.name} feature="resources" path={`/resources/candidates/${id}`} back="/resources" />
    </Page>
  );
}
