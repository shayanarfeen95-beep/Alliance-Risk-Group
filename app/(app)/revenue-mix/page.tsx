import { requirePage } from '@/lib/auth/access';
import type { Metadata } from 'next';
import Link from 'next/link';
import { Download } from 'lucide-react';
import { getDb } from '@/lib/db/client';
import { loadDashboardContext, type SearchParams } from '@/lib/dashboards/context';
import { monthsInRange } from '@/lib/dashboards/range';
import { formatMonthShort } from '@/lib/semantic/periods';
import { formatNumber } from '@/lib/format';
import { loadRevenueMix, sumLines, type MixCustomer, type MixLine, type RevenueMix } from '@/lib/billing/revenue-mix';
import { divisionGroups, groupLabel } from '@/lib/division-groups';
import { StatTile } from '@/components/dashboard/stat-tile';
import { ChartCard } from '@/components/charts/chart-card';
import { Card, CardHeader, DataTable, Td, Th, Unavailable } from '@/components/ui/primitives';

export const metadata: Metadata = { title: 'Revenue mix' };
export const dynamic = 'force-dynamic';

/**
 * The revenue picture by business line: existing revenue, existing growth and
 * new logos.
 *
 * Westport, December 2026: "show Net New (new logos) from Existing Revenue from
 * Existing Growth, showing essentially 3 tabs". From the 3 December checkpoint:
 * three stacked parts by business line — last year's revenue from existing
 * customers, the change from those customers, and genuinely new logos — on
 * calendar-year / year-to-date comparisons, with a monthly view, and a
 * customer-level spreadsheet Scott can reconcile to QuickBooks.
 */

const TABS = [
  { id: 'overview', label: 'Overview' },
  { id: 'existing', label: 'Existing revenue' },
  { id: 'growth', label: 'Existing growth' },
  { id: 'new', label: 'New logos' },
] as const;
type TabId = (typeof TABS)[number]['id'];

