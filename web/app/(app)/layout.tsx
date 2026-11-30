'use client';

import { Sidebar } from '@/components/sidebar';
import { Alert, MeContext, type Me } from '@/components/ui';
import { useApi } from '@/lib/api';
import { setCompanyFormat } from '@/lib/format';

export default function AppLayout({ children }: { children: React.ReactNode }) {
  const { data: me, error, reload } = useApi<Me>('/auth/me');
  if (!me) return <main className="p-8">{error ? <Alert>{error}</Alert> : 'Loading…'}</main>;

  setCompanyFormat(me.company);

  return (
    <MeContext.Provider value={{ me, reload }}>
      <div className="min-h-screen md:flex" data-accent={me.company.accentColor || undefined}>
        <Sidebar me={me} />
        <main className="min-w-0 flex-1 p-4 md:p-8">{children}</main>
      </div>
    </MeContext.Provider>
  );
}
