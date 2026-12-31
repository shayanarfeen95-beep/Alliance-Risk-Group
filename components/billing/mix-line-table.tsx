'use client';

/**
 * Revenue by business line, with the accounts behind every figure.
 *
 * Westport, December 2026: "For any line of business, would like to understand
 * what accounts comprise the buckets (New Logo or Existing Revenue or Existing
 * Growth). Right now it does not reveal any details when selecting a specific
 * line of business."
 *
 * Clicking a business line, or any of its three buckets, lists the accounts in
 * it. The list always adds up to the figure that was clicked, and says why each
 * account is where it is. Everything is already on the page: opening a line asks
 * the database for nothing.
 */
import { Fragment, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, X } from 'lucide-react';
import { formatNumber } from '@/lib/format';
import {
  accountsAcross,
  accountsIn,
  MIX_BUCKET_LABELS,
  MIX_BUCKETS,
  type MixBucket,
  type MixCustomer,
  setUpLabel,
} from '@/lib/billing/mix-accounts';

export interface MixTableLine {
  key: string;
  label: string;
  classes: string[];
  /** The business lines it adds up; null = all of them (ARG Total). */
  lineKeys: string[] | null;
  priorYearTotal: number;
  existingBase: number;
  existingGrowth: number;
  netNew: number;
  total: number;
  existingIncrease: number;
  existingDecline: number;
  lostRevenue: number;
  crossSell: number;
  /** null where customers cannot be added up across lines. */
  counts: { existing: number; new: number; lost: number } | null;
}

const money = (value: number) => formatNumber(value, 'currency');

const BUCKET_NOTE: Record<MixBucket, string> = {
  new: 'Accounts set up in QuickBooks inside the period that had never billed before it, and what each billed.',
  base: 'Existing accounts, and what each billed in the same months last year.',
  growth: 'Existing accounts whose billing changed, and by how much. Increases less decreases and lost accounts.',
};