export default async function RevenueMixPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  await requirePage('revenue_mix');
  const params = await searchParams;
  const context = await loadDashboardContext(params);
  const { session, range, divisionCode } = context;
  const requested = typeof params.view === 'string' ? params.view : 'overview';
  const tab: TabId = (TABS.find((entry) => entry.id === requested)?.id ?? 'overview') as TabId;

  if (!session.consolidatedAvailable) {
    return (
      <div className="space-y-6">
        <h1 className="text-[19px] font-semibold tracking-tight">Revenue mix</h1>
        <Unavailable
          reason="NOT_AVAILABLE_BY_DIVISION"
          detail="Revenue by customer covers the whole company, so it is shown to people who can see ARG Total."
        />
      </div>
    );
  }

  const months = monthsInRange(range).filter((month) => month <= session.period.month);
  const mix = await loadRevenueMix(await getDb(), session, { months, divisionCode });
  const periodLabel =
    months.length === 0
      ? range.label
      : months.length === 1
        ? formatMonthShort(months[0]!)
        : `${formatMonthShort(months[0]!)} – ${formatMonthShort(months[months.length - 1]!)}`;
  const priorLabel =
    months.length === 0
      ? 'last year'
      : months.length === 1
        ? formatMonthShort(shift(months[0]!))
        : `${formatMonthShort(shift(months[0]!))} – ${formatMonthShort(shift(months[months.length - 1]!))}`;

  // Groups of business lines (e.g. Process Service = TP + LITS) as total rows.
  const groups = divisionCode === 'ARG_TOTAL'
    ? divisionGroups(session.bundle.config, mix.lines.map((line) => line.key))
        .map((group) => sumLines(`GROUP:${group.name}`, groupLabel(group), mix.lines.filter((line) => group.divisions.includes(line.key))))
    : [];

  // Every link keeps the page's period and division.
  const keep = new URLSearchParams();
  for (const name of ['range', 'from', 'to', 'month', 'division']) {
    const value = params[name];
    if (typeof value === 'string') keep.set(name, value);
  }
  const tabHref = (id: TabId) => {
    const next = new URLSearchParams(keep);
    if (id !== 'overview') next.set('view', id);
    return `/revenue-mix?${next.toString()}`;
  };
  const exportHref = `/api/export/revenue-mix?${new URLSearchParams({
    from: months[0]?.slice(0, 7) ?? '',
    to: months[months.length - 1]?.slice(0, 7) ?? '',
    division: divisionCode,
  }).toString()}`;

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-[19px] font-semibold tracking-tight">Revenue mix: existing revenue, growth and new logos</h1>
          <p className="mt-1 max-w-3xl text-[12.5px] leading-relaxed text-[var(--text-secondary)]">
            Each business line&rsquo;s revenue in three parts that add up to it: what existing customers billed in the same
            months last year, how much that changed (growth, net of customers billing less or stopping), and new logos —
            customers who had never billed ARG before. Calendar months against the same calendar months last year. From
            QuickBooks&rsquo; Income by Customer report, accrual basis, by class.
          </p>
          <p className="mt-0.5 text-[12px] text-[var(--text-muted)]">
            {periodLabel} vs {priorLabel} · {divisionCode === 'ARG_TOTAL' ? 'every business line' : mix.lines[0]?.label ?? divisionCode}
            {mix.historyFrom ? ` · customer history from ${formatMonthShort(mix.historyFrom as never)}` : ''}
          </p>
        </div>
        {!mix.unavailable ? (
          <a
            href={exportHref}
            className="inline-flex h-8 items-center gap-1.5 rounded-[var(--radius)] border px-3 text-[12px] font-medium"
            style={{ borderColor: 'var(--border-strong)', background: 'var(--surface-1)', color: 'var(--text-primary)' }}
            title="Every customer behind these figures, by business line and month, with how each was classified — for reconciling to QuickBooks"
          >
            <Download size={13} aria-hidden />
            Customer spreadsheet
          </a>
        ) : null}
      </header>

      {mix.unavailable ? <Unavailable reason="NO_DATA" detail={mix.unavailable} /> : null}

      {!mix.unavailable ? (
        <>
          <nav className="flex flex-wrap gap-1 border-b" style={{ borderColor: 'var(--border)' }} aria-label="Revenue mix views">
            {TABS.map((entry) => (
              <Link
                key={entry.id}
                href={tabHref(entry.id)}
                aria-current={tab === entry.id ? 'page' : undefined}
                className="-mb-px border-b-2 px-3 py-2 text-[12.5px]"
                style={{
                  borderColor: tab === entry.id ? 'var(--text-primary)' : 'transparent',
                  color: tab === entry.id ? 'var(--text-primary)' : 'var(--text-secondary)',
                  fontWeight: tab === entry.id ? 600 : 400,
                }}
              >
                {entry.label}
              </Link>
            ))}
          </nav>

          {mix.monthsOfHistory < 12 ? (
            <p
              className="rounded-[var(--radius)] px-3 py-2 text-[11.5px]"
              style={{ background: 'var(--status-serious-wash, var(--surface-2))', color: 'var(--text-secondary)' }}
            >
              Only {mix.monthsOfHistory} month{mix.monthsOfHistory === 1 ? '' : 's'} of customer history sit before this
              period, so a customer who last billed before {mix.historyFrom?.slice(0, 7)} counts as a new logo.
            </p>
          ) : null}

          <Tiles mix={mix} priorLabel={priorLabel} periodLabel={periodLabel} />

          {tab === 'overview' ? (
            <Overview mix={mix} groups={groups} periodLabel={periodLabel} priorLabel={priorLabel} divisionCode={divisionCode} />
          ) : null}
          {tab === 'existing' ? (
            <CustomerList
              title="Existing revenue — by customer"
              subtitle={`Customers who had billed ARG before ${periodLabel}: what each billed in ${priorLabel} (the base) and in ${periodLabel}.`}
              rows={mix.customers.filter((row) => row.kind !== 'new').sort((a, b) => b.priorYear - a.priorYear)}
              mode="existing"
            />
          ) : null}
          {tab === 'growth' ? (
            <GrowthTab mix={mix} periodLabel={periodLabel} priorLabel={priorLabel} />
          ) : null}
          {tab === 'new' ? (
            <CustomerList
              title="New logos — by customer"
              subtitle={`Customers whose first-ever QuickBooks income falls in ${periodLabel}. A customer is a QuickBooks account number: renamed or duplicate records under one number count once.`}
              rows={mix.customers.filter((row) => row.kind === 'new').sort((a, b) => b.revenue - a.revenue)}
              mode="new"
            />
          ) : null}
        </>
      ) : null}
    </div>
  );
}

