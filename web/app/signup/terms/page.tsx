'use client';

// The operator's terms of use and privacy notice, as accepted at sign-up.
import Link from 'next/link';
import { Alert } from '@/components/ui';
import { useApi } from '@/lib/api';

export default function SignupTermsPage() {
  const legal = useApi<{ terms: string; privacy: string; version: string }>('/platform/legal');

  return (
    <main className="mx-auto max-w-2xl space-y-4 p-4 md:p-8">
      <Link className="text-sm text-indigo-700 hover:underline" href="/signup">
        Back to sign-up
      </Link>
      <Alert>{legal.error}</Alert>
      {legal.data &&
        (legal.data.version ? (
          (
            [
              ['terms', 'Terms of use', legal.data.terms],
              ['privacy', 'Privacy notice', legal.data.privacy],
            ] as const
          ).map(([id, title, body]) => (
            <section key={id} id={id} className="card space-y-2">
              <h1 className="text-lg font-semibold">{title}</h1>
              {/* Shown as plain text: nothing in it is run. */}
              <p className="whitespace-pre-wrap text-sm">{body}</p>
            </section>
          ))
        ) : (
          <p className="text-sm">Not published yet.</p>
        ))}
    </main>
  );
}
