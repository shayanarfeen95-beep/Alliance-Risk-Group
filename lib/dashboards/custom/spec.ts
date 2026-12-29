import { z } from 'zod';

/**
 * Custom dashboards — the spec.
 *
 * "Upgrade the views … it can create real dashboards according to the
 * condition, a big dashboard like others, custom things with filters, and AI
 * can also create it — like BI tools." A dashboard is a list of widgets on a
 * grid plus dashboard-wide filters. It stores WHAT to show, never a number:
 * every widget is resolved on open through the same definitions as the
 * built-in pages (the KPI registry, the P&L as QuickBooks prints it, the
 * HubSpot deal records, the revenue mix), for the reader's own access.
 *
 * Shared by the server (validation, execution), the builder in the browser
 * and the assistant's tools — so it imports nothing server-only.
 */

export const WIDGET_WIDTHS = ['third', 'half', 'twoThirds', 'full'] as const;
export type WidgetWidth = (typeof WIDGET_WIDTHS)[number];
export const WIDTH_LABELS: Record<WidgetWidth, string> = {
  third: '1/3',
  half: '1/2',
  twoThirds: '2/3',
  full: 'Full',
};

export const DEAL_GROUPS = ['none', 'stage', 'owner', 'source', 'pipeline', 'month', 'lineOfBusiness', 'status'] as const;
export const DEAL_GROUP_LABELS: Record<(typeof DEAL_GROUPS)[number], string> = {
  none: 'No grouping (one number)',
  stage: 'Stage',
  owner: 'Salesperson',
  source: 'Lead source',
  pipeline: 'Pipeline',
  month: 'Month',
  lineOfBusiness: 'Line of Business',
  status: 'Won / lost / open',
};
export const DEAL_STATUSES = ['all', 'open', 'won', 'lost', 'closed'] as const;
export const DEAL_STATUS_LABELS: Record<(typeof DEAL_STATUSES)[number], string> = {
  all: 'All deals',
  open: 'Open',
  won: 'Closed won',
  lost: 'Closed lost',
  closed: 'Closed (won or lost)',
};
export const DEAL_MEASURES = ['amount', 'count', 'average'] as const;
export const DEAL_MEASURE_LABELS: Record<(typeof DEAL_MEASURES)[number], string> = {
  amount: 'Total amount',
  count: 'Number of deals',
  average: 'Average deal size',
};
export const CHART_FORMS = ['bar', 'horizontalBar', 'stackedBar', 'line', 'area', 'table'] as const;
export const CHART_FORM_LABELS: Record<(typeof CHART_FORMS)[number], string> = {
  bar: 'Bars',
  horizontalBar: 'Horizontal bars',
  stackedBar: 'Stacked bars',
  line: 'Line',
  area: 'Area',
  table: 'Table',
};

export const ACCOUNT_STAGES = ['all', 'won', 'open', 'lost', 'noDeal'] as const;
export const ACCOUNT_STAGE_LABELS: Record<(typeof ACCOUNT_STAGES)[number], string> = {
  all: 'Every account, any stage',
  won: 'Accounts with a closed won deal',
  open: 'Accounts with only open deals',
  lost: 'Accounts with only lost deals',
  noDeal: 'Accounts with no deal',
};

const id = z.string().min(1).max(40);
const title = z.string().max(120).optional();
const width = z.enum(WIDGET_WIDTHS).default('half');

/** One headline number from the KPI registry, with its comparison. */
const KpiWidget = z
  .object({
    type: z.literal('kpi'),
    id,
    title,
    width: z.enum(WIDGET_WIDTHS).default('third'),
    kpi: z.string().min(1).max(60),
    /** Against the same period last year (default), the period before, or nothing. */
    compare: z.enum(['prior_year', 'prior_period', 'none']).default('prior_year'),
  })
  .strict();

