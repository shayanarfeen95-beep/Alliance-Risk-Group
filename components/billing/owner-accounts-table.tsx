'use client';

/**
 * Every HubSpot account beside what QuickBooks billed it, at any deal stage.
 *
 * An account with no QuickBooks customer is the reason a salesperson's billing
 * looks short, so it is never hidden: it says why nothing was found, offers the
 * similar names, and lets an administrator or the CFO settle it on the spot.
 */
import { Fragment, useActionState, useMemo, useState } from 'react';
import { useFormStatus } from 'react-dom';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { decideAccountMatchAction } from '@/app/(app)/admin/account-actions';
import { MatchSeveral } from './match-several';
import { formatNumber } from '@/lib/format';
import type { CustomerOption } from '@/lib/billing/accounts';
import type { AccountStanding, OwnerAccountRow } from '@/lib/billing/by-owner';

const STANDING: Record<AccountStanding, string> = { WON: 'Closed won', OPEN: 'Open deal', LOST: 'Closed lost', NO_DEAL: 'No deal' };
const METHOD: Record<OwnerAccountRow['match']['method'], string> = {
  CONFIRMED: 'confirmed in Admin',
  DOMAIN: 'matched by domain',
  NAME: 'matched by name',
  NONE: 'not matched',
  REJECTED: 'marked as having no QuickBooks customer',
};

type Filter = 'all' | 'billed' | 'silent' | 'unmatched';
type SortKey = 'account' | 'stage' | 'billed' | 'prior' | 'last';
const money = (value: number) => formatNumber(value, 'currency');

