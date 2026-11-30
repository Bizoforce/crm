'use client';

import { useState } from 'react';
import { Pager, Panel } from '@/components/crm';
import { MailSetup } from '@/components/mail-setup';
import { Alert, Field, Form, Page, useCan, when } from '@/components/ui';
import { api, useApi } from '@/lib/api';

interface Template {
  key: string;
  label: string;
  fields: string;
  subject: string;
  body: string;
  enabled: boolean;
}
interface Mail {
  id: number;
  recipient: string;
  subject: string;
  body: string;
  status: string;
  error: string;
  createdAt: string;
}

export default function EmailPage() {
  const can = useCan();
  const templates = useApi<{ connected: boolean; templates: Template[] }>('/mail/templates');
  const [page, setPage] = useState(1);
  const queue = useApi<{ total: number; items: Mail[] }>(`/mail/queue?page=${page}`);
  const [editing, setEditing] = useState<Template | null>(null);
  const [error, setError] = useState('');
  if (!can('email_setup', 'edit')) return <Alert>You do not have permission for this</Alert>;

  const act = async (id: number, action: 'send' | 'cancel') => {
    setError('');
    await api(`/mail/queue/${id}/${action}`, 'POST').catch((reason: Error) => setError(reason.message));
    await queue.reload();
  };

  return (
    <Page title="Email">
      <Alert>{templates.error || queue.error || error}</Alert>
      {templates.data && !templates.data.connected && (
        <Alert>Sending is off, so new messages are held below. Held messages are never sent automatically later.</Alert>
      )}

      <MailSetup onSaved={templates.reload} />

      <Panel title="Templates">
        <ul className="space-y-1 text-sm">
          {templates.data?.templates.map((template) => (
            <li key={template.key}>
              <button className="text-indigo-700 hover:underline" onClick={() => setEditing(template)}>
                {template.label}
              </button>
              {!template.enabled && <span className="ml-2 text-xs text-amber-700">Switched off</span>}
            </li>
          ))}
        </ul>
        {editing && (
          <Form
            key={editing.key}
            submit="Save template"
            done="Saved."
            onSubmit={async (values, form) => {
              await api(`/mail/templates/${editing.key}`, 'PUT', {
                subject: values.subject,
                body: values.body,
                enabled: new FormData(form).has('enabled'),
              });
              await templates.reload();
            }}
          >
            <Field label="Subject">
              <input className="input" name="subject" required defaultValue={editing.subject} />
            </Field>
            <Field label="Message (plain text)">
              <textarea className="input" name="body" rows={8} required defaultValue={editing.body} />
            </Field>
            <p className="text-xs text-slate-500">
              You can use:{' '}
              {editing.fields
                .split(', ')
                .map((field) => `{{${field}}}`)
                .join(' ')}
            </p>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" name="enabled" defaultChecked={editing.enabled} /> Switched on
            </label>
          </Form>
        )}
      </Panel>

      <Panel title="Messages">
        <ul className="divide-y divide-slate-100 text-sm">
          {queue.data?.items.map((mail) => (
            <li key={mail.id} className="py-2">
              <details>
                <summary className="cursor-pointer">
                  <span className="mr-2 rounded bg-slate-100 px-1.5 text-xs capitalize">{mail.status}</span>
                  {mail.subject} <span className="text-slate-500">to {mail.recipient}</span>
                </summary>
                <p className="mt-2 whitespace-pre-wrap">{mail.body}</p>
                <p className="mt-1 text-xs text-slate-500">
                  {when(mail.createdAt)} {mail.error}
                </p>
                <div className="mt-1 flex gap-3">
                  {templates.data?.connected && ['held', 'failed'].includes(mail.status) && (
                    <button className="text-indigo-700 hover:underline" onClick={() => act(mail.id, 'send')}>
                      Send
                    </button>
                  )}
                  {['held', 'queued', 'failed'].includes(mail.status) && (
                    <button className="text-red-700 hover:underline" onClick={() => act(mail.id, 'cancel')}>
                      Cancel
                    </button>
                  )}
                </div>
              </details>
            </li>
          ))}
          {queue.data?.total === 0 && <li className="text-slate-500">No messages yet.</li>}
        </ul>
        <Pager page={page} total={queue.data?.total ?? 0} onPage={setPage} />
      </Panel>
    </Page>
  );
}