/** KPI registry metrics over the period's months, or across divisions. */
const TrendWidget = z
  .object({
    type: z.literal('trend'),
    id,
    title,
    width,
    kpis: z.array(z.string().min(1).max(60)).min(1).max(4),
    by: z.enum(['month', 'division']).default('month'),
    form: z.enum(['bar', 'stackedBar', 'line', 'area', 'table']).default('line'),
  })
  .strict();

/** HubSpot deals in the period, measured and grouped. */
const DealsWidget = z
  .object({
    type: z.literal('deals'),
    id,
    title,
    width,
    measure: z.enum(DEAL_MEASURES).default('amount'),
    groupBy: z.enum(DEAL_GROUPS).default('none'),
    /** Overrides the dashboard's deal status for this widget. */
    status: z.enum(DEAL_STATUSES).optional(),
    /** Which date puts a deal in the period. Open deals have no close yet and always count. */
    dateField: z.enum(['closedate', 'createdate']).default('closedate'),
    form: z.enum(CHART_FORMS).default('bar'),
    /** Show only the largest N groups (the rest as "Other"). */
    limit: z.number().int().min(3).max(50).optional(),
  })
  .strict();

/** A sortable list of the deals themselves, each opening its detail. */
const DealListWidget = z
  .object({
    type: z.literal('dealList'),
    id,
    title,
    width: z.enum(WIDGET_WIDTHS).default('full'),
    status: z.enum(DEAL_STATUSES).optional(),
    dateField: z.enum(['closedate', 'createdate']).default('closedate'),
    sort: z.enum(['amount', 'closedate', 'createdate']).default('amount'),
    limit: z.number().int().min(5).max(200).default(25),
  })
  .strict();

/** The P&L for the period, as QuickBooks prints it, against last year. */
const PlWidget = z
  .object({
    type: z.literal('pl'),
    id,
    title,
    width,
    compare: z.enum(['prior_year', 'none']).default('prior_year'),
  })
  .strict();

/** Existing revenue, existing growth and new logos by business line. */
const RevenueMixWidget = z
  .object({
    type: z.literal('revenueMix'),
    id,
    title,
    width,
    display: z.enum(['byLine', 'byMonth', 'table']).default('byLine'),
  })
  .strict();

/** What QuickBooks billed each HubSpot account, whatever stage its deals are at. */
const AccountBillingWidget = z
  .object({
    type: z.literal('accountBilling'),
    id,
    title,
    width: z.enum(WIDGET_WIDTHS).default('full'),
    display: z.enum(['accounts', 'byMonth', 'total']).default('accounts'),
    /** Which accounts, by where their HubSpot deals stand. */
    stage: z.enum(ACCOUNT_STAGES).default('all'),
    limit: z.number().int().min(5).max(300).default(100),
  })
  .strict();

/** A heading or a note, in plain words. */
const TextWidget = z
  .object({
    type: z.literal('text'),
    id,
    title,
    width: z.enum(WIDGET_WIDTHS).default('full'),
    body: z.string().max(2000).default(''),
  })
  .strict();

export const WidgetSchema = z.discriminatedUnion('type', [
  KpiWidget,
  TrendWidget,
  DealsWidget,
  DealListWidget,
  PlWidget,
  RevenueMixWidget,
  AccountBillingWidget,
  TextWidget,
]);
export type Widget = z.infer<typeof WidgetSchema>;
export type WidgetType = Widget['type'];

/**
 * The QuickBooks data a widget needs, which comes with the person's dashboards
 * (lib/auth/pages.ts): 'pl' with Executive, Finance or Forecast; 'revenueMix'
 * with Revenue mix; 'billing' with Account billing. KPI widgets need 'pl' only for a QuickBooks or budget KPI.
 */
export type DataNeed = 'pl' | 'revenueMix' | 'billing';
export type DataAccess = Record<DataNeed, boolean>;

