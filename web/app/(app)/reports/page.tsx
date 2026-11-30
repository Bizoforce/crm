'use client';

import { useState } from 'react';
import { Alert, Page, useCan } from '@/components/ui';
import { today } from '@/components/work';
import { useApi } from '@/lib/api';
import { date } from '@/lib/format';
import { ReportChart } from '@/components/charts';

interface Result {
  title: string;
  columns: [string, string][];
  rows: Record<string, string | number | null>[];
}

export default function ReportsPage() {
  const can = useCan();
  const list = useApi<{ key: string; title: string; group: string; filters: { currency: boolean; staff: boolean; status: string[] } }[]>('/reports');
  const choices = useApi<{ currencies: string[]; staff: { id: number; name: string }[] }>('/reports/choices');
  const [key, setKey] = useState('sales-by-month');
  const [from, setFrom] = useState(() => `${today().slice(0, 4)}-01-01`);
  const [to, setTo] = useState(() => `${today().slice(0, 4)}-12-31`);
  const [narrow, setNarrow] = useState({ currency: '', staff: '', status: '' });
  const query = new URLSearchParams({ from, to, ...Object.fromEntries(Object.entries(narrow).filter(([, value]) => value)) }).toString();
  const report = useApi<Result>(`/reports/${key}?${query}`);
  const filters = list.data?.find((item) => item.key === key)?.filters;
  if (!can('reports', 'view')) return <Alert>You do not have permission for this</Alert>;
  const groups = [...new Set(list.data?.map((item) => item.group))];

  return (
    <Page
      title="Reports"
      action={
        <div className="flex gap-2 print:hidden">
          <a className="btn-light" href={`/api/reports/${key}?${query}&format=csv`}>
            Export CSV
          </a>
          <button className="btn-light" onClick={() => window.print()}>
            Print
          </button>
        </div>
      }
    >
      <Alert>{list.error || report.error}</Alert>
      <div className="flex flex-wrap gap-2 print:hidden">
        <select
          className="input w-auto"
          aria-label="Report"
          value={key}
          onChange={(e) => {
            // The filters of one report may not exist on the next.
            setNarrow({ currency: '', staff: '', status: '' });
            setKey(e.target.value);
          }}
        >
          {groups.map((group) => (
            <optgroup key={group} label={group}>
              {list.data!
                .filter((item) => item.group === group)
                .map((item) => (
                  <option key={item.key} value={item.key}>
                    {item.title}
                  </option>
                ))}
            </optgroup>
          ))}
        </select>
        <label className="flex items-center gap-1 text-sm text-slate-500">
          From
          <input className="input w-auto" type="date" aria-label="From" value={from} onChange={(e) => e.target.value && setFrom(e.target.value)} />
        </label>
        <label className="flex items-center gap-1 text-sm text-slate-500">
          to
          <input className="input w-auto" type="date" aria-label="To" value={to} onChange={(e) => e.target.value && setTo(e.target.value)} />
        </label>
        {filters?.currency && (
          <select className="input w-auto" aria-label="Currency" value={narrow.currency} onChange={(e) => setNarrow({ ...narrow, currency: e.target.value })}>
            <option value="">All currencies</option>
            {choices.data?.currencies.map((code) => (
              <option key={code}>{code}</option>
            ))}
          </select>
        )}
        {filters?.staff && (
          <select className="input w-auto" aria-label="Staff" value={narrow.staff} onChange={(e) => setNarrow({ ...narrow, staff: e.target.value })}>
            <option value="">All staff</option>
            {choices.data?.staff.map((person) => (
              <option key={person.id} value={person.id}>
                {person.name}
              </option>
            ))}
          </select>
        )}
        {(filters?.status.length ?? 0) > 0 && (
          <select className="input w-auto" aria-label="Status" value={narrow.status} onChange={(e) => setNarrow({ ...narrow, status: e.target.value })}>
            <option value="">All statuses</option>
            {filters!.status.map((value) => (
              <option key={value} value={value}>
                {value.replace('_', ' ')}
              </option>
            ))}
          </select>
        )}
      </div>
      {report.data && (
        <div className="card overflow-x-auto print:border-0 print:p-0">
          <h2 className="mb-2 font-semibold">{report.data.title}</h2>
          <table className="table">
            <thead>
              <tr>
                {report.data.columns.map(([column, label]) => (
                  <th key={column}>{label}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {report.data.rows.map((row, index) => (
                <tr key={index}>
                  {report.data!.columns.map(([column]) => (
                    <td key={column}>{typeof row[column] === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(row[column]) ? date(row[column]) : (row[column] ?? '—')}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          <ReportChart columns={report.data.columns} rows={report.data.rows} />
          {report.data.rows.length === 0 && <p className="pt-3 text-sm text-slate-500">Nothing in this period.</p>}
          {key === 'outstanding' && <p className="pt-3 text-xs text-slate-500">Shows today’s balances for invoices dated in the period.</p>}
        </div>
      )}
    </Page>
  );
}
