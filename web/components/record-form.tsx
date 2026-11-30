'use client';

// A form described by a list of fields, for the staffing screens.
import { Field, Form } from '@/components/ui';

export interface FieldSpec {
  name: string;
  label: string;
  type?: 'text' | 'email' | 'date' | 'datetime' | 'number' | 'money' | 'textarea' | 'select' | 'checkbox' | 'tags';
  /** Choices of a select. An empty first choice is added unless the field is required. */
  options?: [value: string | number, label: string][];
  /** A select whose value is a record's number. */
  numeric?: boolean;
  required?: boolean;
  wide?: boolean;
}

export type Values = Record<string, unknown>;

function read(fields: FieldSpec[], form: HTMLFormElement): Values {
  const data = new FormData(form);
  return Object.fromEntries(
    fields.map((field) => {
      const raw = String(data.get(field.name) ?? '').trim();
      if (field.type === 'checkbox') return [field.name, data.has(field.name)];
      // The box holds the time on this computer; the server is given the moment.
      if (field.type === 'datetime') return [field.name, raw ? new Date(raw).toISOString() : null];
      if (field.type === 'tags') return [field.name, raw.split(',').map((tag) => tag.trim()).filter(Boolean)];
      if (field.type === 'number' || field.numeric) return [field.name, raw === '' ? null : Number(raw)];
      return [field.name, raw];
    }),
  );
}

export function RecordForm({
  fields,
  values = {},
  submit = 'Save',
  done,
  onSave,
  children,
}: {
  fields: FieldSpec[];
  values?: object;
  submit?: string;
  done?: string;
  onSave: (values: Values, form: HTMLFormElement) => Promise<unknown>;
  /** Anything extra the form holds, below the listed fields. */
  children?: React.ReactNode;
}) {
  const current = values as Values;
  return (
    <Form submit={submit} done={done} onSubmit={async (_, form) => onSave(read(fields, form), form)}>
      <div className="grid gap-3 sm:grid-cols-2">
        {fields.map((field) => {
          const value = current[field.name];
          const common = { className: 'input', name: field.name, required: field.required };
          const text = Array.isArray(value) ? value.join(', ') : ((value as string | number | null | undefined) ?? '');
          if (field.type === 'checkbox') {
            return (
              <label key={field.name} className="flex items-center gap-2 text-sm">
                <input type="checkbox" name={field.name} defaultChecked={value === undefined ? true : !!value} /> {field.label}
              </label>
            );
          }
          // A saved choice that is no longer offered (an inactive client, a closed order) stays selected
          // rather than being swapped for another one on the next save.
          const offered = field.options ?? [];
          const choicesShown: [string | number, string][] =
            text === '' || offered.some(([option]) => String(option) === String(text)) ? offered : [[text, 'Current choice (not in the list)'], ...offered];
          return (
            <div key={field.name} className={field.wide || field.type === 'textarea' ? 'sm:col-span-2' : ''}>
              <Field label={field.label}>
                {field.type === 'textarea' ? (
                  <textarea {...common} rows={3} defaultValue={text} />
                ) : field.type === 'select' ? (
                  <select {...common} defaultValue={text}>
                    {(!field.required || text === '') && <option value="">{field.required ? 'Choose…' : '—'}</option>}
                    {choicesShown.map(([option, label]) => (
                      <option key={option} value={option}>
                        {label}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    {...common}
                    defaultValue={text}
                    type={field.type === 'datetime' ? 'datetime-local' : field.type === 'email' || field.type === 'date' || field.type === 'number' ? field.type : 'text'}
                    step={field.type === 'number' ? 'any' : undefined}
                    inputMode={field.type === 'money' ? 'decimal' : undefined}
                  />
                )}
              </Field>
            </div>
          );
        })}
      </div>
      {children}
    </Form>
  );
}

export const choices = (list: { id: number; name: string }[] | undefined): [number, string][] => (list ?? []).map((item) => [item.id, item.name]);

/** The search words a link from elsewhere asked for. */
export const startSearch = () => (typeof window === 'undefined' ? '' : (new URLSearchParams(window.location.search).get('search') ?? ''));
