'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { ImportCsv, Pager, Panel } from '@/components/crm';
import { RecordForm, startSearch } from '@/components/record-form';
import { AVAILABILITY, candidateFields, PAYROLL, type Lookups } from '@/components/resource-fields';
import { Alert, Field, Page, useCan } from '@/components/ui';
import { api, useApi } from '@/lib/api';

interface Candidate {
  id: number;
  name: string;
  title: string;
  skills: string[];
  experienceYears: number | null;
  location: string;
  status: string;
  payroll: string;
  vendor: string | null;
  deployedAt: string | null;
  hasResume: boolean;
}

export default function ResourcesPage() {
  const can = useCan();
  const router = useRouter();
  const [search, setSearch] = useState(startSearch);
  const [status, setStatus] = useState('');
  const [page, setPage] = useState(1);
  const list = useApi<{ items: Candidate[]; total: number }>(`/resources/candidates?search=${encodeURIComponent(search)}&status=${status}&page=${page}`);
  const lookups = useApi<Lookups>('/resources/lookups');
  const [adding, setAdding] = useState(false);
  const [importing, setImporting] = useState(false);

  return (
    <Page
      title="Resources"
      action={
        can('resources', 'create') && (
          <div className="flex gap-2">
            <button className="btn-light" onClick={() => setImporting(true)}>
              Import
            </button>
            <button className="btn" onClick={() => setAdding(true)}>
              Add resource
            </button>
          </div>
        )
      }
    >
      <Alert>{list.error}</Alert>
      {importing && (
        <>
          <ImportCsv<{ added: number; newVendors: string[] }>
            path="/resources/candidates/import"
            columns="name, email, phone, title, skills, experience_years, location, source, availability, payroll, vendor, notes"
            template="resources.csv"
            describe={(result) => `${result.added} added.${result.newVendors.length ? ` New vendors, check their spelling: ${result.newVendors.join(', ')}.` : ''}`}
            onDone={() => Promise.all([list.reload(), lookups.reload()])}
            onClose={() => setImporting(false)}
          />
          <p className="text-sm text-slate-500">
            Separate skills with semicolons. Availability: available, shortlisted or not available. Payroll: vendor, company or other.
          </p>
        </>
      )}
      {adding && (
        <Panel title="New resource" onClose={() => setAdding(false)}>
          <RecordForm
            fields={candidateFields(lookups.data)}
            values={{ status: 'available', payroll: 'vendor' }}
            onSave={async (values, form) => {
              const resume = new FormData(form).get('resume');
              const file = resume instanceof File && resume.size > 0 ? resume : null;
              // Checked first, so that a file that cannot be stored does not leave a half-made entry.
              if (file && file.size > 10 * 1024 * 1024) throw new Error('The resume is larger than 10 MB');
              const made = await api<{ id: number }>('/resources/candidates', 'POST', values);
              let failed = false;
              if (file) {
                const upload = new FormData();
                upload.append('file', file);
                await api(`/resources/candidates/${made.id}/attachments?resume=1`, 'POST', upload).catch(() => (failed = true));
              }
              // The person is saved either way; their page says if the resume still has to be added.
              router.push(`/resources/${made.id}${failed ? '?resume=failed' : ''}`);
            }}
          >
            {can('resources', 'edit') && (
              <Field label="Resume (optional, up to 10 MB)">
                <input className="block w-full text-sm" type="file" name="resume" accept=".pdf,.doc,.docx,.odt,.rtf,.txt" />
              </Field>
            )}
          </RecordForm>
        </Panel>
      )}
      <div className="flex flex-wrap gap-2">
        <input
          className="input max-w-sm"
          type="search"
          placeholder="Name, skill, title or location"
          aria-label="Search resources"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setPage(1);
          }}
        />
        <select
          className="input w-auto"
          aria-label="Status"
          value={status}
          onChange={(e) => {
            setStatus(e.target.value);
            setPage(1);
          }}
        >
          <option value="">Everyone</option>
          <option value="deployed">Deployed now</option>
          {Object.entries(AVAILABILITY).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </div>
      <div className="card overflow-x-auto">
        <table className="table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Skills</th>
              <th>Experience</th>
              <th>Location</th>
              <th>Payroll</th>
              <th>Status</th>
              <th>Resume</th>
            </tr>
          </thead>
          <tbody>
            {list.data?.items.map((item) => (
              <tr key={item.id}>
                <td>
                  <Link className="text-indigo-700 hover:underline" href={`/resources/${item.id}`}>
                    {item.name}
                  </Link>
                  <span className="block text-xs text-slate-500">{item.title}</span>
                </td>
                <td>{item.skills.join(', ') || '—'}</td>
                <td>{item.experienceYears === null ? '—' : `${item.experienceYears} yrs`}</td>
                <td>{item.location || '—'}</td>
                <td>
                  {item.vendor ?? PAYROLL[item.payroll]}
                </td>
                <td>{item.deployedAt ? `Deployed at ${item.deployedAt}` : AVAILABILITY[item.status]}</td>
                <td>{item.hasResume ? 'Yes' : <span className="text-amber-700">Missing</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {list.data?.total === 0 && <p className="pt-3 text-sm text-slate-500">No resources found.</p>}
        {list.data && <Pager page={page} total={list.data.total} onPage={setPage} />}
      </div>
    </Page>
  );
}
