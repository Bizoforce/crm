'use client';

import Link from 'next/link';
import { useState } from 'react';
import { Pager, type Named } from '@/components/crm';
import { Alert, Page, useCan, when } from '@/components/ui';
import { api, useApi } from '@/lib/api';

interface Row {
  id: number;
  formName: string;
  name: string;
  email: string;
  phone: string;
  company: string;
  subject: string;
  details: string;
  status: string;
  assignedTo: number | null;
  assignee: string | null;
  leadId: number | null;
  createdAt: string;
  fileName: string | null;
  documentId: number | null;
  documentKind: 'estimate' | 'proposal' | null;
}

/** Starts a draft: an estimate needs a customer, a proposal can go to the lead. */
function StartDocument({ row, customers }: { row: Row; customers: Named[] }) {
  const can = useCan();
  const [customer, setCustomer] = useState('');
  const [error, setError] = useState('');
  const start = async (to: 'estimate' | 'proposal') => {
    setError('');
    try {
      const made = await api<{ id: number; path: string }>(`/estimate-requests/${row.id}/document`, 'POST', {
        to,
        customerId: customer ? Number(customer) : null,
      });
      window.location.assign(`/sales/${made.path}/${made.id}`);
    } catch (reason) {
      setError((reason as Error).message);
    }
  };
  if (!can('estimates', 'create') && !can('proposals', 'create')) return null;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <select className="input w-auto" aria-label="Customer for the document" value={customer} onChange={(event) => setCustomer(event.target.value)}>
        <option value="">No customer yet</option>
        {customers.map((item) => (
          <option key={item.id} value={item.id}>
            {item.name}
          </option>
        ))}
      </select>
      {can('estimates', 'create') && (
        <button className="btn-light" disabled={!customer} onClick={() => start('estimate')}>
          Create estimate
        </button>
      )}
      {can('proposals', 'create') && (
        <button className="btn-light" onClick={() => start('proposal')}>
          Create proposal
        </button>
      )}
      <Alert>{error}</Alert>
    </div>
  );
}

const STATUS: Record<string, string> = { new: 'New', in_progress: 'In progress', quoted: 'Quoted', closed: 'Closed' };

export default function EstimateRequestsPage() {
  const can = useCan();
  const [status, setStatus] = useState('open');
  const [page, setPage] = useState(1);
  const list = useApi<{ total: number; items: Row[]; staff: Named[] }>(`/estimate-requests?status=${status}&page=${page}`);
  const [error, setError] = useState('');
  const edit = can('estimates', 'edit');
  const lookups = useApi<{ customers: Named[] }>('/finance/lookups');

  const act = async (work: () => Promise<unknown>) => {
    setError('');
    await work().catch((reason: Error) => setError(reason.message));
    await list.reload();
  };

  return (
    <Page title="Estimate requests">
      <Alert>{list.error || error}</Alert>
      <p className="text-sm text-slate-500">
        Requests arrive through a web form that creates “An estimate request”.
        {can('crm_setup', 'edit') && (
          <Link className="ml-1 text-indigo-700 hover:underline" href="/web-forms">
            Manage web forms
          </Link>
        )}
      </p>
      <select
        className="input w-auto"
        aria-label="Status"
        value={status}
        onChange={(event) => {
          setStatus(event.target.value);
          setPage(1);
        }}
      >
        <option value="open">Open</option>
        <option value="all">All</option>
        {Object.entries(STATUS).map(([value, label]) => (
          <option key={value} value={value}>
            {label}
          </option>
        ))}
      </select>
      {list.data?.items.map((row) => (
        <div key={row.id} className="card space-y-2 text-sm">
          <p className="font-medium">
            {row.subject || 'Request'} · {row.name}
            {row.company && `, ${row.company}`}
          </p>
          <p className="text-slate-500">
            {row.email} {row.phone && `· ${row.phone}`} · {row.formName} · {when(row.createdAt)}
          </p>
          <p className="whitespace-pre-wrap">{row.details}</p>
          {row.fileName && (
            <a className="block text-indigo-700 hover:underline" href={`/api/estimate-requests/${row.id}/file`}>
              {row.fileName}
            </a>
          )}
          {row.documentId ? (
            <Link className="block text-indigo-700 hover:underline" href={`/sales/${row.documentKind}s/${row.documentId}`}>
              Open the {row.documentKind}
            </Link>
          ) : (
            edit && <StartDocument row={row} customers={lookups.data?.customers ?? []} />
          )}
          <div className="flex flex-wrap items-center gap-3">
            <select
              className="input w-auto"
              aria-label="Request status"
              value={row.status}
              disabled={!edit}
              onChange={(event) => act(() => api(`/estimate-requests/${row.id}`, 'PATCH', { status: event.target.value }))}
            >
              {Object.entries(STATUS).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
            <select
              className="input w-auto"
              aria-label="Assigned to"
              value={row.assignedTo ?? ''}
              disabled={!edit}
              onChange={(event) =>
                act(() => api(`/estimate-requests/${row.id}`, 'PATCH', { assignedTo: event.target.value ? Number(event.target.value) : null }))
              }
            >
              <option value="">Nobody</option>
              {list.data!.staff.map((person) => (
                <option key={person.id} value={person.id}>
                  {person.name}
                </option>
              ))}
            </select>
            {row.leadId ? (
              <Link className="text-indigo-700 hover:underline" href={`/leads/${row.leadId}`}>
                Open the lead
              </Link>
            ) : (
              edit && can('leads', 'create') && (
                <button className="btn-light" onClick={() => act(() => api(`/estimate-requests/${row.id}/lead`, 'POST'))}>
                  Make a lead
                </button>
              )
            )}
            {can('estimates', 'delete') && (
              <button
                className="text-red-700 hover:underline"
                onClick={() => window.confirm('Delete this request?') && act(() => api(`/estimate-requests/${row.id}`, 'DELETE'))}
              >
                Delete
              </button>
            )}
          </div>
        </div>
      ))}
      {list.data?.total === 0 && <p className="text-sm text-slate-500">No requests.</p>}
      <Pager page={page} total={list.data?.total ?? 0} onPage={setPage} />
    </Page>
  );
}
