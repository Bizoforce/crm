'use client';

import Link from 'next/link';
import { useState } from 'react';
import { Pager, Panel, SortTh, useSort } from '@/components/crm';
import { Alert, Field, Form, Page, useCan } from '@/components/ui';
import { Options, PROJECT_STATUS, type WorkLookups } from '@/components/work';
import { api, useApi } from '@/lib/api';
import { date } from '@/lib/format';

interface Row {
  id: number;
  name: string;
  status: string;
  customer: string | null;
  startDate: string | null;
  deadline: string | null;
  taskTotal: number;
  taskDone: number;
  pinned: boolean;
}

export default function ProjectsPage() {
  const can = useCan();
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('all');
  const [page, setPage] = useState(1);
  const [adding, setAdding] = useState(false);
  const [customerId, setCustomerId] = useState('');
  const [member, setMember] = useState('');
  const [error, setError] = useState('');
  const sort = useSort(() => setPage(1));
  const filters = `status=${status}&search=${encodeURIComponent(search)}${customerId ? `&customer=${customerId}` : ''}${member ? `&member=${member}` : ''}${sort.query}`;
  const list = useApi<{ total: number; items: Row[] }>(`/projects?page=${page}&${filters}`);
  const lookups = useApi<WorkLookups>('/planner/lookups');

  return (
    <Page
      title="Projects"
      action={
        <div className="flex gap-2">
          <a className="btn-light" href={`/api/projects/export?${filters}`}>
            Export CSV
          </a>
          {can('projects', 'create') && (
            <button className="btn" onClick={() => setAdding(true)}>
              Add project
            </button>
          )}
        </div>
      }
    >
      <Alert>{list.error || error}</Alert>
      {adding && (
        <Panel title="New project" onClose={() => setAdding(false)}>
          <Form
            submit="Create project"
            onSubmit={async (values) => {
              const created = await api<{ id: number }>('/projects', 'POST', {
                name: values.name,
                customerId: values.customerId ? Number(values.customerId) : null,
                startDate: values.startDate || null,
                deadline: values.deadline || null,
              });
              window.location.assign(`/projects/${created.id}`);
            }}
          >
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Name">
                <input className="input" name="name" required />
              </Field>
              <Field label="Customer">
                <select className="input" name="customerId">
                  <option value="">None</option>
                  {lookups.data?.customers.map((customer) => (
                    <option key={customer.id} value={customer.id}>
                      {customer.name}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Start">
                <input className="input" type="date" name="startDate" />
              </Field>
              <Field label="Deadline">
                <input className="input" type="date" name="deadline" />
              </Field>
            </div>
          </Form>
        </Panel>
      )}
      <div className="card space-y-3 overflow-x-auto">
        <div className="flex flex-wrap gap-2">
          <input
            className="input max-w-xs"
            placeholder="Search projects"
            aria-label="Search projects"
            value={search}
            onChange={(event) => {
              setSearch(event.target.value);
              setPage(1);
            }}
          />
          <select
            className="input w-auto"
            aria-label="Status"
            value={status}
            onChange={(event) => {
              setStatus(event.target.value);
              setPage(1);
            }}
          >
            <option value="all">All statuses</option>
            <Options values={PROJECT_STATUS} />
          </select>
          {[
            { label: 'Customer', all: 'All customers', value: customerId, set: setCustomerId, options: lookups.data?.customers },
            { label: 'Member', all: 'Any member', value: member, set: setMember, options: lookups.data?.staff },
          ].map((item) => (
            <select
              key={item.label}
              className="input w-auto"
              aria-label={item.label}
              value={item.value}
              onChange={(event) => {
                item.set(event.target.value);
                setPage(1);
              }}
            >
              <option value="">{item.all}</option>
              {item.options?.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.name}
                </option>
              ))}
            </select>
          ))}
        </div>
        <table className="table">
          <thead>
            <tr>
              <SortTh sort={sort} by="name">Project</SortTh>
              <SortTh sort={sort} by="customer">Customer</SortTh>
              <SortTh sort={sort} by="status">Status</SortTh>
              <th>Start</th>
              <SortTh sort={sort} by="deadline">Deadline</SortTh>
              <th>Tasks done</th>
            </tr>
          </thead>
          <tbody>
            {list.data?.items.map((row) => (
              <tr key={row.id}>
                <td>
                  <button
                    type="button"
                    className="mr-1 text-amber-600"
                    aria-label={row.pinned ? `Unpin ${row.name}` : `Pin ${row.name}`}
                    aria-pressed={row.pinned}
                    onClick={async () => {
                      setError('');
                      await api(`/projects/${row.id}/pin`, 'POST').catch((reason: Error) => setError(reason.message));
                      await list.reload();
                    }}
                  >
                    {row.pinned ? '★' : '☆'}
                  </button>
                  <Link className="text-indigo-700 hover:underline" href={`/projects/${row.id}`}>
                    {row.name}
                  </Link>
                </td>
                <td>{row.customer ?? '—'}</td>
                <td>{PROJECT_STATUS[row.status]}</td>
                <td>{date(row.startDate) || '—'}</td>
                <td>{date(row.deadline) || '—'}</td>
                <td>
                  {row.taskDone} of {row.taskTotal}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {list.data?.total === 0 && <p className="text-sm text-slate-500">No projects.</p>}
        <Pager page={page} total={list.data?.total ?? 0} onPage={setPage} />
      </div>
    </Page>
  );
}
