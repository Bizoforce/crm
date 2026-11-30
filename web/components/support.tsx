'use client';

import Link from 'next/link';
import { Pick, PickAll, type usePicked } from '@/components/bulk';
import { Panel, SortTh, type useSort } from '@/components/crm';
import { useCan, when } from '@/components/ui';
import { PRIORITY } from '@/components/work';
import { useApi } from '@/lib/api';
import type { CustomField } from '@/components/crm';

export interface SupportLookups {
  fields: CustomField[];
  blocked: { id: number; value: string }[];
  departments: { id: number; name: string; staffIds: number[] }[];
  statuses: { id: number; name: string; color: string; isClosed: boolean; role: string | null }[];
  services: { id: number; name: string }[];
  replies: { id: number; title: string; body: string }[];
  staff: { id: number; name: string }[];
  customers: { id: number; name: string; contacts: { id: number; name: string }[] }[];
}

export interface Ticket {
  id: number;
  subject: string;
  departmentId: number;
  department: string;
  statusId: number;
  status: string;
  statusColor: string;
  closed: boolean;
  priority: number;
  serviceId: number | null;
  customerId: number | null;
  requesterName: string;
  requesterEmail: string;
  assignedTo: number | null;
  assignee: string | null;
  createdAt: string;
  lastReplyAt: string;
}

/** Tickets of one customer, shown on the customer page to people who may see tickets. */
export function CustomerTickets({ customerId }: { customerId: number }) {
  const can = useCan();
  return can('tickets', 'view') || can('tickets', 'view_own') ? <CustomerTicketList customerId={customerId} /> : null;
}

function CustomerTicketList({ customerId }: { customerId: number }) {
  const list = useApi<{ items: Ticket[] }>(`/tickets?state=all&customer=${customerId}`);
  return (
    <Panel title="Tickets">
      <TicketTable tickets={list.data?.items ?? []} />
    </Panel>
  );
}

export function TicketTable({
  tickets,
  picked,
  sort,
}: {
  tickets: Ticket[];
  picked?: ReturnType<typeof usePicked>;
  sort?: ReturnType<typeof useSort>;
}) {
  const head = (by: string, label: string) =>
    sort ? (
      <SortTh sort={sort} by={by}>
        {label}
      </SortTh>
    ) : (
      <th>{label}</th>
    );
  return (
    <div className="overflow-x-auto">
      <table className="table">
        <thead>
          <tr>
            {picked && (
              <th>
                <PickAll picked={picked} ids={tickets.map((ticket) => ticket.id)} />
              </th>
            )}
            {head('subject', 'Ticket')}
            {head('requester', 'From')}
            <th>Department</th>
            {head('priority', 'Priority')}
            {head('status', 'Status')}
            <th>Assigned to</th>
            {head('lastReply', 'Last message')}
          </tr>
        </thead>
        <tbody>
          {tickets.map((ticket) => (
            <tr key={ticket.id}>
              {picked && (
                <td>
                  <Pick picked={picked} id={ticket.id} label={ticket.subject} />
                </td>
              )}
              <td>
                <Link className="text-indigo-700 hover:underline" href={`/tickets/${ticket.id}`}>
                  #{ticket.id} {ticket.subject}
                </Link>
              </td>
              <td>{ticket.requesterName}</td>
              <td>{ticket.department}</td>
              <td>{PRIORITY[ticket.priority]}</td>
              <td>
                <span className="mr-1 inline-block h-2 w-2 rounded-full" style={{ background: ticket.statusColor }} />
                {ticket.status}
              </td>
              <td>{ticket.assignee ?? '—'}</td>
              <td>{when(ticket.lastReplyAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {tickets.length === 0 && <p className="pt-3 text-sm text-slate-500">No tickets.</p>}
    </div>
  );
}
