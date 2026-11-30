'use client';

import { useState } from 'react';
import { Alert, Page } from '@/components/ui';
import { api, useApi } from '@/lib/api';

export default function PortalKnowledge() {
  const [search, setSearch] = useState('');
  // A link to one article, as sent in a ticket reply, opens it.
  const [wanted] = useState(() => (typeof window === 'undefined' ? 0 : Number(new URLSearchParams(window.location.search).get('article'))));
  const list = useApi<{ id: number; title: string; body: string; group: string }[]>(`/portal/knowledge?search=${encodeURIComponent(search)}`);
  const [read, setRead] = useState<number[]>([]);
  const opened = (id: number) => {
    if (read.includes(id)) return;
    setRead((all) => [...all, id]);
    // A staff preview may not post; the article still opens.
    api(`/portal/knowledge/${id}/view`, 'POST').catch(() => {});
  };
  const [voted, setVoted] = useState<number[]>([]);
  const vote = (id: number, helpful: boolean) => api(`/portal/knowledge/${id}/vote`, 'POST', { helpful }).then(() => setVoted((all) => [...all, id]));

  return (
    <Page title="Help articles">
      <Alert>{list.error}</Alert>
      <input className="input max-w-md" type="search" placeholder="Search help" aria-label="Search help" value={search} onChange={(event) => setSearch(event.target.value)} />
      {list.data?.length === 0 && <p className="text-sm text-slate-500">No articles found.</p>}
      {list.data?.map((article) => (
        <details
          key={article.id}
          className="card text-sm"
          open={article.id === wanted || undefined}
          onToggle={(event) => {
            if (event.currentTarget.open) opened(article.id);
          }}
        >
          <summary className="cursor-pointer font-medium">
            {article.title} <span className="font-normal text-slate-500">· {article.group}</span>
          </summary>
          <p className="mt-3 whitespace-pre-wrap">{article.body}</p>
          <p className="mt-3">
            {voted.includes(article.id) ? (
              'Thank you.'
            ) : (
              <>
                Was this helpful?
                <button className="btn-light ml-2" onClick={() => vote(article.id, true)}>
                  Yes
                </button>
                <button className="btn-light ml-2" onClick={() => vote(article.id, false)}>
                  No
                </button>
              </>
            )}
          </p>
        </details>
      ))}
    </Page>
  );
}
