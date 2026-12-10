'use client';

/**
 * A dashboard opened by a bare link renders on its saved period at once; this
 * then writes that period into the URL, so the period control at the top shows
 * what the widgets use. (A server redirect for this left the page blank on an
 * in-app navigation.)
 */
import { useEffect } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';

export function SyncPeriodToUrl({ period }: { period: Record<string, string> }) {
  const router = useRouter();
  const pathname = usePathname();
  const search = useSearchParams();
  useEffect(() => {
    if (['range', 'from', 'to', 'month'].some((key) => search.has(key))) return;
    const next = new URLSearchParams(search.toString());
    for (const [key, value] of Object.entries(period)) next.set(key, value);
    router.replace(`${pathname}?${next.toString()}`);
  }, [period, pathname, router, search]);
  return null;
}
