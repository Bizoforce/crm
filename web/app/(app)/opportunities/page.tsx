'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { Pager, Panel } from '@/components/crm';
import { RecordForm, startSearch } from '@/components/record-form';
import { REQUIREMENT_STAGES, requirementFields, type Requirement, type RequirementLookups } from '@/components/selling';
import { Alert, Page, useCan, useMe, when } from '@/components/ui';
import { api, useApi } from '@/lib/api';
import { date } from '@/lib/format';

export default function RequirementsPage() {
  const { me } = useMe();
  const can = useCan();
  const router = useRouter();
  const [search, setSearch] = useState(startSearch);
  const [stage, setStage] = useState(() => (startSearch() ? 'all' : 'current'));
  const [page, setPage] = useState(1);
  const list = useApi<{ items: Requirement[]; total: number }>(`/opportunities?search=${encodeURIComponent(search)}&stage=${stage}&page=${page}`);
  const lookups = useApi<RequirementLookups>('/opportunities/lookups');
  const [adding, setAdding] = useState(false);

  return (
    <Page
      title="Requirements"
      action={
        can('opportunities', 'create') && (
          <button className="btn" onClick={() => setAdding(true)}>
            Add requirement
          </button>
        )
      }
    >
      <Alert>{list.error}</Alert>
      <p className="text-sm text-slate-500">What clients have asked for. Open one to put candidates forward.</p>
      {adding && lookups.data && (
        <Panel title="New requirement" onClose={() => setAdding(false)}>
          <RecordForm
            values={{ stage: 'open', ownerId: me.id, currencyId: lookups.data.currencies[0]?.id }}
            fields={requirementFields(lookups.data)}
            onSave={async (values) => {
              const made = await api<{ id: number }>('/opportunities', 'POST', values);
              router.push(`/opportunities/${made.id}`);
            }}
          />
        </Panel>
      )}
      <div className="flex flex-wrap gap-2">
        <input
          className="input max-w-sm"
          type="search"
          placeholder="Role, client or skill"
          aria-label="Search requirements"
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
          {REQUIREMENT_STAGES.map(([value, label]) => (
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
              <th>Role wanted</th>
              <th>Client</th>
              <th>Stage</th>
              <th>Joined / needed</th>
              <th>Candidates</th>
              <th>Needed by</th>
              <th>Owner</th>
              <th>Next follow-up</th>
            </tr>
          </thead>
          <tbody>
            {list.data?.items.map((item) => (
              <tr key={item.id}>
                <td>
                  <Link className="text-indigo-700 hover:underline" href={`/opportunities/${item.id}`}>
                    {item.title}
                  </Link>
                  <span className="block text-xs text-slate-500">{item.skills}</span>
                </td>
                <td>{item.customer}</td>
                <td>{REQUIREMENT_STAGES.find(([value]) => value === item.stage)?.[1]}</td>
                <td>
                  {item.joined} / {item.positions ?? '—'}
                </td>
                <td>{item.candidates}</td>
                <td>{date(item.expectedClose) || '—'}</td>
                <td>{item.owner ?? '—'}</td>
                <td>{item.nextFollowUp ? when(item.nextFollowUp) : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {list.data?.total === 0 && <p className="pt-3 text-sm text-slate-500">No requirements here.</p>}
        {list.data && <Pager page={page} total={list.data.total} onPage={setPage} />}
      </div>
    </Page>
  );
}
