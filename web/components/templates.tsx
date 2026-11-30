'use client';

// Saved wording for a text box. Sits inside a form and fills the box named `target`.
import { useState } from 'react';
import { Alert, useCan } from '@/components/ui';
import { api, useApi } from '@/lib/api';

export interface Template {
  id: number;
  name: string;
  body: string;
}

const FEATURE = { contract: 'contracts', terms: 'invoices' } as const;

export function TemplateBar({ kind, target }: { kind: keyof typeof FEATURE; target: string }) {
  const can = useCan();
  const list = useApi<Template[]>(`/templates?kind=${kind}`);
  const [error, setError] = useState('');
  const box = (element: HTMLElement) => element.closest('form')!.elements.namedItem(target) as HTMLTextAreaElement;

  return (
    <div className="flex flex-wrap items-center gap-3 text-sm">
      <Alert>{error}</Alert>
      {(list.data?.length ?? 0) > 0 && (
        <select
          className="input w-auto"
          aria-label="Use a template"
          value=""
          onChange={(event) => {
            const template = list.data!.find((item) => item.id === Number(event.target.value));
            const area = box(event.target);
            if (template && (!area.value.trim() || window.confirm('Replace the text with this template?'))) area.value = template.body;
          }}
        >
          <option value="">Use a template…</option>
          {list.data!.map((template) => (
            <option key={template.id} value={template.id}>
              {template.name}
            </option>
          ))}
        </select>
      )}
      {(can(FEATURE[kind], 'create') || can(FEATURE[kind], 'edit')) && (
        <button
          type="button"
          className="text-indigo-700 hover:underline"
          onClick={async (event) => {
            const body = box(event.currentTarget).value.trim();
            if (!body) return setError('Write the text first');
            const name = window.prompt('Template name (an existing name is replaced)')?.trim();
            if (!name) return;
            setError('');
            await api('/templates', 'POST', { kind, name, body }).catch((reason: Error) => setError(reason.message));
            await list.reload();
          }}
        >
          Save as template
        </button>
      )}
    </div>
  );
}

/** Adds a saved list to a task, one item per line. */
export function ChecklistTemplates({ taskPath, current, onAdded }: { taskPath: string; current: string[]; onAdded: () => unknown }) {
  const can = useCan();
  const list = useApi<Template[]>('/templates?kind=checklist');
  const [error, setError] = useState('');
  return (
    <div className="flex flex-wrap items-center gap-3 text-sm">
      <Alert>{error}</Alert>
      {(list.data?.length ?? 0) > 0 && (
        <select
          className="input w-auto"
          aria-label="Add a saved checklist"
          value=""
          onChange={async (event) => {
            setError('');
            await api(`${taskPath}/checklist/template`, 'POST', { templateId: Number(event.target.value) }).catch((reason: Error) =>
              setError(reason.message),
            );
            await onAdded();
          }}
        >
          <option value="">Add a saved checklist…</option>
          {list.data!.map((template) => (
            <option key={template.id} value={template.id}>
              {template.name}
            </option>
          ))}
        </select>
      )}
      {current.length > 0 && (can('tasks', 'create') || can('tasks', 'edit')) && (
        <button
          type="button"
          className="text-indigo-700 hover:underline"
          onClick={async () => {
            const name = window.prompt('Checklist name (an existing name is replaced)')?.trim();
            if (!name) return;
            setError('');
            await api('/templates', 'POST', { kind: 'checklist', name, body: current.join('\n') }).catch((reason: Error) => setError(reason.message));
            await list.reload();
          }}
        >
          Save this checklist
        </button>
      )}
    </div>
  );
}
