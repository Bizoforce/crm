'use client';

import Link from 'next/link';
import { useState } from 'react';
import { Alert, Page, when } from '@/components/ui';
import { api, useApi } from '@/lib/api';

interface Notification {
  id: number;
  text: string;
  href: string;
  read: boolean;
  createdAt: string;
}

export default function NotificationsPage() {
  const list = useApi<Notification[]>('/notifications');
  const [error, setError] = useState('');

  return (
    <Page
      title="Notifications"
      action={
        <button
          className="btn-light"
          onClick={async () => {
            await api('/notifications/read', 'POST').catch((reason: Error) => setError(reason.message));
            await list.reload();
          }}
        >
          Mark all as read
        </button>
      }
    >
      <Alert>{list.error || error}</Alert>
      <ul className="card divide-y divide-slate-100 text-sm">
        {list.data?.map((item) => (
          <li key={item.id} className={`flex flex-wrap justify-between gap-2 py-2 ${item.read ? 'text-slate-500' : 'font-medium'}`}>
            <Link className="hover:underline" href={item.href || '/'}>
              {item.text}
            </Link>
            <span className="text-xs text-slate-500">{when(item.createdAt)}</span>
          </li>
        ))}
        {list.data?.length === 0 && <li className="text-slate-500">Nothing yet.</li>}
      </ul>
    </Page>
  );
}
