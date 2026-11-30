'use client';

// Shared by the task, project and planner screens.
import Link from 'next/link';
import { Pick, PickAll, type usePicked } from '@/components/bulk';
import { Panel, type CustomField, type Named } from '@/components/crm';
import { Reminders } from '@/components/reminders';
import { Field, Form, useCan, useMe } from '@/components/ui';
import { api, useApi } from '@/lib/api';
import { date, today } from '@/lib/format';

export interface WorkLookups {
  staff: Named[];
  projects: Named[];
  customers: Named[];
  fields: CustomField[];
}

export interface TaskRow {
  id: number;
  title: string;
  status: string;
  priority: number;
  startDate: string | null;
  dueDate: string | null;
  projectId: number | null;
  project: string | null;
  milestoneId: number | null;
  assignees: Named[];
  checklistTotal: number;
  checklistDone: number;
}

export const TASK_STATUS: Record<string, string> = {
  not_started: 'Not started',
  in_progress: 'In progress',
  testing: 'Testing',
  feedback: 'Awaiting feedback',
  complete: 'Complete',
};
export const PROJECT_STATUS: Record<string, string> = {
  not_started: 'Not started',
  in_progress: 'In progress',
  on_hold: 'On hold',
  finished: 'Finished',
  cancelled: 'Cancelled',
};
export const PRIORITY: Record<number, string> = { 1: 'Low', 2: 'Medium', 3: 'High', 4: 'Urgent' };

export { today };
export const hours = (seconds: number) => `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;

export function Options({ values }: { values: Record<string | number, string> }) {
  return Object.entries(values).map(([value, label]) => (
    <option key={value} value={value}>
      {label}
    </option>
  ));
}

export function People({ name, label, staff, chosen }: { name: string; label: string; staff: Named[]; chosen: number[] }) {
  return (
    <fieldset className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
      <legend className="mb-1 font-medium">{label}</legend>
      {staff.map((person) => (
        <label key={person.id} className="flex items-center gap-1">
          <input type="checkbox" name={name} value={person.id} defaultChecked={chosen.includes(person.id)} />
          {person.name}
        </label>
      ))}
    </fieldset>
  );
}

type Picked = ReturnType<typeof usePicked>;

export function TaskTable({ tasks, showProject = true, picked }: { tasks: TaskRow[]; showProject?: boolean; picked?: Picked }) {
  return (
    <div className="overflow-x-auto">
      <table className="table">
        <thead>
          <tr>
            {picked && (
              <th>
                <PickAll picked={picked} ids={tasks.map((task) => task.id)} />
              </th>
            )}
            <th>Task</th>
            {showProject && <th>Project</th>}
            <th>Status</th>
            <th>Priority</th>
            <th>Due</th>
            <th>Assigned to</th>
          </tr>
        </thead>
        <tbody>
          {tasks.map((task) => (
            <tr key={task.id}>
              {picked && (
                <td>
                  <Pick picked={picked} id={task.id} label={task.title} />
                </td>
              )}
              <td>
                <Link className="text-indigo-700 hover:underline" href={`/tasks/${task.id}`}>
                  {task.title}
                </Link>
                {task.checklistTotal > 0 && (
                  <span className="ml-2 text-xs text-slate-500">
                    {task.checklistDone}/{task.checklistTotal}
                  </span>
                )}
              </td>
              {showProject && <td>{task.project ?? '—'}</td>}
              <td>{TASK_STATUS[task.status]}</td>
              <td>{PRIORITY[task.priority]}</td>
              <td className={task.dueDate && task.dueDate < today() && task.status !== 'complete' ? 'font-medium text-red-700' : ''}>
                {date(task.dueDate) || '—'}
              </td>
              <td>{task.assignees.map((person) => person.name).join(', ') || '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {tasks.length === 0 && <p className="pt-3 text-sm text-slate-500">No tasks.</p>}
    </div>
  );
}

export function QuickTask({ link, onAdded }: { link: object; onAdded: () => void }) {
  return (
    <Form
      submit="Add task"
      onSubmit={async (values, form) => {
        await api('/tasks', 'POST', { title: values.title, dueDate: values.dueDate || null, ...link });
        form.reset();
        onAdded();
      }}
    >
      <div className="grid gap-3 sm:grid-cols-[1fr_auto]">
        <Field label="New task">
          <input className="input" name="title" required />
        </Field>
        <Field label="Due">
          <input className="input" name="dueDate" type="date" />
        </Field>
      </div>
    </Form>
  );
}

function TaskList({ filter, link }: { filter: string; link: object }) {
  const can = useCan();
  const list = useApi<{ items: TaskRow[] }>(`/tasks?status=all&${filter}`);
  return (
    <>
      <TaskTable tasks={list.data?.items ?? []} />
      {can('tasks', 'create') && <QuickTask link={link} onAdded={list.reload} />}
    </>
  );
}

export function ReminderForm({ link, staff, onAdded }: { link?: object; staff?: Named[]; onAdded?: () => void }) {
  const { me } = useMe();
  return (
    <Form
      submit="Set reminder"
      done="Reminder set."
      onSubmit={async (values, form) => {
        await api('/planner/reminders', 'POST', {
          text: values.text,
          remindAt: new Date(values.remindAt).toISOString(),
          ...(values.staffId ? { staffId: Number(values.staffId) } : {}),
          ...link,
        });
        form.reset();
        onAdded?.();
      }}
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Remind about">
          <input className="input" name="text" required />
        </Field>
        <Field label="When">
          <input className="input" name="remindAt" type="datetime-local" required />
        </Field>
        {staff && staff.length > 0 && (
          <Field label="Who">
            <select className="input" name="staffId" defaultValue={me.id}>
              {staff.map((person) => (
                <option key={person.id} value={person.id}>
                  {person.name}
                </option>
              ))}
            </select>
          </Field>
        )}
      </div>
    </Form>
  );
}

/** Tasks and reminders for a lead or customer page. */
export function RelatedWork({ kind, recordId }: { kind: 'lead' | 'customer'; recordId: number }) {
  const can = useCan();
  const link = { [`${kind}Id`]: recordId };
  return (
    <>
      {(can('tasks', 'view') || can('tasks', 'view_own')) && (
        <Panel title="Tasks">
          <TaskList filter={`${kind}=${recordId}`} link={link} />
        </Panel>
      )}
      <Reminders kind={kind} recordId={recordId} />
    </>
  );
}
