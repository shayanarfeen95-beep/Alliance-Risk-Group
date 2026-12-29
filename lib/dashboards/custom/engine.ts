import 'server-only';
import Decimal from 'decimal.js';
import type { Database } from '@/lib/db/client';
import type { SessionUser } from '@/lib/auth/session';
import { seesBilling, seesFinancials, seesRevenueMix } from '@/lib/auth/pages';
import { getKpiDefinition } from '@/lib/semantic/registry';
import {
  CONSOLIDATED_CODE,
  openSemanticSession,
  resolveKpi,
  scopeFor,
  scopeLabel,
  type SemanticSession,
} from '@/lib/semantic/resolve';
import {
  emptyPl,
  hasPl,
  netOperatingIncomeOf,
  netProfitOf,
  PL_FIELDS_ALL,
  sumPl,
  type DealRecord,
  type PlMeasures,
} from '@/lib/semantic/facts';
import { addMonths, formatMonth, formatMonthShort, monthRange, type MonthKey } from '@/lib/semantic/periods';
import { formatNumber, type ValueFormat } from '@/lib/format';
import { SERIES_SLOTS } from '@/lib/charts/colors';
import { hasOption } from '@/lib/connectors/hubspot-fields';
import { loadRevenueMix, sumLines } from '@/lib/billing/revenue-mix';
import { loadOwnerAccounts, STANDING_LABEL, type OwnerAccounts } from '@/lib/billing/by-owner';
import { divisionGroups, groupLabel } from '@/lib/division-groups';
import type { ChartCardProps } from '@/components/charts/chart-card';
import {
  ACCOUNT_STAGE_LABELS,
  DEAL_GROUP_LABELS,
  DEAL_MEASURE_LABELS,
  DEAL_STATUS_LABELS,
  type DashboardFilters,
  type DashboardSpec,
  type Widget,
  type WidgetWidth,
} from './spec';

/**
 * Custom dashboards — resolving a spec into what the page draws.
 *
 * Every widget goes through the same definitions as the built-in pages: KPI
 * widgets through resolveKpi, the P&L through the same P&L measures the Finance
 * page sums (net profit = QuickBooks' Net Income), deal widgets through the same
 * HubSpot deal records the Sales and Leadership pages count, the revenue mix
 * through loadRevenueMix. Nothing is stored; a widget that cannot be resolved —
 * an unknown KPI, QuickBooks data the reader may not see — says so in place.
 */

export type RenderedWidget = { id: string; width: WidgetWidth; type: Widget['type'] } & (
  | {
      kind: 'tile';
      title: string;
      value: string;
      detail: string | null;
      tone: 'good' | 'bad' | 'neutral';
      note: string | null;
    }
  | { kind: 'chart'; chart: ChartCardProps }
  | {
      kind: 'table';
      title: string;
      subtitle: string | null;
      columns: Array<{ label: string; align: 'left' | 'right' }>;
      rows: Array<{ cells: string[]; strong?: boolean }>;
      note: string | null;
    }
  | { kind: 'deals'; title: string; subtitle: string; ids: string[] }
  | { kind: 'text'; title: string | null; body: string }
  | { kind: 'error'; title: string; message: string }
);

export interface DashboardRun {
  widgets: RenderedWidget[];
  /** Every deal a widget can list or drill into, for the deal panel. */
  dealIds: string[];
  periodLabel: string;
  months: MonthKey[];
}

/** KPIs that add up over months; every other KPI is read as of the period's last month. */
const SUMMABLE = new Set([
  'revenue',
  'cogs',
  'gross_profit',
  'opex',
  'net_operating_income',
  'other_income',
  'other_expense',
  'depreciation_amortization',
  'net_profit',
  'payroll_direct',
  'payroll_expense',
  'dollars_booked',
  'count_of_bookings',
  'meetings_completed',
  'new_proposals_sent',
  'leads_received',
]);

const isFinancialSource = (source: string) => /QuickBooks|Budget/i.test(source);

export interface RunInput {
  db: Database;
  user: SessionUser;
  /** A session anchored on the period's last month. */
  session: SemanticSession;
  /** The period: whole months for QuickBooks figures, exact days for deals. */
  period: { months: MonthKey[]; start: Date; endExclusive: Date; label: string };
  divisionCode: string;
  filters: DashboardFilters;
}

export async function runDashboard(spec: DashboardSpec, input: RunInput): Promise<DashboardRun> {
  const engine = new Engine(input);
  const widgets: RenderedWidget[] = [];
  for (const widget of spec.widgets) {
    try {
      widgets.push(await engine.render(widget));
    } catch (error) {
      widgets.push({
        id: widget.id,
        width: widget.width,
        type: widget.type,
        kind: 'error',
        title: widget.title ?? 'Widget',
        message: error instanceof Error ? error.message : 'This widget could not be resolved.',
      });
    }
  }
  return { widgets, dealIds: [...engine.dealIds], periodLabel: input.period.label, months: input.period.months };
}

