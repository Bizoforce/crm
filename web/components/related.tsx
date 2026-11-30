'use client';

// What else belongs to a customer or a lead. Each list appears only for people allowed to see it
// (the API checks again), and not for parts of the CRM hidden from the menu.
import Link from 'next/link';
import { Panel } from '@/components/crm';
import { Alert, useCan, useMe } from '@/components/ui';
import { useApi } from '@/lib/api';
import { date } from '@/lib/format';

interface Line {
  id: number;
  href: string;
  label: string;
  detail: string;
}

function useShown() {
  const can = useCan();
  const { me } = useMe();
  const hidden = (me.company.hiddenMenu ?? '').split(',');
  return (feature: string, href: string) => !hidden.includes(href) && (can(feature, 'view') || can(feature, 'view_own'));
}

const words = (value: string) => value.replace(/_/g, ' ');
const join = (...parts: (string | null | undefined)[]) => parts.filter(Boolean).join(' · ');

function Lines({ title, lines, total, error }: { title: string; lines: Line[] | undefined; total?: number; error?: string }) {
  return (
    <Panel title={title}>
      <Alert>{error}</Alert>
      <ul className="space-y-1 text-sm">
        {lines?.map((line) => (
          <li key={line.id}>
            <Link className="text-indigo-700 hover:underline" href={line.href}>
              {line.label}
            </Link>
            <span className="ml-2 text-xs text-slate-500">{line.detail}</span>
          </li>
        ))}
      </ul>
      {lines?.length === 0 && <p className="text-sm text-slate-500">None.</p>}
      {total !== undefined && lines !== undefined && total > lines.length && (
        <p className="text-xs text-slate-500">
          Showing {lines.length} of {total}.
        </p>
      )}
    </Panel>
  );
}

/** One of the CRM's lists, narrowed by the query in `path`. */
function ListPanel<Row>({ title, path, line }: { title: string; path: string; line: (row: Row) => Line }) {
  const list = useApi<{ total: number; items: Row[] }>(path);
  return <Lines title={title} lines={list.data?.items.map(line)} total={list.data?.total} error={list.error} />;
}

interface Doc {
  id: number;
  number: string;
  subject: string;
  state: string;
  total: string;
  currency: string;
  issueDate: string;
}

const documents = (title: string, kind: string, filter: string) => (
  <ListPanel<Doc>
    title={title}
    path={`/sales/${kind}?${filter}`}
    line={(row) => ({
      id: row.id,
      href: `/sales/${kind}/${row.id}`,
      label: row.number,
      detail: join(date(row.issueDate), `${row.currency} ${row.total}`, words(row.state), row.subject),
    })}
  />
);

function MoneyPanels({ customerId, payments, subscriptions }: { customerId: number; payments: boolean; subscriptions: boolean }) {
  const money = useApi<{
    payments: { id: number; amount: string; currency: string; paidOn: string; mode: string; invoiceId: number; invoice: string }[] | null;
    subscriptions: { id: number; name: string; status: string; intervalMonths: number; intervalUnit: string }[] | null;
  }>(`/customers/${customerId}/money`);
  return (
    <>
      {payments && money.data?.payments && (
        <Lines
          title="Payments"
          lines={money.data.payments.map((row) => ({
            id: row.id,
            href: `/sales/invoices/${row.invoiceId}`,
            label: `${row.currency} ${row.amount}`,
            detail: join(date(row.paidOn), row.mode, row.invoice),
          }))}
        />
      )}
      {subscriptions && money.data?.subscriptions && (
        <Lines
          title="Subscriptions"
          lines={money.data.subscriptions.map((row) => ({
            id: row.id,
            href: '/subscriptions',
            label: row.name,
            detail: join(row.status, `every ${row.intervalMonths} ${row.intervalUnit}(s)`),
          }))}
        />
      )}
    </>
  );
}

export function CustomerRecords({ customerId }: { customerId: number }) {
  const shown = useShown();
  const can = useCan();
  const filter = `customer=${customerId}`;
  const payments = can('payments', 'view') && shown('invoices', '/sales/payments');
  const subscriptions = shown('subscriptions', '/subscriptions');
  return (
    <>
      {shown('invoices', '/sales/invoices') && documents('Invoices', 'invoices', filter)}
      {shown('estimates', '/sales/estimates') && documents('Estimates', 'estimates', filter)}
      {shown('proposals', '/sales/proposals') && documents('Proposals', 'proposals', filter)}
      {shown('credit_notes', '/sales/credit-notes') && documents('Credit notes', 'credit-notes', filter)}
      {(payments || subscriptions) && <MoneyPanels customerId={customerId} payments={payments} subscriptions={subscriptions} />}
      {shown('contracts', '/contracts') && (
        <ListPanel<{ id: number; subject: string; status: string; value: string; currency: string; endDate: string | null }>
          title="Contracts"
          path={`/contracts?${filter}`}
          line={(row) => ({
            id: row.id,
            href: `/contracts/${row.id}`,
            label: row.subject,
            detail: join(row.status, `${row.currency} ${row.value}`, row.endDate && `ends ${date(row.endDate)}`),
          })}
        />
      )}
      {shown('projects', '/projects') && (
        <ListPanel<{ id: number; name: string; status: string; deadline: string | null }>
          title="Projects"
          path={`/projects?${filter}`}
          line={(row) => ({
            id: row.id,
            href: `/projects/${row.id}`,
            label: row.name,
            detail: join(words(row.status), row.deadline && `deadline ${date(row.deadline)}`),
          })}
        />
      )}
      {shown('expenses', '/expenses') && (
        <ListPanel<{ id: number; category: string; amount: string; currency: string; spentOn: string; vendor: string }>
          title="Expenses"
          path={`/expenses?${filter}`}
          line={(row) => ({
            id: row.id,
            href: '/expenses',
            label: `${row.currency} ${row.amount}`,
            detail: join(date(row.spentOn), row.category, row.vendor),
          })}
        />
      )}
    </>
  );
}

export function LeadProposals({ leadId }: { leadId: number }) {
  const shown = useShown();
  return shown('proposals', '/sales/proposals') ? documents('Proposals', 'proposals', `lead=${leadId}`) : null;
}
