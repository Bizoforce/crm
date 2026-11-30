'use client';

// Opened from a private link, without signing in: one card for each kind of document. The key is
// the part after "#", which the browser never sends in an address; it goes in a header instead.
import { useCallback, useEffect, useState } from 'react';
import { Alert } from '@/components/ui';

interface Sent {
  category: string;
  name: string;
  size: number;
}

interface Page {
  company: string;
  firstName: string;
  expiresAt: string;
  categories: string[];
  files: Sent[];
}

// Simple line drawings, one for each kind.
const ICONS: Record<string, { path: string; hint: string }> = {
  Resume: { path: 'M6 3h9l4 4v14H6z M15 3v4h4 M9 12h7 M9 15h7 M9 18h4', hint: 'Your latest CV' },
  'ID proof': { path: 'M3 5h18v14H3z M9 12a2 2 0 1 0 0-4 2 2 0 0 0 0 4z M6 16c.6-1.6 1.7-2.4 3-2.4s2.4.8 3 2.4 M14 10h4 M14 13h4', hint: 'PAN, Aadhaar or passport' },
  'Address proof': { path: 'M4 11l8-7 8 7 M6 10v10h12V10 M10 20v-6h4v6', hint: 'A recent bill or rent agreement' },
  'Education certificate': { path: 'M2 9l10-5 10 5-10 5z M6 11v5c3 3 9 3 12 0v-5 M22 9v6', hint: 'Degrees and mark sheets' },
  'Experience letter': { path: 'M4 8h16v11H4z M9 8V5h6v3 M4 13h16', hint: 'From earlier employers' },
  'Bank and tax': { path: 'M3 10l9-6 9 6z M5 10v8 M10 10v8 M14 10v8 M19 10v8 M3 21h18', hint: 'Cancelled cheque, tax forms' },
  Medical: { path: 'M12 21C5 16 3 12 3 8.5A4.5 4.5 0 0 1 12 6a4.5 4.5 0 0 1 9 2.5C21 12 19 16 12 21z M12 9v6 M9 12h6', hint: 'Fitness or medical papers' },
  Other: { path: 'M3 6h6l2 3h10v11H3z', hint: 'Anything else asked for' },
};

const key = () => window.location.hash.slice(1);

async function call(query: string, body?: FormData) {
  const response = await fetch(`/api/public/uploads${query}`, { method: body ? 'POST' : 'GET', headers: { 'x-upload-key': key() }, body });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(response.status === 429 ? 'Too many at once. Wait a few minutes and try again.' : (data.error ?? 'Something went wrong'));
  }
  return data;
}

export default function UploadPage() {
  const [page, setPage] = useState<Page | null>(null);
  const [closed, setClosed] = useState('');
  const [busy, setBusy] = useState('');
  const [problems, setProblems] = useState<Record<string, string>>({});

  const load = useCallback(() => {
    call('')
      .then((data: Page) => setPage(data))
      .catch((reason: Error) => setClosed(reason.message));
  }, []);
  useEffect(load, [load]);

  const send = async (category: string, files: File[]) => {
    setBusy(category);
    setProblems((now) => ({ ...now, [category]: '' }));
    const failed: string[] = [];
    // One at a time, so that one refused file does not lose the rest.
    for (const file of files) {
      try {
        if (file.size > 10 * 1024 * 1024) throw new Error('it is larger than 10 MB');
        const data = new FormData();
        data.set('file', file);
        const sent: Sent[] = await call(`?category=${encodeURIComponent(category)}`, data);
        setPage((now) => now && { ...now, files: sent });
      } catch (reason) {
        failed.push(`${file.name}: ${(reason as Error).message}`);
      }
    }
    setProblems((now) => ({ ...now, [category]: failed.join(' ') }));
    setBusy('');
  };

  if (closed || !page) {
    return (
      <main className="mx-auto max-w-sm p-8">
        {closed ? <Alert>{closed}</Alert> : <p className="text-sm text-slate-500">Loading…</p>}
      </main>
    );
  }

  return (
    <main className="mx-auto max-w-3xl p-4 md:p-8">
      <header className="mb-6">
        <p className="text-sm text-slate-500">{page.company}</p>
        <h1 className="text-2xl font-semibold">Hello {page.firstName}, add your documents</h1>
        <p className="mt-1 text-sm text-slate-600">
          Tap a box and choose the files. PDF, Word, JPG or PNG, up to 10 MB each. This link works until{' '}
          {new Date(page.expiresAt).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' })}.
        </p>
      </header>

      <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        {page.categories.map((category) => {
          const icon = ICONS[category] ?? ICONS.Other;
          const mine = page.files.filter((file) => file.category === category);
          const sending = busy === category;
          return (
            <li key={category} className="flex flex-col">
              <label
                className={`flex flex-1 cursor-pointer flex-col items-center gap-2 rounded-xl border-2 p-4 text-center transition focus-within:ring-2 focus-within:ring-indigo-500 hover:border-indigo-500 hover:shadow ${
                  mine.length ? 'border-green-500 bg-green-50' : 'border-slate-200 bg-white'
                } ${busy ? 'pointer-events-none opacity-60' : ''}`}
              >
                <span className={`rounded-full p-3 ${mine.length ? 'bg-green-100 text-green-700' : 'bg-indigo-50 text-indigo-700'}`}>
                  <svg viewBox="0 0 24 24" className="h-8 w-8" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d={icon.path} />
                  </svg>
                </span>
                <span className="font-medium">{category}</span>
                <span className="text-xs text-slate-500">{icon.hint}</span>
                <span className={`text-xs font-medium ${mine.length ? 'text-green-700' : 'text-indigo-700'}`}>
                  {sending ? 'Sending…' : mine.length ? `✓ ${mine.length} added. Add more` : 'Choose files'}
                </span>
                <input
                  type="file"
                  className="sr-only"
                  multiple
                  accept=".pdf,.doc,.docx,.jpg,.jpeg,.png"
                  disabled={!!busy}
                  onChange={(event) => {
                    const files = Array.from(event.target.files ?? []);
                    // Cleared, so that the same file can be chosen again after a failure.
                    event.target.value = '';
                    if (files.length) send(category, files);
                  }}
                />
              </label>
              {mine.length > 0 && (
                <ul className="mt-1 space-y-0.5 text-xs text-slate-600">
                  {mine.map((file, index) => (
                    <li key={index} className="break-all">
                      {file.name}
                    </li>
                  ))}
                </ul>
              )}
              {problems[category] && <p className="mt-1 text-xs text-red-700">{problems[category]}</p>}
            </li>
          );
        })}
      </ul>

      <p className="mt-6 text-xs text-slate-500">
        Your files go to {page.company || 'the company'} only. This page cannot open or remove them: if you sent a wrong one, tell the
        person who gave you the link.
      </p>
    </main>
  );
}