function shift(month: string): string {
  return `${Number(month.slice(0, 4)) - 1}${month.slice(4)}`;
}

const money = (value: number) => formatNumber(value, 'currency');
const pct = (part: number, whole: number) => (whole ? `${Math.round((part / whole) * 100)}%` : '—');

function Tiles({ mix, priorLabel, periodLabel }: { mix: RevenueMix; priorLabel: string; periodLabel: string }) {
  const t = mix.total;
  return (
    <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
      <StatTile
        label="Revenue"
        value={t.total}
        valueFormat="currency"
        detail={`vs ${money(t.priorYearTotal)} in ${priorLabel}`}
        basis={`Income by customer, ${periodLabel}.`}
      />
      <StatTile
        label="Existing revenue (base)"
        value={t.existingBase}
        valueFormat="currency"
        detail={`What existing customers billed in ${priorLabel}`}
        basis="Customers who had billed ARG before the period: their revenue in the same months last year."
      />
      <StatTile
        label="Existing growth"
        value={t.existingGrowth}
        valueFormat="currency"
        detail={`+${money(t.existingIncrease)} up · −${money(t.existingDecline)} down · −${money(t.lostRevenue)} lost`}
        basis="Existing customers' revenue now less the base: customers billing more, net of those billing less or nothing."
      />
      <StatTile
        label="New logos (true net new)"
        value={t.netNew}
        valueFormat="currency"
        detail={`${pct(t.netNew, t.total)} of revenue · ${formatNumber(t.newCustomers, 'count')} customers`}
        basis="Customers that had never billed ARG, in any business line, before the period."
      />
    </div>
  );
}

