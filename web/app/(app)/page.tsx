'use client';

import Link from 'next/link';
import { Fragment, useState } from 'react';
import { Charts } from '@/components/charts';
import { PunchCard } from '@/components/hr';
import { Panel } from '@/components/crm';
import { Page, useCan, useMe, when } from '@/components/ui';
import { TaskTable, type TaskRow } from '@/components/work';
import { api, useApi } from '@/lib/api';
import { date } from '@/lib/format';
import { ExpiringContracts, MyProjects, MyTickets, RecentActivity, SalesOverview, Todos, UpcomingEvents } from '@/components/dashboard-widgets';

const WIDGETS = {
  attendance: 'My attendance',
  counts: 'Numbers',
  orders: 'Expiring purchase orders',
  charts: 'Charts',
  reminders: 'Reminders due',
  tasks: 'My open tasks',
  todos: 'My to-dos',
  events: 'Upcoming events',
  tickets: 'My tickets',
  projects: 'My projects',
  contracts: 'Expiring contracts',
  sales: 'Invoice and estimate status',
  activity: 'Recent activity',
} as const;
type Widget = keyof typeof WIDGETS;
const STORE = 'crm.dashboard.hidden';

/** One number, taken from a list the person is already allowed to see. */
function Count({ label, path, href }: { label: string; path: string; href: string }) {
  const list = useApi<{ total: number }>(path);
  return (
    <Link href={href} className="card block hover:border-indigo-400">
      <p className="text-2xl font-semibold">{list.data?.total ?? '…'}</p>
      <p className="text-sm text-slate-500">{label}</p>
    </Link>
  );
}

interface Summary {
  pipeline: { requirements: number; inProgress: number; interviews: number } | null;
  attendance: { employees: number; present: number; onLeave: number; notIn: number; pendingLeave: number; pendingCorrections: number } | null;
  resources: { active: number; available: number } | null;
  newLeads: number | null;
  followUps: { pending: number; overdue: number };
  orders: { id: number; number: string; party: string; endDate: string; daysLeft: number }[] | null;
}

function Tile({ label, value, href, note }: { label: string; value: number | string; href: string; note?: string }) {
  return (
    <Link href={href} className="card block hover:border-indigo-400">
      <p className="text-2xl font-semibold">{value}</p>
      <p className="text-sm text-slate-500">{label}</p>
      {note && <p className="text-xs text-slate-500">{note}</p>}
    </Link>
  );
}

function Counts() {
  const { me } = useMe();
  const can = useCan();
  const summary = useApi<Summary>('/dashboard/summary').data;
  // Parts of the CRM that were hidden from the menu are left off here too.
  const hidden = (me.company.hiddenMenu ?? '').split(',');
  const sees = (feature: string, href: string) => !hidden.includes(href) && (can(feature, 'view') || can(feature, 'view_own'));
  const { attendance, resources, orders } = summary ?? {};
  return (
    <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-5">
      {attendance && (
        <Tile
          label="Employees present today"
          value={`${attendance.present} / ${attendance.employees}`}
          note={`${attendance.onLeave} on leave, ${attendance.notIn} not in`}
          href="/attendance"
        />
      )}
      {attendance && attendance.pendingLeave > 0 && <Tile label="Leave to decide" value={attendance.pendingLeave} href="/leave" />}
      {summary?.pipeline && <Tile label="Open requirements" value={summary.pipeline.requirements} href="/opportunities" />}
      {summary?.pipeline && (
        <Tile label="Candidates in progress" value={summary.pipeline.inProgress} note={`${summary.pipeline.interviews} interview(s) in 7 days`} href="/submissions" />
      )}
      {attendance && attendance.pendingCorrections > 0 && <Tile label="Attendance corrections" value={attendance.pendingCorrections} href="/attendance" />}
      {resources && <Tile label="Active resources" value={resources.active} note={`${resources.available} available`} href="/deployments" />}
      {summary && summary.newLeads !== null && <Tile label="New leads (7 days)" value={summary.newLeads} href="/leads" />}
      {summary && <Tile label="Pending follow-ups" value={summary.followUps.pending} note={`${summary.followUps.overdue} due`} href="/follow-ups" />}
      {orders && <Tile label="POs ending in 30 days" value={orders.length} href="/purchase-orders" />}
      {sees('leads', '/leads') && <Count label="Open leads" path="/leads?state=open" href="/leads" />}
      {sees('projects', '/projects') && <Count label="Projects in progress" path="/projects?status=in_progress" href="/projects" />}
      {sees('tasks', '/tasks') && <Count label="Open tasks" path="/tasks?status=open" href="/tasks" />}
      {sees('tickets', '/tickets') && <Count label="Open tickets" path="/tickets?state=open" href="/tickets" />}
      {sees('invoices', '/sales/invoices') && <Count label="Overdue invoices" path="/sales/invoices?state=overdue" href="/sales/invoices" />}
    </div>
  );
}

