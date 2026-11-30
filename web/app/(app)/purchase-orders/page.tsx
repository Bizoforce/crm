'use client';

import { useState } from 'react';
import { Attachments } from '@/components/attachments';
import { DeleteRecord, Pager, Panel } from '@/components/crm';
import { choices, RecordForm, startSearch } from '@/components/record-form';
import { type Lookups } from '@/components/resource-fields';
import { Alert, Page, useCan, useMe } from '@/components/ui';
import { api, useApi } from '@/lib/api';
import { date } from '@/lib/format';

interface Order {
  id: number;
  number: string;
  customerId: number | null;
  customer: string | null;
  vendorId: number | null;
  vendor: string | null;
  title: string;
  startDate: string | null;
  endDate: string;
  daysLeft: number;
  amount: string | null;
  currencyId: number | null;
  currency: string | null;
  status: string;
  ownerId: number | null;
  owner: string | null;
  notes: string;
}

const left = (order: Order) =>
  order.status !== 'open' ? null : order.daysLeft < 0 ? 'Expired' : order.daysLeft === 0 ? 'Ends today' : `${order.daysLeft} days left`;

export default function PurchaseOrdersPage() {
  const { me } = useMe();
  const can = useCan();
  const [search, setSearch] = useState(startSearch);
  const [show, setShow] = useState(() => (startSearch() ? '' : 'status=open'));
  const [page, setPage] = useState(1);
  const list = useApi<{ items: Order[]; total: number }>(`/resources/purchase-orders?search=${encodeURIComponent(search)}&${show}&page=${page}`);
  const lookups = useApi<Lookups>('/resources/lookups');
  const [editing, setEditing] = useState<Order | 'new' | null>(null);
  const current = editing === 'new' ? null : editing;
  const options = lookups.data;

  return (
    <Page
      title="Purchase orders"
      action={
        can('purchase_orders', 'create') && (
          <button className="btn" onClick={() => setEditing('new')}>
            Add PO
          </button>
        )
      }
    >
      <Alert>{list.error}</Alert>
      {editing && options && (
        <>
          <Panel title={current ? `PO ${current.number}` : 'New purchase order'} onClose={() => setEditing(null)}>
            <p className="text-sm text-slate-500">Choose a client for an order you received, or a vendor for an order you gave.</p>
            <fieldset disabled={!can('purchase_orders', current ? 'edit' : 'create')}>
              <RecordForm
                key={current?.id ?? 'new'}
                values={current ?? { status: 'open', ownerId: me.id, currencyId: options.currencies[0]?.id }}
                fields={[
                  { name: 'number', label: 'PO number', required: true },
                  { name: 'title', label: 'What it covers' },
                  { name: 'customerId', label: 'Client', type: 'select', numeric: true, options: choices(options.customers) },
                  { name: 'vendorId', label: 'Vendor', type: 'select', numeric: true, options: choices(options.vendors) },
                  { name: 'startDate', label: 'Starts', type: 'date' },
                  { name: 'endDate', label: 'Expires', type: 'date', required: true },
                  { name: 'amount', label: 'Amount', type: 'money' },
                  { name: 'currencyId', label: 'Currency', type: 'select', numeric: true, options: choices(options.currencies) },
                  { name: 'ownerId', label: 'Who to remind (with the administrators)', type: 'select', numeric: true, options: choices(options.staff) },
                  { name: 'status', label: 'Status', type: 'select', required: true, options: [['open', 'Open'], ['closed', 'Closed'], ['cancelled', 'Cancelled']] },
                  { name: 'notes', label: 'Notes', type: 'textarea' },
                ]}
                onSave={async (values) => {
                  await api(current ? `/resources/purchase-orders/${current.id}` : '/resources/purchase-orders', current ? 'PUT' : 'POST', values);
                  setEditing(null);
                  await Promise.all([list.reload(), lookups.reload()]);
                }}
              />
            </fieldset>
            {current && (
              <DeleteRecord key={`d${current.id}`} label={`PO ${current.number}`} feature="purchase_orders" path={`/resources/purchase-orders/${current.id}`} back="/purchase-orders" />
            )}
          </Panel>
          {current && <Attachments key={current.id} path={`/resources/purchase-orders/${current.id}`} readOnly={!can('purchase_orders', 'edit')} />}
        </>
      )}
      <div className="flex flex-wrap gap-2">
        <input
          className="input max-w-sm"
          type="search"
          placeholder="PO number, client or vendor"
          aria-label="Search purchase orders"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setShow(e.target.value ? '' : 'status=open');
            setPage(1);
          }}
        />
        <select
          className="input w-auto"
          aria-label="Show"
          value={show}
          onChange={(e) => {
            setShow(e.target.value);
            setPage(1);
          }}
        >
          <option value="status=open">Open</option>
          <option value="within=30">Expired or ending within 30 days</option>
          <option value="status=expired">Expired but still open</option>
          <option value="status=closed">Closed</option>
          <option value="">All</option>
        </select>
      </div>
      <div className="card overflow-x-auto">
        <table className="table">
          <thead>
            <tr>
              <th>PO</th>
              <th>Client or vendor</th>
              <th>Starts</th>
              <th>Expires</th>
              <th>Amount</th>
              <th>Owner</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {list.data?.items.map((item) => (
              <tr key={item.id}>
                <td>
                  <button className="text-indigo-700 hover:underline" onClick={() => setEditing(item)}>
                    {item.number}
                  </button>
                  <span className="block text-xs text-slate-500">{item.title}</span>
                </td>
                <td>
                  {item.customer ?? item.vendor}
                  <span className="block text-xs text-slate-500">{item.customer ? 'Client' : 'Vendor'}</span>
                </td>
                <td>{date(item.startDate) || '—'}</td>
                <td>
                  {date(item.endDate)}
                  {left(item) && <span className={`block text-xs ${item.daysLeft <= 30 ? 'text-red-700' : 'text-slate-500'}`}>{left(item)}</span>}
                </td>
                <td>{item.amount ? `${item.currency} ${item.amount}` : '—'}</td>
                <td>{item.owner ?? '—'}</td>
                <td className="capitalize">{item.status}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {list.data?.total === 0 && <p className="pt-3 text-sm text-slate-500">No purchase orders here.</p>}
        {list.data && <Pager page={page} total={list.data.total} onPage={setPage} />}
      </div>
    </Page>
  );
}
