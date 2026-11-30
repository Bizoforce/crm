'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { CustomInputs, DeleteRecord, Notes, Panel, readCustom, type Custom, type Named, type Note } from '@/components/crm';
import { Alert, Field, Form, Page, useCan, useMe, when } from '@/components/ui';
import { hours, Options, People, PROJECT_STATUS, QuickTask, TaskTable, today, type TaskRow, type WorkLookups } from '@/components/work';
import { api, useApi } from '@/lib/api';
import { date } from '@/lib/format';
import { Attachments } from '@/components/attachments';

interface Detail {
  id: number;
  name: string;
  description: string;
  status: string;
  startDate: string | null;
  deadline: string | null;
  customerId: number | null;
  customer: string | null;
  taskTotal: number;
  taskDone: number;
  seconds: number;
  members: Named[];
  billing?: Billing;
  portalVisible: boolean;
  custom: Custom;
  notes: Note[];
  milestones: { id: number; name: string; dueDate: string | null }[];
  discussions: {
    id: number;
    subject: string;
    body: string;
    createdAt: string;
    createdBy: number | null;
    author: string | null;
    comments: { id: number; body: string; createdAt: string; author: string | null }[];
  }[];
}

interface Billing {
  billingType: 'none' | 'fixed' | 'project_hours' | 'task_hours';
  billingRate: string;
  currencyId: number | null;
  unbilledSeconds: number;
}

function BillingPanel({ project, billing, onSaved }: { project: Detail; billing: Billing; onSaved: () => Promise<void> }) {
  const can = useCan();
  const finance = useApi<{ currencies: { id: number; code: string }[] }>('/finance/lookups');
  const [type, setType] = useState(billing.billingType);
  const [error, setError] = useState('');
  return (
    <Panel title="Billing">
      <Form
        submit="Save billing"
        done="Saved."
        onSubmit={async (values) => {
          await api(`/projects/${project.id}`, 'PATCH', {
            billingType: type,
            billingRate: values.billingRate || '0',
            currencyId: values.currencyId ? Number(values.currencyId) : null,
          });
          await onSaved();
        }}
      >
        <fieldset disabled={!can('projects', 'edit')} className="grid gap-3 sm:grid-cols-3">
          <Field label="Billed by">
            <select className="input" value={type} onChange={(event) => setType(event.target.value as Billing['billingType'])}>
              <option value="none">Not billed</option>
              <option value="fixed">Fixed price</option>
              <option value="project_hours">Hours, one rate</option>
              <option value="task_hours">Hours, rate per task</option>
            </select>
          </Field>
          {(type === 'fixed' || type === 'project_hours') && (
            <Field label={type === 'fixed' ? 'Price' : 'Rate per hour'}>
              <input className="input" name="billingRate" inputMode="decimal" defaultValue={billing.billingRate} />
            </Field>
          )}
          {type !== 'none' && finance.data && (
            <Field label="Currency">
              <select className="input" name="currencyId" defaultValue={billing.currencyId ?? finance.data.currencies[0]?.id}>
                {finance.data.currencies.map((currency) => (
                  <option key={currency.id} value={currency.id}>
                    {currency.code}
                  </option>
                ))}
              </select>
            </Field>
          )}
        </fieldset>
      </Form>
      {billing.billingType !== 'none' && (
        <>
          {billing.billingType !== 'fixed' && <p className="text-sm">Unbilled time: {hours(billing.unbilledSeconds)}</p>}
          <Alert>{error}</Alert>
          {can('invoices', 'create') && (
            <button
              className="btn-light"
              onClick={async () => {
                if (!window.confirm('Create a draft invoice from this project?')) return;
                setError('');
                try {
                  const result = await api<{ invoiceId: number }>(`/projects/${project.id}/invoice`, 'POST', {});
                  window.location.assign(`/sales/invoices/${result.invoiceId}`);
                } catch (reason) {
                  setError((reason as Error).message);
                }
              }}
            >
              Create invoice
            </button>
          )}
          <p className="text-xs text-slate-500">Includes this project’s billable expenses that are not yet invoiced.</p>
        </>
      )}
    </Panel>
  );
}