function Overview({
  mix,
  groups,
  periodLabel,
  priorLabel,
  divisionCode,
}: {
  mix: RevenueMix;
  groups: MixLine[];
  periodLabel: string;
  priorLabel: string;
  divisionCode: string;
}) {
  const rows = [...mix.lines, ...groups, ...(divisionCode === 'ARG_TOTAL' ? [mix.total] : [])];
  return (
    <>
      <div className="grid gap-4 xl:grid-cols-2">
        <ChartCard
          title="By business line"
          subtitle={`${periodLabel}: existing revenue + existing growth + new logos = revenue`}
          series={[
            { id: 'base', label: 'Existing revenue (base)', color: 'var(--series-1)' },
            { id: 'growth', label: 'Existing growth', color: 'var(--series-2)' },
            { id: 'netNew', label: 'New logos', color: 'var(--series-3)' },
          ]}
          data={[...mix.lines, ...groups]
            .filter((line) => Math.abs(line.total) >= Math.abs(mix.total.total) * 0.01)
            .map((line) => ({ x: line.key, xLabel: line.label, base: line.existingBase, growth: line.existingGrowth, netNew: line.netNew }))}
          form="stackedBar"
          valueFormat="currency"
          height={300}
          definition="Existing revenue: what customers who had billed ARG before the period billed in the same months last year. Existing growth: what they bill now less that — net, so customers billing less or nothing pull it down (drawn below zero when negative). New logos: customers who had never billed ARG. A customer is a QuickBooks account number."
        />
        <ChartCard
          title="Month by month"
          subtitle={`${divisionCode === 'ARG_TOTAL' ? 'ARG Total' : mix.lines[0]?.label ?? ''} · each month against the same month last year`}
          series={[
            { id: 'base', label: 'Existing revenue (base)', color: 'var(--series-1)' },
            { id: 'growth', label: 'Existing growth', color: 'var(--series-2)' },
            { id: 'netNew', label: 'New logos', color: 'var(--series-3)' },
          ]}
          data={mix.byMonth.map((point) => ({
            x: point.month,
            xLabel: formatMonthShort(point.month as never),
            base: point.base,
            growth: point.growth,
            netNew: point.netNew,
          }))}
          form="stackedBar"
          valueFormat="currency"
          height={300}
          definition="Each month's revenue in the same three parts, against the same month last year; the months add up to the period."
        />
      </div>

      <Card>
        <CardHeader title="By business line" subtitle={`QuickBooks classes grouped into ARG's divisions · ${periodLabel} against ${priorLabel}`} />
        <DataTable>
          <thead>
            <tr>
              <Th align="left">Business line</Th>
              <Th title="Every customer's revenue in the same months last year">{priorLabel}</Th>
              <Th title="Existing customers' revenue in the same months last year">Existing revenue (base)</Th>
              <Th title="Existing customers' revenue now less the base — net">Existing growth</Th>
              <Th>New logos</Th>
              <Th>Revenue</Th>
              <Th>Growth %</Th>
              <Th title="Existing customers billing more than last year">↑ Billing more</Th>
              <Th title="Existing customers billing less than last year">↓ Billing less</Th>
              <Th title="Billed last year, nothing this period">✕ Lost</Th>
              <Th title="Existing customers new to this business line — part of 'billing more'">of which cross-sell</Th>
              <Th>Customers: existing · new · lost</Th>
            </tr>
          </thead>
          <tbody>
            {rows.map((line) => {
              const isGroup = line.key.startsWith('GROUP:');
              const isTotal = line.key === 'ARG_TOTAL';
              return (
                <tr key={line.key} style={isTotal || isGroup ? { fontWeight: 600, background: isGroup ? 'var(--surface-2)' : undefined } : undefined}>
                  <Td align="left" numeric={false}>
                    {line.label}
                    {!isGroup && line.classes.length ? (
                      <span className="block text-[10.5px] font-normal text-[var(--text-muted)]">QuickBooks: {line.classes.join(', ')}</span>
                    ) : null}
                  </Td>
                  <Td muted>{money(line.priorYearTotal)}</Td>
                  <Td>{money(line.existingBase)}</Td>
                  <Td>{money(line.existingGrowth)}</Td>
                  <Td>{money(line.netNew)}</Td>
                  <Td>{money(line.total)}</Td>
                  <Td muted>{line.priorYearTotal ? formatNumber((line.total - line.priorYearTotal) / Math.abs(line.priorYearTotal), 'percent') : '—'}</Td>
                  <Td muted>{money(line.existingIncrease)}</Td>
                  <Td muted>{money(-line.existingDecline)}</Td>
                  <Td muted>{money(-line.lostRevenue)}</Td>
                  <Td muted>{isTotal ? '—' : money(line.crossSell)}</Td>
                  <Td muted>
                    {Number.isNaN(line.existingCustomers)
                      ? '—'
                      : `${formatNumber(line.existingCustomers, 'count')} · ${formatNumber(line.newCustomers, 'count')} · ${formatNumber(line.lostCustomers, 'count')}`}
                  </Td>
                </tr>
              );
            })}
          </tbody>
        </DataTable>
        <p className="mt-2 text-[11px] leading-relaxed text-[var(--text-muted)]">
          Existing revenue + existing growth + new logos = revenue. Existing growth = billing more − billing less − lost.
          Shaded rows add business lines together (Admin → Class mapping → Division groups); they move nothing between
          lines. ARG Total nets each customer across its business lines, so work moving from one line to another is not
          growth. Business-line revenue here is income by customer; QuickBooks&rsquo; reimbursed fees are in it, as on
          the P&amp;L.
        </p>
      </Card>
    </>
  );
}

