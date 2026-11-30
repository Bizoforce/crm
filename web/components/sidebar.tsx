'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useState } from 'react';
import { fullName, type Me } from '@/components/ui';
import { api, useApi } from '@/lib/api';
import { Notifier } from '@/components/browser-notifications';

// [path, label, feature needed (none = everyone), actions that reveal the link]
type Item = [string, string, string?, string[]?];
const SEE = ['view', 'view_own'];

const TOP: Item[] = [
  ['/', 'Dashboard'],
  ['/notifications', 'Notifications'],
];

export const GROUPS: { title: string; items: Item[] }[] = [
  {
    title: 'Customers',
    items: [
      ['/leads', 'Leads', 'leads', SEE],
      ['/customers', 'Customers', 'customers', SEE],
      ['/follow-ups', 'Follow-ups'],
    ],
  },
  {
    title: 'Staffing',
    items: [
      ['/opportunities', 'Requirements', 'opportunities', SEE],
      ['/submissions', 'Submissions', 'resources', ['view']],
      ['/resources', 'Resources', 'resources', ['view']],
      ['/deployments', 'Deployments', 'resources', ['view']],
      ['/vendors', 'Vendors', 'vendors', ['view']],
      ['/purchase-orders', 'Purchase orders', 'purchase_orders', ['view']],
    ],
  },
  {
    title: 'HR',
    items: [
      ['/my-work', 'My attendance & leave'],
      ['/leave-calendar', 'Leave calendar'],
      ['/employees', 'Employees', 'employees', ['view']],
      ['/attendance', 'Attendance', 'employees', ['view']],
      ['/leave', 'Leave requests', 'employees', ['view']],
      ['/salaries', 'Salaries', 'salaries', ['view']],
    ],
  },
  {
    title: 'Sales',
    items: [
      ['/sales/proposals', 'Proposals', 'proposals', SEE],
      ['/sales/estimates', 'Estimates', 'estimates', SEE],
      ['/estimate-requests', 'Estimate requests', 'estimates', SEE],
      ['/contracts', 'Contracts', 'contracts', SEE],
      ['/items', 'Items', 'items', ['view']],
    ],
  },
  {
    title: 'Money',
    items: [
      ['/sales/invoices', 'Invoices', 'invoices', SEE],
      ['/billing', 'Monthly billing', 'invoices', ['create']],
      ['/sales/payments', 'Payments', 'payments', ['view']],
      ['/sales/credit-notes', 'Credit notes', 'credit_notes', SEE],
      ['/subscriptions', 'Subscriptions', 'subscriptions', SEE],
      ['/expenses', 'Expenses', 'expenses', SEE],
    ],
  },
  {
    title: 'Work',
    items: [
      ['/projects', 'Projects', 'projects', SEE],
      ['/tasks', 'Tasks', 'tasks', SEE],
      ['/calendar', 'Calendar'],
      ['/planner', 'To-dos & reminders'],
    ],
  },
  {
    title: 'Support',
    items: [
      ['/tickets', 'Tickets', 'tickets', SEE],
      ['/knowledge', 'Knowledge base', 'knowledge_base', ['view']],
    ],
  },
  {
    title: 'Team',
    items: [
      ['/newsfeed', 'Newsfeed'],
      ['/goals', 'Goals', 'goals', ['view']],
      ['/surveys', 'Surveys', 'surveys', ['view']],
      ['/files', 'Files', 'files', SEE],
    ],
  },
];

const BOTTOM: Item[] = [['/reports', 'Reports', 'reports', ['view']]];

const SETUP: Item[] = [
  ['/settings', 'General settings', 'settings', ['view']],
  ['/staff', 'Staff', 'staff', ['view']],
  ['/roles', 'Roles', 'roles', ['view']],
  ['/email', 'Email', 'email_setup', ['edit']],
  ['/finance', 'Finance', 'finance_setup', ['edit']],
  // No such permission exists, so only administrators see this.
  ['/payment-gateways', 'Payment gateways', 'administrator', ['edit']],
  ['/integrations', 'Integrations', 'administrator', ['edit']],
  ['/crm-setup', 'Leads & customers', 'crm_setup', ['edit']],
  ['/web-forms', 'Web forms', 'crm_setup', ['edit']],
  ['/support-setup', 'Support', 'support_setup', ['edit']],
  ['/activity', 'Activity log', 'activity', ['view']],
];

const isActive = (pathname: string, href: string) => (href === '/' ? pathname === '/' : pathname === href || pathname.startsWith(`${href}/`));

