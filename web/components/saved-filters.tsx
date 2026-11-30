'use client';

import { useState } from 'react';
import { Alert } from '@/components/ui';
import { api, useApi } from '@/lib/api';

interface Saved {
  id: number;
  name: string;
  filters: Record<string, string>;
}

/** Remembers the current search boxes under a name, for this person only. */
export function SavedFilters({
  page,
  current,
  onUse,
}: {
  page: 'leads' | 'customers' | 'tasks';
  current: Record<string, string>;
  onUse: (filters: Record<string, string>) => void;
}) {
  const list = useApi<Saved[]>(`/saved-filters?page=${page}`);
  const [chosen, setChosen] = useState('');
  const [error, setError] = useState('');
  const run = async (work: () => Promise<unknown>) => {
    setError('');
    await work().catch((reason: Error) => setError(reason.message));
    await list.reload();
  };

  return (
    <div className="flex flex-wrap items-center gap-3 text-sm">
      <Alert>{error}</Alert>
      {(list.data?.length ?? 0) > 0 && (
        <select
          className="input w-auto"
          aria-label="Saved filters"
          value={chosen}
          onChange={(event) => {
            setChosen(event.target.value);
            const saved = list.data!.find((item) => String(item.id) === event.target.value);
            if (saved) onUse(saved.filters);
          }}
        >
          <option value="">Saved filters…</option>
          {list.data!.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}
            </option>
          ))}
        </select>
      )}
      <button
        type="button"
        className="text-indigo-700 hover:underline"
        onClick={() => {
          const name = window.prompt('Save these filters as (an existing name is replaced)')?.trim();
          if (name) run(() => api('/saved-filters', 'POST', { page, name, filters: current }));
        }}
      >
        Save filters
      </button>
      {chosen && (
        <button
          type="button"
          className="text-red-700 hover:underline"
          onClick={() => {
            run(() => api(`/saved-filters/${chosen}`, 'DELETE'));
            setChosen('');
          }}
        >
          Forget this one
        </button>
      )}
    </div>
  );
}
