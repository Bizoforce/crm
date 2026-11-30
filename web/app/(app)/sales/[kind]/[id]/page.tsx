'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { Attachments } from '@/components/attachments';
import { Comments } from '@/components/comments';
import { Panel } from '@/components/crm';
import { Paper } from '@/components/paper';
import { RepeatForm } from '@/components/repeat';
import { DocumentForm, isKind, KINDS, money, State, type Doc, type KindPath, type Lookups } from '@/components/sales';
import { Alert, Field, Form, Page, useCan } from '@/components/ui';
import { today } from '@/components/work';
import { api, useApi } from '@/lib/api';
import { date } from '@/lib/format';
import { CreditOnInvoice, DetailsPanel, EditPayment } from '@/components/sales-detail';
import { SendEmail } from '@/components/send-email';
import { Reminders } from '@/components/reminders';

function ApplyCredit({ doc, base, reload }: { doc: Doc; base: string; reload: () => Promise<void> }) {
  const invoices = useApi<{ items: Doc[] }>(`/sales/invoices?customer=${doc.customerId}`);
  const owing = invoices.data?.items.filter((i) => i.status === 'sent' && i.currencyId === doc.currencyId && i.balance !== '0.00') ?? [];
  if (owing.length === 0) return <p className="text-sm text-slate-500">This customer has no unpaid invoice in {doc.currency}.</p>;
  return (
    <Form
      key={`apply${doc.balance}`}
      submit="Apply to invoice"
      onSubmit={async (values) => {
        await api(`${base}/apply`, 'POST', { invoiceId: Number(values.invoiceId), amount: values.amount });
        await Promise.all([reload(), invoices.reload()]);
      }}
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Invoice">
          <select className="input" name="invoiceId">
            {owing.map((invoice) => (
              <option key={invoice.id} value={invoice.id}>
                {invoice.number} (owes {invoice.balance})
              </option>
            ))}
          </select>
        </Field>
        <Field label="Amount">
          <input className="input" name="amount" required inputMode="decimal" />
        </Field>
      </div>
    </Form>
  );
}

