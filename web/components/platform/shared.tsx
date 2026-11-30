// Small pieces of the super admin screen.
import { Field } from '@/components/ui';
import { when } from '@/lib/format';

export const size = (bytes: number | null) =>
  bytes === null ? '—' : bytes < 1024 * 1024 ? `${Math.ceil(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
export const moment = (value: string | null) => (value ? when(value) : '—');
export const STATUS = { creating: 'Not finished', active: 'On', suspended: 'Switched off' };

export const CodeField = () => (
  <Field label="6 digit code from your authenticator (a new one)">
    <input className="input block max-w-sm" name="code" inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" maxLength={6} required />
  </Field>
);

export interface Entry {
  id: number;
  at: string;
  email: string;
  action: string;
  detail: string;
}

export function Entries({ entries }: { entries: Entry[] }) {
  return (
    <ul className="space-y-1 text-sm">
      {entries.map((entry) => (
        <li key={entry.id}>
          {entry.action} {entry.detail}
          <span className="text-xs text-slate-500">
            {' '}
            · {entry.email} · {when(entry.at)}
          </span>
        </li>
      ))}
    </ul>
  );
}
