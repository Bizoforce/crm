'use client';

import { useState } from 'react';
import { CorrectionList, type Correction } from '@/components/corrections';
import { Panel } from '@/components/crm';
import { AttendanceTable, MonthPicker, type Entry } from '@/components/hr';
import { Alert, Field, Form, Page, useCan, when } from '@/components/ui';
import { api, useApi } from '@/lib/api';
import { today } from '@/lib/format';

interface Today {
  id: number;
  name: string;
  firstIn: string | null;
  lastOut: string | null;
  stillIn: boolean;
  onLeave: boolean;
}

/** A moment as the value of a date-and-time box, in this computer's zone. */
const toInput = (value: string | null) => {
  if (!value) return '';
  const moment = new Date(value);
  return new Date(moment.getTime() - moment.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
};

const state = (person: Today) =>
  person.stillIn ? 'In' : person.firstIn ? 'Left' : person.onLeave ? 'On leave' : 'Not punched in';

export default function AttendancePage() {
  const can = useCan();
  const [month, setMonth] = useState(() => today().slice(0, 7));
  const [person, setPerson] = useState('');
  const now = useApi<Today[]>('/hr/attendance/today');
  const entries = useApi<Entry[]>(`/hr/attendance?month=${month}`);
  const corrections = useApi<Correction[]>('/hr/corrections');
  const [editing, setEditing] = useState<Entry | 'new' | null>(null);
  const current = editing === 'new' ? null : editing;
  const shown = entries.data?.filter((entry) => !person || entry.staffId === Number(person)) ?? [];

  return (
    <Page
      title="Attendance"
      action={
        can('employees', 'edit') && (
          <button className="btn" onClick={() => setEditing('new')}>
            Add entry
          </button>
        )
      }
    >
      <Alert>{now.error || entries.error}</Alert>

      {editing && (
        <Panel title={current ? `Correct ${current.name}’s entry` : 'Add a missed entry'} onClose={() => setEditing(null)}>
          <Form
            key={current?.id ?? 'new'}
            submit="Save"
            onSubmit={async (values) => {
              const body = {
                punchIn: new Date(values.punchIn).toISOString(),
                punchOut: values.punchOut ? new Date(values.punchOut).toISOString() : null,
                note: values.note,
              };
              await api(current ? `/hr/attendance/${current.id}` : `/hr/employees/${values.staffId}/attendance`, current ? 'PUT' : 'POST', body);
              setEditing(null);
              await Promise.all([entries.reload(), now.reload()]);
            }}
          >
            <div className="grid gap-3 sm:grid-cols-2">
              {!current && (
                <Field label="Employee">
                  <select className="input" name="staffId" required>
                    {now.data?.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.name}
                      </option>
                    ))}
                  </select>
                </Field>
              )}
              <Field label="Punch in (your computer’s time)">
                <input className="input" type="datetime-local" name="punchIn" required defaultValue={toInput(current?.punchIn ?? null)} />
              </Field>
              <Field label="Punch out">
                <input className="input" type="datetime-local" name="punchOut" defaultValue={toInput(current?.punchOut ?? null)} />
              </Field>
              <Field label="Why (kept with the entry)">
                <input className="input" name="note" required maxLength={500} />
              </Field>
            </div>
          </Form>
        </Panel>
      )}

      {can('employees', 'edit') && (
        <Panel title={`Corrections asked for (${corrections.data?.length ?? 0})`}>
          <CorrectionList
            requests={corrections.data ?? []}
            decide
            onChange={() => {
              corrections.reload();
              entries.reload();
              now.reload();
            }}
          />
        </Panel>
      )}

      <Panel title="Today">
        <div className="overflow-x-auto">
          <table className="table">
            <thead>
              <tr>
                <th>Employee</th>
                <th>Now</th>
                <th>First in</th>
                <th>Last out</th>
              </tr>
            </thead>
            <tbody>
              {now.data?.map((item) => (
                <tr key={item.id}>
                  <td>{item.name}</td>
                  <td>{state(item)}</td>
                  <td>{item.firstIn ? when(item.firstIn).slice(-5) : '—'}</td>
                  <td>{item.lastOut && !item.stillIn ? when(item.lastOut).slice(-5) : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>

      <Panel title="By month">
        <div className="flex flex-wrap gap-2">
          <MonthPicker month={month} onChange={setMonth} />
          <select className="input w-auto" aria-label="Employee" value={person} onChange={(e) => setPerson(e.target.value)}>
            <option value="">Everyone</option>
            {now.data?.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
        </div>
        <AttendanceTable entries={shown} people onEdit={can('employees', 'edit') ? setEditing : undefined} />
        <p className="text-xs text-slate-500">Totals by person, with leave, are under Reports → Employees.</p>
      </Panel>
    </Page>
  );
}
