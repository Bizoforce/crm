'use client';

import { useCallback, useEffect, useState } from 'react';

export async function api<T = unknown>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const isForm = body instanceof FormData;
  const response = await fetch(`/api${path}`, {
    method,
    headers: body && !isForm ? { 'Content-Type': 'application/json' } : undefined,
    body: isForm ? body : body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    // Each sign-in goes back to its own page; a failed sign-in attempt stays put.
    if (response.status === 401 && !path.endsWith('/login')) {
      window.location.assign(path.startsWith('/portal/') ? '/portal/login' : path.startsWith('/platform/admin/') ? '/platform/login' : '/login');
    }
    throw new Error(data.error ?? 'Something went wrong');
  }
  return data as T;
}

/** Loads a GET endpoint; `reload` refetches after a change. */
export function useApi<T>(path: string) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState('');
  const reload = useCallback(
    () =>
      api<T>(path)
        .then((value) => {
          setData(value);
          setError('');
        })
        .catch((reason: Error) => setError(reason.message)),
    [path],
  );
  useEffect(() => {
    reload();
  }, [reload]);
  return { data, error, reload };
}