class Engine {
  readonly dealIds = new Set<string>();
  private readonly sessions = new Map<string, Promise<SemanticSession>>();
  private readonly coverage: { from: MonthKey; to: MonthKey };

  constructor(private readonly input: RunInput) {
    const p = input.session.period;
    const from = [p.trailingFifteenMonths[0]!, p.priorYearYtdMonths[0] ?? p.priorYearMonth, p.ytdMonths[0]!].sort()[0]!;
    this.coverage = { from, to: `${p.fiscalYear}-12-01` as MonthKey };
  }

  /** The session holding a month's facts: the dashboard's own, or one per earlier year. */
  private sessionFor(month: MonthKey): Promise<SemanticSession> {
    if (month >= this.coverage.from && month <= this.coverage.to) return Promise.resolve(this.input.session);
    const anchor = `${month.slice(0, 4)}-12-01` as MonthKey;
    if (!this.sessions.has(anchor)) this.sessions.set(anchor, openSemanticSession(this.input.db, this.input.user, anchor));
    return this.sessions.get(anchor)!;
  }

  private get months(): MonthKey[] {
    return this.input.period.months;
  }

  private requireFinancials(what: string) {
    if (!seesFinancials(this.input.user)) {
      throw new Error(`${what} comes from the QuickBooks P&L, which your access does not include (it comes with the Finance dashboard).`);
    }
  }

  async render(widget: Widget): Promise<RenderedWidget> {
    switch (widget.type) {
      case 'kpi':
        return this.kpiTile(widget);
      case 'trend':
        return this.trend(widget);
      case 'deals':
        return this.deals(widget);
      case 'dealList':
        return this.dealList(widget);
      case 'pl':
        return this.pl(widget);
      case 'revenueMix':
        return this.revenueMix(widget);
      case 'accountBilling':
        return this.accountBilling(widget);
      case 'text':
        return { id: widget.id, width: widget.width, type: 'text', kind: 'text', title: widget.title ?? null, body: widget.body };
    }
  }

  // --- KPIs ------------------------------------------------------------------

  private definition(kpiId: string) {
    const definition = getKpiDefinition(kpiId);
    if (!definition) throw new Error(`There is no KPI "${kpiId}". The KPI dictionary lists every one.`);
    if (isFinancialSource(definition.sourceSystem)) this.requireFinancials(definition.name);
    return definition;
  }

  /** A KPI over months: summed where it adds up, else as of the last month. */
  private async kpiOver(kpiId: string, months: MonthKey[], division: string): Promise<{ value: Decimal | null; reason: string | null }> {
    if (!months.length) return { value: null, reason: 'No months in the period.' };
    const summable = SUMMABLE.has(kpiId);
    const wanted = summable ? months : [months[months.length - 1]!];
    let total: Decimal | null = null;
    let reason: string | null = null;
    for (const month of wanted) {
      const session = await this.sessionFor(month);
      const result = resolveKpi(session, kpiId, division, { month });
      if (result.value === null) {
        reason = result.unavailable?.detail ?? 'Not available.';
        if (!summable) return { value: null, reason };
        continue;
      }
      total = (total ?? new Decimal(0)).plus(result.value);
    }
    return { value: total, reason };
  }

  private async kpiTile(widget: Extract<Widget, { type: 'kpi' }>): Promise<RenderedWidget> {
    const definition = this.definition(widget.kpi);
    const division = this.input.divisionCode;
    const months = this.months;
    const summable = SUMMABLE.has(widget.kpi);
    const current = await this.kpiOver(widget.kpi, months, division);
    const label = summable ? this.input.period.label : `as of ${formatMonth(months[months.length - 1]!)}`;
    let detail: string | null = null;
    let tone: 'good' | 'bad' | 'neutral' = 'neutral';
    if (widget.compare !== 'none' && current.value !== null) {
      const shifted =
        widget.compare === 'prior_year'
          ? months.map((m) => addMonths(m, -12))
          : summable
            ? months.map((m) => addMonths(m, -months.length))
            : [addMonths(months[months.length - 1]!, -1)];
      const base = await this.kpiOver(widget.kpi, shifted, division);
      if (base.value !== null) {
        const delta = current.value.minus(base.value);
        const pct = base.value.isZero() ? null : delta.div(base.value.abs()).toNumber();
        const baseLabel =
          widget.compare === 'prior_year' ? 'last year' : summable ? 'the period before' : 'the month before';
        detail = `${delta.isNegative() ? '' : '+'}${formatNumber(delta.toNumber(), definition.format as ValueFormat)}${pct === null ? '' : ` (${pct >= 0 ? '+' : ''}${(pct * 100).toFixed(1)}%)`} vs ${baseLabel} · ${formatNumber(base.value.toNumber(), definition.format as ValueFormat)}`;
        tone = delta.isZero() ? 'neutral' : delta.isPositive() === definition.higherIsBetter ? 'good' : 'bad';
      }
    }
    return {
      id: widget.id,
      width: widget.width,
      type: 'kpi',
      kind: 'tile',
      title: widget.title ?? definition.name,
      value: current.value === null ? '—' : formatNumber(current.value.toNumber(), definition.format as ValueFormat),
      detail: current.value === null ? current.reason : detail,
      tone,
      note: `${scopeLabel(this.input.session, division)} · ${label}`,
    };
  }

