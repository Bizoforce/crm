'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Alert } from '@/components/ui';
import { api, useApi } from '@/lib/api';
import { setCompanyFormat } from '@/lib/format';
import { Logo } from '@/components/logo';

const NAV: [string, string, string?][] = [
  ['/portal', 'Home'],
  ['/portal/documents/invoices', 'Invoices', 'invoices'],
  ['/portal/statement', 'Statement', 'invoices'],
  ['/portal/subscriptions', 'Subscriptions', 'invoices'],
  ['/portal/documents/estimates', 'Estimates', 'estimates'],
  ['/portal/documents/proposals', 'Proposals', 'proposals'],
  ['/portal/contracts', 'Contracts', 'contracts'],
  ['/portal/projects', 'Projects', 'projects'],
  ['/portal/tickets', 'Support', 'tickets'],
  ['/portal/files', 'Files'],
  ['/portal/dates', 'Dates'],
  ['/portal/knowledge', 'Help articles'],
  ['/portal/colleagues', 'Colleagues', 'primary'],
  ['/portal/account', 'My account'],
];

export default function PortalLayout({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const { data: me, error } = useApi<{
    name: string;
    company: string;
    provider: string;
    access: string[];
    isPrimary: boolean;
    preview: boolean;
    profile: Record<string, string>;
  }>('/portal/me');
  if (!me) return <main className="p-8">{error ? <Alert>{error}</Alert> : 'Loading…'}</main>;

  setCompanyFormat(me.profile);

  return (
    <div className="mx-auto max-w-5xl p-4">
      {me.preview && <p className="mb-3 rounded-md bg-amber-100 p-2 text-sm">Staff preview: you see what {me.name} sees. Nothing can be changed.</p>}
      <header className="mb-4 flex flex-wrap items-center justify-between gap-2 print:hidden">
        <div className="flex items-center gap-3">
          <Logo company={me.profile} className="max-h-10 max-w-32" />
          <p className="text-lg font-semibold">{me.provider || 'Customer portal'}</p>
        </div>
        <p className="text-sm text-slate-500">
          {me.name} · {me.company}
          <button
            className="btn-light ml-3"
            onClick={async () => {
              await api('/portal/logout', 'POST');
              window.location.assign('/portal/login');
            }}
          >
            Sign out
          </button>
        </p>
      </header>
      <nav className="mb-4 flex flex-wrap gap-1 print:hidden">
        {NAV.filter(([, , section]) => !section || (section === 'primary' ? me.isPrimary : me.access.includes(section))).map(([href, label]) => {
          const active = href === '/portal' ? pathname === href : pathname.startsWith(href);
          return (
            <Link key={href} href={href} className={`rounded-md px-3 py-2 text-sm ${active ? 'bg-indigo-50 font-medium text-indigo-700' : 'text-slate-600 hover:bg-slate-100'}`}>
              {label}
            </Link>
          );
        })}
      </nav>
      <main className="space-y-4">{children}</main>
    </div>
  );
}
