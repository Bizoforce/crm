'use client';

import { useState } from 'react';
import { Panel } from '@/components/crm';
import { taxLabel, type Lookups } from '@/components/sales';
import { Alert, Form, Page, useCan } from '@/components/ui';
import { api, useApi } from '@/lib/api';
import { SalesSettings } from '@/components/sales-settings';

type Named = { id: number; name: string }[];
type Extra = { categories: Named; contractTypes: Named };

export default function FinanceSetupPage() {
  const can = useCan();
  const lookups = useApi<Lookups>('/finance/lookups');
  const [error, setError] = useState('');
  if (!can('finance_setup', 'edit')) return <Alert>You do not have permission for this</Alert>;

  const run = async (path: string, method: string, body?: object) => {
    setError('');
    await api(`/finance${path}`, method, body).catch((reason: Error) => setError(reason.message));
    await lookups.reload();
  };
  const add = async (path: string, body: object, form: HTMLFormElement) => {
    await api(`/finance${path}`, 'POST', body);
    form.reset();
    await lookups.reload();
  };

  return (
    <Page title="Finance setup">
      <Alert>{lookups.error || error}</Alert>
      <div className="grid items-start gap-4 lg:grid-cols-3">
        <Panel title="Taxes">
          <ul className="space-y-1 text-sm">
            {lookups.data?.taxes.map((tax) => (
              <li key={tax.id} className="flex justify-between">
                {taxLabel(tax)}
                <button className="text-red-700 hover:underline" onClick={() => window.confirm(`Delete ${taxLabel(tax)}?`) && run(`/taxes/${tax.id}`, 'DELETE')}>
                  Delete
                </button>
              </li>
            ))}
          </ul>
          <p className="text-xs text-slate-500">For GST within a state, add CGST and SGST and tick both on a line. Between states, add IGST.</p>
          <Form submit="Add tax" onSubmit={(values, form) => add('/taxes', { name: values.name, rate: values.rate }, form)}>
            <div className="flex gap-2">
              <input className="input" name="name" required placeholder="Name" aria-label="Tax name" />
              <input className="input w-24" name="rate" required placeholder="%" aria-label="Tax rate" inputMode="decimal" />
            </div>
          </Form>
        </Panel>

        <Panel title="Currencies">
          <ul className="space-y-1 text-sm">
            {lookups.data?.currencies.map((currency) => (
              <li key={currency.id} className="flex items-center gap-3">
                <span className="flex-1">
                  {currency.code} {currency.symbol} {currency.isBase && '· base'}
                </span>
                {!currency.isBase && (
                  <>
                    <button className="text-indigo-700 hover:underline" onClick={() => run(`/currencies/${currency.id}/base`, 'POST')}>
                      Make base
                    </button>
                    <button className="text-red-700 hover:underline" onClick={() => window.confirm(`Delete ${currency.code}?`) && run(`/currencies/${currency.id}`, 'DELETE')}>
                      Delete
                    </button>
                  </>
                )}
              </li>
            ))}
          </ul>
          <p className="text-xs text-slate-500">No exchange rates: each currency is totalled separately.</p>
          <Form submit="Add currency" onSubmit={(values, form) => add('/currencies', { code: values.code.toUpperCase(), symbol: values.symbol }, form)}>
            <div className="flex gap-2">
              <input className="input" name="code" required maxLength={3} placeholder="USD" aria-label="Currency code" />
              <input className="input w-24" name="symbol" required placeholder="$" aria-label="Symbol" />
            </div>
          </Form>
        </Panel>

        <Panel title="Payment methods">
          <ul className="space-y-1 text-sm">
            {lookups.data?.modes.map((mode) => (
              <li key={mode.id}>
                <div className="flex justify-between">
                  <span className={mode.active ? '' : 'text-slate-400'}>{mode.name}</span>
                  <button className="text-indigo-700 hover:underline" onClick={() => run(`/modes/${mode.id}`, 'PATCH', { active: !mode.active })}>
                    Turn {mode.active ? 'off' : 'on'}
                  </button>
                </div>
                <details>
                  <summary className="cursor-pointer text-xs text-slate-500">
                    Payment details on invoices{mode.onInvoice && mode.description ? ' (shown)' : ''}
                  </summary>
                  <Form
                    submit="Save details"
                    done="Saved."
                    onSubmit={async (values) => {
                      await api(`/finance/modes/${mode.id}`, 'PATCH', { description: values.description, onInvoice: values.onInvoice === 'on' });
                      await lookups.reload();
                    }}
                  >
                    <textarea
                      className="input"
                      name="description"
                      rows={3}
                      maxLength={2000}
                      aria-label={`Details for ${mode.name}`}
                      placeholder="Bank name, account number, IFSC, UPI ID"
                      defaultValue={mode.description}
                    />
                    <label className="flex items-center gap-2 text-sm">
                      <input type="checkbox" name="onInvoice" defaultChecked={mode.onInvoice} /> Print these on invoices
                    </label>
                  </Form>
                </details>
              </li>
            ))}
          </ul>
          <Form submit="Add method" onSubmit={(values, form) => add('/modes', { name: values.name }, form)}>
            <input className="input" name="name" required aria-label="Method name" />
          </Form>
        </Panel>
      </div>
      <div className="grid items-start gap-4 lg:grid-cols-2">
        {(
          [
            ['Expense categories', 'categories', (lookups.data as Extra | null)?.categories],
            ['Contract types', 'contract-types', (lookups.data as Extra | null)?.contractTypes],
          ] as const
        ).map(([title, path, rows]) => (
          <Panel key={path} title={title}>
            <ul className="space-y-1 text-sm">
              {rows?.map((row) => (
                <li key={row.id} className="flex justify-between">
                  {row.name}
                  <button className="text-red-700 hover:underline" onClick={() => window.confirm(`Delete "${row.name}"?`) && run(`/${path}/${row.id}`, 'DELETE')}>
                    Delete
                  </button>
                </li>
              ))}
            </ul>
            <Form submit="Add" onSubmit={(values, form) => add(`/${path}`, { name: values.name }, form)}>
              <input className="input" name="name" required aria-label={`New entry for ${title}`} />
            </Form>
          </Panel>
        ))}
      </div>
      {lookups.data && <SalesSettings taxes={lookups.data.taxes} />}
      <p className="text-sm text-slate-500">Company details and the authorised signature are under Settings.</p>
    </Page>
  );
}
