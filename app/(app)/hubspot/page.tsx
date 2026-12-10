import { requirePage } from '@/lib/auth/access';
import { seesFinancials } from '@/lib/auth/pages';
import type { Metadata } from 'next';
import { loadDashboardContext, type SearchParams } from '@/lib/dashboards/context';
import { loadHubspotDashboard } from '@/lib/dashboards/hubspot';
import { loadEosPanel } from '@/lib/dashboards/hubspot-eos';
import { loadLeadership2026 } from '@/lib/dashboards/leadership-2026';
import { loadBookedVsActual, type NewBusinessFilter } from '@/lib/dashboards/booked-vs-actual';
import {
  scopeLeadership,
  linesOfBusiness,
  lineOfBusinessFromParam,
  LEADERSHIP_SCOPE,
} from '@/lib/dashboards/leadership-scope';
import { LineOfBusinessPicker } from '@/components/dashboard/lob-picker';
import { companyNames, stageHistoryIndex, toDealBillingIndex, toDealRow } from '@/lib/dashboards/deal-rows';
import { loadAccountBilling } from '@/lib/billing/accounts';
import { getDb } from '@/lib/db/client';
import { DealDrillProvider, DealLink } from '@/components/charts/deal-drill';
import { buildDivisionColorMap } from '@/lib/charts/colors';
import { formatMonth } from '@/lib/semantic/periods';
import { formatNumber } from '@/lib/format';
import { KpiTile } from '@/components/dashboard/kpi-tile';
import { ChartCard } from '@/components/charts/chart-card';
import {
  Card,
  CardHeader,
  DataTable,
  EmptyState,
  Td,
  Th,
  Unavailable,
} from '@/components/ui/primitives';
import { OwnerFilter } from '@/components/dashboard/owner-filter';
import { EosPanel } from '@/components/dashboard/eos-panel';
import { Leadership2026Panel } from '@/components/dashboard/leadership-2026-panel';
import { BookedVsActualPanel } from '@/components/dashboard/booked-vs-actual-panel';
import { SectionTitle } from '@/components/ui/primitives';

export const metadata: Metadata = { title: 'HubSpot Leadership' };
export const dynamic = 'force-dynamic';

/**
 * HubSpot Leadership Dashboard 2026.
 *
 * Laid out the way HubSpot lays out a pipeline review — funnel, board,
 * leaderboard, sources — because that is the shape ARG's sales leadership
 * already reads without being taught. The figures are this system's figures:
 * every tile resolves through the semantic layer, so this page and the Sales
 * page cannot disagree about what was booked.
 */
