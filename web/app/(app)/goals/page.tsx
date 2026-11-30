'use client';

import { useState } from 'react';
import { Panel, type Named } from '@/components/crm';
import { Alert, Field, Form, Page, useCan } from '@/components/ui';
import { today } from '@/components/work';
import { api, useApi } from '@/lib/api';
import { date } from '@/lib/format';

interface Goal {
  id: number;
  title: string;
  kind: string;
  target: string;
  achieved: string;
  percent: number;
  currency: string | null;
  person: string | null;
  startDate: string;
  endDate: string;
  currencyId: number | null;
  staffId: number | null;
}
const KIND: Record<string, string> = {
  invoiced: 'Amount invoiced',
  collected: 'Money collected',
  new_leads: 'New leads',
  tasks_completed: 'Tasks completed',
  tickets_opened: 'Tickets opened',
  leads_converted: 'Leads converted',
  new_customers: 'New customers',
};

function GoalForm({ goal, onSaved }: { goal?: Goal; onSaved: () => Promise<void> }) {
  const choices = useApi<{ staff: Named[]; currencies: { id: number; code: string }[] }>('/extras/goals/choices');
  return (
    <Form
      // Remounts once the choices arrive, so the saved currency and person can be selected.
      key={choices.data ? 'ready' : 'loading'}
      submit={goal ? 'Save goal' : 'Add goal'}
      onSubmit={async (values, form) => {
        await api(goal ? `/extras/goals/${goal.id}` : '/extras/goals', goal ? 'PUT' : 'POST', {
          title: values.title,
          kind: values.kind,
          target: values.target,
          currencyId: values.currencyId ? Number(values.currencyId) : null,
          staffId: values.staffId ? Number(values.staffId) : null,
          startDate: values.startDate,
          endDate: values.endDate,
        });
        if (!goal) form.reset();
        await onSaved();
      }}
    >
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Title">
          <input className="input" name="title" required defaultValue={goal?.title} />
        </Field>
        <Field label="Measure">
          <select className="input" name="kind" defaultValue={goal?.kind}>
            {Object.entries(KIND).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Target">
          <input className="input" name="target" required inputMode="decimal" defaultValue={goal?.target} />
        </Field>
        <Field label="Currency (money goals)">
          <select className="input" name="currencyId" defaultValue={goal?.currencyId ?? undefined}>
            {choices.data?.currencies.map((c) => (
              <option key={c.id} value={c.id}>
                {c.code}
              </option>
            ))}
          </select>
        </Field>
        <Field label="For">
          <select className="input" name="staffId" defaultValue={goal?.staffId ?? ''}>
            <option value="">Whole company</option>
            {choices.data?.staff.map((person) => (
              <option key={person.id} value={person.id}>
                {person.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="From">
          <input className="input" type="date" name="startDate" required defaultValue={goal?.startDate ?? `${today().slice(0, 8)}01`} />
        </Field>
        <Field label="To">
          <input className="input" type="date" name="endDate" required defaultValue={goal?.endDate ?? `${today().slice(0, 4)}-12-31`} />
        </Field>
      </div>
    </Form>
  );
}

export default function GoalsPage() {
  const can = useCan();
  const goals = useApi<Goal[]>('/extras/goals');
  const [error, setError] = useState('');
  const [editing, setEditing] = useState<Goal | null>(null);
  return (
    <Page title="Goals">
      <Alert>{goals.error || error}</Alert>
      <div className="grid gap-3 md:grid-cols-2">
        {goals.data?.map((goal) => (
          <div key={goal.id} className="card space-y-2 text-sm">
            <div className="flex justify-between gap-2">
              <p className="font-semibold">{goal.title}</p>
              {can('goals', 'edit') && (
                <button className="ml-auto text-indigo-700 hover:underline" onClick={() => setEditing(goal)}>
                  Edit
                </button>
              )}
              {can('goals', 'edit') && (
                <button
                  className="text-red-700 hover:underline"
                  onClick={async () => {
                    if (!window.confirm(`Delete "${goal.title}"?`)) return;
                    await api(`/extras/goals/${goal.id}`, 'DELETE').catch((reason: Error) => setError(reason.message));
                    await goals.reload();
                  }}
                >
                  Delete
                </button>
              )}
            </div>
            <p className="text-slate-500">
              {KIND[goal.kind]} · {goal.person ?? 'Whole company'} · {date(goal.startDate)} to {date(goal.endDate)}
            </p>
            <progress className="w-full" max={100} value={goal.percent} aria-label={`${goal.title} progress`} />
            <p>
              {goal.currency} {goal.achieved} of {goal.target} ({goal.percent}%)
            </p>
          </div>
        ))}
      </div>
      {goals.data?.length === 0 && <p className="text-sm text-slate-500">No goals yet.</p>}
      {can('goals', 'edit') && (
        <Panel title={editing ? 'Edit goal' : 'New goal'} onClose={editing ? () => setEditing(null) : undefined}>
          <GoalForm
            key={editing?.id ?? 'new'}
            goal={editing ?? undefined}
            onSaved={async () => {
              setEditing(null);
              await goals.reload();
            }}
          />
        </Panel>
      )}
    </Page>
  );
}
