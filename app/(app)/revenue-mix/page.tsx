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
import { MixLineTable, type MixTableLine } from '@/components/billing/mix-line-table';
import { classificationOf, setUpLabel } from '@/lib/billing/mix-accounts';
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
    ? divisionGroups(session.bundle.config, mix.lines.map((line) => line.key)).map((group) => {
        const members = mix.lines.filter((line) => group.divisions.includes(line.key));
        return { line: sumLines(`GROUP:${group.name}`, groupLabel(group), members), lineKeys: members.map((line) => line.key) };
      })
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
            accounts set up in QuickBooks during the period that were not there before. Calendar months against the same calendar months last year. From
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
              period{mix.setUpDatesLoaded ? '. Older customers are recognised by the day they were set up in QuickBooks.' : `, so a customer who last billed before ${mix.historyFrom?.slice(0, 7)} counts as a new logo.`}
            </p>
          ) : null}

          <NewLogoNotes mix={mix} />

          <Tiles mix={mix} priorLabel={priorLabel} periodLabel={periodLabel} />

          {tab === 'overview' ? (
            <Overview mix={mix} groups={groups} periodLabel={periodLabel} priorLabel={priorLabel} divisionCode={divisionCode} />
          ) : null}
          {tab === 'existing' ? (
            <CustomerList
              title="Existing revenue — by customer"
              subtitle={`Customers already in QuickBooks before ${periodLabel}: what each billed in ${priorLabel} (the base) and in ${periodLabel}.`}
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
              subtitle={`Accounts set up in QuickBooks during ${periodLabel} that had never billed before it. Records with the same account number or the same name count as one account.`}
              rows={mix.customers.filter((row) => row.kind === 'new').sort((a, b) => b.revenue - a.revenue)}
              mode="new"
              from={months[0]!.slice(0, 7)}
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

/** What the reader needs to know about how new logos were decided, only when there is something to say. */
function NewLogoNotes({ mix }: { mix: RevenueMix }) {
  const earlier = mix.firstBilledSetUpEarlier;
  const doubles = mix.possibleDuplicates;
  const box = 'rounded-[var(--radius)] px-3 py-2 text-[12px] leading-relaxed';
  if (!mix.setUpDatesLoaded) {
    return (
      <p className={box} style={{ background: 'var(--status-warning-wash, var(--surface-2))', color: 'var(--text-primary)' }}>
        New logos are provisional. The day each customer was set up in QuickBooks has not been read yet, so a new logo is
        any customer billing for the first time. Pull QuickBooks &ldquo;Customers&rdquo; in{' '}
        <Link href="/admin?tab=data" className="underline underline-offset-2">Admin → Data &amp; pulls</Link> to apply the
        set-up date.
      </p>
    );
  }
  if (!earlier.customers && !doubles.customers) return null;
  return (
    <div className={box} style={{ background: 'var(--surface-2)', color: 'var(--text-secondary)' }}>
      {earlier.customers ? (
        <p>
          {formatNumber(earlier.customers, 'count')} customer{earlier.customers === 1 ? '' : 's'} ({money(earlier.revenue)})
          billed for the first time this period but {earlier.customers === 1 ? 'was' : 'were'} set up in QuickBooks before
          it, so they are existing growth, not new logos.
          {mix.importDays.length
            ? ` Accounts dated ${mix.importDays.join(' and ')} count as already there: QuickBooks was loaded with the existing customer list that day.`
            : ''}
        </p>
      ) : null}
      {doubles.customers ? (
        <p>
          {formatNumber(doubles.customers, 'count')} new logo{doubles.customers === 1 ? '' : 's'} ({money(doubles.revenue)})
          may be an older client under another name. They are marked in the New logos list; giving both records the same
          account number in QuickBooks, or ticking both for one account in Account billing, counts them as one.
        </p>
      ) : null}
    </div>
  );
}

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
        basis="Customers already in QuickBooks before the period: their revenue in the same months last year."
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
        basis="Accounts set up in QuickBooks inside the period, with no billing in any business line before it."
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
  groups: Array<{ line: MixLine; lineKeys: string[] }>;
  periodLabel: string;
  priorLabel: string;
  divisionCode: string;
}) {
  const asRow = (line: MixLine, lineKeys: string[] | null): MixTableLine => ({
    key: line.key,
    label: line.label,
    classes: line.classes,
    lineKeys,
    priorYearTotal: line.priorYearTotal,
    existingBase: line.existingBase,
    existingGrowth: line.existingGrowth,
    netNew: line.netNew,
    total: line.total,
    existingIncrease: line.existingIncrease,
    existingDecline: line.existingDecline,
    lostRevenue: line.lostRevenue,
    crossSell: line.crossSell,
    counts: Number.isNaN(line.existingCustomers)
      ? null
      : { existing: line.existingCustomers, new: line.newCustomers, lost: line.lostCustomers },
  });
  const rows = [
    ...mix.lines.map((line) => asRow(line, [line.key])),
    ...groups.map((group) => asRow(group.line, group.lineKeys)),
    ...(divisionCode === 'ARG_TOTAL' ? [asRow(mix.total, null)] : []),
  ];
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
          data={[...mix.lines, ...groups.map((group) => group.line)]
            .filter((line) => Math.abs(line.total) >= Math.abs(mix.total.total) * 0.01)
            .map((line) => ({ x: line.key, xLabel: line.label, base: line.existingBase, growth: line.existingGrowth, netNew: line.netNew }))}
          form="stackedBar"
          valueFormat="currency"
          height={300}
          definition="Existing revenue: what customers already in QuickBooks before the period billed in the same months last year. Existing growth: what they bill now less that — net, so customers billing less or nothing pull it down (drawn below zero when negative). New logos: accounts set up in QuickBooks inside the period. Records with the same account number or name are one customer."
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
        <MixLineTable
          lines={rows}
          customers={mix.customers}
          from={mix.months[0]!.slice(0, 7)}
          periodLabel={periodLabel}
          priorLabel={priorLabel}
        />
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
  from,
}: {
  title: string;
  subtitle: string;
  rows: MixCustomer[];
  mode: 'existing' | 'growth' | 'new';
  /** The period's first month, for the new-logo reason. */
  from?: string;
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
              {mode === 'new' ? <Th>Set up in QuickBooks</Th> : <Th>Change</Th>}
              {mode === 'new' ? <Th>First billed</Th> : null}
              {mode === 'new' ? <Th align="left">Why it is new</Th> : null}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={`${row.customerId}-${row.lineKey}`}>
                <Td align="left" numeric={false}>
                  {row.name}
                  {row.kind === 'lost' ? <span className="ml-1 text-[10.5px] text-[var(--text-muted)]">(no revenue this period)</span> : null}
                  {row.alsoIncludes.length ? (
                    <span className="block text-[10.5px] text-[var(--text-muted)]">Counted together: {row.alsoIncludes.join(' · ')}</span>
                  ) : null}
                  {row.possibleMatch ? (
                    <span className="block text-[11px]" style={{ color: 'var(--status-serious)' }}>Possible duplicate of {row.possibleMatch}</span>
                  ) : null}
                </Td>
                <Td align="left" numeric={false} muted>{row.line}</Td>
                {mode === 'new' ? null : <Td muted>{money(row.priorYear)}</Td>}
                <Td>{money(row.revenue)}</Td>
                {mode === 'new' ? <Td muted>{setUpLabel(row) ?? 'Not read yet'}</Td> : <Td>{money(row.revenue - row.priorYear)}</Td>}
                {mode === 'new' ? <Td muted>{row.firstMonth}</Td> : null}
                {mode === 'new' ? <Td align="left" numeric={false} muted>{classificationOf(row, from ?? '')}</Td> : null}
              </tr>
            ))}
          </tbody>
        </DataTable>
      )}
    </Card>
  );
}
