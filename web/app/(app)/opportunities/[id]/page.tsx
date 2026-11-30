'use client';

import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useState } from 'react';
import { Panel } from '@/components/crm';
import { FindCandidates } from '@/components/find-candidates';
import { RecordForm } from '@/components/record-form';
import { requirementFields, stageName, type Requirement, type RequirementLookups } from '@/components/selling';
import { Alert, Page, useCan } from '@/components/ui';
import { ReminderForm } from '@/components/work';
import { api, useApi } from '@/lib/api';
import { date } from '@/lib/format';

interface Submission {
  id: number;
  candidateId: number;
  candidate: string;
  candidateTitle: string;
  stage: string;
  submittedOn: string | null;
  billRate: string | null;
  currency: string | null;
  rateUnit: string;
}
function Candidates({ requirementId, onChange }: { requirementId: number; onChange: () => void }) {
  const can = useCan();
  const list = useApi<{ items: Submission[] }>(`/submissions?opportunity=${requirementId}&stage=all`);
  return (
    <>
      <Panel title="Candidates put forward">
        <Alert>{list.error}</Alert>
        {list.data?.items.length === 0 && <p className="text-sm text-slate-500">Nobody yet.</p>}
        {!!list.data?.items.length && (
          <div className="overflow-x-auto">
            <table className="table">
              <thead>
                <tr>
                  <th>Candidate</th>
                  <th>Stage</th>
                  <th>Sent on</th>
                  <th>Rate</th>
                </tr>
              </thead>
              <tbody>
                {list.data.items.map((item) => (
                  <tr key={item.id}>
                    <td>
                      <Link className="text-indigo-700 hover:underline" href={`/submissions/${item.id}`}>
                        {item.candidate}
                      </Link>
                      <span className="block text-xs text-slate-500">{item.candidateTitle}</span>
                    </td>
                    <td>{stageName(item.stage)}</td>
                    <td>{date(item.submittedOn) || '—'}</td>
                    <td>{item.billRate ? `${item.currency} ${item.billRate} / ${item.rateUnit}` : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      {can('resources', 'create') && (
        <Panel title="Find candidates">
          <FindCandidates
            requirementId={requirementId}
            onShortlisted={async () => {
              await list.reload();
              onChange();
            }}
          />
        </Panel>
      )}
    </>
  );
}

export default function RequirementPage() {
  const { id } = useParams<{ id: string }>();
  const can = useCan();
  const router = useRouter();
  const requirement = useApi<Requirement>(`/opportunities/${id}`);
  const lookups = useApi<RequirementLookups>('/opportunities/lookups');
  const [error, setError] = useState('');
  const current = requirement.data;
  if (!current || !lookups.data) return <Alert>{requirement.error || lookups.error}</Alert>;
  const sees = can('resources', 'view');

  return (
    <Page
      title={current.title}
      action={
        <Link className="btn-light" href="/opportunities">
          Back to requirements
        </Link>
      }
    >
      <p className="text-sm text-slate-500">
        {current.customer} · {current.joined} of {current.positions ?? '—'} joined
      </p>
      <Alert>{error}</Alert>
      {sees && <Candidates requirementId={current.id} onChange={requirement.reload} />}
      <Panel title="Requirement">
        <fieldset disabled={!can('opportunities', 'edit')}>
          <RecordForm
            done="Saved."
            values={current}
            fields={requirementFields(lookups.data, current)}
            onSave={async (values) => {
              await api(`/opportunities/${id}`, 'PUT', values);
              await requirement.reload();
            }}
          />
        </fieldset>
      </Panel>
      <Panel title="Set a follow-up">
        <ReminderForm link={{ opportunityId: current.id }} staff={lookups.data.staff} onAdded={requirement.reload} />
        <Link className="text-sm text-indigo-700 hover:underline" href="/follow-ups">
          See follow-ups
        </Link>
      </Panel>
      {can('opportunities', 'delete') && (
        <button
          className="text-sm text-red-700 hover:underline"
          onClick={async () => {
            if (!window.confirm(`Delete "${current.title}" and its follow-ups?`)) return;
            try {
              await api(`/opportunities/${id}`, 'DELETE');
              router.push('/opportunities');
            } catch (reason) {
              setError((reason as Error).message);
            }
          }}
        >
          Delete this requirement
        </button>
      )}
    </Page>
  );
}
