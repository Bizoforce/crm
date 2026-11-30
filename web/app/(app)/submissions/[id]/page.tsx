'use client';

import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useState } from 'react';
import { Panel } from '@/components/crm';
import { choices, RecordForm } from '@/components/record-form';
import { eventText, margin, RATE_NAMES, rateFields, stageName, STAGES } from '@/components/selling';
import { Alert, Field, Form, Page, useCan, when } from '@/components/ui';
import { api, useApi } from '@/lib/api';
import { today } from '@/lib/format';

interface Submission {
  id: number;
  opportunityId: number;
  requirement: string;
  customer: string;
  candidateId: number;
  candidate: string;
  stage: string;
  interviewAt: string | null;
  feedback: string;
  notes: string;
  billRate: string | null;
  payRate: string | null;
  rateUnit: string;
  currencyId: number | null;
  currency: string | null;
  ownerId: number | null;
  warnings: string[];
  events: { id: number; detail: string; createdAt: string; author: string | null }[];
  contacts: { id: number; name: string; email: string }[];
  files: { id: number; name: string; resume: boolean }[];
}

/** A moment as the value of a date-and-time box, in this computer's zone. */
const toInput = (value: string | null) => {
  if (!value) return '';
  const moment = new Date(value);
  return new Date(moment.getTime() - moment.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
};

export default function SubmissionPage() {
  const { id } = useParams<{ id: string }>();
  const can = useCan();
  const router = useRouter();
  const loaded = useApi<Submission>(`/submissions/${id}`);
  const lookups = useApi<{ staff: { id: number; name: string }[]; currencies: { id: number; name: string }[] }>('/opportunities/lookups');
  const vendors = useApi<{ vendors: { id: number; name: string }[]; orders: { id: number; number: string; customerId: number | null }[] }>('/resources/lookups');
  const [note, setNote] = useState('');
  const row = loaded.data;
  if (!row || !lookups.data) return <Alert>{loaded.error || lookups.error}</Alert>;
  const edit = can('resources', 'edit');
  const setsRates = can('rates', 'view') && can('rates', 'edit');
  const left = margin(row.billRate, row.payRate);

  return (
    <Page
      title={`${row.candidate} for ${row.requirement}`}
      action={
        <Link className="btn-light" href={`/opportunities/${row.opportunityId}`}>
          Back to requirement
        </Link>
      }
    >
      <p className="text-sm text-slate-500">
        {row.customer} · {stageName(row.stage)} ·{' '}
        <Link className="text-indigo-700 hover:underline" href={`/resources/${row.candidateId}`}>
          Candidate profile
        </Link>
      </p>
      {row.warnings.map((warning) => (
        <p key={warning} className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">
          {warning}
        </p>
      ))}
      <Alert kind="ok">{note}</Alert>

      <Panel title="Progress and rates">
        {can('rates', 'view') && left && (
          <p className="text-sm">
            Margin: {row.currency} {left} per {row.rateUnit}
          </p>
        )}
        <fieldset disabled={!edit}>
          <RecordForm
            done="Saved."
            values={{ ...row, interviewAt: toInput(row.interviewAt) }}
            fields={[
              { name: 'stage', label: 'Stage', type: 'select', required: true, options: STAGES },
              { name: 'ownerId', label: 'Handled by', type: 'select', numeric: true, options: choices(lookups.data.staff) },
              { name: 'interviewAt', label: 'Interview (your computer’s time)', type: 'datetime' },
              ...(setsRates ? rateFields(lookups.data.currencies) : []),
              { name: 'feedback', label: 'Client feedback', type: 'textarea' },
              { name: 'notes', label: 'Our notes (never sent to the client)', type: 'textarea' },
            ]}
            onSave={async (values) => {
              const body = { ...values };
              if (!setsRates) for (const name of RATE_NAMES) delete body[name];
              await api(`/submissions/${id}`, 'PUT', body);
              await loaded.reload();
            }}
          />
          <p className="text-xs text-slate-500">Whoever handles it is reminded an hour before an interview.</p>
        </fieldset>
      </Panel>

      {edit && (
        <Panel title="Send the profile to the client">
          {row.contacts.length === 0 ? (
            <p className="text-sm text-slate-500">The client has no contact with an email address.</p>
          ) : (
            <Form
              submit="Send email"
              done="Sent."
              onSubmit={async (values, form) => {
                const data = new FormData(form);
                const chosen = data.getAll('file').map(Number);
                if (!row.files.some((file) => file.resume && chosen.includes(file.id)) && !window.confirm('No resume is attached. Send the profile without one?')) {
                  throw new Error('Not sent. Tick the resume under Attach, then send.');
                }
                await api(`/submissions/${id}/send`, 'POST', {
                  contactIds: data.getAll('contact').map(Number),
                  fileIds: chosen,
                  message: values.message,
                  includeRate: data.has('includeRate'),
                });
                await loaded.reload();
              }}
            >
              <fieldset className="text-sm">
                <legend className="font-medium">To</legend>
                {row.contacts.map((contact, index) => (
                  <label key={contact.id} className="flex items-center gap-2">
                    <input type="checkbox" name="contact" value={contact.id} defaultChecked={index === 0} /> {contact.name} ({contact.email})
                  </label>
                ))}
              </fieldset>
              {row.files.length > 0 && (
                <fieldset className="text-sm">
                  <legend className="font-medium">Attach</legend>
                  {row.files.map((file) => (
                    <label key={file.id} className="flex items-center gap-2">
                      <input type="checkbox" name="file" value={file.id} /> {file.name}
                      {file.resume && <span className="text-xs text-slate-500">(resume)</span>}
                    </label>
                  ))}
                  <p className="text-xs text-amber-700">Files go as they are. Check that a CV does not show the person’s own phone or email.</p>
                </fieldset>
              )}
              {!row.files.some((file) => file.resume) && (
                <p className="text-sm text-amber-700">
                  This candidate has no resume.{' '}
                  <Link className="underline" href={`/resources/${row.candidateId}`}>
                    Add it on their profile
                  </Link>
                </p>
              )}
              {can('rates', 'view') && row.billRate && (
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" name="includeRate" /> Quote our rate ({row.currency} {row.billRate} per {row.rateUnit})
                </label>
              )}
              <Field label="Message">
                <textarea className="input" name="message" rows={4} />
              </Field>
              <p className="text-xs text-slate-500">
                The email lists name, title, experience, skills and location. It never includes their contact details, vendor or pay.
              </p>
            </Form>
          )}
        </Panel>
      )}

      {edit && can('resources', 'create') && !['joined', 'rejected', 'withdrawn'].includes(row.stage) && vendors.data && (
        <Panel title="They are joining: create the deployment">
          <RecordForm
            submit="Create deployment"
            values={{ startDate: today() }}
            fields={[
              { name: 'startDate', label: 'Start', type: 'date', required: true },
              { name: 'endDate', label: 'End', type: 'date' },
              { name: 'poId', label: 'Client PO', type: 'select', numeric: true, options: vendors.data.orders.map((order) => [order.id, order.number]) },
              { name: 'vendorId', label: 'Vendor (empty: the candidate’s own)', type: 'select', numeric: true, options: choices(vendors.data.vendors) },
            ]}
            onSave={async (values) => {
              await api(`/submissions/${id}/deploy`, 'POST', { ...values, endDate: values.endDate || null });
              setNote('Deployment created with these rates.');
              router.push('/deployments');
            }}
          />
        </Panel>
      )}

      <Panel title="History">
        <ul className="space-y-1 text-sm">
          {row.events.map((event) => (
            <li key={event.id}>
              {eventText(event.detail)}
              <span className="text-xs text-slate-500">
                {' '}
                · {event.author ?? 'Someone'} · {when(event.createdAt)}
              </span>
            </li>
          ))}
        </ul>
      </Panel>

      {can('resources', 'delete') && (
        <button
          className="text-sm text-red-700 hover:underline"
          onClick={async () => {
            if (!window.confirm('Remove this candidate from the requirement?')) return;
            await api(`/submissions/${id}`, 'DELETE');
            router.push(`/opportunities/${row.opportunityId}`);
          }}
        >
          Remove from this requirement
        </button>
      )}
    </Page>
  );
}
