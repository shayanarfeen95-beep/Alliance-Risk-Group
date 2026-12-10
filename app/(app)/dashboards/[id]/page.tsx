import { requirePage } from '@/lib/auth/access';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { ArrowLeft, Copy, Pencil, Sparkles, Trash2 } from 'lucide-react';
import { getDb } from '@/lib/db/client';
import { seesFinancials } from '@/lib/auth/pages';
import { loadDashboardContext, type SearchParams } from '@/lib/dashboards/context';
import { monthsInRange } from '@/lib/dashboards/range';
import { KPI_REGISTRY } from '@/lib/semantic/registry';
import { canEditDashboard, getDashboard } from '@/lib/dashboards/custom/store';
import { runDashboard, type RenderedWidget } from '@/lib/dashboards/custom/engine';
import { DEAL_STATUS_LABELS, DEAL_STATUSES, type DashboardFilters } from '@/lib/dashboards/custom/spec';
import { companyNames, toDealRow } from '@/lib/dashboards/deal-rows';
import { ChartCard } from '@/components/charts/chart-card';
import { DealDrillProvider, DealList } from '@/components/charts/deal-drill';
import { Card, CardHeader, DataTable, Td, Th, Unavailable } from '@/components/ui/primitives';
import { DashboardFilterBar, type FilterOption } from '@/components/dashboards/filter-bar';
import { DashboardEditor } from '@/components/dashboards/editor';
import { deleteDashboardAction, duplicateDashboardAction } from '../actions';

export const metadata: Metadata = { title: 'Dashboard' };
export const dynamic = 'force-dynamic';

/** Widths on the twelve-column grid; every widget is full width on a phone. */
const SPAN: Record<RenderedWidget['width'], string> = {
  third: 'lg:col-span-4',
  half: 'lg:col-span-6',
  twoThirds: 'lg:col-span-8',
  full: 'lg:col-span-12',
};

