'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { Pager, Panel } from '@/components/crm';
import { choices, RecordForm, startSearch } from '@/components/record-form';
import { type Lookups } from '@/components/resource-fields';
import { margin, RATE_NAMES, rateFields } from '@/components/selling';
import { Alert, Page, useCan } from '@/components/ui';
import { api, useApi } from '@/lib/api';
import { date, today } from '@/lib/format';

interface Deployment {
  id: number;
  candidateId: number;
  candidate: string;
  customerId: number;
  customer: string;
  vendorId: number | null;
  vendor: string | null;
  poId: number | null;
  po: string | null;
  role: string;
  location: string;
  startDate: string;
  endDate: string | null;
  status: string;
  notes: string;
  running: boolean;
  overdue: boolean;
  billRate: string | null;
  payRate: string | null;
  rateUnit: string;
  currencyId: number | null;
  currency: string | null;
  needsTimesheet: boolean;
}

const STATUS: [string, string][] = [
  ['proposed', 'Proposed'],
  ['active', 'Active'],
  ['ended', 'Ended'],
  ['cancelled', 'Cancelled'],
];

export default function DeploymentsPage() {
  const can = useCan();
  const router = useRouter();
  const [search, setSearch] = useState(startSearch);
  const [status, setStatus] = useState('');
  const [page, setPage] = useState(1);
  const list = useApi<{ items: Deployment[]; total: number }>(`/resources/deployments?search=${encodeURIComponent(search)}&status=${status}&page=${page}`);
  const lookups = useApi<Lookups>('/resources/lookups');
  const [editing, setEditing] = useState<Deployment | 'new' | null>(null);
  const [error, setError] = useState('');
  const current = editing === 'new' ? null : editing;
  const options = lookups.data;
  const seesRates = can('rates', 'view');
  const setsRates = can('rates', 'view') && can('rates', 'edit');
  const orderName = (order: Lookups['orders'][number]) => {
    const party = order.customerId
      ? options?.customers.find((item) => item.id === order.customerId)?.name
      : options?.vendors.find((item) => item.id === order.vendorId)?.name;
    return `${order.number}${party ? ` (${party})` : ''}`;
  };

  return (
    <Page
      title="Deployments"
      action={
        can('resources', 'create') && (
          <button className="btn" onClick={() => setEditing('new')}>
            Add deployment
          </button>
        )
      }
    >
      <Alert>{list.error || error}</Alert>
      {editing && options && (
        <Panel title={current ? `${current.candidate} at ${current.customer}` : 'New deployment'} onClose={() => setEditing(null)}>
          <fieldset disabled={!can('resources', current ? 'edit' : 'create')}>
            <RecordForm
              key={current?.id ?? 'new'}
              values={current ?? { status: 'active', startDate: today(), rateUnit: 'month', needsTimesheet: false }}
              fields={[
                { name: 'candidateId', label: 'Resource', type: 'select', numeric: true, required: true, options: choices(options.candidates) },
                { name: 'customerId', label: 'Client', type: 'select', numeric: true, required: true, options: choices(options.customers) },
                { name: 'vendorId', label: 'Vendor', type: 'select', numeric: true, options: choices(options.vendors) },
                { name: 'poId', label: 'Purchase order', type: 'select', numeric: true, options: options.orders.map((order) => [order.id, orderName(order)]) },
                { name: 'role', label: 'Role at the client' },
                { name: 'location', label: 'Location' },
                { name: 'startDate', label: 'Start', type: 'date', required: true },
                { name: 'endDate', label: 'End', type: 'date' },
                { name: 'status', label: 'Status', type: 'select', required: true, options: STATUS },
                ...(setsRates ? rateFields(options.currencies) : []),
                { name: 'needsTimesheet', label: 'Client approves a timesheet before billing', type: 'checkbox' },
                { name: 'notes', label: 'Notes', type: 'textarea' },
              ]}
              onSave={async (values) => {
                // Left out entirely, so that saved rates are not touched.
                if (!setsRates) for (const name of RATE_NAMES) delete values[name];
                await api(current ? `/resources/deployments/${current.id}` : '/resources/deployments', current ? 'PUT' : 'POST', values);
                setEditing(null);
                await list.reload();
              }}
            />
          </fieldset>
          {current && can('resources', 'delete') && (
            <button
              className="text-sm text-red-700 hover:underline"
              onClick={async () => {
                if (!window.confirm('Delete this deployment? To keep the history, set it to Ended instead.')) return;
                await api(`/resources/deployments/${current.id}`, 'DELETE').catch((reason: Error) => setError(reason.message));
                setEditing(null);
                await list.reload();
              }}
            >
              Delete this deployment
            </button>
          )}
        </Panel>
      )}
      {current && seesRates && can('invoices', 'create') && current.billRate && current.needsTimesheet && (
        <p className="text-sm text-slate-600">
          This client approves a timesheet. Record it and bill under{' '}
          <Link className="text-indigo-700 hover:underline" href="/billing">
            Monthly billing
          </Link>
          .
        </p>
      )}
      {current && seesRates && can('invoices', 'create') && current.billRate && !current.needsTimesheet && (
        <Panel title={`Draft an invoice for ${current.candidate}`}>
          <p className="text-sm text-slate-500">
            At {current.currency} {current.billRate} per {current.rateUnit}. The invoice is a draft: add tax and check it before sending.
          </p>
          <RecordForm
            key={`bill${current.id}`}
            submit="Create draft invoice"
            values={{ month: today().slice(0, 7), quantity: current.rateUnit === 'month' ? '1' : '' }}
            fields={[
              { name: 'month', label: 'Month (YYYY-MM)', required: true },
              { name: 'quantity', label: `Number of ${current.rateUnit}s`, type: 'money', required: true },
            ]}
            onSave={async (values) => {
              const made = await api<{ invoiceId: number }>(`/resources/deployments/${current.id}/invoice`, 'POST', values);
              router.push(`/sales/invoices/${made.invoiceId}`);
            }}
          />
        </Panel>
      )}
      <div className="flex flex-wrap gap-2">
        <input
          className="input max-w-sm"
          type="search"
          placeholder="Resource, client, vendor or role"
          aria-label="Search deployments"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setPage(1);
          }}
        />
        <select
          className="input w-auto"
          aria-label="Status"
          value={status}
          onChange={(e) => {
            setStatus(e.target.value);
            setPage(1);
          }}
        >
          <option value="">All</option>
          <option value="running">Running today</option>
          {STATUS.map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </div>
      <div className="card overflow-x-auto">
        <table className="table">
          <thead>
            <tr>
              <th>Resource</th>
              <th>Client</th>
              <th>Vendor</th>
              <th>Role</th>
              <th>From</th>
              <th>To</th>
              <th>PO</th>
              {seesRates && <th>Rate / margin</th>}
              <th>Status</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {list.data?.items.map((item) => (
              <tr key={item.id}>
                <td>
                  <Link className="text-indigo-700 hover:underline" href={`/resources/${item.candidateId}`}>
                    {item.candidate}
                  </Link>
                </td>
                <td>{item.customer}</td>
                <td>{item.vendor ?? '—'}</td>
                <td>{item.role || '—'}</td>
                <td>{date(item.startDate)}</td>
                <td>{date(item.endDate) || '—'}</td>
                <td>{item.po ?? '—'}</td>
                {seesRates && (
                  <td>
                    {item.billRate ? `${item.currency} ${item.billRate}` : '—'}
                    {margin(item.billRate, item.payRate) && <span className="block text-xs text-slate-500">margin {margin(item.billRate, item.payRate)}</span>}
                  </td>
                )}
                <td>
                  <span className="capitalize">{item.status}</span>
                  {item.overdue && <span className="block text-xs text-red-700">End date has passed</span>}
                </td>
                <td>
                  <button className="text-indigo-700 hover:underline" onClick={() => setEditing(item)}>
                    Edit
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {list.data?.total === 0 && <p className="pt-3 text-sm text-slate-500">No deployments found.</p>}
        {list.data && <Pager page={page} total={list.data.total} onPage={setPage} />}
      </div>
    </Page>
  );
}
