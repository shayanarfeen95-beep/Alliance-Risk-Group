import { requirePage } from '@/lib/auth/access';
import type { Metadata } from 'next';
import Link from 'next/link';
import { BellRing, CircleAlert } from 'lucide-react';
import { getDb } from '@/lib/db/client';
import { loadDashboardContext, type SearchParams } from '@/lib/dashboards/context';
import { monthBounds } from '@/lib/semantic/periods';
import { formatNumber } from '@/lib/format';
import {
  AHEAD_OF_PACE,
  BEHIND_PACE,
  CONTRACT_MONTHS,
  FIRST_INVOICE_GRACE_DAYS,
  listCustomerOptions,
  loadAccountBilling,
  STATUS_LABEL,
} from '@/lib/billing/accounts';
import { lineOfBusinessFromParam, linesOfBusiness } from '@/lib/dashboards/leadership-scope';
import { LineOfBusinessPicker } from '@/components/dashboard/lob-picker';
import { can } from '@/lib/auth/scope';
import { loadOwnerAccounts } from '@/lib/billing/by-owner';
import { OwnerPicker } from '@/components/billing/owner-picker';
import { OwnerAccountsTable } from '@/components/billing/owner-accounts-table';
import { StatTile } from '@/components/dashboard/stat-tile';
import { Card, CardHeader, Unavailable } from '@/components/ui/primitives';
import { AccountBillingTable } from '@/components/billing/account-billing-table';

export const metadata: Metadata = { title: 'Account billing' };
export const dynamic = 'force-dynamic';

/**
 * Account billing — what each won account has billed, against what was booked.
 *
 * Westport: "determine which accounts have started billing in QuickBooks
 * compared to what is closed/won", with "live reporting of progress" against
 * what the account is expected to bill over its first twelve months, and alerts
 * to the account manager when one falls behind.
 */
