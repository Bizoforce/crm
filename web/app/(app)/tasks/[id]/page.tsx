'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { CustomInputs, DeleteRecord, Panel, readCustom, type Custom } from '@/components/crm';
import { Alert, Field, Form, Page, useCan, useMe, when } from '@/components/ui';
import { hours, Options, People, PRIORITY, TASK_STATUS, type TaskRow, type WorkLookups } from '@/components/work';
import { api, useApi } from '@/lib/api';
import { Attachments } from '@/components/attachments';
import { ChecklistTemplates } from '@/components/templates';
import { Reminders } from '@/components/reminders';
import { CustomerPicker, LeadPicker } from '@/components/task-form';

type Detail = TaskRow & {
  description: string;
  followerIds: number[];
  repeatEvery: number | null;
  repeatUnit: string | null;
  billable: boolean;
  custom: Custom;
  hourlyRate: string;
  customerId: number | null;
  leadId: number | null;
  related: { href: string; label: string }[];
  checklist: { id: number; text: string; done: boolean }[];
  comments: { id: number; body: string; createdAt: string; createdBy: number | null; author: string | null }[];
  time: { id: number; staffId: number; person: string; startedAt: string; endedAt: string | null; seconds: number; note: string; invoiceId: number | null }[];
};

function MilestoneField({ projectId, chosen }: { projectId: number; chosen: number | null }) {
  const project = useApi<{ milestones: { id: number; name: string }[] }>(`/projects/${projectId}`);
  if (!project.data) return null;
  return (
    <Field label="Milestone">
      <select className="input" name="milestoneId" defaultValue={chosen ?? ''}>
        <option value="">None</option>
        {project.data.milestones.map((milestone) => (
          <option key={milestone.id} value={milestone.id}>
            {milestone.name}
          </option>
        ))}
      </select>
    </Field>
  );
}

