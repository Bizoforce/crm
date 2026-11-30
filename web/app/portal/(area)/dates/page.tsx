'use client';

import { Alert, Page } from '@/components/ui';
import { useApi } from '@/lib/api';
import { date, today } from '@/lib/format';

export default function PortalDates() {
  const list = useApi<{ date: string; label: string }[]>('/portal/dates');
  return (
    <Page title="Dates">
      <Alert>{list.error}</Alert>
      <ul className="card space-y-2 text-sm">
        {list.data?.map((item, index) => (
          <li key={index} className="flex gap-4">
            <span className={`w-28 ${item.date < today() ? 'font-medium text-red-700' : 'text-slate-500'}`}>{date(item.date)}</span>
            <span>{item.label}</span>
          </li>
        ))}
        {list.data?.length === 0 && <li className="text-slate-500">Nothing coming up.</li>}
      </ul>
    </Page>
  );
}
