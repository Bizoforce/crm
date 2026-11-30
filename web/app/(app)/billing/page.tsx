'use client';

// Draft invoices for everyone deployed in a month, in one go.
import Link from 'next/link';
import { useState } from 'react';
import { money } from '@/components/sales';
import { Alert, Field, Form, Page } from '@/components/ui';
import { api, useApi } from '@/lib/api';
import { date, today } from '@/lib/format';

interface Row {
  deploymentId: number;
  candidate: string;
  customer: string;
  role: string;
  po: string | null;
  poEndsEarly: string | null;
  billRate: string | null;
  currency: string | null;
  unit: 'month' | 'day' | 'hour';
  from: string;
  to: string;
  days: number;
  monthDays: number;
  quantity: string;
  invoiceId: number | null;
  problem: string | null;
  needsTimesheet: boolean;
  approval: { quantity: string; approvedBy: string; approvedOn: string; note: string } | null;
  workingDays: number | null;
  /** Working days or nothing, to start a timesheet from. */
  expected: string;
}

interface Missed {
  joined: { submissionId: number; candidate: string; customer: string; requirement: string }[];
  proposed: { deploymentId: number; candidate: string; customer: string; startDate: string }[];
  unrated: { deploymentId: number; candidate: string; customer: string }[];
}

/** The month before this one: billing is usually done after it ends. */
function lastMonth() {
  const [year, month] = today().split('-').map(Number);
  return month === 1 ? `${year - 1}-12` : `${year}-${String(month - 1).padStart(2, '0')}`;
}

/**
 * What the line will come to before tax. The server works it out again, exactly. A monthly rate is
 * shared by calendar days, or by the month's working days where a timesheet is approved.
 */
const amount = (row: Row, quantity: string) => {
  const outOf = row.unit !== 'month' ? 1 : row.needsTimesheet ? row.workingDays! : row.monthDays;
  const share = row.unit === 'month' ? Math.min(1, Number(quantity || 0) / outOf) : Number(quantity || 0);
  return (Number(row.billRate) * share).toFixed(2);
};

const canBill = (row: Row, quantity: string) => !row.invoiceId && !row.problem && Number(quantity) > 0;

