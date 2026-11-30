'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { Attachments } from '@/components/attachments';
import { Panel } from '@/components/crm';
import { AttendanceTable, Balances, LeaveList, MonthPicker, type Entry, type LeaveData } from '@/components/hr';
import { choices, RecordForm } from '@/components/record-form';
import { Alert, Page, useCan } from '@/components/ui';
import { api, useApi } from '@/lib/api';
import { today } from '@/lib/format';

type Employee = Record<string, string | number | boolean | null> & { name: string };

export default function EmployeePage() {
  const { id } = useParams<{ id: string }>();
  const can = useCan();
  const employee = useApi<Employee>(`/hr/employees/${id}`);
  const people = useApi<{ id: number; name: string }[]>('/hr/employees');
  const leave = useApi<LeaveData>(`/hr/employees/${id}/leave`);
  const [month, setMonth] = useState(() => today().slice(0, 7));
  const attendance = useApi<Entry[]>(`/hr/attendance?month=${month}&staff=${id}`);

  if (!employee.data) return <Alert>{employee.error}</Alert>;

  return (
    <Page
      title={employee.data.name}
      action={
        <Link className="btn-light" href="/employees">
          Back to employees
        </Link>
      }
    >
      <Panel title="Details">
        <fieldset disabled={!can('employees', 'edit')}>
          <RecordForm
            key={employee.data.name}
            done="Saved."
            values={employee.data}
            fields={[
              { name: 'employeeCode', label: 'Employee code' },
              { name: 'designation', label: 'Designation' },
              { name: 'department', label: 'Department' },
              { name: 'managerId', label: 'Manager', type: 'select', numeric: true, options: choices(people.data?.filter((person) => person.id !== Number(id))) },
              { name: 'joinedOn', label: 'Joined on', type: 'date' },
              { name: 'leftOn', label: 'Left on', type: 'date' },
              { name: 'bornOn', label: 'Date of birth', type: 'date' },
              { name: 'phone', label: 'Phone' },
              { name: 'emergencyContact', label: 'Emergency contact', wide: true },
              { name: 'address', label: 'Address', type: 'textarea' },
              { name: 'tracksAttendance', label: 'Track attendance for this person', type: 'checkbox' },
            ]}
            onSave={async (values) => {
              await api(`/hr/employees/${id}`, 'PUT', values);
              await employee.reload();
            }}
          />
        </fieldset>
      </Panel>
      <Attachments path={`/hr/employees/${id}`} readOnly={!can('employees', 'edit')} />
      <Panel title="Leave">
        {leave.data && <Balances data={leave.data} />}
        <LeaveList requests={leave.data?.requests ?? []} onChange={leave.reload} />
      </Panel>
      <Panel title="Attendance">
        <MonthPicker month={month} onChange={setMonth} />
        <AttendanceTable entries={attendance.data ?? []} />
      </Panel>
    </Page>
  );
}
