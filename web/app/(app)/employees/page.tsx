'use client';

import Link from 'next/link';
import { useState } from 'react';
import { ImportCsv } from '@/components/crm';
import { Alert, Page, useCan } from '@/components/ui';
import { useApi } from '@/lib/api';
import { date } from '@/lib/format';

interface Employee {
  id: number;
  name: string;
  email: string;
  active: boolean;
  employeeCode: string;
  designation: string;
  department: string;
  joinedOn: string | null;
  tracksAttendance: boolean;
}

export default function EmployeesPage() {
  const list = useApi<Employee[]>('/hr/employees');
  const [search, setSearch] = useState('');
  const [importing, setImporting] = useState(false);
  const can = useCan();
  const term = search.toLowerCase();
  const shown = list.data?.filter((item) => [item.name, item.email, item.employeeCode, item.designation, item.department].join(' ').toLowerCase().includes(term));

  return (
    <Page
      title="Employees"
      action={
        can('employees', 'edit') && (
          <button className="btn-light" onClick={() => setImporting(true)}>
            Import
          </button>
        )
      }
    >
      {importing && (
        <>
          <ImportCsv<{ added: number; updated: number }>
            path="/hr/employees/import"
            columns="email, first_name, last_name, employee_code, designation, department, joined_on, date_of_birth, phone, address, emergency_contact, manager_email, track_attendance"
            template="employees.csv"
            describe={(result) =>
              `${result.added} added, ${result.updated} updated.${result.added ? ' New people have no password yet: set one under Setup → Staff, or they can use “Forgot password” once email is connected.' : ''}`
            }
            onDone={list.reload}
            onClose={() => setImporting(false)}
          />
          <p className="text-sm text-slate-500">
            A new email address becomes a sign-in with the Employee role. For someone already listed, only the filled cells are changed (names stay).
            Dates: the format chosen in Settings, or YYYY-MM-DD.
          </p>
        </>
      )}
      <Alert>{list.error}</Alert>
      <p className="text-sm text-slate-500">
        Your own people, each with a sign-in. Add a new one under Setup → Staff. Placed resources belong under Staffing → Resources.
      </p>
      <input className="input max-w-sm" type="search" placeholder="Search" aria-label="Search employees" value={search} onChange={(e) => setSearch(e.target.value)} />
      <div className="card overflow-x-auto">
        <table className="table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Code</th>
              <th>Designation</th>
              <th>Department</th>
              <th>Joined</th>
              <th>Attendance</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {shown?.map((item) => (
              <tr key={item.id}>
                <td>
                  <Link className="text-indigo-700 hover:underline" href={`/employees/${item.id}`}>
                    {item.name}
                  </Link>
                  <span className="block text-xs text-slate-500">{item.email}</span>
                </td>
                <td>{item.employeeCode || '—'}</td>
                <td>{item.designation || '—'}</td>
                <td>{item.department || '—'}</td>
                <td>{date(item.joinedOn) || '—'}</td>
                <td>{item.tracksAttendance ? 'Tracked' : 'Not tracked'}</td>
                <td>{item.active ? 'Active' : 'Inactive'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Page>
  );
}
