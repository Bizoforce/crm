'use client';

// Proposals or estimates side by side, one column per stage.
import Link from 'next/link';
import { money, type Doc, type KindPath } from '@/components/sales';
import { Alert } from '@/components/ui';
import { useApi } from '@/lib/api';

const STAGES = [
  ['draft', 'Draft'],
  ['sent', 'Awaiting answer'],
  ['expired', 'Expired'],
  ['accepted', 'Accepted'],
  ['declined', 'Declined'],
] as const;

function Column({ kind, state, title }: { kind: KindPath; state: string; title: string }) {
  const list = useApi<{ total: number; items: Doc[] }>(`/sales/${kind}?state=${state}`);
  return (
    <section className="w-64 shrink-0 space-y-2 rounded-lg bg-slate-100 p-2">
      <h2 className="px-1 text-sm font-semibold">
        {title} <span className="font-normal text-slate-500">{list.data?.total ?? '…'}</span>
      </h2>
      <Alert>{list.error}</Alert>
      {list.data?.items.map((doc) => (
        <Link key={doc.id} href={`/sales/${kind}/${doc.id}`} className="card block !p-3 text-sm hover:border-indigo-400">
          <span className="font-medium">{doc.number}</span>
          <span className="block">{doc.clientName}</span>
          <span className="block text-slate-500">{money(doc.total, doc.currency)}</span>
        </Link>
      ))}
      {(list.data?.total ?? 0) > 50 && <p className="px-1 text-xs text-slate-500">Showing the newest 50.</p>}
    </section>
  );
}

export function Pipeline({ kind }: { kind: KindPath }) {
  return (
    <div className="flex items-start gap-3 overflow-x-auto">
      {STAGES.map(([state, title]) => (
        <Column key={state} kind={kind} state={state} title={title} />
      ))}
    </div>
  );
}
