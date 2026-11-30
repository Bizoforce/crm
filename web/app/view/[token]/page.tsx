'use client';

// Public page: the long random link is what grants access.
import { useParams } from 'next/navigation';
import { OutsideDocument } from '@/components/outside-document';

export default function ViewPage() {
  const { token } = useParams<{ token: string }>();
  return (
    <main className="mx-auto max-w-3xl p-4">
      <meta name="referrer" content="no-referrer" />
      <OutsideDocument source={`/public/documents/${token}`} askName />
    </main>
  );
}
