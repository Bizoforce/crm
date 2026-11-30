'use client';

import { useState } from 'react';
import { Alert, fullName, Page, when } from '@/components/ui';
import { useApi } from '@/lib/api';
import { readable } from '@/lib/format';

interface Activity {
  total: number;
  items: { id: number; action: string; detail: string; createdAt: string; staff: { firstName: string; lastName: string } | null }[];
}

export default function ActivityPage() {
  const [page, setPage] = useState(1);
  const [filters, setFilters] = useState({ search: '', staff: '', from: '', to: '' });
  const query = new URLSearchParams(Object.entries(filters).filter(([, value]) => value)).toString();
  const { data, error } = useApi<Activity>(`/activity?page=${page}&${query}`);
  const staff = useApi<{ id: number; name: string }[]>('/activity/staff');
  const change = (key: keyof typeof filters, value: string) => {
    setFilters({ ...filters, [key]: value });
    setPage(1);
  };
  const pages = Math.max(1, Math.ceil((data?.total ?? 0) / 50));

  return (
    <Page title="Activity log">
      <Alert>{error}</Alert>
      <div className="flex flex-wrap gap-2">
        <input className="input max-w-xs" placeholder="Search action or detail" aria-label="Search activity" value={filters.search} onChange={(e) => change('search', e.target.value)} />
        <select className="input w-auto" aria-label="Staff" value={filters.staff} onChange={(e) => change('staff', e.target.value)}>
          <option value="">Everyone</option>
          {staff.data?.map((person) => (
            <option key={person.id} value={person.id}>
              {person.name}
            </option>
          ))}
        </select>
        <label className="flex items-center gap-1 text-sm text-slate-500">
          From
          <input className="input w-auto" type="date" aria-label="From date" value={filters.from} onChange={(e) => change('from', e.target.value)} />
        </label>
        <label className="flex items-center gap-1 text-sm text-slate-500">
          to
          <input className="input w-auto" type="date" aria-label="To date" value={filters.to} onChange={(e) => change('to', e.target.value)} />
        </label>
      </div>
      <div className="card overflow-x-auto">
        <table className="table">
          <thead>
            <tr>
              <th>When</th>
              <th>Who</th>
              <th>Action</th>
              <th>Detail</th>
            </tr>
          </thead>
          <tbody>
            {data?.items.map((item) => (
              <tr key={item.id}>
                <td>{when(item.createdAt)}</td>
                <td>{fullName(item.staff)}</td>
                <td>{item.action}</td>
                <td>{readable(item.detail)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="flex items-center gap-3 pt-3 text-sm">
          <button className="btn-light" disabled={page <= 1} onClick={() => setPage(page - 1)}>
            Newer
          </button>
          <span>
            Page {page} of {pages}
          </span>
          <button className="btn-light" disabled={page >= pages} onClick={() => setPage(page + 1)}>
            Older
          </button>
        </div>
      </div>
    </Page>
  );
}