export const WIDGET_TYPE_LABELS: Record<WidgetType, { label: string; hint: string; needs: DataNeed | null }> = {
  kpi: { label: 'Headline number', hint: 'One KPI with its comparison', needs: null },
  trend: { label: 'KPI chart', hint: 'KPIs month by month, or by division', needs: null },
  deals: { label: 'Deals chart', hint: 'HubSpot deals grouped and measured', needs: null },
  dealList: { label: 'Deal list', hint: 'The deals themselves, sortable', needs: null },
  pl: { label: 'Profit & loss', hint: 'P&L for the period vs last year', needs: 'pl' },
  revenueMix: { label: 'Revenue mix', hint: 'Existing, growth and new logos', needs: 'revenueMix' },
  accountBilling: { label: 'Billing by account', hint: 'What QuickBooks billed each HubSpot account, at any stage', needs: 'billing' },
  text: { label: 'Text', hint: 'A heading or a note', needs: null },
};

/** Whether a person with this access may have a widget of this type. */
export function widgetAllowed(type: WidgetType, access: DataAccess): boolean {
  const need = WIDGET_TYPE_LABELS[type].needs;
  return need === null || access[need];
}

/**
 * Filters across the whole dashboard. The period and division come from the
 * controls at the top of the app (and default from `period` here); the deal
 * filters narrow every deal widget at once.
 */
export const DashboardFiltersSchema = z
  .object({
    /** The period the dashboard opens on. A person can change it at the top. */
    period: z
      .object({
        preset: z.enum(['this_month', 'last_month', 'last_3_months', 'last_6_months', 'last_12_months', 'ytd', 'last_year', 'custom']).default('ytd'),
        from: z.string().regex(/^\d{4}-\d{2}$/).optional(),
        to: z.string().regex(/^\d{4}-\d{2}$/).optional(),
      })
      .strict()
      .optional(),
    owners: z.array(z.string().max(80)).max(30).optional(),
    linesOfBusiness: z.array(z.string().max(80)).max(10).optional(),
    sources: z.array(z.string().max(80)).max(30).optional(),
    pipelines: z.array(z.string().max(80)).max(10).optional(),
    dealStatus: z.enum(DEAL_STATUSES).optional(),
  })
  .strict();
export type DashboardFilters = z.infer<typeof DashboardFiltersSchema>;

export const DashboardSpecSchema = z
  .object({
    version: z.literal(1).default(1),
    filters: DashboardFiltersSchema.default({}),
    widgets: z.array(WidgetSchema).max(30),
  })
  .strict();
export type DashboardSpec = z.infer<typeof DashboardSpecSchema>;

export class DashboardSpecError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DashboardSpecError';
  }
}

/** Parses a spec, or says exactly what is wrong with it. */
export function parseDashboardSpec(raw: unknown): DashboardSpec {
  const parsed = DashboardSpecSchema.safeParse(raw);
  if (!parsed.success) {
    throw new DashboardSpecError(
      `The dashboard was rejected: ${parsed.error.issues
        .slice(0, 8)
        .map((issue) => `${issue.path.join('.') || 'spec'}: ${issue.message}`)
        .join('; ')}`,
    );
  }
  // Widget ids must be unique: they are how a widget is edited or removed.
  const seen = new Set<string>();
  const widgets = parsed.data.widgets.map((widget, index) => {
    let wid = widget.id;
    while (seen.has(wid)) wid = `${widget.id}-${index}`;
    seen.add(wid);
    return { ...widget, id: wid };
  });
  return { ...parsed.data, widgets };
}

export function newWidgetId(type: WidgetType): string {
  return `${type}-${Math.random().toString(36).slice(2, 8)}`;
}

// ---------------------------------------------------------------------------
// Templates — a finished dashboard in one click
// ---------------------------------------------------------------------------

export interface DashboardTemplate {
  id: string;
  name: string;
  description: string;
  /** The data the template's widgets need (see DataNeed). */
  needs: DataNeed[];
  spec: DashboardSpec;
}

