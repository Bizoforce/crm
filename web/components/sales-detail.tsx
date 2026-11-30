'use client';

// Side panels of one proposal, estimate or invoice.
import { useState } from 'react';
import { Panel, type Named } from '@/components/crm';
import { money, type Doc, type Lookups } from '@/components/sales';
import { Alert, Field, Form, useCan } from '@/components/ui';
import { api, useApi } from '@/lib/api';

/** Sales person, internal note and project: these stay open after the document is closed. */
export function DetailsPanel({
  doc,
  base,
  lookups,
  linkProject,
  reload,
}: {
  doc: Doc;
  base: string;
  lookups: Lookups;
  linkProject: boolean;
  reload: () => unknown;
}) {
  const can = useCan();
  const edit = can(base.includes('credit-notes') ? 'credit_notes' : base.split('/')[2], 'edit');
  const mayList = linkProject && !!doc.customerId && (can('projects', 'view') || can('projects', 'view_own'));
  return (
    <Panel title="Staff only">
      <Form
        key={`${doc.salesPersonId}-${doc.projectId}-${doc.internalNote}`}
        submit="Save"
        done="Saved."
        onSubmit={async (values) => {
          await api(`${base}/details`, 'PUT', {
            salesPersonId: values.salesPersonId ? Number(values.salesPersonId) : null,
            internalNote: values.internalNote,
            ...(mayList && values.projectId !== undefined ? { projectId: values.projectId ? Number(values.projectId) : null } : {}),
          });
          await reload();
        }}
      >
        <fieldset disabled={!edit} className="space-y-3">
          <Field label="Sales person">
            <select className="input" name="salesPersonId" defaultValue={doc.salesPersonId ?? ''}>
              <option value="">None</option>
              {doc.salesPersonId && !lookups.staff.some((person) => person.id === doc.salesPersonId) && (
                <option value={doc.salesPersonId}>{doc.salesPerson}</option>
              )}
              {lookups.staff.map((person) => (
                <option key={person.id} value={person.id}>
                  {person.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Internal note">
            <textarea className="input" name="internalNote" rows={3} maxLength={5000} defaultValue={doc.internalNote} />
          </Field>
          {mayList && <ProjectChoice doc={doc} />}
        </fieldset>
      </Form>
    </Panel>
  );
}

function ProjectChoice({ doc }: { doc: Doc }) {
  const projects = useApi<{ items: (Named & { customerId?: number | null })[] }>(`/projects?customer=${doc.customerId}`);
  if (doc.projectId && !doc.projectByHand) return <p className="text-sm">Raised from project {doc.project}.</p>;
  if (!projects.data) return <Alert>{projects.error}</Alert>;
  return (
    <Field label="Project">
      <select className="input" name="projectId" defaultValue={doc.projectId ?? ''}>
        <option value="">None</option>
        {doc.projectId && !projects.data.items.some((project) => project.id === doc.projectId) && <option value={doc.projectId}>{doc.project}</option>}
        {projects.data.items.map((project) => (
          <option key={project.id} value={project.id}>
            {project.name}
          </option>
        ))}
      </select>
    </Field>
  );
}

export function EditPayment({ payment, base, lookups, onDone }: { payment: Doc['payments'][number]; base: string; lookups: Lookups; onDone: () => unknown }) {
  const modes = lookups.modes.filter((mode) => mode.active || mode.name === payment.mode);
  return (
    <Form
      submit="Save payment"
      onSubmit={async (values) => {
        await api(`${base}/payments/${payment.id}`, 'PUT', values);
        await onDone();
      }}
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Amount">
          <input className="input" name="amount" required inputMode="decimal" defaultValue={payment.amount} />
        </Field>
        <Field label="Date">
          <input className="input" type="date" name="paidOn" required defaultValue={payment.paidOn} />
        </Field>
        <Field label="Method">
          <select className="input" name="mode" defaultValue={payment.mode}>
            {/* An online payment's method may not be on the list. */}
            {!modes.some((mode) => mode.name === payment.mode) && <option>{payment.mode}</option>}
            {modes.map((mode) => (
              <option key={mode.id}>{mode.name}</option>
            ))}
          </select>
        </Field>
        <Field label="Reference">
          <input className="input" name="reference" defaultValue={payment.reference} />
        </Field>
      </div>
      <Field label="Note (staff only)">
        <textarea className="input" name="note" rows={2} defaultValue={payment.note} />
      </Field>
      <p className="text-xs text-slate-500">A payment made online can only have its note changed.</p>
    </Form>
  );
}

/** Uses the customer's open credit notes on this invoice. */
export function CreditOnInvoice({ doc, reload }: { doc: Doc; reload: () => unknown }) {
  const notes = useApi<{ items: Doc[] }>(`/sales/credit-notes?customer=${doc.customerId}&state=open`);
  const [version, setVersion] = useState(0);
  const open = notes.data?.items.filter((note) => note.status === 'sent' && note.currencyId === doc.currencyId) ?? [];
  if (open.length === 0) return null;
  return (
    <Form
      key={`${doc.balance}-${version}`}
      submit="Apply credit"
      onSubmit={async (values) => {
        await api(`/sales/credit-notes/${values.noteId}/apply`, 'POST', { invoiceId: doc.id, amount: values.amount });
        setVersion(version + 1);
        await Promise.all([reload(), notes.reload()]);
      }}
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Credit note">
          <select className="input" name="noteId">
            {open.map((note) => (
              <option key={note.id} value={note.id}>
                {note.number} ({money(note.balance)} left)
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