export function OwnerAccountsTable({ rows, customers, canMatch }: { rows: OwnerAccountRow[]; customers: CustomerOption[]; canMatch: boolean }) {
  const [filter, setFilter] = useState<Filter>('all');
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const [limit, setLimit] = useState(100);
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({ key: 'billed', dir: -1 });

  const test: Record<Filter, (row: OwnerAccountRow) => boolean> = {
    all: () => true,
    billed: (row) => row.billed !== 0,
    silent: (row) => Boolean(row.match.customerId) && row.billed === 0,
    unmatched: (row) => !row.match.customerId,
  };
  const label: Record<Filter, string> = { all: 'All', billed: 'Billed in the period', silent: 'Matched, nothing billed', unmatched: 'No QuickBooks customer' };

  const found = useMemo(() => {
    const q = query.trim().toLowerCase();
    const value = (row: OwnerAccountRow): string | number =>
      sort.key === 'account' ? row.account.toLowerCase()
        : sort.key === 'stage' ? STANDING[row.standing]
          : sort.key === 'billed' ? row.billed
            : sort.key === 'prior' ? row.billedPriorYear
              : (row.lastInvoice ?? '');
    return rows
      .filter((row) => test[filter](row))
      .filter((row) => !q || [row.account, row.match.customerName ?? '', ...row.owners].some((text) => text.toLowerCase().includes(q)))
      .sort((a, b) => {
        const [x, y] = [value(a), value(b)];
        return (typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y))) * sort.dir;
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, filter, query, sort]);
  const shown = found.slice(0, limit);

  const edge = { borderColor: 'var(--border)' };
  const td = 'border-b px-2.5 py-2 align-top';
  const th = (text: string, key: SortKey, align: 'left' | 'right') => (
    <th
      aria-sort={sort.key === key ? (sort.dir === 1 ? 'ascending' : 'descending') : 'none'}
      className={`whitespace-nowrap border-b px-2.5 py-2 text-[10.5px] font-semibold uppercase tracking-[0.06em] ${align === 'left' ? 'text-left' : 'text-right'}`}
      style={{ ...edge, color: sort.key === key ? 'var(--text-primary)' : 'var(--text-muted)' }}
    >
      <button type="button" className="uppercase" onClick={() => setSort({ key, dir: sort.key === key ? (sort.dir === 1 ? -1 : 1) : align === 'left' ? 1 : -1 })}>
        {text} <span aria-hidden className="text-[9px]">{sort.key === key ? (sort.dir === 1 ? '▲' : '▼') : '↕'}</span>
      </button>
    </th>
  );

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        {(Object.keys(label) as Filter[]).map((id) => (
          <button
            key={id}
            type="button"
            onClick={() => setFilter(id)}
            aria-pressed={filter === id}
            className="rounded-[4px] border px-2 py-0.5 text-[11.5px] font-medium"
            style={{
              borderColor: filter === id ? 'var(--text-primary)' : 'var(--border)',
              background: filter === id ? 'var(--text-primary)' : 'transparent',
              color: filter === id ? 'var(--text-inverse)' : 'var(--text-secondary)',
            }}
          >
            {label[id]} · {rows.filter(test[id]).length}
          </button>
        ))}
        <input
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Find an account, customer or salesperson"
          aria-label="Find an account, customer or salesperson"
          className="ml-auto w-72 max-w-full rounded-[5px] border px-2 py-1 text-[12px]"
          style={{ borderColor: 'var(--border)', background: 'var(--surface-1)' }}
        />
      </div>

      {canMatch ? (
        <datalist id="qbo-customers-billing">
          {customers.map((customer) => <option key={customer.id} value={customer.name} />)}
        </datalist>
      ) : null}

      <div className="scroll-x max-h-[680px] overflow-auto">
        <table className="w-full min-w-[960px] border-collapse text-[12px]">
          <thead className="sticky top-0 z-[1]" style={{ background: 'var(--surface-1)' }}>
            <tr>
              {th('Account', 'account', 'left')}
              {th('HubSpot stage', 'stage', 'left')}
              <th className="border-b px-2.5 py-2 text-left text-[10.5px] font-semibold uppercase tracking-[0.06em]" style={{ ...edge, color: 'var(--text-muted)' }}>QuickBooks customer</th>
              {th('Billed', 'billed', 'right')}
              {th('Same period last year', 'prior', 'right')}
              {th('Last invoice', 'last', 'right')}
            </tr>
          </thead>
          <tbody>
            {shown.map((row) => {
              const isOpen = open === row.key;
              return (
                <Fragment key={row.key}>
                  <tr style={isOpen ? { background: 'var(--surface-2)' } : undefined}>
                    <td className={`${td} min-w-[200px]`} style={edge}>
                      <button type="button" onClick={() => setOpen(isOpen ? null : row.key)} aria-expanded={isOpen} className="flex items-start gap-1 text-left font-medium hover:underline">
                        {isOpen ? <ChevronDown size={13} className="mt-0.5 shrink-0" aria-hidden /> : <ChevronRight size={13} className="mt-0.5 shrink-0" aria-hidden />}
                        <span>{row.account}<span className="block text-[11px] font-normal text-[var(--text-muted)]">{row.owners.join(', ')}</span></span>
                      </button>
                    </td>
                    <td className={td} style={edge}>{row.stages.join(', ') || STANDING[row.standing]}</td>
                    <td className={td} style={edge}>
                      {row.match.customerName ?? <span style={{ color: 'var(--status-serious)' }}>{row.match.method === 'REJECTED' ? 'None' : 'Not matched'}</span>}
                      <span className="block text-[11px] text-[var(--text-muted)]">
                        {row.match.customerName || row.match.method === 'REJECTED'
                          ? METHOD[row.match.method]
                          : row.match.suggestions.length ? `Similar: ${row.match.suggestions.map((s) => s.name).join(' · ')}` : 'Nothing similar in QuickBooks'}
                        {row.countedWith ? ` · same customer as ${row.countedWith}, added up once` : ''}
                      </span>
                    </td>
                    <td className={`${td} tnum whitespace-nowrap text-right font-medium`} style={edge}>{row.match.customerId ? money(row.billed) : '—'}</td>
                    <td className={`${td} tnum whitespace-nowrap text-right text-[var(--text-secondary)]`} style={edge}>{row.match.customerId ? money(row.billedPriorYear) : '—'}</td>
                    <td className={`${td} tnum whitespace-nowrap text-right text-[var(--text-secondary)]`} style={edge}>{row.lastInvoice ?? '—'}</td>
                  </tr>
                  {isOpen ? (
                    <tr>
                      <td colSpan={6} className="border-b px-4 py-3" style={{ ...edge, background: 'var(--surface-2)' }}>
                        <Detail row={row} customers={customers} canMatch={canMatch} />
                      </td>
                    </tr>
                  ) : null}
                </Fragment>
              );
            })}
          </tbody>
        </table>
        {shown.length === 0 ? <p className="px-2.5 py-3 text-[12px] text-[var(--text-muted)]">No account matches these filters.</p> : null}
        {found.length > shown.length ? (
          <button type="button" onClick={() => setLimit(limit + 200)} className="px-2.5 py-3 text-[12px] underline underline-offset-2">
            Show more ({shown.length} of {found.length})
          </button>
        ) : null}
      </div>
    </div>
  );
}