export const DASHBOARD_TEMPLATES: DashboardTemplate[] = [
  {
    id: 'sales-leadership',
    name: 'Sales leadership',
    description: 'Bookings, pipeline by stage and salesperson, lead sources and the open deals that matter.',
    needs: [],
    spec: {
      version: 1,
      filters: { period: { preset: 'ytd' } },
      widgets: [
        { type: 'deals', id: 'booked', title: 'Booked (closed won)', width: 'third', measure: 'amount', groupBy: 'none', status: 'won', dateField: 'closedate', form: 'bar' },
        { type: 'deals', id: 'won-count', title: 'Deals won', width: 'third', measure: 'count', groupBy: 'none', status: 'won', dateField: 'closedate', form: 'bar' },
        { type: 'deals', id: 'open-pipe', title: 'Open pipeline', width: 'third', measure: 'amount', groupBy: 'none', status: 'open', dateField: 'closedate', form: 'bar' },
        { type: 'deals', id: 'booked-month', title: 'Booked by month', width: 'twoThirds', measure: 'amount', groupBy: 'month', status: 'won', dateField: 'closedate', form: 'bar' },
        { type: 'deals', id: 'win-loss', title: 'Won, lost and open', width: 'third', measure: 'count', groupBy: 'status', dateField: 'createdate', form: 'bar' },
        { type: 'deals', id: 'pipe-stage', title: 'Open pipeline by stage', width: 'half', measure: 'amount', groupBy: 'stage', status: 'open', dateField: 'closedate', form: 'horizontalBar' },
        { type: 'deals', id: 'booked-owner', title: 'Booked by salesperson', width: 'half', measure: 'amount', groupBy: 'owner', status: 'won', dateField: 'closedate', form: 'horizontalBar', limit: 12 },
        { type: 'deals', id: 'created-source', title: 'New deals by lead source', width: 'half', measure: 'count', groupBy: 'source', status: 'all', dateField: 'createdate', form: 'horizontalBar', limit: 12 },
        { type: 'deals', id: 'avg-owner', title: 'Average won deal by salesperson', width: 'half', measure: 'average', groupBy: 'owner', status: 'won', dateField: 'closedate', form: 'horizontalBar', limit: 12 },
        { type: 'dealList', id: 'big-open', title: 'Largest open deals', width: 'full', status: 'open', dateField: 'closedate', sort: 'amount', limit: 25 },
      ],
    },
  },
  {
    id: 'finance-overview',
    name: 'Finance overview',
    description: 'Revenue, margins and profit for the period against last year, the P&L, and revenue by division.',
    needs: ['pl'],
    spec: {
      version: 1,
      filters: { period: { preset: 'ytd' } },
      widgets: [
        { type: 'kpi', id: 'rev', width: 'third', kpi: 'revenue', compare: 'prior_year' },
        { type: 'kpi', id: 'gp', width: 'third', kpi: 'gross_profit', compare: 'prior_year' },
        { type: 'kpi', id: 'np', width: 'third', kpi: 'net_profit', compare: 'prior_year' },
        { type: 'trend', id: 'rev-trend', title: 'Revenue, gross profit and net profit by month', width: 'twoThirds', kpis: ['revenue', 'gross_profit', 'net_profit'], by: 'month', form: 'line' },
        { type: 'pl', id: 'pl', title: 'Profit & loss', width: 'third', compare: 'prior_year' },
        { type: 'trend', id: 'rev-div', title: 'Revenue by division', width: 'half', kpis: ['revenue'], by: 'division', form: 'bar' },
        { type: 'trend', id: 'np-div', title: 'Net profit by division', width: 'half', kpis: ['net_profit'], by: 'division', form: 'bar' },
      ],
    },
  },
  {
    id: 'growth',
    name: 'Growth & new business',
    description: 'Existing revenue, growth and new logos by business line and month, next to bookings and new deals.',
    needs: ['revenueMix'],
    spec: {
      version: 1,
      filters: { period: { preset: 'ytd' } },
      widgets: [
        { type: 'revenueMix', id: 'mix-line', title: 'Revenue mix by business line', width: 'half', display: 'byLine' },
        { type: 'revenueMix', id: 'mix-month', title: 'Revenue mix by month', width: 'half', display: 'byMonth' },
        { type: 'revenueMix', id: 'mix-table', title: 'By business line', width: 'full', display: 'table' },
        { type: 'deals', id: 'booked-month', title: 'Booked by month', width: 'half', measure: 'amount', groupBy: 'month', status: 'won', dateField: 'closedate', form: 'bar' },
        { type: 'deals', id: 'new-deals', title: 'New deals created by month', width: 'half', measure: 'count', groupBy: 'month', status: 'all', dateField: 'createdate', form: 'line' },
      ],
    },
  },
  {
    id: 'rep-scorecard',
    name: 'Salesperson scorecard',
    description: 'One salesperson’s bookings, pipeline, deals and what their accounts were billed — pick the person in the filters.',
    needs: [],
    spec: {
      version: 1,
      filters: { period: { preset: 'ytd' } },
      widgets: [
        { type: 'text', id: 'how', width: 'full', body: 'Choose a salesperson in the filter above; every widget follows it.' },
        { type: 'deals', id: 'booked', title: 'Booked', width: 'third', measure: 'amount', groupBy: 'none', status: 'won', dateField: 'closedate', form: 'bar' },
        { type: 'deals', id: 'open', title: 'Open pipeline', width: 'third', measure: 'amount', groupBy: 'none', status: 'open', dateField: 'closedate', form: 'bar' },
        { type: 'deals', id: 'avg', title: 'Average won deal', width: 'third', measure: 'average', groupBy: 'none', status: 'won', dateField: 'closedate', form: 'bar' },
        { type: 'deals', id: 'month', title: 'Booked by month', width: 'half', measure: 'amount', groupBy: 'month', status: 'won', dateField: 'closedate', form: 'bar' },
        { type: 'deals', id: 'stage', title: 'Open deals by stage', width: 'half', measure: 'count', groupBy: 'stage', status: 'open', dateField: 'closedate', form: 'horizontalBar' },
        { type: 'dealList', id: 'list', title: 'All their deals', width: 'full', status: 'all', dateField: 'createdate', sort: 'createdate', limit: 50 },
        { type: 'accountBilling', id: 'billed', title: 'Billed on their accounts', width: 'full', display: 'accounts', stage: 'all', limit: 100 },
      ],
    },
  },
];

