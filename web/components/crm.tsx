'use client';

// Pieces shared by the customer and lead screens.
import { useState } from 'react';
import { Alert, Field, Form, useCan, useMe, when } from '@/components/ui';
import { api } from '@/lib/api';

export interface CustomField {
  id: number;
  entity: 'customer' | 'contact' | 'lead' | 'project' | 'task' | 'ticket';
  label: string;
  type: 'text' | 'textarea' | 'number' | 'date' | 'select' | 'checkbox';
  options: string[];
  required: boolean;
  active: boolean;
  position: number;
}
export interface Named {
  id: number;
  name: string;
}
export interface Lookups {
  staff: Named[];
  groups: Named[];
  statuses: (Named & { color: string; position: number })[];
  sources: Named[];
  fields: CustomField[];
  tags: string[];
}
export interface Note {
  id: number;
  body: string;
  createdAt: string;
  createdBy: number | null;
  author: string | null;
}
export type Custom = Record<string, string | boolean>;

const activeFields = (lookups: Pick<Lookups, 'fields'>, entity: CustomField['entity']) => lookups.fields.filter((f) => f.entity === entity && f.active);

export function CustomInputs({ lookups, entity, values = {} }: { lookups: Pick<Lookups, 'fields'>; entity: CustomField['entity']; values?: Custom }) {
  return activeFields(lookups, entity).map((field) => {
    const name = `custom:${field.id}`;
    const value = values[field.id];
    if (field.type === 'checkbox') {
      return (
        <label key={field.id} className="flex items-center gap-2 text-sm">
          <input type="checkbox" name={name} defaultChecked={value === true} required={field.required} /> {field.label}
        </label>
      );
    }
    const common = { className: 'input', name, required: field.required, defaultValue: (value as string) ?? '' };
    return (
      <Field key={field.id} label={field.label}>
        {field.type === 'textarea' ? (
          <textarea {...common} rows={3} />
        ) : field.type === 'select' ? (
          <select {...common}>
            <option value="">—</option>
            {field.options.map((option) => (
              <option key={option}>{option}</option>
            ))}
          </select>
        ) : (
          <input {...common} type={field.type} step={field.type === 'number' ? 'any' : undefined} />
        )}
      </Field>
    );
  });
}

export const readCustom = (lookups: Pick<Lookups, 'fields'>, entity: CustomField['entity'], form: HTMLFormElement): Custom => {
  const data = new FormData(form);
  return Object.fromEntries(
    activeFields(lookups, entity).map((field) => [
      field.id,
      field.type === 'checkbox' ? data.has(`custom:${field.id}`) : String(data.get(`custom:${field.id}`) ?? ''),
    ]),
  );
};

export const readTags = (value: string) =>
  value
    .split(',')
    .map((tag) => tag.trim())
    .filter(Boolean);

export function Tags({ tags }: { tags: string[] }) {
  return (
    <span className="flex flex-wrap gap-1">
      {tags.map((tag) => (
        <span key={tag} className="rounded bg-slate-100 px-1.5 py-0.5 text-xs text-slate-600">
          {tag}
        </span>
      ))}
    </span>
  );
}

/** Which column a list is sorted by. `query` is empty until a heading is pressed, keeping the list's own order. */
export function useSort(onChange?: () => void) {
  const [sort, setSort] = useState<{ by: string; dir: 'asc' | 'desc' } | null>(null);
  return {
    query: sort ? `&sort=${sort.by}&dir=${sort.dir}` : '',
    by: sort?.by,
    dir: sort?.dir,
    toggle: (by: string) => {
      setSort({ by, dir: sort?.by === by && sort.dir === 'asc' ? 'desc' : 'asc' });
      onChange?.();
    },
  };
}

export function SortTh({ sort, by, children }: { sort: ReturnType<typeof useSort>; by: string; children: React.ReactNode }) {
  return (
    <th aria-sort={sort.by === by ? (sort.dir === 'asc' ? 'ascending' : 'descending') : undefined}>
      <button type="button" className="font-semibold hover:underline" onClick={() => sort.toggle(by)}>
        {children}
        {sort.by === by && <span aria-hidden="true"> {sort.dir === 'asc' ? '↑' : '↓'}</span>}
      </button>
    </th>
  );
}

export function Pager({ page, total, onPage }: { page: number; total: number; onPage: (page: number) => void }) {
  const pages = Math.max(1, Math.ceil(total / 50));
  return (
    <div className="flex items-center gap-3 pt-3 text-sm">
      <button className="btn-light" disabled={page <= 1} onClick={() => onPage(page - 1)}>
        Previous
      </button>
      <span>
        Page {page} of {pages} · {total} in total
      </span>
      <button className="btn-light" disabled={page >= pages} onClick={() => onPage(page + 1)}>
        Next
      </button>
    </div>
  );
}

export function Panel({ title, onClose, children }: { title: string; onClose?: () => void; children: React.ReactNode }) {
  return (
    <section className="card space-y-3">
      <div className="flex items-center justify-between gap-3">
        <h2 className="font-semibold">{title}</h2>
        {onClose && (
          <button type="button" className="btn-light" onClick={onClose}>
            Close
          </button>
        )}
      </div>
      {children}
    </section>
  );
}