function ExpiringOrders() {
  const orders = useApi<Summary>('/dashboard/summary').data?.orders;
  if (!orders?.length) return null;
  return (
    <Panel title="Purchase orders ending within 30 days">
      <ul className="space-y-1 text-sm">
        {orders.map((order) => (
          <li key={order.id}>
            <Link className="text-indigo-700 hover:underline" href={`/purchase-orders?search=${encodeURIComponent(order.number)}`}>
              {order.number}
            </Link>{' '}
            · {order.party} · {date(order.endDate)}{' '}
            <span className="text-red-700">{order.daysLeft < 0 ? 'expired' : `${order.daysLeft} days left`}</span>
          </li>
        ))}
      </ul>
    </Panel>
  );
}

function Reminders() {
  const reminders = useApi<{ id: number; text: string; remindAt: string; due: boolean }[]>('/planner/reminders');
  const due = reminders.data?.filter((item) => item.due) ?? [];
  return (
    <Panel title={`Reminders due (${due.length})`}>
      {due.length === 0 && <p className="text-sm text-slate-500">Nothing due.</p>}
      <ul className="space-y-1 text-sm">
        {due.map((item) => (
          <li key={item.id}>
            {item.text} <span className="text-xs text-slate-500">{when(item.remindAt)}</span>
          </li>
        ))}
      </ul>
      <Link className="text-sm text-indigo-700 hover:underline" href="/planner">
        Manage reminders
      </Link>
    </Panel>
  );
}

function MyTasks({ staffId }: { staffId: number }) {
  const list = useApi<{ items: TaskRow[] }>(`/tasks?status=open&assigned=${staffId}`);
  return (
    <Panel title="My open tasks">
      <TaskTable tasks={list.data?.items ?? []} />
    </Panel>
  );
}

function Announcements() {
  const list = useApi<{ id: number; title: string; body: string; showStaff: boolean; dismissed: boolean }[]>('/extras/announcements');
  return list.data
    ?.filter((item) => item.showStaff && !item.dismissed)
    .map((item) => (
      <div key={item.id} className="rounded-lg border border-indigo-200 bg-indigo-50 p-4 text-sm">
        <div className="flex justify-between gap-3">
          <p className="font-semibold">{item.title}</p>
          <button className="text-indigo-700 hover:underline" onClick={() => api(`/extras/announcements/${item.id}/dismiss`, 'POST').then(list.reload)}>
            Dismiss
          </button>
        </div>
        <p className="whitespace-pre-wrap">{item.body}</p>
      </div>
    ));
}

/** Which widgets are hidden is a preference of this browser only. */
const readHidden = (): Widget[] => {
  try {
    return JSON.parse(window.localStorage.getItem(STORE) ?? '[]');
  } catch {
    return [];
  }
};

const ORDER = 'crm.dashboard.order';
const readOrder = (): Widget[] => {
  const all = Object.keys(WIDGETS) as Widget[];
  try {
    const saved = (JSON.parse(window.localStorage.getItem(ORDER) ?? '[]') as Widget[]).filter((widget) => all.includes(widget));
    return [...saved, ...all.filter((widget) => !saved.includes(widget))];
  } catch {
    return all;
  }
};

export default function Dashboard() {
  const { me } = useMe();
  const can = useCan();
  // The layout renders this page only in the browser, after sign-in is confirmed.
  const [hidden, setHidden] = useState<Widget[]>(readHidden);
  const [order, setOrder] = useState<Widget[]>(readOrder);
  const raise = (widget: Widget) => {
    const next = [...order];
    const at = next.indexOf(widget);
    if (at > 0) [next[at - 1], next[at]] = [next[at], next[at - 1]];
    window.localStorage.setItem(ORDER, JSON.stringify(next));
    setOrder(next);
  };
  const views: Record<Widget, React.ReactNode> = {
    attendance: <PunchCard />,
    counts: <Counts />,
    orders: <ExpiringOrders />,
    charts: <Charts />,
    reminders: <Reminders />,
    tasks: (can('tasks', 'view') || can('tasks', 'view_own')) && <MyTasks staffId={me.id} />,
    todos: <Todos />,
    events: <UpcomingEvents />,
    tickets: <MyTickets />,
    projects: <MyProjects />,
    contracts: <ExpiringContracts />,
    sales: <SalesOverview />,
    activity: <RecentActivity />,
  };
  const toggle = (widget: Widget) => {
    const next = hidden.includes(widget) ? hidden.filter((w) => w !== widget) : [...hidden, widget];
    window.localStorage.setItem(STORE, JSON.stringify(next));
    setHidden(next);
  };

  return (
    <Page
      title={`Welcome, ${me.firstName}`}
      action={
        <details className="relative text-sm">
          <summary className="btn-light cursor-pointer list-none">Widgets</summary>
          <div className="card absolute right-0 z-10 mt-1 w-48 space-y-1">
            {order.map((widget) => (
              <div key={widget} className="flex items-center justify-between gap-2">
                <label className="flex items-center gap-2">
                  <input type="checkbox" checked={!hidden.includes(widget)} onChange={() => toggle(widget)} />
                  {WIDGETS[widget]}
                </label>
                <button type="button" className="text-indigo-700" aria-label={`Move ${WIDGETS[widget]} up`} onClick={() => raise(widget)}>
                  ↑
                </button>
              </div>
            ))}
          </div>
        </details>
      }
    >
      <Announcements />
      {order
        .filter((widget) => !hidden.includes(widget))
        .map((widget) => (
          <Fragment key={widget}>{views[widget]}</Fragment>
        ))}
    </Page>
  );
}
