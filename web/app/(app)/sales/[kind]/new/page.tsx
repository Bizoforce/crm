'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { DocumentForm, isKind, KINDS, type Lookups } from '@/components/sales';
import { Alert, Page } from '@/components/ui';
import { useApi } from '@/lib/api';

export default function NewDocumentPage() {
  const { kind } = useParams<{ kind: string }>();
  const lookups = useApi<Lookups>('/finance/lookups');
  if (!isKind(kind)) return <Alert>Page not found</Alert>;
  // Read once on the client: set when arriving from a customer or lead page.
  const search = typeof window === 'undefined' ? new URLSearchParams() : new URLSearchParams(window.location.search);

  return (
    <Page
      title={`New ${KINDS[kind].one}`}
      action={
        <Link className="btn-light" href={`/sales/${kind}`}>
          Back to list
        </Link>
      }
    >
      <Alert>{lookups.error}</Alert>
      {lookups.data && (
        <div className="card max-w-3xl">
          <DocumentForm
            kind={kind}
            lookups={lookups.data}
            preset={{ customerId: Number(search.get('customer')) || undefined, leadId: Number(search.get('lead')) || undefined }}
            onSaved={(id) => window.location.assign(`/sales/${kind}/${id}`)}
          />
        </div>
      )}
    </Page>
  );
}
