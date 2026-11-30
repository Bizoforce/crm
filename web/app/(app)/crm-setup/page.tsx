'use client';

import { useState } from 'react';
import { Panel, type CustomField, type Lookups } from '@/components/crm';
import { Alert, Field, Form, Page, useCan } from '@/components/ui';
import { api, useApi } from '@/lib/api';

type ListName = 'groups' | 'sources' | 'statuses';

export default function CrmSetupPage() {
  const can = useCan();
  const lookups = useApi<Lookups>('/crm/lookups');
  const [error, setError] = useState('');
  const [type, setType] = useState<CustomField['type']>('text');

  if (!can('crm_setup', 'edit')) return <Alert>You do not have permission for this</Alert>;

  const run = async (path: string, method: string, body?: object) => {
    setError('');
    await api(path, method, body).catch((reason: Error) => setError(reason.message));
    await lookups.reload();
  };

  const list = (name: ListName, title: string, items: { id: number; name: string; color?: string; position?: number }[] = []) => (
    <Panel title={title}>
      <ul className="space-y-1 text-sm">
        {items.map((item) => (
          <li key={item.id} className="flex items-center gap-2">
            {item.color && <span className="h-3 w-3 rounded-full" style={{ background: item.color }} />}
            <span className="flex-1">{item.name}</span>
            <button
              className="text-indigo-700 hover:underline"
              onClick={() => {
                const next = window.prompt('New name', item.name)?.trim();
                if (next) run(`/crm/setup/${name}/${item.id}`, 'PATCH', { name: next });
              }}
            >
              Rename
            </button>
            <button
              className="text-red-700 hover:underline"
              onClick={() => window.confirm(`Delete "${item.name}"?`) && run(`/crm/setup/${name}/${item.id}`, 'DELETE')}
            >
              Delete
            </button>
          </li>
        ))}
      </ul>
      <Form
        submit="Add"
        onSubmit={async (values, form) => {
          await api(`/crm/setup/${name}`, 'POST', {
            name: values.name,
            ...(name === 'statuses' ? { color: values.color, position: items.length + 1 } : {}),
          });
          form.reset();
          await lookups.reload();
        }}
      >
        <div className="flex gap-2">
          <input className="input" name="name" required aria-label={`New entry for ${title}`} placeholder="Name" />
          {name === 'statuses' && <input type="color" name="color" defaultValue="#64748b" aria-label="Colour" className="h-9 w-12" />}
        </div>
      </Form>
    </Panel>
  );

  return (
    <Page title="CRM setup">
      <Alert>{lookups.error || error}</Alert>
      <div className="grid items-start gap-4 lg:grid-cols-3">
        {list('statuses', 'Lead statuses', lookups.data?.statuses)}
        {list('sources', 'Lead sources', lookups.data?.sources)}
        {list('groups', 'Customer groups', lookups.data?.groups)}
      </div>

      <Panel title="Custom fields">
        <div className="overflow-x-auto">
          <table className="table">
            <thead>
              <tr>
                <th>Used on</th>
                <th>Label</th>
                <th>Type</th>
                <th>Required</th>
                <th>Status</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {lookups.data?.fields.map((field) => (
                <tr key={field.id}>
                  <td className="capitalize">{field.entity}</td>
                  <td>{field.label}</td>
                  <td>
                    {field.type}
                    {field.type === 'select' && <span className="block text-xs text-slate-500">{field.options.join(', ')}</span>}
                  </td>
                  <td>{field.required ? 'Yes' : 'No'}</td>
                  <td>{field.active ? 'On' : 'Off'}</td>
                  <td>
                    <button
                      className="text-indigo-700 hover:underline"
                      onClick={() => run(`/crm/setup/fields/${field.id}`, 'PATCH', { active: !field.active })}
                    >
                      Turn {field.active ? 'off' : 'on'}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <Form
          submit="Add field"
          onSubmit={async (values, form) => {
            await api('/crm/setup/fields', 'POST', {
              entity: values.entity,
              label: values.label,
              type,
              required: new FormData(form).has('required'),
              ...(type === 'select' ? { options: values.options.split(',').map((o) => o.trim()).filter(Boolean) } : {}),
            });
            form.reset();
            setType('text');
            await lookups.reload();
          }}
        >
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="Used on">
              <select className="input" name="entity">
                <option value="customer">Customer</option>
                <option value="contact">Contact</option>
                <option value="project">Project</option>
                <option value="task">Task</option>
                <option value="ticket">Ticket</option>
                {/* Project and task fields are always optional; the server refuses "required". */}
                <option value="lead">Lead</option>
              </select>
            </Field>
            <Field label="Label">
              <input className="input" name="label" required />
            </Field>
            <Field label="Type">
              <select className="input" value={type} onChange={(event) => setType(event.target.value as CustomField['type'])}>
                {['text', 'textarea', 'number', 'date', 'select', 'checkbox'].map((option) => (
                  <option key={option}>{option}</option>
                ))}
              </select>
            </Field>
          </div>
          {type === 'select' && (
            <Field label="Options (comma separated)">
              <input className="input" name="options" required />
            </Field>
          )}
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" name="required" /> Required
          </label>
        </Form>
      </Panel>
    </Page>
  );
}
