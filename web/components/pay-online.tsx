'use client';

// The "Pay now" box under an unpaid invoice, in the portal and on the private view link.
import { useState } from 'react';
import { money } from '@/components/sales';
import { Alert, Field } from '@/components/ui';
import { api, useApi } from '@/lib/api';

interface Provider {
  key: string;
  label: string;
  recommended: boolean;
  needsPhone: boolean;
}
type Checkout = { url: string } | { form: { action: string; fields: Record<string, string> } };

function go(checkout: Checkout) {
  if ('url' in checkout) return window.location.assign(checkout.url);
  const form = document.createElement('form');
  form.method = 'post';
  form.action = checkout.form.action;
  for (const [name, value] of Object.entries(checkout.form.fields)) {
    const input = document.createElement('input');
    input.type = 'hidden';
    input.name = name;
    input.value = value;
    form.appendChild(input);
  }
  document.body.appendChild(form);
  form.submit();
}

export function PayOnline({ source, currency, balance }: { source: string; currency: string; balance: string }) {
  const providers = useApi<Provider[]>(`/public/payments/providers?currency=${currency}`);
  const [chosen, setChosen] = useState('');
  const [phone, setPhone] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const list = providers.data ?? [];
  if (list.length === 0) return null;
  const current = list.find((item) => item.key === chosen) ?? list[0];

  return (
    <div className="card max-w-md space-y-3 print:hidden">
      <h2 className="font-semibold">Pay {money(balance, currency)} online</h2>
      <fieldset className="space-y-1 text-sm">
        <legend className="sr-only">How to pay</legend>
        {list.map((item) => (
          <label key={item.key} className="flex items-center gap-2">
            <input type="radio" name="provider" checked={current.key === item.key} onChange={() => setChosen(item.key)} />
            {item.label}
            {item.recommended && <span className="rounded bg-green-100 px-1.5 text-xs text-green-800">Recommended</span>}
          </label>
        ))}
      </fieldset>
      {current.needsPhone && (
        <Field label="Your phone number (digits only)">
          <input className="input" inputMode="tel" value={phone} onChange={(event) => setPhone(event.target.value.replace(/[^\d+]/g, ''))} />
        </Field>
      )}
      <Alert>{error}</Alert>
      <button
        className="btn"
        disabled={busy || (current.needsPhone && phone.length < 8)}
        onClick={async () => {
          setBusy(true);
          setError('');
          try {
            go(await api<Checkout>(`${source}/pay`, 'POST', { provider: current.key, phone: current.needsPhone ? phone : '' }));
          } catch (reason) {
            setError((reason as Error).message);
            setBusy(false);
          }
        }}
      >
        {busy ? 'Opening…' : 'Pay now'}
      </button>
      <p className="text-xs text-slate-500">You pay on {current.label}’s own page. Card and bank details are never seen by us.</p>
    </div>
  );
}
