'use client';

import { useState } from 'react';
import { Panel } from '@/components/crm';
import { MonthPicker } from '@/components/hr';
import { LineEditor, type PayLine, type Slip } from '@/components/salary';
import { Alert, Field, Form, Page, useCan, useMe } from '@/components/ui';
import { api, useApi } from '@/lib/api';
import { today } from '@/lib/format';

interface Person {
  id: number;
  name: string;
  active: boolean;
  currency: string | null;
  gross: string | null;
  deductions: string | null;
}
interface Structure {
  currencyId: number;
  earnings: PayLine[];
  deductions: PayLine[];
  pan: string;
  uan: string;
  bankName: string;
  bankAccount: string;
}

const STARTING_EARNINGS = ['Basic', 'House rent allowance', 'Other allowance'].map((name) => ({ name, amount: '' }));

/** Lines left without an amount are not kept. */
const filled = (lines: PayLine[]) => lines.filter((line) => line.amount.trim() !== '');

function PayForm({ person, onDone }: { person: Person; onDone: () => void }) {
  const loaded = useApi<{ structure: Structure | null }>(`/salaries/employees/${person.id}`);
  const currencies = useApi<{ id: number; name: string }[]>('/salaries/currencies');
  if (!loaded.data || !currencies.data) return <Alert>{loaded.error || currencies.error}</Alert>;
  return <PayFields person={person} current={loaded.data.structure} currencies={currencies.data} onDone={onDone} />;
}

function PayFields({
  person,
  current,
  currencies,
  onDone,
}: {
  person: Person;
  current: Structure | null;
  currencies: { id: number; name: string }[];
  onDone: () => void;
}) {
  const [earnings, setEarnings] = useState<PayLine[]>(current?.earnings ?? STARTING_EARNINGS);
  const [deductions, setDeductions] = useState<PayLine[]>(current?.deductions ?? []);
  const [error, setError] = useState('');

  return (
    <>
      <Form
        submit="Save salary"
        onSubmit={async (values) => {
          await api(`/salaries/employees/${person.id}`, 'PUT', {
            currencyId: Number(values.currencyId),
            earnings: filled(earnings),
            deductions: filled(deductions),
            pan: values.pan,
            uan: values.uan,
            bankName: values.bankName,
            bankAccount: values.bankAccount,
          });
          onDone();
        }}
      >
        <Field label="Currency">
          <select className="input w-auto" name="currencyId" defaultValue={current?.currencyId ?? currencies[0]?.id}>
            {currencies.map((currency) => (
              <option key={currency.id} value={currency.id}>
                {currency.name}
              </option>
            ))}
          </select>
        </Field>
        <LineEditor title="Earnings each month" lines={earnings} onChange={setEarnings} />
        <LineEditor title="Deductions each month" lines={deductions} onChange={setDeductions} />
        <div className="grid gap-3 sm:grid-cols-2">
          {(
            [
              ['pan', 'PAN'],
              ['uan', 'UAN (provident fund)'],
              ['bankName', 'Bank name'],
              ['bankAccount', 'Bank account number'],
            ] as const
          ).map(([name, label]) => (
            <Field key={name} label={label}>
              <input className="input" name={name} defaultValue={current?.[name]} autoComplete="off" />
            </Field>
          ))}
        </div>
      </Form>
      {current && (
        <button
          className="text-sm text-red-700 hover:underline"
          onClick={async () => {
            if (!window.confirm(`Stop making slips for ${person.name}? Slips already made stay.`)) return;
            try {
              await api(`/salaries/employees/${person.id}`, 'DELETE');
              onDone();
            } catch (reason) {
              setError((reason as Error).message);
            }
          }}
        >
          Remove this salary
        </button>
      )}
      <Alert>{error}</Alert>
    </>
  );
}

function SlipForm({ slip, onDone }: { slip: Slip; onDone: () => void }) {
  const [earnings, setEarnings] = useState(slip.earnings);
  const [deductions, setDeductions] = useState(slip.deductions);
  return (
    <Form
      submit="Save draft"
      onSubmit={async (values) => {
        await api(`/salaries/slips/${slip.id}`, 'PUT', {
          earnings: filled(earnings),
          deductions: filled(deductions),
          lopDays: Number(values.lopDays || 0),
          note: values.note,
        });
        onDone();
      }}
    >
      <LineEditor title="Earnings" lines={earnings} onChange={setEarnings} />
      <LineEditor title="Deductions" lines={deductions} onChange={setDeductions} />
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Loss of pay days (shown on the slip)">
          <input className="input" type="number" step="0.5" min={0} max={31} name="lopDays" defaultValue={slip.lopDays} />
        </Field>
        <Field label="Note on the slip">
          <input className="input" name="note" maxLength={500} defaultValue={slip.note} />
        </Field>
      </div>
      <p className="text-xs text-slate-500">Days do not change any amount. Add or alter a line for that.</p>
    </Form>
  );
}