function Activity({ projectId }: { projectId: number }) {
  const list = useApi<{ at: string; text: string; who: string | null }[]>(`/projects/${projectId}/activity`);
  return (
    <Panel title="Recent activity">
      <ul className="max-h-64 space-y-1 overflow-y-auto text-sm">
        {list.data?.map((item, index) => (
          <li key={index}>
            {item.text}
            <span className="ml-2 text-xs text-slate-500">
              {item.who} {when(item.at)}
            </span>
          </li>
        ))}
      </ul>
      {list.data?.length === 0 && <p className="text-sm text-slate-500">Nothing yet.</p>}
    </Panel>
  );
}

interface Overview {
  tickets: { id: number; subject: string; status: string }[] | null;
  expenses: { id: number; amount: string; currency: string; spentOn: string; category: string; vendor: string; billable: boolean; invoiced: boolean }[] | null;
  invoices: { id: number; number: string; status: string; issueDate: string; total: string; currency: string }[] | null;
  time: { staffId: number; person: string; seconds: number }[] | null;
}

/** Tabs for what hangs off the project. Only the ones this person may see are offered. */
function ProjectRecords({ projectId }: { projectId: number }) {
  const { me } = useMe();
  const data = useApi<Overview>(`/projects/${projectId}/overview`);
  const [tab, setTab] = useState('');
  const hidden = (me.company.hiddenMenu ?? '').split(',');
  const tabs = (
    [
      ['tickets', 'Tickets', '/tickets'],
      ['expenses', 'Expenses', '/expenses'],
      ['invoices', 'Invoices', '/sales/invoices'],
      ['time', 'Time per person', ''],
    ] as const
  ).filter(([key, , href]) => data.data?.[key] && !hidden.includes(href));
  if (tabs.length === 0) return <Alert>{data.error}</Alert>;
  const current = tabs.find(([key]) => key === tab)?.[0] ?? tabs[0][0];
  const row = (key: number, children: React.ReactNode) => <li key={key}>{children}</li>;
  const link = (href: string, label: string) => (
    <Link className="text-indigo-700 hover:underline" href={href}>
      {label}
    </Link>
  );
  const lines: Record<string, React.ReactNode[]> = {
    tickets: (data.data!.tickets ?? []).map((t) => row(t.id, <>{link(`/tickets/${t.id}`, `#${t.id} ${t.subject}`)} · {t.status}</>)),
    expenses: (data.data!.expenses ?? []).map((e) =>
      row(
        e.id,
        <>
          {date(e.spentOn)} · {e.currency} {e.amount} · {e.category} {e.vendor}
          {e.billable && (e.invoiced ? ' · invoiced' : ' · billable')}
        </>,
      ),
    ),
    invoices: (data.data!.invoices ?? []).map((d) =>
      row(
        d.id,
        <>
          {link(`/sales/invoices/${d.id}`, d.number)} · {date(d.issueDate)} · {d.currency} {d.total} · {d.status}
        </>,
      ),
    ),
    time: (data.data!.time ?? []).map((t) => row(t.staffId, <>{t.person}: {hours(t.seconds)}</>)),
  };
  return (
    <section className="card space-y-3">
      <div role="tablist" className="flex flex-wrap gap-1">
        {tabs.map(([key, label]) => (
          <button key={key} role="tab" aria-selected={key === current} className={key === current ? 'btn' : 'btn-light'} onClick={() => setTab(key)}>
            {label} ({data.data![key]!.length})
          </button>
        ))}
      </div>
      <ul className="space-y-1 text-sm">{lines[current]}</ul>
      {lines[current].length === 0 && <p className="text-sm text-slate-500">None.</p>}
    </section>
  );
}

const day = (value: string) => Date.parse(value) / 86_400_000;

