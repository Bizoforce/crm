'use client';

// AI drafts on a ticket. The text lands in a box to read and edit; nothing is sent from here.
import { useState } from 'react';
import { Alert } from '@/components/ui';
import { api } from '@/lib/api';

export function TicketAi({ ticketId, onUse }: { ticketId: number; onUse: (text: string) => void }) {
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [result, setResult] = useState<{ kind: 'summary' | 'reply'; text: string } | null>(null);

  const ask = async (kind: 'summary' | 'reply') => {
    setBusy(kind);
    setError('');
    setResult(null);
    try {
      setResult({ kind, text: (await api<{ text: string }>(`/tickets/${ticketId}/ai`, 'POST', { kind })).text });
    } catch (reason) {
      setError((reason as Error).message);
    }
    setBusy('');
  };

  return (
    <div className="card space-y-2 text-sm">
      <div className="flex flex-wrap gap-2">
        <button type="button" className="btn-light" disabled={!!busy} onClick={() => ask('summary')}>
          {busy === 'summary' ? 'Reading…' : 'Summarise'}
        </button>
        <button type="button" className="btn-light" disabled={!!busy} onClick={() => ask('reply')}>
          {busy === 'reply' ? 'Writing…' : 'Suggest a reply'}
        </button>
      </div>
      <Alert>{error}</Alert>
      {result && (
        <>
          <p className="whitespace-pre-wrap">{result.text}</p>
          <p className="text-xs text-slate-500">Written by AI. Check it before relying on it.</p>
          {result.kind === 'reply' && (
            <button type="button" className="text-indigo-700 hover:underline" onClick={() => onUse(result.text)}>
              Put it in the reply box
            </button>
          )}
        </>
      )}
    </div>
  );
}
