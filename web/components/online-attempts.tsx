'use client';

// Trips to payment gateways. Anything needing a person is listed first and marked.
import Link from 'next/link';
import { money } from '@/components/sales';
import { useCan, when } from '@/components/ui';
import { api, useApi } from '@/lib/api';

interface Attempt {
  id: number;
  invoiceId: number;
  invoice: string;
  provider: string;
  mode: string;
  amount: string;
  currency: string;
  status: string;
  note: string;
  paymentRef: string | null;
  createdAt: string;
}

const STATUS: Record<string, string> = { pending: 'Not completed', paid: 'Paid', review: 'Needs checking', handled: 'Checked', failed: 'Failed', test: 'Test only' };

export function OnlineAttempts() {
  const can = useCan();
  const list = useApi<Attempt[]>('/gateways/attempts');
  if (!list.data?.length) return null;
  const review = list.data.filter((item) => item.status === 'review').length;
  return (
    <details className={`card text-sm ${review ? 'border-amber-300 bg-amber-50' : ''}`} open={review > 0}>
      <summary className="cursor-pointer font-semibold">
        Online payment attempts{review > 0 && ` (${review} need checking)`}
      </summary>
      <ul className="space-y-1 pt-2">
        {list.data.map((item) => (
          <li key={item.id}>
            {when(item.createdAt)} ·{' '}
            <Link className="text-indigo-700 hover:underline" href={`/sales/invoices/${item.invoiceId}`}>
              {item.invoice}
            </Link>{' '}
            · {money(item.amount, item.currency)} · {item.provider}
            {item.mode === 'test' && ' (test)'} · {STATUS[item.status]}
            {item.note && ` · ${item.note}`}
            {item.paymentRef && ` · ${item.paymentRef}`}
            {item.status === 'review' && can('payments', 'create') && (
              <button
                className="ml-2 text-indigo-700 hover:underline"
                onClick={async () => {
                  if (!window.confirm('Mark as checked? Refund or record the money first.')) return;
                  await api(`/gateways/attempts/${item.id}/handled`, 'POST');
                  await list.reload();
                }}
              >
                Mark as checked
              </button>
            )}
          </li>
        ))}
      </ul>
    </details>
  );
}
