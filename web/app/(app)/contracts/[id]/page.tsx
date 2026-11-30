'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { Attachments } from '@/components/attachments';
import { Comments } from '@/components/comments';
import { ContractForm, type Contract, type ContractLookups } from '@/components/contract-form';
import { DeleteRecord, Panel } from '@/components/crm';
import { Alert, Field, Form, Page, useCan, when } from '@/components/ui';
import { api, useApi } from '@/lib/api';
import { date, today } from '@/lib/format';
import { SendEmail } from '@/components/send-email';
import { Reminders } from '@/components/reminders';

type Detail = Contract & {
  linkActive: boolean;
  signedIp: string | null;
  signedOnPaper: boolean;
  signatureImage: string | null;
  renewals: { id: number; oldEnd: string; newEnd: string; renewedAt: string }[];
};

export default function ContractPage() {
  const { id } = useParams<{ id: string }>();
  const can = useCan();
  const contract = useApi<Detail>(`/contracts/${id}`);
  const lookups = useApi<ContractLookups>('/finance/lookups');
  const [link, setLink] = useState('');
  const [error, setError] = useState('');
  const [composing, setComposing] = useState(false);
  const data = contract.data;
  const open = data && (data.status === 'draft' || data.status === 'sent');
  const edit = can('contracts', 'edit');

  const act = async (work: () => Promise<unknown>) => {
    setError('');
    await work().catch((reason: Error) => setError(reason.message));
    await contract.reload();
  };

  return (
    <Page
      title={data?.subject ?? 'Contract'}
      action={
        <div className="flex gap-2 print:hidden">
          <Link className="btn-light" href="/contracts">
            Back to contracts
          </Link>
          <a className="btn-light" href={`/api/contracts/${id}/pdf`}>
            Download PDF
          </a>
          <button className="btn-light" onClick={() => window.print()}>
            Print
          </button>
          {data && data.status !== 'cancelled' && edit && (
            <button className="btn-light" onClick={() => setComposing(!composing)}>
              Email
            </button>
          )}
          {data && edit && (data.status === 'sent' || (data.status === 'signed' && data.endDate)) && (
            <button
              className="btn-light"
              onClick={() =>
                window.confirm('Email a reminder to the customer?') &&
                act(async () => {
                  const result = await api<{ recipient: string; held: boolean }>(`/contracts/${id}/remind`, 'POST');
                  window.alert(result.held ? `No mail service is connected. The reminder to ${result.recipient} is held.` : `Queued for ${result.recipient}.`);
                })
              }
            >
              Send reminder now
            </button>
          )}
          {data && can('contracts', 'create') && (
            <button
              className="btn-light"
              onClick={() =>
                act(async () => {
                  const result = await api<{ id: number }>(`/contracts/${id}/copy`, 'POST');
                  window.location.assign(`/contracts/${result.id}`);
                })
              }
            >
              Copy
            </button>
          )}
        </div>
      }
    >
      <Alert>{contract.error || lookups.error || error}</Alert>
      {data && (
        <>
          <p className="text-sm capitalize text-slate-500">Status: {data.expired ? 'expired' : data.status}</p>
          {data.status === 'signed' && (
            <Alert kind="ok">
              {data.signedOnPaper
                ? `Signed on paper by ${data.signedName} on ${date(data.signedAt)}.`
                : `Signed by ${data.signedName} on ${when(data.signedAt!)} from ${data.signedIp}.`}
            </Alert>
          )}
          {composing && (
            <div className="max-w-xl print:hidden">
              <Panel title="Email this contract" onClose={() => setComposing(false)}>
                <SendEmail
                  info={`/contracts/${id}/email`}
                  path={`/contracts/${id}/email`}
                  note={
                    data.status === 'signed'
                      ? 'The signed contract is attached as a PDF.'
                      : 'The PDF is attached and the message carries a new signing link, which replaces any earlier one.'
                  }
                  onSent={contract.reload}
                />
              </Panel>
            </div>
          )}

          {data.signatureImage && (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={data.signatureImage} alt="Drawn signature" className="max-h-24" />
          )}

          {/* Only this part prints. */}
          <article className="hidden whitespace-pre-wrap text-sm print:block">
            {data.content}
            {data.status === 'signed' && <p className="mt-8">Signed: {data.signedName}, {when(data.signedAt!)}</p>}
          </article>

          <div className="grid items-start gap-4 xl:grid-cols-[2fr_1fr] print:hidden">
            <div className="space-y-4">
              <Panel title="Details">
                {lookups.data && (
                  <ContractForm key={data.content} lookups={lookups.data} contract={data} readOnly={!open || !edit} onSaved={() => contract.reload()} />
                )}
              </Panel>
              {data.status !== 'signed' && <DeleteRecord label={data.subject} feature="contracts" path={`/contracts/${id}`} back="/contracts" />}
            </div>
            <div className="space-y-4">
              {open && edit && (
                <Panel title="Signing">
                  <p className="text-sm text-slate-500">
                    The customer opens a private link, reads the contract and types their name. This records who typed what and when; it is not a
                    certified digital signature.
                  </p>
                  <button
                    className="btn"
                    onClick={() =>
                      act(async () => {
                        const result = await api<{ path: string }>(`/contracts/${id}/sign-link`, 'POST');
                        setLink(`${window.location.origin}${result.path}`);
                      })
                    }
                  >
                    {data.linkActive ? 'Replace signing link' : 'Create signing link'}
                  </button>
                  {link && (
                    <Field label="Copy this now. It is not shown again, and works for 14 days.">
                      <input className="input" readOnly value={link} onFocus={(e) => e.target.select()} />
                    </Field>
                  )}
                  <button
                    className="text-sm text-red-700 hover:underline"
                    onClick={() => window.confirm('Cancel this contract?') && act(() => api(`/contracts/${id}/cancel`, 'POST'))}
                  >
                    Cancel contract
                  </button>
                </Panel>
              )}
              {open && edit && (
                <Panel title="Signed on paper">
                  <Form
                    submit="Mark as signed"
                    onSubmit={async (values) => {
                      if (!window.confirm('Record this contract as signed? It can no longer be changed.')) return;
                      await api(`/contracts/${id}/signed-on-paper`, 'POST', { name: values.name, signedOn: values.signedOn });
                      await contract.reload();
                    }}
                  >
                    <Field label="Who signed">
                      <input className="input" name="name" required minLength={2} />
                    </Field>
                    <Field label="Date signed">
                      <input className="input" type="date" name="signedOn" required max={today()} />
                    </Field>
                    <p className="text-xs text-slate-500">Add the scanned copy under files.</p>
                  </Form>
                </Panel>
              )}
              {data.status === 'signed' && data.endDate && edit && (
                <Panel title="Renew">
                  <Form
                    key={data.endDate}
                    submit="Renew"
                    onSubmit={async (values) => {
                      await api(`/contracts/${id}/renew`, 'POST', { newEnd: values.newEnd });
                      await contract.reload();
                    }}
                  >
                    <Field label={`New end date (now ${date(data.endDate)})`}>
                      <input className="input" type="date" name="newEnd" required />
                    </Field>
                  </Form>
                </Panel>
              )}
              <Attachments path={`/contracts/${id}`} />
              <Comments path={`/contracts/${id}`} />
              <Reminders kind="contract" recordId={Number(id)} />
              {data.renewals.length > 0 && (
                <Panel title="Renewals">
                  <ul className="space-y-1 text-sm">
                    {data.renewals.map((renewal) => (
                      <li key={renewal.id}>
                        {date(renewal.oldEnd)} → {date(renewal.newEnd)} <span className="text-xs text-slate-500">{when(renewal.renewedAt)}</span>
                      </li>
                    ))}
                  </ul>
                </Panel>
              )}
            </div>
          </div>
        </>
      )}
    </Page>
  );
}