/**
 * The JSON schema the assistant is given to build a dashboard. Mirrors the Zod
 * schema above, which still validates whatever the model sends.
 */
export function dashboardSpecJsonSchema(kpiIds: string[]): Record<string, unknown> {
  const width = { type: 'string', enum: [...WIDGET_WIDTHS], description: 'third (headline numbers), half (most charts), twoThirds, full (tables, lists, wide charts). A row holds 3 thirds, 2 halves, or a third + two thirds.' };
  const status = { type: 'string', enum: [...DEAL_STATUSES] };
  return {
    type: 'object',
    additionalProperties: false,
    required: ['widgets'],
    properties: {
      filters: {
        type: 'object',
        additionalProperties: false,
        description: 'Dashboard-wide filters. Every deal widget follows the deal filters; the period applies to every widget.',
        properties: {
          period: {
            type: 'object',
            additionalProperties: false,
            properties: {
              preset: { type: 'string', enum: ['this_month', 'last_month', 'last_3_months', 'last_6_months', 'last_12_months', 'ytd', 'last_year', 'custom'] },
              from: { type: 'string', description: 'YYYY-MM, with preset custom' },
              to: { type: 'string', description: 'YYYY-MM, with preset custom' },
            },
          },
          owners: { type: 'array', items: { type: 'string' }, description: 'Salesperson names exactly as on deals.' },
          linesOfBusiness: { type: 'array', items: { type: 'string' }, description: 'HubSpot Line of Business values, e.g. "Background Checks".' },
          sources: { type: 'array', items: { type: 'string' } },
          pipelines: { type: 'array', items: { type: 'string' }, description: 'e.g. "Sales Pipeline".' },
          dealStatus: status,
        },
      },
      widgets: {
        type: 'array',
        maxItems: 30,
        description:
          'Laid out left to right, top to bottom. Lead with 3 headline numbers (width third), then charts (half / twoThirds), then tables and deal lists (full). 6–12 widgets make a good dashboard.',
        items: {
          type: 'object',
          required: ['type', 'id'],
          properties: {
            type: {
              type: 'string',
              enum: ['kpi', 'trend', 'deals', 'dealList', 'pl', 'revenueMix', 'accountBilling', 'text'],
              description:
                'kpi: one KPI registry number with comparison. trend: KPI registry metrics by month or division. deals: HubSpot deals measured (amount/count/average) and grouped. dealList: the deals themselves. pl: the P&L for the period vs last year (QuickBooks). revenueMix: existing revenue, growth and new logos (QuickBooks). accountBilling: what QuickBooks billed each HubSpot account in the period, whatever its deal stage — follows the salesperson and Line of Business filters; use it for "what was billed on X\'s accounts". text: a heading or note.',
            },
            id: { type: 'string', description: 'Short unique id, e.g. "booked-by-month".' },
            title: { type: 'string', description: 'Shown on the widget. Optional for kpi (the KPI name is used).' },
            width,
            kpi: { type: 'string', enum: kpiIds, description: 'kpi widgets: the KPI id.' },
            compare: { type: 'string', enum: ['prior_year', 'prior_period', 'none'], description: 'kpi: comparison. pl: prior_year or none.' },
            kpis: { type: 'array', items: { type: 'string', enum: kpiIds }, maxItems: 4, description: 'trend widgets: 1–4 KPI ids of similar scale.' },
            by: { type: 'string', enum: ['month', 'division'], description: 'trend: x axis.' },
            form: { type: 'string', enum: [...CHART_FORMS], description: 'Chart form. horizontalBar for named groups (stages, people, sources); line/area for months; table when exact values matter.' },
            measure: { type: 'string', enum: [...DEAL_MEASURES], description: 'deals: what is measured.' },
            groupBy: { type: 'string', enum: [...DEAL_GROUPS], description: 'deals: none = one headline number.' },
            status: { ...status, description: 'deals / dealList: which deals (overrides the dashboard filter).' },
            dateField: { type: 'string', enum: ['closedate', 'createdate'], description: 'deals / dealList: closedate for bookings and pipeline, createdate for new deals.' },
            limit: { type: 'integer', description: 'deals: largest N groups; dealList and accountBilling: rows.' },
            sort: { type: 'string', enum: ['amount', 'closedate', 'createdate'], description: 'dealList: order.' },
            display: { type: 'string', enum: ['byLine', 'byMonth', 'table', 'accounts', 'total'], description: 'revenueMix: byLine, byMonth or table. accountBilling: accounts (table, default), byMonth (chart) or total (one number).' },
            stage: { type: 'string', enum: [...ACCOUNT_STAGES], description: 'accountBilling: which accounts by deal stage; default all.' },
            body: { type: 'string', description: 'text: the words.' },
          },
        },
      },
    },
  };
}

/** The query that opens a dashboard on the period it was saved with. */
export function periodQuery(filters: DashboardFilters): Record<string, string> {
  const period = filters.period;
  if (period?.preset === 'custom' && period.from && period.to) return { range: 'custom', from: period.from, to: period.to };
  return { range: period?.preset ?? 'ytd' };
}

/** A link to a dashboard, opening on its saved period. */
export function dashboardHref(dashboard: { id: string; spec: { filters: DashboardFilters } }, extra: Record<string, string> = {}): string {
  return `/dashboards/${dashboard.id}?${new URLSearchParams({ ...periodQuery(dashboard.spec.filters), ...extra }).toString()}`;
}
