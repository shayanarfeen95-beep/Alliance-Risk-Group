'use client';

import { usePathname, useRouter, useSearchParams } from 'next/navigation';

/** Whose accounts: kept in the URL, so one person's list can be shared as a link. */
export function OwnerPicker({ owners, selected }: { owners: string[]; selected: string | null }) {
  const router = useRouter();
  const pathname = usePathname();
  const search = useSearchParams();
  return (
    <label className="flex items-center gap-2 text-[12px] text-[var(--text-secondary)]">
      Salesperson
      <select
        value={selected ?? ''}
        onChange={(event) => {
          const next = new URLSearchParams(search.toString());
          if (event.target.value) next.set('owner', event.target.value);
          else next.delete('owner');
          router.push(`${pathname}?${next.toString()}`);
        }}
        className="h-8 min-w-[200px] rounded-[6px] border px-2 text-[12px]"
        style={{ borderColor: selected ? 'var(--text-primary)' : 'var(--border-strong)', background: 'var(--surface-1)', color: 'var(--text-primary)' }}
      >
        <option value="">Everyone</option>
        {[...new Set([...(selected && !owners.includes(selected) ? [selected] : []), ...owners])].map((owner) => (
          <option key={owner} value={owner}>{owner}</option>
        ))}
      </select>
    </label>
  );
}