export default function SalariesPage() {
  const { me } = useMe();
  const can = useCan();
  const edit = can('salaries', 'edit');
  // Last month is the one usually being paid.
  const [month, setMonth] = useState(() => {
    const [year, current] = today().split('-').map(Number);
    return current === 1 ? `${year - 1}-12` : `${year}-${String(current - 1).padStart(2, '0')}`;
  });
  const slips = useApi<Slip[]>(`/salaries/slips?month=${month}`);
  const people = useApi<Person[]>('/salaries/employees');
  const [paying, setPaying] = useState<Person | null>(null);
  const [slip, setSlip] = useState<Slip | null>(null);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const mine = (staffId: number) => staffId === me.id && !me.isAdmin;
  const drafts = slips.data?.filter((item) => item.status === 'draft' && !mine(item.staffId)).length ?? 0;

  const act = async (run: () => Promise<unknown>) => {
    setError('');
    setNote('');
    await run().catch((reason: Error) => setError(reason.message));
    await slips.reload();
  };

  return (
    <Page title="Salaries">
      <Alert>{slips.error || people.error || error}</Alert>
      <Alert kind="ok">{note}</Alert>

      {slip && (
        <Panel title={`${slip.name}, ${slip.month}`} onClose={() => setSlip(null)}>
          <SlipForm
            key={slip.id}
            slip={slip}
            onDone={() => {
              setSlip(null);
              slips.reload();
            }}
          />
        </Panel>
      )}

      <Panel title="Monthly slips">
        <div className="flex flex-wrap items-center gap-2">
          <MonthPicker month={month} onChange={setMonth} />
          {edit && (
            <button
              className="btn-light"
              onClick={() =>
                act(async () => {
                  const result = await api<{ made: number; partMonth: string[] }>('/salaries/slips/generate', 'POST', { month });
                  setNote(
                    `${result.made} draft slip(s) made.${result.partMonth.length ? ` Joined or left during the month, so check the amounts: ${result.partMonth.join(', ')}.` : ''}`,
                  );
                })
              }
            >
              Make draft slips
            </button>
          )}
          {edit && drafts > 0 && (
            <button
              className="btn"
              onClick={() =>
                window.confirm(`Publish ${drafts} slip(s) for ${month}? Each employee can then see their own.`) &&
                act(() => api('/salaries/slips/publish', 'POST', { month }))
              }
            >
              Publish {drafts} draft(s)
            </button>
          )}
        </div>
        <div className="overflow-x-auto">
          <table className="table">
            <thead>
              <tr>
                <th>Employee</th>
                <th>Earnings</th>
                <th>Deductions</th>
                <th>Net pay</th>
                <th>Status</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {slips.data?.map((item) => (
                <tr key={item.id}>
                  <td>{item.name}</td>
                  <td>{item.gross}</td>
                  <td>{item.totalDeductions}</td>
                  <td>
                    {item.currency} {item.net}
                  </td>
                  <td>{item.status === 'draft' ? 'Draft' : 'Published'}</td>
                  <td className="space-x-3 whitespace-nowrap">
                    <a className="text-indigo-700 hover:underline" href={`/api/salaries/slips/${item.id}/pdf`}>
                      PDF
                    </a>
                    {edit && !mine(item.staffId) && item.status === 'draft' && (
                      <>
                        <button className="text-indigo-700 hover:underline" onClick={() => setSlip(item)}>
                          Change
                        </button>
                        <button className="text-indigo-700 hover:underline" onClick={() => act(() => api(`/salaries/slips/${item.id}/publish`, 'POST'))}>
                          Publish
                        </button>
                        <button
                          className="text-red-700 hover:underline"
                          onClick={() => window.confirm(`Delete the draft for ${item.name}?`) && act(() => api(`/salaries/slips/${item.id}`, 'DELETE'))}
                        >
                          Delete
                        </button>
                      </>
                    )}
                    {edit && !mine(item.staffId) && item.status === 'published' && (
                      <button
                        className="text-red-700 hover:underline"
                        onClick={() =>
                          window.confirm(`Withdraw this slip? ${item.name} will no longer see it.`) &&
                          act(() => api(`/salaries/slips/${item.id}/withdraw`, 'POST'))
                        }
                      >
                        Withdraw
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {slips.data?.length === 0 && <p className="text-sm text-slate-500">No slips for this month.</p>}
      </Panel>

      {paying && (
        <Panel title={`Salary of ${paying.name}`} onClose={() => setPaying(null)}>
          <PayForm
            key={paying.id}
            person={paying}
            onDone={() => {
              setPaying(null);
              people.reload();
            }}
          />
        </Panel>
      )}

      <Panel title="What each person is paid">
        <p className="text-sm text-slate-500">
          New draft slips start from these figures. Changing them does not alter slips already made. Deduction amounts are what you type: nothing is
          calculated from tax or provident fund rules.
        </p>
        <div className="overflow-x-auto">
          <table className="table">
            <thead>
              <tr>
                <th>Employee</th>
                <th>Earnings</th>
                <th>Deductions</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {people.data?.map((person) => (
                <tr key={person.id}>
                  <td>
                    {person.name}
                    {!person.active && <span className="text-xs text-slate-500"> (inactive)</span>}
                  </td>
                  <td>{person.gross ? `${person.currency} ${person.gross}` : 'Not set'}</td>
                  <td>{person.gross ? person.deductions : '—'}</td>
                  <td>
                    {edit && !mine(person.id) && (
                      <button className="text-indigo-700 hover:underline" onClick={() => setPaying(person)}>
                        {person.gross ? 'Change' : 'Set'}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>
    </Page>
  );
}
