'use client';

import { SavedFilters } from '@/components/saved-filters';
import Link from 'next/link';
import { useState } from 'react';
import { BulkBar, usePicked } from '@/components/bulk';
import { Pager, Panel, useSort } from '@/components/crm';
import { NewTask } from '@/components/task-form';
import { Alert, Page, useCan } from '@/components/ui';
import { Options, PRIORITY, TASK_STATUS, TaskTable, type TaskRow, type WorkLookups } from '@/components/work';
import { api, useApi } from '@/lib/api';
import { date } from '@/lib/format';

function Board({ query }: { query: string }) {
  const list = useApi<{ total: number; items: TaskRow[] }>(`/tasks?status=all&${query}`);
  const [error, setError] = useState('');

  const move = async (taskId: number, status: string) => {
    setError('');
    await api(`/tasks/${taskId}`, 'PATCH', { status }).catch((reason: Error) => setError(reason.message));
    await list.reload();
  };

  return (
    <>
      <Alert>{list.error || error}</Alert>
      {(list.data?.total ?? 0) > 50 && <p className="text-sm text-slate-500">The board shows 50 tasks. Filter or use the list for the rest.</p>}
      <div className="flex gap-3 overflow-x-auto pb-3">
        {Object.entries(TASK_STATUS).map(([status, label]) => {
          const cards = list.data?.items.filter((task) => task.status === status) ?? [];
          return (
            <section
              key={status}
              aria-label={label}
              className="w-60 shrink-0 rounded-lg border border-slate-200 bg-slate-100 p-2"
              onDragOver={(event) => event.preventDefault()}
              onDrop={(event) => {
                event.preventDefault();
                const taskId = Number(event.dataTransfer.getData('text/plain'));
                if (taskId && !cards.some((task) => task.id === taskId)) move(taskId, status);
              }}
            >
              <h2 className="mb-2 text-sm font-semibold">
                {label} <span className="font-normal text-slate-500">({cards.length})</span>
              </h2>
              <ul className="space-y-2">
                {cards.map((task) => (
                  <li
                    key={task.id}
                    draggable
                    onDragStart={(event) => event.dataTransfer.setData('text/plain', String(task.id))}
                    className="rounded-md border border-slate-200 bg-white p-2 text-sm"
                  >
                    <Link className="font-medium text-indigo-700 hover:underline" href={`/tasks/${task.id}`}>
                      {task.title}
                    </Link>
                    <p className="text-xs text-slate-500">{[PRIORITY[task.priority], date(task.dueDate)].filter(Boolean).join(' · ')}</p>
                    {/* The same move without dragging. */}
                    <select
                      className="mt-1 w-full rounded border border-slate-200 text-xs"
                      aria-label={`Move ${task.title} to`}
                      value={status}
                      onChange={(event) => move(task.id, event.target.value)}
                    >
                      <Options values={TASK_STATUS} />
                    </select>
                  </li>
                ))}
              </ul>
            </section>
          );
        })}
      </div>
    </>
  );
}