export function ImportCsv<Result>({
  path,
  columns,
  template,
  describe,
  check,
  onDone,
  onClose,
}: {
  /** The server can say what an import would do without keeping anything. */
  check?: boolean;
  path: string;
  columns: string;
  /** A file name: offers an empty file with the column names to fill in. */
  template?: string;
  /** Words for what the server did. */
  describe?: (result: Result) => string;
  onDone: () => void;
  onClose: () => void;
}) {
  const [note, setNote] = useState('');
  const [problems, setProblems] = useState<string[]>([]);
  return (
    <Panel title="Import from CSV" onClose={onClose}>
      <p className="text-sm text-slate-500">
        First row: column names. Recognised: {columns}. Up to 1000 rows. If any row is wrong, nothing is imported.
      </p>
      {template && (
        <a className="text-sm text-indigo-700 hover:underline" href={`data:text/csv;charset=utf-8,${encodeURIComponent(columns.replace(/ /g, ''))}`} download={template}>
          Download an empty file with these columns
        </a>
      )}
      <Alert kind="ok">{note}</Alert>
      {problems.length > 0 && (
        <ul className="rounded-md bg-amber-100 p-2 text-sm">
          {problems.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      )}
      <Form
        submit="Import"
        onSubmit={async (_, form) => {
          setNote('');
          setProblems([]);
          const result = await api<Result>(path, 'POST', new FormData(form));
          setNote(describe ? describe(result) : 'Imported.');
          setProblems((result as { warnings?: string[] }).warnings ?? []);
          form.reset();
          onDone();
        }}
      >
        <input className="block text-sm" type="file" name="file" accept=".csv,text/csv" required aria-label="CSV file" />
        {check && (
          <button
            type="button"
            className="btn-light"
            onClick={async (event) => {
              const form = event.currentTarget.form!;
              if (!form.reportValidity()) return;
              setNote('');
              try {
                const result = await api<{ imported: number; errors: string[]; warnings: string[] }>(`${path}?dryRun=true`, 'POST', new FormData(form));
                setNote(`Nothing saved yet. ${result.imported} row(s) can be imported, ${result.errors.length} have errors.`);
                setProblems([...result.errors, ...result.warnings]);
              } catch (reason) {
                setProblems([(reason as Error).message]);
              }
            }}
          >
            Check the file first
          </button>
        )}
      </Form>
    </Panel>
  );
}

export function Notes({ path, notes, onChange }: { path: string; notes: Note[]; onChange: () => void }) {
  const { me } = useMe();
  const [error, setError] = useState('');
  const [editing, setEditing] = useState<number | null>(null);
  return (
    <Panel title="Notes">
      <Form
        submit="Add note"
        onSubmit={async (values, form) => {
          await api(`${path}/notes`, 'POST', { body: values.body });
          form.reset();
          onChange();
        }}
      >
        <textarea className="input" name="body" rows={3} required aria-label="New note" />
      </Form>
      <Alert>{error}</Alert>
      <ul className="space-y-3">
        {notes.map((note) => (
          <li key={note.id} className="border-t border-slate-100 pt-3 text-sm">
            {editing === note.id ? (
              <Form
                submit="Save note"
                onSubmit={async (values) => {
                  await api(`${path}/notes/${note.id}`, 'PATCH', { body: values.body });
                  setEditing(null);
                  onChange();
                }}
              >
                <textarea className="input" name="body" rows={3} required aria-label="Note" defaultValue={note.body} />
              </Form>
            ) : (
              <p className="whitespace-pre-wrap">{note.body}</p>
            )}
            <p className="mt-1 text-xs text-slate-500">
              {note.author ?? 'Someone'} · {when(note.createdAt)}
              {(me.isAdmin || note.createdBy === me.id) && (
                <button className="ml-2 text-indigo-700 hover:underline" onClick={() => setEditing(editing === note.id ? null : note.id)}>
                  {editing === note.id ? 'Cancel' : 'Edit'}
                </button>
              )}
              {(me.isAdmin || note.createdBy === me.id) && (
                <button
                  className="ml-2 text-red-700 hover:underline"
                  onClick={async () => {
                    if (!window.confirm('Delete this note?')) return;
                    await api(`${path}/notes/${note.id}`, 'DELETE').catch((reason: Error) => setError(reason.message));
                    onChange();
                  }}
                >
                  Delete
                </button>
              )}
            </p>
          </li>
        ))}
      </ul>
    </Panel>
  );
}

export function DeleteRecord({ label, feature, path, back }: { label: string; feature: string; path: string; back: string }) {
  const can = useCan();
  const [error, setError] = useState('');
  if (!can(feature, 'delete')) return null;
  return (
    <div className="space-y-2">
      <Alert>{error}</Alert>
      <button
        className="text-sm text-red-700 hover:underline"
        onClick={async () => {
          if (!window.confirm(`Delete "${label}"? Its notes, files and linked details go too. This cannot be undone.`)) return;
          try {
            await api(path, 'DELETE');
            window.location.assign(back);
          } catch (reason) {
            setError((reason as Error).message);
          }
        }}
      >
        Delete {label}
      </button>
    </div>
  );
}