function first(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export default async function HubspotPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const viewer = await requirePage('hubspot');
  const resolvedParams = await searchParams;
  const context = await loadDashboardContext(resolvedParams);
  const { session, divisionCode, range, owners, ownerName } = context;
  const colors = buildDivisionColorMap(session.bundle.divisions);

  // Westport: everything on this page is the background screening business —
  // Line of Business is Background Checks, in the Sales Pipeline. Narrowed once
  // here; every panel below reads the narrowed deals.
  // Another HubSpot Line of Business can be chosen (?lob=), named as HubSpot names it.
  const lobOptions = linesOfBusiness(session.bundle.deals);
  const chosenLob = lineOfBusinessFromParam(first(resolvedParams.lob), session.bundle.deals, LEADERSHIP_SCOPE.lineOfBusiness);
  const scope = scopeLeadership(session, chosenLob);
  const model = loadHubspotDashboard(scope, divisionCode, colors, { range, ownerName, pipeline: null });
  const eos = loadEosPanel(scope.session, divisionCode, { range, ownerName, pipeline: null });
  const leadership = loadLeadership2026(scope);
  const newBusiness = (first(resolvedParams.newBusiness) ?? 'all') as NewBusinessFilter;

  // Background Checks deals billed as the division that does background
  // screening, so booked and billed describe the same business.
  const screening =
    scope.lineOfBusiness && /background/i.test(scope.lineOfBusiness)
      ? session.bundle.divisions.find((division) => /background/i.test(division.lineOfBusiness))
      : undefined;
  const bookedVsActual = loadBookedVsActual(scope.session, divisionCode, {
    newBusiness,
    bookedLabel: scope.narrowedByLineOfBusiness
      ? `${scope.lineOfBusiness} deals`
      : 'deals of every line of business',
    billed:
      screening && scope.narrowedByLineOfBusiness
        ? { codes: [screening.divisionCode], label: screening.divisionName }
        : undefined,
  });

  // The deals any chart can list, sent once for the whole page.
  const referenced = new Set<string>([
    ...eos.closed.dealIds,
    ...eos.pipelineAdded.dealIds,
    ...[
      leadership.dealsCreatedByMonth,
      leadership.pipelineAddedByMonth,
      leadership.pipelineLessLostByMonth,
      leadership.closedWonByMonth,
      leadership.closedLostByMonth,
      leadership.avgDealSizeByMonth,
      leadership.avgDealSizeIcpByMonth,
      leadership.complianceReviewsByMonth,
      leadership.proposalsThisYear,
    ].flatMap((series) => Object.values(series.drill).flat()),
    ...Object.values(leadership.dealsWonBySource.idsBySource).flat(),
    ...Object.values(leadership.complianceReviewsBySource.idsBySource).flat(),
    // The board's cards open their deal too.
    ...model.board.flatMap((column) => column.cards.map((card) => card.dealId)),
  ]);
  const company = companyNames(session.bundle.companies);
  const history = stageHistoryIndex(scope.session.bundle.stageEntries, scope.stageLabel);
  const drillDeals = scope.deals
    .filter((deal) => referenced.has(deal.dealId))
    .map((deal) => toDealRow(deal, scope.stageLabel, company, history));

  // What QuickBooks billed the account behind each won deal, for the Billed
  // column beside Amount. Every won deal on the page, through the same
  // comparison as the Account billing page; invoices from January of last
  // year, the first QuickBooks billing pull's horizon.
  const billingHorizon = new Date(Date.UTC(new Date().getUTCFullYear() - 1, 0, 1));
  // QuickBooks billing only for those who may see QuickBooks figures; without
  // it the Billed column and the deal panel's billing are simply not drawn.
  const billing = !seesFinancials(viewer)
    ? null
    : await loadAccountBilling(await getDb(), scope.session, {
    wonFrom: new Date(Date.UTC(2000, 0, 1)),
    wonTo: new Date(Date.now() + 24 * 60 * 60 * 1000),
    billingFrom: billingHorizon,
  })
    .then((model) => toDealBillingIndex(model, billingHorizon.toISOString().slice(0, 10)))
    .catch((error: unknown) => {
      // The lists still render without the column; the failure is not hidden.
      console.error('Billing for the deal lists could not be read', error);
      return null;
    });

  return (
    <DealDrillProvider deals={drillDeals} billing={billing}>
    <div className="space-y-6">
      <header>
        <h1 className="text-[19px] font-semibold tracking-tight">HubSpot Leadership</h1>
        <p className="mt-1 max-w-2xl text-[12.5px] leading-relaxed text-[var(--text-secondary)]">
          The monthly leadership review — deals whose Line of Business is{' '}
          {scope.lineOfBusiness ?? 'any'}, in the {LEADERSHIP_SCOPE.pipeline}. Background Checks is
          Westport&rsquo;s default; choose another line below. Every chart states what it counts, in
          Westport&rsquo;s definitions, and lists its deals when you click a bar.
        </p>
        <p className="mt-0.5 text-[12px] text-[var(--text-muted)]">
          {scope.label} · {formatMonth(session.period.month)} · deals scoped to{' '}
          {model.scope.rangeLabel} · sourced from HubSpot
        </p>
      </header>

      <LineOfBusinessPicker
        path="/hubspot"
        params={resolvedParams}
        options={lobOptions}
        selected={scope.lineOfBusiness}
        note="Every panel below follows it."
      />

      {/* The filter strip. Every panel below obeys all of it — a filter that
          applies to some cards and not others is worse than no filter.

          Each control hides itself when it has nothing to choose between, so a
          portal with one pipeline and one salesperson shows a count and no
          dropdowns rather than two controls that do nothing. */}
      <div
        className="flex flex-wrap items-center gap-3 rounded-[var(--radius)] border px-3 py-2"
        style={{ borderColor: 'var(--border)', background: 'var(--surface-1)' }}
      >
        <span
          className="rounded-[4px] border px-2 py-0.5 text-[11px] font-medium"
          style={{ borderColor: 'var(--border)', background: 'var(--surface-2)' }}
          title="Set by Westport for this dashboard: Line of Business and pipeline"
        >
          {scope.label}
        </span>
        <OwnerFilter owners={owners} selected={ownerName} />
        <p className="text-[11px] text-[var(--text-muted)]">
          {formatNumber(scope.deals.length, 'count')} of {formatNumber(scope.totalDeals, 'count')}{' '}
          HubSpot deals · {formatNumber(model.scope.dealsInScope, 'count')} in the date range
          {ownerName ? ` · ${ownerName}` : ''}
        </p>
      </div>

      {model.noData ? (
        <EmptyState
          title="No HubSpot deals have loaded yet"
          detail="Connect HubSpot in Admin → Source connections and run a sync. Until then this page has nothing to show, which is different from a pipeline of zero."
        />
      ) : null}

      {model.unavailable ? <Unavailable reason="NOT_AVAILABLE_BY_DIVISION" detail={model.unavailable} /> : null}

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
        {model.tiles.map((tile) => (
          <KpiTile key={tile.name} {...tile} />
        ))}
      </div>

      <section className="space-y-3">
        <SectionTitle hint="Counted over the selected date range, not the reporting month">
          Leadership review
        </SectionTitle>
        <EosPanel model={eos} rangeLabel={model.scope.rangeLabel} />
      </section>

      <section className="space-y-3">
        <SectionTitle hint="Sold in HubSpot against billed in QuickBooks, year to date">
          Booked versus billed
        </SectionTitle>
        <BookedVsActualPanel
          model={bookedVsActual}
          basePath="/hubspot"
          searchParams={Object.fromEntries(
            Object.entries(resolvedParams).map(([k, v]) => [k, first(v)]),
          )}
        />
      </section>

      <section className="space-y-3">
        <SectionTitle hint="Trailing twelve months, counted from stage history where it matters">
          Leadership 2026
        </SectionTitle>
        <Leadership2026Panel model={leadership} />
      </section>

      <section className="space-y-3">
        <SectionTitle hint="Where every deal stands, and how it got there">
          Pipeline detail
        </SectionTitle>
      </section>

      <div className="grid gap-4 xl:grid-cols-2">
        <Card>
          <CardHeader
            title="Deal funnel"
            subtitle="Deals that reached each stage, with the conversion from the stage above"
          />
          {model.funnelUnavailable ? (
            <Unavailable reason="NO_STAGE_HISTORY" detail={model.funnelUnavailable} />
          ) : model.funnel.length === 0 ? (
            <p className="text-[12px] text-[var(--text-muted)]">No deals in the current filters.</p>
          ) : (
            <ul className="space-y-2">
              {model.funnel.map((stage) => (
                <li key={stage.stage}>
                  <div className="flex items-baseline justify-between gap-3 text-[12px]">
                    <span className="font-medium">{stage.label}</span>
                    <span className="text-[var(--text-secondary)]">
                      {formatNumber(stage.count, 'count')} · {formatNumber(stage.value, 'currency')}
                    </span>
                  </div>
                  <div
                    className="mt-1 h-2 w-full overflow-hidden rounded-full"
                    style={{ background: 'var(--surface-2)' }}
                  >
                    <div
                      className="h-full rounded-full"
                      style={{
                        width: `${Math.max(1, Math.min(100, stage.ofTotalPct ?? 0))}%`,
                        background: 'var(--series-1)',
                      }}
                    />
                  </div>
                  {stage.fromPreviousPct !== null && (
                    <p className="mt-0.5 text-[10.5px] text-[var(--text-muted)]">
                      {stage.fromPreviousPct <= 100
                        ? `${stage.fromPreviousPct.toFixed(0)}% of the stage above`
                        : 'More than the stage above — some deals skip it'}
                    </p>
                  )}
                </li>
              ))}
            </ul>
          )}
          <p className="mt-3 text-[10.5px] leading-relaxed text-[var(--text-muted)]">
            Counted from stage history — deals that <em>entered</em> each stage, not deals sitting
            in it now. A funnel built from current stage shows more deals in Closed Won than in
            Proposal Sent, because a won deal is only in one stage today. Closed-lost is excluded
            here and shown on the board.
          </p>
        </Card>

        <ChartCard
          title="Bookings and open pipeline"
          subtitle="Month by month for the last twelve months — the pipeline itself has no create-date limit"
          series={model.bookingsTrendSeries}
          data={model.bookingsTrend}
          form="line"
          valueFormat="currency"
          height={260}
          note="Open pipeline is the Pipeline Value tile at each month's end: deals in Qualified Discovery, Proposal, Solution Alignment, Contracting or Compliance Review, whenever they were created. A past month uses the stage each deal was in then; this month, the stage today."
        />
      </div>

      <Card>
        <CardHeader
          title="Pipeline board"
          subtitle="Where each deal stands now — one column per stage, largest first"
        />
        {model.board.length === 0 ? (
          <p className="text-[12px] text-[var(--text-muted)]">No deals in the current filters.</p>
        ) : (
          <div className="-mx-1 flex gap-3 overflow-x-auto px-1 pb-2">
            {model.board.map((column) => (
              <div
                key={column.stage}
                className="flex w-[230px] shrink-0 flex-col rounded-[var(--radius)] border"
                style={{ borderColor: 'var(--border)', background: 'var(--surface-2)' }}
              >
                <div className="border-b px-2.5 py-2" style={{ borderColor: 'var(--border)' }}>
                  <p className="text-[11.5px] font-semibold">{column.label}</p>
                  <p className="text-[10.5px] text-[var(--text-muted)]">
                    {formatNumber(column.count, 'count')} · {formatNumber(column.value, 'currency')}
                  </p>
                </div>
                <ul className="space-y-1.5 p-2">
                  {column.cards.map((card) => (
                    <li
                      key={card.dealId}
                      className="rounded-[5px] border px-2 py-1.5"
                      style={{ borderColor: 'var(--border)', background: 'var(--surface-1)' }}
                    >
                      <p className="truncate text-[11.5px] font-medium" title={card.dealName}>
                        <DealLink dealId={card.dealId}>{card.dealName}</DealLink>
                      </p>
                      <p className="text-[11px] text-[var(--text-secondary)]">
                        {formatNumber(card.amount, 'currency')}
                      </p>
                      <p className="mt-0.5 text-[10px] text-[var(--text-muted)]">
                        {card.owner}
                        {card.ageDays !== null ? ` · ${card.ageDays}d old` : ''}
                        {card.closedate ? ` · closes ${card.closedate}` : ''}
                      </p>
                    </li>
                  ))}
                  {column.hidden > 0 && (
                    <li className="px-1 text-[10.5px] text-[var(--text-muted)]">
                      and {formatNumber(column.hidden, 'count')} more
                    </li>
                  )}
                  {column.cards.length === 0 && (
                    <li className="px-1 text-[10.5px] text-[var(--text-muted)]">Empty</li>
                  )}
                </ul>
              </div>
            ))}
          </div>
        )}
      </Card>

      <div className="grid gap-4 xl:grid-cols-2">
        <Card>
          <CardHeader
            title="Owner leaderboard"
            subtitle="Won, lost and open, for the selected range"
          />
          {model.owners.length === 0 ? (
            <p className="text-[12px] text-[var(--text-muted)]">No deals in the current filters.</p>
          ) : (
            <DataTable>
              <thead>
                <tr>
                  <Th align="left">Owner</Th>
                  <Th>Won</Th>
                  <Th>Won value</Th>
                  <Th>Win rate</Th>
                  <Th>Open</Th>
                  <Th>Open value</Th>
                </tr>
              </thead>
              <tbody>
                {model.owners.map((owner) => (
                  <tr key={owner.owner}>
                    <Td align="left" numeric={false}>
                      {owner.owner}
                    </Td>
                    <Td>{formatNumber(owner.won, 'count')}</Td>
                    <Td>{formatNumber(owner.wonValue, 'currency')}</Td>
                    <Td>
                      {owner.winRate === null ? '—' : `${owner.winRate.toFixed(0)}%`}
                    </Td>
                    <Td>{formatNumber(owner.open, 'count')}</Td>
                    <Td>{formatNumber(owner.openValue, 'currency')}</Td>
                  </tr>
                ))}
              </tbody>
            </DataTable>
          )}
          <p className="mt-3 text-[10.5px] leading-relaxed text-[var(--text-muted)]">
            Win rate is won ÷ deals <strong>closed</strong> in the range — the same denominator as
            the Booking Rate tile, so the two cannot tell different stories.
          </p>
        </Card>

        <Card>
          <CardHeader
            title="Leads by original source"
            subtitle="Contacts by the date they became a lead"
          />
          {model.sources.length === 0 ? (
            <p className="text-[12px] text-[var(--text-muted)]">
              No contacts became leads in this range.
            </p>
          ) : (
            <DataTable>
              <thead>
                <tr>
                  <Th align="left">Source</Th>
                  <Th>Leads</Th>
                  <Th>Became customers</Th>
                  <Th>Conversion</Th>
                </tr>
              </thead>
              <tbody>
                {model.sources.map((source) => (
                  <tr key={source.source}>
                    <Td align="left" numeric={false}>
                      {source.source}
                    </Td>
                    <Td>{formatNumber(source.leads, 'count')}</Td>
                    <Td>{formatNumber(source.customers, 'count')}</Td>
                    <Td>
                      {source.conversionPct === null ? '—' : `${source.conversionPct.toFixed(0)}%`}
                    </Td>
                  </tr>
                ))}
              </tbody>
            </DataTable>
          )}
          <p className="mt-3 text-[10.5px] leading-relaxed text-[var(--text-muted)]">
            Counted by the date a contact <em>became a lead</em>, not the date the record was
            created. The two differ on every imported contact.
          </p>
        </Card>
      </div>
    </div>
    </DealDrillProvider>
  );
}
