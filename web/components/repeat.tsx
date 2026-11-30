'use client';

import { useState } from 'react';
import { Field, Form } from '@/components/ui';
import { api } from '@/lib/api';

interface Schedule {
  repeatEvery: number | null;
  repeatUnit: 'day' | 'week' | 'month' | 'year' | null;
  repeatUntil: string | null;
}

export function RepeatForm({
  path,
  current,
  onSaved,
  autoSend,
}: {
  path: string;
  current: Schedule;
  onSaved: () => unknown;
  /** Given for invoices only: whether copies are sent without being checked. */
  autoSend?: boolean;
}) {
  const [unit, setUnit] = useState(current.repeatUnit ?? '');
  return (
    <Form
      submit="Save schedule"
      done="Saved."
      onSubmit={async (values) => {
        const send = autoSend === undefined ? {} : { autoSend: values.autoSend === 'on' };
        await api(path, 'PUT', unit ? { every: Number(values.every), unit, until: values.until || null, ...send } : { every: null });
        await onSaved();
      }}
    >
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Repeats">
          <select className="input" value={unit} onChange={(event) => setUnit(event.target.value as typeof unit)}>
            <option value="">No</option>
            <option value="day">Days</option>
            <option value="week">Weeks</option>
            <option value="month">Months</option>
            <option value="year">Years</option>
          </select>
        </Field>
        {unit && (
          <>
            <Field label="Every">
              <input className="input" type="number" name="every" min={1} max={365} required defaultValue={current.repeatEvery ?? 1} />
            </Field>
            <Field label="Last date (optional)">
              <input className="input" type="date" name="until" defaultValue={current.repeatUntil ?? ''} />
            </Field>
          </>
        )}
      </div>
      {unit && autoSend !== undefined && (
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" name="autoSend" defaultChecked={autoSend} /> Mark each copy as sent and email it automatically
        </label>
      )}
      <p className="text-xs text-slate-500">
        Dates are counted from this record. Copies are made as they fall due; invoices arrive as drafts unless they are sent automatically.
      </p>
    </Form>
  );
}
