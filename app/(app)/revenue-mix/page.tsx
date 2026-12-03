import type { Metadata } from 'next';
import { getDb } from '@/lib/db/client';
import { loadDashboardContext, type SearchParams } from '@/lib/dashboards/context';
import { monthsInRange } from '@/lib/dashboards/range';
import { formatMonthShort } from '@/lib/semantic/periods';
import { formatNumber } from '@/lib/format';
import { loadRevenueMix, type MixCustomer } from '@/lib/billing/revenue-mix';
import { StatTile } from '@/components/dashboard/stat-tile';
import { ChartCard } from '@/components/charts/chart-card';
import { Card, CardHeader, DataTable, Td, Th, Unavailable } from '@/components/ui/primitives';

export const metadata: Metadata = { title: 'Revenue mix' };
export const dynamic = 'force-dynamic';

/**
 * The revenue picture by business line: existing base, growth from existing
 * customers, and new logos (true net new).
 *
 * Westport, November 2026: "Is there a way to be able to show (of the total
 * revenue) some type of visual indicator by business line to track net new vs.
 * existing client growth?" — for the 2027 budget.
 */
export default async function RevenueMixPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const context = await loadDashboardContext(await searchParams);
  const { session, range, divisionCode } = context;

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
  const pct = (part: number, whole: number) => (whole ? `${Math.round((part / whole) * 100)}%` : '—');

  const bridge = [
    { label: 'Same months last year', value: mix.total.priorYearTotal, kind: 'start' as const, note: 'Every customer’s revenue a year earlier' },
    { label: 'Lost customers', value: -mix.total.lostRevenue, kind: 'down' as const, note: `${formatNumber(mix.total.lostCustomers, 'count')} customers billed then, nothing now` },
    { label: 'Existing customers billing less', value: -mix.total.existingDecline, kind: 'down' as const, note: 'Shortfall against last year' },
    { label: 'Growth from existing customers', value: mix.total.existingGrowth, kind: 'up' as const, note: divisionCode === 'ARG_TOTAL' ? 'Above last year’s amount' : `Above last year’s amount · ${formatNumber(mix.total.crossSell, 'currency')} of it from customers new to this line (cross-sell)` },
    { label: 'New logos (true net new)', value: mix.total.netNew, kind: 'up' as const, note: `${formatNumber(mix.total.newCustomers, 'count')} customers never billed before` },
    { label: periodLabel, value: mix.total.total, kind: 'end' as const, note: 'This period' },
  ];
  const bridgeMax = Math.max(1, ...bridge.map((step) => Math.abs(step.value)));

  return (
    <div className="space-y-6">
      <header>
        <h1 className="text-[19px] font-semibold tracking-tight">Revenue mix: existing, growth and new logos</h1>
        <p className="mt-1 max-w-3xl text-[12.5px] leading-relaxed text-[var(--text-secondary)]">
          The whole revenue picture by business line: what existing customers billed up to last year&rsquo;s level,
          the growth from existing customers on top of that, and true net new: customers who had never billed ARG
          before. From QuickBooks&rsquo; Income by Customer report, accrual basis, by class.
        </p>
        <p className="mt-0.5 text-[12px] text-[var(--text-muted)]">
          {periodLabel} · {divisionCode === 'ARG_TOTAL' ? 'every business line' : mix.lines[0]?.label ?? divisionCode}
          {mix.historyFrom ? ` · customer history from ${formatMonthShort(mix.historyFrom as never)}` : ''}
        </p>
      </header>

      {mix.unavailable ? <Unavailable reason="NO_DATA" detail={mix.unavailable} /> : null}

      {!mix.unavailable ? (
        <>
          {mix.monthsOfHistory < 12 ? (
            <p
              className="rounded-[var(--radius)] px-3 py-2 text-[11.5px]"
              style={{ background: 'var(--status-serious-wash, var(--surface-2))', color: 'var(--text-secondary)' }}
            >
              Only {mix.monthsOfHistory} month{mix.monthsOfHistory === 1 ? '' : 's'} of customer history sit before this
              period, so a customer who last billed before {mix.historyFrom?.slice(0, 7)} counts as a new logo. Loading
              more QuickBooks history (Admin → Data & pulls, an earlier start month) sharpens the split.
            </p>
          ) : null}

          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <StatTile
              label="Revenue"
              value={mix.total.total}
              valueFormat="currency"
              detail={`vs ${formatNumber(mix.total.priorYearTotal, 'currency')} the same months last year`}
              basis={`Income by customer, ${periodLabel}.`}
            />
            <StatTile
              label="Existing customers (base)"
              value={mix.total.existingBase}
              valueFormat="currency"
              detail={`${pct(mix.total.existingBase, mix.total.total)} of revenue · ${formatNumber(mix.total.existingCustomers, 'count')} customers`}
              basis="What existing customers billed, up to what they billed in the same months last year."
            />
            <StatTile
              label="Growth from existing customers"
              value={mix.total.existingGrowth}
              valueFormat="currency"
              detail={`${pct(mix.total.existingGrowth, mix.total.total)} of revenue`}
              basis="What existing customers billed above last year’s amount, including existing customers starting in a new business line."
            />
            <StatTile
              label="New logos (true net new)"
              value={mix.total.netNew}
              valueFormat="currency"
              detail={`${pct(mix.total.netNew, mix.total.total)} of revenue · ${formatNumber(mix.total.newCustomers, 'count')} customers`}
              basis="Customers that had never billed ARG in any business line before the period."
            />
          </div>

          <div className="grid gap-4 xl:grid-cols-2">
            <Card>
              <CardHeader
                title="Revenue bridge"
                subtitle={`Same months last year → ${periodLabel}${divisionCode === 'ARG_TOTAL' ? '' : ` · ${mix.lines[0]?.label ?? ''}`}`}
              />
              <ul className="space-y-2">
                {bridge.map((step) => {
                  const color =
                    step.kind === 'up' ? 'var(--status-good)' : step.kind === 'down' ? 'var(--status-critical)' : 'var(--series-1)';
                  return (
                    <li key={step.label} className="grid grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)_auto] items-center gap-3 text-[12px]">
                      <span>
                        <span className={step.kind === 'start' || step.kind === 'end' ? 'font-semibold' : ''}>{step.label}</span>
                        <span className="block text-[10.5px] text-[var(--text-muted)]">{step.note}</span>
                      </span>
                      <span className="h-3 rounded-[3px]" style={{ background: 'var(--surface-2)' }}>
                        <span
                          className="block h-3 rounded-[3px]"
                          style={{ width: `${Math.max(1, (Math.abs(step.value) / bridgeMax) * 100)}%`, background: color }}
                        />
                      </span>
                      <span className="text-right font-medium tabular-nums" style={{ color: step.kind === 'start' || step.kind === 'end' ? undefined : color }}>
                        {step.kind === 'up' ? '+' : ''}
                        {formatNumber(step.value, 'currency')}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </Card>
            <ChartCard
              title="By business line: base, growth and new logos"
              subtitle={periodLabel}
              series={[
                { id: 'base', label: 'Existing customers (base)', color: 'var(--series-1)' },
                { id: 'growth', label: 'Growth from existing', color: 'var(--series-2)' },
                { id: 'netNew', label: 'New logos', color: 'var(--series-3)' },
              ]}
              data={mix.lines
                // A sliver (e.g. a small credit on no class) stays in the table, not the chart's scale.
                .filter((line) => Math.abs(line.total) >= Math.abs(mix.total.total) * 0.01)
                .map((line) => ({ x: line.key, xLabel: line.label, base: line.existingBase, growth: line.existingGrowth, netNew: line.netNew }))}
              form="stackedBar"
              valueFormat="currency"
              height={280}
              definition="A customer is a QuickBooks account number (renamed or duplicate records under one number count once). New logo: never billed ARG before the period. Base: existing customers up to last year's amount for the same months. Growth: above it, including an existing customer starting in a new line."
            />
          </div>

          <ChartCard
            title="Month by month"
            subtitle={`${divisionCode === 'ARG_TOTAL' ? 'ARG Total' : mix.lines[0]?.label ?? ''} · existing customers vs new logos`}
            series={[
              { id: 'existing', label: 'Existing customers', color: 'var(--series-1)' },
              { id: 'netNew', label: 'New logos', color: 'var(--series-3)' },
            ]}
            data={mix.byMonth.map((point) => ({
              x: point.month,
              xLabel: formatMonthShort(point.month as never),
              existing: point.existing,
              netNew: point.netNew,
            }))}
            form="stackedBar"
            valueFormat="currency"
            height={260}
            definition="New logo: the customer had never billed ARG, in any business line, before the period."
          />

          <Card>
            <CardHeader title="By business line" subtitle="QuickBooks classes grouped into ARG's divisions · against the same months last year" />
            <DataTable>
              <thead>
                <tr>
                  <Th align="left">Business line</Th>
                  <Th>Same months last year</Th>
                  <Th>Revenue</Th>
                  <Th>Existing (base)</Th>
                  <Th title="Existing customers above last year's amount">Growth from existing</Th>
                  <Th title="Of the growth: existing ARG customers new to this business line">of which cross-sell</Th>
                  <Th>New logos</Th>
                  <Th>% new logos</Th>
                  <Th title="Existing customers billing less than last year, plus customers with no revenue in the period">Lower / lost</Th>
                  <Th>Customers: existing · new · lost</Th>
                </tr>
              </thead>
              <tbody>
                {[...mix.lines, ...(divisionCode === 'ARG_TOTAL' ? [mix.total] : [])].map((line) => (
                  <tr key={line.key} style={line.key === 'ARG_TOTAL' ? { fontWeight: 600 } : undefined}>
                    <Td align="left" numeric={false}>
                      {line.label}
                      {line.classes.length ? (
                        <span className="block text-[10.5px] font-normal text-[var(--text-muted)]">
                          QuickBooks: {line.classes.join(', ')}
                        </span>
                      ) : null}
                    </Td>
                    <Td muted>{formatNumber(line.priorYearTotal, 'currency')}</Td>
                    <Td>{formatNumber(line.total, 'currency')}</Td>
                    <Td>{formatNumber(line.existingBase, 'currency')}</Td>
                    <Td>{formatNumber(line.existingGrowth, 'currency')}</Td>
                    <Td muted>{line.key === 'ARG_TOTAL' ? '—' : formatNumber(line.crossSell, 'currency')}</Td>
                    <Td>{formatNumber(line.netNew, 'currency')}</Td>
                    <Td muted>{pct(line.netNew, line.total)}</Td>
                    <Td muted>{formatNumber(-(line.existingDecline + line.lostRevenue), 'currency')}</Td>
                    <Td muted>
                      {formatNumber(line.existingCustomers, 'count')} · {formatNumber(line.newCustomers, 'count')} ·{' '}
                      {formatNumber(line.lostCustomers, 'count')}
                    </Td>
                  </tr>
                ))}
              </tbody>
            </DataTable>
            <p className="mt-2 text-[11px] text-[var(--text-muted)]">
              Same months last year − lower / lost + growth + new logos = revenue. ARG Total nets each customer across
              its business lines, so a customer moving work from one line to another is not counted as growth.
            </p>
          </Card>

          <div className="grid gap-4 xl:grid-cols-2">
            <CustomerTable title="New logos (true net new)" subtitle={`Never billed ARG before ${periodLabel}`} rows={mix.topNew} showFirst />
            <CustomerTable
              title="Existing customers growing most"
              subtitle="Against the same months last year"
              rows={mix.topGrowth}
            />
          </div>
          {mix.topDecline.length ? (
            <CustomerTable
              title="Existing customers billing less than last year, or lost"
              subtitle="Against the same months last year"
              rows={mix.topDecline}
            />
          ) : null}
        </>
      ) : null}
    </div>
  );
}

function CustomerTable({
  title,
  subtitle,
  rows,
  showFirst,
}: {
  title: string;
  subtitle: string;
  rows: MixCustomer[];
  showFirst?: boolean;
}) {
  return (
    <Card>
      <CardHeader title={title} subtitle={subtitle} />
      {rows.length === 0 ? (
        <p className="text-[12px] text-[var(--text-muted)]">None in this period.</p>
      ) : (
        <DataTable maxHeight={420}>
          <thead>
            <tr>
              <Th align="left">Customer</Th>
              <Th align="left">Business line</Th>
              <Th>Revenue</Th>
              <Th>{showFirst ? 'First billed' : 'Same months last year'}</Th>
              {showFirst ? null : <Th>Change</Th>}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={`${row.customerId}-${row.line}`}>
                <Td align="left" numeric={false}>
                  {row.name}
                  {row.kind === 'lost' ? <span className="ml-1 text-[10.5px] text-[var(--text-muted)]">(no revenue this period)</span> : null}
                  {row.alsoIncludes.length ? (
                    <span className="block text-[10.5px] text-[var(--text-muted)]">
                      Same account number: {row.alsoIncludes.join(' · ')}
                    </span>
                  ) : null}
                </Td>
                <Td align="left" numeric={false} muted>{row.line}</Td>
                <Td>{formatNumber(row.revenue, 'currency')}</Td>
                <Td muted>{showFirst ? row.firstMonth : formatNumber(row.priorYear, 'currency')}</Td>
                {showFirst ? null : <Td>{formatNumber(row.revenue - row.priorYear, 'currency')}</Td>}
              </tr>
            ))}
          </tbody>
        </DataTable>
      )}
    </Card>
  );
}
