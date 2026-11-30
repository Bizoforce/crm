'use client';

import Link from 'next/link';
import { useState } from 'react';
import { Alert, Page, useMe, when } from '@/components/ui';
import { api, useApi } from '@/lib/api';

interface FollowUp {
  id: number;
  text: string;
  remindAt: string;
  overdue: boolean;
  today: boolean;
  person: string;
  staffId: number;
  about: string;
  kind: string;
  href: string;
}

export default function FollowUpsPage() {
  const { me } = useMe();
  const [scope, setScope] = useState('mine');
  const list = useApi<FollowUp[]>(`/planner/follow-ups?scope=${scope}`);
  const [error, setError] = useState('');
  const groups: [string, FollowUp[]][] = [
    ['Overdue', list.data?.filter((item) => item.overdue && !item.today) ?? []],
    ['Today', list.data?.filter((item) => item.today) ?? []],
    ['Coming up', list.data?.filter((item) => !item.overdue && !item.today) ?? []],
  ];

  return (
    <Page
      title="Follow-ups"
      action={
        me.isAdmin && (
          <select className="input w-auto" aria-label="Whose" value={scope} onChange={(e) => setScope(e.target.value)}>
            <option value="mine">Mine</option>
            <option value="all">Everyone’s</option>
          </select>
        )
      }
    >
      <Alert>{list.error || error}</Alert>
      <p className="text-sm text-slate-500">Set one from a lead, a client or an opportunity. It stays here until marked done.</p>
      {groups.map(([title, items]) => (
        <div key={title} className="card overflow-x-auto">
          <h2 className="mb-2 font-semibold">
            {title} ({items.length})
          </h2>
          {items.length > 0 && (
            <table className="table">
              <thead>
                <tr>
                  <th>When</th>
                  <th>About</th>
                  <th>To do</th>
                  <th>Who</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {items.map((item) => (
                  <tr key={item.id}>
                    <td className="whitespace-nowrap">{when(item.remindAt)}</td>
                    <td>
                      <Link className="text-indigo-700 hover:underline" href={item.href}>
                        {item.about}
                      </Link>
                      <span className="block text-xs text-slate-500">{item.kind}</span>
                    </td>
                    <td>{item.text}</td>
                    <td>{item.person}</td>
                    <td>
                      {item.staffId === me.id && (
                        <button
                          className="text-indigo-700 hover:underline"
                          onClick={async () => {
                            await api(`/planner/reminders/${item.id}/dismiss`, 'POST').catch((reason: Error) => setError(reason.message));
                            await list.reload();
                          }}
                        >
                          Done
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      ))}
    </Page>
  );
}
