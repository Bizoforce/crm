'use client';

// The primary contact's view of who else at their company uses the portal.
import { useState } from 'react';
import { Panel } from '@/components/crm';
import { Alert, Field, Form, Page } from '@/components/ui';
import { api, useApi } from '@/lib/api';

interface Colleague {
  id: number;
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  title: string;
  isPrimary: boolean;
  active: boolean;
  access: string[];
  enabled: boolean;
  invited: boolean;
}
interface Invitation {
  emailed: boolean;
  path?: string;
  days: number;
}

const described = (invitation: Invitation) =>
  invitation.emailed
    ? 'An invitation was emailed to them.'
    : `Give them this link to choose a password (it works once, for ${invitation.days} days): ${window.location.origin}${invitation.path}`;

function Access({ mine, chosen }: { mine: string[]; chosen: string[] }) {
  return (
    <fieldset className="flex flex-wrap gap-x-4 text-sm">
      <legend className="font-medium">They may see</legend>
      {mine.map((section) => (
        <label key={section} className="flex items-center gap-1 capitalize">
          <input type="checkbox" name="access" value={section} defaultChecked={chosen.includes(section)} /> {section}
        </label>
      ))}
    </fieldset>
  );
}

export default function PortalColleagues() {
  const data = useApi<{ access: string[]; colleagues: Colleague[] }>('/portal/colleagues');
  const [editing, setEditing] = useState<Colleague | null>(null);
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const mine = data.data?.access ?? [];

  const run = async (work: () => Promise<unknown>) => {
    setError('');
    setNote('');
    await work().catch((reason: Error) => setError(reason.message));
    await data.reload();
  };

  return (
    <Page title="Colleagues">
      <Alert>{data.error || error}</Alert>
      {note && <p className="break-all rounded-md bg-amber-100 p-2 text-sm">{note}</p>}
      <div className="card overflow-x-auto">
        <table className="table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Email</th>
              <th>Phone</th>
              <th>Portal</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {data.data?.colleagues.map((person) => (
              <tr key={person.id}>
                <td>
                  {person.firstName} {person.lastName}
                  {person.isPrimary && <span className="ml-2 text-xs text-slate-500">Primary</span>}
                </td>
                <td>{person.email}</td>
                <td>{person.phone}</td>
                <td>{!person.active ? 'Removed' : person.enabled ? 'Signs in' : person.invited ? 'Invited' : 'No sign-in'}</td>
                <td className="space-x-3 whitespace-nowrap">
                  {!person.isPrimary && person.active && (
                    <>
                      <button className="text-indigo-700 hover:underline" onClick={() => setEditing(person)}>
                        Edit
                      </button>
                      {!person.enabled && person.email && (
                        <button
                          className="text-indigo-700 hover:underline"
                          onClick={() =>
                            run(async () => {
                              const access = person.access.filter((section) => mine.includes(section));
                              setNote(described(await api<Invitation>(`/portal/colleagues/${person.id}/invite`, 'POST', { access })));
                            })
                          }
                        >
                          Invite again
                        </button>
                      )}
                      <button
                        className="text-red-700 hover:underline"
                        onClick={() => {
                          if (window.confirm(`Remove ${person.firstName}? Only we can bring them back.`)) {
                            run(() => api(`/portal/colleagues/${person.id}`, 'PATCH', { active: false }));
                          }
                        }}
                      >
                        Remove
                      </button>
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="max-w-lg">
        <Panel title={editing ? 'Edit colleague' : 'Add a colleague'} onClose={editing ? () => setEditing(null) : undefined}>
          <Form
            key={editing?.id ?? 'new'}
            submit={editing ? 'Save' : 'Add colleague'}
            onSubmit={async (values, form) => {
              const body = {
                firstName: values.firstName,
                lastName: values.lastName,
                phone: values.phone,
                title: values.title,
                access: new FormData(form).getAll('access'),
              };
              if (editing) await api(`/portal/colleagues/${editing.id}`, 'PATCH', body);
              else {
                const made = await api<{ invitation: Invitation }>('/portal/colleagues', 'POST', { ...body, email: values.email });
                setNote(described(made.invitation));
              }
              form.reset();
              setEditing(null);
              await data.reload();
            }}
          >
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="First name">
                <input className="input" name="firstName" required defaultValue={editing?.firstName} />
              </Field>
              <Field label="Last name">
                <input className="input" name="lastName" defaultValue={editing?.lastName} />
              </Field>
              {!editing && (
                <Field label="Email">
                  <input className="input" type="email" name="email" required />
                </Field>
              )}
              <Field label="Phone">
                <input className="input" name="phone" defaultValue={editing?.phone} />
              </Field>
              <Field label="Job title">
                <input className="input" name="title" defaultValue={editing?.title} />
              </Field>
            </div>
            <Access mine={mine} chosen={editing?.access ?? []} />
          </Form>
        </Panel>
      </div>
    </Page>
  );
}
