'use client';

import { useState } from 'react';
import { Panel } from '@/components/crm';
import { Alert, Field, Form, Page, when } from '@/components/ui';
import { Options, PRIORITY } from '@/components/work';
import { api, useApi } from '@/lib/api';

interface List {
  departments: { id: number; name: string }[];
  services: { id: number; name: string }[];
  tickets: { id: number; subject: string; status: string; closed: boolean; priority: number; lastReplyAt: string }[];
}
interface Detail {
  id: number;
  subject: string;
  status: string;
  closed: boolean;
  priority: number;
  replies: { id: number; body: string; kind: string; author: string; createdAt: string; files: { id: number; name: string }[] }[];
}

export default function PortalTickets() {
  const list = useApi<List>('/portal/tickets');
  const [open, setOpen] = useState<Detail | null>(null);
  const [error, setError] = useState('');
  const read = (id: number) =>
    api<Detail>(`/portal/tickets/${id}`)
      .then(setOpen)
      .catch((reason: Error) => setError(reason.message));

  return (
    <Page title="Support">
      <Alert>{list.error || error}</Alert>
      <div className="card">
        <ul className="space-y-1 text-sm">
          {list.data?.tickets.map((ticket) => (
            <li key={ticket.id}>
              <button className="text-indigo-700 hover:underline" onClick={() => read(ticket.id)}>
                #{ticket.id} {ticket.subject}
              </button>
              <span className="ml-2 text-xs text-slate-500">
                {ticket.status} · {when(ticket.lastReplyAt)}
              </span>
            </li>
          ))}
        </ul>
        {list.data?.tickets.length === 0 && <p className="text-sm text-slate-500">You have no tickets.</p>}
      </div>

      {open ? (
        <Panel title={`#${open.id} ${open.subject}`} onClose={() => setOpen(null)}>
          <p className="text-sm text-slate-500">
            {open.status} · {PRIORITY[open.priority]} priority
          </p>
          {!open.closed && (
            <button
              className="btn-light"
              onClick={async () => {
                if (!window.confirm('Close this ticket? Replying later opens it again.')) return;
                setError('');
                await api(`/portal/tickets/${open.id}/close`, 'POST').catch((reason: Error) => setError(reason.message));
                await Promise.all([read(open.id), list.reload()]);
              }}
            >
              Close ticket
            </button>
          )}
          {open.replies.map((reply) => (
            <article key={reply.id} className="border-t border-slate-100 pt-2 text-sm">
              <p className="text-xs text-slate-500">
                {reply.author} · {when(reply.createdAt)}
              </p>
              <p className="whitespace-pre-wrap">{reply.body}</p>
              {reply.files.map((file) => (
                <a key={file.id} className="mr-3 text-xs text-indigo-700 hover:underline" href={`/api/portal/tickets/${open.id}/files/${file.id}`}>
                  {file.name}
                </a>
              ))}
            </article>
          ))}
          <Form
            key={open.replies.length}
            submit="Send reply"
            onSubmit={async (values, form) => {
              const sent = await api<{ replyId: number }>(`/portal/tickets/${open.id}/replies`, 'POST', { body: values.body });
              const file = new FormData(form).get('file');
              if (file instanceof File && file.size > 0) {
                const upload = new FormData();
                upload.set('file', file);
                await api(`/portal/tickets/${open.id}/replies/${sent.replyId}/files`, 'POST', upload);
              }
              await Promise.all([read(open.id), list.reload()]);
            }}
          >
            <textarea className="input" name="body" rows={4} required aria-label="Your reply" />
            <input className="block text-sm" type="file" name="file" aria-label="Attachment" />
          </Form>
        </Panel>
      ) : (
        <Panel title="Ask for help">
          <Form
            submit="Open ticket"
            done="Sent."
            onSubmit={async (values, form) => {
              const made = await api<{ id: number; replyId: number }>('/portal/tickets', 'POST', {
                subject: values.subject,
                message: values.message,
                departmentId: Number(values.departmentId),
                priority: Number(values.priority),
                serviceId: values.serviceId ? Number(values.serviceId) : null,
              });
              const file = new FormData(form).get('file');
              form.reset();
              if (file instanceof File && file.size > 0) {
                const upload = new FormData();
                upload.set('file', file);
                // The ticket exists by now, so a failed upload is reported without sending it again.
                await api(`/portal/tickets/${made.id}/replies/${made.replyId}/files`, 'POST', upload).catch((reason: Error) =>
                  setError(`Your ticket was sent, but the file was not attached: ${reason.message}`),
                );
              }
              await list.reload();
            }}
          >
            <Field label="Subject">
              <input className="input" name="subject" required />
            </Field>
            <Field label="Department">
              <select className="input" name="departmentId">
                {list.data?.departments.map((department) => (
                  <option key={department.id} value={department.id}>
                    {department.name}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Priority">
              <select className="input" name="priority" defaultValue={2}>
                <Options values={PRIORITY} />
              </select>
            </Field>
            {!!list.data?.services.length && (
              <Field label="Service">
                <select className="input" name="serviceId">
                  <option value="">None</option>
                  {list.data.services.map((service) => (
                    <option key={service.id} value={service.id}>
                      {service.name}
                    </option>
                  ))}
                </select>
              </Field>
            )}
            <Field label="What happened?">
              <textarea className="input" name="message" rows={4} required />
            </Field>
            <Field label="Attachment">
              <input className="block text-sm" type="file" name="file" />
            </Field>
          </Form>
        </Panel>
      )}
    </Page>
  );
}
