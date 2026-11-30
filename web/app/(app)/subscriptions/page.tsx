'use client';

import Link from 'next/link';
import { useState } from 'react';
import { Panel } from '@/components/crm';
import type { Lookups } from '@/components/sales';
import { blankLine, SubscriptionLines, type BilledLine } from '@/components/subscription-lines';
import { Alert, Field, Form, Page, useCan } from '@/components/ui';
import { today } from '@/components/work';
import { api, useApi } from '@/lib/api';
import { date } from '@/lib/format';

interface Subscription {
  id: number;
  name: string;
  customer: string;
  currency: string;
  lines: BilledLine[];
  dueDays: number;
  autoSend: boolean;
  intervalMonths: number;
  intervalUnit: 'month' | 'week';
  status: 'active' | 'paused' | 'cancelled';
  periodsBilled: number;
  nextDate: string;
  lastError: string;
  invoices: { id: number; number: string; date: string }[];
}

const every = (count: number, unit: 'month' | 'week') => {
  if (unit === 'week') return count === 1 ? 'Weekly' : `Every ${count} weeks`;
  return count === 1 ? 'Monthly' : count === 12 ? 'Yearly' : `Every ${count} months`;
};

export default function SubscriptionsPage() {
  const can = useCan();
  const list = useApi<Subscription[]>('/subscriptions');
  const lookups = useApi<Lookups>('/finance/lookups');
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<Subscription | null>(null);
  const [error, setError] = useState('');
  const [newLines, setNewLines] = useState<BilledLine[]>([blankLine()]);
  const [editLines, setEditLines] = useState<BilledLine[]>([]);

  const act = async (path: string, method: string, body?: object) => {
    setError('');
    await api(`/subscriptions/${path}`, method, body).catch((reason: Error) => setError(reason.message));
    await list.reload();
  };

  return (
    <Page
      title="Subscriptions"
      action={
        can('subscriptions', 'create') && (
          <button
            className="btn"
            onClick={() => {
              setNewLines([blankLine(lookups.data?.defaults.taxIds)]);
              setAdding(true);
            }}
          >
            New subscription
          </button>
        )
      }
    >
      <Alert>{list.error || error}</Alert>
      <p className="text-sm text-slate-500">
        An invoice is raised on each billing date: as a draft for you to check, or emailed at once if you choose. Money is never taken automatically; the
        customer pays.
      </p>
      {adding && lookups.data && (
        <Panel title="New subscription" onClose={() => setAdding(false)}>
          <Form
            submit="Create subscription"
            onSubmit={async (values, form) => {
              await api('/subscriptions', 'POST', {
                name: values.name,
                customerId: Number(values.customerId),
                currencyId: Number(values.currencyId),
                intervalMonths: Number(values.intervalMonths),
                intervalUnit: values.intervalUnit,
                startDate: values.startDate,
                dueDays: Number(values.dueDays),
                autoSend: new FormData(form).has('autoSend'),
                lines: newLines,
              });
              setAdding(false);
              await list.reload();
            }}
          >
            <div className="grid gap-3 sm:grid-cols-3">
              <Field label="Name">
                <input className="input" name="name" required />
              </Field>
              <Field label="Customer">
                <select className="input" name="customerId" required>
                  <option value="">Choose…</option>
                  {lookups.data.customers.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Currency">
                <select className="input" name="currencyId">
                  {lookups.data.currencies.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.code}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Repeats every">
                <div className="flex gap-2">
                  <input className="input w-24" type="number" name="intervalMonths" min={1} max={36} defaultValue={1} required />
                  <select className="input" name="intervalUnit" aria-label="Weeks or months">
                    <option value="month">Months</option>
                    <option value="week">Weeks</option>
                  </select>
                </div>
              </Field>
              <Field label="First billing date">
                <input className="input" type="date" name="startDate" required defaultValue={today()} />
              </Field>
              <Field label="Days to pay">
                <input className="input" type="number" name="dueDays" min={0} max={365} defaultValue={15} required />
              </Field>
            </div>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" name="autoSend" /> Email each invoice automatically, with its PDF and a link to pay
            </label>
            <SubscriptionLines lines={newLines} taxes={lookups.data.taxes} onChange={setNewLines} />
          </Form>
        </Panel>
      )}
      {editing && (
        <Panel title={`Edit ${editing.name}`} onClose={() => setEditing(null)}>
          <Form
            key={editing.id}
            submit="Save changes"
            onSubmit={async (values, form) => {
              await api(`/subscriptions/${editing.id}`, 'PATCH', {
                name: values.name,
                dueDays: Number(values.dueDays),
                autoSend: new FormData(form).has('autoSend'),
                lines: editLines,
              });
              setEditing(null);
              await list.reload();
            }}
          >
            <div className="grid gap-3 sm:grid-cols-3">
              <Field label="Name">
                <input className="input" name="name" required defaultValue={editing.name} />
              </Field>
              <Field label="Days to pay">
                <input className="input" type="number" name="dueDays" min={0} max={365} defaultValue={editing.dueDays} required />
              </Field>
            </div>
            <SubscriptionLines lines={editLines} taxes={lookups.data?.taxes ?? []} onChange={setEditLines} />
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" name="autoSend" defaultChecked={editing.autoSend} /> Email each invoice automatically
            </label>
            <p className="text-xs text-slate-500">Changes apply to invoices raised from now on.</p>
          </Form>
        </Panel>
      )}
      <div className="card overflow-x-auto">
        <table className="table">
          <thead>
            <tr>
              <th>Subscription</th>
              <th>Customer</th>
              <th>Billing</th>
              <th>Next date</th>
              <th>Invoices</th>
              <th>Status</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {list.data?.map((row) => (
              <tr key={row.id}>
                <td>
                  {row.name}
                  <span className="block text-xs text-slate-500">
                    {row.lines.map((line) => `${line.quantity} × ${line.name} @ ${line.rate} ${row.currency}`).join(', ')}
                  </span>
                  {row.lastError && <span className="block text-xs text-red-700">Last attempt failed: {row.lastError}</span>}
                </td>
                <td>{row.customer}</td>
                <td>{every(row.intervalMonths, row.intervalUnit)}</td>
                <td>{row.status === 'active' ? date(row.nextDate) : '—'}</td>
                <td>
                  {row.invoices.slice(0, 5).map((invoice) => (
                    <Link key={invoice.id} className="block text-indigo-700 hover:underline" href={`/sales/invoices/${invoice.id}`}>
                      {invoice.number}
                    </Link>
                  ))}
                </td>
                <td className="capitalize">{row.status}</td>
                <td className="space-x-3 whitespace-nowrap">
                  {can('subscriptions', 'edit') && row.status !== 'cancelled' && (
                    <>
                      <button
                        className="text-indigo-700 hover:underline"
                        onClick={() => {
                          setEditLines(row.lines.map((line) => ({ ...blankLine(), ...line })));
                          setEditing(row);
                        }}
                      >
                        Edit
                      </button>
                      {row.status === 'active' && row.nextDate <= today() && (
                        <button className="text-indigo-700 hover:underline" onClick={() => act(`${row.id}/run`, 'POST')}>
                          Bill now
                        </button>
                      )}
                      <button
                        className="text-indigo-700 hover:underline"
                        onClick={() => act(`${row.id}/status`, 'POST', { status: row.status === 'active' ? 'paused' : 'active' })}
                      >
                        {row.status === 'active' ? 'Pause' : 'Resume'}
                      </button>
                      <button
                        className="text-red-700 hover:underline"
                        onClick={() => window.confirm(`Cancel "${row.name}"? It cannot be restarted.`) && act(`${row.id}/status`, 'POST', { status: 'cancelled' })}
                      >
                        Cancel
                      </button>
                    </>
                  )}
                  {can('subscriptions', 'delete') && row.periodsBilled === 0 && (
                    <button className="text-red-700 hover:underline" onClick={() => window.confirm(`Delete "${row.name}"?`) && act(`${row.id}`, 'DELETE')}>
                      Delete
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {list.data?.length === 0 && <p className="pt-3 text-sm text-slate-500">No subscriptions.</p>}
      </div>
    </Page>
  );
}
