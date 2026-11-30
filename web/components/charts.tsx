'use client';

// Plain bar charts. Every bar has its figure written beside it, so nothing depends on colour or hovering.
import { Panel } from '@/components/crm';
import { money } from '@/components/sales';
import { useMe } from '@/components/ui';
import { useApi } from '@/lib/api';

interface Data {
  received: { currency: string; month: string; amount: string }[] | null;
  leads: { status: string; color: string; count: number }[] | null;
}

function Bars({ rows }: { rows: { label: string; value: number; shown: string; color?: string }[] }) {
  const most = Math.max(1, ...rows.map((row) => row.value));
  return (
    <ul className="space-y-1 text-xs">
      {rows.map((row, index) => (
        <li key={index} className="grid grid-cols-[6rem_1fr_6rem] items-center gap-2">
          <span className="truncate">{row.label}</span>
          <span className="h-3 rounded bg-slate-100" aria-hidden="true">
            <span className="block h-3 rounded bg-indigo-500" style={{ width: `${(row.value / most) * 100}%`, backgroundColor: row.color }} />
          </span>
          <span className="text-right tabular-nums">{row.shown}</span>
        </li>
      ))}
    </ul>
  );
}

/**
 * A bar per row for a report's last figure. Only when every figure is in one currency (or none),
 * because bars in different currencies would compare nothing.
 */
export function ReportChart({ columns, rows }: { columns: [string, string][]; rows: Record<string, string | number | null>[] }) {
  if (rows.length < 2 || rows.length > 60) return null;
  if (new Set(rows.map((row) => row.currency).filter(Boolean)).size > 1) return null;
  const numeric = columns.filter(([key]) => key !== 'rate' && rows.every((row) => row[key] !== null && /^-?\d+(\.\d+)?$/.test(String(row[key]))));
  const value = numeric.at(-1);
  if (!value) return null;
  const labels = columns.filter(([key]) => key !== 'currency' && !numeric.some(([other]) => other === key)).slice(0, 2);
  return (
    <details className="pt-3">
      <summary className="cursor-pointer text-sm text-indigo-700">Chart of “{value[1]}”</summary>
      <div className="pt-2">
        <Bars
          rows={rows.map((row, index) => ({
            label: `${labels.map(([key]) => row[key] ?? '').join(' ') || index + 1}`,
            value: Math.max(0, Number(row[value[0]])),
            shown: String(row[value[0]]),
          }))}
        />
      </div>
    </details>
  );
}

export function Charts() {
  const { me } = useMe();
  const hidden = (me.company.hiddenMenu ?? '').split(',');
  const { data } = useApi<Data>('/dashboard/charts');
  if (!data) return null;
  const currencies = hidden.includes('/sales/invoices') ? [] : [...new Set(data.received?.map((row) => row.currency))];
  return (
    <div className="grid items-start gap-4 lg:grid-cols-2">
      {currencies.map((currency) => (
        <Panel key={currency} title={`Money received, last 12 months (${currency})`}>
          <Bars
            rows={data
              .received!.filter((row) => row.currency === currency)
              .map((row) => ({ label: row.month, value: Number(row.amount), shown: money(row.amount) }))}
          />
        </Panel>
      ))}
      {data.leads && (
        <Panel title="Open leads by status">
          <Bars rows={data.leads.map((row) => ({ label: row.status, value: row.count, shown: String(row.count), color: row.color }))} />
        </Panel>
      )}
    </div>
  );
}