function Money({ doc, lookups, base, reload }: { doc: Doc; lookups: Lookups; base: string; reload: () => Promise<void> }) {
  const { kind } = useParams<{ kind: KindPath }>();
  const can = useCan();
  const [error, setError] = useState('');
  const [editing, setEditing] = useState<number | null>(null);
  const [emailing, setEmailing] = useState<number | null>(null);
  const modes = lookups.modes.filter((mode) => mode.active);
  const remove = async (path: string, question: string) => {
    if (!window.confirm(question)) return;
    setError('');
    await api(`${base}${path}`, 'DELETE').catch((reason: Error) => setError(reason.message));
    await reload();
  };
  const modeSelect = (
    <Field label="Method">
      <select className="input" name="mode">
        {modes.map((mode) => (
          <option key={mode.id}>{mode.name}</option>
        ))}
      </select>
    </Field>
  );
  const open = doc.status === 'sent' && doc.balance !== '0.00';

  return (
    <>
      <Alert>{error}</Alert>
      {kind === 'invoices' && (
        <Panel title="Payments">
          <ul className="space-y-1 text-sm">
            {doc.payments.map((payment) => (
              <li key={payment.id}>
                {date(payment.paidOn)} · {money(payment.amount, doc.currency)} · {payment.mode} {payment.reference}
                <a className="ml-2 text-indigo-700 hover:underline" href={`/api${base}/payments/${payment.id}/receipt`}>
                  Receipt
                </a>
                {can('invoices', 'edit') && (
                  <button className="ml-2 text-indigo-700 hover:underline" onClick={() => setEmailing(emailing === payment.id ? null : payment.id)}>
                    Email receipt
                  </button>
                )}
                {can('payments', 'create') && can('payments', 'delete') && (
                  <button className="ml-2 text-indigo-700 hover:underline" onClick={() => setEditing(editing === payment.id ? null : payment.id)}>
                    Edit
                  </button>
                )}
                {can('payments', 'delete') && (
                  <button className="ml-2 text-red-700 hover:underline" onClick={() => remove(`/payments/${payment.id}`, 'Delete this payment?')}>
                    Delete
                  </button>
                )}
                {payment.note && <span className="block text-xs text-slate-500">{payment.note}</span>}
                {emailing === payment.id && <SendEmail info={`${base}/email`} path={`${base}/payments/${payment.id}/email`} subject="" />}
                {editing === payment.id && (
                  <EditPayment
                    payment={payment}
                    base={base}
                    lookups={lookups}
                    onDone={async () => {
                      setEditing(null);
                      await reload();
                    }}
                  />
                )}
              </li>
            ))}
            {doc.credits.map((credit) => (
              <li key={`c${credit.id}`}>
                Credit {credit.creditNote} · {money(credit.amount, doc.currency)}
              </li>
            ))}
          </ul>
          {open && can('payments', 'create') && (
            <Form
              key={doc.balance}
              submit="Record payment"
              onSubmit={async (values) => {
                await api(`${base}/payments`, 'POST', values);
                await reload();
              }}
            >
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="Amount">
                  <input className="input" name="amount" required inputMode="decimal" defaultValue={doc.balance} />
                </Field>
                <Field label="Date">
                  <input className="input" type="date" name="paidOn" required defaultValue={today()} />
                </Field>
                {modeSelect}
                <Field label="Reference">
                  <input className="input" name="reference" />
                </Field>
              </div>
              <Field label="Note (staff only)">
                <input className="input" name="note" />
              </Field>
            </Form>
          )}
          {open && can('credit_notes', 'edit') && <CreditOnInvoice doc={doc} reload={reload} />}
          {doc.status === 'draft' && <p className="text-sm text-slate-500">Mark the invoice as sent to record payments.</p>}
        </Panel>
      )}
      {kind === 'credit-notes' && (
        <Panel title="Use this credit">
          <ul className="space-y-1 text-sm">
            {doc.credits.map((credit) => (
              <li key={credit.id}>
                Applied {money(credit.amount, doc.currency)} to {credit.invoice}
                {can('credit_notes', 'edit') && (
                  <button className="ml-2 text-red-700 hover:underline" onClick={() => remove(`/apply/${credit.id}`, 'Remove this credit from the invoice?')}>
                    Remove
                  </button>
                )}
              </li>
            ))}
            {doc.refunds.map((refund) => (
              <li key={`r${refund.id}`}>
                Refunded {money(refund.amount, doc.currency)} on {date(refund.refundedOn)} · {refund.mode} {refund.note}
              </li>
            ))}
          </ul>
          {open && can('credit_notes', 'edit') && <ApplyCredit doc={doc} base={base} reload={reload} />}
          {open && can('credit_notes', 'edit') && can('payments', 'create') && (
            <Form
              key={`refund${doc.balance}`}
              submit="Record refund"
              onSubmit={async (values) => {
                await api(`${base}/refunds`, 'POST', values);
                await reload();
              }}
            >
              <div className="grid gap-3 sm:grid-cols-3">
                <Field label="Amount">
                  <input className="input" name="amount" required inputMode="decimal" />
                </Field>
                <Field label="Date">
                  <input className="input" type="date" name="refundedOn" required defaultValue={today()} />
                </Field>
                {modeSelect}
              </div>
            </Form>
          )}
          {doc.status === 'draft' && <p className="text-sm text-slate-500">Mark the credit note as sent to use it.</p>}
        </Panel>
      )}
    </>
  );
}

