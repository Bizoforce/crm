'use client';

import { useState } from 'react';
import { Panel } from '@/components/crm';
import { Alert, Field, Form, Page, useCan, useMe, when } from '@/components/ui';
import { api, useApi } from '@/lib/api';

interface Post {
  id: number;
  body: string;
  createdAt: string;
  createdBy: number | null;
  author: string | null;
  comments: { id: number; body: string; createdBy: number | null; author: string | null }[];
  pinned: boolean;
  likes: number;
  likedBy: number[];
  files: { id: number; name: string }[];
}
interface Announcement {
  id: number;
  title: string;
  body: string;
  showStaff: boolean;
  showPortal: boolean;
}

export default function NewsfeedPage() {
  const { me } = useMe();
  const can = useCan();
  const [limit, setLimit] = useState(50);
  const posts = useApi<Post[]>(`/extras/posts?limit=${limit}`);
  const [editingPost, setEditingPost] = useState<number | null>(null);
  const [editingNote, setEditingNote] = useState<Announcement | null>(null);
  const announcements = useApi<Announcement[]>('/extras/announcements');
  const [error, setError] = useState('');

  const remove = async (path: string, reload: () => Promise<void>) => {
    if (!window.confirm('Delete this?')) return;
    await api(path, 'DELETE').catch((reason: Error) => setError(reason.message));
    await reload();
  };
  const react = async (postId: number, what: 'like' | 'pin') => {
    await api(`/extras/posts/${postId}/${what}`, 'POST').catch((reason: Error) => setError(reason.message));
    await posts.reload();
  };
  const send = async (body: object, form: HTMLFormElement) => {
    await api('/extras/posts', 'POST', body);
    form.reset();
    await posts.reload();
  };

  return (
    <Page title="Newsfeed & announcements">
      <Alert>{posts.error || announcements.error || error}</Alert>
      <div className="grid items-start gap-4 xl:grid-cols-[2fr_1fr]">
        <div className="space-y-3">
          <div className="card">
            <Form submit="Post" onSubmit={(values, form) => send({ body: values.body }, form)}>
              <textarea className="input" name="body" rows={3} required aria-label="New post" placeholder="Share something with the team" />
            </Form>
          </div>
          {posts.data?.map((post) => (
            <article key={post.id} className="card space-y-2 text-sm">
              <p className="text-xs text-slate-500">
                {post.author ?? 'Someone'} · {when(post.createdAt)}
                {(me.isAdmin || post.createdBy === me.id) && (
                  <button className="ml-2 text-indigo-700 hover:underline" onClick={() => setEditingPost(editingPost === post.id ? null : post.id)}>
                    {editingPost === post.id ? 'Cancel' : 'Edit'}
                  </button>
                )}
                {(me.isAdmin || post.createdBy === me.id) && (
                  <button className="ml-2 text-red-700 hover:underline" onClick={() => remove(`/extras/posts/${post.id}`, posts.reload)}>
                    Delete
                  </button>
                )}
              </p>
              {editingPost === post.id ? (
                <Form
                  submit="Save post"
                  onSubmit={async (values) => {
                    await api(`/extras/posts/${post.id}`, 'PATCH', { body: values.body });
                    setEditingPost(null);
                    await posts.reload();
                  }}
                >
                  <textarea className="input" name="body" rows={3} required aria-label="Post" defaultValue={post.body} />
                </Form>
              ) : (
                <p className="whitespace-pre-wrap">{post.body}</p>
              )}
              {post.files.map((file) => (
                <a key={file.id} className="block text-indigo-700 hover:underline" href={`/api/extras/posts/${post.id}/attachments/${file.id}`}>
                  {file.name}
                </a>
              ))}
              <p className="flex items-center gap-3 text-xs">
                {post.createdBy === me.id && (
                  <label className="cursor-pointer text-indigo-700 hover:underline">
                    Attach file
                    <input
                      type="file"
                      className="sr-only"
                      onChange={async (event) => {
                        const file = event.target.files?.[0];
                        if (!file) return;
                        const form = new FormData();
                        form.set('file', file);
                        await api(`/extras/posts/${post.id}/attachments`, 'POST', form).catch((reason: Error) => setError(reason.message));
                        event.target.value = '';
                        await posts.reload();
                      }}
                    />
                  </label>
                )}
                <button className="text-indigo-700 hover:underline" aria-pressed={post.likedBy.includes(me.id)} onClick={() => react(post.id, 'like')}>
                  {post.likedBy.includes(me.id) ? 'Liked' : 'Like'}
                  {post.likes > 0 && ` · ${post.likes}`}
                </button>
                {me.isAdmin && (
                  <button className="text-indigo-700 hover:underline" onClick={() => react(post.id, 'pin')}>
                    {post.pinned ? 'Unpin' : 'Pin'}
                  </button>
                )}
                {post.pinned && <span className="text-slate-500">Pinned</span>}
              </p>
              <ul className="space-y-1 border-l-2 border-slate-200 pl-3">
                {post.comments.map((comment) => (
                  <li key={comment.id}>
                    {comment.body} <span className="text-xs text-slate-500">{comment.author}</span>
                    {(me.isAdmin || comment.createdBy === me.id) && (
                      <button className="ml-2 text-xs text-red-700 hover:underline" onClick={() => remove(`/extras/posts/${comment.id}`, posts.reload)}>
                        Delete
                      </button>
                    )}
                  </li>
                ))}
              </ul>
              <Form submit="Comment" onSubmit={(values, form) => send({ body: values.body, parentId: post.id }, form)}>
                <input className="input" name="body" required aria-label="Comment" />
              </Form>
            </article>
          ))}
          {(posts.data?.length ?? 0) >= limit && limit < 1000 && (
            <button className="btn-light" onClick={() => setLimit(limit + 50)}>
              Load more
            </button>
          )}
        </div>

        <div className="space-y-3">
          <Panel title="Announcements">
            <ul className="space-y-2 text-sm">
              {announcements.data?.map((item) => (
                <li key={item.id}>
                  <p className="font-medium">{item.title}</p>
                  <p className="whitespace-pre-wrap">{item.body}</p>
                  <p className="text-xs text-slate-500">
                    {[item.showStaff && 'Staff', item.showPortal && 'Customers'].filter(Boolean).join(' and ') || 'Hidden'}
                    {can('announcements', 'create') && (
                      <button className="ml-2 text-indigo-700 hover:underline" onClick={() => setEditingNote(item)}>
                        Edit
                      </button>
                    )}
                    {can('announcements', 'delete') && (
                      <button className="ml-2 text-red-700 hover:underline" onClick={() => remove(`/extras/announcements/${item.id}`, announcements.reload)}>
                        Delete
                      </button>
                    )}
                  </p>
                </li>
              ))}
            </ul>
          </Panel>
          {can('announcements', 'create') && (
            <Panel title={editingNote ? 'Edit announcement' : 'New announcement'} onClose={editingNote ? () => setEditingNote(null) : undefined}>
              <Form
                key={editingNote?.id ?? 'new'}
                submit={editingNote ? 'Save' : 'Publish'}
                onSubmit={async (values, form) => {
                  const data = new FormData(form);
                  await api(editingNote ? `/extras/announcements/${editingNote.id}` : '/extras/announcements', editingNote ? 'PATCH' : 'POST', {
                    title: values.title,
                    body: values.body,
                    showStaff: data.has('showStaff'),
                    showPortal: data.has('showPortal'),
                  });
                  form.reset();
                  setEditingNote(null);
                  await announcements.reload();
                }}
              >
                <Field label="Title">
                  <input className="input" name="title" required defaultValue={editingNote?.title} />
                </Field>
                <textarea className="input" name="body" rows={3} aria-label="Announcement text" defaultValue={editingNote?.body} />
                <label className="flex gap-2 text-sm">
                  <input type="checkbox" name="showStaff" defaultChecked={editingNote?.showStaff ?? true} /> Show to staff
                </label>
                <label className="flex gap-2 text-sm">
                  <input type="checkbox" name="showPortal" defaultChecked={editingNote?.showPortal} /> Show to customers in the portal
                </label>
              </Form>
            </Panel>
          )}
        </div>
      </div>
    </Page>
  );
}