/** A bar per dated task, with milestone dates marked. */
function Gantt({ project, tasks }: { project: Detail; tasks: TaskRow[] }) {
  const bars = tasks.filter((task) => task.startDate || task.dueDate);
  const dates = [
    ...bars.flatMap((task) => [task.startDate, task.dueDate]),
    ...project.milestones.map((m) => m.dueDate),
    project.startDate,
    project.deadline,
  ].filter(Boolean) as string[];
  if (bars.length === 0) return <p className="text-sm text-slate-500">Give tasks a start or due date to see them here.</p>;

  const first = Math.min(...dates.map(day));
  const span = Math.max(...dates.map(day)) - first + 1;
  const left = (value: string) => `${((day(value) - first) / span) * 100}%`;
  const width = (from: string, to: string) => `${((day(to) - day(from) + 1) / span) * 100}%`;
  const label = (value: number) => new Date(value * 86_400_000).toISOString().slice(0, 10);

  return (
    <div className="space-y-1 text-xs">
      <div className="flex justify-between pl-40 text-slate-500">
        <span>{date(label(first))}</span>
        <span>{date(label(first + span - 1))}</span>
      </div>
      {bars.map((task) => {
        const from = task.startDate ?? task.dueDate!;
        const to = task.dueDate ?? task.startDate!;
        const late = task.status !== 'complete' && to < today();
        return (
          <div key={task.id} className="flex items-center gap-2">
            <Link className="w-38 shrink-0 truncate text-indigo-700 hover:underline" href={`/tasks/${task.id}`}>
              {task.title}
            </Link>
            <div className="relative h-4 flex-1 rounded bg-slate-100">
              <div
                title={`${date(from)} to ${date(to)}`}
                className={`absolute inset-y-0 rounded ${task.status === 'complete' ? 'bg-green-500' : late ? 'bg-red-500' : 'bg-indigo-500'}`}
                style={{ left: left(from), width: width(from, to) }}
              />
            </div>
          </div>
        );
      })}
      {project.milestones
        .filter((milestone) => milestone.dueDate)
        .map((milestone) => (
          <div key={milestone.id} className="flex items-center gap-2">
            <span className="w-38 shrink-0 truncate font-medium">◆ {milestone.name}</span>
            <div className="relative h-4 flex-1">
              <span className="absolute text-amber-600" style={{ left: left(milestone.dueDate!) }} title={date(milestone.dueDate)}>
                ◆
              </span>
            </div>
          </div>
        ))}
      <p className="text-slate-500">Blue: planned · Green: complete · Red: past due</p>
    </div>
  );
}

