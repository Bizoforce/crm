'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { Pager } from '@/components/crm';
import { Pipeline } from '@/components/pipeline';
import { isKind, KINDS, money, State, STATE_LABEL, type Doc, type KindPath, type Lookups } from '@/components/sales';
import { Alert, Page, useCan } from '@/components/ui';
import { api, useApi } from '@/lib/api';
import { date } from '@/lib/format';
import { Pick, usePicked } from '@/components/bulk';

function List({ kind }: { kind: KindPath }) {
  const meta = KINDS[kind];
  const can = useCan();
  const [search, setSearch] = useState('');
  const [state, setState] = useState('');
  const [page, setPage] = useState(1);
  const [filters, setFilters] = useState({ from: '', to: '', customer: '', salesPerson: '' });
  const set = (name: keyof typeof filters, value: string) => {
    setFilters({ ...filters, [name]: value });
    setPage(1);
  };
  const chosen = Object.fromEntries(Object.entries(filters).filter(([, value]) => value));
  const query = new URLSearchParams({ page: String(page), ...(search ? { search } : {}), ...(state ? { state } : {}), ...chosen });
  const list = useApi<{ total: number; items: Doc[]; totals: { currency: string; outstanding: string; overdue: string; paid: string }[] }>(
    `/sales/${kind}?${query}`,
  );
  const lookups = useApi<Lookups>('/finance/lookups');
  const quote = kind === 'proposals' || kind === 'estimates';
  const [board, setBoard] = useState(false);
  const picked = usePicked(`${query}`);
  const mayMerge = kind === 'invoices' && can('invoices', 'create') && can('invoices', 'delete');
  const [mergeError, setMergeError] = useState('');

  return (
    <Page
      title={meta.title}
      action={
        <div className="flex gap-2">
          {quote && (
            <button className="btn-light" onClick={() => setBoard(!board)}>
              {board ? 'List view' : 'Board view'}
            </button>
          )}
          {can(meta.feature, 'create') && (
            <Link className="btn" href={`/sales/${kind}/new`}>
              New {meta.one}
            </Link>
          )}
        </div>
      }
    >
      <Alert>{list.error}</Alert>
      {board && <Pipeline kind={kind} />}
      <div className={board ? 'hidden' : 'card space-y-3 overflow-x-auto'}>
        <div className="flex flex-wrap gap-2">
          <input
            className="input max-w-xs"
            placeholder="Search number, customer, subject"
            aria-label="Search"
            value={search}
            onChange={(event) => {
              setSearch(event.target.value);
              setPage(1);
            }}
          />
          <select
            className="input w-auto"
            aria-label="Status"
            value={state}
            onChange={(event) => {
              setState(event.target.value);
              setPage(1);
            }}
          >
            <option value="">All statuses</option>
            {meta.states.map((value) => (
              <option key={value} value={value}>
                {STATE_LABEL[value]}
              </option>
            ))}
          </select>
          <select className="input w-auto" aria-label="Customer" value={filters.customer} onChange={(event) => set('customer', event.target.value)}>
            <option value="">All customers</option>
            {lookups.data?.customers.map((customer) => (
              <option key={customer.id} value={customer.id}>
                {customer.name}
              </option>
            ))}
          </select>
          <select className="input w-auto" aria-label="Sales person" value={filters.salesPerson} onChange={(event) => set('salesPerson', event.target.value)}>
            <option value="">All sales people</option>
            {lookups.data?.staff.map((person) => (
              <option key={person.id} value={person.id}>
                {person.name}
              </option>
            ))}
          </select>
          <label className="flex items-center gap-1 text-sm text-slate-500">
            From
            <input className="input w-auto" type="date" aria-label="Dated from" value={filters.from} onChange={(event) => set('from', event.target.value)} />
          </label>
          <label className="flex items-center gap-1 text-sm text-slate-500">
            to
            <input className="input w-auto" type="date" aria-label="Dated to" value={filters.to} onChange={(event) => set('to', event.target.value)} />
          </label>
          <a className="btn-light" href={`/api/sales/${kind}/export?${query}`}>
            Export CSV
          </a>
        </div>
        {list.data?.totals.map((total) => (
          <dl key={total.currency} className="flex flex-wrap gap-x-8 gap-y-1 text-sm">
            {(
              [
                ['Outstanding', total.outstanding],
                ['Of which overdue', total.overdue],
                ['Paid or credited', total.paid],
              ] as const
            ).map(([label, value]) => (
              <div key={label}>
                <dt className="text-xs text-slate-500">{label}</dt>
                <dd className="font-semibold">{money(value, total.currency)}</dd>
              </div>
            ))}
          </dl>
        ))}
        <Alert>{mergeError}</Alert>
        {mayMerge && picked.ids.length > 1 && (
          <button
            className="btn-light"
            onClick={async () => {
              if (!window.confirm(`Merge ${picked.ids.length} drafts into one? The originals are removed.`)) return;
              setMergeError('');
              try {
                const result = await api<{ id: number }>('/sales/invoices/merge', 'POST', { ids: picked.ids });
                window.location.assign(`/sales/invoices/${result.id}`);
              } catch (reason) {
                setMergeError((reason as Error).message);
              }
            }}
          >
            Merge {picked.ids.length} drafts
          </button>
        )}
        <table className="table">
          <thead>
            <tr>
              {mayMerge && <th />}
              <th>Number</th>
              <th>For</th>
              <th>Date</th>
              {meta.due && <th>{meta.due}</th>}
              <th>Total</th>
              {(kind === 'invoices' || kind === 'credit-notes') && <th>Balance</th>}
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {list.data?.items.map((doc) => (
              <tr key={doc.id}>
                {mayMerge && <td>{doc.status === 'draft' && <Pick picked={picked} id={doc.id} label={doc.number} />}</td>}
                <td>
                  <Link className="text-indigo-700 hover:underline" href={`/sales/${kind}/${doc.id}`}>
                    {doc.number}
                  </Link>
                </td>
                <td>
                  {doc.clientName}
                  {doc.subject && <span className="block text-xs text-slate-500">{doc.subject}</span>}
                </td>
                <td>{date(doc.issueDate)}</td>
                {meta.due && <td>{date(doc.dueDate) || '—'}</td>}
                <td>{money(doc.total, doc.currency)}</td>
                {(kind === 'invoices' || kind === 'credit-notes') && <td>{money(doc.balance, doc.currency)}</td>}
                <td>
                  <State state={doc.state} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {list.data?.total === 0 && <p className="text-sm text-slate-500">Nothing here yet.</p>}
        <Pager page={page} total={list.data?.total ?? 0} onPage={setPage} />
        {(list.data?.items.length ?? 0) > 0 && (
          <a className="text-sm text-indigo-700 hover:underline" href={`/api/sales/${kind}/pdf?ids=${list.data!.items.slice(0, 50).map((doc) => doc.id).join(',')}`}>
            Download this page as one PDF
          </a>
        )}
      </div>
    </Page>
  );
}

export default function SalesListPage() {
  const { kind } = useParams<{ kind: string }>();
  return isKind(kind) ? <List key={kind} kind={kind} /> : <Alert>Page not found</Alert>;
}
