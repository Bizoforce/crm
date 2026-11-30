'use client';

// A document as shown to a customer: in the portal, or through a private link.
import { Paper, type PaperDoc } from '@/components/paper';
import { STATE_LABEL, type KindPath } from '@/components/sales';
import { Alert, Field, Form } from '@/components/ui';
import { api, useApi } from '@/lib/api';
import { setCompanyFormat } from '@/lib/format';
import { SignaturePad } from '@/components/signature-pad';
import { PayOnline } from '@/components/pay-online';

type Outside = PaperDoc & { path: KindPath; state: string; respondedBy: string | null; version: string; company: Record<string, string> };

export function OutsideDocument({ source, askName }: { source: string; askName: boolean }) {
  const doc = useApi<Outside>(source);
  const data = doc.data;
  if (!data) return <Alert>{doc.error}</Alert>;
  setCompanyFormat(data.company);
  const awaiting = data.path !== 'invoices' && data.state === 'sent';

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2 print:hidden">
        <p className="text-sm">
          {STATE_LABEL[data.state]}
          {data.respondedBy && ` · answered by ${data.respondedBy}`}
        </p>
        <div className="flex gap-2">
          <a className="btn-light" href={`/api${source}/pdf`}>
            Download PDF
          </a>
          <button className="btn-light" onClick={() => window.print()}>
            Print
          </button>
        </div>
      </div>
      <Paper kind={data.path} doc={data} company={data.company} />
      {data.path === 'invoices' && data.status === 'sent' && Number(data.balance) > 0 && (
        <PayOnline source={source} currency={data.currency} balance={data.balance} />
      )}
      {awaiting && (
        <div className="card max-w-md print:hidden">
          <Form
            submit="Send my answer"
            onSubmit={async (values) => {
              if (!window.confirm(`${values.answer === 'accepted' ? 'Accept' : 'Decline'} ${data.number}? This cannot be changed.`)) return;
              await api(`${source}/respond`, 'POST', { answer: values.answer, ...(askName ? { name: values.name } : {}), signature: values.signature ?? '', version: data.version });
              await doc.reload();
            }}
          >
            {askName && (
              <Field label="Your full name">
                <input className="input" name="name" required minLength={2} autoComplete="name" />
              </Field>
            )}
            <SignaturePad />
            <Field label="Your answer">
              <select className="input" name="answer" required defaultValue="">
                <option value="" disabled>
                  Choose…
                </option>
                <option value="accepted">I accept</option>
                <option value="declined">I decline</option>
              </select>
            </Field>
          </Form>
        </div>
      )}
    </div>
  );
}
