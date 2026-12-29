'use client';

import './globals.css';
import { Problem } from '@/components/shell/problem';

/** The last resort, when the root layout itself failed: it must draw its own document. */
export default function GlobalError({ error, retry }: { error: Error & { digest?: string }; retry: () => void }) {
  return (
    <html lang="en">
      <body>
        <title>Page could not be loaded · Alliance Risk Group</title>
        <Problem onRetry={retry} reference={error.digest} />
      </body>
    </html>
  );
}