  private async trend(widget: Extract<Widget, { type: 'trend' }>): Promise<RenderedWidget> {
    const definitions = widget.kpis.map((kpiId) => this.definition(kpiId));
    const division = this.input.divisionCode;
    const series = definitions.map((definition, index) => ({
      id: definition.id,
      label: definition.name,
      color: SERIES_SLOTS[index % SERIES_SLOTS.length]!,
    }));
    const valueFormat = definitions[0]!.format as ValueFormat;
    let data: ChartCardProps['data'];
    let subtitle: string;

    if (widget.by === 'month') {
      // A single month gives a single point; show the year to it instead.
      const months =
        this.months.length >= 2 ? this.months : monthRange(addMonths(this.months[0]!, -11), this.months[0]!);
      data = [];
      for (const month of months) {
        const session = await this.sessionFor(month);
        const row: ChartCardProps['data'][number] = { x: month, xLabel: formatMonthShort(month) };
        for (const definition of definitions) {
          const value = resolveKpi(session, definition.id, division, { month }).value;
          row[definition.id] = value === null ? null : value.toNumber();
        }
        data.push(row);
      }
      subtitle = `${scopeLabel(this.input.session, division)} · month by month`;
    } else {
      const session = this.input.session;
      const codes = division === CONSOLIDATED_CODE ? session.visibleDivisions : [division];
      data = [];
      const values = new Map<string, Map<string, number | null>>();
      for (const code of codes) {
        const row: ChartCardProps['data'][number] = { x: code, xLabel: scopeLabel(session, code) };
        const byKpi = new Map<string, number | null>();
        for (const definition of definitions) {
          const { value } = await this.kpiOver(definition.id, this.months, code);
          row[definition.id] = value === null ? null : value.toNumber();
          byKpi.set(definition.id, value === null ? null : value.toNumber());
        }
        values.set(code, byKpi);
        data.push(row);
      }
      // Groups of divisions reported together (e.g. Process Service), for what adds up.
      if (division === CONSOLIDATED_CODE) {
        for (const group of divisionGroups(session.bundle.config, session.visibleDivisions)) {
          const row: ChartCardProps['data'][number] = { x: `GROUP:${group.name}`, xLabel: groupLabel(group) };
          for (const definition of definitions) {
            const parts = group.divisions.map((code) => values.get(code)?.get(definition.id) ?? null);
            row[definition.id] =
              SUMMABLE.has(definition.id) && parts.every((part) => part !== null)
                ? parts.reduce<number>((sum, part) => sum + (part ?? 0), 0)
                : null;
          }
          if (definitions.some((definition) => row[definition.id] !== null)) data.push(row);
        }
      }
      subtitle = `${this.input.period.label} · by division`;
    }

    const chart: ChartCardProps = {
      title: widget.title ?? definitions.map((d) => d.name).join(', '),
      subtitle,
      series,
      data,
      form: widget.form === 'table' ? 'bar' : widget.form,
      valueFormat,
      height: 280,
      definition: definitions.map((d) => `${d.name}: ${d.definition}`).join(' '),
    };
    if (widget.form === 'table') return this.chartAsTable(widget, chart);
    return { id: widget.id, width: widget.width, type: widget.type, kind: 'chart', chart };
  }

  private chartAsTable(widget: Widget, chart: ChartCardProps): RenderedWidget {
    const fmt = (value: string | number | null) =>
      typeof value === 'number' ? formatNumber(value, chart.valueFormat ?? 'currency') : '—';
    return {
      id: widget.id,
      width: widget.width,
      type: widget.type,
      kind: 'table',
      title: chart.title,
      subtitle: chart.subtitle ?? null,
      columns: [{ label: '', align: 'left' }, ...chart.series.map((s) => ({ label: s.label, align: 'right' as const }))],
      rows: chart.data.map((row) => ({ cells: [String(row.xLabel), ...chart.series.map((s) => fmt(row[s.id] ?? null))] })),
      note: chart.note ?? null,
    };
  }

