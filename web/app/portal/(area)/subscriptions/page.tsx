'use client';

import { Alert, Page } from '@/components/ui';
import { useApi } from '@/lib/api';
import { date } from '@/lib/format';

interface Row {
  id: number;
  name: string;
  status: string;
  intervalMonths: number;
  intervalUnit: string;
  startDate: string;
  currency: string;
  amount: string;
  nextDate: string | null;
}

export default function PortalSubscriptions() {
  const list = useApi<Row[]>('/portal/subscriptions');
  return (
    <Page title="Subscriptions">
      <Alert>{list.error}</Alert>
      <div className="card overflow-x-auto">
        <table className="table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Amount before tax</th>
              <th>Billed every</th>
              <th>Started</th>
              <th>Next invoice</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {list.data?.map((row) => (
              <tr key={row.id}>
                <td>{row.name}</td>
                <td>
                  {row.currency} {row.amount}
                </td>
                <td>
                  {row.intervalMonths} {row.intervalUnit}(s)
                </td>
                <td>{date(row.startDate)}</td>
                <td>{date(row.nextDate) || '—'}</td>
                <td className="capitalize">{row.status}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {list.data?.length === 0 && <p className="text-sm text-slate-500">You have no subscriptions.</p>}
      </div>
    </Page>
  );
}
