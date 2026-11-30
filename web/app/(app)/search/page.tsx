'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Suspense } from 'react';
import { Panel } from '@/components/crm';
import { Alert, Page } from '@/components/ui';
import { useApi } from '@/lib/api';

interface Found {
  limit: number;
  sections: { title: string; items: { id: number; label: string; detail: string; link: string }[] }[];
}

function Results({ term }: { term: string }) {
  const { data, error } = useApi<Found>(`/search?q=${encodeURIComponent(term)}`);
  if (!data) return error ? <Alert>{error}</Alert> : <p className="text-sm text-slate-500">Searching…</p>;
  if (data.sections.length === 0) return <p className="text-sm text-slate-500">Nothing found for “{term}”.</p>;
  return (
    <div className="grid items-start gap-4 xl:grid-cols-2">
      {data.sections.map((section) => (
        <Panel key={section.title} title={section.title}>
          <ul className="space-y-2 text-sm">
            {section.items.map((item) => (
              <li key={item.id}>
                <Link className="text-indigo-700 hover:underline" href={item.link}>
                  {item.label}
                </Link>
                {item.detail && <span className="ml-2 text-slate-500">{item.detail}</span>}
              </li>
            ))}
          </ul>
          {section.items.length === data.limit && (
            <p className="text-xs text-slate-500">Showing the first {data.limit}. Type more to narrow it down.</p>
          )}
        </Panel>
      ))}
    </div>
  );
}

function Search() {
  const term = (useSearchParams().get('q') ?? '').trim();
  return (
    <Page title="Search">
      {/* The key starts a fresh search for each new term, so old results never show under it. */}
      {term.length < 2 ? <p className="text-sm text-slate-500">Type at least 2 characters in the search box.</p> : <Results key={term} term={term} />}
    </Page>
  );
}

export default function SearchPage() {
  return (
    <Suspense>
      <Search />
    </Suspense>
  );
}
