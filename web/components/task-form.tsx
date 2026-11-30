'use client';

// The full new-task form, and the customer and lead pickers it shares with the task page.
import { useState } from 'react';
import { Field, Form, useCan, useMe } from '@/components/ui';
import { Options, People, PRIORITY, TASK_STATUS, type WorkLookups } from '@/components/work';
import { api, useApi } from '@/lib/api';

/** A lead found by typing part of its name, company, email or phone. */
export function LeadPicker({ chosen, chosenLabel }: { chosen: number | null; chosenLabel?: string }) {
  const [search, setSearch] = useState('');
  const [value, setValue] = useState(chosen ? String(chosen) : '');
  const list = useApi<{ items: { id: number; name: string; company: string }[] }>(`/leads?state=all&search=${encodeURIComponent(search)}`);
  const items = list.data?.items ?? [];
  return (
    <Field label="Lead">
      <input className="input mb-1" placeholder="Search leads" aria-label="Search leads" value={search} onChange={(event) => setSearch(event.target.value)} />
      <select className="input" name="leadId" value={value} onChange={(event) => setValue(event.target.value)}>
        <option value="">None</option>
        {value && !items.some((lead) => lead.id === Number(value)) && <option value={value}>{chosenLabel ?? `Lead #${value}`}</option>}
        {items.map((lead) => (
          <option key={lead.id} value={lead.id}>
            {lead.name}
            {lead.company && ` (${lead.company})`}
          </option>
        ))}
      </select>
    </Field>
  );
}

export function CustomerPicker({ lookups, chosen, chosenLabel }: { lookups: WorkLookups; chosen: number | null; chosenLabel?: string }) {
  return (
    <Field label="Customer">
      <select className="input" name="customerId" defaultValue={chosen ?? ''}>
        <option value="">None</option>
        {/* Keeps the current customer even if this person cannot list it. */}
        {chosen && !lookups.customers.some((item) => item.id === chosen) && <option value={chosen}>{chosenLabel ?? `Customer #${chosen}`}</option>}
        {lookups.customers.map((item) => (
          <option key={item.id} value={item.id}>
            {item.name}
          </option>
        ))}
      </select>
    </Field>
  );
}

export function NewTask({ lookups, onAdded }: { lookups: WorkLookups; onAdded: () => void }) {
  const { me } = useMe();
  const can = useCan();
  const seesLeads = can('leads', 'view') || can('leads', 'view_own');
  return (
    <Form
      submit="Add task"
      done="Task added."
      onSubmit={async (values, form) => {
        const data = new FormData(form);
        await api('/tasks', 'POST', {
          title: values.title,
          description: values.description,
          priority: Number(values.priority),
          status: values.status,
          startDate: values.startDate || null,
          dueDate: values.dueDate || null,
          projectId: values.projectId ? Number(values.projectId) : null,
          customerId: values.customerId ? Number(values.customerId) : null,
          leadId: values.leadId ? Number(values.leadId) : null,
          assigneeIds: data.getAll('assigneeIds').map(Number),
          followerIds: data.getAll('followerIds').map(Number),
        });
        form.reset();
        onAdded();
      }}
    >
      <Field label="Title">
        <input className="input" name="title" required />
      </Field>
      <Field label="Description">
        <textarea className="input" name="description" rows={3} />
      </Field>
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Priority">
          <select className="input" name="priority" defaultValue={2}>
            <Options values={PRIORITY} />
          </select>
        </Field>
        <Field label="Status">
          <select className="input" name="status">
            <Options values={TASK_STATUS} />
          </select>
        </Field>
        <Field label="Project">
          <select className="input" name="projectId">
            <option value="">None</option>
            {lookups.projects.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Start">
          <input className="input" type="date" name="startDate" />
        </Field>
        <Field label="Due">
          <input className="input" type="date" name="dueDate" />
        </Field>
        {lookups.customers.length > 0 && <CustomerPicker lookups={lookups} chosen={null} />}
        {seesLeads && <LeadPicker chosen={null} />}
      </div>
      <People name="assigneeIds" label="Assigned to" staff={lookups.staff} chosen={[me.id]} />
      <People name="followerIds" label="Followers" staff={lookups.staff} chosen={[]} />
    </Form>
  );
}
