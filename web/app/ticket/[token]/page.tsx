'use client';

// One ticket, followed by its private link. No sign-in.
import { useParams } from 'next/navigation';
import { Logo } from '@/components/logo';
import { Alert, Form, when } from '@/components/ui';
import { api, useApi } from '@/lib/api';
import { setCompanyFormat } from '@/lib/format';

interface Shown {
  id: number;
  subject: string;
  status: string;
  closed: boolean;
  company: string;
  profile: Record<string, string>;
  replies: { id: number; body: string; kind: string; author: string; createdAt: string }[];
}

export default function PublicTicket() {
  const { token } = useParams<{ token: string }>();
  const ticket = useApi<Shown>(`/public/tickets/${token}`);
  const data = ticket.data;
  setCompanyFormat(data?.profile);

  return (
    <main className="mx-auto max-w-2xl space-y-3 p-4">
      <meta name="referrer" content="no-referrer" />
      <Alert>{ticket.error}</Alert>
      {data && (
        <>
          <Logo company={data.profile} />
          <h1 className="text-xl font-semibold">
            #{data.id} {data.subject}
          </h1>
          <p className="text-sm text-slate-500">
            {data.company} · {data.status}
          </p>
          {data.replies.map((reply) => (
            <article key={reply.id} className="card text-sm">
              <p className="mb-1 text-xs text-slate-500">
                {reply.author} · {when(reply.createdAt)}
              </p>
              <p className="whitespace-pre-wrap">{reply.body}</p>
            </article>
          ))}
          <div className="card">
            <Form
              submit="Send reply"
              onSubmit={async (values, form) => {
                await api(`/public/tickets/${token}`, 'POST', { message: values.message });
                form.reset();
                await ticket.reload();
              }}
            >
              <textarea className="input" name="message" rows={4} required aria-label="Your reply" />
            </Form>
          </div>
        </>
      )}
    </main>
  );
}
