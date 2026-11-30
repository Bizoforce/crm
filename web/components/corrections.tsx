'use client';

// Asking for an attendance entry to be added or changed, and deciding such requests.
import { useState } from 'react';
import { type Entry } from '@/components/hr';
import { RecordForm } from '@/components/record-form';
import { Alert, when } from '@/components/ui';
import { api } from '@/lib/api';

export interface Correction {
  id: number;
  name: string;
  entryId: number | null;
  punchIn: string;
  punchOut: string;
  wasIn: string | null;
  wasOut: string | null;
  reason: string;
  status: string;
  decisionNote: string;
  decidedBy: string | null;
}

/** A moment as the value of a date-and-time box, in this computer's zone. */
const toInput = (value: string | null | undefined) => {
  if (!value) return '';
  const moment = new Date(value);
  return new Date(moment.getTime() - moment.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
};

export function CorrectionForm({ entry, onSent }: { entry: Entry | null; onSent: () => void }) {
  return (
    <RecordForm
      key={entry?.id ?? 'missed'}
      submit="Send to HR"
      values={{ punchIn: toInput(entry?.punchIn), punchOut: toInput(entry?.punchOut) }}
      fields={[
        { name: 'punchIn', label: 'Punch in (your computer’s time)', type: 'datetime', required: true },
        { name: 'punchOut', label: 'Punch out', type: 'datetime', required: true },
        { name: 'reason', label: 'Why', required: true, wide: true },
      ]}
      onSave={async (values) => {
        await api('/hr/me/corrections', 'POST', { ...values, entryId: entry?.id ?? null });
        onSent();
      }}
    />
  );
}

/** `decide` shows Approve and Reject (HR); otherwise the person may cancel what is waiting. */
export function CorrectionList({ requests, decide, onChange }: { requests: Correction[]; decide?: boolean; onChange: () => void }) {
  const [error, setError] = useState('');
  const act = async (path: string, body?: object) => {
    setError('');
    await api(path, 'POST', body).catch((reason: Error) => setError(reason.message));
    onChange();
  };
  if (requests.length === 0) return <p className="text-sm text-slate-500">{decide ? 'No correction is waiting.' : 'No requests yet.'}</p>;
  return (
    <div className="overflow-x-auto">
      <Alert>{error}</Alert>
      <table className="table">
        <thead>
          <tr>
            {decide && <th>Employee</th>}
            <th>Asked for</th>
            <th>Recorded now</th>
            <th>Why</th>
            <th>Status</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {requests.map((item) => (
            <tr key={item.id}>
              {decide && <td>{item.name}</td>}
              <td>
                {when(item.punchIn)} to {when(item.punchOut)}
              </td>
              <td>{item.wasIn ? `${when(item.wasIn)} to ${item.wasOut ? when(item.wasOut) : 'no punch out'}` : 'Nothing'}</td>
              <td className="max-w-xs whitespace-pre-wrap">{item.reason}</td>
              <td>
                <span className="capitalize">{item.status}</span>
                {item.decidedBy && <span className="block text-xs text-slate-500">by {item.decidedBy}</span>}
                {item.decisionNote && <span className="block text-xs text-slate-500">{item.decisionNote}</span>}
              </td>
              <td className="space-x-3 whitespace-nowrap">
                {decide && (
                  <>
                    <button className="text-indigo-700 hover:underline" onClick={() => act(`/hr/corrections/${item.id}/decide`, { approve: true })}>
                      Approve
                    </button>
                    <button
                      className="text-red-700 hover:underline"
                      onClick={() => {
                        const note = window.prompt('Reason for rejecting (optional)');
                        if (note !== null) act(`/hr/corrections/${item.id}/decide`, { approve: false, note });
                      }}
                    >
                      Reject
                    </button>
                  </>
                )}
                {!decide && item.status === 'pending' && (
                  <button className="text-red-700 hover:underline" onClick={() => act(`/hr/me/corrections/${item.id}/cancel`)}>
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
