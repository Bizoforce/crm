'use client';

// Ticking rows in a list and acting on them together.
import { useState } from 'react';
import { Alert } from '@/components/ui';
import { api } from '@/lib/api';

/** The ticked ids. They are forgotten when `view` changes, so hidden rows are never acted on. */
export function usePicked(view: string) {
  const [state, setState] = useState<{ view: string; ids: number[] }>({ view, ids: [] });
  const ids = state.view === view ? state.ids : [];
  return { ids, set: (next: number[]) => setState({ view, ids: next }) };
}
type Picked = ReturnType<typeof usePicked>;

export function Pick({ picked, id, label }: { picked: Picked; id: number; label: string }) {
  return (
    <input
      type="checkbox"
      aria-label={`Choose ${label}`}
      checked={picked.ids.includes(id)}
      onChange={(event) => picked.set(event.target.checked ? [...picked.ids, id] : picked.ids.filter((other) => other !== id))}
    />
  );
}

export function PickAll({ picked, ids }: { picked: Picked; ids: number[] }) {
  return (
    <input
      type="checkbox"
      aria-label="Choose all on this page"
      checked={ids.length > 0 && ids.every((id) => picked.ids.includes(id))}
      onChange={(event) => picked.set(event.target.checked ? ids : [])}
    />
  );
}

interface Choice {
  label: string;
  body: (value: string) => object;
  /** When given, a second list to pick the value from. */
  options?: { id: number | string; name: string }[];
  confirm?: string;
}

export function BulkBar({ picked, path, choices, onDone }: { picked: Picked; path: string; choices: Choice[]; onDone: () => unknown }) {
  const [chosen, setChosen] = useState('');
  const [value, setValue] = useState('');
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const choice = choices.find((item) => item.label === chosen);
  // The result stays on screen after the ticks are cleared.
  if (picked.ids.length === 0 || choices.length === 0) return note ? <p role="status" className="rounded-md bg-amber-100 p-2 text-sm">{note}</p> : null;

  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <span>{picked.ids.length} chosen:</span>
      <select
        className="input w-auto"
        aria-label="Action"
        value={chosen}
        onChange={(event) => {
          setChosen(event.target.value);
          setValue('');
        }}
      >
        <option value="">Choose an action…</option>
        {choices.map((item) => (
          <option key={item.label}>{item.label}</option>
        ))}
      </select>
      {choice?.options && (
        <select className="input w-auto" aria-label="Value" value={value} onChange={(event) => setValue(event.target.value)}>
          <option value="">Choose…</option>
          {choice.options.map((option) => (
            <option key={option.id} value={option.id}>
              {option.name}
            </option>
          ))}
        </select>
      )}
      <button
        className="btn-light"
        disabled={!choice || (!!choice.options && !value)}
        onClick={async () => {
          if (choice!.confirm && !window.confirm(choice!.confirm)) return;
          setError('');
          setNote('');
          try {
            const result = await api<{ changed: number; kept?: number }>(path, 'POST', { ids: picked.ids, ...choice!.body(value) });
            if (result.kept) {
              setNote(`${result.changed} done. ${result.kept} left as they were, because other records (such as invoices or contracts) still use them.`);
            }
            picked.set([]);
            setChosen('');
            await onDone();
          } catch (reason) {
            setError((reason as Error).message);
          }
        }}
      >
        Apply
      </button>
      <Alert>{error}</Alert>
    </div>
  );
}
