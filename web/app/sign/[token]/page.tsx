'use client';

// Public page: no sign-in. The long random link is what grants access.
import { useParams } from 'next/navigation';
import { Alert, Field, Form, when } from '@/components/ui';
import { api, useApi } from '@/lib/api';
import { date, setCompanyFormat } from '@/lib/format';
import { Logo } from '@/components/logo';
import { SignaturePad } from '@/components/signature-pad';

interface Shown {
  subject: string;
  content: string;
  value: string;
  currency: string;
  startDate: string;
  endDate: string | null;
  customer: string;
  company: string | null;
  status: 'sent' | 'signed';
  signedName: string | null;
  fingerprint: string;
  profile: Record<string, string>;
}

export default function SignPage() {
  const { token } = useParams<{ token: string }>();
  const contract = useApi<Shown>(`/public/contracts/${token}`);
  const data = contract.data;
  setCompanyFormat(data?.profile);

  return (
    <main className="mx-auto max-w-2xl space-y-4 p-4">
      {/* Keeps the private link from being sent to any site the reader visits next. */}
      <meta name="referrer" content="no-referrer" />
      <Alert>{contract.error}</Alert>
      {data && (
        <>
          <div className="card space-y-3">
            <Logo company={data.profile} />
            <p className="text-sm text-slate-500">
              {data.company || 'Contract'} · for {data.customer}
            </p>
            <h1 className="text-xl font-semibold">{data.subject}</h1>
            <p className="text-sm text-slate-600">
              Value {data.currency} {data.value} · from {date(data.startDate)}
              {data.endDate && ` to ${date(data.endDate)}`}
            </p>
            <div className="whitespace-pre-wrap border-t border-slate-200 pt-3 text-sm">{data.content}</div>
          </div>
          {data.status === 'signed' ? (
            <Alert kind="ok">Signed by {data.signedName}. You can close this page.</Alert>
          ) : (
            <div className="card">
              <Form
                key={data.fingerprint}
                submit="Sign contract"
                onSubmit={async (values) => {
                  await api(`/public/contracts/${token}`, 'POST', {
                    name: values.name,
                    agree: values.agree === 'on',
                    fingerprint: data.fingerprint,
                    signature: values.signature,
                  });
                  await contract.reload();
                }}
              >
                <Field label="Type your full name">
                  <input className="input" name="name" required minLength={2} autoComplete="name" />
                </Field>
                <SignaturePad />
                <label className="flex items-start gap-2 text-sm">
                  <input type="checkbox" name="agree" required className="mt-1" />
                  <span>I have read this contract, I agree to it, and I am authorised to sign it. Today is {when(new Date().toISOString())}.</span>
                </label>
              </Form>
            </div>
          )}
        </>
      )}
    </main>
  );
}
