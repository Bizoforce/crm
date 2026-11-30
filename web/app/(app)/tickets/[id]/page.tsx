'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import { CustomInputs, DeleteRecord, Panel, readCustom, type Custom } from '@/components/crm';
import type { SupportLookups, Ticket } from '@/components/support';
import { Alert, Field, Form, Page, useCan, useMe, when } from '@/components/ui';
import { Options, PRIORITY } from '@/components/work';
import { api, useApi } from '@/lib/api';
import { TicketAi } from '@/components/ticket-ai';

type Detail = Ticket & {
  custom: Custom;
  customer: { id: number; company: string } | null;
  replies: {
    id: number;
    body: string;
    kind: 'requester' | 'staff' | 'note';
    author: string;
    authorId: number | null;
    editedAt: string | null;
    createdAt: string;
    files: { id: number; name: string }[];
  }[];
};

const KIND = { requester: 'From requester', staff: 'Reply', note: 'Internal note' };

/** Puts the address of a help article into the message being written. */
function ArticleLink({ ticketId, onInsert }: { ticketId: number; onInsert: (line: string) => void }) {
  const articles = useApi<{ id: number; title: string; url: string }[]>(`/tickets/${ticketId}/articles`).data;
  if (!articles?.length) return null;
  return (
    <select
      className="input"
      aria-label="Insert a help article link"
      value=""
      onChange={(event) => {
        const article = articles.find((item) => item.id === Number(event.target.value));
        if (article) onInsert(`${article.title}: ${article.url}`);
      }}
    >
      <option value="">Insert a help article link…</option>
      {articles.map((article) => (
        <option key={article.id} value={article.id}>
          {article.title}
        </option>
      ))}
    </select>
  );
}

function OtherTickets({ ticketId }: { ticketId: number }) {
  const list = useApi<{ id: number; subject: string; status: string }[]>(`/tickets/${ticketId}/others`);
  if (!list.data?.length) return null;
  return (
    <Panel title="Other tickets from this requester">
      <ul className="space-y-1 text-sm">
        {list.data.map((item) => (
          <li key={item.id}>
            <Link className="text-indigo-700 hover:underline" href={`/tickets/${item.id}`}>
              #{item.id} {item.subject}
            </Link>{' '}
            <span className="text-xs text-slate-500">{item.status}</span>
          </li>
        ))}
      </ul>
    </Panel>
  );
}

function TicketTasks({ ticketId }: { ticketId: number }) {
  const list = useApi<{ items: { id: number; title: string; status: string }[] }>(`/tasks?status=all&ticket=${ticketId}`);
  if (!list.data?.items.length) return null;
  return (
    <Panel title="Tasks from this ticket">
      <ul className="space-y-1 text-sm">
        {list.data.items.map((task) => (
          <li key={task.id}>
            <Link className="text-indigo-700 hover:underline" href={`/tasks/${task.id}`}>
              {task.title}
            </Link>{' '}
            <span className="text-xs text-slate-500">{task.status.replace('_', ' ')}</span>
          </li>
        ))}
      </ul>
    </Panel>
  );
}

