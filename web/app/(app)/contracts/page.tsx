'use client';

import Link from 'next/link';
import { useState } from 'react';
import { ContractForm, type Contract, type ContractLookups } from '@/components/contract-form';
import { Pager, Panel } from '@/components/crm';
import { money } from '@/components/sales';
import { Alert, Page, useCan } from '@/components/ui';
import { useApi } from '@/lib/api';
import { date } from '@/lib/format';

export default function ContractsPage() {
  const can = useCan();
  const [search, setSearch] = useState('');
  const [expiring, setExpiring] = useState(false);
  const [page, setPage] = useState(1);
  const [adding, setAdding] = useState(false);
  const query = new URLSearchParams({ page: String(page), ...(search ? { search } : {}), ...(expiring ? { expiring: 'true' } : {}) });
  const list = useApi<{ total: number; items: Contract[] }>(`/contracts?${query}`);
  const lookups = useApi<ContractLookups>('/finance/lookups');

  return (
    <Page
      title="Contracts"
      action={
        can('contracts', 'create') && (
          <button className="btn" onClick={() => setAdding(true)}>
            New contract
          </button>
        )
      }
    >
      <Alert>{list.error}</Alert>
      {adding && lookups.data && (
        <Panel title="New contract" onClose={() => setAdding(false)}>
          <ContractForm lookups={lookups.data} onSaved={(id) => window.location.assign(`/contracts/${id}`)} />
        </Panel>
      )}
      <div className="card space-y-3 overflow-x-auto">
        <div className="flex flex-wrap items-center gap-3">
          <input
            className="input max-w-xs"
            placeholder="Search contracts"
            aria-label="Search contracts"
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              setPage(1);
            }}
          />
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={expiring}
              onChange={(e) => {
                setExpiring(e.target.checked);
                setPage(1);
              }}
            />
            Ending within 30 days
          </label>
        </div>
        <table className="table">
          <thead>
            <tr>
              <th>Subject</th>
              <th>Customer</th>
              <th>Type</th>
              <th>Value</th>
              <th>Start</th>
              <th>End</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {list.data?.items.map((row) => (
              <tr key={row.id}>
                <td>
                  <Link className="text-indigo-700 hover:underline" href={`/contracts/${row.id}`}>
                    {row.subject}
                  </Link>
                </td>
                <td>{row.customer}</td>
                <td>{row.type ?? '—'}</td>
                <td>{money(row.value, row.currency)}</td>
                <td>{date(row.startDate)}</td>
                <td>{date(row.endDate) || '—'}</td>
                <td className="capitalize">{row.expired ? 'Expired' : row.status}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {list.data?.total === 0 && <p className="text-sm text-slate-500">No contracts.</p>}
        <Pager page={page} total={list.data?.total ?? 0} onPage={setPage} />
      </div>
    </Page>
  );
}