/** Who is being missed: they would not be on the list, or could not be billed. */
function NotBilled() {
  const missed = useApi<Missed>('/resources/billing/missed');
  const data = missed.data;
  if (!data) return <Alert>{missed.error}</Alert>;
  const search = (name: string) => `/deployments?search=${encodeURIComponent(name)}`;
  const items = [
    ...data.joined.map((item) => ({
      key: `j${item.submissionId}`,
      text: `${item.candidate} at ${item.customer} is marked joined but has no deployment.`,
      href: `/submissions/${item.submissionId}`,
      action: 'Create it',
    })),
    ...data.proposed.map((item) => ({
      key: `p${item.deploymentId}`,
      text: `${item.candidate} at ${item.customer} was due to start on ${date(item.startDate)} and is still Proposed.`,
      href: search(item.candidate),
      action: 'Update it',
    })),
    ...data.unrated.map((item) => ({
      key: `r${item.deploymentId}`,
      text: `${item.candidate} at ${item.customer} has no client rate.`,
      href: search(item.candidate),
      action: 'Add it',
    })),
  ];
  if (items.length === 0) return null;
  return (
    <div className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
      <h2 className="font-semibold">Not being billed ({items.length})</h2>
      <ul className="mt-1 space-y-1">
        {items.map((item) => (
          <li key={item.key}>
            {item.text}{' '}
            <Link className="font-medium underline" href={item.href}>
              {item.action}
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Records what the client approved. Until then the line cannot be billed. */
function Timesheet({ row, month, onSaved }: { row: Row; month: string; onSaved: () => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const unit = row.unit === 'hour' ? 'hours' : 'days';
  const sheet = row.approval;
  if (!open) {
    return (
      <div className="text-xs">
        {sheet ? (
          <>
            <span className="block text-sm">
              {sheet.quantity} {unit}
              {row.unit === 'month' && ` of ${row.workingDays} working`}
            </span>
            <span className="block text-slate-500">
              Approved by {sheet.approvedBy}, {date(sheet.approvedOn)}
            </span>
          </>
        ) : (
          <span className="block text-amber-700">Waiting for the client’s timesheet</span>
        )}
        <button className="text-indigo-700 hover:underline" onClick={() => setOpen(true)}>
          {sheet ? 'Change' : 'Record approval'}
        </button>
      </div>
    );
  }
  return (
    <div className="w-52">
      <Form
        submit="Save approval"
        onSubmit={async (values) => {
          await api('/resources/billing/timesheets', 'PUT', {
            deploymentId: row.deploymentId,
            month,
            quantity: values.quantity,
            approvedBy: values.approvedBy,
            approvedOn: values.approvedOn,
            note: values.note,
          });
          setOpen(false);
          await onSaved();
        }}
      >
        <Field label={`Approved ${unit}`}>
          <input className="input" name="quantity" inputMode="decimal" required defaultValue={sheet?.quantity ?? row.expected} />
        </Field>
        <Field label="Approved by (at the client)">
          <input className="input" name="approvedBy" required maxLength={200} defaultValue={sheet?.approvedBy ?? ''} />
        </Field>
        <Field label="On">
          <input className="input" name="approvedOn" type="date" required max={today()} defaultValue={sheet?.approvedOn ?? today()} />
        </Field>
        <Field label="Note">
          <input className="input" name="note" maxLength={1000} defaultValue={sheet?.note ?? ''} />
        </Field>
      </Form>
      <button className="text-xs text-slate-500 hover:underline" onClick={() => setOpen(false)}>
        Cancel
      </button>
    </div>
  );
}

function Run({ month }: { month: string }) {
  const list = useApi<Row[]>(`/resources/billing?month=${month}`);
  // What the person has changed; everything else is as proposed.
  const [typed, setTyped] = useState<Record<number, string>>({});
  const [skipped, setSkipped] = useState<Set<number>>(new Set());
  const [failed, setFailed] = useState<Record<number, string>>({});
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  const [busy, setBusy] = useState(false);

  const rows = list.data ?? [];
  // With a timesheet the quantity is what was approved, never what is typed here.
  const quantity = (row: Row) => (row.needsTimesheet ? row.quantity : (typed[row.deploymentId] ?? row.quantity));
  const chosen = rows.filter((row) => canBill(row, quantity(row)) && !skipped.has(row.deploymentId));
  const totals = new Map<string, number>();
  for (const row of chosen) totals.set(row.currency!, (totals.get(row.currency!) ?? 0) + Number(amount(row, quantity(row))));

  const create = async () => {
    if (!window.confirm(`Create ${chosen.length} draft invoice(s) for ${month}?`)) return;
    setBusy(true);
    setError('');
    setDone('');
    try {
      const result = await api<{ made: unknown[]; failed: { deploymentId: number; error: string }[] }>('/resources/billing', 'POST', {
        month,
        lines: chosen.map((row) => ({ deploymentId: row.deploymentId, quantity: quantity(row) })),
      });
      setFailed(Object.fromEntries(result.failed.map((item) => [item.deploymentId, item.error])));
      setDone(`${result.made.length} draft invoice(s) created.${result.failed.length ? ` ${result.failed.length} could not be: see below.` : ''}`);
      await list.reload();
    } catch (reason) {
      setError((reason as Error).message);
    }
    setBusy(false);
  };

  if (!list.data) return <Alert>{list.error}</Alert>;
  if (rows.length === 0) return <p className="text-sm text-slate-500">Nobody was deployed in this month.</p>;
  return (
    <div className="space-y-3">
      <Alert>{error}</Alert>
      <Alert kind="ok">{done}</Alert>
      <div className="card overflow-x-auto">
        <table className="table">
          <thead>
            <tr>
              <th>Bill</th>
              <th>Client</th>
              <th>Person</th>
              <th>Period</th>
              <th>Rate</th>
              <th>Days or hours</th>
              <th>Before tax</th>
              <th>Invoice</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.deploymentId}>
                <td>
                  <input
                    type="checkbox"
                    aria-label={`Bill ${row.candidate}`}
                    checked={canBill(row, quantity(row)) && !skipped.has(row.deploymentId)}
                    disabled={!canBill(row, quantity(row))}
                    onChange={(e) => {
                      const next = new Set(skipped);
                      if (e.target.checked) next.delete(row.deploymentId);
                      else next.add(row.deploymentId);
                      setSkipped(next);
                    }}
                  />
                </td>
                <td>
                  {row.customer}
                  <span className="block text-xs text-slate-500">{row.po ? `PO ${row.po}` : 'No purchase order'}</span>
                  {row.poEndsEarly && <span className="block text-xs text-red-700">The order ended on {date(row.poEndsEarly)}</span>}
                </td>
                <td>
                  {row.candidate}
                  <span className="block text-xs text-slate-500">{row.role}</span>
                </td>
                <td>
                  {date(row.from)} to {date(row.to)}
                </td>
                <td>{row.billRate ? `${money(row.billRate, row.currency ?? undefined)} a ${row.unit}` : '—'}</td>
                <td>
                  {row.invoiceId || row.problem ? (
                    '—'
                  ) : row.needsTimesheet ? (
                    <Timesheet row={row} month={month} onSaved={list.reload} />
                  ) : (
                    <>
                      <input
                        className="input w-24"
                        inputMode="decimal"
                        aria-label={`${row.unit === 'hour' ? 'Hours' : 'Days'} for ${row.candidate}`}
                        value={quantity(row)}
                        onChange={(e) => setTyped({ ...typed, [row.deploymentId]: e.target.value.trim() })}
                      />
                      <span className="block text-xs text-slate-500">
                        {row.unit === 'month' ? `of ${row.monthDays} days` : row.unit === 'day' ? 'working days' : 'hours: type them in'}
                      </span>
                    </>
                  )}
                </td>
                <td>{!row.invoiceId && !row.problem && Number(quantity(row)) > 0 ? money(amount(row, quantity(row)), row.currency ?? undefined) : '—'}</td>
                <td>
                  {row.invoiceId ? (
                    <Link className="text-indigo-700 hover:underline" href={`/sales/invoices/${row.invoiceId}`}>
                      Open
                    </Link>
                  ) : (
                    <span className="text-red-700">{failed[row.deploymentId] ?? row.problem ?? ''}</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <button className="btn" disabled={busy || chosen.length === 0} onClick={create}>
          {busy ? 'Working…' : `Create ${chosen.length} draft invoice(s)`}
        </button>
        <span className="text-sm text-slate-600">
          {[...totals].map(([currency, total]) => money(total.toFixed(2), currency)).join(' + ')}
          {chosen.length > 0 && ' before tax'}
        </span>
      </div>
    </div>
  );
}

export default function BillingPage() {
  const [month, setMonth] = useState(lastMonth);
  return (
    <Page title="Monthly billing">
      <p className="text-sm text-slate-500">
        One draft invoice for each deployed person. Where the client approves a timesheet, record the approval: only that is billed.
        Otherwise a monthly rate is shared by calendar days for part of a month, and leave is not taken off. Add tax on each draft before
        sending it.
      </p>
      <NotBilled />
      <label className="block text-sm">
        <span className="font-medium text-slate-700">Month</span>
        <input className="input block max-w-xs" type="month" value={month} onChange={(e) => e.target.value && setMonth(e.target.value)} />
      </label>
      {month > today().slice(0, 7) && <p className="text-sm text-amber-700">This month has not started yet.</p>}
      {month === today().slice(0, 7) && <p className="text-sm text-amber-700">This month has not ended: the days assume everyone stays.</p>}
      <Run key={month} month={month} />
    </Page>
  );
}
