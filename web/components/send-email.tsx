'use client';

// The box for emailing something to a client: who, copies, subject and a message.
import { Alert, Field, Form } from '@/components/ui';
import { api, useApi } from '@/lib/api';

interface Compose {
  connected: boolean;
  recipients: { id: number; name: string; email: string; primary: boolean; optedOut: boolean }[];
  subject: string;
}

export function SendEmail({
  info,
  path,
  extra,
  note,
  subject,
  onSent,
}: {
  /** Where to ask who can be written to. */
  info: string;
  /** Where to send it. */
  path: string;
  extra?: object;
  note?: string;
  /** Overrides the suggested subject; empty lets the server choose one. */
  subject?: string;
  onSent?: () => unknown;
}) {
  const compose = useApi<Compose>(info);
  const data = compose.data;
  if (!data) return <Alert>{compose.error}</Alert>;
  if (!data.connected) return <p className="text-sm text-slate-500">No mail service is connected, so nothing can be sent. Set it up under Email.</p>;
  if (data.recipients.length === 0) return <p className="text-sm text-slate-500">Nobody here has an email address.</p>;
  // A lead has no contacts to choose between.
  const choose = data.recipients.some((person) => person.id > 0);

  return (
    <Form
      submit="Send email"
      done="Sent."
      onSubmit={async (values, form) => {
        await api(path, 'POST', {
          ...extra,
          contactIds: new FormData(form).getAll('contactIds').map(Number),
          cc: (values.cc ?? '').split(/[,;\s]+/).filter(Boolean),
          subject: values.subject,
          message: values.message,
        });
        await onSent?.();
      }}
    >
      <fieldset className="space-y-1 text-sm">
        <legend className="font-medium">To</legend>
        {data.recipients.map((person) => (
          <label key={person.id} className="flex items-center gap-2">
            {choose && <input type="checkbox" name="contactIds" value={person.id} defaultChecked={person.primary} disabled={person.optedOut} />}
            {person.name} &lt;{person.email}&gt;{person.optedOut && ' (asked not to receive these)'}
          </label>
        ))}
      </fieldset>
      <Field label="Copy to (up to 5 addresses)">
        <input className="input" name="cc" />
      </Field>
      <Field label="Subject">
        <input className="input" name="subject" maxLength={200} defaultValue={subject ?? data.subject} />
      </Field>
      <Field label="Message (a short default is used if left empty)">
        <textarea className="input" name="message" rows={4} maxLength={5000} />
      </Field>
      {note && <p className="text-xs text-slate-500">{note}</p>}
    </Form>
  );
}
