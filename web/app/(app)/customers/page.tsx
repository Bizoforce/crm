'use client';

import { SavedFilters } from '@/components/saved-filters';
import { BulkBar, Pick, PickAll, usePicked } from '@/components/bulk';
import Link from 'next/link';
import { useState } from 'react';
import { ImportCsv, Pager, Panel, SortTh, Tags, useSort, type Lookups } from '@/components/crm';
import { CustomerForm } from '@/components/customer-form';
import { Alert, Page, useCan } from '@/components/ui';
import { useApi } from '@/lib/api';

interface Row {
  id: number;
  company: string;
  phone: string;
  city: string;
  active: boolean;
  tags: string[];
  primaryContact: string | null;
  primaryEmail: string | null;
}

export default function CustomersPage() {
  const can = useCan();
  const [filters, setFilters] = useState({ search: '', group: '', active: '', tag: '', admin: '' });
  const [page, setPage] = useState(1);
  const sort = useSort(() => setPage(1));
  const [panel, setPanel] = useState<'new' | 'import' | null>(null);
  const query = new URLSearchParams(Object.entries(filters).filter(([, value]) => value));
  const list = useApi<{ total: number; items: Row[] }>(`/customers?${query}&page=${page}${sort.query}`);
  const lookups = useApi<Lookups>('/crm/lookups');
  const picked = usePicked(`${query}&${page}${sort.query}`);
  const change = (key: keyof typeof filters, value: string) => {
    setFilters({ ...filters, [key]: value });
    setPage(1);
  };

  return (
    <Page
      title="Customers"
      action={
        <div className="flex flex-wrap gap-2">
          <Link className="btn-light" href="/contacts">
            All contacts
          </Link>
          <a className="btn-light" href={`/api/customers/export?${query}`}>
            Export CSV
          </a>
          {can('customers', 'create') && (
            <>
              <button className="btn-light" onClick={() => setPanel('import')}>
                Import
              </button>
              <button className="btn" onClick={() => setPanel('new')}>
                Add customer
              </button>
            </>
          )}
        </div>
      }
    >
      <Alert>{list.error || lookups.error}</Alert>
      {panel === 'new' && lookups.data && (
        <Panel title="New customer" onClose={() => setPanel(null)}>
          <CustomerForm lookups={lookups.data} onSaved={(id) => window.location.assign(`/customers/${id}`)} />
        </Panel>
      )}
      {panel === 'import' && (
        <ImportCsv
          path="/customers/import"
          columns="company (required), vat, phone, website, address, city, state, zip, country, contact first name, contact last name, contact email, contact phone, contact title, tags, caretakers, and your custom field names"
          check
          onDone={list.reload}
          onClose={() => setPanel(null)}
        />
      )}

      <div className="card space-y-3 overflow-x-auto">
        <div className="flex flex-wrap gap-2">
          <input
            className="input max-w-xs"
            placeholder="Search company, contact, city, phone"
            aria-label="Search customers"
            value={filters.search}
            onChange={(event) => change('search', event.target.value)}
          />
          <select className="input w-auto" aria-label="Group" value={filters.group} onChange={(event) => change('group', event.target.value)}>
            <option value="">All groups</option>
            {lookups.data?.groups.map((group) => (
              <option key={group.id} value={group.id}>
                {group.name}
              </option>
            ))}
          </select>
          <select className="input w-auto" aria-label="Tag" value={filters.tag} onChange={(event) => change('tag', event.target.value)}>
            <option value="">Any tag</option>
            {lookups.data?.tags.map((tag) => (
              <option key={tag}>{tag}</option>
            ))}
          </select>
          <select className="input w-auto" aria-label="Caretaker" value={filters.admin} onChange={(event) => change('admin', event.target.value)}>
            <option value="">Any caretaker</option>
            {lookups.data?.staff.map((person) => (
              <option key={person.id} value={person.id}>
                {person.name}
              </option>
            ))}
          </select>
          <select className="input w-auto" aria-label="Status" value={filters.active} onChange={(event) => change('active', event.target.value)}>
            <option value="">Active and inactive</option>
            <option value="true">Active</option>
            <option value="false">Inactive</option>
          </select>
        </div>
        <SavedFilters
          page="customers"
          current={filters}
          onUse={(saved) => {
            setFilters({ search: '', group: '', active: '', tag: '', admin: '', ...saved });
            setPage(1);
          }}
        />
        <BulkBar
          picked={picked}
          path="/bulk/customers"
          onDone={list.reload}
          choices={[
            ...(can('customers', 'edit')
              ? [
                  { label: 'Add to group', body: (value: string) => ({ action: 'group', groupId: Number(value) }), options: lookups.data?.groups ?? [] },
                  { label: 'Mark active', body: () => ({ action: 'active', active: true }) },
                  { label: 'Mark inactive', body: () => ({ action: 'active', active: false }) },
                ]
              : []),
            ...(can('customers', 'delete')
              ? [{ label: 'Delete', body: () => ({ action: 'delete' }), confirm: 'Delete the chosen customers? Those with invoices or contracts are kept.' }]
              : []),
          ]}
        />
        <table className="table">
          <thead>
            <tr>
              <th>
                <PickAll picked={picked} ids={list.data?.items.map((row) => row.id) ?? []} />
              </th>
              <SortTh sort={sort} by="company">Company</SortTh>
              <SortTh sort={sort} by="contact">Primary contact</SortTh>
              <th>Phone</th>
              <SortTh sort={sort} by="city">City</SortTh>
              <th>Tags</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {list.data?.items.map((row) => (
              <tr key={row.id}>
                <td>
                  <Pick picked={picked} id={row.id} label={row.company} />
                </td>
                <td>
                  <Link className="text-indigo-700 hover:underline" href={`/customers/${row.id}`}>
                    {row.company}
                  </Link>
                </td>
                <td>
                  {row.primaryContact ?? '—'}
                  {row.primaryEmail && <span className="block text-xs text-slate-500">{row.primaryEmail}</span>}
                </td>
                <td>{row.phone}</td>
                <td>{row.city}</td>
                <td>
                  <Tags tags={row.tags} />
                </td>
                <td>{row.active ? 'Active' : 'Inactive'}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {list.data?.total === 0 && <p className="text-sm text-slate-500">No customers match.</p>}
        <Pager page={page} total={list.data?.total ?? 0} onPage={setPage} />
      </div>
    </Page>
  );
}
