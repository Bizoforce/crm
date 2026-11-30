'use client';

// Smaller dashboard widgets. Each shows only what the person may see, and nothing for parts of
// the CRM that were hidden from the menu.
import Link from 'next/link';
import { Panel } from '@/components/crm';
import { useCan, useMe, when } from '@/components/ui';
import { api, useApi } from '@/lib/api';
import { date, readable, today } from '@/lib/format';

function useShown() {
  const can = useCan();
  const { me } = useMe();
  const hidden = (me.company.hiddenMenu ?? '').split(',');
  return (feature: string, href: string) => !hidden.includes(href) && (can(feature, 'view') || can(feature, 'view_own'));
}

const None = ({ show }: { show: boolean }) => (show ? <p className="text-sm text-slate-500">Nothing to show.</p> : null);
const words = (value: string) => value.replace(/_/g, ' ');
const more = (href: string, label: string) => (
  <Link className="text-sm text-indigo-700 hover:underline" href={href}>
    {label}
  </Link>
);

/** For parts everybody may use: only the menu setting can leave them out. */
function useListed(href: string) {
  const { me } = useMe();
  return !(me.company.hiddenMenu ?? '').split(',').includes(href);
}

export function Todos() {
  return useListed('/planner') ? <TodoList /> : null;
}

function TodoList() {
  const list = useApi<{ id: number; text: string; done: boolean }[]>('/planner/todos');
  const open = list.data?.filter((item) => !item.done) ?? [];
  return (
    <Panel title="My to-dos">
      <ul className="space-y-1 text-sm">
        {open.slice(0, 10).map((item) => (
          <li key={item.id}>
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={false} onChange={() => api(`/planner/todos/${item.id}`, 'PATCH', { done: true }).then(list.reload)} />
              {item.text}
            </label>
          </li>
        ))}
      </ul>
      <None show={!!list.data && open.length === 0} />
      {more('/planner', 'All to-dos')}
    </Panel>
  );
}

export function UpcomingEvents() {
  return useListed('/calendar') ? <EventList /> : null;
}

function EventList() {
  const from = today();
  const to = new Date(Date.parse(from) + 14 * 86_400_000).toISOString().slice(0, 10);
  const calendar = useApi<{ events: { id: number; title: string; from: string; startTime: string | null }[] }>(`/planner/calendar?from=${from}&to=${to}`);
  return (
    <Panel title="Events in the next two weeks">
      <ul className="space-y-1 text-sm">
        {calendar.data?.events.map((event) => (
          <li key={event.id}>
            {date(event.from)} {event.startTime} · {event.title}
          </li>
        ))}
      </ul>
      <None show={calendar.data?.events.length === 0} />
      {more('/calendar', 'Calendar')}
    </Panel>
  );
}

export function MyTickets() {
  const shown = useShown();
  return shown('tickets', '/tickets') ? <MyTicketList /> : null;
}

function MyTicketList() {
  const { me } = useMe();
  const list = useApi<{ total: number; items: { id: number; subject: string; status: string }[] }>(`/tickets?state=open&assigned=${me.id}`);
  return (
    <Panel title={`My open tickets (${list.data?.total ?? '…'})`}>
      <ul className="space-y-1 text-sm">
        {list.data?.items.slice(0, 10).map((ticket) => (
          <li key={ticket.id}>
            <Link className="text-indigo-700 hover:underline" href={`/tickets/${ticket.id}`}>
              #{ticket.id} {ticket.subject}
            </Link>{' '}
            <span className="text-xs text-slate-500">{ticket.status}</span>
          </li>
        ))}
      </ul>
      <None show={list.data?.total === 0} />
    </Panel>
  );
}

export function MyProjects() {
  const shown = useShown();
  return shown('projects', '/projects') ? <MyProjectList /> : null;
}

function MyProjectList() {
  const { me } = useMe();
  const list = useApi<{ items: { id: number; name: string; status: string; deadline: string | null }[] }>(`/projects?member=${me.id}`);
  const open = list.data?.items.filter((project) => !['finished', 'cancelled'].includes(project.status)) ?? [];
  return (
    <Panel title="My projects">
      <ul className="space-y-1 text-sm">
        {open.slice(0, 10).map((project) => (
          <li key={project.id}>
            <Link className="text-indigo-700 hover:underline" href={`/projects/${project.id}`}>
              {project.name}
            </Link>{' '}
            <span className="text-xs text-slate-500">
              {words(project.status)}
              {project.deadline && ` · ${date(project.deadline)}`}
            </span>
          </li>
        ))}
      </ul>
      <None show={!!list.data && open.length === 0} />
    </Panel>
  );
}

export function ExpiringContracts() {
  const shown = useShown();
  return shown('contracts', '/contracts') ? <ExpiringContractList /> : null;
}

function ExpiringContractList() {
  const list = useApi<{ items: { id: number; subject: string; customer: string; endDate: string }[] }>('/contracts?expiring=true');
  return (
    <Panel title="Contracts ending within 30 days">
      <ul className="space-y-1 text-sm">
        {list.data?.items.map((contract) => (
          <li key={contract.id}>
            <Link className="text-indigo-700 hover:underline" href={`/contracts/${contract.id}`}>
              {contract.subject}
            </Link>{' '}
            · {contract.customer} · {date(contract.endDate)}
          </li>
        ))}
      </ul>
      <None show={list.data?.items.length === 0} />
    </Panel>
  );
}

export function RecentActivity() {
  const can = useCan();
  return can('activity', 'view') ? <ActivityList /> : null;
}

function ActivityList() {
  const list = useApi<{
    items: { id: number; action: string; detail: string; createdAt: string; staff: { firstName: string; lastName: string } | null }[];
  }>('/activity');
  return (
    <Panel title="Recent activity">
      <ul className="space-y-1 text-sm">
        {list.data?.items.slice(0, 10).map((row) => (
          <li key={row.id}>
            {row.staff ? `${row.staff.firstName} ${row.staff.lastName}` : 'System'} · {words(row.action.replace('.', ': '))}
            {row.detail && ` · ${readable(row.detail)}`} <span className="text-xs text-slate-500">{when(row.createdAt)}</span>
          </li>
        ))}
      </ul>
      {more('/activity', 'Activity log')}
    </Panel>
  );
}

interface Group {
  state: string;
  currency: string;
  count: number;
  total: string;
}

export function SalesOverview() {
  const shown = useShown();
  const invoices = shown('invoices', '/sales/invoices');
  const estimates = shown('estimates', '/sales/estimates');
  return invoices || estimates ? <SalesTables invoices={invoices} estimates={estimates} /> : null;
}

function SalesTables({ invoices, estimates }: { invoices: boolean; estimates: boolean }) {
  const data = useApi<{ invoices: Group[] | null; estimates: Group[] | null }>('/dashboard/sales-overview').data;
  const table = (title: string, groups: Group[] | null | undefined) => (
    <Panel title={title}>
      <table className="table">
        <tbody>
          {groups?.map((group) => (
            <tr key={`${group.state}-${group.currency}`}>
              <td className="capitalize">{words(group.state)}</td>
              <td>{group.count}</td>
              <td className="text-right">
                {group.currency} {group.total}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <None show={groups?.length === 0} />
    </Panel>
  );
  return (
    <div className="grid items-start gap-3 lg:grid-cols-2">
      {invoices && table('Invoices by status', data?.invoices)}
      {estimates && table('Estimates by status', data?.estimates)}
    </div>
  );
}
