'use client';

import Link from 'next/link';
import { useState } from 'react';
import { Pager } from '@/components/crm';
import { money, type Lookups } from '@/components/sales';
import { Alert, Page, useCan } from '@/components/ui';
import { useApi } from '@/lib/api';
import { date } from '@/lib/format';
import { OnlineAttempts } from '@/components/online-attempts';

interface Row {
  id: number;
  amount: string;
  currency: string;
  paidOn: string;
  mode: string;
  reference: string;
  note: string;
  invoiceId: number;
  invoice: string;
  clientName: string;
}

export default function PaymentsPage() {
  const can = useCan();
  const [page, setPage] = useState(1);
  const [filters, setFilters] = useState({ search: '', customer: '', mode: '', from: '', to: '' });
  const set = (name: keyof typeof filters, value: string) => {
    setFilters({ ...filters, [name]: value });
    setPage(1);
  };
  const query = new URLSearchParams(Object.fromEntries(Object.entries(filters).filter(([, value]) => value)));
  const list = useApi<{ total: number; items: Row[]; sums: { currency: string; amount: string }[] }>(`/sales/payments?page=${page}&${query}`);
  const lookups = useApi<Lookups>('/finance/lookups');
  return (
    <Page
      title="Payments"
      action={
        can('payments', 'create') && (
          <Link className="btn" href="/sales/payments/batch">
            Record several
          </Link>
        )
      }
    >
      <Alert>{list.error}</Alert>
      <OnlineAttempts />
      <div className="card space-y-3 overflow-x-auto">
        <div className="flex flex-wrap items-center gap-2">
          <input
            className="input max-w-xs"
            placeholder="Search invoice, customer, reference"
            aria-label="Search payments"
            value={filters.search}
            onChange={(event) => set('search', event.target.value)}
          />
          <select className="input w-auto" aria-label="Customer" value={filters.customer} onChange={(event) => set('customer', event.target.value)}>
            <option value="">All customers</option>
            {lookups.data?.customers.map((customer) => (
              <option key={customer.id} value={customer.id}>
                {customer.name}
              </option>
            ))}
          </select>
          <select className="input w-auto" aria-label="Method" value={filters.mode} onChange={(event) => set('mode', event.target.value)}>
            <option value="">All methods</option>
            {lookups.data?.modes.map((mode) => (
              <option key={mode.id}>{mode.name}</option>
            ))}
          </select>
          <label className="flex items-center gap-1 text-sm text-slate-500">
            Paid from
            <input className="input w-auto" type="date" aria-label="Paid from" value={filters.from} onChange={(event) => set('from', event.target.value)} />
          </label>
          <label className="flex items-center gap-1 text-sm text-slate-500">
            to
            <input className="input w-auto" type="date" aria-label="Paid to" value={filters.to} onChange={(event) => set('to', event.target.value)} />
          </label>
          <a className="btn-light" href={`/api/sales/payments/export?${query}`}>
            Export CSV
          </a>
          <p className="ml-auto text-sm font-medium">{list.data?.sums.map((sum) => money(sum.amount, sum.currency)).join(' · ')}</p>
        </div>
        <table className="table">
          <thead>
            <tr>
              <th>Date</th>
              <th>Invoice</th>
              <th>Customer</th>
              <th>Method</th>
              <th>Reference</th>
              <th>Amount</th>
            </tr>
          </thead>
          <tbody>
            {list.data?.items.map((row) => (
              <tr key={row.id}>
                <td>{date(row.paidOn)}</td>
                <td>
                  <Link className="text-indigo-700 hover:underline" href={`/sales/invoices/${row.invoiceId}`}>
                    {row.invoice}
                  </Link>
                </td>
                <td>{row.clientName}</td>
                <td>{row.mode}</td>
                <td>
                  {row.reference}
                  {row.note && <span className="block text-xs text-slate-500">{row.note}</span>}
                </td>
                <td>{money(row.amount, row.currency)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {list.data?.total === 0 && <p className="text-sm text-slate-500">No payments found.</p>}
        <Pager page={page} total={list.data?.total ?? 0} onPage={setPage} />
      </div>
    </Page>
  );
}