  // --- Deals -----------------------------------------------------------------

  private dealsFor(status: DashboardFilters['dealStatus'] | undefined, dateField: 'closedate' | 'createdate', shiftYears = 0): DealRecord[] {
    const { session, divisionCode, filters } = this.input;
    const start = new Date(this.input.period.start);
    const end = new Date(this.input.period.endExclusive);
    if (shiftYears) {
      start.setUTCFullYear(start.getUTCFullYear() + shiftYears);
      end.setUTCFullYear(end.getUTCFullYear() + shiftYears);
    }
    const pipelineLabel = new Map(session.bundle.dealStages.map((stage) => [stage.pipelineId, stage.pipelineLabel]));
    const named = (wanted: string[] | undefined, value: string | null, label: string | undefined) =>
      !wanted?.length ||
      wanted.some((w) => w === value || (label !== undefined && w.toLowerCase() === label.toLowerCase()));
    const wantedStatus = status ?? filters.dealStatus ?? 'all';
    return session.bundle.deals.filter((deal) => {
      if (divisionCode !== CONSOLIDATED_CODE && deal.divisionCode !== null && deal.divisionCode !== divisionCode) return false;
      if (wantedStatus === 'open' && deal.isClosed) return false;
      if (wantedStatus === 'won' && !deal.isClosedWon) return false;
      if (wantedStatus === 'lost' && !(deal.isClosed && !deal.isClosedWon)) return false;
      if (wantedStatus === 'closed' && !deal.isClosed) return false;
      if (filters.owners?.length && !filters.owners.includes(deal.ownerName ?? 'Unassigned')) return false;
      if (filters.sources?.length && !filters.sources.includes(deal.sourceLabel ?? 'Not recorded')) return false;
      if (filters.linesOfBusiness?.length && !filters.linesOfBusiness.some((value) => hasOption(deal.lineOfBusiness, value))) return false;
      if (!named(filters.pipelines, deal.pipeline, pipelineLabel.get(deal.pipeline ?? ''))) return false;
      // An open deal has not closed: by close date it is in every period (it is
      // pipeline now). Everything else has to fall inside the period.
      const date = dateField === 'closedate' ? deal.closedate : deal.createdate;
      if (dateField === 'closedate' && !deal.isClosed) return true;
      if (!date) return false;
      return date >= start && date < end;
    });
  }

  private measure(deals: DealRecord[], measure: 'amount' | 'count' | 'average'): number {
    if (measure === 'count') return deals.length;
    const total = deals.reduce((sum, deal) => sum.plus(deal.amount), new Decimal(0));
    if (measure === 'average') return deals.length ? total.div(deals.length).toNumber() : 0;
    return total.toNumber();
  }

  private describeDeals(widget: { status?: DashboardFilters['dealStatus']; dateField: string }): string {
    const { filters } = this.input;
    const status = widget.status ?? filters.dealStatus ?? 'all';
    const parts = [
      DEAL_STATUS_LABELS[status],
      status === 'open'
        ? 'open now'
        : `${widget.dateField === 'closedate' ? 'closing' : 'created'} ${this.input.period.label}${widget.dateField === 'closedate' && status === 'all' ? ' (and open deals)' : ''}`,
    ];
    if (filters.owners?.length) parts.push(`owned by ${filters.owners.join(', ')}`);
    if (filters.linesOfBusiness?.length) parts.push(`Line of Business ${filters.linesOfBusiness.join(', ')}`);
    if (filters.sources?.length) parts.push(`source ${filters.sources.join(', ')}`);
    if (filters.pipelines?.length) parts.push(`pipeline ${filters.pipelines.join(', ')}`);
    return parts.join(' · ');
  }

