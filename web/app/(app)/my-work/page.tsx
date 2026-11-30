'use client';

import Link from 'next/link';
import { useState } from 'react';
import { Attachments } from '@/components/attachments';
import { MySlips } from '@/components/salary';
import { CorrectionForm, CorrectionList, type Correction } from '@/components/corrections';
import { Panel } from '@/components/crm';
import { AttendanceTable, Balances, LeaveList, MonthPicker, PunchCard, type Entry, type LeaveData } from '@/components/hr';
import { choices, RecordForm } from '@/components/record-form';
import { Alert, Page, useMe } from '@/components/ui';
import { api, useApi } from '@/lib/api';
import { date, today } from '@/lib/format';

export default function MyWorkPage() {
  const { me } = useMe();
  const [month, setMonth] = useState(() => today().slice(0, 7));
  const entries = useApi<Entry[]>(`/hr/me/attendance?month=${month}`);
  const leave = useApi<LeaveData>('/hr/me/leave');
  const types = useApi<{ id: number; name: string; active: boolean }[]>('/hr/leave-types');
  const holidays = useApi<{ day: string; name: string }[]>('/hr/holidays');
  const profile = useApi<Record<string, string | null>>(`/hr/employees/${me.id}`);
  const corrections = useApi<Correction[]>('/hr/me/corrections');
  // null: the form is closed; 'missed': an entry that is not there at all.
  const [correcting, setCorrecting] = useState<Entry | 'missed' | null>(null);
  const upcoming = holidays.data?.filter((item) => item.day >= today()).slice(0, 8) ?? [];

  return (
    <Page title="My attendance & leave">
      <Alert>{entries.error || leave.error}</Alert>
      <PunchCard onPunch={entries.reload} />
      <MySlips />

      <Panel title="Attendance">
        <MonthPicker month={month} onChange={setMonth} />
        <AttendanceTable entries={entries.data ?? []} onEdit={setCorrecting} editLabel="Ask to correct" />
        <button className="btn-light" onClick={() => setCorrecting('missed')}>
          I missed a punch
        </button>
      </Panel>

      {correcting && (
        <Panel title={correcting === 'missed' ? 'Add a missed day' : 'Ask for a correction'} onClose={() => setCorrecting(null)}>
          <p className="text-sm text-slate-500">HR checks it first. Nothing changes until it is approved.</p>
          <CorrectionForm
            entry={correcting === 'missed' ? null : correcting}
            onSent={() => {
              setCorrecting(null);
              corrections.reload();
            }}
          />
        </Panel>
      )}

      <Panel title="My correction requests">
        <CorrectionList requests={corrections.data ?? []} onChange={corrections.reload} />
      </Panel>

      <Panel title="Leave">
        {leave.data && <Balances data={leave.data} />}
        <h3 className="text-sm font-semibold">Ask for leave</h3>
        <RecordForm
          submit="Send request"
          done="Request sent."
          values={{ halfDay: false }}
          fields={[
            { name: 'typeId', label: 'Type', type: 'select', numeric: true, required: true, options: choices(types.data?.filter((item) => item.active)) },
            { name: 'halfDay', label: 'Half day', type: 'checkbox' },
            { name: 'from', label: 'First day', type: 'date', required: true },
            { name: 'to', label: 'Last day', type: 'date', required: true },
            { name: 'reason', label: 'Reason', type: 'textarea' },
          ]}
          onSave={async (values) => {
            await api('/hr/me/leave', 'POST', values);
            await leave.reload();
          }}
        />
        <p className="text-xs text-slate-500">Weekly days off and holidays are not counted.</p>
        <LeaveList requests={leave.data?.requests ?? []} own onChange={leave.reload} />
      </Panel>

      {upcoming.length > 0 && (
        <Panel title="Coming holidays">
          <Link className="text-sm text-indigo-700 hover:underline" href="/leave-calendar">
            Open the leave calendar
          </Link>
          <ul className="text-sm">
            {upcoming.map((item) => (
              <li key={item.day}>
                {date(item.day)} · {item.name}
              </li>
            ))}
          </ul>
        </Panel>
      )}

      {profile.data && (
        <Panel title="My details">
          <dl className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
            {(
              [
                ['Employee code', profile.data.employeeCode],
                ['Designation', profile.data.designation],
                ['Department', profile.data.department],
                ['Joined', date(profile.data.joinedOn)],
                ['Manager', profile.data.manager],
                ['Phone', profile.data.phone],
              ] as const
            ).map(([label, value]) => (
              <div key={label} className="flex gap-2">
                <dt className="text-slate-500">{label}:</dt>
                <dd>{value || '—'}</dd>
              </div>
            ))}
          </dl>
          <p className="text-xs text-slate-500">Ask HR to correct anything here.</p>
        </Panel>
      )}

      <Attachments path={`/hr/employees/${me.id}`} readOnly />
    </Page>
  );
}
