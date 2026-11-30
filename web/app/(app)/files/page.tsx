'use client';

import { useState } from 'react';
import { Alert, Form, fullName, Page, useCan, when } from '@/components/ui';
import { api, useApi } from '@/lib/api';

interface StoredFile {
  id: number;
  name: string;
  size: number;
  createdAt: string;
  uploader: { firstName: string; lastName: string };
}

const size = (bytes: number) => (bytes < 1024 * 1024 ? `${Math.ceil(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);

export default function FilesPage() {
  const can = useCan();
  const files = useApi<StoredFile[]>('/files');
  const [error, setError] = useState('');

  return (
    <Page title="Files">
      <Alert>{files.error || error}</Alert>
      {can('files', 'create') && (
        <div className="card max-w-lg">
          <Form
            submit="Upload"
            done="Uploaded."
            onSubmit={async (_, form) => {
              await api('/files', 'POST', new FormData(form));
              form.reset();
              await files.reload();
            }}
          >
            <input className="block text-sm" type="file" name="file" required aria-label="File to upload" />
            <p className="text-xs text-slate-500">Up to 10 MB.</p>
          </Form>
        </div>
      )}
      <div className="card overflow-x-auto">
        <table className="table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Size</th>
              <th>Uploaded by</th>
              <th>When</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {files.data?.map((file) => (
              <tr key={file.id}>
                <td>
                  <a className="text-indigo-700 hover:underline" href={`/api/files/${file.id}/download`}>
                    {file.name}
                  </a>
                </td>
                <td>{size(file.size)}</td>
                <td>{fullName(file.uploader)}</td>
                <td>{when(file.createdAt)}</td>
                <td>
                  {can('files', 'delete') && (
                    <button
                      className="text-red-700 hover:underline"
                      onClick={async () => {
                        if (!window.confirm(`Delete "${file.name}"? This cannot be undone.`)) return;
                        setError('');
                        await api(`/files/${file.id}`, 'DELETE').catch((reason: Error) => setError(reason.message));
                        await files.reload();
                      }}
                    >
                      Delete
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {files.data?.length === 0 && <p className="pt-3 text-sm text-slate-500">No files yet.</p>}
      </div>
    </Page>
  );
}