  private deals(widget: Extract<Widget, { type: 'deals' }>): RenderedWidget {
    const deals = this.dealsFor(widget.status, widget.dateField);
    const valueFormat: ValueFormat = widget.measure === 'count' ? 'count' : 'currency';
    const title = widget.title ?? `${DEAL_MEASURE_LABELS[widget.measure]}${widget.groupBy === 'none' ? '' : ` by ${DEAL_GROUP_LABELS[widget.groupBy].toLowerCase()}`}`;
    const description = this.describeDeals(widget);

    if (widget.groupBy === 'none') {
      const value = this.measure(deals, widget.measure);
      // A count already says how many deals; an amount says how many it adds up.
      let detail = widget.measure === 'count' ? '' : `${deals.length} deal${deals.length === 1 ? '' : 's'}`;
      let tone: 'good' | 'bad' | 'neutral' = 'neutral';
      const status = widget.status ?? this.input.filters.dealStatus ?? 'all';
      if (status !== 'open') {
        const before = this.measure(this.dealsFor(widget.status, widget.dateField, -1), widget.measure);
        const delta = value - before;
        detail += `${detail ? ' · ' : ''}${delta >= 0 ? '+' : ''}${formatNumber(delta, valueFormat)} vs the same period last year (${formatNumber(before, valueFormat)})`;
        tone = delta === 0 ? 'neutral' : delta > 0 && status !== 'lost' ? 'good' : status === 'lost' ? (delta > 0 ? 'bad' : 'good') : 'bad';
      }
      for (const deal of deals) this.dealIds.add(deal.dealId);
      return { id: widget.id, width: widget.width, type: widget.type, kind: 'tile', title, value: formatNumber(value, valueFormat), detail: detail || null, tone, note: description };
    }

    const { session } = this.input;
    const stageLabel = new Map(session.bundle.dealStages.map((stage) => [stage.stageId, stage.label]));
    const pipelineLabel = new Map(session.bundle.dealStages.map((stage) => [stage.pipelineId, stage.pipelineLabel]));
    const keyOf = (deal: DealRecord): string => {
      switch (widget.groupBy) {
        case 'stage':
          return deal.dealstage ? (stageLabel.get(deal.dealstage) ?? deal.dealstage) : 'Not recorded';
        case 'owner':
          return deal.ownerName ?? 'Unassigned';
        case 'source':
          return deal.sourceLabel ?? 'Not recorded';
        case 'pipeline':
          return deal.pipeline ? (pipelineLabel.get(deal.pipeline) ?? deal.pipeline) : 'Not recorded';
        case 'lineOfBusiness':
          return deal.lineOfBusiness ?? 'Not recorded';
        case 'status':
          return deal.isClosedWon ? 'Won' : deal.isClosed ? 'Lost' : 'Open';
        case 'month':
        default: {
          const date = widget.dateField === 'closedate' ? deal.closedate : deal.createdate;
          return date ? `${date.toISOString().slice(0, 7)}-01` : 'Not recorded';
        }
      }
    };
    const groups = new Map<string, DealRecord[]>();
    for (const deal of deals) {
      const k = keyOf(deal);
      groups.set(k, [...(groups.get(k) ?? []), deal]);
    }
    let rows: Array<{ key: string; label: string; deals: DealRecord[] }>;
    if (widget.groupBy === 'month') {
      rows = this.months.map((month) => ({ key: month, label: formatMonthShort(month), deals: groups.get(month) ?? [] }));
    } else {
      rows = [...groups.entries()]
        .map(([key, list]) => ({ key, label: key, deals: list }))
        .sort((a, b) => this.measure(b.deals, widget.measure) - this.measure(a.deals, widget.measure));
      if (widget.limit && rows.length > widget.limit) {
        const rest = rows.slice(widget.limit - 1).flatMap((row) => row.deals);
        rows = [...rows.slice(0, widget.limit - 1), { key: 'Other', label: `Other (${rows.length - widget.limit + 1})`, deals: rest }];
      }
    }
    for (const row of rows) for (const deal of row.deals) this.dealIds.add(deal.dealId);
    const chart: ChartCardProps = {
      title,
      subtitle: description,
      series: [{ id: 'value', label: DEAL_MEASURE_LABELS[widget.measure], color: SERIES_SLOTS[0]! }],
      data: rows.map((row) => ({ x: row.key, xLabel: row.label, value: this.measure(row.deals, widget.measure) })),
      form: widget.form === 'table' ? 'bar' : widget.form,
      valueFormat,
      height: widget.form === 'horizontalBar' ? Math.max(220, rows.length * 30 + 40) : 280,
      drill: Object.fromEntries(rows.map((row) => [row.key, row.deals.map((deal) => deal.dealId)])),
      showValues: widget.form === 'bar' || widget.form === 'horizontalBar',
      note: `${deals.length} deal${deals.length === 1 ? "" : "s"} in all.`,
    };
    if (widget.form === 'table') {
      return {
        id: widget.id,
        width: widget.width,
        type: widget.type,
        kind: 'table',
        title,
        subtitle: description,
        columns: [
          { label: DEAL_GROUP_LABELS[widget.groupBy], align: 'left' },
          { label: DEAL_MEASURE_LABELS[widget.measure], align: 'right' },
          { label: 'Deals', align: 'right' },
        ],
        rows: rows.map((row) => ({
          cells: [row.label, formatNumber(this.measure(row.deals, widget.measure), valueFormat), String(row.deals.length)],
        })),
        note: null,
      };
    }
    return { id: widget.id, width: widget.width, type: widget.type, kind: 'chart', chart };
  }

