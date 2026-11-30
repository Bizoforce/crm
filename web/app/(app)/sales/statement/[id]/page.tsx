'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { Panel } from '@/components/crm';
import { money } from '@/components/sales';
import { SendEmail } from '@/components/send-email';
import { Alert, Field, Page, useCan } from '@/components/ui';
import { useApi } from '@/lib/api';
import { date } from '@/lib/format';

interface Statement {
  company: string;
  rows: { currency: string; date: string; detail: string; charge: string; credit: string; balance: string }[];
}

export default function StatementPage() {
  const { id } = useParams<{ id: string }>();
  const can = useCan();
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [emailing, setEmailing] = useState(false);
  const query = new URLSearchParams({ customer: id, ...(from ? { from } : {}), ...(to ? { to } : {}) });
  const statement = useApi<Statement>(`/sales/statement?${query}`);
  const currencies = [...new Set(statement.data?.rows.map((row) => row.currency))];

  return (
    <Page
      title={`Statement: ${statement.data?.company ?? ''}`}
      action={
        <div className="flex gap-2 print:hidden">
          <Link className="btn-light" href={`/customers/${id}`}>
            Back to customer
          </Link>
          <a className="btn-light" href={`/api/sales/statement/pdf?${query}`}>
            Download PDF
          </a>
          {can('invoices', 'edit') && (
            <button className="btn-light" onClick={() => setEmailing(!emailing)}>
              Email
            </button>
          )}
          <button className="btn-light" onClick={() => window.print()}>
            Print
          </button>
        </div>
      }
    >
      <div className="flex flex-wrap gap-3 print:hidden">
        <Field label="From">
          <input className="input" type="date" value={from} onChange={(event) => setFrom(event.target.value)} />
        </Field>
        <Field label="To">
          <input className="input" type="date" value={to} onChange={(event) => setTo(event.target.value)} />
        </Field>
      </div>
      {emailing && (
        <div className="max-w-xl print:hidden">
          <Panel title="Email this statement" onClose={() => setEmailing(false)}>
            <SendEmail
              key={`${from}${to}`}
              info={`/sales/statement/contacts?customer=${id}`}
              path="/sales/statement/email"
              extra={{ customer: Number(id), ...(from ? { from } : {}), ...(to ? { to } : {}) }}
              subject=""
              note="The statement for the dates above is attached as a PDF."
            />
          </Panel>
        </div>
      )}
      <Alert>{statement.error}</Alert>
      {statement.data?.rows.length === 0 && <p className="text-sm text-slate-500">No sent invoices, payments or credit in this period.</p>}
      {currencies.map((currency) => (
        <div key={currency} className="card overflow-x-auto print:border-0 print:p-0">
          <h2 className="mb-2 font-semibold">{currency}</h2>
          <table className="table">
            <thead>
              <tr>
                <th>Date</th>
                <th>Entry</th>
                <th>Charged</th>
                <th>Paid or credited</th>
                <th>Balance</th>
              </tr>
            </thead>
            <tbody>
              {statement.data!.rows
                .filter((row) => row.currency === currency)
                .map((row, index) => (
                  <tr key={index}>
                    <td>{date(row.date)}</td>
                    <td>{row.detail}</td>
                    <td>{row.charge === '0.00' ? '' : money(row.charge, currency)}</td>
                    <td>{row.credit === '0.00' ? '' : money(row.credit, currency)}</td>
                    <td>{money(row.balance, currency)}</td>
                  </tr>
                ))}
            </tbody>
          </table>
        </div>
      ))}
    </Page>
  );
}
