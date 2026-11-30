'use client';

import { useState } from 'react';
import { Panel, type Named } from '@/components/crm';
import { Alert, Field, Form, Page, useCan } from '@/components/ui';
import { api, useApi } from '@/lib/api';

interface Data {
  forms: { id: number; name: string; kind: 'lead' | 'ticket' | 'estimate'; token: string; active: boolean }[];
  departments: Named[];
  sources: Named[];
  staff: Named[];
}

export default function WebFormsPage() {
  const can = useCan();
  const data = useApi<Data>('/access/forms');
  const [kind, setKind] = useState('lead');
  const [error, setError] = useState('');
  if (!can('crm_setup', 'edit')) return <Alert>You do not have permission for this</Alert>;

  const optional = (label: string, name: string, rows: Named[] = [], blank = 'None') => (
    <Field label={label}>
      <select className="input" name={name}>
        <option value="">{blank}</option>
        {rows.map((row) => (
          <option key={row.id} value={row.id}>
            {row.name}
          </option>
        ))}
      </select>
    </Field>
  );

  return (
    <Page title="Web forms">
      <Alert>{data.error || error}</Alert>
      <p className="text-sm text-slate-500">Give out a form’s address, or link to it from your website. Anyone with it can send you a message.</p>
      <div className="card overflow-x-auto">
        <table className="table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Creates</th>
              <th>Address</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {data.data?.forms.map((form) => (
              <tr key={form.id}>
                <td>{form.name}</td>
                <td>{{ lead: 'A lead', ticket: 'A ticket', estimate: 'An estimate request' }[form.kind]}</td>
                <td>
                  {form.active ? (
                    <a className="break-all text-indigo-700 hover:underline" href={`/forms/${form.token}`} target="_blank" rel="noreferrer">
                      /forms/{form.token}
                    </a>
                  ) : (
                    <span className="text-slate-500">Switched off</span>
                  )}
                </td>
                <td>
                  <button
                    className="text-indigo-700 hover:underline"
                    onClick={async () => {
                      await api(`/access/forms/${form.id}`, 'PATCH', { active: !form.active }).catch((reason: Error) => setError(reason.message));
                      await data.reload();
                    }}
                  >
                    Turn {form.active ? 'off' : 'on'}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {data.data?.forms.length === 0 && <p className="pt-3 text-sm text-slate-500">No forms yet.</p>}
      </div>
      <div className="max-w-md">
        <Panel title="New form">
          <Form
            submit="Create form"
            onSubmit={async (values, form) => {
              await api('/access/forms', 'POST', {
                name: values.name,
                kind,
                departmentId: values.departmentId ? Number(values.departmentId) : null,
                sourceId: values.sourceId ? Number(values.sourceId) : null,
                assignedTo: values.assignedTo ? Number(values.assignedTo) : null,
              });
              form.reset();
              setKind('lead');
              await data.reload();
            }}
          >
            <Field label="Title shown to visitors">
              <input className="input" name="name" required />
            </Field>
            <Field label="Creates">
              <select className="input" value={kind} onChange={(e) => setKind(e.target.value)}>
                <option value="lead">A lead</option>
                <option value="ticket">A support ticket</option>
                <option value="estimate">An estimate request</option>
              </select>
            </Field>
            {kind === 'ticket' && optional('Department', 'departmentId', data.data?.departments, 'Choose…')}
            {kind === 'lead' && optional('Lead source', 'sourceId', data.data?.sources)}
            {optional('Assign to', 'assignedTo', data.data?.staff, 'Nobody')}
          </Form>
        </Panel>
      </div>
    </Page>
  );
}
