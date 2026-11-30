'use client';

import { useEffect, useState } from 'react';
import { Panel } from '@/components/crm';
import { Alert, Field, Form, Page, useCan, when } from '@/components/ui';
import { api, useApi } from '@/lib/api';

interface Summary {
  id: number;
  groupId: number;
  group: string;
  title: string;
  published: boolean;
  position: number;
  internal: boolean;
  updatedAt: string;
  views: number;
  helpful: number;
  notHelpful: number;
}
type Article = Summary & { body: string };

export default function KnowledgePage() {
  const can = useCan();
  const [search, setSearch] = useState('');
  const list = useApi<{ groups: { id: number; name: string }[]; articles: Summary[] }>(`/knowledge?search=${encodeURIComponent(search)}`);
  const [open, setOpen] = useState<Article | null>(null);
  const [editing, setEditing] = useState<Article | 'new' | null>(null);
  const [error, setError] = useState('');
  const current = editing === 'new' ? null : editing;
  const groups = list.data?.groups ?? [];

  const act = async (work: () => Promise<unknown>) => {
    setError('');
    await work().catch((reason: Error) => setError(reason.message));
  };
  const read = (id: number) => act(async () => setOpen(await api<Article>(`/knowledge/${id}`)));

  // The global search links here with ?article=.
  useEffect(() => {
    const id = Number(new URLSearchParams(window.location.search).get('article'));
    if (id) api<Article>(`/knowledge/${id}`).then(setOpen, (reason: Error) => setError(reason.message));
  }, []);

  return (
    <Page
      title="Knowledge base"
      action={
        can('knowledge_base', 'create') &&
        groups.length > 0 && (
          <button
            className="btn"
            onClick={() => {
              setOpen(null);
              setEditing('new');
            }}
          >
            New article
          </button>
        )
      }
    >
      <Alert>{list.error || error}</Alert>

      {editing && (
        <Panel title={current ? 'Edit article' : 'New article'} onClose={() => setEditing(null)}>
          <Form
            key={current?.id ?? 'new'}
            submit="Save article"
            onSubmit={async (values, form) => {
              const data = new FormData(form);
              const saved = await api<{ id: number }>(current ? `/knowledge/${current.id}` : '/knowledge', current ? 'PATCH' : 'POST', {
                groupId: Number(values.groupId),
                title: values.title,
                position: Number(values.position || 0),
                body: values.body,
                published: data.has('published'),
                internal: data.has('internal'),
              });
              setEditing(null);
              await list.reload();
              await read(saved.id);
            }}
          >
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Title">
                <input className="input" name="title" required defaultValue={current?.title} />
              </Field>
              <Field label="Group">
                <select className="input" name="groupId" defaultValue={current?.groupId}>
                  {groups.map((group) => (
                    <option key={group.id} value={group.id}>
                      {group.name}
                    </option>
                  ))}
                </select>
              </Field>
            </div>
            <Field label="Order within its group (lower comes first)">
              <input className="input w-32" type="number" name="position" min={0} max={10000} defaultValue={current?.position ?? 0} />
            </Field>
            <Field label="Article (plain text)">
              <textarea className="input" name="body" rows={12} defaultValue={current?.body} />
            </Field>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" name="published" defaultChecked={current?.published} /> Published (staff can read it)
            </label>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" name="internal" defaultChecked={current?.internal ?? true} /> Internal only (never shown to customers)
            </label>
          </Form>
        </Panel>
      )}

      {open && !editing && (
        <Panel title={open.title} onClose={() => setOpen(null)}>
          <p className="text-xs text-slate-500">
            {open.group} · updated {when(open.updatedAt)} {!open.published && '· draft'} {open.internal && '· internal'}
            {' · '}
            {open.views} view(s) · helpful {open.helpful}, not helpful {open.notHelpful}
          </p>
          <div className="whitespace-pre-wrap text-sm">{open.body}</div>
          <div className="flex gap-3">
            {can('knowledge_base', 'edit') && (
              <button className="btn-light" onClick={() => setEditing(open)}>
                Edit
              </button>
            )}
            {can('knowledge_base', 'delete') && (
              <button
                className="text-sm text-red-700 hover:underline"
                onClick={() =>
                  window.confirm(`Delete "${open.title}"?`) &&
                  act(async () => {
                    await api(`/knowledge/${open.id}`, 'DELETE');
                    setOpen(null);
                    await list.reload();
                  })
                }
              >
                Delete
              </button>
            )}
          </div>
        </Panel>
      )}

      <input className="input max-w-xs" placeholder="Search articles" aria-label="Search articles" value={search} onChange={(e) => setSearch(e.target.value)} />
      <div className="grid items-start gap-4 md:grid-cols-2 xl:grid-cols-3">
        {groups.map((group) => {
          const articles = list.data!.articles.filter((a) => a.groupId === group.id);
          return (
            <Panel key={group.id} title={group.name}>
              {can('knowledge_base', 'edit') && (
                <p className="flex gap-3 text-xs">
                  <button
                    className="text-indigo-700 hover:underline"
                    onClick={() => {
                      const name = window.prompt('Group name', group.name)?.trim();
                      if (name) act(async () => { await api(`/knowledge/groups/${group.id}`, 'PATCH', { name }); await list.reload(); });
                    }}
                  >
                    Rename
                  </button>
                  {groups[0].id !== group.id && (
                    <button
                      className="text-indigo-700 hover:underline"
                      onClick={() => {
                        const ids = groups.map((item) => item.id);
                        const at = ids.indexOf(group.id);
                        [ids[at - 1], ids[at]] = [ids[at], ids[at - 1]];
                        act(async () => { await api('/knowledge/groups/order', 'POST', { ids }); await list.reload(); });
                      }}
                    >
                      Move earlier
                    </button>
                  )}
                </p>
              )}
              <ul className="space-y-1 text-sm">
                {articles.map((article) => (
                  <li key={article.id}>
                    <button className="text-left text-indigo-700 hover:underline" onClick={() => read(article.id)}>
                      {article.title}
                    </button>
                    {!article.published && <span className="ml-2 text-xs text-amber-700">Draft</span>}
                    {article.views + article.helpful + article.notHelpful > 0 && (
                      <span className="ml-2 text-xs text-slate-500">
                        {article.views} views · {article.helpful} yes / {article.notHelpful} no
                      </span>
                    )}
                  </li>
                ))}
              </ul>
              {articles.length === 0 && (
                <p className="text-sm text-slate-500">
                  No articles.
                  {can('knowledge_base', 'delete') && !search && (
                    <button
                      className="ml-2 text-red-700 hover:underline"
                      onClick={() =>
                        window.confirm(`Delete group "${group.name}"?`) &&
                        act(async () => {
                          await api(`/knowledge/groups/${group.id}`, 'DELETE');
                          await list.reload();
                        })
                      }
                    >
                      Delete group
                    </button>
                  )}
                </p>
              )}
            </Panel>
          );
        })}
      </div>
      {can('knowledge_base', 'create') && (
        <div className="max-w-sm">
          <Panel title="New group">
            <Form
              submit="Add group"
              onSubmit={async (values, form) => {
                await api('/knowledge/groups', 'POST', { name: values.name });
                form.reset();
                await list.reload();
              }}
            >
              <input className="input" name="name" required aria-label="Group name" />
            </Form>
          </Panel>
        </div>
      )}
    </Page>
  );
}