export default function ProjectPage() {
  const { id } = useParams<{ id: string }>();
  const { me } = useMe();
  const can = useCan();
  const project = useApi<Detail>(`/projects/${id}`);
  const tasks = useApi<{ total: number; items: TaskRow[] }>(`/tasks?status=all&project=${id}`);
  const lookups = useApi<WorkLookups>('/planner/lookups');
  const [error, setError] = useState('');
  const [editing, setEditing] = useState<number | null>(null);
  const data = project.data;
  const mayEdit = can('projects', 'edit');

  const run = async (path: string, method: string, body?: object) => {
    setError('');
    await api(`/projects/${id}${path}`, method, body).catch((reason: Error) => setError(reason.message));
    await project.reload();
  };
  const post = async (path: string, body: object, form: HTMLFormElement) => {
    await api(`/projects/${id}${path}`, 'POST', body);
    form.reset();
    await project.reload();
  };

  if (!data) {
    return (
      <Page title="Project">
        <Alert>{project.error}</Alert>
      </Page>
    );
  }

  return (
    <Page
      title={data.name}
      action={
        <div className="flex gap-2">
          {can('projects', 'create') && (
            <button
              className="btn-light"
              onClick={async () => {
                const name = window.prompt('Name of the copy (settings, milestones, tasks and checklists are copied)', `${data.name} (copy)`)?.trim();
                if (!name) return;
                setError('');
                try {
                  const copy = await api<{ id: number }>(`/projects/${id}/copy`, 'POST', { name });
                  window.location.assign(`/projects/${copy.id}`);
                } catch (reason) {
                  setError((reason as Error).message);
                }
              }}
            >
              Copy project
            </button>
          )}
          <Link className="btn-light" href="/projects">
            Back to projects
          </Link>
        </div>
      }
    >
      <Alert>{project.error || error}</Alert>
      <p className="text-sm text-slate-500">
        {data.taskDone} of {data.taskTotal} tasks complete · {hours(data.seconds)} logged
        {data.customerId && (
          <Link className="ml-3 text-indigo-700 hover:underline" href={`/customers/${data.customerId}`}>
            {data.customer}
          </Link>
        )}
      </p>

      <Panel title="Tasks">
        <TaskTable tasks={tasks.data?.items ?? []} showProject={false} />
        {(tasks.data?.total ?? 0) > 50 && <p className="text-xs text-slate-500">Showing the first 50 tasks.</p>}
        {can('tasks', 'create') && (
          <QuickTask
            link={{ projectId: data.id }}
            onAdded={() => {
              tasks.reload();
              project.reload();
            }}
          />
        )}
      </Panel>
      <Panel title="Timeline">
        <Gantt project={data} tasks={tasks.data?.items ?? []} />
      </Panel>
      <ProjectRecords projectId={data.id} />

      <div className="grid items-start gap-4 xl:grid-cols-2">
        <div className="space-y-4">
          <Panel title="Details">
            {lookups.data && (
              <Form
                submit="Save project"
                done="Saved."
                onSubmit={async (values, form) => {
                  await api(`/projects/${id}`, 'PATCH', {
                    name: values.name,
                    description: values.description,
                    status: values.status,
                    startDate: values.startDate || null,
                    deadline: values.deadline || null,
                    customerId: values.customerId ? Number(values.customerId) : null,
                    memberIds: new FormData(form).getAll('memberIds').map(Number),
                    custom: readCustom(lookups.data!, 'project', form),
                    portalVisible: new FormData(form).has('portalVisible'),
                  });
                  await project.reload();
                }}
              >
                <fieldset disabled={!mayEdit} className="space-y-3">
                  <Field label="Name">
                    <input className="input" name="name" required defaultValue={data.name} />
                  </Field>
                  <Field label="Description">
                    <textarea className="input" name="description" rows={3} defaultValue={data.description} />
                  </Field>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <Field label="Status">
                      <select className="input" name="status" defaultValue={data.status}>
                        <Options values={PROJECT_STATUS} />
                      </select>
                    </Field>
                    <Field label="Customer">
                      <select className="input" name="customerId" defaultValue={data.customerId ?? ''}>
                        <option value="">None</option>
                        {data.customerId && !lookups.data.customers.some((c) => c.id === data.customerId) && (
                          <option value={data.customerId}>{data.customer}</option>
                        )}
                        {lookups.data.customers.map((customer) => (
                          <option key={customer.id} value={customer.id}>
                            {customer.name}
                          </option>
                        ))}
                      </select>
                    </Field>
                    <Field label="Start">
                      <input className="input" type="date" name="startDate" defaultValue={data.startDate ?? ''} />
                    </Field>
                    <Field label="Deadline">
                      <input className="input" type="date" name="deadline" defaultValue={data.deadline ?? ''} />
                    </Field>
                  </div>
                  <label className="flex items-center gap-2 text-sm">
                    <input type="checkbox" name="portalVisible" defaultChecked={data.portalVisible} /> Show to the customer in their portal
                  </label>
                  <CustomInputs lookups={lookups.data} entity="project" values={data.custom} />
                  <People name="memberIds" label="Members" staff={lookups.data.staff} chosen={data.members.map((m) => m.id)} />
                </fieldset>
              </Form>
            )}
          </Panel>

          {data.billing && <BillingPanel key={JSON.stringify(data.billing)} project={data} billing={data.billing} onSaved={() => project.reload()} />}

          <Panel title="Milestones">
            <ul className="space-y-1 text-sm">
              {data.milestones.map((milestone) => (
                <li key={milestone.id} className="flex gap-3">
                  {editing === milestone.id ? (
                    <div className="flex-1">
                      <Form
                        submit="Save milestone"
                        onSubmit={async (values) => {
                          await api(`/projects/${id}/milestones/${milestone.id}`, 'PATCH', { name: values.name, dueDate: values.dueDate || null });
                          setEditing(null);
                          await project.reload();
                        }}
                      >
                        <div className="flex gap-2">
                          <input className="input" name="name" required aria-label="Milestone name" defaultValue={milestone.name} />
                          <input className="input w-auto" type="date" name="dueDate" aria-label="Milestone date" defaultValue={milestone.dueDate ?? ''} />
                        </div>
                      </Form>
                    </div>
                  ) : (
                    <>
                      <span className="flex-1">{milestone.name}</span>
                      <span className="text-slate-500">{date(milestone.dueDate) || 'No date'}</span>
                    </>
                  )}
                  {mayEdit && (
                    <button className="text-indigo-700 hover:underline" onClick={() => setEditing(editing === milestone.id ? null : milestone.id)}>
                      {editing === milestone.id ? 'Cancel' : 'Edit'}
                    </button>
                  )}
                  {mayEdit && (
                    <button
                      className="text-red-700 hover:underline"
                      onClick={() => window.confirm(`Delete milestone "${milestone.name}"?`) && run(`/milestones/${milestone.id}`, 'DELETE')}
                    >
                      Delete
                    </button>
                  )}
                </li>
              ))}
            </ul>
            {mayEdit && (
              <Form
                submit="Add milestone"
                onSubmit={(values, form) => post('/milestones', { name: values.name, dueDate: values.dueDate || null }, form)}
              >
                <div className="flex gap-2">
                  <input className="input" name="name" required placeholder="Name" aria-label="Milestone name" />
                  <input className="input w-auto" type="date" name="dueDate" aria-label="Milestone date" />
                </div>
              </Form>
            )}
          </Panel>
          <Activity projectId={data.id} />
          <Notes path={`/projects/${id}`} notes={data.notes} onChange={project.reload} />
          <Attachments path={`/projects/${id}`} />
          <DeleteRecord label={data.name} feature="projects" path={`/projects/${id}`} back="/projects" />
          {can('projects', 'delete') && <p className="text-xs text-slate-500">Deleting a project also deletes its tasks and time entries.</p>}
        </div>

        <Panel title="Discussions">
          <Form submit="Start discussion" onSubmit={(values, form) => post('/discussions', { subject: values.subject, body: values.body }, form)}>
            <input className="input" name="subject" required placeholder="Subject" aria-label="Subject" />
            <textarea className="input" name="body" rows={2} aria-label="Message" />
          </Form>
          {data.discussions.map((discussion) => (
            <div key={discussion.id} className="space-y-2 border-t border-slate-200 pt-3 text-sm">
              <p className="font-medium">{discussion.subject}</p>
              <p className="whitespace-pre-wrap">{discussion.body}</p>
              <p className="text-xs text-slate-500">
                {discussion.author ?? 'Someone'} · {when(discussion.createdAt)}
                {(me.isAdmin || discussion.createdBy === me.id) && (
                  <button
                    className="ml-2 text-red-700 hover:underline"
                    onClick={() => window.confirm('Delete this discussion?') && run(`/discussions/${discussion.id}`, 'DELETE')}
                  >
                    Delete
                  </button>
                )}
              </p>
              <ul className="space-y-1 border-l-2 border-slate-200 pl-3">
                {discussion.comments.map((comment) => (
                  <li key={comment.id}>
                    {comment.body}
                    <span className="ml-2 text-xs text-slate-500">{comment.author ?? 'Someone'}</span>
                  </li>
                ))}
              </ul>
              <Form submit="Reply" onSubmit={(values, form) => post(`/discussions/${discussion.id}/comments`, { body: values.body }, form)}>
                <input className="input" name="body" required aria-label={`Reply to ${discussion.subject}`} />
              </Form>
            </div>
          ))}
        </Panel>
      </div>
    </Page>
  );
}
