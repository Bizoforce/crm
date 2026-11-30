'use client';

import { useState } from 'react';
import { Panel } from '@/components/crm';
import { UploadLink } from '@/components/upload-link';
import { Alert, Form, useMe, when } from '@/components/ui';
import { api, useApi } from '@/lib/api';

interface Attached {
  id: number;
  name: string;
  size: number;
  createdAt: string;
  uploadedBy: number | null;
  uploader: string | null;
  shared: boolean;
  resume: boolean;
  category: string;
  /** Sent in by the person themselves, on their upload link. */
  byOwner: boolean;
}

// The same lists as the server's.
const EMPLOYEE_CATEGORIES = [
  'ID proof',
  'Address proof',
  'Offer letter',
  'Employment contract',
  'Education certificate',
  'Experience letter',
  'Bank and tax',
  'Medical',
  'Other',
];
const CANDIDATE_CATEGORIES = ['Resume', 'ID proof', 'Address proof', 'Education certificate', 'Experience letter', 'Bank and tax', 'Other'];

const size = (bytes: number) => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);

/** Files on one record. `path` is the record's own address, such as /projects/4. */
export function Attachments({ path, readOnly, onChange }: { path: string; readOnly?: boolean; onChange?: () => unknown }) {
  const { me } = useMe();
  const files = useApi<Attached[]>(`${path}/attachments`);
  const [error, setError] = useState('');
  // Only these records have a portal page that could show a file.
  const canShare = /^\/(customers|projects|sales|contracts)\//.test(path);
  // A candidate's files can be marked as their resume.
  const isCandidate = path.startsWith('/resources/candidates/');
  // An employee's documents are kept by kind.
  const isEmployee = path.startsWith('/hr/employees/');
  // Employees and candidates have kinds of document, and may send their own.
  const categories = isEmployee ? EMPLOYEE_CATEGORIES : isCandidate ? CANDIDATE_CATEGORIES : null;
  const [only, setOnly] = useState('');
  const shown = (files.data ?? []).filter((file) => !only || (file.category || 'No category') === only);
  const kinds = [...new Set((files.data ?? []).map((file) => file.category || 'No category'))];
  const reload = async () => {
    await files.reload();
    await onChange?.();
  };

  return (
    <Panel title="Files">
      <Alert>{files.error || error}</Alert>
      {categories && !readOnly && <UploadLink path={path} />}
      {categories && kinds.length > 1 && (
        <label className="block text-sm">
          Show{' '}
          <select className="input inline-block w-auto" value={only} onChange={(event) => setOnly(event.target.value)}>
            <option value="">All categories</option>
            {kinds.map((kind) => (
              <option key={kind}>{kind}</option>
            ))}
          </select>
        </label>
      )}
      <ul className="space-y-2 text-sm">
        {shown.map((file) => (
          <li key={file.id} className="border-t border-slate-100 pt-2">
            <a className="break-all text-indigo-700 hover:underline" href={`/api${path}/attachments/${file.id}`}>
              {file.name}
            </a>
            {categories &&
              (readOnly ? (
                <span className="ml-2 rounded bg-slate-100 px-1.5 text-xs">{file.category || 'No category'}</span>
              ) : (
                <select
                  className="input ml-2 inline-block w-auto py-0.5 text-xs"
                  aria-label={`Category of ${file.name}`}
                  value={file.category}
                  onChange={async (event) => {
                    setError('');
                    await api(`${path}/attachments/${file.id}`, 'PATCH', { category: event.target.value }).catch((reason: Error) =>
                      setError(reason.message),
                    );
                    await files.reload();
                  }}
                >
                  {!file.category && <option value="">No category</option>}
                  {categories.map((kind) => (
                    <option key={kind}>{kind}</option>
                  ))}
                </select>
              ))}
            {isCandidate && (
              <label className="flex items-center gap-1 text-xs">
                <input
                  type="checkbox"
                  checked={file.resume}
                  disabled={readOnly}
                  onChange={async (event) => {
                    setError('');
                    await api(`${path}/attachments/${file.id}`, 'PATCH', { resume: event.target.checked }).catch((reason: Error) => setError(reason.message));
                    await reload();
                  }}
                />
                Resume
              </label>
            )}
            {canShare && (me.isAdmin || file.uploadedBy === me.id) && (
              <label className="flex items-center gap-1 text-xs">
                <input
                  type="checkbox"
                  checked={file.shared}
                  onChange={async (event) => {
                    setError('');
                    await api(`${path}/attachments/${file.id}`, 'PATCH', { shared: event.target.checked }).catch((reason: Error) => setError(reason.message));
                    await files.reload();
                  }}
                />
                Show to the customer in their portal
              </label>
            )}
            <p className="text-xs text-slate-500">
              {size(file.size)} · {file.uploader ?? 'Someone'} · {when(file.createdAt)}
              {!readOnly && (me.isAdmin || file.uploadedBy === me.id || file.byOwner) && (
                <button
                  className="ml-2 text-red-700 hover:underline"
                  onClick={async () => {
                    if (!window.confirm(`Delete "${file.name}"?`)) return;
                    setError('');
                    await api(`${path}/attachments/${file.id}`, 'DELETE').catch((reason: Error) => setError(reason.message));
                    await reload();
                  }}
                >
                  Delete
                </button>
              )}
            </p>
          </li>
        ))}
      </ul>
      {files.data?.length === 0 && <p className="text-sm text-slate-500">No files yet.</p>}
      {!readOnly && (
      <Form
        submit="Attach file"
        onSubmit={async (_, form) => {
          const data = new FormData(form);
          const resume = data.has('asResume');
          data.delete('asResume');
          const category = String(data.get('category') ?? '');
          data.delete('category');
          const extra = resume ? '?resume=1' : category ? `?category=${encodeURIComponent(category)}` : '';
          await api(`${path}/attachments${extra}`, 'POST', data);
          form.reset();
          await reload();
        }}
      >
        {isEmployee && (
          <label className="block text-sm">
            <span className="font-medium text-slate-700">Category</span>
            <select className="input block max-w-sm" name="category" required defaultValue="">
              <option value="" disabled>
                Choose…
              </option>
              {EMPLOYEE_CATEGORIES.map((kind) => (
                <option key={kind}>{kind}</option>
              ))}
            </select>
          </label>
        )}
        <input className="block w-full text-sm" type="file" name="file" required aria-label="File to attach" />
        {isCandidate && files.data && (
          // Ticked to begin with while there is no resume. The key resets it when that changes.
          <label key={String(files.data.some((file) => file.resume))} className="flex items-center gap-2 text-sm">
            <input type="checkbox" name="asResume" defaultChecked={!files.data.some((file) => file.resume)} /> This is their resume
          </label>
        )}
        <p className="text-xs text-slate-500">Up to 10 MB each.</p>
      </Form>
      )}
    </Panel>
  );
}
