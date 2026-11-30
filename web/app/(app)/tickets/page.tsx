'use client';

import { useState } from 'react';
import { BulkBar, Pick, PickAll, usePicked } from '@/components/bulk';
import { Pager, Panel, useSort } from '@/components/crm';
import { TicketTable, type SupportLookups, type Ticket } from '@/components/support';
import { Alert, Field, Form, Page, useCan } from '@/components/ui';
import { Options, PRIORITY } from '@/components/work';
import { api, useApi } from '@/lib/api';

function NewTicket({ lookups }: { lookups: SupportLookups }) {
  const [customerId, setCustomerId] = useState('');
  const customer = lookups.customers.find((c) => c.id === Number(customerId));
  return (
    <Form
      submit="Open ticket"
      onSubmit={async (values, form) => {
        const created = await api<{ id: number; replyId: number }>('/tickets', 'POST', {
          subject: values.subject,
          message: values.message,
          departmentId: Number(values.departmentId),
          priority: Number(values.priority),
          serviceId: values.serviceId ? Number(values.serviceId) : null,
          customerId: customerId ? Number(customerId) : null,
          contactId: values.contactId ? Number(values.contactId) : null,
          requesterName: values.requesterName,
          requesterEmail: values.requesterEmail,
          assignedTo: values.assignedTo ? Number(values.assignedTo) : null,
        });
        const file = new FormData(form).get('file');
        if (file instanceof File && file.size > 0) {
          const upload = new FormData();
          upload.set('file', file);
          // The ticket exists by now; a failed upload must not invite opening it twice.
          await api(`/tickets/${created.id}/replies/${created.replyId}/files`, 'POST', upload).catch((reason: Error) =>
            window.alert(`The ticket was opened, but the file was not attached: ${reason.message}`),
          );
        }
        window.location.assign(`/tickets/${created.id}`);
      }}
    >
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Customer">
          <select className="input" value={customerId} onChange={(e) => setCustomerId(e.target.value)}>
            <option value="">Not a customer</option>
            {lookups.customers.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Contact">
          <select className="input" name="contactId" key={customerId} disabled={!customer}>
            <option value="">Type the name instead</option>
            {customer?.contacts.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Requester name (if no contact)">
          <input className="input" name="requesterName" />
        </Field>
        <Field label="Requester email">
          <input className="input" type="email" name="requesterEmail" />
        </Field>
        <Field label="Department">
          <select className="input" name="departmentId">
            {lookups.departments.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Priority">
          <select className="input" name="priority" defaultValue={2}>
            <Options values={PRIORITY} />
          </select>
        </Field>
        <Field label="Service">
          <select className="input" name="serviceId">
            <option value="">None</option>
            {lookups.services.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Assign to">
          <select className="input" name="assignedTo">
            <option value="">Nobody yet</option>
            {lookups.staff.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Subject">
          <input className="input" name="subject" required />
        </Field>
      </div>
      <Field label="What they said">
        <textarea className="input" name="message" rows={5} required />
      </Field>
      <Field label="Attachment">
        <input className="block text-sm" type="file" name="file" />
      </Field>
    </Form>
  );
}

export default function TicketsPage() {
  const can = useCan();
  const [filters, setFilters] = useState({ search: '', state: 'open', department: '', assigned: '', priority: '', status: '' });
  const [page, setPage] = useState(1);
  const sort = useSort(() => setPage(1));
  const [adding, setAdding] = useState(false);
  const query = new URLSearchParams(Object.entries(filters).filter(([, value]) => value));
  const list = useApi<{ total: number; items: Ticket[] }>(`/tickets?${query}&page=${page}${sort.query}`);
  const picked = usePicked(`${query}&${page}${sort.query}`);
  const lookups = useApi<SupportLookups>('/support/lookups');
  const change = (key: keyof typeof filters, value: string) => {
    setFilters({ ...filters, [key]: value });
    setPage(1);
  };
  const select = (key: keyof typeof filters, label: string, all: string, options: { id: number; name: string }[] = []) => (
    <select className="input w-auto" aria-label={label} value={filters[key]} onChange={(e) => change(key, e.target.value)}>
      <option value="">{all}</option>
      {options.map((o) => (
        <option key={o.id} value={o.id}>
          {o.name}
        </option>
      ))}
    </select>
  );

  return (
    <Page
      title="Support tickets"
      action={
        <div className="flex gap-2">
          <a className="btn-light" href={`/api/tickets/export?${query}`}>
            Export CSV
          </a>
          {can('tickets', 'create') && (
            <button className="btn" onClick={() => setAdding(true)}>
              New ticket
            </button>
          )}
        </div>
      }
    >
      <Alert>{list.error}</Alert>
      {adding && lookups.data && (
        <Panel title="New ticket" onClose={() => setAdding(false)}>
          <NewTicket lookups={lookups.data} />
        </Panel>
      )}
      <div className="card space-y-3">
        <div className="flex flex-wrap gap-2">
          <input className="input max-w-xs" placeholder="Search subject or requester" aria-label="Search tickets" value={filters.search} onChange={(e) => change('search', e.target.value)} />
          <select className="input w-auto" aria-label="State" value={filters.state} onChange={(e) => change('state', e.target.value)}>
            <option value="open">Open</option>
            <option value="closed">Closed</option>
            <option value="all">All</option>
          </select>
          {select('status', 'Status', 'Any status', lookups.data?.statuses)}
          {select('department', 'Department', 'All departments', lookups.data?.departments)}
          {select('assigned', 'Assigned to', 'Anyone', lookups.data?.staff)}
          <select className="input w-auto" aria-label="Priority" value={filters.priority} onChange={(e) => change('priority', e.target.value)}>
            <option value="">Any priority</option>
            <Options values={PRIORITY} />
          </select>
        </div>
        <BulkBar
          picked={picked}
          path="/bulk/tickets"
          onDone={list.reload}
          choices={[
            ...(can('tickets', 'edit')
              ? [
                  { label: 'Set status', body: (value: string) => ({ action: 'status', statusId: Number(value) }), options: lookups.data?.statuses ?? [] },
                  {
                    label: 'Set priority',
                    body: (value: string) => ({ action: 'priority', priority: Number(value) }),
                    options: Object.entries(PRIORITY).map(([id, name]) => ({ id, name })),
                  },
                  { label: 'Assign to', body: (value: string) => ({ action: 'assign', assignedTo: Number(value) }), options: lookups.data?.staff ?? [] },
                  {
                    label: 'Move to department',
                    body: (value: string) => ({ action: 'department', departmentId: Number(value) }),
                    options: lookups.data?.departments ?? [],
                  },
                ]
              : []),
            ...(can('tickets', 'delete') ? [{ label: 'Delete', body: () => ({ action: 'delete' }), confirm: 'Delete the chosen tickets? This cannot be undone.' }] : []),
          ]}
        />
        <TicketTable tickets={list.data?.items ?? []} picked={can('tickets', 'edit') || can('tickets', 'delete') ? picked : undefined} sort={sort} />
        <Pager page={page} total={list.data?.total ?? 0} onPage={setPage} />
      </div>
    </Page>
  );
}
