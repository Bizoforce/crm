'use client';

// Public contact or support form.
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { Alert, Field, Form } from '@/components/ui';
import { api, useApi } from '@/lib/api';
import { Captcha } from '@/components/captcha';

export default function PublicForm() {
  const { token } = useParams<{ token: string }>();
  const form = useApi<{ name: string; kind: 'lead' | 'ticket' | 'estimate' }>(`/public/forms/${token}`);
  const [done, setDone] = useState(false);
  const ticket = form.data?.kind === 'ticket';
  const estimate = form.data?.kind === 'estimate';

  return (
    <main className="mx-auto max-w-md p-4">
      <Alert>{form.error}</Alert>
      {done && <Alert kind="ok">Thank you. We have received your message.</Alert>}
      {form.data && !done && (
        <div className="card space-y-3">
          <h1 className="text-xl font-semibold">{form.data.name}</h1>
          <Form
            submit="Send"
            onSubmit={async (values, element) => {
              // Sent as form data only when there is a file to go with it.
              const data = new FormData(element);
              const file = data.get('file');
              const attached = file instanceof File && file.size > 0;
              const { file: _file, ...fields } = values;
              await api(`/public/forms/${token}`, 'POST', attached ? data : fields);
              setDone(true);
            }}
          >
            <Field label="Your name">
              <input className="input" name="name" required />
            </Field>
            <Field label="Email">
              <input className="input" name="email" type="email" required />
            </Field>
            {ticket ? (
              <Field label="Subject">
                <input className="input" name="subject" required />
              </Field>
            ) : (
              <>
                {estimate && (
                  <Field label="What it is for">
                    <input className="input" name="subject" />
                  </Field>
                )}
                <Field label="Phone">
                  <input className="input" name="phone" />
                </Field>
                <Field label="Company">
                  <input className="input" name="company" />
                </Field>
              </>
            )}
            <Field label={estimate ? 'What do you need?' : 'Message'}>
              <textarea className="input" name="message" rows={4} required={ticket || estimate} />
            </Field>
            {estimate && (
              <Field label="A file, if it helps (PDF, Word, Excel, text or picture, up to 5 MB)">
                <input className="block text-sm" type="file" name="file" accept=".pdf,.doc,.docx,.xls,.xlsx,.odt,.ods,.txt,.csv,.png,.jpg,.jpeg" />
              </Field>
            )}
            <Captcha />
            {/* Hidden from people; bots tend to fill it in. */}
            <input type="text" name="website" tabIndex={-1} autoComplete="off" aria-hidden="true" className="absolute -left-[9999px]" />
          </Form>
        </div>
      )}
    </main>
  );
}
