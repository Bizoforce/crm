'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { DeleteRecord, Notes, Panel, type Lookups, type Note } from '@/components/crm';
import { LeadForm, type Lead } from '@/components/lead-form';
import { RelatedWork } from '@/components/work';
import { Alert, Field, Form, Page, useCan, useMe, when } from '@/components/ui';
import { api, useApi } from '@/lib/api';
import { Attachments } from '@/components/attachments';
import { LeadProposals } from '@/components/related';

type Detail = Lead & { notes: Note[]; events: { id: number; detail: string; manual: boolean; createdAt: string; author: string | null }[] };

function Convert({ lead }: { lead: Detail }) {
  const [first, ...rest] = lead.name.split(' ');
  return (
    <Form
      submit="Create customer"
      onSubmit={async (values) => {
        const result = await api<{ customerId: number }>(`/leads/${lead.id}/convert`, 'POST', values);
        window.location.assign(`/customers/${result.customerId}`);
      }}
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Company">
          <input className="input" name="company" required defaultValue={lead.company || lead.name} />
        </Field>
        <Field label="Contact email">
          <input className="input" name="email" type="email" defaultValue={lead.email} />
        </Field>
        <Field label="First name">
          <input className="input" name="firstName" required defaultValue={first} />
        </Field>
        <Field label="Last name">
          <input className="input" name="lastName" defaultValue={rest.join(' ')} />
        </Field>
      </div>
      <p className="text-sm text-slate-500">
        Notes, files and tags move to the customer. Source, value, description and custom fields are copied to the customer&apos;s fields of the same
        name, or into a note. The lead is then locked.
      </p>
    </Form>
  );
}

export default function LeadPage() {
  const { id } = useParams<{ id: string }>();
  const can = useCan();
  const { me } = useMe();
  const lead = useApi<Detail>(`/leads/${id}`);
  const lookups = useApi<Lookups>('/crm/lookups');
  const [converting, setConverting] = useState(false);
  const [error, setError] = useState('');
  // Remounts the form after a change made outside it, so it never saves stale values.
  const [version, setVersion] = useState(0);
  const data = lead.data;
  const open = data && !data.convertedAt;

  const mark = async (change: object) => {
    setError('');
    await api(`/leads/${id}`, 'PATCH', change).catch((reason: Error) => setError(reason.message));
    await lead.reload();
    setVersion((value) => value + 1);
  };

  return (
    <Page
      title={data?.name ?? 'Lead'}
      action={
        <div className="flex flex-wrap gap-2">
          <Link className="btn-light" href="/leads">
            Back to leads
          </Link>
          {open && can('proposals', 'create') && (
            <Link className="btn-light" href={`/sales/proposals/new?lead=${id}`}>
              New proposal
            </Link>
          )}
          {open && (can('leads', 'edit') || data.assignedTo === me.id) && (
            <button
              className="btn-light"
              onClick={async () => {
                setError('');
                await api(`/leads/${id}/contacted`, 'POST').catch((reason: Error) => setError(reason.message));
                await lead.reload();
              }}
            >
              Contacted today
            </button>
          )}
          {open && can('leads', 'edit') && (
            <>
              <button className="btn-light" onClick={() => mark({ lost: !data.lost })}>
                {data.lost ? 'Not lost' : 'Mark lost'}
              </button>
              <button className="btn-light" onClick={() => mark({ junk: !data.junk })}>
                {data.junk ? 'Not junk' : 'Mark junk'}
              </button>
              {can('customers', 'create') && (
                <button className="btn" onClick={() => setConverting(true)}>
                  Convert to customer
                </button>
              )}
            </>
          )}
        </div>
      }
    >
      <Alert>{lead.error || lookups.error || error}</Alert>
      {data?.convertedAt && (
        <Alert kind="ok">
          Converted to a customer on {when(data.convertedAt)}.{' '}
          {data.customerId && (
            <Link className="underline" href={`/customers/${data.customerId}`}>
              Open the customer
            </Link>
          )}
        </Alert>
      )}
      {data && <p className="text-sm text-slate-500">Last contacted: {data.lastContactedAt ? when(data.lastContactedAt) : 'never'}</p>}
      {(data?.lost || data?.junk) && <Alert>This lead is marked as {data.lost ? 'lost' : 'junk'}.</Alert>}
      {converting && open && (
        <Panel title="Convert to customer" onClose={() => setConverting(false)}>
          <Convert lead={data} />
        </Panel>
      )}

      {data && lookups.data && (
        <div className="grid items-start gap-4 xl:grid-cols-2">
          <div className="space-y-4">
            <Panel title="Details">
              <LeadForm
                key={version}
                lookups={lookups.data}
                lead={data}
                readOnly={!open || !can('leads', 'edit')}
                onSaved={() => lead.reload()}
              />
            </Panel>
            <DeleteRecord label={data.name} feature="leads" path={`/leads/${id}`} back="/leads" />
          </div>
          <div className="space-y-4">
            <RelatedWork kind="lead" recordId={data.id} />
            <LeadProposals leadId={data.id} />
            <Attachments path={`/leads/${id}`} />
            <Notes path={`/leads/${id}`} notes={data.notes} onChange={lead.reload} />
            <Panel title="History">
              <Form
                submit="Add to history"
                onSubmit={async (values, form) => {
                  await api(`/leads/${id}/activity`, 'POST', { detail: values.detail, contacted: !!values.contacted });
                  form.reset();
                  await lead.reload();
                }}
              >
                <input className="input" name="detail" required maxLength={1000} placeholder="Called, left a message…" aria-label="Activity" />
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" name="contacted" /> We were in contact (sets the last contact date)
                </label>
              </Form>
              <ul className="space-y-1 text-sm">
                {data.events.map((event) => (
                  <li key={event.id}>
                    {event.detail}
                    <span className="ml-2 text-xs text-slate-500">
                      {event.author ?? 'Someone'} · {when(event.createdAt)}
                    </span>
                  </li>
                ))}
              </ul>
            </Panel>
          </div>
        </div>
      )}
    </Page>
  );
}
