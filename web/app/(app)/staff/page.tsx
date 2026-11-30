'use client';

import { useState } from 'react';
import { PermissionBoxes, readPermissions } from '@/components/permission-boxes';
import { Alert, Field, Form, fullName, Page, useCan, useMe, when } from '@/components/ui';
import { api, useApi } from '@/lib/api';

interface Staff {
  id: number;
  email: string;
  firstName: string;
  lastName: string;
  isAdmin: boolean;
  active: boolean;
  roleId: number | null;
  totpEnabled: boolean;
  phone: string;
  lastLoginAt: string | null;
  role: { name: string } | null;
  ownPermissions: Record<string, string[]> | null;
}
interface Role {
  id: number;
  name: string;
  permissions: Record<string, string[]>;
}

const WORK_NAMES: Record<string, string> = {
  leads: 'Open leads',
  customers: 'Customers looked after',
  tasks: 'Unfinished tasks',
  projects: 'Running projects',
  tickets: 'Open tickets',
  opportunities: 'Open opportunities',
  submissions: 'Submissions in progress',
  purchaseOrders: 'Open purchase orders',
  reminders: 'Reminders',
};

function Reassign({ person, others, onClose }: { person: Staff; others: Staff[]; onClose: () => void }) {
  const work = useApi<Record<string, number>>(`/staff/${person.id}/open-work`);
  const entries = Object.entries(work.data ?? {}).filter(([, count]) => count > 0);
  return (
    <div className="card max-w-lg space-y-3">
      <div className="flex items-center justify-between">
        <h2 className="font-semibold">Hand over the work of {fullName(person)}</h2>
        <button className="btn-light" onClick={onClose}>
          Close
        </button>
      </div>
      <Alert>{work.error}</Alert>
      <ul className="text-sm">
        {entries.map(([name, count]) => (
          <li key={name}>
            {WORK_NAMES[name] ?? name}: {count}
          </li>
        ))}
      </ul>
      {work.data && entries.length === 0 && <p className="text-sm text-slate-500">Nothing open.</p>}
      {entries.length > 0 && (
        <Form
          submit="Hand over"
          done="Handed over."
          onSubmit={async (values) => {
            await api(`/staff/${person.id}/reassign`, 'POST', { toId: Number(values.toId) });
            await work.reload();
          }}
        >
          <Field label="To (they will be able to see these records only if their permissions allow)">
            <select className="input" name="toId">
              {others.map((other) => (
                <option key={other.id} value={other.id}>
                  {fullName(other)}
                </option>
              ))}
            </select>
          </Field>
        </Form>
      )}
    </div>
  );
}

