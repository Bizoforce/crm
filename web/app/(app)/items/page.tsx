'use client';

import { useState } from 'react';
import { ImportCsv, Pager, Panel } from '@/components/crm';
import { money, taxLabel, type Lookups } from '@/components/sales';
import { Alert, Field, Form, Page, useCan } from '@/components/ui';
import { api, useApi } from '@/lib/api';

type Item = Lookups['items'][number] & { groupId: number | null; group: string | null };

export default function ItemsPage() {
  const can = useCan();
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const list = useApi<{ total: number; items: Item[]; groups: { id: number; name: string }[] }>(`/finance/items?page=${page}&search=${encodeURIComponent(search)}`);
  const lookups = useApi<Lookups>('/finance/lookups');
  const [editing, setEditing] = useState<Item | 'new' | null>(null);
  const [error, setError] = useState('');
  const current = editing === 'new' ? null : editing;
  const [importing, setImporting] = useState(false);
  const taxes = lookups.data?.taxes ?? [];

  return (
    <Page
      title="Items"
      action={
        can('items', 'create') && (
          <div className="flex gap-2">
            <button className="btn-light" onClick={() => setImporting(true)}>
              Import
            </button>
            <button className="btn" onClick={() => setEditing('new')}>
              Add item
            </button>
          </div>
        )
      }
    >
      <Alert>{list.error || error}</Alert>
      {importing && <ImportCsv path="/finance/items/import" columns="name, rate, unit, description, group, hsn"onDone={list.reload} onClose={() => setImporting(false)} />}
      {editing && (
        <Panel title={current ? 'Edit item' : 'New item'} onClose={() => setEditing(null)}>
          <Form
            key={current?.id ?? 'new'}
            submit="Save item"
            onSubmit={async (values, form) => {
              await api(current ? `/finance/items/${current.id}` : '/finance/items', current ? 'PATCH' : 'POST', {
                name: values.name,
                description: values.description,
                rate: values.rate,
                unit: values.unit,
                hsn: values.hsn,
                groupId: values.groupId ? Number(values.groupId) : null,
                taxIds: new FormData(form).getAll('taxIds').map(Number),
              });
              setEditing(null);
              await list.reload();
            }}
          >
            <div className="grid gap-3 sm:grid-cols-4">
              <Field label="Group">
                <select className="input" name="groupId" defaultValue={current?.groupId ?? ''}>
                  <option value="">None</option>
                  {list.data?.groups.map((group) => (
                    <option key={group.id} value={group.id}>
                      {group.name}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Name">
                <input className="input" name="name" required defaultValue={current?.name} />
              </Field>
              <Field label="Rate">
                <input className="input" name="rate" required inputMode="decimal" defaultValue={current?.rate} />
              </Field>
              <Field label="Unit">
                <input className="input" name="unit" defaultValue={current?.unit} />
              </Field>
            </div>
            <Field label="Description">
              <input className="input" name="description" defaultValue={current?.description} />
            </Field>
            <Field label="HSN/SAC code (printed on documents when filled)">
              <input className="input max-w-xs" name="hsn" maxLength={20} defaultValue={current?.hsn} />
            </Field>
            <div className="flex flex-wrap gap-3 text-sm">
              {taxes.map((tax) => (
                <label key={tax.id} className="flex items-center gap-1">
                  <input type="checkbox" name="taxIds" value={tax.id} defaultChecked={current?.taxIds.includes(tax.id)} />
                  {taxLabel(tax)}
                </label>
              ))}
            </div>
          </Form>
        </Panel>
      )}
      <div className="card space-y-3 overflow-x-auto">
        <input
          className="input max-w-xs"
          placeholder="Search items"
          aria-label="Search items"
          value={search}
          onChange={(event) => {
            setSearch(event.target.value);
            setPage(1);
          }}
        />
        <table className="table">
          <thead>
            <tr>
              <th>Item</th>
              <th>Rate</th>
              <th>Unit</th>
              <th>Taxes</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {list.data?.items.map((item) => (
              <tr key={item.id}>
                <td>
                  {item.name}
                  {item.group && <span className="ml-2 rounded bg-slate-100 px-1.5 text-xs text-slate-600">{item.group}</span>}
                  {item.description && <span className="block text-xs text-slate-500">{item.description}</span>}
                </td>
                <td>{money(item.rate)}</td>
                <td>{item.unit}</td>
                <td>{taxes.filter((t) => item.taxIds.includes(t.id)).map(taxLabel).join(', ')}</td>
                <td className="space-x-3 whitespace-nowrap">
                  {can('items', 'edit') && (
                    <button className="text-indigo-700 hover:underline" onClick={() => setEditing(item)}>
                      Edit
                    </button>
                  )}
                  {can('items', 'delete') && (
                    <button
                      className="text-red-700 hover:underline"
                      onClick={async () => {
                        if (!window.confirm(`Delete item "${item.name}"?`)) return;
                        await api(`/finance/items/${item.id}`, 'DELETE').catch((reason: Error) => setError(reason.message));
                        await list.reload();
                      }}
                    >
                      Delete
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <Pager page={page} total={list.data?.total ?? 0} onPage={setPage} />
      </div>
      {can('items', 'create') && (
        <div className="max-w-md">
          <Panel title="Item groups">
            <ul className="text-sm">
              {list.data?.groups.map((group) => (
                <li key={group.id} className="flex justify-between">
                  {group.name}
                  {can('items', 'delete') && (
                    <button
                      className="text-red-700 hover:underline"
                      onClick={async () => {
                        if (!window.confirm(`Delete group "${group.name}"? Its items stay.`)) return;
                        await api(`/finance/item-groups/${group.id}`, 'DELETE').catch((reason: Error) => setError(reason.message));
                        await list.reload();
                      }}
                    >
                      Delete
                    </button>
                  )}
                </li>
              ))}
            </ul>
            <Form
              submit="Add group"
              onSubmit={async (values, form) => {
                await api('/finance/item-groups', 'POST', { name: values.name });
                form.reset();
                await list.reload();
              }}
            >
              <input className="input" name="name" required aria-label="Group name" />
            </Form>
          </Panel>
        </div>
      )}
    </Page>
  );
}
