'use client';

// The company's privacy notice and terms, readable without signing in.
import { Alert } from '@/components/ui';
import { useApi } from '@/lib/api';

export default function LegalPage() {
  const legal = useApi<{ companyName?: string; privacyPolicy?: string; termsOfUse?: string }>('/public/legal');
  return (
    <main className="mx-auto max-w-2xl space-y-4 p-4">
      <h1 className="text-xl font-semibold">{legal.data?.companyName || 'Privacy and terms'}</h1>
      <Alert>{legal.error}</Alert>
      {(
        [
          ['Privacy notice', legal.data?.privacyPolicy],
          ['Terms of use', legal.data?.termsOfUse],
        ] as const
      ).map(([title, body]) => (
        <section key={title} className="card space-y-2">
          <h2 className="font-semibold">{title}</h2>
          <p className="whitespace-pre-wrap text-sm">{body || 'Not published yet.'}</p>
        </section>
      ))}
    </main>
  );
}
