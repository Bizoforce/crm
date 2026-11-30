'use client';

// A company asks for its own CRM. Shown at the platform's address only.
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { Turnstile } from '@/components/captcha';
import { Alert, Field, Form } from '@/components/ui';
import { api, useApi } from '@/lib/api';

const suggest = (company: string) =>
  company
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^[^a-z]+|-+$/g, '')
    .slice(0, 32);

export default function SignupPage() {
  const where = useApi<{ multi: boolean; company: string | null; captcha: string; signupOpen: boolean }>('/platform/where');
  const legal = useApi<{ version: string }>('/platform/legal');
  // A solved "I am human" box can be used once, so a failed try draws a new one.
  const [attempt, setAttempt] = useState(0);
  const [company, setCompany] = useState('');
  const [slug, setSlug] = useState('');
  const [chosen, setChosen] = useState(false);
  const [check, setCheck] = useState<{ available: boolean; problem: string | null; address: string } | null>(null);
  const [sent, setSent] = useState(false);
  const address = chosen ? slug : suggest(company);

  useEffect(() => {
    setCheck(null);
    if (address.length < 3) return;
    // Asked once typing pauses.
    const timer = setTimeout(() => {
      api<{ available: boolean; problem: string | null; address: string }>(`/platform/address/${encodeURIComponent(address)}`)
        .then(setCheck)
        .catch(() => {});
    }, 500);
    return () => clearTimeout(timer);
  }, [address]);

  if (where.data && (!where.data.multi || where.data.company)) {
    return (
      <main className="mx-auto max-w-sm p-8">
        <p className="text-sm">
          Sign-up is not offered here.{' '}
          <Link className="text-indigo-700 hover:underline" href="/login">
            Sign in
          </Link>
        </p>
      </main>
    );
  }

  return (
    <main className="mx-auto max-w-md p-4 md:p-8">
      <div className="card space-y-3">
        <h1 className="text-xl font-semibold">Create your CRM</h1>
        {sent ? (
          <p className="text-sm">Check your email and open the link we sent, within 24 hours. If nothing arrives, look in spam.</p>
        ) : (legal.data && !legal.data.version) || where.data?.signupOpen === false ? (
          <p className="text-sm">Sign-up is not open yet.</p>
        ) : (
          <Form
            submit="Send confirmation email"
            onSubmit={async (values) => {
              try {
                await api('/platform/signup', 'POST', {
                  firstName: values.firstName,
                  lastName: values.lastName,
                  email: values.email,
                  website: values.website,
                  captcha: values.captcha,
                  accept: values.accept ? legal.data?.version : '',
                  company,
                  slug: address,
                });
                setSent(true);
              } catch (reason) {
                setAttempt((count) => count + 1);
                throw reason;
              }
            }}
          >
            <Field label="Company name">
              <input className="input" required minLength={2} maxLength={100} value={company} onChange={(e) => setCompany(e.target.value)} />
            </Field>
            <Field label="Your CRM address">
              <input
                className="input"
                required
                minLength={3}
                maxLength={32}
                value={address}
                onChange={(e) => {
                  setChosen(true);
                  setSlug(e.target.value.toLowerCase());
                }}
              />
            </Field>
            {check && (
              <p className={`text-xs ${check.available ? 'text-green-700' : 'text-red-700'}`}>
                {check.available ? `Your address will be ${check.address}` : check.problem}
              </p>
            )}
            <div className="grid grid-cols-2 gap-3">
              <Field label="First name">
                <input className="input" name="firstName" required maxLength={100} />
              </Field>
              <Field label="Last name">
                <input className="input" name="lastName" required maxLength={100} />
              </Field>
            </div>
            <Field label="Your email">
              <input className="input" name="email" type="email" required />
            </Field>
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" name="accept" required className="mt-1" />
              <span>
                I accept the{' '}
                <a className="text-indigo-700 hover:underline" href="/signup/terms" target="_blank" rel="noopener">
                  terms of use and privacy notice
                </a>{' '}
                on behalf of my company.
              </span>
            </label>
            <Turnstile key={attempt} siteKey={where.data?.captcha} />
            {/* Hidden from people; anything typed here marks the sender as a bot. */}
            <input type="text" name="website" tabIndex={-1} autoComplete="off" aria-hidden="true" className="hidden" />
          </Form>
        )}
        <Alert>{where.error}</Alert>
      </div>
    </main>
  );
}
