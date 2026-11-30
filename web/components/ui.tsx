'use client';

import { createContext, useContext, useState } from 'react';

export interface Me {
  id: number;
  email: string;
  firstName: string;
  lastName: string;
  isAdmin: boolean;
  role: string | null;
  totpEnabled: boolean;
  signature: string;
  phone: string;
  emailNotifications: boolean;
  lastLoginAt: string | null;
  photo: string | null;
  permissions: Record<string, string[]>;
  company: Record<string, string>;
}

export const MeContext = createContext<{ me: Me; reload: () => Promise<void> } | null>(null);
export const useMe = () => useContext(MeContext)!;

/** Only for hiding controls. The API enforces every permission itself. */
export function useCan() {
  const { me } = useMe();
  return (feature: string, action: string) => me.isAdmin || (me.permissions[feature]?.includes(action) ?? false);
}

export function Page({ title, action, children }: { title: string; action?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-4">
        <h1 className="text-xl font-semibold">{title}</h1>
        {action}
      </div>
      {children}
    </div>
  );
}

export function Alert({ kind = 'error', children }: { kind?: 'error' | 'ok'; children: React.ReactNode }) {
  if (!children) return null;
  const tone = kind === 'error' ? 'border-red-200 bg-red-50 text-red-700' : 'border-green-200 bg-green-50 text-green-700';
  return (
    <p role="alert" className={`rounded-md border px-3 py-2 text-sm ${tone}`}>
      {children}
    </p>
  );
}

export function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block space-y-1 text-sm">
      <span className="font-medium text-slate-700">{label}</span>
      {children}
    </label>
  );
}

/** A form that blocks double submits and shows the server's error or a success note. */
export function Form({
  onSubmit,
  submit,
  done,
  children,
}: {
  onSubmit: (values: Record<string, string>, form: HTMLFormElement) => Promise<unknown>;
  submit: string;
  done?: string;
  children: React.ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [ok, setOk] = useState('');
  return (
    <form
      className="space-y-3"
      onSubmit={async (event) => {
        event.preventDefault();
        const form = event.currentTarget;
        setBusy(true);
        setError('');
        setOk('');
        try {
          await onSubmit(Object.fromEntries(new FormData(form)) as Record<string, string>, form);
          setOk(done ?? '');
        } catch (reason) {
          setError((reason as Error).message);
        } finally {
          setBusy(false);
        }
      }}
    >
      {children}
      <Alert>{error}</Alert>
      <Alert kind="ok">{ok}</Alert>
      <button className="btn" disabled={busy}>
        {busy ? 'Working…' : submit}
      </button>
    </form>
  );
}

export const fullName = (person: { firstName: string; lastName: string } | null) =>
  person ? `${person.firstName} ${person.lastName}` : 'System';

export { when } from '@/lib/format';
