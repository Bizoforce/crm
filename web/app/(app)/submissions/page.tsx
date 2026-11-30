'use client';

import Link from 'next/link';
import { useState } from 'react';
import { Pager, Panel } from '@/components/crm';
import { FindCandidates } from '@/components/find-candidates';
import { stageName, STAGES } from '@/components/selling';
import { Alert, Field, Page, useCan, when } from '@/components/ui';
import { useApi } from '@/lib/api';
import { date } from '@/lib/format';

interface Submission {
  id: number;
  candidate: string;
  requirement: string;
  opportunityId: number;
  customer: string;
  stage: string;
  submittedOn: string | null;
  interviewAt: string | null;
  owner: string | null;
}

/** Choose which requirement, then who: the same shortlisting as on the requirement itself. */
function PutForward({ onShortlisted, onClose }: { onShortlisted: () => unknown; onClose: () => void }) {
  const open = useApi<{ items: { id: number; title: string; customer: string }[]; total: number }>('/opportunities?stage=current');
  const [chosen, setChosen] = useState(0);
  return (
    <Panel title="Put forward a candidate" onClose={onClose}>
      <Alert>{open.error}</Alert>
      {open.data?.total === 0 ? (
        <p className="text-sm text-slate-500">
          There is no requirement in progress.{' '}
          <Link className="text-indigo-700 hover:underline" href="/opportunities">
            Add one under Requirements
          </Link>{' '}
          first.
        </p>
      ) : (
        <Field label="Requirement">
          <select className="input max-w-lg" value={chosen} onChange={(e) => setChosen(Number(e.target.value))}>
            <option value={0}>Choose…</option>
            {open.data?.items.map((item) => (
              <option key={item.id} value={item.id}>
                {item.title} ({item.customer})
              </option>
            ))}
          </select>
        </Field>
      )}
      {!!open.data && open.data.total > open.data.items.length && (
        <p className="text-xs text-slate-500">Only the latest {open.data.items.length} are listed. Open an older one under Requirements.</p>
      )}
      {chosen > 0 && <FindCandidates key={chosen} requirementId={chosen} onShortlisted={onShortlisted} />}
    </Panel>
  );
}

export default function SubmissionsPage() {
  const can = useCan();
  const [adding, setAdding] = useState(false);
  // Shortlisting needs both: adding to resources, and seeing the requirement.
  const mayAdd = can('resources', 'create') && (can('opportunities', 'view') || can('opportunities', 'view_own'));
  const [search, setSearch] = useState('');
  const [stage, setStage] = useState('current');
  const [page, setPage] = useState(1);
  const list = useApi<{ items: Submission[]; total: number }>(`/submissions?search=${encodeURIComponent(search)}&stage=${stage}&page=${page}`);

  return (
    <Page
      title="Submissions"
      action={
        mayAdd && (
          <button className="btn" onClick={() => setAdding(true)}>
            Put forward a candidate
          </button>
        )
      }
    >
      <Alert>{list.error}</Alert>
      <p className="text-sm text-slate-500">Candidates put forward to clients.</p>
      {adding && <PutForward onShortlisted={list.reload} onClose={() => setAdding(false)} />}
      <div className="flex flex-wrap gap-2">
        <input
          className="input max-w-sm"
          type="search"
          placeholder="Candidate, client or role"
          aria-label="Search submissions"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setPage(1);
          }}
        />
        <select
          className="input w-auto"
          aria-label="Stage"
          value={stage}
          onChange={(e) => {
            setStage(e.target.value);
            setPage(1);
          }}
        >
          <option value="current">In progress</option>
          {STAGES.map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
          <option value="all">All</option>
        </select>
      </div>
      <div className="card overflow-x-auto">
        <table className="table">
          <thead>
            <tr>
              <th>Candidate</th>
              <th>Client</th>
              <th>Role</th>
              <th>Stage</th>
              <th>Sent on</th>
              <th>Interview</th>
              <th>Owner</th>
            </tr>
          </thead>
          <tbody>
            {list.data?.items.map((item) => (
              <tr key={item.id}>
                <td>
                  <Link className="text-indigo-700 hover:underline" href={`/submissions/${item.id}`}>
                    {item.candidate}
                  </Link>
                </td>
                <td>{item.customer}</td>
                <td>
                  <Link className="hover:underline" href={`/opportunities/${item.opportunityId}`}>
                    {item.requirement}
                  </Link>
                </td>
                <td>{stageName(item.stage)}</td>
                <td>{date(item.submittedOn) || '—'}</td>
                <td>{item.interviewAt ? when(item.interviewAt) : '—'}</td>
                <td>{item.owner ?? '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {list.data?.total === 0 && <p className="pt-3 text-sm text-slate-500">No submissions here.{stage === 'current' && ' Joined, rejected and withdrawn ones are under All.'}</p>}
        {list.data && <Pager page={page} total={list.data.total} onPage={setPage} />}
      </div>
    </Page>
  );
}
