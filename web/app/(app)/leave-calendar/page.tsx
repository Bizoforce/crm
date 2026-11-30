'use client';

// A month of holidays, weekly days off and leave.
import Link from 'next/link';
import { useState } from 'react';
import { MonthPicker } from '@/components/hr';
import { Alert, Page } from '@/components/ui';
import { useApi } from '@/lib/api';
import { date, today } from '@/lib/format';

interface Month {
  month: string;
  everyone: boolean;
  weeklyOff: number[];
  holidays: { day: string; name: string }[];
  leave: { id: number; staffId: number; name: string; type: string; from: string; to: string; days: number; status: string }[];
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const shift = (month: string, by: number) => {
  const [year, number] = month.split('-').map(Number);
  return new Date(Date.UTC(year, number - 1 + by, 1)).toISOString().slice(0, 7);
};

export default function LeaveCalendarPage() {
  const [month, setMonth] = useState(() => today().slice(0, 7));
  const loaded = useApi<Month>(`/hr/calendar?month=${month}`);
  // The grid is drawn from the answer, so it never mixes one month's days with another's leave.
  const data = loaded.data?.month === month ? loaded.data : null;

  const [year, number] = month.split('-').map(Number);
  const length = new Date(Date.UTC(year, number, 0)).getUTCDate();
  // The week starts on Monday.
  const blanks = (new Date(Date.UTC(year, number - 1, 1)).getUTCDay() + 6) % 7;
  const cells = [...Array(blanks).fill(null), ...Array.from({ length }, (_, index) => `${month}-${String(index + 1).padStart(2, '0')}`)];

  return (
    <Page
      title="Leave calendar"
      action={
        <div className="flex gap-2">
          <button className="btn-light" onClick={() => setMonth(shift(month, -1))}>
            Previous
          </button>
          <MonthPicker month={month} onChange={setMonth} />
          <button className="btn-light" onClick={() => setMonth(shift(month, 1))}>
            Next
          </button>
        </div>
      }
    >
      <Alert>{loaded.error}</Alert>
      <p className="text-sm text-slate-500">
        {data?.everyone ? 'Holidays and everyone’s leave.' : 'Holidays and your own leave.'}{' '}
        <Link className="text-indigo-700 hover:underline" href="/my-work">
          Ask for leave
        </Link>
      </p>
      <div className="flex flex-wrap gap-3 text-xs">
        <span className="rounded bg-green-100 px-2 py-0.5 text-green-800">Holiday</span>
        <span className="rounded bg-indigo-100 px-2 py-0.5 text-indigo-800">Approved leave</span>
        <span className="rounded border border-dashed border-amber-500 px-2 py-0.5 text-amber-800">Waiting for approval</span>
        <span className="rounded bg-slate-200 px-2 py-0.5 text-slate-700">Weekly day off</span>
      </div>
      <div className="card overflow-x-auto p-0">
        <div className="grid min-w-[44rem] grid-cols-7 text-sm">
          {[1, 2, 3, 4, 5, 6, 0].map((day) => (
            <div key={day} className="border-b border-slate-200 px-2 py-1 font-medium text-slate-500">
              {DAYS[day]}
            </div>
          ))}
          {cells.map((day, index) => {
            if (!day) return <div key={`blank${index}`} className="border-b border-r border-slate-100" />;
            const off = data?.weeklyOff.includes(new Date(`${day}T00:00:00Z`).getUTCDay());
            const holiday = data?.holidays.find((item) => item.day === day);
            // Leave is not taken on days nobody works.
            const away = off || holiday ? [] : (data?.leave.filter((item) => item.from <= day && item.to >= day) ?? []);
            return (
              <div key={day} className={`min-h-24 space-y-1 border-b border-r border-slate-100 p-1 ${off ? 'bg-slate-100' : ''}`}>
                <span className={`text-xs ${day === today() ? 'rounded bg-indigo-600 px-1 text-white' : 'text-slate-500'}`}>{Number(day.slice(-2))}</span>
                {holiday && <p className="rounded bg-green-100 px-1 text-xs text-green-800">{holiday.name}</p>}
                {away.map((item) => (
                  <p
                    key={item.id}
                    title={`${item.name}: ${item.type}, ${date(item.from)} to ${date(item.to)} (${item.status})`}
                    className={`truncate rounded px-1 text-xs ${
                      item.status === 'approved' ? 'bg-indigo-100 text-indigo-800' : 'border border-dashed border-amber-500 text-amber-800'
                    }`}
                  >
                    {data?.everyone ? item.name : item.type}
                    {item.days === 0.5 && ' (half)'}
                  </p>
                ))}
              </div>
            );
          })}
        </div>
      </div>
    </Page>
  );
}