export default function TaskPage() {
  const { id } = useParams<{ id: string }>();
  const { me } = useMe();
  const can = useCan();
  const task = useApi<Detail>(`/tasks/${id}`);
  const lookups = useApi<WorkLookups>('/planner/lookups');
  const [error, setError] = useState('');
  const [editing, setEditing] = useState<number | null>(null);
  const data = task.data;

  const mayEdit = can('tasks', 'edit');
  const mayWork = mayEdit || !!data?.assignees.some((person) => person.id === me.id);
  const running = data?.time.find((entry) => !entry.endedAt && entry.staffId === me.id);

  const run = async (path: string, method: string, body?: object) => {
    setError('');
    await api(`/tasks/${id}${path}`, method, body).catch((reason: Error) => setError(reason.message));
    await task.reload();
  };

  if (!data) {
    return (
      <Page title="Task">
        <Alert>{task.error}</Alert>
      </Page>
    );
  }

  return (
    <Page
      title={data.title}
      action={
        <div className="flex gap-2">
          {can('tasks', 'create') && (
            <button
              className="btn-light"
              onClick={async () => {
                const title = window.prompt('Title of the copy', `${data.title} (copy)`)?.trim();
                if (!title) return;
                try {
                  const made = await api<{ id: number }>(`/tasks/${id}/copy`, 'POST', { title });
                  window.location.assign(`/tasks/${made.id}`);
                } catch (reason) {
                  setError((reason as Error).message);
                }
              }}
            >
              Copy task
            </button>
          )}
          <Link className="btn-light" href="/tasks">
            Back to tasks
          </Link>
        </div>
      }
    >
      <Alert>{task.error || error}</Alert>
      <p className="text-sm text-slate-500">
        {data.projectId && (
          <Link className="mr-3 text-indigo-700 hover:underline" href={`/projects/${data.projectId}`}>
            Project: {data.project}
          </Link>
        )}
        {data.related.map((item) => (
          <Link key={item.href} className="mr-3 text-indigo-700 hover:underline" href={item.href}>
            {item.label}
          </Link>
        ))}
      </p>

      <div className="grid items-start gap-4 xl:grid-cols-2">
        <div className="space-y-4">
          <Panel title="Details">
            <Field label="Status">
              <select className="input" value={data.status} disabled={!mayWork} onChange={(event) => run('', 'PATCH', { status: event.target.value })}>
                <Options values={TASK_STATUS} />
              </select>
            </Field>
            {lookups.data && (
              <Form
                key={data.status}
                submit="Save task"
                done="Saved."
                onSubmit={async (values, form) => {
                  const people = new FormData(form);
                  await api(`/tasks/${id}`, 'PATCH', {
                    title: values.title,
                    description: values.description,
                    priority: Number(values.priority),
                    startDate: values.startDate || null,
                    dueDate: values.dueDate || null,
                    projectId: values.projectId ? Number(values.projectId) : null,
                    ...(values.milestoneId !== undefined && Number(values.projectId) === data.projectId
                      ? { milestoneId: values.milestoneId ? Number(values.milestoneId) : null }
                      : {}),
                    repeatEvery: values.repeatUnit ? Number(values.repeatEvery || 1) : null,
                    repeatUnit: values.repeatUnit || null,
                    billable: people.has('billable'),
                    custom: readCustom(lookups.data!, 'task', form),
                    hourlyRate: values.hourlyRate || '0',
                    // Sent only when changed, so a link this person cannot see is left alone.
                    ...(values.customerId !== undefined && values.customerId !== String(data.customerId ?? '')
                      ? { customerId: values.customerId ? Number(values.customerId) : null }
                      : {}),
                    ...(values.leadId !== undefined && values.leadId !== String(data.leadId ?? '')
                      ? { leadId: values.leadId ? Number(values.leadId) : null }
                      : {}),
                    assigneeIds: people.getAll('assigneeIds').map(Number),
                    followerIds: people.getAll('followerIds').map(Number),
                  });
                  await task.reload();
                }}
              >
                <fieldset disabled={!mayEdit} className="space-y-3">
                  <Field label="Title">
                    <input className="input" name="title" required defaultValue={data.title} />
                  </Field>
                  <Field label="Description">
                    <textarea className="input" name="description" rows={4} defaultValue={data.description} />
                  </Field>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <Field label="Priority">
                      <select className="input" name="priority" defaultValue={data.priority}>
                        <Options values={PRIORITY} />
                      </select>
                    </Field>
                    <Field label="Project">
                      <select className="input" name="projectId" defaultValue={data.projectId ?? ''}>
                        <option value="">None</option>
                        {/* Keeps the current project even if this person cannot list it. */}
                        {data.projectId && !lookups.data.projects.some((p) => p.id === data.projectId) && (
                          <option value={data.projectId}>{data.project}</option>
                        )}
                        {lookups.data.projects.map((project) => (
                          <option key={project.id} value={project.id}>
                            {project.name}
                          </option>
                        ))}
                      </select>
                    </Field>
                    {data.projectId && (can('projects', 'view') || can('projects', 'view_own')) && (
                      <MilestoneField projectId={data.projectId} chosen={data.milestoneId} />
                    )}
                    {(can('customers', 'view') || can('customers', 'view_own')) && (
                      <CustomerPicker
                        lookups={lookups.data}
                        chosen={data.customerId}
                        chosenLabel={data.related.find((item) => item.href === `/customers/${data.customerId}`)?.label}
                      />
                    )}
                    {(can('leads', 'view') || can('leads', 'view_own')) && (
                      <LeadPicker chosen={data.leadId} chosenLabel={data.related.find((item) => item.href === `/leads/${data.leadId}`)?.label} />
                    )}
                    <Field label="Start">
                      <input className="input" type="date" name="startDate" defaultValue={data.startDate ?? ''} />
                    </Field>
                    <Field label="Due">
                      <input className="input" type="date" name="dueDate" defaultValue={data.dueDate ?? ''} />
                    </Field>
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <Field label="Repeats">
                      <select className="input" name="repeatUnit" defaultValue={data.repeatUnit ?? ''}>
                        <option value="">No</option>
                        <option value="day">Days</option>
                        <option value="week">Weeks</option>
                        <option value="month">Months</option>
                        <option value="year">Years</option>
                      </select>
                    </Field>
                    <Field label="Every">
                      <input className="input" type="number" min={1} max={365} name="repeatEvery" defaultValue={data.repeatEvery ?? 1} />
                    </Field>
                  </div>
                  <div className="grid grid-cols-2 items-end gap-3">
                    <Field label="Hourly rate (projects billed per task)">
                      <input className="input" name="hourlyRate" inputMode="decimal" defaultValue={data.hourlyRate} />
                    </Field>
                    <label className="flex items-center gap-2 pb-2 text-sm">
                      <input type="checkbox" name="billable" defaultChecked={data.billable} /> Billable
                    </label>
                  </div>
                  <CustomInputs lookups={lookups.data} entity="task" values={data.custom} />
                  <People name="assigneeIds" label="Assigned to" staff={lookups.data.staff} chosen={data.assignees.map((p) => p.id)} />
                  <People name="followerIds" label="Followers" staff={lookups.data.staff} chosen={data.followerIds} />
                </fieldset>
              </Form>
            )}
          </Panel>
          <DeleteRecord label={data.title} feature="tasks" path={`/tasks/${id}`} back="/tasks" />
        </div>

        <div className="space-y-4">
          <Panel title="Time">
            {!data.projectId && data.billable && Number(data.hourlyRate) > 0 && can('invoices', 'create') && (
              <button
                className="btn-light"
                onClick={async () => {
                  if (!window.confirm('Create a draft invoice for this task’s unbilled time?')) return;
                  try {
                    const result = await api<{ invoiceId: number }>(`/tasks/${id}/invoice`, 'POST');
                    window.location.assign(`/sales/invoices/${result.invoiceId}`);
                  } catch (reason) {
                    setError((reason as Error).message);
                  }
                }}
              >
                Invoice unbilled time
              </button>
            )}
            <p className="text-sm">Total: {hours(data.time.reduce((sum, entry) => sum + entry.seconds, 0))}</p>
            {running ? (
              <button className="btn" onClick={() => run('/timer/stop', 'POST')}>
                Stop timer (running since {when(running.startedAt)})
              </button>
            ) : (
              mayWork && (
                <button className="btn" disabled={data.status === 'complete'} onClick={() => run('/timer/start', 'POST')}>
                  Start timer
                </button>
              )
            )}
            <ul className="space-y-1 text-sm">
              {data.time.map((entry) => (
                <li key={entry.id}>
                  {entry.person} · {when(entry.startedAt)} · {entry.endedAt ? hours(entry.seconds) : 'running'}
                  {entry.note && ` · ${entry.note}`}
                  {entry.invoiceId && ' · invoiced'}
                  {!entry.invoiceId && (me.isAdmin || entry.staffId === me.id) && (
                    <button
                      className="ml-2 text-red-700 hover:underline"
                      onClick={() => window.confirm('Delete this time entry?') && run(`/time/${entry.id}`, 'DELETE')}
                    >
                      Delete
                    </button>
                  )}
                </li>
              ))}
            </ul>
            {mayWork && (
              <Form
                submit="Log time"
                onSubmit={async (values, form) => {
                  await api(`/tasks/${id}/time`, 'POST', {
                    startedAt: new Date(values.startedAt).toISOString(),
                    endedAt: new Date(values.endedAt).toISOString(),
                    note: values.note,
                    ...(values.staffId && Number(values.staffId) !== me.id ? { staffId: Number(values.staffId) } : {}),
                  });
                  form.reset();
                  await task.reload();
                }}
              >
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label="From">
                    <input className="input" type="datetime-local" name="startedAt" required />
                  </Field>
                  <Field label="To">
                    <input className="input" type="datetime-local" name="endedAt" required />
                  </Field>
                </div>
                <input className="input" name="note" placeholder="Note" aria-label="Time note" />
                {mayEdit && lookups.data && (
                  <Field label="Whose time">
                    <select className="input" name="staffId" defaultValue={me.id}>
                      {lookups.data.staff.map((person) => (
                        <option key={person.id} value={person.id}>
                          {person.name}
                        </option>
                      ))}
                    </select>
                  </Field>
                )}
              </Form>
            )}
          </Panel>

          <Panel title="Checklist">
            {mayWork && <ChecklistTemplates taskPath={`/tasks/${id}`} current={data.checklist.map((item) => item.text)} onAdded={task.reload} />}
            <ul className="space-y-1 text-sm">
              {data.checklist.map((item) => (
                <li key={item.id} className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={item.done}
                    disabled={!mayWork}
                    aria-label={item.text}
                    onChange={(event) => run(`/checklist/${item.id}`, 'PATCH', { done: event.target.checked })}
                  />
                  <span className={`flex-1 ${item.done ? 'text-slate-400 line-through' : ''}`}>{item.text}</span>
                  {mayWork && (
                    <button
                      className="text-indigo-700 hover:underline"
                      onClick={() => {
                        const text = window.prompt('Checklist item', item.text)?.trim();
                        if (text) run(`/checklist/${item.id}`, 'PATCH', { text });
                      }}
                    >
                      Edit
                    </button>
                  )}
                  {mayWork && (
                    <button className="text-red-700 hover:underline" onClick={() => run(`/checklist/${item.id}`, 'DELETE')}>
                      Remove
                    </button>
                  )}
                </li>
              ))}
            </ul>
            {mayWork && (
              <Form
                submit="Add item"
                onSubmit={async (values, form) => {
                  await api(`/tasks/${id}/checklist`, 'POST', { text: values.text });
                  form.reset();
                  await task.reload();
                }}
              >
                <input className="input" name="text" required aria-label="New checklist item" />
              </Form>
            )}
          </Panel>

          <Attachments path={`/tasks/${id}`} />

          <Panel title="Comments">
            <Form
              submit="Comment"
              onSubmit={async (values, form) => {
                await api(`/tasks/${id}/comments`, 'POST', { body: values.body });
                form.reset();
                await task.reload();
              }}
            >
              <textarea className="input" name="body" rows={3} required aria-label="New comment" />
            </Form>
            <ul className="space-y-2 text-sm">
              {data.comments.map((comment) => (
                <li key={comment.id} className="border-t border-slate-100 pt-2">
                  {editing === comment.id ? (
                    <Form
                      submit="Save comment"
                      onSubmit={async (values) => {
                        await api(`/tasks/${id}/comments/${comment.id}`, 'PATCH', { body: values.body });
                        setEditing(null);
                        await task.reload();
                      }}
                    >
                      <textarea className="input" name="body" rows={3} required aria-label="Comment" defaultValue={comment.body} />
                    </Form>
                  ) : (
                    <p className="whitespace-pre-wrap">{comment.body}</p>
                  )}
                  <p className="text-xs text-slate-500">
                    {comment.author ?? 'Someone'} · {when(comment.createdAt)}
                    {(me.isAdmin || comment.createdBy === me.id) && (
                      <button className="ml-2 text-indigo-700 hover:underline" onClick={() => setEditing(editing === comment.id ? null : comment.id)}>
                        {editing === comment.id ? 'Cancel' : 'Edit'}
                      </button>
                    )}
                    {(me.isAdmin || comment.createdBy === me.id) && (
                      <button
                        className="ml-2 text-red-700 hover:underline"
                        onClick={() => window.confirm('Delete this comment?') && run(`/comments/${comment.id}`, 'DELETE')}
                      >
                        Delete
                      </button>
                    )}
                  </p>
                </li>
              ))}
            </ul>
          </Panel>

          <Reminders kind="task" recordId={data.id} />
        </div>
      </div>
    </Page>
  );
}
