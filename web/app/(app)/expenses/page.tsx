'use client';

import Link from 'next/link';
import { useState } from 'react';
import { BulkBar, Pick, PickAll, usePicked } from '@/components/bulk';
import { ImportCsv, Pager, Panel } from '@/components/crm';
import { RepeatForm } from '@/components/repeat';
import { Reminders } from '@/components/reminders';
import { money, type Lookups } from '@/components/sales';
import { Alert, Field, Form, Page, useCan } from '@/components/ui';
import { today, type WorkLookups } from '@/components/work';
import { api, useApi } from '@/lib/api';
import { date } from '@/lib/format';

interface Expense {
  id: number;
  categoryId: number;
  category: string;
  amount: string;
  currencyId: number;
  currency: string;
  spentOn: string;
  vendor: string;
  reference: string;
  note: string;
  customerId: number | null;
  projectId: number | null;
  billable: boolean;
  taxAmount: string;
  invoiceId: number | null;
  receiptName: string | null;
  addedBy: string | null;
  repeatEvery: number | null;
  repeatUnit: 'day' | 'week' | 'month' | 'year' | null;
  repeatUntil: string | null;
  repeatedFrom: number | null;
  title: string;
  paymentMode: string;
}
type Finance = Lookups & { categories: { id: number; name: string }[] };

