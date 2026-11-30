'use client';

import { useState } from 'react';
import { Panel } from '@/components/crm';
import { Alert, Form, useMe, when } from '@/components/ui';
import { api, useApi } from '@/lib/api';

interface Comment {
  id: number;
  body: string;
  createdAt: string;
  createdBy: number | null;
  author: string | null;
}

/** Staff-only discussion on a record. `path` is the record's own address, such as /contracts/4. */
export function Comments({ path }: { path: string }) {
  const { me } = useMe();
  const list = useApi<Comment[]>(`${path}/comments`);
  const [error, setError] = useState('');
  return (
    <Panel title="Comments">
      <p className="text-xs text-slate-500">Seen by staff only, never by the customer.</p>
      <Alert>{list.error || error}</Alert>
      <Form
        submit="Comment"
        onSubmit={async (values, form) => {
          await api(`${path}/comments`, 'POST', { body: values.body });
          form.reset();
          await list.reload();
        }}
      >
        <textarea className="input" name="body" rows={2} required aria-label="New comment" />
      </Form>
      <ul className="space-y-2 text-sm">
        {list.data?.map((comment) => (
          <li key={comment.id} className="border-t border-slate-100 pt-2">
            <p className="whitespace-pre-wrap">{comment.body}</p>
            <p className="text-xs text-slate-500">
              {comment.author ?? 'Someone'} · {when(comment.createdAt)}
              {(me.isAdmin || comment.createdBy === me.id) && (
                <button
                  className="ml-2 text-red-700 hover:underline"
                  onClick={async () => {
                    if (!window.confirm('Delete this comment?')) return;
                    await api(`${path}/comments/${comment.id}`, 'DELETE').catch((reason: Error) => setError(reason.message));
                    await list.reload();
                  }}
                >
                  Delete
                </button>
              )}
            </p>
          </li>
        ))}
      </ul>
    </Panel>
  );
}