export default function StaffPage() {
  const { me } = useMe();
  const can = useCan();
  const staff = useApi<Staff[]>('/staff');
  // Without permission to view roles, the role list is simply not offered.
  const roles = useApi<Role[]>('/roles');
  const [editing, setEditing] = useState<Staff | 'new' | null>(null);
  const features = useApi<Record<string, string[]>>('/roles/features');
  const [access, setAccess] = useState<Staff | null>(null);
  const [leaver, setLeaver] = useState<Staff | null>(null);
  const current = editing === 'new' ? null : editing;
  // Another person's sign-in details are an administrator's to change.
  const signInLocked = !!current && !me.isAdmin && current.id !== me.id;

  return (
    <Page
      title="Staff"
      action={
        can('staff', 'create') && (
          <button className="btn" onClick={() => setEditing('new')}>
            Add staff
          </button>
        )
      }
    >
      <Alert>{staff.error}</Alert>

      {editing && (
        <div className="card max-w-lg">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="font-semibold">{current ? `Edit ${fullName(current)}` : 'New staff member'}</h2>
            <button className="btn-light" onClick={() => setEditing(null)}>
              Close
            </button>
          </div>
          <Form
            key={current?.id ?? 'new'}
            submit="Save"
            onSubmit={async (values) => {
              const body = {
                firstName: values.firstName,
                lastName: values.lastName,
                email: values.email,
                ...(roles.data ? { roleId: values.roleId ? Number(values.roleId) : null } : {}),
                ...(me.isAdmin ? { isAdmin: values.isAdmin === 'on' } : {}),
                active: values.active === 'on',
                ...(values.password ? { password: values.password } : {}),
              };
              await api(current ? `/staff/${current.id}` : '/staff', current ? 'PATCH' : 'POST', body);
              await staff.reload();
              setEditing(null);
            }}
          >
            <Field label="First name">
              <input className="input" name="firstName" required defaultValue={current?.firstName} />
            </Field>
            <Field label="Last name">
              <input className="input" name="lastName" required defaultValue={current?.lastName} />
            </Field>
            <Field label="Email">
              <input className="input" name="email" type="email" required defaultValue={current?.email} readOnly={signInLocked} />
            </Field>
            {!signInLocked && (
            <Field label={current ? 'New password (leave empty to keep)' : 'Password'}>
              <input className="input" name="password" type="password" minLength={10} required={!current} autoComplete="new-password" />
            </Field>
            )}
            {roles.data && (
              <Field label="Role">
                <select className="input" name="roleId" defaultValue={current?.roleId ?? ''}>
                  <option value="">No role</option>
                  {roles.data.map((role) => (
                    <option key={role.id} value={role.id}>
                      {role.name}
                    </option>
                  ))}
                </select>
              </Field>
            )}
            {me.isAdmin && (
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" name="isAdmin" defaultChecked={current?.isAdmin} /> Administrator (full access)
              </label>
            )}
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" name="active" defaultChecked={current?.active ?? true} /> Active
            </label>
          </Form>
        </div>
      )}

      {access && features.data && (
        <div className="card max-w-2xl space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="font-semibold">Own permissions for {fullName(access)}</h2>
            <button className="btn-light" onClick={() => setAccess(null)}>
              Close
            </button>
          </div>
          <p className="text-sm text-slate-500">
            These replace the role’s permissions for this person only. {access.ownPermissions ? 'They are in use now.' : 'They are following the role now.'}
          </p>
          <Form
            key={access.id}
            submit="Use these permissions"
            onSubmit={async (_, form) => {
              await api(`/staff/${access.id}/permissions`, 'PUT', { permissions: readPermissions(features.data!, form) });
              await staff.reload();
              setAccess(null);
            }}
          >
            <PermissionBoxes
              features={features.data}
              chosen={access.ownPermissions ?? roles.data?.find((role) => role.id === access.roleId)?.permissions}
            />
          </Form>
          {access.ownPermissions && (
            <button
              className="text-sm text-indigo-700 hover:underline"
              onClick={async () => {
                await api(`/staff/${access.id}/permissions`, 'PUT', { permissions: null });
                await staff.reload();
                setAccess(null);
              }}
            >
              Go back to the role’s permissions
            </button>
          )}
        </div>
      )}

      {leaver && (
        <Reassign
          key={leaver.id}
          person={leaver}
          others={staff.data?.filter((other) => other.active && other.id !== leaver.id) ?? []}
          onClose={() => setLeaver(null)}
        />
      )}

      <div className="card overflow-x-auto">
        <table className="table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Email</th>
              <th>Role</th>
              <th>Two-factor</th>
              <th>Last sign-in</th>
              <th>Status</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {staff.data?.map((person) => (
              <tr key={person.id}>
                <td>
                  {fullName(person)}
                  {person.phone && <span className="block text-xs text-slate-500">{person.phone}</span>}
                </td>
                <td>{person.email}</td>
                <td>
                  {person.isAdmin ? 'Administrator' : (person.role?.name ?? '—')}
                  {person.ownPermissions && <span className="block text-xs text-slate-500">own permissions</span>}
                </td>
                <td>{person.totpEnabled ? 'On' : 'Off'}</td>
                <td>{person.lastLoginAt ? when(person.lastLoginAt) : 'Never'}</td>
                <td>{person.active ? 'Active' : 'Inactive'}</td>
                <td className="space-x-3">
                  {can('staff', 'edit') && features.data && !person.isAdmin && person.id !== me.id && (
                    <button className="text-indigo-700 hover:underline" onClick={() => setAccess(person)}>
                      Permissions
                    </button>
                  )}
                  {can('staff', 'edit') && (me.isAdmin || !person.isAdmin) && (
                    <button className="text-indigo-700 hover:underline" onClick={() => setEditing(person)}>
                      Edit
                    </button>
                  )}
                  {me.isAdmin && !person.active && (
                    <button className="text-indigo-700 hover:underline" onClick={() => setLeaver(person)}>
                      Hand over work
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Page>
  );
}
