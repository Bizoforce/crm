'use client';

import { useState } from 'react';
import { Alert, Field, Form, Page, useMe } from '@/components/ui';
import { api, useApi } from '@/lib/api';

interface Gateway {
  key: string;
  label: string;
  recommended: boolean;
  enabled: boolean;
  mode: 'test' | 'live';
  fields: { name: string; label: string; secret: boolean; saved: boolean; value: string }[];
}

const WHERE: Record<string, string> = {
  razorpay: 'Razorpay dashboard → Account & Settings → API keys. UPI, cards, net banking and wallets.',
  stripe: 'Stripe dashboard → Developers → API keys. Cards, including international.',
  paypal: 'developer.paypal.com → Apps & Credentials. Not for INR; use it for foreign currencies.',
  cashfree: 'Cashfree dashboard → Developers → API keys. INR only.',
  payu: 'PayU dashboard → Payment Gateway → Key and Salt. INR only.',
};

function One({ gateway, reload }: { gateway: Gateway; reload: () => Promise<void> }) {
  const saved = gateway.fields.every((field) => field.saved);
  const [note, setNote] = useState('');
  return (
    <details className="card" open={gateway.recommended || gateway.enabled}>
      <summary className="cursor-pointer font-semibold">
        {gateway.label}
        {gateway.recommended && <span className="ml-2 rounded bg-green-100 px-1.5 text-xs font-normal text-green-800">Recommended</span>}
        <span className="ml-2 text-sm font-normal text-slate-500">
          {gateway.enabled ? `On, ${gateway.mode} mode` : saved ? 'Off' : 'Not set up'}
        </span>
      </summary>
      <div className="max-w-md space-y-3 pt-3">
        <p className="text-sm text-slate-500">{WHERE[gateway.key]}</p>
        <Alert kind="ok">{note}</Alert>
        <Form
          submit="Save"
          onSubmit={async (values, form) => {
            setNote('');
            await api(`/gateways/${gateway.key}`, 'PUT', {
              enabled: new FormData(form).has('enabled'),
              mode: values.mode,
              keys: Object.fromEntries(gateway.fields.map((field) => [field.name, values[field.name] ?? ''])),
            });
            // Secrets are not left sitting in their boxes.
            form.querySelectorAll<HTMLInputElement>('input[type=password]').forEach((input) => (input.value = ''));
            await reload();
            setNote('Saved.');
          }}
        >
          <Field label="Mode">
            <select className="input" name="mode" defaultValue={gateway.mode}>
              <option value="test">Test: no real money moves</option>
              <option value="live">Live: real payments</option>
            </select>
          </Field>
          {gateway.fields.map((field) => (
            <Field key={field.name} label={field.label}>
              <input
                className="input"
                name={field.name}
                type={field.secret ? 'password' : 'text'}
                autoComplete={field.secret ? 'new-password' : 'off'}
                defaultValue={field.value}
                placeholder={field.secret && field.saved ? 'Saved. Leave empty to keep it.' : ''}
              />
            </Field>
          ))}
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" name="enabled" defaultChecked={gateway.enabled} /> Offer {gateway.label} to customers
          </label>
        </Form>
        {saved && (
          <div className="flex gap-4">
            <Form submit="Check the keys" done={`${gateway.label} accepted the keys.`} onSubmit={() => api(`/gateways/${gateway.key}/test`, 'POST')}>
              <span />
            </Form>
            <button
              className="self-start text-sm text-red-700 hover:underline"
              onClick={async () => {
                if (!window.confirm(`Remove the saved ${gateway.label} keys?`)) return;
                await api(`/gateways/${gateway.key}`, 'DELETE');
                await reload();
              }}
            >
              Remove keys
            </button>
          </div>
        )}
      </div>
    </details>
  );
}

function Gateways() {
  const list = useApi<Gateway[]>('/gateways');
  return (
    <>
      <Alert>{list.error}</Alert>
      {list.data?.map((gateway) => <One key={gateway.key} gateway={gateway} reload={list.reload} />)}
    </>
  );
}

export default function PaymentGatewaysPage() {
  const { me } = useMe();
  return (
    <Page title="Payment gateways">
      <p className="text-sm text-slate-500">
        Customers see every gateway you switch on that works for the invoice’s currency, with Razorpay marked as recommended. They pay the whole balance on
        the gateway’s own page. Start in test mode.
      </p>
      {me.isAdmin ? <Gateways /> : <Alert>Only an administrator can manage payment gateways.</Alert>}
    </Page>
  );
}