export default async function CustomDashboardPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<SearchParams>;
}) {
  const user = await requirePage('dashboards');
  const { id } = await params;
  const query = await searchParams;
  const db = await getDb();
  const dashboard = await getDashboard(db, user, id);
  if (!dashboard) notFound();

  // Opened without a period: the one the dashboard was saved with.
  const saved = dashboard.spec.filters.period;
  if (saved && !['range', 'from', 'to', 'month'].some((key) => typeof query[key] === 'string')) {
    const next = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) if (typeof value === 'string') next.set(key, value);
    next.set('range', saved.preset);
    if (saved.preset === 'custom' && saved.from && saved.to) {
      next.set('from', saved.from);
      next.set('to', saved.to);
    }
    redirect(`/dashboards/${id}?${next.toString()}`);
  }

  const context = await loadDashboardContext(query);
  const { session, range, divisionCode } = context;
  const months = monthsInRange(range).filter((month) => month <= session.period.month);

  // The dashboard's filters: what the URL says, else what it was saved with.
  const pick = (param: string, savedValues: string[] | undefined): string[] | undefined => {
    const value = query[param];
    if (typeof value !== 'string') return savedValues;
    return value && value !== '__all' ? [value] : undefined;
  };
  const statusParam = typeof query.status === 'string' ? query.status : null;
  const filters: DashboardFilters = {
    ...dashboard.spec.filters,
    owners: pick('owner', dashboard.spec.filters.owners),
    linesOfBusiness: pick('lob', dashboard.spec.filters.linesOfBusiness),
    sources: pick('source', dashboard.spec.filters.sources),
    pipelines: pick('pipeline', dashboard.spec.filters.pipelines),
    dealStatus:
      statusParam === null
        ? dashboard.spec.filters.dealStatus
        : (DEAL_STATUSES as readonly string[]).includes(statusParam)
          ? (statusParam as DashboardFilters['dealStatus'])
          : undefined,
  };

  const run = await runDashboard(dashboard.spec, {
    db,
    user,
    session,
    period: { months: months.length ? months : [session.period.month], start: range.start, endExclusive: range.endExclusive, label: range.label },
    divisionCode,
    filters,
  });

  // The deals behind every list and bar, for the drill-down and the deal panel.
  const bundle = session.bundle;
  const stageLabel = (stageId: string | null) =>
    stageId ? (bundle.dealStages.find((stage) => stage.stageId === stageId)?.label ?? stageId) : 'Not recorded';
  const company = companyNames(bundle.companies);
  const wanted = new Set(run.dealIds);
  const dealRows = bundle.deals.filter((deal) => wanted.has(deal.dealId)).map((deal) => toDealRow(deal, stageLabel, company));

  // Filter options, from the deals themselves.
  const distinct = (values: Array<string | null>) =>
    [...new Set(values.filter((value): value is string => Boolean(value)))].sort((a, b) => a.localeCompare(b));
  const owners = distinct(bundle.deals.map((deal) => deal.ownerName));
  const sources = distinct(bundle.deals.map((deal) => deal.sourceLabel));
  const lobs = distinct(bundle.deals.flatMap((deal) => (deal.lineOfBusiness ?? '').split(';').map((part) => part.trim())));
  const pipelines = distinct(bundle.dealStages.map((stage) => stage.pipelineLabel));
  const filterBar: FilterOption[] = [
    { param: 'owner', label: 'Salesperson', options: owners.map((v) => ({ value: v, label: v })), value: filters.owners?.[0] ?? '', saved: dashboard.spec.filters.owners?.[0] ?? '' },
    { param: 'lob', label: 'Line of Business', options: lobs.map((v) => ({ value: v, label: v })), value: filters.linesOfBusiness?.[0] ?? '', saved: dashboard.spec.filters.linesOfBusiness?.[0] ?? '' },
    { param: 'source', label: 'Lead source', options: sources.map((v) => ({ value: v, label: v })), value: filters.sources?.[0] ?? '', saved: dashboard.spec.filters.sources?.[0] ?? '' },
    { param: 'pipeline', label: 'Pipeline', options: pipelines.map((v) => ({ value: v, label: v })), value: filters.pipelines?.[0] ?? '', saved: dashboard.spec.filters.pipelines?.[0] ?? '' },
    {
      param: 'status',
      label: 'Deals',
      options: DEAL_STATUSES.filter((s) => s !== 'all').map((s) => ({ value: s, label: DEAL_STATUS_LABELS[s] })),
      value: filters.dealStatus ?? '',
      saved: dashboard.spec.filters.dealStatus ?? '',
    },
  ];

  const editable = canEditDashboard(user, dashboard);
  const editing = editable && query.edit === '1';
  const keep = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) if (typeof value === 'string' && key !== 'edit') keep.set(key, value);
  const hasDealWidgets = dashboard.spec.widgets.some((widget) => widget.type === 'deals' || widget.type === 'dealList');

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="max-w-3xl">
          <Link href="/dashboards" className="inline-flex items-center gap-1 text-[11.5px] text-[var(--text-muted)] hover:underline">
            <ArrowLeft size={12} aria-hidden /> Dashboards
          </Link>
          <h1 className="mt-1 flex items-center gap-2 text-[19px] font-semibold tracking-tight">
            {dashboard.name}
            {dashboard.createdByAgent ? (
              <span className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-medium" style={{ background: 'var(--surface-2)' }}>
                <Sparkles size={10} aria-hidden /> Built by the assistant
              </span>
            ) : null}
          </h1>
          {dashboard.description ? <p className="mt-1 text-[12.5px] text-[var(--text-secondary)]">{dashboard.description}</p> : null}
          <p className="mt-0.5 text-[11.5px] text-[var(--text-muted)]">
            {range.label} · {divisionCode === 'ARG_TOTAL' ? 'ARG Total' : divisionCode} · live figures, re-read on every open
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {editable ? (
            <Link
              href={`/dashboards/${id}?${new URLSearchParams([...keep.entries(), ...(editing ? [] : [['edit', '1']])]).toString()}`}
              className="inline-flex h-8 items-center gap-1.5 rounded-[6px] border px-3 text-[12px] font-medium"
              style={{ borderColor: 'var(--border-strong)' }}
            >
              <Pencil size={12} aria-hidden /> {editing ? 'Close editor' : 'Edit'}
            </Link>
          ) : null}
          <form action={duplicateDashboardAction}>
            <input type="hidden" name="id" value={id} />
            <button type="submit" className="inline-flex h-8 items-center gap-1.5 rounded-[6px] border px-3 text-[12px]" style={{ borderColor: 'var(--border)' }}>
              <Copy size={12} aria-hidden /> Duplicate
            </button>
          </form>
          {editable ? (
            <form action={deleteDashboardAction}>
              <input type="hidden" name="id" value={id} />
              <button type="submit" className="inline-flex h-8 items-center gap-1.5 rounded-[6px] border px-3 text-[12px] text-[var(--text-muted)]" style={{ borderColor: 'var(--border)' }}>
                <Trash2 size={12} aria-hidden /> Delete
              </button>
            </form>
          ) : null}
        </div>
      </header>

      {editing ? (
        <DashboardEditor
          dashboard={{ id, name: dashboard.name, description: dashboard.description, isShared: dashboard.isShared, spec: dashboard.spec }}
          catalog={{
            kpis: KPI_REGISTRY.map((kpi) => ({ id: kpi.id, name: kpi.name, category: kpi.category, financial: /QuickBooks|Budget/i.test(kpi.sourceSystem) })),
            owners,
            sources,
            linesOfBusiness: lobs,
            pipelines,
            financial: seesFinancials(user),
          }}
        />
      ) : null}

      {hasDealWidgets ? <DashboardFilterBar filters={filterBar} /> : null}

      {run.widgets.length === 0 ? (
        <Card>
          <p className="text-[12.5px] text-[var(--text-secondary)]">
            This dashboard has no widgets yet.{' '}
            {editable ? 'Press Edit to add headline numbers, charts, deal lists, the P&L or the revenue mix — or ask the assistant to fill it.' : ''}
          </p>
        </Card>
      ) : (
        <DealDrillProvider deals={dealRows}>
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
            {run.widgets.map((widget) => (
              <div key={widget.id} className={SPAN[widget.width]}>
                <WidgetView widget={widget} />
              </div>
            ))}
          </div>
        </DealDrillProvider>
      )}
    </div>
  );
}