function GrowthTab({ mix, periodLabel, priorLabel }: { mix: RevenueMix; periodLabel: string; priorLabel: string }) {
  const existing = mix.customers.filter((row) => row.kind !== 'new');
  const up = existing.filter((row) => row.revenue - row.priorYear > 0.5).sort((a, b) => b.revenue - b.priorYear - (a.revenue - a.priorYear));
  const down = existing
    .filter((row) => row.revenue - row.priorYear < -0.5)
    .sort((a, b) => a.revenue - a.priorYear - (b.revenue - b.priorYear));
  const t = mix.total;
  return (
    <>
      <Card>
        <CardHeader title="Existing growth, worked out" subtitle={`${periodLabel} against ${priorLabel}, existing customers only`} />
        <DataTable>
          <tbody>
            <tr><Td align="left" numeric={false}>Existing revenue (base) — {priorLabel}</Td><Td>{money(t.existingBase)}</Td></tr>
            <tr><Td align="left" numeric={false}>+ Customers billing more ({up.filter((r) => r.kind === 'existing').length})</Td><Td>{money(t.existingIncrease)}</Td></tr>
            <tr><Td align="left" numeric={false}>− Customers billing less ({down.filter((r) => r.kind === 'existing').length})</Td><Td>{money(-t.existingDecline)}</Td></tr>
            <tr><Td align="left" numeric={false}>− Customers lost: billed then, nothing now ({formatNumber(t.lostCustomers, 'count')})</Td><Td>{money(-t.lostRevenue)}</Td></tr>
            <tr style={{ fontWeight: 600 }}><Td align="left" numeric={false}>= Existing growth (net)</Td><Td>{money(t.existingGrowth)}</Td></tr>
            <tr style={{ fontWeight: 600 }}><Td align="left" numeric={false}>Existing customers&rsquo; revenue — {periodLabel}</Td><Td>{money(t.existing)}</Td></tr>
          </tbody>
        </DataTable>
      </Card>
      <div className="grid gap-4 xl:grid-cols-2">
        <CustomerList title="Billing more than last year" subtitle="Largest increase first" rows={up} mode="growth" />
        <CustomerList title="Billing less than last year, or lost" subtitle="Largest decrease first" rows={down} mode="growth" />
      </div>
    </>
  );
}

function CustomerList({
  title,
  subtitle,
  rows,
  mode,
}: {
  title: string;
  subtitle: string;
  rows: MixCustomer[];
  mode: 'existing' | 'growth' | 'new';
}) {
  const total = rows.reduce((sum, row) => sum + row.revenue, 0);
  const prior = rows.reduce((sum, row) => sum + row.priorYear, 0);
  return (
    <Card>
      <CardHeader
        title={title}
        subtitle={`${subtitle} · ${formatNumber(rows.length, 'count')} rows · ${mode === 'new' ? money(total) : `${money(prior)} → ${money(total)}`}`}
      />
      {rows.length === 0 ? (
        <p className="text-[12px] text-[var(--text-muted)]">None in this period.</p>
      ) : (
        <DataTable maxHeight={560}>
          <thead>
            <tr>
              <Th align="left">Customer</Th>
              <Th align="left">Business line</Th>
              {mode === 'new' ? null : <Th>Same months last year</Th>}
              <Th>This period</Th>
              {mode === 'new' ? <Th>First billed</Th> : <Th>Change</Th>}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={`${row.customerId}-${row.lineKey}`}>
                <Td align="left" numeric={false}>
                  {row.name}
                  {row.kind === 'lost' ? <span className="ml-1 text-[10.5px] text-[var(--text-muted)]">(no revenue this period)</span> : null}
                  {row.alsoIncludes.length ? (
                    <span className="block text-[10.5px] text-[var(--text-muted)]">Same account number: {row.alsoIncludes.join(' · ')}</span>
                  ) : null}
                </Td>
                <Td align="left" numeric={false} muted>{row.line}</Td>
                {mode === 'new' ? null : <Td muted>{money(row.priorYear)}</Td>}
                <Td>{money(row.revenue)}</Td>
                {mode === 'new' ? <Td muted>{row.firstMonth}</Td> : <Td>{money(row.revenue - row.priorYear)}</Td>}
              </tr>
            ))}
          </tbody>
        </DataTable>
      )}
    </Card>
  );
}