function View({ kind, id }: { kind: KindPath; id: string }) {
  const meta = KINDS[kind];
  const can = useCan();
  const base = `/sales/${kind}/${id}`;
  const doc = useApi<Doc>(base);
  const lookups = useApi<Lookups>('/finance/lookups');
  const [editing, setEditing] = useState(false);
  const [composing, setComposing] = useState(false);
  const [error, setError] = useState('');
  const data = doc.data;

  const act = async (work: () => Promise<unknown>) => {
    setError('');
    try {
      await work();
      await doc.reload();
    } catch (reason) {
      setError((reason as Error).message);
    }
  };
  const setStatus = (status: string) => act(() => api(`${base}/status`, 'POST', { status }));
  const convert = (to: string) =>
    act(async () => {
      const result = await api<{ id: number; path: string }>(`${base}/convert`, 'POST', { to });
      window.location.assign(`/sales/${result.path}/${result.id}`);
    });
  const button = (label: string, run: () => void, show = true) =>
    show && (
      <button className="btn-light" onClick={run}>
        {label}
      </button>
    );
  const edit = can(meta.feature, 'edit');
  const quote = kind === 'proposals' || kind === 'estimates';

  return (
    <Page
      title={data?.number ?? meta.one}
      action={
        <Link className="btn-light print:hidden" href={`/sales/${kind}`}>
          Back to list
        </Link>
      }
    >
      <Alert>{doc.error || lookups.error || error}</Alert>
      {data && lookups.data && (
        <>
          <div className="flex flex-wrap items-center gap-2 print:hidden">
            <State state={data.state} />
            {button('Edit', () => setEditing(true), edit && data.editable)}
            {button('Mark as sent', () => setStatus('sent'), edit && data.status === 'draft')}
            {button('Mark accepted', () => setStatus('accepted'), edit && quote && data.status === 'sent')}
            {button('Mark declined', () => setStatus('declined'), edit && quote && data.status === 'sent')}
            {button('Convert to estimate', () => convert('estimate'), kind === 'proposals' && can('estimates', 'create') && !data.converted && data.status !== 'declined')}
            {button('Convert to invoice', () => convert('invoice'), quote && can('invoices', 'create') && !data.converted && data.status !== 'declined')}
            {button('Create credit note', () => convert('credit_note'), kind === 'invoices' && can('credit_notes', 'create') && data.status === 'sent')}
            {button(
              'Cancel',
              () => window.confirm(`Cancel ${data.number}? It cannot be reopened.`) && setStatus('cancelled'),
              edit && !quote && data.status === 'sent' && !data.used,
            )}
            {button(
              'Delete draft',
              () =>
                window.confirm(`Delete ${data.number}? Its number will not be reused.`) &&
                act(async () => {
                  await api(base, 'DELETE');
                  window.location.assign(`/sales/${kind}`);
                }),
              can(meta.feature, 'delete') && data.deletable,
            )}
            <a className="btn-light" href={`/api${base}/pdf`}>
              Download PDF
            </a>
            {button('Print', () => window.print())}
            {button('Email to customer', () => setComposing(!composing), edit && !['draft', 'cancelled'].includes(data.status))}
            {button(
              'Send reminder now',
              () =>
                window.confirm(`Email a reminder about ${data.number} to the customer?`) &&
                act(async () => {
                  const result = await api<{ recipient: string; held: boolean }>(`${base}/remind`, 'POST');
                  window.alert(
                    result.held
                      ? `No mail service is connected. The reminder to ${result.recipient} is held, not sent.`
                      : `Queued for ${result.recipient}.`,
                  );
                }),
              edit &&
                data.status === 'sent' &&
                kind !== 'credit-notes' &&
                (kind === 'invoices' ? data.balance !== '0.00' : data.state !== 'expired'),
            )}
            {button(
              'Copy',
              () =>
                act(async () => {
                  const result = await api<{ id: number }>(`${base}/copy`, 'POST');
                  window.location.assign(`/sales/${kind}/${result.id}`);
                }),
              kind !== 'credit-notes' && can(meta.feature, 'create'),
            )}
            {button(
              'Customer view link',
              () =>
                act(async () => {
                  const result = await api<{ path: string; days: number }>(`/access/documents/${id}/link`, 'POST');
                  // Shown once: only a fingerprint of the link is stored.
                  window.prompt(`Copy this link. It works for ${result.days} days and replaces any earlier one.`, `${window.location.origin}${result.path}`);
                }),
              edit && kind !== 'credit-notes' && !['draft', 'cancelled'].includes(data.status),
            )}
            {data.linked.map((item) => (
              <Link key={item.href} className="text-sm text-indigo-700 hover:underline" href={item.href}>
                {item.number}
              </Link>
            ))}
          </div>

          {composing && (
            <div className="max-w-xl print:hidden">
              <Panel title="Email to customer" onClose={() => setComposing(false)}>
                <SendEmail
                  info={`${base}/email`}
                  path={`${base}/email`}
                  note={kind === 'credit-notes' ? 'The PDF is attached.' : 'The PDF is attached and the message carries a private link to view it, which works for 60 days.'}
                />
              </Panel>
            </div>
          )}

          {editing ? (
            <Panel title="Edit" onClose={() => setEditing(false)}>
              <DocumentForm
                kind={kind}
                lookups={lookups.data}
                doc={data}
                onSaved={() => {
                  setEditing(false);
                  doc.reload();
                }}
              />
            </Panel>
          ) : (
            <div className="grid items-start gap-4 xl:grid-cols-[2fr_1fr] print:block">
              <Paper kind={kind} doc={data} company={lookups.data.company} />
              <div className="space-y-4 print:hidden">
                {data.status === 'draft' && edit && kind !== 'credit-notes' && (
                  <Panel title="Send later">
                    <Field label="Mark as sent and email on">
                      <input
                        className="input"
                        type="date"
                        min={today()}
                        value={data.sendOn ?? ''}
                        onChange={(event) => act(() => api(`${base}/schedule`, 'PUT', { sendOn: event.target.value || null }))}
                      />
                    </Field>
                    <p className="text-xs text-slate-500">Clear the date to cancel. The email goes to the customer’s primary contact.</p>
                  </Panel>
                )}
                <DetailsPanel
                  doc={data}
                  base={base}
                  lookups={lookups.data}
                  linkProject={kind === 'invoices' || kind === 'estimates'}
                  reload={doc.reload}
                />
                <Attachments path={base} />
                <Comments path={base} />
                {kind !== 'credit-notes' && <Reminders kind="document" recordId={Number(base.split('/').pop())} />}
                <Money doc={data} lookups={lookups.data} base={base} reload={doc.reload} />
                {kind === 'invoices' && edit && (
                  <Panel title="Repeat">
                    {data.repeatedFrom ? (
                      <p className="text-sm">
                        Made automatically from{' '}
                        <Link className="text-indigo-700 hover:underline" href={`/sales/invoices/${data.repeatedFrom}`}>
                          an earlier invoice
                        </Link>
                        . Change the schedule there.
                      </p>
                    ) : (
                      <RepeatForm path={`/recurring/invoices/${data.id}`} current={data} onSaved={doc.reload} autoSend={data.repeatAutoSend} />
                    )}
                    <label className="flex items-center gap-2 border-t border-slate-100 pt-3 text-sm">
                      <input
                        type="checkbox"
                        checked={data.noReminders}
                        onChange={(event) => act(() => api(`/recurring/invoices/${data.id}/reminders`, 'PUT', { paused: event.target.checked }))}
                      />
                      Do not email overdue reminders for this invoice
                    </label>
                  </Panel>
                )}
              </div>
            </div>
          )}
        </>
      )}
    </Page>
  );
}

export default function DocumentPage() {
  const { kind, id } = useParams<{ kind: string; id: string }>();
  return isKind(kind) ? <View key={`${kind}${id}`} kind={kind} id={id} /> : <Alert>Page not found</Alert>;
}
