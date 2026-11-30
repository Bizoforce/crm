'use client';

import { useState } from 'react';
import { PermissionBoxes, readPermissions } from '@/components/permission-boxes';
import { Alert, Field, Form, Page, useCan } from '@/components/ui';
import { api, useApi } from '@/lib/api';

interface Role {
  id: number;
  name: string;
  permissions: Record<string, string[]>;
  _count: { staff: number };
}

export default function RolesPage() {
  const can = useCan();
  const roles = useApi<Role[]>('/roles');
  const features = useApi<Record<string, string[]>>('/roles/features');
  const [editing, setEditing] = useState<Role | 'new' | null>(null);
  const [error, setError] = useState('');
  const current = editing === 'new' ? null : editing;

  return (
    <Page
      title="Roles"
      action={
        can('roles', 'create') && (
          <button className="btn" onClick={() => setEditing('new')}>
            Add role
          </button>
        )
      }
    >
      <Alert>{roles.error || error}</Alert>

      {editing && features.data && (
        <div className="card max-w-2xl">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="font-semibold">{current ? `Edit ${current.name}` : 'New role'}</h2>
            <button className="btn-light" onClick={() => setEditing(null)}>
              Close
            </button>
          </div>
          <Form
            key={current?.id ?? 'new'}
            submit="Save"
            onSubmit={async (values, form) => {
              const permissions = readPermissions(features.data!, form);
              await api(current ? `/roles/${current.id}` : '/roles', current ? 'PUT' : 'POST', { name: values.name, permissions });
              await roles.reload();
              setEditing(null);
            }}
          >
            <Field label="Role name">
              <input className="input" name="name" required defaultValue={current?.name} />
            </Field>
            <PermissionBoxes features={features.data} chosen={current?.permissions} />
          </Form>
        </div>
      )}

      <div className="card overflow-x-auto">
        <table className="table">
          <thead>
            <tr>
              <th>Role</th>
              <th>Staff</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {roles.data?.map((role) => (
              <tr key={role.id}>
                <td>{role.name}</td>
                <td>{role._count.staff}</td>
                <td className="space-x-3">
                  {can('roles', 'edit') && (
                    <button className="text-indigo-700 hover:underline" onClick={() => setEditing(role)}>
                      Edit
                    </button>
                  )}
                  {can('roles', 'delete') && (
                    <button
                      className="text-red-700 hover:underline"
                      onClick={async () => {
                        if (!window.confirm(`Delete the role "${role.name}"?`)) return;
                        setError('');
                        await api(`/roles/${role.id}`, 'DELETE').catch((reason: Error) => setError(reason.message));
                        await roles.reload();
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
        {roles.data?.length === 0 && <p className="pt-3 text-sm text-slate-500">No roles yet. Add one to give staff access.</p>}
      </div>
    </Page>
  );
}