/** Refreshes each time the page changes. */
function Unread() {
  const { data } = useApi<{ count: number }>('/notifications/unread');
  return data?.count ? <span className="ml-2 rounded-full bg-red-600 px-1.5 text-xs text-white">{data.count}</span> : null;
}

export function Sidebar({ me }: { me: Me }) {
  const pathname = usePathname();
  const router = useRouter();
  const [menuOpen, setMenuOpen] = useState(false); // small screens only
  // Sections the person opened or closed themselves. The one holding the current page opens by itself.
  const [toggled, setToggled] = useState<Record<string, boolean>>({});

  // Entries an administrator chose to hide for everyone. This tidies the menu; it is not a permission.
  const hidden = (me.company.hiddenMenu ?? '').split(',');
  const allowed = (items: Item[]) =>
    items.filter(([href]) => !hidden.includes(href)).filter(([, , feature, actions]) => !feature || me.isAdmin || actions!.some((action) => me.permissions[feature]?.includes(action)));

  const link = ([href, label]: Item) => {
    const active = isActive(pathname, href);
    return (
      <Link
        key={href}
        href={href}
        onClick={() => setMenuOpen(false)}
        aria-current={active ? 'page' : undefined}
        className={`block rounded-md px-3 py-1.5 text-sm ${active ? 'bg-indigo-50 font-medium text-indigo-700' : 'text-slate-600 hover:bg-slate-100'}`}
      >
        {label}
        {href === '/notifications' && <Unread key={pathname} />}
      </Link>
    );
  };

  const section = (title: string, items: Item[]) => {
    const shown = allowed(items);
    if (shown.length === 0) return null;
    const open = toggled[title] ?? shown.some(([href]) => isActive(pathname, href));
    return (
      <div key={title}>
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setToggled({ ...toggled, [title]: !open })}
          className="flex w-full items-center justify-between rounded-md px-3 py-2 text-sm font-semibold text-slate-800 hover:bg-slate-100"
        >
          {title}
          <span aria-hidden="true" className="text-slate-400">
            {open ? '−' : '+'}
          </span>
        </button>
        {open && <div className="ml-2 border-l border-slate-200 pl-1">{shown.map(link)}</div>}
      </div>
    );
  };

  return (
    <aside data-menu className="border-b border-slate-200 bg-white p-3 md:w-56 md:shrink-0 md:border-b-0 md:border-r print:hidden">
      <div className="flex items-center justify-between px-3 py-1">
        <p className="text-lg font-semibold">CRM</p>
        <button type="button" className="btn-light md:hidden" aria-expanded={menuOpen} onClick={() => setMenuOpen(!menuOpen)}>
          Menu
        </button>
      </div>
      <Notifier />
      <div className={`${menuOpen ? 'block' : 'hidden'} md:block`}>
        <form
          role="search"
          className="mt-2 px-1"
          onSubmit={(event) => {
            event.preventDefault();
            const term = String(new FormData(event.currentTarget).get('q') ?? '').trim();
            if (term.length < 2) return;
            setMenuOpen(false);
            router.push(`/search?q=${encodeURIComponent(term)}`);
          }}
        >
          <input className="input" type="search" name="q" minLength={2} maxLength={100} placeholder="Search…" aria-label="Search the CRM" />
        </form>
        <nav aria-label="Main" className="mt-2 space-y-0.5">
          {allowed(TOP).map(link)}
          {GROUPS.map((group) => section(group.title, group.items))}
          {allowed(BOTTOM).map(link)}
          <div className="mt-2 border-t border-slate-200 pt-2">{section('Setup', SETUP)}</div>
        </nav>
        <div className="mt-4 border-t border-slate-200 px-3 pt-3 text-sm">
          {me.photo && (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={`/api/auth/photo/${me.id}?v=${me.photo}`} alt="" className="mb-1 h-10 w-10 rounded-full object-cover" />
          )}
          <Link className="font-medium hover:underline" href="/profile" onClick={() => setMenuOpen(false)}>
            {fullName(me)}
          </Link>
          <p className="mb-2 text-slate-500">{me.isAdmin ? 'Administrator' : (me.role ?? 'No role')}</p>
          <button
            className="btn-light"
            onClick={async () => {
              await api('/auth/logout', 'POST');
              window.location.assign('/login');
            }}
          >
            Sign out
          </button>
        </div>
      </div>
    </aside>
  );
}
