'use client';

// Record payments against several unpaid invoices at once.
import Link from 'next/link';
import { money, type Doc, type Lookups } from '@/components/sales';
import { Alert, Field, Form, Page, useCan } from '@/components/ui';
import { today } from '@/components/work';
import { api, useApi } from '@/lib/api';
import { date } from '@/lib/format';

export default function BatchPaymentsPage() {
  const can = useCan();
  // Part-paid and overdue invoices owe money too, so all three states are asked for.
  const unpaid = useApi<{ items: Doc[] }>('/sales/invoices?state=unpaid');
  const part = useApi<{ items: Doc[] }>('/sales/invoices?state=partially_paid');
  const overdue = useApi<{ items: Doc[] }>('/sales/invoices?state=overdue');
  const lookups = useApi<Lookups>('/finance/lookups');
  const owing = [...(overdue.data?.items ?? []), ...(part.data?.items ?? []), ...(unpaid.data?.items ?? [])];
  const reload = () => Promise.all([unpaid.reload(), part.reload(), overdue.reload()]);
  if (!can('payments', 'create')) return <Alert>You do not have permission for this</Alert>;

  return (
    <Page
      title="Record several payments"
      action={
        <Link className="btn-light" href="/sales/payments">
          Back to payments
        </Link>
      }
    >
      <Alert>{unpaid.error || lookups.error}</Alert>
      {owing.length === 0 && unpaid.data && <p className="text-sm text-slate-500">No invoice is waiting for payment.</p>}
      {owing.length > 0 && lookups.data && (
        <div className="card overflow-x-auto">
          <Form
            submit="Record payments"
            done="Recorded."
            onSubmit={async (values, form) => {
              const payments = owing
                .filter((doc) => values[`amount${doc.id}`]?.trim())
                .map((doc) => ({ invoiceId: doc.id, amount: values[`amount${doc.id}`].trim() }));
              if (payments.length === 0) throw new Error('Enter an amount against at least one invoice');
              await api('/sales/payments/batch', 'POST', { mode: values.mode, paidOn: values.paidOn, reference: values.reference, payments });
              form.reset();
              await reload();
            }}
          >
            <div className="grid gap-3 sm:grid-cols-3">
              <Field label="Date">
                <input className="input" type="date" name="paidOn" required defaultValue={today()} />
              </Field>
              <Field label="Method">
                <select className="input" name="mode">
                  {lookups.data.modes
                    .filter((mode) => mode.active)
                    .map((mode) => (
                      <option key={mode.id}>{mode.name}</option>
                    ))}
                </select>
              </Field>
              <Field label="Reference">
                <input className="input" name="reference" />
              </Field>
            </div>
            <table className="table">
              <thead>
                <tr>
                  <th>Invoice</th>
                  <th>Customer</th>
                  <th>Due</th>
                  <th>Balance</th>
                  <th>Amount received</th>
                </tr>
              </thead>
              <tbody>
                {owing.map((doc) => (
                  <tr key={doc.id}>
                    <td>{doc.number}</td>
                    <td>{doc.clientName}</td>
                    <td>{date(doc.dueDate) || '—'}</td>
                    <td>{money(doc.balance, doc.currency)}</td>
                    <td>
                      <input className="input w-36" name={`amount${doc.id}`} inputMode="decimal" aria-label={`Amount for ${doc.number}`} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Form>
        </div>
      )}
    </Page>
  );
}