  private dealList(widget: Extract<Widget, { type: 'dealList' }>): RenderedWidget {
    const deals = this.dealsFor(widget.status, widget.dateField);
    const time = (date: Date | null) => (date ? date.getTime() : 0);
    const sorted = [...deals].sort((a, b) =>
      widget.sort === 'amount'
        ? b.amount.comparedTo(a.amount)
        : widget.sort === 'closedate'
          ? time(b.closedate) - time(a.closedate)
          : time(b.createdate) - time(a.createdate),
    );
    const ids = sorted.slice(0, widget.limit).map((deal) => deal.dealId);
    for (const id of ids) this.dealIds.add(id);
    return {
      id: widget.id,
      width: widget.width,
      type: widget.type,
      kind: 'deals',
      title: widget.title ?? 'Deals',
      subtitle: `${this.describeDeals(widget)} · ${ids.length < deals.length ? `top ${ids.length} of ${deals.length}` : `${deals.length} deals`}`,
      ids,
    };
  }

  // --- QuickBooks ------------------------------------------------------------

  private async plOver(months: MonthKey[]): Promise<{ pl: PlMeasures; loaded: number }> {
    const total = emptyPl();
    let loaded = 0;
    for (const month of months) {
      const session = await this.sessionFor(month);
      const scope = scopeFor(session, this.input.divisionCode);
      if (!hasPl(session.bundle, month, scope)) continue;
      loaded += 1;
      const pl = sumPl(session.bundle, month, scope);
      for (const field of PL_FIELDS_ALL) total[field] = total[field].plus(pl[field]);
    }
    return { pl: total, loaded };
  }

  private async pl(widget: Extract<Widget, { type: 'pl' }>): Promise<RenderedWidget> {
    this.requireFinancials('The profit and loss');
    const months = this.months;
    const current = await this.plOver(months);
    if (!current.loaded) throw new Error(`No QuickBooks profit and loss is loaded for ${this.input.period.label}.`);
    const prior = widget.compare === 'prior_year' ? await this.plOver(months.map((m) => addMonths(m, -12))) : null;
    const money = (value: Decimal) => formatNumber(value.toNumber(), 'currency');
    const pct = (part: Decimal, whole: Decimal) => (whole.isZero() ? '—' : formatNumber(part.div(whole).toNumber(), 'percent'));
    const lines: Array<{ label: string; pick: (pl: PlMeasures) => Decimal; strong?: boolean; ratio?: boolean; show?: (pl: PlMeasures) => boolean }> = [
      { label: 'Revenue', pick: (pl) => pl.revenue },
      { label: 'Cost of goods sold', pick: (pl) => pl.cogs },
      { label: 'Gross profit', pick: (pl) => pl.revenue.minus(pl.cogs), strong: true },
      { label: 'Gross margin', pick: (pl) => pl.revenue.minus(pl.cogs), ratio: true },
      { label: 'Operating expenses', pick: (pl) => pl.opex },
      { label: 'Net operating income', pick: (pl) => netOperatingIncomeOf(pl), strong: true },
      { label: 'Other income', pick: (pl) => pl.otherIncome, show: (pl) => !pl.otherIncome.isZero() },
      { label: 'Other expenses', pick: (pl) => pl.otherExpense, show: (pl) => !pl.otherExpense.isZero() },
      { label: 'Net profit', pick: (pl) => netProfitOf(pl), strong: true },
      { label: 'Net margin', pick: (pl) => netProfitOf(pl), ratio: true },
    ];
    const rows = lines
      .filter((line) => !line.show || line.show(current.pl) || (prior && line.show(prior.pl)))
      .map((line) => {
        const now = line.pick(current.pl);
        if (line.ratio) {
          return {
            cells: [line.label, pct(now, current.pl.revenue), ...(prior ? [pct(line.pick(prior.pl), prior.pl.revenue), ''] : [])],
          };
        }
        const before = prior ? line.pick(prior.pl) : null;
        const change = before ? now.minus(before) : null;
        return {
          strong: line.strong,
          cells: [
            line.label,
            money(now),
            ...(prior ? [money(before!), `${change!.isNegative() ? '' : '+'}${money(change!)}`] : []),
          ],
        };
      });
    return {
      id: widget.id,
      width: widget.width,
      type: widget.type,
      kind: 'table',
      title: widget.title ?? 'Profit & loss',
      subtitle: `${scopeLabel(this.input.session, this.input.divisionCode)} · ${this.input.period.label}${prior ? ' against the same months last year' : ''}`,
      columns: [
        { label: '', align: 'left' },
        { label: 'This period', align: 'right' },
        ...(prior ? [{ label: 'Last year', align: 'right' as const }, { label: 'Change', align: 'right' as const }] : []),
      ],
      rows,
      note:
        current.loaded < months.length
          ? `QuickBooks figures are loaded for ${current.loaded} of ${months.length} months.`
          : 'As QuickBooks prints its Profit and Loss; net profit is its Net Income.',
    };
  }