export default function TicketPage() {
  const { id } = useParams<{ id: string }>();
  const { me } = useMe();
  const can = useCan();
  const ticket = useApi<Detail>(`/tickets/${id}`);
  const lookups = useApi<SupportLookups>('/support/lookups');
  const [body, setBody] = useState('');
  const [error, setError] = useState('');
  const data = ticket.data;
  const [others, setOthers] = useState<string[]>([]);
  const [editing, setEditing] = useState<number | null>(null);

  // Says "I have this open" and learns who else does.
  useEffect(() => {
    const check = () =>
      api<{ name: string }[]>(`/tickets/${id}/presence`, 'POST').then(
        (list) => setOthers(list.map((person) => person.name)),
        () => setOthers([]),
      );
    check();
    const timer = window.setInterval(check, 20_000);
    return () => window.clearInterval(timer);
  }, [id]);

  if (!data || !lookups.data) {
    return (
      <Page title="Ticket">
        <Alert>{ticket.error || lookups.error}</Alert>
      </Page>
    );
  }

  const edit = can('tickets', 'edit');
  // Mirrors the server's rule so the reply box only shows when it will work.
  const involved =
    edit || data.assignedTo === me.id || !!lookups.data.departments.find((d) => d.id === data.departmentId)?.staffIds.includes(me.id);

  const change = async (values: object) => {
    setError('');
    await api(`/tickets/${id}`, 'PATCH', values).catch((reason: Error) => setError(reason.message));
    await ticket.reload();
  };
  const select = (label: string, value: number | null, key: string, options: { id: number; name: string }[], blank?: string, enabled = edit) => (
    <Field label={label}>
      <select className="input" value={value ?? ''} disabled={!enabled} onChange={(e) => change({ [key]: e.target.value ? Number(e.target.value) : null })}>
        {blank !== undefined && <option value="">{blank}</option>}
        {options.map((o) => (
          <option key={o.id} value={o.id}>
            {o.name}
          </option>
        ))}
      </select>
    </Field>
  );

  const mayChange = (reply: Detail['replies'][number]) => edit || (involved && reply.kind !== 'requester' && reply.authorId === me.id);

  return (
    <Page
      title={`#${data.id} ${data.subject}`}
      action={
        <div className="flex flex-wrap gap-2">
          {edit && (
            <button
              className="btn-light"
              onClick={() => {
                const subject = window.prompt('Subject', data.subject)?.trim();
                if (subject) change({ subject });
              }}
            >
              Edit subject
            </button>
          )}
          {can('tasks', 'create') && (
            <button
              className="btn-light"
              onClick={async () => {
                const title = window.prompt('Task title', data.subject)?.trim();
                if (!title) return;
                try {
                  const made = await api<{ id: number }>(`/tickets/${id}/task`, 'POST', { title });
                  window.location.assign(`/tasks/${made.id}`);
                } catch (reason) {
                  setError((reason as Error).message);
                }
              }}
            >
              Create task
            </button>
          )}
          <Link className="btn-light" href="/tickets">
            Back to tickets
          </Link>
        </div>
      }
    >
      <Alert>{ticket.error || error}</Alert>
      {others.length > 0 && <p className="rounded-md bg-amber-100 p-2 text-sm">Also open right now: {others.join(', ')}. Check before replying.</p>}
      {involved && (
        <button
          className="text-sm text-indigo-700 hover:underline"
          onClick={async () => {
            try {
              const result = await api<{ path: string; days: number }>(`/tickets/${id}/link`, 'POST');
              window.prompt(`Copy this link for the requester. It works for ${result.days} days and replaces any earlier one.`, `${window.location.origin}${result.path}`);
            } catch (reason) {
              setError((reason as Error).message);
            }
          }}
        >
          Requester link
        </button>
      )}
      {lookups.data.fields.some((field) => field.active) && (
        <div className="card max-w-lg">
          <Form submit="Save details" done="Saved." onSubmit={async (_, form) => change({ custom: readCustom(lookups.data!, 'ticket', form) })}>
            <fieldset disabled={!edit} className="space-y-3">
              <CustomInputs lookups={lookups.data} entity="ticket" values={data.custom} />
            </fieldset>
          </Form>
        </div>
      )}
      <div className="grid items-start gap-4 xl:grid-cols-[2fr_1fr]">
        <div className="space-y-3">
          {data.replies.map((reply) => (
            <article key={reply.id} className={`card text-sm ${reply.kind === 'note' ? 'border-amber-300 bg-amber-50' : ''}`}>
              <p className="mb-2 text-xs text-slate-500">
                {KIND[reply.kind]} · {reply.author} · {when(reply.createdAt)}
                {reply.editedAt && ` · edited ${when(reply.editedAt)}`}
                {mayChange(reply) && (
                  <button className="ml-2 text-indigo-700 hover:underline" onClick={() => setEditing(editing === reply.id ? null : reply.id)}>
                    {editing === reply.id ? 'Cancel' : 'Edit'}
                  </button>
                )}
                {mayChange(reply) && reply.id !== data.replies[0].id && (
                  <button
                    className="ml-2 text-red-700 hover:underline"
                    onClick={async () => {
                      if (!window.confirm('Delete this message and its files?')) return;
                      setError('');
                      await api(`/tickets/${id}/replies/${reply.id}`, 'DELETE').catch((reason: Error) => setError(reason.message));
                      await ticket.reload();
                    }}
                  >
                    Delete
                  </button>
                )}
              </p>
              {editing === reply.id ? (
                <Form
                  submit="Save message"
                  onSubmit={async (values) => {
                    await api(`/tickets/${id}/replies/${reply.id}`, 'PATCH', { body: values.body });
                    setEditing(null);
                    await ticket.reload();
                  }}
                >
                  <textarea className="input" name="body" rows={5} required aria-label="Message text" defaultValue={reply.body} />
                </Form>
              ) : (
                <p className="whitespace-pre-wrap">{reply.body}</p>
              )}
              {reply.files.map((file) => (
                <a key={file.id} className="mr-3 mt-2 inline-block text-xs text-indigo-700 hover:underline" href={`/api/tickets/${id}/files/${file.id}`}>
                  {file.name}
                </a>
              ))}
            </article>
          ))}
          {involved && <TicketAi ticketId={data.id} onUse={setBody} />}
          {involved && (
            <Panel title="Add a message">
              {lookups.data.replies.length > 0 && (
                <select
                  className="input"
                  aria-label="Insert a saved reply"
                  value=""
                  onChange={(e) => {
                    const saved = lookups.data!.replies.find((r) => r.id === Number(e.target.value));
                    if (saved) setBody((text) => (text ? `${text}\n${saved.body}` : saved.body));
                  }}
                >
                  <option value="">Insert a saved reply…</option>
                  {lookups.data.replies.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.title}
                    </option>
                  ))}
                </select>
              )}
              <ArticleLink ticketId={data.id} onInsert={(line) => setBody((text) => (text ? `${text}\n${line}` : line))} />
              <Form
                submit="Add message"
                onSubmit={async (values, form) => {
                  const result = await api<{ replyId: number }>(`/tickets/${id}/replies`, 'POST', {
                    body,
                    kind: values.kind,
                    ...(values.statusId && values.kind !== 'note' ? { statusId: Number(values.statusId) } : {}),
                  });
                  const file = new FormData(form).get('file');
                  if (file instanceof File && file.size > 0) {
                    const upload = new FormData();
                    upload.set('file', file);
                    await api(`/tickets/${id}/replies/${result.replyId}/files`, 'POST', upload);
                  }
                  setBody('');
                  form.reset();
                  await ticket.reload();
                }}
              >
                <textarea className="input" rows={5} required aria-label="Message" value={body} onChange={(e) => setBody(e.target.value)} />
                <div className="grid gap-3 sm:grid-cols-3">
                  <Field label="Type">
                    <select className="input" name="kind">
                      <option value="staff">Our reply</option>
                      <option value="note">Internal note</option>
                      <option value="requester">What the requester said</option>
                    </select>
                  </Field>
                  <Field label="Then set status">
                    <select className="input" name="statusId">
                      <option value="">Automatically</option>
                      {lookups.data.statuses.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name}
                        </option>
                      ))}
                    </select>
                  </Field>
                  <Field label="Attachment">
                    <input className="block text-sm" type="file" name="file" />
                  </Field>
                </div>
                <p className="text-xs text-slate-500">Replies are recorded here only. Email is not sent yet.</p>
              </Form>
            </Panel>
          )}
        </div>

        <div className="space-y-4">
          <OtherTickets ticketId={data.id} />
          {(can('tasks', 'view') || can('tasks', 'view_own')) && <TicketTasks ticketId={data.id} />}
          <Panel title="Ticket">
            <p className="text-sm">
              {data.requesterName}
              {data.requesterEmail && <span className="block text-slate-500">{data.requesterEmail}</span>}
              {data.customer && (
                <Link className="block text-indigo-700 hover:underline" href={`/customers/${data.customer.id}`}>
                  {data.customer.company}
                </Link>
              )}
            </p>
            {select('Status', data.statusId, 'statusId', lookups.data.statuses, undefined, involved)}
            <Field label="Priority">
              <select className="input" value={data.priority} disabled={!edit} onChange={(e) => change({ priority: Number(e.target.value) })}>
                <Options values={PRIORITY} />
              </select>
            </Field>
            {select('Department', data.departmentId, 'departmentId', lookups.data.departments)}
            {select('Assigned to', data.assignedTo, 'assignedTo', lookups.data.staff, 'Nobody')}
            {select('Service', data.serviceId, 'serviceId', lookups.data.services, 'None')}
          </Panel>
          {can('tickets', 'edit') && (
            <button
              className="text-sm text-indigo-700 hover:underline"
              onClick={async () => {
                const target = Number(window.prompt('Merge into which ticket number? All messages move there and this ticket is removed.'));
                if (!target) return;
                try {
                  await api(`/tickets/${id}/merge`, 'POST', { intoId: target });
                  window.location.assign(`/tickets/${target}`);
                } catch (reason) {
                  window.alert((reason as Error).message);
                }
              }}
            >
              Merge into another ticket
            </button>
          )}
          <DeleteRecord label={`ticket #${data.id}`} feature="tickets" path={`/tickets/${id}`} back="/tickets" />
        </div>
      </div>
    </Page>
  );
}
