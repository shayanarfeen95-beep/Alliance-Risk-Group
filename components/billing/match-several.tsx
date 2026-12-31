'use client';

import { useMemo, useState } from 'react';
import type { CustomerOption } from '@/lib/billing/accounts';
import { SubmitButton } from '@/components/dashboards/submit-button';

const plain = (value: string) => value.toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
const LISTED = 80;

/**
 * Tick every QuickBooks customer an account is billed as.
 *
 * A client with a record per office — Morgan & Morgan has more than thirty — is
 * one account in HubSpot, and picking one record showed one office's billing.
 */
export function MatchSeveral({
  companyId,
  account,
  current,
  customers,
  action,
}: {
  companyId: string;
  account: string;
  current: string[];
  customers: CustomerOption[];
  action: (formData: FormData) => void;
}) {
  const [query, setQuery] = useState(account);
  const [picked, setPicked] = useState<Set<string>>(() => new Set(current));
  const searchable = useMemo(() => customers.map((customer) => ({ ...customer, text: plain(customer.name) })), [customers]);
  const words = plain(query).split(' ').filter((word) => word && word !== 'and');
  const found = words.length ? searchable.filter((customer) => words.every((word) => customer.text.includes(word))) : [];
  const listed = found.slice(0, LISTED);
  const kept = searchable.filter((customer) => picked.has(customer.id) && !listed.some((other) => other.id === customer.id));
  const toggle = (ids: string[], on: boolean) =>
    setPicked((held) => {
      const next = new Set(held);
      for (const id of ids) if (on) next.add(id); else next.delete(id);
      return next;
    });
  const allTicked = listed.length > 0 && listed.every((customer) => picked.has(customer.id));

  return (
    <form action={action} className="space-y-2">
      <input type="hidden" name="companyId" value={companyId} />
      {[...picked].map((id) => <input key={id} type="hidden" name="customerId" value={id} />)}
      <div className="flex flex-wrap items-center gap-2">
        <input
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => { if (event.key === 'Enter') event.preventDefault(); }}
          placeholder="Find QuickBooks customers"
          aria-label="Find QuickBooks customers"
          className="h-7 w-56 rounded-[4px] border px-2 text-[12px]"
          style={{ borderColor: 'var(--border-strong)', background: 'var(--surface-1)' }}
        />
        {listed.length ? (
          <button type="button" className="text-[11.5px] underline underline-offset-2" onClick={() => toggle(listed.map((customer) => customer.id), !allTicked)}>
            {allTicked ? 'Untick' : 'Tick'} all {listed.length} listed
          </button>
        ) : null}
      </div>
      <ul className="max-h-56 space-y-1 overflow-y-auto rounded-[4px] border p-2" style={{ borderColor: 'var(--border)', background: 'var(--surface-1)' }}>
        {[...kept, ...listed].map((customer) => (
          <li key={customer.id}>
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={picked.has(customer.id)} onChange={(event) => toggle([customer.id], event.target.checked)} />
              {customer.name}
            </label>
          </li>
        ))}
        {found.length === 0 ? <li className="text-[var(--text-muted)]">No QuickBooks customer has those words in its name.</li> : null}
        {found.length > listed.length ? <li className="text-[var(--text-muted)]">{found.length - listed.length} more. Add a word to narrow the list.</li> : null}
      </ul>
      {picked.size ? (
        <SubmitButton busy="Saving…" className="h-7 rounded-[4px] border px-2 text-[11.5px] font-medium" style={{ borderColor: 'var(--text-primary)', background: 'var(--text-primary)', color: 'var(--text-inverse)' }}>
          Bill this account as {picked.size} QuickBooks customer{picked.size === 1 ? '' : 's'}
        </SubmitButton>
      ) : null}
    </form>
  );
}