function first(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export default async function AccountsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  await requirePage('accounts');
  const params = await searchParams;
  const context = await loadDashboardContext(params);
  const { session, range } = context;
  const lob = lineOfBusinessFromParam(first(params.lob), context.session.bundle.deals, null);
  const lobOptions = linesOfBusiness(context.session.bundle.deals.filter((deal) => deal.isClosedWon));

  if (!session.consolidatedAvailable) {
    return (
      <div className="space-y-6">
        <h1 className="text-[19px] font-semibold tracking-tight">Account billing</h1>
        <Unavailable
          reason="NOT_AVAILABLE_BY_DIVISION"
          detail="Billing by customer covers the whole company, so it is shown to people who can see ARG Total."
        />
      </div>
    );
  }

  const db = await getDb();
  const all = first(params.view) === 'all';
  const viewHref = (view: 'won' | 'all') => {
    const next = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) if (typeof value === 'string' && key !== 'view') next.set(key, value);
    if (view === 'all') next.set('view', 'all');
    return `/accounts?${next.toString()}`;
  };
  const tabs = (
    <nav className="flex flex-wrap gap-1 border-b" style={{ borderColor: 'var(--border)' }} aria-label="Account billing views">
      {(
        [
          ['won', 'Won accounts: booked vs billed'],
          ['all', 'All HubSpot accounts: what was billed'],
        ] as const
      ).map(([id, label]) => {
        const active = (id === 'all') === all;
        return (
          <Link
            key={id}
            href={viewHref(id)}
            aria-current={active ? 'page' : undefined}
            className="-mb-px border-b-2 px-3 py-2 text-[12.5px]"
            style={{
              borderColor: active ? 'var(--text-primary)' : 'transparent',
              color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
              fontWeight: active ? 600 : 400,
            }}
          >
            {label}
          </Link>
        );
      })}
    </nav>
  );

  if (all) {
    const canMatch = can(context.user, 'EDIT_MAPPINGS');
    const [accounts, customers] = await Promise.all([
      loadOwnerAccounts(db, session, {
        owners: context.ownerName ? [context.ownerName] : null,
        start: range.start,
        endExclusive: range.endExclusive,
        linesOfBusiness: lob ? [lob] : null,
      }),
      canMatch ? listCustomerOptions(db) : Promise.resolve([]),
    ]);
    const change = accounts.totals.billed - accounts.totals.billedPriorYear;
    return (
      <div className="space-y-6">
        <header>
          <h1 className="text-[19px] font-semibold tracking-tight">Account billing</h1>
          <p className="mt-1 max-w-3xl text-[12.5px] leading-relaxed text-[var(--text-secondary)]">
            Every HubSpot account and what QuickBooks billed it in the period. The deal stage does not matter: an account
            is a salesperson&rsquo;s when they own a deal on it, open, won or lost, or own the company in HubSpot.
          </p>
          <p className="mt-0.5 text-[12px] text-[var(--text-muted)]">
            {range.label} · {context.ownerName ?? 'every salesperson'} · {lob ? `Line of Business: ${lob}` : 'every line of business'}
          </p>
        </header>
        {tabs}
        <OwnerPicker owners={context.owners} selected={context.ownerName} />
        <LineOfBusinessPicker
          path="/accounts"
          params={params}
          options={linesOfBusiness(session.bundle.deals)}
          selected={lob}
          note="The Period at the top of the page sets which invoices are added up."
        />
        {accounts.unavailable ? <Unavailable reason="SOURCE_NOT_LOADED" detail={accounts.unavailable} /> : null}
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          <StatTile label="Accounts" value={accounts.totals.accounts} basis="HubSpot companies with a deal at any stage, or owned by the salesperson." />
          <StatTile
            label="Matched to QuickBooks"
            value={accounts.totals.matched}
            detail={`${accounts.totals.accounts - accounts.totals.matched} still to match`}
            basis="By a decision in Admin, then a shared domain, then the same name."
          />
          <StatTile
            label="Billed in the period"
            value={accounts.totals.billed}
            valueFormat="currency"
            detail={`${accounts.totals.billing} accounts billed`}
            basis="QuickBooks invoices less credit memos, excluding sales tax. Two HubSpot accounts on one QuickBooks customer count once."
          />
          <StatTile
            label="Same period last year"
            value={accounts.totals.billedPriorYear}
            valueFormat="currency"
            detail={
              accounts.priorYearPartial
                ? `Partial: invoices are held from ${accounts.invoicesFrom}`
                : `${change >= 0 ? '+' : ''}${formatNumber(change, 'currency')} since then`
            }
            basis="The same days a year earlier, for the same accounts."
          />
        </div>
        <Card>
          <CardHeader title="Billing by account" subtitle="Click an account for its deals, its billing by month, and to choose its QuickBooks customer" />
          <OwnerAccountsTable rows={accounts.rows} customers={customers} canMatch={canMatch} />
        </Card>
      </div>
    );
  }

  const model = await loadAccountBilling(db, session, {
    wonFrom: range.start,
    wonTo: range.endExclusive,
    lineOfBusiness: lob,
  });

  return (
    <div className="space-y-6">
      <header>
        <h1 className="text-[19px] font-semibold tracking-tight">Account billing</h1>
        <p className="mt-1 max-w-3xl text-[12.5px] leading-relaxed text-[var(--text-secondary)]">
          Every account closed won in HubSpot beside what QuickBooks has billed it since — whether it has started
          billing, and whether it is billing at the pace its deal implies. Live: billing is read as of today, from the
          last QuickBooks pull.
        </p>
        <p className="mt-0.5 text-[12px] text-[var(--text-muted)]">
          Deals won in {range.label} · {lob ? `Line of Business: ${lob}` : 'every line of business'} · as of {model.asOf}
        </p>
      </header>

      {tabs}

      <LineOfBusinessPicker
        path="/accounts"
        params={params}
        options={lobOptions}
        selected={lob}
        note="Change which deals are included with the Period at the top of the page."
      />

      {model.unavailable ? <Unavailable reason="SOURCE_NOT_LOADED" detail={model.unavailable} /> : null}

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-5">
        <StatTile
          label="Accounts won"
          value={model.totals.accounts}
          detail={`${model.totals.matched} matched to a QuickBooks customer`}
          basis="HubSpot companies with a deal closed won in the range."
        />
        <StatTile
          label="Booked"
          value={model.totals.booked}
          valueFormat="currency"
          basis="The won deals' amounts — taken as what each account is expected to bill over its first 12 months."
        />
        <StatTile
          label="Expected by now"
          value={model.totals.expectedToDate}
          valueFormat="currency"
          basis={`Each deal's amount spread evenly over ${CONTRACT_MONTHS} months from the day it went live, up to today.`}
        />
        <StatTile
          label="Billed since won"
          value={model.totals.billedSinceWon}
          valueFormat="currency"
          detail={`${model.totals.billing} of ${model.totals.accounts} accounts have billed`}
          basis="QuickBooks invoices less credit memos, excluding sales tax, dated on or after the win."
        />
        <StatTile
          label="Need attention"
          value={model.totals.needAttention}
          detail="Not billing, or behind pace"
          basis={`Not billing: live for more than ${FIRST_INVOICE_GRACE_DAYS} days with no invoice. Behind: under ${Math.round(BEHIND_PACE * 100)}% of the amount expected by now.`}
        />
      </div>

      {model.alerts.length > 0 ? (
        <Card>
          <CardHeader
            title="Alerts by account owner"
            subtitle="Accounts that have gone live but are not billing, or are billing behind pace — grouped by the person who owns the deal"
          />
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {model.alerts.map((group) => (
              <div
                key={group.owner}
                className="rounded-[var(--radius)] border p-3"
                style={{ borderColor: 'var(--border)', background: 'var(--surface-2)' }}
              >
                <p className="flex items-center gap-1.5 text-[12px] font-semibold">
                  <BellRing size={13} style={{ color: 'var(--status-warning)' }} aria-hidden />
                  {group.owner}
                  <span className="font-normal text-[var(--text-muted)]">
                    · {group.rows.length} account{group.rows.length === 1 ? '' : 's'}
                  </span>
                </p>
                <ul className="mt-1.5 space-y-1">
                  {group.rows.map((row) => (
                    <li key={row.key} className="text-[11.5px] leading-snug">
                      <span className="font-medium">{row.account}</span>{' '}
                      <span style={{ color: row.status === 'NOT_BILLING' ? 'var(--status-critical)' : 'var(--status-serious)' }}>
                        {STATUS_LABEL[row.status]}
                      </span>
                      <span className="block text-[10.5px] text-[var(--text-muted)]">{row.detail}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
          <p className="mt-3 text-[10.5px] leading-relaxed text-[var(--text-muted)]">
            The list updates on every QuickBooks and HubSpot pull. Sending it to each owner by email is the next step
            once an email sender is connected.
          </p>
        </Card>
      ) : null}

      <Card>
        <CardHeader
          title="Booked versus billed, by account"
          subtitle="Click an account for its deals, its billing month by month and how its QuickBooks customer was found"
        />
        <AccountBillingTable rows={model.rows} />
        <div
          className="mt-3 space-y-1 border-t pt-3 text-[10.5px] leading-relaxed text-[var(--text-muted)]"
          style={{ borderColor: 'var(--border)' }}
        >
          <p>
            <CircleAlert size={11} className="mr-1 inline" aria-hidden />
            <strong className="text-[var(--text-secondary)]">How the pace is set:</strong> a deal&rsquo;s amount is
            treated as what the account bills in its first {CONTRACT_MONTHS} months, evenly, from the day it went live —
            the day it entered a “Live” stage in HubSpot, or the close date when it has not. On pace is{' '}
            {Math.round(BEHIND_PACE * 100)}%–{Math.round(AHEAD_OF_PACE * 100)}% of the amount expected by now.
          </p>
          <p>
            <strong className="text-[var(--text-secondary)]">How accounts are matched to QuickBooks:</strong> a decision
            in{' '}
            <Link href="/admin?tab=accounts" className="underline underline-offset-2">
              Admin → Account matching
            </Link>{' '}
            first; otherwise the HubSpot company&rsquo;s domain against the customer&rsquo;s website or email, then the
            same name. Matches made by domain or name are counted and labelled so they can be confirmed; weaker
            similarities are only suggested.
          </p>
        </div>
      </Card>
    </div>
  );
}
