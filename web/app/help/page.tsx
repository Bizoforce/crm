'use client';

// Public help articles: no sign-in. Shows only what is published and not marked internal.
import { useEffect, useState } from 'react';
import { Alert } from '@/components/ui';
import { useApi } from '@/lib/api';

interface Summary {
  id: number;
  group: string;
  title: string;
}

function Article({ id, onBack }: { id: number; onBack: () => void }) {
  const article = useApi<Summary & { body: string }>(`/public/knowledge/${id}`);
  return (
    <div className="card space-y-3">
      <button className="text-sm text-indigo-700 hover:underline" onClick={onBack}>
        ← All articles
      </button>
      <Alert>{article.error}</Alert>
      <h2 className="text-lg font-semibold">{article.data?.title}</h2>
      <div className="whitespace-pre-wrap text-sm">{article.data?.body}</div>
    </div>
  );
}

export default function HelpPage() {
  const [search, setSearch] = useState('');
  const [open, setOpen] = useState<number | null>(null);
  // A link to one article, as sent in a ticket reply, opens it.
  useEffect(() => {
    const id = Number(new URLSearchParams(window.location.search).get('article'));
    if (id) setOpen(id);
  }, []);
  const list = useApi<{ company: string; articles: Summary[] }>(`/public/knowledge?search=${encodeURIComponent(search)}`);
  const groups = [...new Set(list.data?.articles.map((article) => article.group))];

  return (
    <main className="mx-auto max-w-2xl space-y-4 p-4">
      <h1 className="text-xl font-semibold">{list.data?.company ? `${list.data.company} help` : 'Help'}</h1>
      <Alert>{list.error}</Alert>
      {open ? (
        <Article id={open} onBack={() => setOpen(null)} />
      ) : (
        <>
          <input className="input" type="search" placeholder="Search help" aria-label="Search help" value={search} onChange={(e) => setSearch(e.target.value)} />
          {groups.map((group) => (
            <div key={group} className="card">
              <h2 className="mb-2 font-semibold">{group}</h2>
              <ul className="space-y-1 text-sm">
                {list.data!.articles
                  .filter((article) => article.group === group)
                  .map((article) => (
                    <li key={article.id}>
                      <button className="text-left text-indigo-700 hover:underline" onClick={() => setOpen(article.id)}>
                        {article.title}
                      </button>
                    </li>
                  ))}
              </ul>
            </div>
          ))}
          {list.data?.articles.length === 0 && <p className="text-sm text-slate-500">No articles found.</p>}
        </>
      )}
    </main>
  );
}
