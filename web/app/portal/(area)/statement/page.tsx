'use client';

import { money } from '@/components/sales';
import { Alert, Page } from '@/components/ui';
import { useApi } from '@/lib/api';
import { date } from '@/lib/format';

interface Row {
  currency: string;
  date: string;
  detail: string;
  charge: string;
  credit: string;
  balance: string;
}

export default function PortalStatement() {
  const list = useApi<Row[]>('/portal/statement');
  const currencies = [...new Set(list.data?.map((row) => row.currency))];
  return (
    <Page
      title="Statement"
      action={
        <button className="btn-light print:hidden" onClick={() => window.print()}>
          Print / Save as PDF
        </button>
      }
    >
      <Alert>{list.error}</Alert>
      {list.data?.length === 0 && <p className="text-sm text-slate-500">Nothing yet.</p>}
      {currencies.map((currency) => (
        <div key={currency} className="card overflow-x-auto">
          <h2 className="mb-2 font-semibold">{currency}</h2>
          <table className="table">
            <thead>
              <tr>
                <th>Date</th>
                <th>Detail</th>
                <th>Charge</th>
                <th>Payment or credit</th>
                <th>Balance</th>
              </tr>
            </thead>
            <tbody>
              {list.data!
                .filter((row) => row.currency === currency)
                .map((row, index) => (
                  <tr key={index}>
                    <td>{date(row.date)}</td>
                    <td>{row.detail}</td>
                    <td>{row.charge === '0.00' ? '' : money(row.charge)}</td>
                    <td>{row.credit === '0.00' ? '' : money(row.credit)}</td>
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