function Detail({ row, customers, canMatch }: { row: OwnerAccountRow; customers: CustomerOption[]; canMatch: boolean }) {
  const months = row.monthly.filter((point) => Math.abs(point.billed) >= 0.005);
  return (
    <div className="grid gap-5 lg:grid-cols-2">
      <div className="space-y-2 text-[12px]">
        <p className="font-semibold">Deals in HubSpot</p>
        {row.deals.length ? (
          <ul className="space-y-1">
            {row.deals.map((deal) => (
              <li key={deal.id}>
                <span className="font-medium">{deal.name}</span>
                <span className="text-[var(--text-secondary)]"> · {deal.stage} · {deal.owner} · {money(deal.amount)}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-[var(--text-secondary)]">None. The salesperson owns the company in HubSpot.</p>
        )}
      </div>
      <div className="space-y-2 text-[12px]">
        <p className="font-semibold">Billed by month</p>
        <p className="text-[var(--text-secondary)]">
          {!row.match.customerId
            ? 'No QuickBooks customer, so no billing can be shown.'
            : months.length
              ? months.map((point) => `${point.month} ${money(point.billed)}`).join(' · ')
              : `Nothing in this period. ${row.lastInvoice ? `Last invoiced ${row.lastInvoice}.` : 'No invoice is held for this customer.'}`}
        </p>
        {row.match.chosen ? (
          <p className="text-[var(--text-secondary)]">Billed as {row.match.chosen.length} QuickBooks customers: {row.match.chosen.map((customer) => customer.name).join(' · ')}</p>
        ) : null}
        {row.match.relatedCustomers?.length ? (
          <p className="text-[var(--text-secondary)]">Also counted, same account number: {row.match.relatedCustomers.join(' · ')}</p>
        ) : null}
        {row.match.reason ? <p className="text-[var(--text-secondary)]">Why there is no match: {row.match.reason}</p> : null}
        {canMatch && row.companyId ? <MatchForms row={row} customers={customers} /> : null}
        {canMatch && !row.companyId ? (
          <p className="text-[var(--text-secondary)]">This deal has no company in HubSpot. Add one there, then it can be matched.</p>
        ) : null}
      </div>
    </div>
  );
}

function MatchForms({ row, customers }: { row: OwnerAccountRow; customers: CustomerOption[] }) {
  const [state, action] = useActionState(decideAccountMatchAction, null);
  const [typed, setTyped] = useState('');
  const typedId = customers.find((customer) => customer.name.toLowerCase() === typed.trim().toLowerCase())?.id ?? '';
  const form = (customerId: string, label: string, primary = false) => (
    <form key={`${customerId}-${label}`} action={action}>
      <input type="hidden" name="companyId" value={row.companyId ?? ''} />
      <input type="hidden" name="customerId" value={customerId} />
      <Submit label={label} primary={primary} />
    </form>
  );
  return (
    <div className="space-y-1.5 border-t pt-2" style={{ borderColor: 'var(--border)' }}>
      <p className="font-semibold">Choose the QuickBooks customer</p>
      <div className="flex flex-wrap items-center gap-1.5">
        {row.match.customerId && row.match.method !== 'CONFIRMED' ? form(row.match.customerId, `Confirm ${row.match.customerName}`, true) : null}
        {row.match.suggestions.map((suggestion) => form(suggestion.id, `Use ${suggestion.name}`))}
        <form action={action} className="flex items-center gap-1">
          <input type="hidden" name="companyId" value={row.companyId ?? ''} />
          <input type="hidden" name="customerId" value={typedId} />
          <input
            list="qbo-customers-billing"
            value={typed}
            onChange={(event) => setTyped(event.target.value)}
            placeholder="Type a QuickBooks customer"
            aria-label="Type a QuickBooks customer"
            className="h-7 w-56 rounded-[4px] border px-2 text-[12px]"
            style={{ borderColor: 'var(--border-strong)', background: 'var(--surface-1)' }}
          />
          <Submit label="Save" primary disabled={!typedId} />
        </form>
        {row.match.method === 'REJECTED' ? null : form('__none__', 'No QuickBooks customer')}
        {row.match.method === 'CONFIRMED' || row.match.method === 'REJECTED' ? form('__auto__', 'Back to automatic') : null}
      </div>
      <details open={row.match.suggestions.length > 1 || Boolean(row.match.chosen)}>
        <summary className="cursor-pointer font-semibold">Billed as more than one QuickBooks customer?</summary>
        <div className="mt-2">
          <MatchSeveral
            companyId={row.companyId ?? ''}
            account={row.account}
            current={row.match.chosen?.map((customer) => customer.id) ?? (row.match.customerId ? [row.match.customerId] : [])}
            customers={customers}
            action={action}
          />
        </div>
      </details>
      {state?.error ? <p role="alert" style={{ color: 'var(--status-critical)' }}>{state.error}</p> : null}
      {state?.ok ? <p role="status" style={{ color: 'var(--status-good)' }}>{state.ok}</p> : null}
    </div>
  );
}

function Submit({ label, primary, disabled }: { label: string; primary?: boolean; disabled?: boolean }) {
  const { pending } = useFormStatus();
  return (
    <button
      type="submit"
      disabled={pending || disabled}
      className="h-7 rounded-[4px] border px-2 text-[11.5px] font-medium disabled:opacity-40"
      style={{
        borderColor: primary ? 'var(--text-primary)' : 'var(--border-strong)',
        background: primary ? 'var(--text-primary)' : 'var(--surface-1)',
        color: primary ? 'var(--text-inverse)' : 'var(--text-primary)',
      }}
    >
      {pending ? 'Saving…' : label}
    </button>
  );
}