export function MixLineTable({
  lines,
  customers,
  from,
  periodLabel,
  priorLabel,
}: {
  lines: MixTableLine[];
  customers: MixCustomer[];
  /** The period's first month, YYYY-MM. */
  from: string;
  periodLabel: string;
  priorLabel: string;
}) {
  const [open, setOpen] = useState<{ key: string; bucket: MixBucket } | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const line = open ? lines.find((entry) => entry.key === open.key) : undefined;

  const show = (key: string, bucket: MixBucket) => {
    if (open?.key === key && open.bucket === bucket) {
      setOpen(null);
      return;
    }
    setOpen({ key, bucket });
    requestAnimationFrame(() => panel.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
  };

  const th = 'whitespace-nowrap border-b px-2.5 py-2 text-[10.5px] font-semibold uppercase tracking-[0.06em]';
  const td = 'border-b px-2.5 py-2 align-top';
  const edge = { borderColor: 'var(--border)' };

  const bucketCell = (entry: MixTableLine, bucket: MixBucket, value: number) => {
    const active = open?.key === entry.key && open.bucket === bucket;
    return (
      <td className={`${td} text-right`} style={edge}>
        <button
          type="button"
          onClick={() => show(entry.key, bucket)}
          aria-expanded={active}
          className="tnum rounded-[4px] px-1.5 py-0.5 underline decoration-dotted underline-offset-[3px] hover:bg-[var(--surface-2)]"
          style={active ? { background: 'var(--text-primary)', color: 'var(--text-inverse)', textDecoration: 'none' } : undefined}
          title={`Show the accounts in ${MIX_BUCKET_LABELS[bucket].toLowerCase()} for ${entry.label}`}
        >
          {money(value)}
        </button>
      </td>
    );
  };

  return (
    <div>
      <p className="mb-2 text-[12px] text-[var(--text-secondary)]">
        Click a business line, or any underlined figure, to see the accounts behind it.
      </p>
      <div className="scroll-x overflow-x-auto">
        <table className="w-full min-w-[1080px] border-collapse text-[12px]">
          <thead style={{ color: 'var(--text-muted)' }}>
            <tr>
              <th className={`${th} text-left`} style={edge}>Business line</th>
              <th className={`${th} text-right`} style={edge} title="Every customer's revenue in the same months last year">{priorLabel}</th>
              <th className={`${th} text-right`} style={edge} title="Existing customers' revenue in the same months last year">Existing revenue</th>
              <th className={`${th} text-right`} style={edge} title="Existing customers' revenue now less last year's — net">Existing growth</th>
              <th className={`${th} text-right`} style={edge} title="Set up in QuickBooks inside the period, never billed before">New logos</th>
              <th className={`${th} text-right`} style={edge}>Revenue</th>
              <th className={`${th} text-right`} style={edge}>Growth %</th>
              <th className={`${th} text-right`} style={edge} title="Existing customers billing more than last year">Billing more</th>
              <th className={`${th} text-right`} style={edge} title="Existing customers billing less than last year">Billing less</th>
              <th className={`${th} text-right`} style={edge} title="Billed last year, nothing this period">Lost</th>
              <th className={`${th} text-right`} style={edge} title="Existing customers new to this business line — part of 'billing more'">Cross-sell</th>
              <th className={`${th} text-right`} style={edge}>Existing · new · lost</th>
            </tr>
          </thead>
          <tbody>
            {lines.map((entry) => {
              const isGroup = entry.key.startsWith('GROUP:');
              const isTotal = entry.lineKeys === null;
              const isOpen = open?.key === entry.key;
              return (
                <tr
                  key={entry.key}
                  style={{
                    fontWeight: isTotal || isGroup ? 600 : undefined,
                    background: isOpen || isGroup ? 'var(--surface-2)' : undefined,
                  }}
                >
                  <td className={`${td} text-left`} style={edge}>
                    <button
                      type="button"
                      onClick={() => (isOpen ? setOpen(null) : show(entry.key, 'new'))}
                      aria-expanded={isOpen}
                      className="flex items-start gap-1 text-left hover:underline"
                    >
                      {isOpen ? <ChevronDown size={13} className="mt-0.5 shrink-0" aria-hidden /> : <ChevronRight size={13} className="mt-0.5 shrink-0" aria-hidden />}
                      <span>
                        {entry.label}
                        {!isGroup && entry.classes.length ? (
                          <span className="block text-[10.5px] font-normal text-[var(--text-muted)]">QuickBooks: {entry.classes.join(', ')}</span>
                        ) : null}
                      </span>
                    </button>
                  </td>
                  <td className={`${td} tnum text-right text-[var(--text-secondary)]`} style={edge}>{money(entry.priorYearTotal)}</td>
                  {bucketCell(entry, 'base', entry.existingBase)}
                  {bucketCell(entry, 'growth', entry.existingGrowth)}
                  {bucketCell(entry, 'new', entry.netNew)}
                  <td className={`${td} tnum text-right`} style={edge}>{money(entry.total)}</td>
                  <td className={`${td} tnum text-right text-[var(--text-secondary)]`} style={edge}>
                    {entry.priorYearTotal ? formatNumber((entry.total - entry.priorYearTotal) / Math.abs(entry.priorYearTotal), 'percent') : '—'}
                  </td>
                  <td className={`${td} tnum text-right text-[var(--text-secondary)]`} style={edge}>{money(entry.existingIncrease)}</td>
                  <td className={`${td} tnum text-right text-[var(--text-secondary)]`} style={edge}>{money(-entry.existingDecline)}</td>
                  <td className={`${td} tnum text-right text-[var(--text-secondary)]`} style={edge}>{money(-entry.lostRevenue)}</td>
                  <td className={`${td} tnum text-right text-[var(--text-secondary)]`} style={edge}>{isTotal ? '—' : money(entry.crossSell)}</td>
                  <td className={`${td} tnum whitespace-nowrap text-right text-[var(--text-secondary)]`} style={edge}>
                    {entry.counts
                      ? [entry.counts.existing, entry.counts.new, entry.counts.lost].map((n) => formatNumber(n, 'count')).join(' · ')
                      : '—'}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div ref={panel}>
        {open && line ? (
          <BucketPanel
            key={line.key}
            line={line}
            bucket={open.bucket}
            customers={customers}
            from={from}
            periodLabel={periodLabel}
            priorLabel={priorLabel}
            onBucket={(bucket) => setOpen({ key: line.key, bucket })}
            onClose={() => setOpen(null)}
          />
        ) : null}
      </div>
    </div>
  );
}

function BucketPanel({
  line,
  bucket,
  customers,
  from,
  periodLabel,
  priorLabel,
  onBucket,
  onClose,
}: {
  line: MixTableLine;
  bucket: MixBucket;
  customers: MixCustomer[];
  from: string;
  periodLabel: string;
  priorLabel: string;
  onBucket: (bucket: MixBucket) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState<string | null>(null);

  const accounts = useMemo(() => accountsAcross(customers, line.lineKeys, line.label), [customers, line.lineKeys, line.label]);
  const byBucket = useMemo(
    () => Object.fromEntries(MIX_BUCKETS.map((id) => [id, accountsIn(accounts, id, from)])) as Record<MixBucket, ReturnType<typeof accountsIn>>,
    [accounts, from],
  );
  const all = byBucket[bucket];
  const q = query.trim().toLowerCase();
  const rows = q
    ? all.filter((row) => [row.name, ...row.alsoIncludes].some((name) => name.toLowerCase().includes(q)))
    : all;
  const total = rows.reduce((sum, row) => sum + row.amount, 0);
  const figure = { new: line.netNew, base: line.existingBase, growth: line.existingGrowth };

  const th = 'whitespace-nowrap border-b px-2.5 py-2 text-[10.5px] font-semibold uppercase tracking-[0.06em]';
  const td = 'border-b px-2.5 py-1.5 align-top';
  const edge = { borderColor: 'var(--border)' };

  return (
    <section
      aria-label={`Accounts in ${line.label}`}
      className="mt-4 rounded-[var(--radius)] border p-4"
      style={{ borderColor: 'var(--border-strong)', background: 'var(--surface-1)' }}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-[14px] font-semibold">{line.label}: the accounts behind it</h3>
          <p className="mt-0.5 text-[12px] text-[var(--text-secondary)]">{BUCKET_NOTE[bucket]}</p>
        </div>
        <button type="button" onClick={onClose} aria-label="Close the account list" className="rounded-[4px] p-1 hover:bg-[var(--surface-2)]">
          <X size={15} aria-hidden />
        </button>
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        {MIX_BUCKETS.map((id) => (
          <button
            key={id}
            type="button"
            onClick={() => onBucket(id)}
            aria-pressed={bucket === id}
            className="rounded-[5px] border px-2.5 py-1 text-[12px]"
            style={{
              borderColor: bucket === id ? 'var(--text-primary)' : 'var(--border)',
              background: bucket === id ? 'var(--text-primary)' : 'transparent',
              color: bucket === id ? 'var(--text-inverse)' : 'var(--text-secondary)',
            }}
          >
            {MIX_BUCKET_LABELS[id]} · {money(figure[id])} · {formatNumber(byBucket[id].length, 'count')} account{byBucket[id].length === 1 ? '' : 's'}
          </button>
        ))}
        <input
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Find an account"
          aria-label="Find an account"
          className="ml-auto w-52 rounded-[5px] border px-2 py-1 text-[12px]"
          style={{ borderColor: 'var(--border)', background: 'var(--surface-1)' }}
        />
      </div>

      {rows.length === 0 ? (
        <p className="mt-3 text-[12px] text-[var(--text-muted)]">{q ? 'No account matches that search.' : 'No accounts in this bucket for the period.'}</p>
      ) : (
        <div className="scroll-x mt-3 max-h-[520px] overflow-auto">
          <table className="w-full min-w-[820px] border-collapse text-[12px]">
            <thead className="sticky top-0 z-[1]" style={{ background: 'var(--surface-1)', color: 'var(--text-muted)' }}>
              <tr>
                <th className={`${th} text-left`} style={edge}>Account</th>
                <th className={`${th} text-right`} style={edge}>{MIX_BUCKET_LABELS[bucket]}</th>
                {bucket === 'new' ? null : <th className={`${th} text-right`} style={edge}>{priorLabel}</th>}
                <th className={`${th} text-right`} style={edge}>{periodLabel}</th>
                <th className={`${th} text-right`} style={edge}>Set up in QuickBooks</th>
                <th className={`${th} text-right`} style={edge}>First billed</th>
                <th className={`${th} text-left`} style={edge}>Why it is here</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const isOpen = expanded === row.customerId;
                const months = Object.entries(row.byMonth).filter(([, amount]) => Math.abs(amount) >= 0.005).sort(([a], [b]) => a.localeCompare(b));
                return (
                  <Fragment key={row.customerId}>
                    <tr>
                      <td className={td} style={edge}>
                        <button
                          type="button"
                          onClick={() => setExpanded(isOpen ? null : row.customerId)}
                          aria-expanded={isOpen}
                          className="flex items-start gap-1 text-left font-medium hover:underline"
                        >
                          {isOpen ? <ChevronDown size={12} className="mt-0.5 shrink-0" aria-hidden /> : <ChevronRight size={12} className="mt-0.5 shrink-0" aria-hidden />}
                          <span>{row.name}</span>
                        </button>
                        {row.possibleMatch ? (
                          <span className="ml-4 block text-[11px]" style={{ color: 'var(--status-serious)' }}>
                            Possible duplicate of {row.possibleMatch}
                          </span>
                        ) : null}
                      </td>
                      <td className={`${td} tnum text-right font-medium`} style={edge}>{money(row.amount)}</td>
                      {bucket === 'new' ? null : <td className={`${td} tnum text-right text-[var(--text-secondary)]`} style={edge}>{money(row.priorYear)}</td>}
                      <td className={`${td} tnum text-right text-[var(--text-secondary)]`} style={edge}>{money(row.revenue)}</td>
                      <td className={`${td} tnum whitespace-nowrap text-right text-[var(--text-secondary)]`} style={edge}>{setUpLabel(row) ?? 'Not read yet'}</td>
                      <td className={`${td} tnum whitespace-nowrap text-right text-[var(--text-secondary)]`} style={edge}>{row.firstMonth}</td>
                      <td className={`${td} max-w-[280px] text-[11.5px] text-[var(--text-secondary)]`} style={edge}>{row.reason}</td>
                    </tr>
                    {isOpen ? (
                      <tr>
                        <td colSpan={bucket === 'new' ? 6 : 7} className="border-b px-4 py-2.5 text-[11.5px]" style={{ borderColor: 'var(--border)', background: 'var(--surface-2)' }}>
                          <p className="text-[var(--text-secondary)]">
                            {months.length
                              ? <>Billed by month: {months.map(([month, amount]) => `${month} ${money(amount)}`).join(' · ')}</>
                              : `Nothing billed in ${periodLabel}.`}
                          </p>
                          {row.alsoIncludes.length ? (
                            <p className="mt-1 text-[var(--text-muted)]">Counted together (same account number or name): {row.alsoIncludes.join(' · ')}</p>
                          ) : null}
                        </td>
                      </tr>
                    ) : null}
                  </Fragment>
                );
              })}
            </tbody>
            <tfoot>
              <tr style={{ fontWeight: 600 }}>
                <td className="px-2.5 py-2">{q ? `${rows.length} of ${all.length} accounts` : `${rows.length} accounts`}</td>
                <td className="tnum px-2.5 py-2 text-right">{money(total)}</td>
                <td colSpan={bucket === 'new' ? 4 : 5} />
              </tr>
            </tfoot>
          </table>
        </div>
      )}
    </section>
  );
}
