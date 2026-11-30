'use client';

import { useState } from 'react';
import { Panel } from '@/components/crm';
import { LeaveList, type LeaveRequest } from '@/components/hr';
import { RecordForm } from '@/components/record-form';
import { Alert, Page, useCan } from '@/components/ui';
import { api, useApi } from '@/lib/api';
import { date } from '@/lib/format';

interface LeaveType {
  id: number;
  name: string;
  daysPerYear: number | null;
  active: boolean;
}

export default function LeavePage() {
  const can = useCan();
  const edit = can('employees', 'edit');
  const [status, setStatus] = useState('pending');
  const requests = useApi<LeaveRequest[]>(`/hr/leave?status=${status}`);
  const types = useApi<LeaveType[]>('/hr/leave-types');
  const holidays = useApi<{ day: string; name: string }[]>('/hr/holidays');
  const [editing, setEditing] = useState<LeaveType | 'new' | null>(null);
  const current = editing === 'new' ? null : editing;

  return (
    <Page title="Leave requests">
      <Alert>{requests.error}</Alert>
      <div className="card space-y-3">
        <select className="input w-auto" aria-label="Status" value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="pending">Waiting for a decision</option>
          <option value="approved">Approved</option>
          <option value="rejected">Rejected</option>
          <option value="cancelled">Cancelled</option>
          <option value="all">All</option>
        </select>
        <LeaveList requests={requests.data ?? []} people onChange={requests.reload} />
      </div>

      <Panel title="Leave types">
        <table className="table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Days a year</th>
              <th>In use</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {types.data?.map((type) => (
              <tr key={type.id}>
                <td>{type.name}</td>
                <td>{type.daysPerYear ?? 'No limit'}</td>
                <td>{type.active ? 'Yes' : 'No'}</td>
                <td>
                  {edit && (
                    <button className="text-indigo-700 hover:underline" onClick={() => setEditing(type)}>
                      Edit
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {edit && !editing && (
          <button className="btn-light" onClick={() => setEditing('new')}>
            Add leave type
          </button>
        )}
        {editing && (
          <>
            <RecordForm
              key={current?.id ?? 'new'}
              values={current ?? { active: true }}
              fields={[
                { name: 'name', label: 'Name', required: true },
                { name: 'daysPerYear', label: 'Days a year (empty: no limit)', type: 'number' },
                { name: 'active', label: 'Can be asked for', type: 'checkbox' },
              ]}
              onSave={async (values) => {
                await api(current ? `/hr/leave-types/${current.id}` : '/hr/leave-types', current ? 'PUT' : 'POST', values);
                setEditing(null);
                await types.reload();
              }}
            />
            <button className="btn-light" onClick={() => setEditing(null)}>
              Cancel
            </button>
          </>
        )}
      </Panel>

      <Panel title="Holidays">
        <ul className="space-y-1 text-sm">
          {holidays.data?.map((item) => (
            <li key={item.day}>
              {date(item.day)} · {item.name}
              {edit && (
                <button
                  className="ml-3 text-red-700 hover:underline"
                  onClick={async () => {
                    await api(`/hr/holidays/${item.day}`, 'DELETE');
                    await holidays.reload();
                  }}
                >
                  Remove
                </button>
              )}
            </li>
          ))}
        </ul>
        {holidays.data?.length === 0 && <p className="text-sm text-slate-500">No holidays listed yet.</p>}
        {edit && (
          <RecordForm
            key={holidays.data?.length}
            submit="Add holiday"
            fields={[
              { name: 'day', label: 'Date', type: 'date', required: true },
              { name: 'name', label: 'Name', required: true },
            ]}
            onSave={async (values) => {
              await api('/hr/holidays', 'POST', values);
              await holidays.reload();
            }}
          />
        )}
        <p className="text-xs text-slate-500">Weekly days off are chosen under Setup → General settings.</p>
      </Panel>
    </Page>
  );
}