function WidgetView({ widget }: { widget: RenderedWidget }) {
  switch (widget.kind) {
    case 'tile':
      return (
        <div className="flex h-full flex-col rounded-[var(--radius-lg)] border p-4" style={{ borderColor: 'var(--border)', background: 'var(--surface-1)', boxShadow: 'var(--shadow-card)' }}>
          <p className="text-[11.5px] font-medium uppercase tracking-[0.04em] text-[var(--text-muted)]">{widget.title}</p>
          <p className="mt-2 text-[26px] font-semibold leading-none tracking-tight tabular-nums">{widget.value}</p>
          {widget.detail ? (
            <p
              className="mt-2 text-[11.5px]"
              style={{ color: widget.tone === 'good' ? 'var(--status-good)' : widget.tone === 'bad' ? 'var(--status-critical)' : 'var(--text-secondary)' }}
            >
              {widget.detail}
            </p>
          ) : null}
          {widget.note ? <p className="mt-auto pt-2 text-[10.5px] text-[var(--text-muted)]">{widget.note}</p> : null}
        </div>
      );
    case 'chart':
      return <ChartCard {...widget.chart} />;
    case 'table':
      return (
        <Card className="h-full">
          <CardHeader title={widget.title} subtitle={widget.subtitle ?? undefined} />
          <DataTable dense maxHeight={480}>
            <thead>
              <tr>
                {widget.columns.map((column, index) => (
                  <Th key={index} align={column.align}>{column.label}</Th>
                ))}
              </tr>
            </thead>
            <tbody>
              {widget.rows.map((row, index) => (
                <tr key={index} style={row.strong ? { fontWeight: 600 } : undefined}>
                  {row.cells.map((cell, cellIndex) => (
                    <Td key={cellIndex} align={widget.columns[cellIndex]?.align ?? 'right'} numeric={cellIndex > 0}>
                      {cell}
                    </Td>
                  ))}
                </tr>
              ))}
            </tbody>
          </DataTable>
          {widget.note ? <p className="mt-2 text-[11px] text-[var(--text-muted)]">{widget.note}</p> : null}
        </Card>
      );
    case 'deals':
      return (
        <Card className="h-full">
          <CardHeader title={widget.title} subtitle={widget.subtitle} />
          <DealList title={widget.title} ids={widget.ids} emptyLabel="No deals match these filters." />
        </Card>
      );
    case 'text':
      return (
        <div className="h-full rounded-[var(--radius-lg)] px-1 py-1">
          {widget.title ? <h2 className="text-[14px] font-semibold">{widget.title}</h2> : null}
          {widget.body.split(/\n{2,}/).map((paragraph, index) => (
            <p key={index} className="mt-1 text-[12.5px] leading-relaxed text-[var(--text-secondary)]">{paragraph}</p>
          ))}
        </div>
      );
    case 'error':
      return (
        <Card className="h-full">
          <CardHeader title={widget.title} />
          <Unavailable reason="VIEW_CANNOT_RESOLVE" detail={widget.message} />
        </Card>
      );
  }
}
