'use client';

/**
 * The dashboard's own filters — salesperson, Line of Business, lead source,
 * pipeline and deal status — across every deal widget at once. Kept in the URL,
 * so a filtered dashboard can be shared as a link. The period and division are
 * the controls at the top of the app.
 */
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { Filter, X } from 'lucide-react';

export interface FilterOption {
  param: 'owner' | 'lob' | 'source' | 'pipeline' | 'status';
  label: string;
  options: Array<{ value: string; label: string }>;
  /** What the dashboard applies now (from the URL, or its saved default). */
  value: string;
  /** The dashboard's saved default, shown so clearing it is a choice. */
  saved: string;
}

export function DashboardFilterBar({ filters }: { filters: FilterOption[] }) {
  const router = useRouter();
  const pathname = usePathname();
  const search = useSearchParams();
  const set = (param: string, value: string) => {
    const next = new URLSearchParams(search.toString());
    next.set(param, value || '__all');
    router.push(`${pathname}?${next.toString()}`);
  };
  const reset = () => {
    const next = new URLSearchParams(search.toString());
    for (const filter of filters) next.delete(filter.param);
    router.push(`${pathname}?${next.toString()}`);
  };
  const changed = filters.some((filter) => search.has(filter.param));

  return (
    <div
      className="flex flex-wrap items-center gap-2 rounded-[var(--radius)] border px-3 py-2"
      style={{ borderColor: 'var(--border)', background: 'var(--surface-1)' }}
    >
      <Filter size={13} aria-hidden className="text-[var(--text-muted)]" />
      {filters.map((filter) => (
        <label key={filter.param} className="flex items-center gap-1.5 text-[11.5px] text-[var(--text-secondary)]">
          {filter.label}
          <select
            value={filter.value}
            onChange={(event) => set(filter.param, event.target.value)}
            className="h-7 max-w-[200px] rounded-[5px] border px-1.5 text-[11.5px]"
            style={{
              borderColor: filter.value ? 'var(--text-primary)' : 'var(--border-strong)',
              background: 'var(--surface-1)',
              color: 'var(--text-primary)',
            }}
          >
            <option value="">All</option>
            {filter.options.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
      ))}
      {changed ? (
        <button
          type="button"
          onClick={reset}
          className="ml-auto inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)] underline-offset-2 hover:underline"
        >
          <X size={11} aria-hidden /> Back to the saved filters
        </button>
      ) : null}
    </div>
  );
}