  private async revenueMix(widget: Extract<Widget, { type: 'revenueMix' }>): Promise<RenderedWidget> {
    if (!seesRevenueMix(this.input.user)) {
      throw new Error('The revenue mix comes with the Revenue mix dashboard, which your access does not include.');
    }
    const { session, divisionCode, db } = this.input;
    if (!session.consolidatedAvailable) throw new Error('Revenue by customer covers the whole company; it is shown to people who can see ARG Total.');
    const mix = await loadRevenueMix(db, session, { months: this.months, divisionCode });
    if (mix.unavailable) throw new Error(mix.unavailable);
    const series = [
      { id: 'base', label: 'Existing revenue', color: 'var(--series-1)' },
      { id: 'growth', label: 'Existing growth', color: 'var(--series-2)' },
      { id: 'netNew', label: 'New logos', color: 'var(--series-3)' },
    ];
    const groups =
      divisionCode === CONSOLIDATED_CODE
        ? divisionGroups(session.bundle.config, mix.lines.map((line) => line.key)).map((group) =>
            sumLines(`GROUP:${group.name}`, groupLabel(group), mix.lines.filter((line) => group.divisions.includes(line.key))),
          )
        : [];
    const definition =
      mix.setUpDatesLoaded
        ? 'Existing revenue: what customers already in QuickBooks before the period billed in the same months last year. Existing growth: what they bill now less that (net). New logos: accounts set up in QuickBooks inside the period. They add up to revenue.'
        : 'Existing revenue: what existing customers billed in the same months last year. Existing growth: what they bill now less that (net). New logos (provisional): customers billing for the first time; the day each was set up in QuickBooks has not been read yet. They add up to revenue.';
    if (widget.display === 'table') {
      const money = (n: number) => formatNumber(n, 'currency');
      return {
        id: widget.id,
        width: widget.width,
        type: widget.type,
        kind: 'table',
        title: widget.title ?? 'Revenue mix by business line',
        subtitle: this.input.period.label,
        columns: ['Business line', 'Existing revenue', 'Existing growth', 'New logos', 'Revenue'].map((label, i) => ({ label, align: i ? 'right' : 'left' })),
        rows: [...mix.lines, ...groups, ...(divisionCode === CONSOLIDATED_CODE ? [mix.total] : [])].map((line) => ({
          strong: line.key === 'ARG_TOTAL' || line.key.startsWith('GROUP:'),
          cells: [line.label, money(line.existingBase), money(line.existingGrowth), money(line.netNew), money(line.total)],
        })),
        note: definition,
      };
    }
    const chart: ChartCardProps =
      widget.display === 'byMonth'
        ? {
            title: widget.title ?? 'Revenue mix by month',
            subtitle: this.input.period.label,
            series,
            data: mix.byMonth.map((point) => ({ x: point.month, xLabel: formatMonthShort(point.month as MonthKey), base: point.base, growth: point.growth, netNew: point.netNew })),
            form: 'stackedBar',
            valueFormat: 'currency',
            height: 280,
            definition,
          }
        : {
            title: widget.title ?? 'Revenue mix by business line',
            subtitle: this.input.period.label,
            series,
            data: [...mix.lines, ...groups]
              .filter((line) => Math.abs(line.total) >= Math.abs(mix.total.total) * 0.01)
              .map((line) => ({ x: line.key, xLabel: line.label, base: line.existingBase, growth: line.existingGrowth, netNew: line.netNew })),
            form: 'stackedBar',
            valueFormat: 'currency',
            height: 280,
            definition,
          };
    return { id: widget.id, width: widget.width, type: widget.type, kind: 'chart', chart };
  }

  /** One read per dashboard, however many billing widgets it holds. */
  private ownerAccounts: Promise<OwnerAccounts> | null = null;