export default function TasksPage() {
  const can = useCan();
  const [view, setView] = useState<'list' | 'board'>('list');
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('open');
  const [assigned, setAssigned] = useState('');
  const [more, setMore] = useState({ priority: '', due: '', project: '' });
  const [page, setPage] = useState(1);
  const [adding, setAdding] = useState(false);
  const sort = useSort(() => setPage(1));
  const query = new URLSearchParams({
    ...(search ? { search } : {}),
    // "Nobody" is a filter of its own, not a person.
    ...(assigned === 'none' ? { unassigned: 'true' } : assigned ? { assigned } : {}),
    ...Object.fromEntries(Object.entries(more).filter(([, value]) => value)),
  }).toString();
  const list = useApi<{ total: number; items: TaskRow[] }>(`/tasks?${query}&status=${status}&page=${page}${sort.query}`);
  const lookups = useApi<WorkLookups>('/planner/lookups');
  const picked = usePicked(`${query}&${status}&${page}${sort.query}`);
  const filter = (key: keyof typeof more, value: string) => {
    setMore({ ...more, [key]: value });
    setPage(1);
  };

  return (
    <Page
      title="Tasks"
      action={
        <div className="flex flex-wrap gap-2">
          <a className="btn-light" href={`/api/tasks/export?${query}&status=${status}${sort.query}`}>
            Export CSV
          </a>
          <button className="btn-light" onClick={() => setView(view === 'list' ? 'board' : 'list')}>
            {view === 'list' ? 'Board view' : 'List view'}
          </button>
          {can('tasks', 'create') && (
            <button className="btn" onClick={() => setAdding(true)}>
              Add task
            </button>
          )}
        </div>
      }
    >
      <Alert>{list.error}</Alert>
      {adding && lookups.data && (
        <Panel title="New task" onClose={() => setAdding(false)}>
          <NewTask lookups={lookups.data} onAdded={list.reload} />
        </Panel>
      )}
      <div className="flex flex-wrap gap-2">
        <input
          className="input max-w-xs"
          placeholder="Search tasks"
          aria-label="Search tasks"
          value={search}
          onChange={(event) => {
            setSearch(event.target.value);
            setPage(1);
          }}
        />
        <select
          className="input w-auto"
          aria-label="Assigned to"
          value={assigned}
          onChange={(event) => {
            setAssigned(event.target.value);
            setPage(1);
          }}
        >
          <option value="">Anyone</option>
          <option value="none">Nobody</option>
          {lookups.data?.staff.map((person) => (
            <option key={person.id} value={person.id}>
              {person.name}
            </option>
          ))}
        </select>
        {view === 'list' && (
          <select
            className="input w-auto"
            aria-label="Status"
            value={status}
            onChange={(event) => {
              setStatus(event.target.value);
              setPage(1);
            }}
          >
            <option value="open">Open</option>
            <Options values={TASK_STATUS} />
            <option value="all">All</option>
          </select>
        )}
        <select className="input w-auto" aria-label="Priority" value={more.priority} onChange={(event) => filter('priority', event.target.value)}>
          <option value="">Any priority</option>
          <Options values={PRIORITY} />
        </select>
        <select className="input w-auto" aria-label="Due" value={more.due} onChange={(event) => filter('due', event.target.value)}>
          <option value="">Any due date</option>
          <option value="overdue">Overdue</option>
          <option value="today">Due today</option>
        </select>
        <select className="input w-auto" aria-label="Project" value={more.project} onChange={(event) => filter('project', event.target.value)}>
          <option value="">All projects</option>
          {lookups.data?.projects.map((project) => (
            <option key={project.id} value={project.id}>
              {project.name}
            </option>
          ))}
        </select>
        <select className="input w-auto" aria-label="Sort by" value={sort.by ?? ''} onChange={(event) => sort.toggle(event.target.value || 'due')}>
          <option value="">Sort: due date</option>
          <option value="title">Sort: title</option>
          <option value="priority">Sort: priority</option>
          <option value="status">Sort: status</option>
          <option value="project">Sort: project</option>
          <option value="added">Sort: date added</option>
        </select>
        {sort.by && (
          <button className="btn-light" onClick={() => sort.toggle(sort.by!)}>
            {sort.dir === 'asc' ? 'Ascending ↑' : 'Descending ↓'}
          </button>
        )}
      </div>
      <SavedFilters
        page="tasks"
        current={{ search, status, assigned, ...more }}
        onUse={(saved) => {
          setSearch(saved.search ?? '');
          setStatus(saved.status ?? 'open');
          setAssigned(saved.assigned ?? '');
          setMore({ priority: saved.priority ?? '', due: saved.due ?? '', project: saved.project ?? '' });
          setPage(1);
        }}
      />
      {view === 'board' ? (
        <Board key={`${query}-${list.data?.total}`} query={query} />
      ) : (
        <div className="card">
          <BulkBar
            picked={picked}
            path="/bulk/tasks"
            onDone={list.reload}
            choices={[
              ...(can('tasks', 'edit')
                ? [
                    {
                      label: 'Set status',
                      body: (value: string) => ({ action: 'status', status: value }),
                      options: Object.entries(TASK_STATUS).map(([id, name]) => ({ id, name })),
                    },
                    {
                      label: 'Add assignee',
                      body: (value: string) => ({ action: 'assign', staffId: Number(value) }),
                      options: lookups.data?.staff ?? [],
                    },
                    {
                      label: 'Set priority',
                      body: (value: string) => ({ action: 'priority', priority: Number(value) }),
                      options: Object.entries(PRIORITY).map(([id, name]) => ({ id, name })),
                    },
                  ]
                : []),
              ...(can('tasks', 'delete') ? [{ label: 'Delete', body: () => ({ action: 'delete' }), confirm: 'Delete the chosen tasks? This cannot be undone.' }] : []),
            ]}
          />
          <TaskTable tasks={list.data?.items ?? []} picked={can('tasks', 'edit') || can('tasks', 'delete') ? picked : undefined} />
          <Pager page={page} total={list.data?.total ?? 0} onPage={setPage} />
        </div>
      )}
    </Page>
  );
}
