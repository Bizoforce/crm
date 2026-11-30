'use client';

// Reminders about one record: what is already set, and adding, changing or removing them.
import { useState } from 'react';
import { Panel, type Named } from '@/components/crm';
import { Alert, Field, Form, useMe, when } from '@/components/ui';
import { api, useApi } from '@/lib/api';

interface Reminder {
  id: number;
  text: string;
  remindAt: string;
  staffId: number;
  person: string | null;
  done: boolean;
  due: boolean;
}

/** The value a datetime-local box expects, in the viewer's own time. */
const local = (value: string) => {
  const moment = new Date(value);
  return new Date(moment.getTime() - moment.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
};

export function Reminders({ kind, recordId }: { kind: 'task' | 'lead' | 'customer' | 'document' | 'expense' | 'contract'; recordId: number }) {
  const { me } = useMe();
  const list = useApi<Reminder[]>(`/reminders?${kind}Id=${recordId}`);
  const staff = useApi<Named[]>('/reminders/staff').data ?? [];
  const [editing, setEditing] = useState<Reminder | null>(null);
  const [error, setError] = useState('');

  return (
    <Panel title="Reminders">
      <Alert>{list.error || error}</Alert>
      <ul className="space-y-1 text-sm">
        {list.data?.map((item) => (
          <li key={item.id} className="flex flex-wrap items-center gap-2">
            <span className={`flex-1 ${item.done ? 'text-slate-400 line-through' : item.due ? 'font-medium text-red-700' : ''}`}>
              {item.text}{' '}
              <span className="text-xs text-slate-500">
                {when(item.remindAt)} · {item.person}
              </span>
            </span>
            <button type="button" className="text-indigo-700 hover:underline" onClick={() => setEditing(item)}>
              Edit
            </button>
            <button
              type="button"
              className="text-red-700 hover:underline"
              onClick={async () => {
                if (!window.confirm('Delete this reminder?')) return;
                setError('');
                await api(`/reminders/${item.id}`, 'DELETE').catch((reason: Error) => setError(reason.message));
                setEditing(null);
                await list.reload();
              }}
            >
              Delete
            </button>
          </li>
        ))}
      </ul>
      {list.data?.length === 0 && <p className="text-sm text-slate-500">No reminders.</p>}
      <Form
        key={editing?.id ?? 'new'}
        submit={editing ? 'Save reminder' : 'Set reminder'}
        onSubmit={async (values, form) => {
          const body = {
            text: values.text,
            remindAt: new Date(values.remindAt).toISOString(),
            ...(values.staffId ? { staffId: Number(values.staffId) } : {}),
          };
          if (editing) await api(`/reminders/${editing.id}`, 'PATCH', body);
          else await api('/reminders', 'POST', { ...body, [`${kind}Id`]: recordId });
          form.reset();
          setEditing(null);
          await list.reload();
        }}
      >
        <div className="grid grid-cols-[repeat(auto-fit,minmax(14rem,1fr))] gap-3">
          <Field label="Remind about">
            <input className="input" name="text" required maxLength={500} defaultValue={editing?.text} />
          </Field>
          <Field label="When">
            <input className="input" name="remindAt" type="datetime-local" required defaultValue={editing ? local(editing.remindAt) : ''} />
          </Field>
          {staff.length > 0 && (
            <Field label="Who">
              <select className="input" name="staffId" defaultValue={editing?.staffId ?? me.id}>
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
      {editing && (
        <button type="button" className="btn-light" onClick={() => setEditing(null)}>
          Cancel
        </button>
      )}
    </Panel>
  );
}
