'use client';

// The lines a subscription bills each time.
import { taxLabel, type Lookups } from '@/components/sales';

export interface BilledLine {
  name: string;
  description: string;
  quantity: string;
  unit: string;
  rate: string;
  taxIds: number[];
  hsn?: string;
}

export const blankLine = (taxIds: number[] = []): BilledLine => ({ name: '', description: '', quantity: '1', unit: '', rate: '', taxIds, hsn: '' });

export function SubscriptionLines({ lines, taxes, onChange }: { lines: BilledLine[]; taxes: Lookups['taxes']; onChange: (lines: BilledLine[]) => void }) {
  const update = (index: number, change: Partial<BilledLine>) => onChange(lines.map((line, at) => (at === index ? { ...line, ...change } : line)));
  const box = (index: number, key: 'name' | 'description' | 'quantity' | 'unit' | 'rate' | 'hsn', label: string, required = false) => (
    <input
      className="input"
      placeholder={label}
      aria-label={`${label}, line ${index + 1}`}
      required={required}
      value={lines[index][key] ?? ''}
      onChange={(event) => update(index, { [key]: event.target.value })}
    />
  );

  return (
    <div className="space-y-2">
      {lines.map((line, index) => (
        <fieldset key={index} className="space-y-2 rounded-md border border-slate-200 p-3">
          <legend className="px-1 text-sm font-medium">Line {index + 1}</legend>
          <div className="grid gap-2 sm:grid-cols-[3fr_1fr_1fr_1fr]">
            {box(index, 'name', 'What is billed', true)}
            {box(index, 'quantity', 'Quantity', true)}
            {box(index, 'unit', 'Unit')}
            {box(index, 'rate', 'Rate', true)}
          </div>
          <div className="grid gap-2 sm:grid-cols-[4fr_1fr]">
            {box(index, 'description', 'Description')}
            {box(index, 'hsn', 'HSN/SAC')}
          </div>
          <div className="flex flex-wrap gap-3 text-sm">
            {taxes.map((tax) => (
              <label key={tax.id} className="flex items-center gap-1">
                <input
                  type="checkbox"
                  checked={line.taxIds.includes(tax.id)}
                  onChange={(event) =>
                    update(index, { taxIds: event.target.checked ? [...line.taxIds, tax.id] : line.taxIds.filter((id) => id !== tax.id) })
                  }
                />
                {taxLabel(tax)}
              </label>
            ))}
            {lines.length > 1 && (
              <button type="button" className="ml-auto text-red-700 hover:underline" onClick={() => onChange(lines.filter((_, at) => at !== index))}>
                Remove line
              </button>
            )}
          </div>
        </fieldset>
      ))}
      {lines.length < 50 && (
        <button type="button" className="btn-light" onClick={() => onChange([...lines, blankLine()])}>
          Add line
        </button>
      )}
    </div>
  );
}
