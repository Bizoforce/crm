'use client';

import Link from 'next/link';
import { useState } from 'react';
import { Pager } from '@/components/crm';
import { Alert, Page } from '@/components/ui';
import { useApi } from '@/lib/api';

interface Row {
  id: number;
  customerId: number;
  company: string;
  name: string;
  email: string;
  phone: string;
  title: string;
}

export default function ContactsPage() {
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const list = useApi<{ total: number; items: Row[] }>(`/customers/contacts?page=${page}&search=${encodeURIComponent(search)}`);

  return (
    <Page
      title="All contacts"
      action={
        <div className="flex gap-2">
          <a className="btn-light" href="/api/customers/contacts/export">
            Export CSV
          </a>
          <Link className="btn-light" href="/customers">
            Back to customers
          </Link>
        </div>
      }
    >
      <Alert>{list.error}</Alert>
      <div className="card space-y-3 overflow-x-auto">
        <input
          className="input max-w-xs"
          placeholder="Search name, email, company"
          aria-label="Search contacts"
          value={search}
          onChange={(event) => {
            setSearch(event.target.value);
            setPage(1);
          }}
        />
        <table className="table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Company</th>
              <th>Email</th>
              <th>Phone</th>
              <th>Title</th>
            </tr>
          </thead>
          <tbody>
            {list.data?.items.map((row) => (
              <tr key={row.id}>
                <td>{row.name}</td>
                <td>
                  <Link className="text-indigo-700 hover:underline" href={`/customers/${row.customerId}`}>
                    {row.company}
                  </Link>
                </td>
                <td>{row.email}</td>
                <td>{row.phone}</td>
                <td>{row.title}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <Pager page={page} total={list.data?.total ?? 0} onPage={setPage} />
      </div>
    </Page>
  );
}
