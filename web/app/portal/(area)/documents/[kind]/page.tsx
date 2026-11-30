'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { KINDS, money, STATE_LABEL, type KindPath } from '@/components/sales';
import { Alert, Page } from '@/components/ui';
import { useApi } from '@/lib/api';
import { date } from '@/lib/format';

interface Row {
  id: number;
  number: string;
  subject: string;
  issueDate: string;
  dueDate: string | null;
  total: string;
  balance: string;
  currency: string;
  status: string;
}

export default function PortalDocuments() {
  const { kind } = useParams<{ kind: KindPath }>();
  const list = useApi<Row[]>(`/portal/documents/${kind}`);
  return (
    <Page title={KINDS[kind]?.title ?? 'Documents'}>
      <Alert>{list.error}</Alert>
      <div className="card overflow-x-auto">
        <table className="table">
          <thead>
            <tr>
              <th>Number</th>
              <th>Date</th>
              <th>Total</th>
              <th>{kind === 'invoices' ? 'Balance' : 'Status'}</th>
            </tr>
          </thead>
          <tbody>
            {list.data?.map((row) => (
              <tr key={row.id}>
                <td>
                  <Link className="text-indigo-700 hover:underline" href={`/portal/documents/${kind}/${row.id}`}>
                    {row.number}
                  </Link>
                  {row.subject && <span className="block text-xs text-slate-500">{row.subject}</span>}
                </td>
                <td>{date(row.issueDate)}</td>
                <td>{money(row.total, row.currency)}</td>
                <td>{kind === 'invoices' ? money(row.balance, row.currency) : row.status === 'sent' ? 'Awaiting your answer' : STATE_LABEL[row.status]}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {list.data?.length === 0 && <p className="pt-3 text-sm text-slate-500">Nothing here yet.</p>}
      </div>
    </Page>
  );
}
