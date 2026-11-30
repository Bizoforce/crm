'use client';

import { useState } from 'react';
import { Panel } from '@/components/crm';
import type { SupportLookups } from '@/components/support';
import { Alert, Form, Page, useCan } from '@/components/ui';
import { People } from '@/components/work';
import { api, useApi } from '@/lib/api';

export default function SupportSetupPage() {
  const can = useCan();
  const lookups = useApi<SupportLookups>('/support/lookups');
  const [error, setError] = useState('');
  if (!can('support_setup', 'edit')) return <Alert>You do not have permission for this</Alert>;
  const data = lookups.data;

  const remove = async (list: string, id: number, label: string) => {
    if (!window.confirm(`Delete "${label}"?`)) return;
    setError('');
    await api(`/support/setup/${list}/${id}`, 'DELETE').catch((reason: Error) => setError(reason.message));
    await lookups.reload();
  };
  const add = async (list: string, body: object, form: HTMLFormElement) => {
    await api(`/support/setup/${list}`, 'POST', body);
    form.reset();
    await lookups.reload();
  };
  const simple = (title: string, list: string, rows: { id: number; name: string; role?: string | null }[] = [], extra: object = {}) => (
    <Panel title={title}>
      <ul className="space-y-1 text-sm">
        {rows.map((row) => (
          <li key={row.id} className="flex justify-between">
            {row.name}
            {!row.role && (
              <button className="text-red-700 hover:underline" onClick={() => remove(list, row.id, row.name)}>
                Delete
              </button>
            )}
          </li>
        ))}
      </ul>
      <Form submit="Add" onSubmit={(values, form) => add(list, { name: values.name, ...extra }, form)}>
        <input className="input" name="name" required aria-label={`New entry for ${title}`} />
      </Form>
    </Panel>
  );

  return (
    <Page title="Support setup">
      <Alert>{lookups.error || error}</Alert>
      <div className="grid items-start gap-4 lg:grid-cols-3">
        {simple('Departments', 'departments', data?.departments)}
        {simple('Ticket statuses', 'statuses', data?.statuses, { position: (data?.statuses.length ?? 0) + 1 })}
        {simple('Services', 'services', data?.services)}
      </div>

      <Panel title="Who works in each department">
        <p className="text-sm text-slate-500">Members can see and reply to their department’s tickets.</p>
        {data?.departments.map((department) => (
          <Form
            key={`${department.id}-${department.staffIds.join()}`}
            submit={`Save ${department.name}`}
            done="Saved."
            onSubmit={async (_, form) => {
              await api(`/support/departments/${department.id}/staff`, 'POST', {
                staffIds: new FormData(form).getAll('staffIds').map(Number),
              });
              await lookups.reload();
            }}
          >
            <People name="staffIds" label={department.name} staff={data.staff} chosen={department.staffIds} />
          </Form>
        ))}
      </Panel>

      <Panel title="Blocked senders">
        <p className="text-sm text-slate-500">Web form messages from these are dropped without telling the sender.</p>
        <ul className="space-y-1 text-sm">
          {data?.blocked.map((entry) => (
            <li key={entry.id} className="flex justify-between gap-3">
              {entry.value}
              <button className="text-red-700 hover:underline" onClick={() => remove('blocked', entry.id, entry.value)}>
                Delete
              </button>
            </li>
          ))}
        </ul>
        <Form submit="Block" onSubmit={(values, form) => add('blocked', { value: values.value }, form)}>
          <input className="input" name="value" required placeholder="person@example.com or @example.com" aria-label="Address or domain to block" />
        </Form>
      </Panel>
      <Panel title="Saved replies">
        <ul className="space-y-2 text-sm">
          {data?.replies.map((reply) => (
            <li key={reply.id} className="flex justify-between gap-3">
              <span>
                <span className="font-medium">{reply.title}</span>
                <span className="block whitespace-pre-wrap text-slate-500">{reply.body}</span>
              </span>
              <button className="text-red-700 hover:underline" onClick={() => remove('replies', reply.id, reply.title)}>
                Delete
              </button>
            </li>
          ))}
        </ul>
        <Form submit="Add reply" onSubmit={(values, form) => add('replies', { title: values.title, body: values.body }, form)}>
          <input className="input" name="title" required placeholder="Title" aria-label="Reply title" />
          <textarea className="input" name="body" rows={3} required placeholder="Text" aria-label="Reply text" />
        </Form>
      </Panel>
    </Page>
  );
}
