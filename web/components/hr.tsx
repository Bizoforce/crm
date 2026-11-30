'use client';

// Punching in and out, attendance tables and leave lists, shared by the employee screens and the dashboard.
import { useState } from 'react';
import { Panel } from '@/components/crm';
import { Alert, useCan, when } from '@/components/ui';
import { api, useApi } from '@/lib/api';
import { date } from '@/lib/format';

export interface Entry {
  id: number;
  staffId: number;
  name: string;
  day: string;
  punchIn: string;
  punchOut: string | null;
  hours: string;
  missing: boolean;
  note: string;
  corrected: boolean;
}
export interface LeaveRequest {
  id: number;
  staffId: number;
  name: string;
  type: string;
  from: string;
  to: string;
  days: string;
  reason: string;
  status: 'pending' | 'approved' | 'rejected' | 'cancelled';
  decisionNote: string;
  decidedBy: string | null;
}
export interface LeaveData {
  year: string;
  balances: { id: number; name: string; allowed: string | null; taken: string; pending: string; remaining: string | null }[];
  requests: LeaveRequest[];
}

/** The time of day part of a moment, in the company's zone. */
const clock = (value: string) => when(value).slice(-5);

export function PunchCard({ onPunch }: { onPunch?: () => void }) {
  const today = useApi<{ tracks: boolean; open: Entry | null; entries: Entry[] }>('/hr/me/today');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  if (!today.data?.tracks) return null;
  const { open, entries } = today.data;
  const worked = entries.reduce((sum, entry) => sum + Number(entry.hours), 0);

  return (
    <Panel title="My attendance today">
      <Alert>{today.error || error}</Alert>
      <div className="flex flex-wrap items-center gap-3 text-sm">
        <button
          className="btn"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            setError('');
            await api('/hr/me/punch', 'POST', { action: open ? 'out' : 'in' }).catch((reason: Error) => setError(reason.message));
            await today.reload();
            onPunch?.();
            setBusy(false);
          }}
        >
          {open ? 'Punch out' : 'Punch in'}
        </button>
        <span>
          {open ? `Punched in at ${clock(open.punchIn)}` : entries.length ? 'Punched out' : 'Not punched in yet'}
          {worked > 0 && ` · ${worked.toFixed(2)} hours completed today`}
        </span>
      </div>
    </Panel>
  );
}

export function MonthPicker({ month, onChange }: { month: string; onChange: (month: string) => void }) {
  return <input className="input w-auto" type="month" aria-label="Month" value={month} onChange={(e) => e.target.value && onChange(e.target.value)} />;
}

export function AttendanceTable({
  entries,
  people,
  onEdit,
  editLabel = 'Correct',
}: {
  entries: Entry[];
  people?: boolean;
  onEdit?: (entry: Entry) => void;
  editLabel?: string;
}) {
  if (entries.length === 0) return <p className="text-sm text-slate-500">No attendance in this month.</p>;
  const total = entries.reduce((sum, entry) => sum + Number(entry.hours), 0);
  return (
    <div className="overflow-x-auto">
      <table className="table">
        <thead>
          <tr>
            <th>Date</th>
            {people && <th>Employee</th>}
            <th>In</th>
            <th>Out</th>
            <th>Hours</th>
            <th>Note</th>
            {onEdit && <th />}
          </tr>
        </thead>
        <tbody>
          {entries.map((entry) => (
            <tr key={entry.id}>
              <td>{date(entry.day)}</td>
              {people && <td>{entry.name}</td>}
              <td>{clock(entry.punchIn)}</td>
              <td>{entry.punchOut ? clock(entry.punchOut) : entry.missing ? <span className="text-red-700">Missing</span> : 'Still in'}</td>
              <td>{entry.hours}</td>
              <td>
                {entry.corrected && <span className="mr-1 rounded bg-amber-100 px-1 text-xs">corrected</span>}
                {entry.note}
              </td>
              {onEdit && (
                <td>
                  <button className="text-indigo-700 hover:underline" onClick={() => onEdit(entry)}>
                    {editLabel}
                  </button>
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
      <p className="pt-2 text-sm text-slate-500">{total.toFixed(2)} hours in total.</p>
    </div>
  );
}

export function Balances({ data }: { data: LeaveData }) {
  return (
    <table className="table">
      <thead>
        <tr>
          <th>Leave in {data.year}</th>
          <th>Allowed</th>
          <th>Taken</th>
          <th>Waiting</th>
          <th>Left</th>
        </tr>
      </thead>
      <tbody>
        {data.balances.map((row) => (
          <tr key={row.id}>
            <td>{row.name}</td>
            <td>{row.allowed ?? 'No limit'}</td>
            <td>{row.taken}</td>
            <td>{row.pending}</td>
            <td className={Number(row.remaining) < 0 ? 'text-red-700' : ''}>{row.remaining ?? '—'}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** `own` offers only what a person may cancel themselves; HR also approves and rejects. */
export function LeaveList({ requests, people, own, onChange }: { requests: LeaveRequest[]; people?: boolean; own?: boolean; onChange: () => void }) {
  const can = useCan();
  const hr = !own && can('employees', 'edit');
  const [error, setError] = useState('');
  const act = async (path: string, body?: object) => {
    setError('');
    await api(path, 'POST', body).catch((reason: Error) => setError(reason.message));
    onChange();
  };
  if (requests.length === 0) return <p className="text-sm text-slate-500">No leave requests.</p>;
  return (
    <div className="overflow-x-auto">
      <Alert>{error}</Alert>
      <table className="table">
        <thead>
          <tr>
            {people && <th>Employee</th>}
            <th>Type</th>
            <th>Dates</th>
            <th>Days</th>
            <th>Reason</th>
            <th>Status</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {requests.map((item) => (
            <tr key={item.id}>
              {people && <td>{item.name}</td>}
              <td>{item.type}</td>
              <td>
                {date(item.from)}
                {item.to !== item.from && ` to ${date(item.to)}`}
              </td>
              <td>{item.days}</td>
              <td className="max-w-xs whitespace-pre-wrap">{item.reason}</td>
              <td>
                <span className="capitalize">{item.status}</span>
                {item.decidedBy && <span className="block text-xs text-slate-500">by {item.decidedBy}</span>}
                {item.decisionNote && <span className="block text-xs text-slate-500">{item.decisionNote}</span>}
              </td>
              <td className="space-x-3 whitespace-nowrap">
                {hr && item.status === 'pending' && (
                  <>
                    <button className="text-indigo-700 hover:underline" onClick={() => act(`/hr/leave/${item.id}/decide`, { approve: true })}>
                      Approve
                    </button>
                    <button
                      className="text-red-700 hover:underline"
                      onClick={() => {
                        const note = window.prompt('Reason for rejecting (optional)');
                        if (note !== null) act(`/hr/leave/${item.id}/decide`, { approve: false, note });
                      }}
                    >
                      Reject
                    </button>
                  </>
                )}
                {(item.status === 'pending' || item.status === 'approved') && (own || (hr && item.status === 'approved')) && (
                  <button
                    className="text-red-700 hover:underline"
                    onClick={() => window.confirm('Cancel this leave?') && act(`/hr/leave/${item.id}/cancel`)}
                  >
                    Cancel
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
