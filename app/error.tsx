'use client';

import { useEffect } from 'react';
import { Problem } from '@/components/shell/problem';

export default function ErrorPage({ error, retry }: { error: Error & { digest?: string }; retry: () => void }) {
  useEffect(() => {
    console.error(error);
  }, [error]);
  return <Problem onRetry={retry} reference={error.digest} />;
}
