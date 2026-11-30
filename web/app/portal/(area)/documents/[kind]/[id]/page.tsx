'use client';

import { useParams } from 'next/navigation';
import { OutsideDocument } from '@/components/outside-document';

export default function PortalDocument() {
  const { kind, id } = useParams<{ kind: string; id: string }>();
  return <OutsideDocument source={`/portal/documents/${kind}/${id}`} askName={false} />;
}
