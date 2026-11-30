'use client';

import Link from 'next/link';
import { useState } from 'react';
import { Panel } from '@/components/crm';
import { Alert, Form, Page, when } from '@/components/ui';
import { ReminderForm, type WorkLookups } from '@/components/work';
import { api, useApi } from '@/lib/api';

interface Todo {
  id: number;
  text: string;
  done: boolean;
}
interface Reminder {
  id: number;
  text: string;
  remindAt: string;
  due: boolean;
  href: string;
}

const linkFor = (item: Reminder) => (item.href === '/planner' ? null : item.href);

export default function PlannerPage() {
  const todos = useApi<Todo[]>('/planner/todos');
  const reminders = useApi<Reminder[]>('/planner/reminders');
  const lookups = useApi<WorkLookups>('/planner/lookups');
  const [error, setError] = useState('');

  /** Moves a to-do one place up among those in the same state. */
  const raise = (todo: Todo) => {
    const ids = (todos.data ?? []).map((item) => item.id);
    const at = ids.indexOf(todo.id);
    if (at < 1) return;
    [ids[at - 1], ids[at]] = [ids[at], ids[at - 1]];
    return run('/todos/order', 'POST', { ids });
  };

  const run = async (path: string, method: string, body?: object) => {
    setError('');
    await api(`/planner${path}`, method, body).catch((reason: Error) => setError(reason.message));
    await Promise.all([todos.reload(), reminders.reload()]);
  };

  return (
    <Page title="To-dos & reminders">
      <Alert>{todos.error || reminders.error || error}</Alert>
      <div className="grid items-start gap-4 lg:grid-cols-2">
        <Panel title="My to-dos">
          <Form
            submit="Add to-do"
            onSubmit={async (values, form) => {
              await api('/planner/todos', 'POST', { text: values.text });
              form.reset();
              await todos.reload();
            }}
          >
            <input className="input" name="text" required aria-label="New to-do" />
          </Form>
          <ul className="space-y-1 text-sm">
            {todos.data?.map((todo) => (
              <li key={todo.id} className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={todo.done}
                  aria-label={todo.text}
                  onChange={(event) => run(`/todos/${todo.id}`, 'PATCH', { done: event.target.checked })}
                />
                <span className={`flex-1 ${todo.done ? 'text-slate-400 line-through' : ''}`}>{todo.text}</span>
                <button className="text-indigo-700" aria-label={`Move ${todo.text} up`} onClick={() => raise(todo)}>
                  ↑
                </button>
                <button
                  className="text-indigo-700 hover:underline"
                  onClick={() => {
                    const next = window.prompt('To-do', todo.text)?.trim();
                    if (next) run(`/todos/${todo.id}`, 'PATCH', { text: next });
                  }}
                >
                  Edit
                </button>
                <button className="text-red-700 hover:underline" onClick={() => run(`/todos/${todo.id}`, 'DELETE')}>
                  Remove
                </button>
              </li>
            ))}
          </ul>
        </Panel>

        <Panel title="My reminders">
          <p className="text-xs text-slate-500">Due reminders show on your dashboard. Email delivery comes later.</p>
          <ReminderForm staff={lookups.data?.staff} onAdded={reminders.reload} />
          <ul className="space-y-1 text-sm">
            {reminders.data?.map((item) => (
              <li key={item.id} className="flex items-center gap-2">
                <span className={`flex-1 ${item.due ? 'font-medium text-red-700' : ''}`}>
                  {item.text} <span className="text-xs text-slate-500">{when(item.remindAt)}</span>
                  {linkFor(item) && (
                    <Link className="ml-2 text-xs text-indigo-700 hover:underline" href={linkFor(item)!}>
                      Open
                    </Link>
                  )}
                </span>
                <button className="text-indigo-700 hover:underline" onClick={() => run(`/reminders/${item.id}/dismiss`, 'POST')}>
                  Dismiss
                </button>
              </li>
            ))}
          </ul>
        </Panel>
      </div>
    </Page>
  );
}
