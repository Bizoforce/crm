'use client';

// Free candidates for one requirement, each with a button to shortlist them.
// Used on the requirement itself and on the submissions list.
import Link from 'next/link';
import { useState } from 'react';
import { Alert } from '@/components/ui';
import { api, useApi } from '@/lib/api';

interface Match {
  id: number;
  name: string;
  title: string;
  skills: string[];
  experienceYears: number | null;
  location: string;
  enoughExperience: boolean;
}

export function FindCandidates({ requirementId, onShortlisted }: { requirementId: number; onShortlisted: () => unknown }) {
  const [search, setSearch] = useState('');
  const matches = useApi<Match[]>(`/submissions/matches/${requirementId}?search=${encodeURIComponent(search)}`);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');

  return (
    <>
      <input
        className="input max-w-sm"
        type="search"
        placeholder="Matches the skills, or search by name or skill"
        aria-label="Search candidates"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
      />
      <Alert>{matches.error || error}</Alert>
      <Alert kind="ok">{note}</Alert>
      {matches.data?.length === 0 && (
        <p className="text-sm text-slate-500">
          No matching candidate who is free. Try a search, or add one under{' '}
          <Link className="text-indigo-700 hover:underline" href="/resources">
            Resources
          </Link>
          .
        </p>
      )}
      <ul className="space-y-2 text-sm">
        {matches.data?.map((person) => (
          <li key={person.id} className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-2">
            <span>
              <Link className="font-medium text-indigo-700 hover:underline" href={`/resources/${person.id}`}>
                {person.name}
              </Link>{' '}
              {person.title}
              <span className="block text-xs text-slate-500">
                {person.skills.join(', ')}
                {person.experienceYears !== null && ` · ${person.experienceYears} yrs`}
                {!person.enoughExperience && ' (less than asked)'}
                {person.location && ` · ${person.location}`}
              </span>
            </span>
            <button
              className="btn-light"
              onClick={async () => {
                setError('');
                setNote('');
                try {
                  const made = await api<{ warnings: string[] }>('/submissions', 'POST', { opportunityId: requirementId, candidateId: person.id });
                  setNote(`${person.name} is shortlisted. ${made.warnings.join(' ')}`);
                } catch (reason) {
                  setError((reason as Error).message);
                }
                await Promise.all([matches.reload(), onShortlisted()]);
              }}
            >
              Shortlist
            </button>
          </li>
        ))}
      </ul>
    </>
  );
}
