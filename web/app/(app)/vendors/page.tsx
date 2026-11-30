'use client';

import { useState } from 'react';
import { Attachments } from '@/components/attachments';
import { DeleteRecord, Pager, Panel } from '@/components/crm';
import { RecordForm, startSearch, type FieldSpec } from '@/components/record-form';
import { Alert, Page, useCan } from '@/components/ui';
import { api, useApi } from '@/lib/api';

interface Vendor {
  id: number;
  name: string;
  contactName: string;
  email: string;
  phone: string;
  address: string;
  taxNumber: string;
  notes: string;
  active: boolean;
}

const FIELDS: FieldSpec[] = [
  { name: 'name', label: 'Vendor name', required: true },
  { name: 'contactName', label: 'Contact person' },
  { name: 'email', label: 'Email', type: 'email' },
  { name: 'phone', label: 'Phone' },
  { name: 'taxNumber', label: 'Tax number (GSTIN)' },
  { name: 'address', label: 'Address', type: 'textarea' },
  { name: 'notes', label: 'Notes', type: 'textarea' },
  { name: 'active', label: 'Active', type: 'checkbox' },
];

export default function VendorsPage() {
  const can = useCan();
  const [search, setSearch] = useState(startSearch);
  const [page, setPage] = useState(1);
  const list = useApi<{ items: Vendor[]; total: number }>(`/resources/vendors?search=${encodeURIComponent(search)}&page=${page}`);
  const [editing, setEditing] = useState<Vendor | 'new' | null>(null);
  const current = editing === 'new' ? null : editing;

  return (
    <Page
      title="Vendors"
      action={
        can('vendors', 'create') && (
          <button className="btn" onClick={() => setEditing('new')}>
            Add vendor
          </button>
        )
      }
    >
      <Alert>{list.error}</Alert>
      {editing && (
        <>
          <Panel title={current ? current.name : 'New vendor'} onClose={() => setEditing(null)}>
            <fieldset disabled={!can('vendors', current ? 'edit' : 'create')}>
              <RecordForm
                key={current?.id ?? 'new'}
                fields={FIELDS}
                values={current ?? { active: true }}
                onSave={async (values) => {
                  await api(current ? `/resources/vendors/${current.id}` : '/resources/vendors', current ? 'PUT' : 'POST', values);
                  setEditing(null);
                  await list.reload();
                }}
              />
            </fieldset>
            {current && <DeleteRecord key={`d${current.id}`} label={current.name} feature="vendors" path={`/resources/vendors/${current.id}`} back="/vendors" />}
          </Panel>
          {current && <Attachments key={current.id} path={`/resources/vendors/${current.id}`} readOnly={!can('vendors', 'edit')} />}
        </>
      )}
      <input
        className="input max-w-sm"
        type="search"
        placeholder="Search"
        aria-label="Search vendors"
        value={search}
        onChange={(e) => {
          setSearch(e.target.value);
          setPage(1);
        }}
      />
      <div className="card overflow-x-auto">
        <table className="table">
          <thead>
            <tr>
              <th>Vendor</th>
              <th>Contact person</th>
              <th>Email</th>
              <th>Phone</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {list.data?.items.map((item) => (
              <tr key={item.id}>
                <td>
                  <button className="text-indigo-700 hover:underline" onClick={() => setEditing(item)}>
                    {item.name}
                  </button>
                </td>
                <td>{item.contactName || '—'}</td>
                <td>{item.email || '—'}</td>
                <td>{item.phone || '—'}</td>
                <td>{item.active ? 'Active' : 'Inactive'}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {list.data && <Pager page={page} total={list.data.total} onPage={setPage} />}
      </div>
    </Page>
  );
}
