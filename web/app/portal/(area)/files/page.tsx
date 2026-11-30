'use client';

import { Alert, Form, Page, when } from '@/components/ui';
import { api, useApi } from '@/lib/api';

export default function PortalFiles() {
  const list = useApi<{ id: number; name: string; createdAt: string }[]>('/portal/files');
  return (
    <Page title="Files">
      <Alert>{list.error}</Alert>
      <div className="card max-w-md space-y-2">
        <h2 className="font-semibold">Send us a file</h2>
        <p className="text-sm text-slate-500">Up to 10 MB. Others at your company who use this portal can see it too.</p>
        <Form
          submit="Upload"
          done="Uploaded."
          onSubmit={async (_, form) => {
            await api('/portal/files', 'POST', new FormData(form));
            form.reset();
            await list.reload();
          }}
        >
          <input className="block text-sm" type="file" name="file" required aria-label="File" />
        </Form>
      </div>
      <ul className="card space-y-2 text-sm">
        {list.data?.map((file) => (
          <li key={file.id}>
            <a className="break-all text-indigo-700 hover:underline" href={`/api/portal/files/${file.id}`}>
              {file.name}
            </a>
            <span className="ml-2 text-xs text-slate-500">{when(file.createdAt)}</span>
          </li>
        ))}
        {list.data?.length === 0 && <li className="text-slate-500">No files yet.</li>}
      </ul>
    </Page>
  );
}
