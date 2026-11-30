'use client';

// Pieces of the salary screens, and a person's own slips.
import { Panel } from '@/components/crm';
import { useApi } from '@/lib/api';

export interface PayLine {
  name: string;
  amount: string;
}
export interface Slip {
  id: number;
  staffId: number;
  name: string;
  month: string;
  currency: string;
  earnings: PayLine[];
  deductions: PayLine[];
  gross: string;
  totalDeductions: string;
  net: string;
  lopDays: number;
  note: string;
  status: 'draft' | 'published';
}

export function LineEditor({ title, lines, onChange }: { title: string; lines: PayLine[]; onChange: (lines: PayLine[]) => void }) {
  const set = (at: number, change: Partial<PayLine>) => onChange(lines.map((line, index) => (index === at ? { ...line, ...change } : line)));
  return (
    <fieldset className="space-y-2">
      <legend className="text-sm font-semibold">{title}</legend>
      {lines.map((line, index) => (
        <div key={index} className="flex gap-2">
          <input className="input" aria-label={`${title}: name ${index + 1}`} placeholder="Name" maxLength={60} value={line.name} onChange={(e) => set(index, { name: e.target.value })} />
          <input
            className="input w-40"
            aria-label={`${title}: amount ${index + 1}`}
            placeholder="Amount"
            inputMode="decimal"
            value={line.amount}
            onChange={(e) => set(index, { amount: e.target.value })}
          />
          <button type="button" className="btn-light" aria-label={`Remove line ${index + 1}`} onClick={() => onChange(lines.filter((_, at) => at !== index))}>
            ×
          </button>
        </div>
      ))}
      {lines.length < 20 && (
        <button type="button" className="text-sm text-indigo-700 hover:underline" onClick={() => onChange([...lines, { name: '', amount: '' }])}>
          Add a line
        </button>
      )}
    </fieldset>
  );
}

export function MySlips() {
  const slips = useApi<Slip[]>('/salaries/me');
  return (
    <Panel title="My salary slips">
      {slips.data?.length === 0 && <p className="text-sm text-slate-500">No salary slips yet.</p>}
      <ul className="space-y-1 text-sm">
        {slips.data?.map((slip) => (
          <li key={slip.id}>
            <a className="text-indigo-700 hover:underline" href={`/api/salaries/slips/${slip.id}/pdf`}>
              {slip.month}
            </a>{' '}
            · net {slip.currency} {slip.net}
          </li>
        ))}
      </ul>
    </Panel>
  );
}