export default function ExpensesPage() {
  const can = useCan();
  // The global search links here with ?search=. This page renders only in the browser.
  const [search, setSearch] = useState(() => new URLSearchParams(window.location.search).get('search') ?? '');
  const [category, setCategory] = useState('');
  const [page, setPage] = useState(1);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const query = new URLSearchParams({
    page: String(page),
    ...(search ? { search } : {}),
    ...(category ? { category } : {}),
    ...(from ? { from } : {}),
    ...(to ? { to } : {}),
  });
  const list = useApi<{ total: number; items: Expense[]; sums: { currency: string; amount: string }[] }>(`/expenses?${query}`);
  const finance = useApi<Finance>('/finance/lookups');
  const work = useApi<WorkLookups>('/planner/lookups');
  const [editing, setEditing] = useState<Expense | 'new' | null>(null);
  const [error, setError] = useState('');
  const current = editing === 'new' ? null : editing;
  const picked = usePicked(`${query}`);
  const [importing, setImporting] = useState(false);
  const [repeating, setRepeating] = useState<Expense | null>(null);
  const [reminding, setReminding] = useState<Expense | null>(null);

  const act = async (work_: () => Promise<unknown>) => {
    setError('');
    await work_().catch((reason: Error) => setError(reason.message));
    await list.reload();
  };

  return (
    <Page
      title="Expenses"
      action={
        can('expenses', 'create') && (
          <div className="flex gap-2">
            <button className="btn-light" onClick={() => setImporting(true)}>
              Import
            </button>
            <button className="btn" onClick={() => setEditing('new')}>
              Add expense
            </button>
          </div>
        )
      }
    >
      <Alert>{list.error || finance.error || error}</Alert>
      {editing && finance.data && (
        <Panel title={current ? 'Edit expense' : 'New expense'} onClose={() => setEditing(null)}>
          <Form
            key={current?.id ?? 'new'}
            submit="Save expense"
            onSubmit={async (values, form) => {
              const data = new FormData(form);
              const saved = await api<{ id: number }>(current ? `/expenses/${current.id}` : '/expenses', current ? 'PATCH' : 'POST', {
                categoryId: Number(values.categoryId),
                amount: values.amount,
                taxAmount: values.taxAmount || '0',
                currencyId: Number(values.currencyId),
                spentOn: values.spentOn,
                vendor: values.vendor,
                reference: values.reference,
                note: values.note,
                customerId: values.customerId ? Number(values.customerId) : null,
                projectId: values.projectId ? Number(values.projectId) : null,
                billable: data.has('billable'),
                title: values.title,
                paymentMode: values.paymentMode,
              });
              const receipt = data.get('receipt');
              if (receipt instanceof File && receipt.size > 0) {
                const upload = new FormData();
                upload.set('file', receipt);
                await api(`/expenses/${saved.id}/receipt`, 'POST', upload);
              }
              setEditing(null);
              await list.reload();
            }}
          >
            <div className="grid gap-3 sm:grid-cols-3">
              <Field label="Title">
                <input className="input" name="title" defaultValue={current?.title} />
              </Field>
              <Field label="Payment method">
                <select className="input" name="paymentMode" defaultValue={current?.paymentMode ?? ''}>
                  <option value="">Not recorded</option>
                  {current?.paymentMode && !finance.data.modes.some((m) => m.name === current.paymentMode) && <option>{current.paymentMode}</option>}
                  {finance.data.modes
                    .filter((m) => m.active || m.name === current?.paymentMode)
                    .map((m) => (
                      <option key={m.id}>{m.name}</option>
                    ))}
                </select>
              </Field>
              <Field label="Category">
                <select className="input" name="categoryId" defaultValue={current?.categoryId}>
                  {finance.data.categories.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Amount (including tax)">
                <input className="input" name="amount" required inputMode="decimal" defaultValue={current?.amount} />
              </Field>
              <Field label="Of which tax">
                <input className="input" name="taxAmount" inputMode="decimal" defaultValue={current?.taxAmount ?? '0'} />
              </Field>
              <Field label="Currency">
                <select className="input" name="currencyId" defaultValue={current?.currencyId ?? finance.data.currencies[0]?.id}>
                  {finance.data.currencies.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.code}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Date">
                <input className="input" type="date" name="spentOn" required defaultValue={current?.spentOn ?? today()} />
              </Field>
              <Field label="Vendor">
                <input className="input" name="vendor" defaultValue={current?.vendor} />
              </Field>
              <Field label="Reference">
                <input className="input" name="reference" defaultValue={current?.reference} />
              </Field>
              <Field label="Customer">
                <select className="input" name="customerId" defaultValue={current?.customerId ?? ''}>
                  <option value="">None</option>
                  {finance.data.customers.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Project">
                <select className="input" name="projectId" defaultValue={current?.projectId ?? ''}>
                  <option value="">None</option>
                  {work.data?.projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label={current?.receiptName ? 'Replace receipt' : 'Receipt (up to 10 MB)'}>
                <input className="block text-sm" type="file" name="receipt" />
              </Field>
            </div>
            <Field label="Note">
              <input className="input" name="note" defaultValue={current?.note} />
            </Field>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" name="billable" defaultChecked={current?.billable} /> Bill this to the customer
            </label>
          </Form>
        </Panel>
      )}

      {importing && (
        <ImportCsv
          path="/expenses/import"
          columns="date (YYYY-MM-DD), category, amount, currency, vendor, reference, note, title, payment method"
          onDone={list.reload}
          onClose={() => setImporting(false)}
        />
      )}
      {reminding && (
        <Panel title={`Reminders: ${reminding.category} ${money(reminding.amount, reminding.currency)}`} onClose={() => setReminding(null)}>
          <Reminders key={reminding.id} kind="expense" recordId={reminding.id} />
        </Panel>
      )}
      {repeating && (
        <Panel title={`Repeat: ${repeating.category} ${money(repeating.amount, repeating.currency)}`} onClose={() => setRepeating(null)}>
          <RepeatForm
            key={repeating.id}
            path={`/recurring/expenses/${repeating.id}`}
            current={repeating}
            onSaved={async () => {
              setRepeating(null);
              await list.reload();
            }}
          />
        </Panel>
      )}

      <div className="card space-y-3 overflow-x-auto">
        <div className="flex flex-wrap items-center gap-2">
          <input
            className="input max-w-xs"
            placeholder="Search vendor, note, reference"
            aria-label="Search expenses"
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              setPage(1);
            }}
          />
          <select
            className="input w-auto"
            aria-label="Category"
            value={category}
            onChange={(e) => {
              setCategory(e.target.value);
              setPage(1);
            }}
          >
            <option value="">All categories</option>
            {finance.data?.categories.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
          <label className="flex items-center gap-1 text-sm text-slate-500">
            From
            <input
              className="input w-auto"
              type="date"
              aria-label="Spent from"
              value={from}
              onChange={(e) => {
                setFrom(e.target.value);
                setPage(1);
              }}
            />
          </label>
          <label className="flex items-center gap-1 text-sm text-slate-500">
            to
            <input
              className="input w-auto"
              type="date"
              aria-label="Spent to"
              value={to}
              onChange={(e) => {
                setTo(e.target.value);
                setPage(1);
              }}
            />
          </label>
          <a className="btn-light" href={`/api/expenses/export?${query}`}>
            Export CSV
          </a>
          <p className="ml-auto text-sm font-medium">{list.data?.sums.map((sum) => money(sum.amount, sum.currency)).join(' · ')}</p>
        </div>
        {picked.ids.length > 0 && can('invoices', 'create') && can('expenses', 'edit') && (
          <button
            className="btn-light"
            onClick={() =>
              window.confirm(`Put ${picked.ids.length} expenses on one draft invoice?`) &&
              act(async () => {
                const result = await api<{ invoiceId: number }>('/expenses/invoice', 'POST', { ids: picked.ids });
                window.location.assign(`/sales/invoices/${result.invoiceId}`);
              })
            }
          >
            Invoice the chosen expenses together
          </button>
        )}
        <BulkBar
          picked={picked}
          path="/bulk/expenses"
          onDone={list.reload}
          choices={[
            ...(can('expenses', 'edit')
              ? [{ label: 'Set category', body: (value: string) => ({ action: 'category', categoryId: Number(value) }), options: finance.data?.categories ?? [] }]
              : []),
            ...(can('expenses', 'delete')
              ? [{ label: 'Delete', body: () => ({ action: 'delete' }), confirm: 'Delete the chosen expenses? Invoiced ones are kept.' }]
              : []),
          ]}
        />
        <table className="table">
          <thead>
            <tr>
              <th>
                <PickAll picked={picked} ids={list.data?.items.filter((row) => !row.invoiceId).map((row) => row.id) ?? []} />
              </th>
              <th>Date</th>
              <th>Category</th>
              <th>Vendor</th>
              <th>Amount</th>
              <th>Billing</th>
              <th>Added by</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {list.data?.items.map((row) => (
              <tr key={row.id}>
                <td>{!row.invoiceId && <Pick picked={picked} id={row.id} label={row.category} />}</td>
                <td>{date(row.spentOn)}</td>
                <td>{row.category}</td>
                <td>
                  {row.title && <span className="block font-medium">{row.title}</span>}
                  {row.vendor}
                  {row.paymentMode && <span className="block text-xs text-slate-500">Paid by {row.paymentMode}</span>}
                  {row.note &&<span className="block text-xs text-slate-500">{row.note}</span>}
                  {row.receiptName && (
                    <a className="block text-xs text-indigo-700 hover:underline" href={`/api/expenses/${row.id}/receipt`}>
                      {row.receiptName}
                    </a>
                  )}
                </td>
                <td>{money(row.amount, row.currency)}</td>
                <td>
                  {row.invoiceId ? (
                    <Link className="text-indigo-700 hover:underline" href={`/sales/invoices/${row.invoiceId}`}>
                      Invoiced
                    </Link>
                  ) : row.billable ? (
                    can('invoices', 'create') && can('expenses', 'edit') ? (
                      <button
                        className="text-indigo-700 hover:underline"
                        onClick={() => window.confirm('Create a draft invoice for this expense?') && act(() => api(`/expenses/${row.id}/invoice`, 'POST'))}
                      >
                        Create invoice
                      </button>
                    ) : (
                      'Billable'
                    )
                  ) : (
                    '—'
                  )}
                </td>
                <td>{row.addedBy}</td>
                <td className="space-x-3 whitespace-nowrap">
                  {!row.invoiceId && can('expenses', 'edit') && (
                    <button className="text-indigo-700 hover:underline" onClick={() => setEditing(row)}>
                      Edit
                    </button>
                  )}
                  <button className="text-indigo-700 hover:underline" onClick={() => setReminding(row)}>
                    Reminders
                  </button>
                  {can('expenses', 'create') && (
                    <button className="text-indigo-700 hover:underline" onClick={() => act(() => api(`/expenses/${row.id}/copy`, 'POST'))}>
                      Copy
                    </button>
                  )}
                  {!row.repeatedFrom && can('expenses', 'edit') && (
                    <button className="text-indigo-700 hover:underline" onClick={() => setRepeating(row)}>
                      {row.repeatEvery ? 'Repeating' : 'Repeat'}
                    </button>
                  )}
                  {!row.invoiceId && can('expenses', 'delete') && (
                    <button
                      className="text-red-700 hover:underline"
                      onClick={() => window.confirm('Delete this expense and its receipt?') && act(() => api(`/expenses/${row.id}`, 'DELETE'))}
                    >
                      Delete
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {list.data?.total === 0 && <p className="text-sm text-slate-500">No expenses.</p>}
        <Pager page={page} total={list.data?.total ?? 0} onPage={setPage} />
      </div>
    </Page>
  );
}
