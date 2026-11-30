'use client';

import { Panel } from '@/components/crm';
import { Alert, Page, when } from '@/components/ui';
import { useApi } from '@/lib/api';

export default function PortalHome() {
  const news = useApi<{ id: number; title: string; body: string; createdAt: string }[]>('/portal/announcements');
  return (
    <Page title="Welcome">
      <Alert>{news.error}</Alert>
      {news.data?.map((item) => (
        <Panel key={item.id} title={item.title}>
          <p className="whitespace-pre-wrap text-sm">{item.body}</p>
          <p className="text-xs text-slate-500">{when(item.createdAt)}</p>
        </Panel>
      ))}
      <p className="card text-sm">Use the menu above to see your documents and projects, ask for support, or read help articles.</p>
    </Page>
  );
}