  private async accountBilling(widget: Extract<Widget, { type: 'accountBilling' }>): Promise<RenderedWidget> {
    const { db, session, user, filters, period } = this.input;
    if (!seesBilling(user)) {
      throw new Error('Billing by account comes with the Account billing dashboard, which your access does not include.');
    }
    if (!session.consolidatedAvailable) throw new Error('Billing by customer covers the whole company; it is shown to people who can see ARG Total.');
    this.ownerAccounts ??= loadOwnerAccounts(db, session, {
      owners: filters.owners ?? null,
      start: period.start,
      endExclusive: period.endExclusive,
      linesOfBusiness: filters.linesOfBusiness ?? null,
    });
    const model = await this.ownerAccounts;
    if (model.unavailable) throw new Error(model.unavailable);

    const standing = { won: 'WON', open: 'OPEN', lost: 'LOST', noDeal: 'NO_DEAL' } as const;
    const rows = widget.stage === 'all' ? model.rows : model.rows.filter((row) => row.standing === standing[widget.stage as keyof typeof standing]);
    const whose = filters.owners?.length ? filters.owners.join(', ') : 'every salesperson';
    const scope = `${whose} · ${ACCOUNT_STAGE_LABELS[widget.stage].toLowerCase()}${filters.linesOfBusiness?.length ? ` · Line of Business ${filters.linesOfBusiness.join(', ')}` : ''}`;
    if (!rows.length) {
      throw new Error(
        `No HubSpot account fits: ${scope}. An account is a salesperson's when they own a deal on it, at any stage, or own the company in HubSpot.`,
      );
    }

    // Two HubSpot accounts on one QuickBooks customer are added up once.
    const seen = new Set<string>();
    const counted = rows.filter((row) => {
      if (!row.billingKey) return true;
      if (seen.has(row.billingKey)) return false;
      seen.add(row.billingKey);
      return true;
    });
    const money = (n: number) => formatNumber(n, 'currency');
    const billed = counted.reduce((sum, row) => sum + row.billed, 0);
    const prior = counted.reduce((sum, row) => sum + row.billedPriorYear, 0);
    const matched = rows.filter((row) => row.match.customerId).length;
    const unmatched = rows.length - matched;
    const priorNote = model.priorYearPartial ? ` QuickBooks invoices are held from ${model.invoicesFrom}, so last year is partial.` : '';
    const base = { id: widget.id, width: widget.width, type: widget.type };

    if (widget.display === 'total') {
      const change = billed - prior;
      return {
        ...base,
        kind: 'tile',
        title: widget.title ?? 'Billed on their accounts',
        value: money(billed),
        detail: `${counted.filter((row) => row.billed > 0).length} of ${rows.length} accounts billed${model.priorYearPartial ? '' : ` · ${change >= 0 ? '+' : ''}${money(change)} vs the same period last year`}`,
        tone: model.priorYearPartial || change === 0 ? 'neutral' : change > 0 ? 'good' : 'bad',
        note: `${scope} · ${period.label}`,
      };
    }
    if (widget.display === 'byMonth') {
      const months = rows[0]!.monthly.map((point) => point.month);
      return {
        ...base,
        kind: 'chart',
        chart: {
          title: widget.title ?? 'Billed by month',
          subtitle: `${scope} · ${period.label}`,
          series: [{ id: 'billed', label: 'Billed', color: SERIES_SLOTS[0]! }],
          data: months.map((month, index) => ({
            x: month,
            xLabel: formatMonthShort(`${month}-01` as MonthKey),
            billed: counted.reduce((sum, row) => sum + row.monthly[index]!.billed, 0),
          })),
          form: 'bar',
          valueFormat: 'currency',
          height: 280,
          definition: 'QuickBooks invoices less credit memos, excluding sales tax, for the customers matched to these HubSpot accounts.',
        },
      };
    }

    const shown = rows.slice(0, widget.limit);
    return {
      ...base,
      kind: 'table',
      title: widget.title ?? 'Billing by account',
      subtitle: `${scope} · ${period.label} · ${shown.length < rows.length ? `top ${shown.length} of ${rows.length}` : `${rows.length} account${rows.length === 1 ? '' : 's'}`}`,
      columns: [
        { label: 'Account', align: 'left' },
        { label: 'HubSpot stage', align: 'left' },
        { label: 'QuickBooks customer', align: 'left' },
        { label: 'Billed', align: 'right' },
        { label: 'Same period last year', align: 'right' },
        { label: 'Last invoice', align: 'right' },
      ],
      rows: [
        ...shown.map((row) => ({
          cells: [
            row.account,
            row.stages.join(', ') || STANDING_LABEL[row.standing],
            row.match.customerName
              ? `${row.match.customerName}${row.countedWith ? ` (counted with ${row.countedWith})` : ''}`
              : row.match.method === 'REJECTED'
                ? 'None (decided in Admin)'
                : row.match.suggestions.length
                  ? `Not matched. Similar: ${row.match.suggestions.slice(0, 2).map((s) => s.name).join(', ')}`
                  : 'Not matched',
            row.match.customerId ? money(row.billed) : '—',
            row.match.customerId ? money(row.billedPriorYear) : '—',
            row.lastInvoice ?? '—',
          ],
        })),
        { strong: true, cells: ['Total', '', `${matched} matched`, money(billed), money(prior), ''] },
      ],
      note: `Every account counts whatever its HubSpot stage.${unmatched ? ` ${unmatched} not matched to a QuickBooks customer, so ${unmatched === 1 ? 'its' : 'their'} billing is not included: match ${unmatched === 1 ? 'it' : 'them'} on Account billing → All HubSpot accounts.` : ''}${priorNote}`,
    };
  }
}
