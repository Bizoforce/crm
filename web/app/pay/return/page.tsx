'use client';

// Where a gateway sends the payer back. The server asks the gateway what really happened.
import { useCallback, useEffect, useState } from 'react';
import { Alert } from '@/components/ui';
import { api } from '@/lib/api';

export default function PaymentReturn() {
  const [status, setStatus] = useState('checking');
  const [error, setError] = useState('');

  const check = useCallback(async () => {
    const attempt = new URLSearchParams(window.location.search).get('attempt') ?? '';
    setError('');
    // Opened without the gateway's reference: there is no payment to ask about.
    if (!/^[A-Za-z0-9_-]{43}$/.test(attempt)) return setStatus('unknown');
    try {
      setStatus((await api<{ status: string }>('/public/payments/confirm', 'POST', { attempt })).status);
    } catch (reason) {
      setStatus('pending');
      setError((reason as Error).message);
    }
  }, []);
  useEffect(() => {
    check();
  }, [check]);

  return (
    <main className="mx-auto mt-24 max-w-sm px-4">
      <meta name="referrer" content="no-referrer" />
      <div className="card space-y-3 text-sm">
        <h1 className="text-xl font-semibold">Your payment</h1>
        <Alert>{error}</Alert>
        {status === 'unknown' && <p>This page needs the link the payment service sends you back to. Open your invoice to see whether it is paid.</p>}
        {status === 'checking' && <p>Checking with the payment service…</p>}
        {(status === 'paid' || status === 'handled') && <Alert kind="ok">Payment received. Thank you.</Alert>}
        {status === 'test' && <p>The test payment worked. Because this is test mode, the invoice was not marked paid.</p>}
        {status === 'review' && <p>The payment reached us, but needs to be checked by a person. We will be in touch; please do not pay again.</p>}
        {status === 'failed' && <p>The payment did not go through. Go back to the invoice to try again.</p>}
        {status === 'pending' && (
          <>
            <p>No completed payment is showing yet. If money left your account, do not pay again: it can take a few minutes to arrive.</p>
            <button className="btn-light" onClick={check}>
              Check again
            </button>
          </>
        )}
        <p className="text-slate-500">You can close this page, or go back to the invoice.</p>
      </div>
    </main>
  );
}
