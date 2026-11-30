'use client';

import Link from 'next/link';
import { useState } from 'react';
import { Panel } from '@/components/crm';
import { Alert, Field, Form, Page, useMe } from '@/components/ui';
import { today } from '@/components/work';
import { api, useApi } from '@/lib/api';

interface Event {
  id: number;
  title: string;
  from: string;
  to: string;
  isPublic: boolean;
  createdBy: number;
  startTime: string | null;
  endTime: string | null;
  description: string;
}
interface Dated {
  id: number;
  title: string;
  date: string;
}
interface Calendar {
  events: Event[];
  tasks: Dated[];
  projects: Dated[];
  reminders: (Dated & { href: string })[];
  invoices: Dated[];
  estimates: Dated[];
  contracts: (Dated & { what: string })[];
}

// Dates are handled as UTC midnight so a day never shifts with the viewer's time zone.
const iso = (date: Date) => date.toISOString().slice(0, 10);
const utc = (year: number, month: number, dayOfMonth: number) => new Date(Date.UTC(year, month, dayOfMonth));

export default function CalendarPage() {
  const { me } = useMe();
  const [month, setMonth] = useState(() => {
    const now = new Date();
    return { year: now.getFullYear(), index: now.getMonth() };
  });
  const [error, setError] = useState('');
  const [open, setOpen] = useState<Event | null>(null);

  const first = utc(month.year, month.index, 1);
  const count = utc(month.year, month.index + 1, 0).getUTCDate();
  const lead = (first.getUTCDay() + 6) % 7; // weeks start on Monday
  const days = Array.from({ length: count }, (_, i) => iso(utc(month.year, month.index, i + 1)));
  const data = useApi<Calendar>(`/planner/calendar?from=${days[0]}&to=${days[count - 1]}`);

  // Parts of the CRM that were hidden from the menu are left off here too.
  const hidden = (me.company.hiddenMenu ?? '').split(',');
  const shown = <T,>(href: string, items: T[] | undefined) => (hidden.includes(href) ? [] : (items ?? []));
  const mayChange = (event: Event) => me.isAdmin || event.createdBy === me.id;

  const shift = (by: number) => {
    const next = utc(month.year, month.index + by, 1);
    setMonth({ year: next.getUTCFullYear(), index: next.getUTCMonth() });
  };

  /** Everything on one day besides events, as links. */
  const links = (date: string) =>
    [
      ...(data.data?.tasks ?? []).filter((item) => item.date === date).map((item) => ['bg-amber-50', `Task: ${item.title}`, `/tasks/${item.id}`]),
      ...(data.data?.projects ?? []).filter((item) => item.date === date).map((item) => ['bg-red-50', `Deadline: ${item.title}`, `/projects/${item.id}`]),
      ...(data.data?.reminders ?? []).filter((item) => item.date === date).map((item) => ['bg-violet-50', `Reminder: ${item.title}`, item.href]),
      ...shown('/sales/invoices', data.data?.invoices)
        .filter((item) => item.date === date)
        .map((item) => ['bg-green-50', `Invoice due: ${item.title}`, `/sales/invoices/${item.id}`]),
      ...shown('/sales/estimates', data.data?.estimates)
        .filter((item) => item.date === date)
        .map((item) => ['bg-green-50', `Estimate expires: ${item.title}`, `/sales/estimates/${item.id}`]),
      ...shown('/contracts', data.data?.contracts)
        .filter((item) => item.date === date)
        .map((item) => ['bg-orange-50', `Contract ${item.what}: ${item.title}`, `/contracts/${item.id}`]),
    ] as [string, string, string][];

  return (
    <Page
      title={first.toLocaleDateString(undefined, { month: 'long', year: 'numeric', timeZone: 'UTC' })}
      action={
        <div className="flex gap-2">
          <button className="btn-light" onClick={() => shift(-1)}>
            Previous
          </button>
          <button className="btn-light" onClick={() => shift(1)}>
            Next
          </button>
        </div>
      }
    >
      <Alert>{data.error || error}</Alert>
      <div className="overflow-x-auto">
        <div className="grid min-w-[44rem] grid-cols-7 gap-px rounded-lg border border-slate-200 bg-slate-200 text-xs">
          {['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((name) => (
            <div key={name} className="bg-slate-50 p-2 font-medium">
              {name}
            </div>
          ))}
          {Array.from({ length: lead }, (_, i) => (
            <div key={`blank-${i}`} className="bg-slate-50" />
          ))}
          {days.map((date) => (
            <div key={date} className="min-h-24 space-y-1 bg-white p-1">
              <p className={date === today() ? 'inline-block rounded bg-indigo-600 px-1 text-white' : 'text-slate-500'}>{Number(date.slice(8))}</p>
              {data.data?.events
                .filter((event) => event.from <= date && event.to >= date)
                .map((event) => (
                  <button key={event.id} type="button" className="block w-full rounded bg-indigo-50 px-1 text-left hover:underline" onClick={() => setOpen(event)}>
                    {event.startTime && event.from === date ? `${event.startTime} ` : ''}
                    {event.title}
                  </button>
                ))}
              {links(date).map(([tone, label, href], index) => (
                <Link key={index} className={`block rounded px-1 hover:underline ${tone}`} href={href}>
                  {label}
                </Link>
              ))}
            </div>
          ))}
        </div>
      </div>

      <div className="max-w-lg">
        <Panel title={open ? (mayChange(open) ? 'Edit event' : open.title) : 'New event'} onClose={open ? () => setOpen(null) : undefined}>
          {open && !mayChange(open) ? (
            <div className="space-y-1 text-sm">
              <p>
                {open.from}
                {open.to !== open.from && ` to ${open.to}`} {open.startTime}
                {open.endTime && ` to ${open.endTime}`}
              </p>
              <p className="whitespace-pre-wrap">{open.description}</p>
            </div>
          ) : (
            <>
              <Form
                key={open?.id ?? 'new'}
                submit={open ? 'Save event' : 'Add event'}
                done={open ? 'Saved.' : 'Event added.'}
                onSubmit={async (values, form) => {
                  const body = {
                    title: values.title,
                    from: values.from,
                    to: values.to || values.from,
                    startTime: values.startTime,
                    endTime: values.endTime,
                    description: values.description,
                    isPublic: new FormData(form).has('isPublic'),
                  };
                  await api(open ? `/planner/events/${open.id}` : '/planner/events', open ? 'PUT' : 'POST', body);
                  if (!open) form.reset();
                  setOpen(null);
                  await data.reload();
                }}
              >
                <Field label="Title">
                  <input className="input" name="title" required defaultValue={open?.title} />
                </Field>
                <div className="grid grid-cols-2 gap-3">
                  <Field label="From">
                    <input className="input" type="date" name="from" required defaultValue={open?.from} />
                  </Field>
                  <Field label="To">
                    <input className="input" type="date" name="to" defaultValue={open?.to} />
                  </Field>
                  <Field label="Starts at (optional)">
                    <input className="input" type="time" name="startTime" defaultValue={open?.startTime ?? ''} />
                  </Field>
                  <Field label="Ends at">
                    <input className="input" type="time" name="endTime" defaultValue={open?.endTime ?? ''} />
                  </Field>
                </div>
                <Field label="Description">
                  <textarea className="input" name="description" rows={3} maxLength={2000} defaultValue={open?.description} />
                </Field>
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" name="isPublic" defaultChecked={open?.isPublic} /> Visible to all staff
                </label>
              </Form>
              {open && (
                <button
                  className="text-sm text-red-700 hover:underline"
                  onClick={async () => {
                    if (!window.confirm(`Delete event "${open.title}"?`)) return;
                    await api(`/planner/events/${open.id}`, 'DELETE').catch((reason: Error) => setError(reason.message));
                    setOpen(null);
                    await data.reload();
                  }}
                >
                  Delete event
                </button>
              )}
            </>
          )}
        </Panel>
      </div>
    </Page>
  );
}
