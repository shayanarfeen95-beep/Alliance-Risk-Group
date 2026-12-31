import 'server-only';
import { and, desc, eq, sql } from 'drizzle-orm';
import Decimal from 'decimal.js';
import type { Database } from '@/lib/db/client';
import * as t from '@/lib/db/schema';
import { can } from '@/lib/auth/scope';
import type { SessionUser } from '@/lib/auth/session';
import { seesBilling, seesFinancials, seesRevenueMix } from '@/lib/auth/pages';
import { formatMonth, monthRange, addMonths, type MonthKey } from '@/lib/semantic/periods';
import { KPI_REGISTRY, getKpiDefinition, isSpecKpi, preferredBudgetScenario } from '@/lib/semantic/registry';
import { openSemanticSession, resolveKpi, scopeFor, scopeLabel, CONSOLIDATED_CODE, type SemanticSession } from '@/lib/semantic/resolve';
import { loadFinance, type Figure } from '@/lib/dashboards/finance';
import { buildDivisionColorMap } from '@/lib/charts/colors';
import { formatNumber } from '@/lib/format';
import {
  PL_FIELDS_ALL,
  companyPl,
  emptyPl,
  hasPl,
  isOtherClassCode,
  key,
  netOperatingIncomeOf,
  netOtherIncomeOf,
  netProfitOf,
  qboPrintedPl,
  sumPl,
  sumPlOverMonths,
} from '@/lib/semantic/facts';
import { connectorStatuses, getConnector, type SourceSystemCode } from '@/lib/connectors';
import { executeViewSpec, viewSpecJsonSchema, ViewSpecError } from './viewspec';
import { evidenceNumbers } from './figure-check';
import { loadRevenueMix, sumLines } from '@/lib/billing/revenue-mix';
import { loadOwnerAccounts, STANDING_LABEL } from '@/lib/billing/by-owner';
import { accountsAcross, accountsIn, classificationOf, setUpLabel, MIX_BUCKET_LABELS, MIX_BUCKETS } from '@/lib/billing/mix-accounts';
import { divisionGroups, groupLabel } from '@/lib/division-groups';
import { SHAREPOINT_TOOLS, confirmSharePointPlan } from './sharepoint-tools';
import { DASHBOARD_TOOLS } from './dashboard-tools';
import { executeSavedView, pipelineViewJsonSchema } from '@/lib/views/spec';
import { listViews, saveView } from '@/lib/views/store';
import type { ChartCardProps } from '@/components/charts/chart-card';
import { scopeLeadership } from '@/lib/dashboards/leadership-scope';
import { loadLeadership2026, type MonthlySeries } from '@/lib/dashboards/leadership-2026';
import { companyNames, toDealRow } from '@/lib/dashboards/deal-rows';
import { hasOption } from '@/lib/connectors/hubspot-fields';
import {
  CONTRACT_MONTHS,
  STATUS_LABEL as BILLING_STATUS_LABEL,
  loadAccountBilling,
  type BillingStatus,
} from '@/lib/billing/accounts';

/**
 * The agent's tools.
 *
 * Two things are true of this list and are the whole design:
 *
 *   1. There is no raw-SQL tool and no free-text number path. Every read goes
 *      through `resolveKpi`, the same function the dashboards call. The agent is
 *      structurally incapable of computing a metric a second, different way.
 *
 *   2. There is no write tool for QuickBooks or HubSpot. Sources are read-only
 *      by absence, not by a flag someone could flip (§2 Rule 7).
 *
 * Ingestion tools exist, but they plan and preview; nothing is committed until a
 * human confirms, and every commit is one reversible `load_run`.
 */

export interface ToolContext {
  /**
   * The connection the caller opened. Tools never reach for the global
   * singleton: the agent must read and write the same database its semantic
   * session was loaded from, or a preview and its confirmation can land in two
   * different places.
   */
  db: Database;
  user: SessionUser;
  session: SemanticSession;
  conversationId: string | null;
  /** Tool results and the user's own words so far: the figures `calculate` may use. */
  evidence?: string[];
}

export interface ToolOutcome {
  /** Returned to the model as the tool result. */
  result: unknown;
  /** A resolved chart to render in the transcript. */
  view?: ChartCardProps;
  /** A pending write awaiting human confirmation. */
  pendingAction?: { id: string; label: string; detail: string };
  /** One line describing what happened, shown as agent activity. */
  activity?: string;
  /** A page to open — e.g. the dashboard a tool just built — shown as a button under the answer. */
  link?: { href: string; label: string };
  citations?: Array<{ label: string; value: string; source: string; periodMonth?: string; divisionCode?: string }>;
}

export interface ToolDefinition {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  run(input: Record<string, unknown>, context: ToolContext): Promise<ToolOutcome>;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const DIVISION_ARG = {
  type: 'string',
  description:
    'Division code, or "ARG_TOTAL" for the consolidated rollup. Defaults to the division the user is currently viewing.',
};

const MONTH_ARG = {
  type: 'string',
  description:
    'Reporting month as YYYY-MM. Defaults to the month the user is currently viewing.',
};

function normaliseMonth(value: unknown, fallback: MonthKey): MonthKey {
  if (typeof value !== 'string') return fallback;
  if (/^\d{4}-\d{2}$/.test(value)) return `${value}-01`;
  if (/^\d{4}-\d{2}-01$/.test(value)) return value;
  return fallback;
}

function divisionOf(value: unknown, context: ToolContext): string {
  if (typeof value !== 'string') {
    return context.session.consolidatedAvailable
      ? CONSOLIDATED_CODE
      : (context.session.visibleDivisions[0] ?? CONSOLIDATED_CODE);
  }
  return value;
}

/**
 * §11 Requirement 3: the tool returns a typed unavailable rather than a null,
 * so there is nothing for the model to guess from. It cannot mistake "no data"
 * for "zero" because it never receives a zero.
 */
function kpiPayload(session: SemanticSession, id: string, divisionCode: string, month: MonthKey, options?: Record<string, string | number | boolean>) {
  const result = resolveKpi(session, id, divisionCode, { month, options });

  if (result.unavailable) {
    return {
      metric: result.name,
      division: divisionCode,
      period: formatMonth(month),
      available: false as const,
      reason: result.unavailable.reason,
      explanation: result.unavailable.detail,
      instruction:
        'This figure is not available. Say so and explain why. Do not estimate, approximate, or substitute a different metric.',
    };
  }

  return {
    metric: result.name,
    division: divisionCode,
    period: formatMonth(month),
    available: true as const,
    value: result.formatted,
    rawValue: result.value!.toNumber(),
    periodState: result.periodState,
    preliminary: result.periodState === 'OPEN',
    higherIsBetter: result.higherIsBetter,
    citations: result.citations,
    verifyHref: result.verifyHref,
  };
}

// ---------------------------------------------------------------------------
// Read tools
// ---------------------------------------------------------------------------

const listKpis: ToolDefinition = {
  name: 'list_kpis',
  description:
    'List the metrics this system defines, with their formulas and sources. Call this when you are unsure whether a metric exists or what exactly it measures. Never answer about a metric that is not in this list.',
  input_schema: {
    type: 'object',
    properties: {
      category: {
        type: 'string',
        enum: ['finance', 'sales', 'marketing', 'operations', 'base'],
        description: 'Optional filter.',
      },
    },
  },
  async run(input) {
    const category = input.category as string | undefined;
    const items = KPI_REGISTRY.filter((k) => !category || k.category === category).map((k) => ({
      id: k.id,
      name: k.name,
      category: k.category,
      formula: k.formula,
      source: k.sourceSystem,
      higherIsBetter: k.higherIsBetter,
      isSpecificationKpi: isSpecKpi(k.id),
      notes: k.notes,
    }));
    return { result: { count: items.length, metrics: items } };
  },
};

const getKpi: ToolDefinition = {
  name: 'get_kpi',
  description:
    'Get one metric for one division and month. This is the only way to obtain a figure — never compute one yourself from other numbers.',
  input_schema: {
    type: 'object',
    required: ['metric'],
    properties: {
      metric: { type: 'string', description: 'Metric id from list_kpis.' },
      division: DIVISION_ARG,
      month: MONTH_ARG,
      options: {
        type: 'object',
        description:
          'Per-metric options. cash_runway accepts {"variant":"trailing_3m"}; budget_attainment accepts {"scenario":"QBO_BUDGET"|"MONTHLY_BUDGET"|"TENX"|"FORECAST" (omit for the default budget, QuickBooks first),"lineItem":"revenue"|"cogs"|"opex","scope":"month"|"ytd"}.',
        additionalProperties: true,
      },
    },
  },
  async run(input, context) {
    const month = normaliseMonth(input.month, context.session.period.month);
    const division = divisionOf(input.division, context);
    const payload = kpiPayload(
      context.session,
      String(input.metric),
      division,
      month,
      input.options as Record<string, string | number | boolean> | undefined,
    );
    return {
      result: payload,
      citations: payload.available ? payload.citations.map((c) => ({ ...c, source: String(c.source) })) : [],
      activity: `Read ${payload.metric} · ${division} · ${payload.period}`,
    };
  },
};

const comparePeriods: ToolDefinition = {
  name: 'compare_periods',
  description:
    'Compare one metric across two periods, or against budget. Returns both figures and the change, with the direction already judged for you — use the reported "assessment", never your own reading of whether the number went up.',
  input_schema: {
    type: 'object',
    required: ['metric'],
    properties: {
      metric: { type: 'string' },
      division: DIVISION_ARG,
      month: MONTH_ARG,
      against: {
        type: 'string',
        enum: ['prior_month', 'prior_year', 'budget', 'tenx'],
        description: 'What to compare to. Defaults to prior_month.',
      },
    },
  },
  async run(input, context) {
    const { session } = context;
    const month = normaliseMonth(input.month, session.period.month);
    const division = divisionOf(input.division, context);
    const metric = String(input.metric);
    const against = (input.against as string) ?? 'prior_month';

    const definition = getKpiDefinition(metric);
    if (!definition) {
      return { result: { error: `Unknown metric "${metric}". Call list_kpis first.` } };
    }

    if (against === 'budget' || against === 'tenx') {
      // The budget ARG measures against: QuickBooks' own when one is loaded.
      const scenario = against === 'tenx' ? 'TENX' : preferredBudgetScenario(session.bundle, session.period.fiscalYear);

      /**
       * Which budget lines this metric is made of.
       *
       * The budget carries three lines — revenue, COGS and OpEx. Gross and net
       * profit are derived from them by the same identity the rest of the system
       * uses, never imported, so a budgeted gross profit always equals budgeted
       * revenue minus budgeted COGS.
       *
       * Anything not on this list has no budget, and that is the whole answer.
       * This previously fell back to comparing REVENUE while labelling the
       * result with the requested metric's name. Asking for LITS gross profit
       * against budget in March 2026 returned revenue of $203,363 against the
       * revenue plan of $124,620 — titled "Gross Profit", at 163% attainment.
       * The real figures are gross profit of $123,919 against a gross-profit
       * plan of $44,425. Both the actual and the plan were the wrong line, and
       * nothing in the response said so. A wrong figure under a confident label
       * is the exact failure this system exists to prevent, and a silent
       * substitution is how it got there.
       */
      const COMPOSITION: Record<string, Array<{ lineItem: 'revenue' | 'cogs' | 'opex'; sign: 1 | -1 }>> = {
        revenue: [{ lineItem: 'revenue', sign: 1 }],
        cogs: [{ lineItem: 'cogs', sign: 1 }],
        opex: [{ lineItem: 'opex', sign: 1 }],
        gross_profit: [
          { lineItem: 'revenue', sign: 1 },
          { lineItem: 'cogs', sign: -1 },
        ],
        net_profit: [
          { lineItem: 'revenue', sign: 1 },
          { lineItem: 'cogs', sign: -1 },
          { lineItem: 'opex', sign: -1 },
        ],
      };

      const composition = COMPOSITION[metric];
      if (!composition) {
        return {
          result: {
            available: false,
            reason: 'NO_BUDGET_FOR_METRIC',
            explanation:
              `The budget carries revenue, COGS and OpEx. ${definition.name} is not budgeted and ` +
              `cannot be derived from those three, so there is no plan figure to compare against. ` +
              `Tell the user that plainly. Comparing ${definition.name} to a different line's ` +
              `budget would be a wrong number under a confident label.`,
            budgetedMetrics: Object.keys(COMPOSITION),
          },
        };
      }

      let actualTotal: number | null = 0;
      let budgetTotal: number | null = 0;

      for (const part of composition) {
        const attainment = resolveKpi(session, 'budget_attainment', division, {
          month,
          options: { scenario, lineItem: part.lineItem },
        });
        if (attainment.unavailable) {
          return {
            result: {
              available: false,
              reason: attainment.unavailable.reason,
              explanation: attainment.unavailable.detail,
            },
          };
        }
        const partActual = attainment.components?.actual?.toNumber();
        const partBudget = attainment.components?.budget?.toNumber();
        if (partActual === undefined || partBudget === undefined) {
          actualTotal = null;
          budgetTotal = null;
          break;
        }
        actualTotal = (actualTotal ?? 0) + part.sign * partActual;
        budgetTotal = (budgetTotal ?? 0) + part.sign * partBudget;
      }

      if (actualTotal === null || budgetTotal === null) {
        return {
          result: {
            available: false,
            reason: 'NO_DATA',
            explanation: `The ${scenario} figures for ${definition.name} could not be resolved.`,
          },
        };
      }

      const actual = actualTotal;
      const budget = budgetTotal;
      const variance = actual - budget;
      const favourable = variance === 0 ? null : definition.higherIsBetter ? variance > 0 : variance < 0;

      return {
        result: {
          metric: definition.name,
          division,
          period: formatMonth(month),
          // Named so they cannot be mistaken for one another. These are the
          // figures for THIS metric, not for any line it was derived from.
          actualLabel: `${definition.name} actual`,
          actual,
          planLabel: `${definition.name} plan`,
          plan: budget,
          attainmentPercent: budget === 0 ? null : actual / budget,
          varianceDollars: variance,
          derivedFrom:
            composition.length > 1
              ? composition
                  .map((part) => `${part.sign === 1 ? '+' : '−'}${part.lineItem}`)
                  .join(' ')
              : undefined,
          assessment:
            favourable === null ? 'unchanged' : favourable ? 'favourable' : 'unfavourable',
          directionNote: definition.higherIsBetter
            ? 'Higher is better for this line, so above plan is favourable.'
            : 'Lower is better for this line — above plan means overspending, which is unfavourable.',
          instruction:
            'Quote actual and plan as the figures for this metric. They are not revenue unless ' +
            'the metric is revenue.',
        },
        activity: `Compared ${definition.name} against ${scenario}`,
      };
    }

    const comparisonMonth =
      against === 'prior_year' ? addMonths(month, -12) : addMonths(month, -1);

    const current = kpiPayload(session, metric, division, month);
    const prior = kpiPayload(session, metric, division, comparisonMonth);

    if (!current.available || !prior.available) {
      return {
        result: {
          available: false,
          explanation: !current.available ? current.explanation : prior.explanation,
        },
      };
    }

    const delta = current.rawValue - prior.rawValue;
    const favourable = delta === 0 ? null : definition.higherIsBetter ? delta > 0 : delta < 0;

    return {
      result: {
        metric: definition.name,
        division,
        current: { period: current.period, value: current.value },
        comparison: { period: prior.period, value: prior.value },
        change: delta,
        assessment: favourable === null ? 'unchanged' : favourable ? 'favourable' : 'unfavourable',
        directionNote: definition.higherIsBetter
          ? 'Higher is better for this metric.'
          : 'Lower is better for this metric — an increase is unfavourable.',
      },
      activity: `Compared ${definition.name} · ${formatMonth(month)} vs ${formatMonth(comparisonMonth)}`,
    };
  },
};

/**
 * The P&L for any period, laid out as QuickBooks prints it.
 *
 * Westport, December 2026: "when I use Finance Tab and ask it to calculate YTD
 * #s it only shows November. I even tried to use the chat to ask it to fix it".
 * This used to read one month only. It now totals any span of months — a year,
 * year to date, a quarter, 2020 through 2025 — and at ARG Total sets every line
 * against what QuickBooks prints on its own Profit and Loss for those months.
 */
const getPlStatement: ToolDefinition = {
  name: 'get_pl_statement',
  description:
    'The profit and loss for ANY period — one month, year to date, a quarter, a full year, several years — laid out as QuickBooks prints it: Total Income (revenue), COGS (with direct payroll memo), Gross Profit, Operating Expenses (with administrative payroll memo), Net Operating Income, Other Income, Other Expenses (depreciation, amortization, interest; with a D&A memo), Net Other Income and Net Income (net profit), with margins, a split by year when the period spans years, and at ARG Total a line-by-line tie-out to the totals QuickBooks itself prints. Use for "YTD revenue/profit", "full year 2023 P&L", "2020 SHRC revenue", "does 2025 match QuickBooks", or any question about overall performance over a period. Pass from/to as YYYY-MM; for year to date use January of the year through the latest closed month.',
  input_schema: {
    type: 'object',
    properties: {
      division: DIVISION_ARG,
      from: { type: 'string', description: 'First month, YYYY-MM. Defaults to `month`, or the month on screen.' },
      to: { type: 'string', description: 'Last month, YYYY-MM. Defaults to `from`.' },
      month: { type: 'string', description: 'A single month, YYYY-MM (same as from = to).' },
    },
  },
  async run(input, context) {
    const onScreen = context.session.period.month;
    const single = normaliseMonth(input.month, onScreen);
    let from = normaliseMonth(input.from, single);
    let to = normaliseMonth(input.to, input.from ? from : single);
    if (to < from) [from, to] = [to, from];
    const months = monthRange(from, to).slice(0, 120);
    const division = divisionOf(input.division, context);
    const usd = (value: Decimal | number | null) =>
      value === null ? '—' : formatNumber(typeof value === 'number' ? value : value.toNumber(), 'currency_precise');

    // One session per calendar year: a session's facts reach about fifteen
    // months back from the month it is anchored on.
    const years = [...new Set(months.map((m) => m.slice(0, 4)))];
    type Totals = ReturnType<typeof sumPl>;
    const byYear: Array<{ year: string; months: MonthKey[]; pl: Totals; missing: MonthKey[]; printed: ReturnType<typeof qboPrintedPl> | null }> = [];
    for (const year of years) {
      const yearMonths = months.filter((m) => m.startsWith(year));
      const session = await sessionFor(context, yearMonths[yearMonths.length - 1]!);
      const divisions = scopeFor(session, division);
      const loaded = yearMonths.filter((m) => hasPl(session.bundle, m, divisions));
      byYear.push({
        year,
        months: yearMonths,
        pl: sumPlOverMonths(session.bundle, loaded, divisions),
        missing: yearMonths.filter((m) => !loaded.includes(m)),
        printed: division === CONSOLIDATED_CODE ? qboPrintedPl(session.bundle, loaded) : null,
      });
    }
    const total = emptyPl();
    for (const entry of byYear) for (const field of PL_FIELDS_ALL) total[field] = total[field].plus(entry.pl[field]);
    const missing = byYear.flatMap((entry) => entry.missing);
    if (missing.length === months.length) {
      return {
        result: {
          available: false,
          explanation: `No QuickBooks profit and loss is loaded for ${formatMonth(from)}${from === to ? '' : ` – ${formatMonth(to)}`}.`,
        },
      };
    }

    const statement = (pl: Totals) => {
      const gp = pl.revenue.minus(pl.cogs);
      const np = netProfitOf(pl);
      const share = (value: Decimal) => (pl.revenue.isZero() ? '—' : formatNumber(value.div(pl.revenue).toNumber(), 'percent'));
      return {
        totalIncome_revenue: usd(pl.revenue),
        costOfGoodsSold: usd(pl.cogs),
        'of which direct payroll (memo)': usd(pl.payrollDirect),
        grossProfit: usd(gp),
        grossMargin: share(gp),
        operatingExpenses: usd(pl.opex),
        'of which administrative payroll (memo)': usd(pl.payrollExpense),
        netOperatingIncome: usd(netOperatingIncomeOf(pl)),
        otherIncome: usd(pl.otherIncome),
        otherExpenses: usd(pl.otherExpense),
        'of which depreciation & amortization (memo)': usd(pl.depreciationAmortization),
        netOtherIncome: usd(netOtherIncomeOf(pl)),
        netIncome_netProfit: usd(np),
        netMargin: share(np),
      };
    };

    // At ARG Total: against what QuickBooks prints, where every month carries it.
    const printedMonths = byYear.reduce((n, entry) => n + (entry.printed?.monthsWithTotals ?? 0), 0);
    const loadedCount = months.length - missing.length;
    let tieOut: unknown = 'Division-level figures; QuickBooks prints its totals for the company, so the tie-out is at ARG Total.';
    if (division === CONSOLIDATED_CODE) {
      if (printedMonths === loadedCount) {
        const sum = (field: keyof ReturnType<typeof qboPrintedPl>) =>
          byYear.reduce((acc, entry) => acc.plus((entry.printed?.[field] as Decimal | null) ?? 0), new Decimal(0));
        const rows: Array<[string, Decimal, Decimal]> = [
          ['Total income', total.revenue, sum('totalIncome')],
          ['Gross profit', total.revenue.minus(total.cogs), sum('grossProfit')],
          ['Total expenses', total.opex, sum('totalExpenses')],
          ['Net operating income', netOperatingIncomeOf(total), sum('netOperatingIncome')],
          ['Total other income', total.otherIncome, sum('totalOtherIncome')],
          ['Total other expenses', total.otherExpense, sum('totalOtherExpenses')],
          ['Net income', netProfitOf(total), sum('netIncome')],
        ];
        tieOut = rows.map(([line, dashboard, quickbooks]) => ({
          line,
          dashboard: usd(dashboard),
          quickbooksPrints: usd(quickbooks),
          difference: usd(dashboard.minus(quickbooks)),
          ties: dashboard.minus(quickbooks).abs().lessThanOrEqualTo(1),
        }));
      } else {
        tieOut = `QuickBooks' printed totals are loaded for ${printedMonths} of these ${loadedCount} months; the rest load with the next pull, after which this compares line by line.`;
      }
    }

    return {
      result: {
        division: division === CONSOLIDATED_CODE ? 'ARG Total' : scopeLabel(context.session, division),
        period: from === to ? formatMonth(from) : `${formatMonth(from)} – ${formatMonth(to)} (${months.length} months)`,
        basis: context.session.accountingBasis,
        statement: statement(total),
        ...(byYear.length > 1 ? { byYear: byYear.map((entry) => ({ year: entry.year, ...statement(entry.pl) })) } : {}),
        monthsNotLoaded: missing.length ? missing.map((m) => m.slice(0, 7)) : undefined,
        tiesToQuickBooks: tieOut,
        layout:
          'As QuickBooks prints its Profit and Loss: Income, COGS, Gross Profit, Expenses, Net Operating Income, Other Income, Other Expenses, Net Other Income, Net Income. Other income is not revenue and other expenses (depreciation, amortization, interest) are not operating expenses.',
        memoNote:
          'The payroll and depreciation memo lines are already inside the line above them. They are shown for visibility and must never be subtracted a second time.',
      },
      activity: `Read the P&L · ${division} · ${from === to ? formatMonth(from) : `${from.slice(0, 7)} to ${to.slice(0, 7)}`}`,
      citations: [{ label: 'Net income', value: String(Math.round(netProfitOf(total).toNumber())), source: 'QBO' }],
    };
  },
};

const getVarianceDrivers: ToolDefinition = {
  name: 'get_variance_drivers',
  description:
    'Break a reporting line down to the individual GL accounts behind it, and show how each moved against the prior month. This is what lets you say WHY a line moved rather than only that it did.',
  input_schema: {
    type: 'object',
    required: ['line'],
    properties: {
      line: {
        type: 'string',
        enum: ['revenue', 'cogs', 'opex'],
        description: 'Which reporting line to break down.',
      },
      division: DIVISION_ARG,
      month: MONTH_ARG,
    },
  },
  async run(input, context) {
    const { session } = context;
    const month = normaliseMonth(input.month, session.period.month);
    const division = divisionOf(input.division, context);
    const line = String(input.line);

    const divisions = scopeFor(session, division);
    const priorMonth = addMonths(month, -1);

    const totals = new Map<string, { name: string; current: Decimal; prior: Decimal }>();

    for (const code of divisions) {
      for (const [target, monthKey] of [
        ['current', month],
        ['prior', priorMonth],
      ] as const) {
        for (const detail of session.bundle.gl.get(key(monthKey, code)) ?? []) {
          // The memo payroll accounts belong to their parent line, so a COGS
          // breakdown includes direct payroll and an OpEx breakdown includes
          // administrative payroll.
          const belongs =
            (line === 'revenue' && detail.reportingLine === 'revenue') ||
            (line === 'cogs' && (detail.reportingLine === 'cogs' || detail.reportingLine === 'payroll_direct')) ||
            (line === 'opex' && (detail.reportingLine === 'opex' || detail.reportingLine === 'payroll_expense'));
          if (!belongs) continue;

          const entry = totals.get(detail.accountId) ?? {
            name: detail.accountName,
            current: new Decimal(0),
            prior: new Decimal(0),
          };
          entry[target] = entry[target].plus(detail.amount);
          totals.set(detail.accountId, entry);
        }
      }
    }

    if (totals.size === 0) {
      return {
        result: {
          available: false,
          explanation: `No account-level detail is loaded for ${division} in ${formatMonth(month)}.`,
        },
      };
    }

    const accounts = [...totals.entries()]
      .map(([accountId, entry]) => ({
        accountId,
        accountName: entry.name,
        current: entry.current.toNumber(),
        priorMonth: entry.prior.toNumber(),
        change: entry.current.minus(entry.prior).toNumber(),
      }))
      .sort((a, b) => Math.abs(b.change) - Math.abs(a.change));

    return {
      result: {
        line,
        division,
        period: formatMonth(month),
        comparedTo: formatMonth(priorMonth),
        accounts: accounts.slice(0, 15),
        note: 'Accounts are ordered by the size of the movement, largest first.',
      },
      activity: `Broke ${line} down to ${accounts.length} accounts`,
    };
  },
};

/**
 * "Where did you get the $321,078 revenue number?"
 *
 * The question ARG's controller actually asked, and the one the assistant
 * answered with a report on seeded data, an ISO date and a "raw value". A
 * finance reader wants what a controller would say: which QuickBooks report,
 * which accounts, how it splits by division, and whether it agrees with
 * QuickBooks' own total. This returns exactly that, already formatted.
 */
const explainFigure: ToolDefinition = {
  name: 'explain_figure',
  description:
    'Explain where a profit-and-loss figure comes from: the QuickBooks report and basis, the accounts that make it up, the split by division, and whether it ties to QuickBooks\' own company total. Call this whenever the user asks where a number came from, how it was calculated, or why it differs from their own figures.',
  input_schema: {
    type: 'object',
    required: ['line'],
    properties: {
      line: {
        type: 'string',
        enum: ['revenue', 'cogs', 'gross_profit', 'opex', 'net_operating_income', 'other_income', 'other_expense', 'net_profit'],
        description: 'The P&L line being asked about.',
      },
      division: DIVISION_ARG,
      month: MONTH_ARG,
    },
  },
  async run(input, context) {
    const { session } = context;
    const month = normaliseMonth(input.month, session.period.month);
    const division = divisionOf(input.division, context);
    const line = String(input.line) as
      | 'revenue'
      | 'cogs'
      | 'gross_profit'
      | 'opex'
      | 'net_operating_income'
      | 'other_income'
      | 'other_expense'
      | 'net_profit';
    const divisions = scopeFor(session, division);
    const { bundle } = session;
    const usd = (value: number) =>
      value.toLocaleString('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2 });

    if (!hasPl(bundle, month, divisions)) {
      return {
        result: {
          available: false,
          explanation: `No QuickBooks profit and loss is loaded for ${formatMonth(month)}.`,
        },
      };
    }

    const pick = (pl: ReturnType<typeof sumPl>) =>
      line === 'revenue'
        ? pl.revenue
        : line === 'cogs'
          ? pl.cogs
          : line === 'opex'
            ? pl.opex
            : line === 'gross_profit'
              ? pl.revenue.minus(pl.cogs)
              : line === 'net_operating_income'
                ? netOperatingIncomeOf(pl)
                : line === 'other_income'
                  ? pl.otherIncome
                  : line === 'other_expense'
                    ? pl.otherExpense
                    : netProfitOf(pl);

    const total = pick(sumPl(bundle, month, divisions));
    // Classes outside the divisions are listed only when they hold something.
    const byDivision = divisions
      .filter((code) => !isOtherClassCode(code) || bundle.pl.has(key(month, code)))
      .map((code) => ({
        division: isOtherClassCode(code)
          ? `${scopeLabel(session, code)} (QuickBooks class, not a division)`
          : scopeLabel(session, code),
        amount: usd(pick(sumPl(bundle, month, [code])).toNumber()),
      }));

    const accountLines =
      line === 'revenue'
        ? ['revenue']
        : line === 'cogs'
          ? ['cogs', 'payroll_direct']
          : line === 'opex'
            ? ['opex', 'payroll_expense']
            : line === 'other_income'
              ? ['other_income']
              : line === 'other_expense'
                ? ['other_expense']
                : [];
    const accounts = new Map<string, Decimal>();
    for (const code of divisions) {
      for (const detail of bundle.gl.get(key(month, code)) ?? []) {
        if (!accountLines.includes(detail.reportingLine ?? '')) continue;
        accounts.set(detail.accountName, (accounts.get(detail.accountName) ?? new Decimal(0)).plus(detail.amount));
      }
    }

    const company = division === CONSOLIDATED_CODE ? companyPl(bundle, month) : null;
    const quickbooksTotal = company ? pick(company) : null;
    const difference = quickbooksTotal ? total.minus(quickbooksTotal) : null;

    const lineName = {
      revenue: 'Revenue',
      cogs: 'Cost of goods sold',
      gross_profit: 'Gross profit',
      opex: 'Operating expenses',
      net_operating_income: 'Net operating income',
      other_income: 'Other income',
      other_expense: 'Other expenses',
      net_profit: 'Net profit (net income)',
    }[line];

    return {
      result: {
        figure: `${lineName}, ${division === CONSOLIDATED_CODE ? 'ARG Total' : byDivision[0]!.division}, ${formatMonth(month)}: ${usd(total.toNumber())}`,
        source: `QuickBooks Online Profit and Loss report for ${formatMonth(month)}, ${session.accountingBasis} basis, summarised by class. Each QuickBooks class maps to a division, except classes that belong to none (Z Alloc, Not Specified); ARG Total is the four divisions plus those classes, the same columns as QuickBooks' Total.`,
        calculation:
          line === 'gross_profit'
            ? 'Revenue minus cost of goods sold.'
            : line === 'net_profit'
              ? 'Net operating income (gross profit minus operating expenses) plus other income minus other expenses — QuickBooks’ Net Income.'
              : line === 'net_operating_income'
                ? 'Gross profit minus operating expenses — QuickBooks’ Net Operating Income.'
              : `The sum of every ${lineName.toLowerCase()} account on the QuickBooks P&L, including sub-accounts and amounts posted directly to parent accounts.`,
        byDivision,
        accounts: [...accounts.entries()]
          .sort((a, b) => b[1].abs().comparedTo(a[1].abs()))
          .slice(0, 12)
          .map(([name, amount]) => ({ account: name, amount: usd(amount.toNumber()) })),
        tiesToQuickBooks: quickbooksTotal
          ? {
              quickbooksCompanyTotal: usd(quickbooksTotal.toNumber()),
              difference: usd(difference!.toNumber()),
              ties: difference!.abs().lessThanOrEqualTo(1),
              note: 'ARG Total includes the QuickBooks classes that are not a division (Z Alloc, Not Specified), so it should equal QuickBooks’ total; a difference means a month needs pulling again.',
            }
          : 'Division-level figure; QuickBooks has no company total to compare a single division against.',
        booksClosed: bundle.periodState.get(month)?.isClosed ?? false,
        instruction:
          'Answer like a controller: the figure, the QuickBooks report it comes from, the division split and the largest accounts, and whether it ties to QuickBooks. Use the formatted amounts exactly as given and write months as "August 2026". If the books are not closed, say the figure can still change. Do not mention internal tables, raw values, load windows or seeded data.',
      },
      activity: `Explained ${lineName.toLowerCase()} · ${division} · ${formatMonth(month)}`,
    };
  },
};

/**
 * A session anchored on another month, when a question is about one.
 *
 * The conversation's session is loaded for the month on screen, and its facts
 * reach fifteen months back. A question about a different month gets a session
 * of its own rather than a quiet "no data" for months that were simply never
 * loaded into this one.
 */
async function sessionFor(context: ToolContext, month: MonthKey): Promise<SemanticSession> {
  return month === context.session.period.month
    ? context.session
    : openSemanticSession(context.db, context.user, month);
}

const money = (value: number | null) => formatNumber(value, 'currency');
const pct = (value: number | null) => formatNumber(value, 'percent');

/** A figure block, formatted, with the budget named where there is one. */
function figureText(f: Figure, kind: 'money' | 'percent') {
  const value = kind === 'percent' ? pct : money;
  return {
    actual: value(f.actual),
    budget: value(f.budget),
    variance:
      f.variance === null
        ? '—'
        : kind === 'percent'
          ? `${f.variance >= 0 ? '+' : '−'}${Math.abs(f.variance * 100).toFixed(1)} pts`
          : `${f.variance >= 0 ? '+' : '−'}${money(Math.abs(f.variance))}`,
    percentOfBudget: f.attainment === null ? '—' : formatNumber(f.attainment, 'ratio'),
  };
}

/**
 * Everything on the Finance page, as data.
 *
 * The one call that answers "how did we do", "are we on budget", "where will
 * the year land", "what is working capital" and "how old is our A/R" — from the
 * same model the Finance page renders, so the answer and the screen are the same
 * numbers by construction.
 */
const getFinanceOverview: ToolDefinition = {
  name: 'get_finance_overview',
  description:
    'The full Finance picture for a division and month, exactly as the Finance page shows it: the P&L for the month, year to date and full year (actual, budget, variance, % of budget, outlook), margins, change vs prior month / same month last year / last year YTD, the tie-out to QuickBooks, working capital and liquidity ratios, the balance sheet check, A/R and A/P aging, and progress against the 10X plan. Use it for any broad performance, budget, outlook, liquidity or collections question.',
  input_schema: {
    type: 'object',
    properties: { division: DIVISION_ARG, month: MONTH_ARG },
  },
  async run(input, context) {
    const month = normaliseMonth(input.month, context.session.period.month);
    const division = divisionOf(input.division, context);
    const session = await sessionFor(context, month);
    const model = loadFinance(session, division, buildDivisionColorMap(session.bundle.divisions));

    return {
      result: {
        scope: `${model.divisionLabel}, ${model.monthLabel}`,
        booksClosed: session.periodIsClosed,
        budget: model.budget.loaded ? model.budget.source : 'No budget loaded for this period.',
        outlookMethod: model.budget.outlookSource,
        profitAndLoss: model.lines.map((line) => ({
          line: line.label,
          month: figureText(line.month, line.kind),
          yearToDate: { period: model.ytdLabel, ...figureText(line.ytd, line.kind) },
          fullYear: {
            budget: line.kind === 'percent' ? pct(line.fullYear.budget) : money(line.fullYear.budget),
            outlook: line.kind === 'percent' ? pct(line.fullYear.outlook) : money(line.fullYear.outlook),
          },
          ...(line.isMemo ? { note: 'Memo line — already inside the total above; never subtract it again.' } : {}),
        })),
        change: model.changes.map((row) => ({
          line: row.label,
          vsPriorMonth: { period: model.priorMonthLabel, was: money(row.vsPriorMonth.base), change: money(row.vsPriorMonth.dollars), changePercent: pct(row.vsPriorMonth.percent) },
          vsSameMonthLastYear: { period: model.priorYearLabel, was: money(row.vsPriorYear.base), change: money(row.vsPriorYear.dollars), changePercent: pct(row.vsPriorYear.percent) },
          ytdVsLastYearYtd: { period: `${model.ytdLabel} vs ${model.priorYtdLabel}`, now: money(row.ytdVsPriorYtd.current), was: money(row.ytdVsPriorYtd.base), change: money(row.ytdVsPriorYtd.dollars), changePercent: pct(row.ytdVsPriorYtd.percent) },
          favourableWhen: row.higherIsBetter ? 'higher' : 'lower',
        })),
        tiesToQuickBooks: model.tieOut
          ? {
              ties: model.tieOut.allTie,
              lines: model.tieOut.rows.map((row) => ({
                line: row.label,
                fourDivisions: formatNumber(row.divisions, 'currency_precise'),
                classesThatAreNotDivisions: formatNumber(row.otherClasses, 'currency_precise'),
                ...(row.otherClassesDetail ? { byClass: row.otherClassesDetail } : {}),
                argTotal: formatNumber(row.argTotal, 'currency_precise'),
                quickbooksTotal: formatNumber(row.quickbooks, 'currency_precise'),
                difference: formatNumber(row.difference, 'currency_precise'),
                ties: row.ties,
              })),
              note: 'ARG Total is the four divisions plus the QuickBooks classes that belong to no division (Z Alloc, Not Specified), the same columns as QuickBooks’ Total.',
            }
          : 'Only checked at ARG Total.',
        workingCapital: model.workingCapital.unavailable
          ? model.workingCapital.unavailable
          : {
              workingCapital: money(model.workingCapital.workingCapital),
              currentAssets: money(model.workingCapital.currentAssets),
              currentLiabilities: money(model.workingCapital.currentLiabilities),
              currentRatio: formatNumber(model.workingCapital.currentRatio, 'multiple'),
              cash: money(model.workingCapital.cash),
              daysSalesOutstanding: (() => {
                const show = (f: typeof model.dso.monthly) =>
                  f.value === null
                    ? `N/A (${f.unavailable ?? 'not available'})`
                    : `${formatNumber(f.value, 'days')} = ${money(f.ar)} A/R ÷ ${money(f.sales)} sales × ${f.days} days (${f.months})`;
                return {
                  monthly: show(model.dso.monthly),
                  rolling3Months: show(model.dso.rolling3m),
                  monthlyOnAverageAr: show(model.dso.monthlyAvgAr),
                  rolling3MonthsOnAverageAr: show(model.dso.rolling3mAvgAr),
                  trend12Months: model.dso.trend.map((row) => ({
                    month: row.xLabel,
                    monthly: row.monthly === null ? 'N/A' : formatNumber(row.monthly, 'days'),
                    rolling3m: row.rolling3m === null ? 'N/A' : formatNumber(row.rolling3m, 'days'),
                  })),
                };
              })(),
              daysPayableOutstanding: formatNumber(model.workingCapital.dpo, 'days'),
              cashConversionCycle: formatNumber(model.workingCapital.ccc, 'days'),
              cashRunwayMonths: formatNumber(model.workingCapital.runwaySingleMonth, 'months'),
              cashRunwayTrailing3mMonths: formatNumber(model.workingCapital.runwayTrailing, 'months'),
            },
        balanceSheetBalances: model.balanceCheck
          ? model.balanceCheck.passes
            ? 'Yes'
            : `No — out by ${money(model.balanceCheck.difference)}`
          : model.balanceSheetUnavailable ?? 'No balance sheet loaded.',
        receivables: model.aging.ar
          ? {
              total: money(model.aging.ar.total),
              asOf: model.aging.ar.asOf,
              over60Days: `${money(model.aging.ar.over60)} (${pct(model.aging.ar.total ? model.aging.ar.over60 / model.aging.ar.total : null)})`,
              buckets: model.aging.ar.buckets.map((b) => ({ bucket: b.label, amount: money(b.amount), share: pct(b.share) })),
              howToRead:
                'Each month in byMonth is the open invoices on the last day data was pulled for that month, not a rebuilt month end. ' +
                'It therefore differs from the month-end A/R on the balance sheet, which is what DSO uses. That difference is expected, not an error; say so only if asked or if you show both.',
              byMonth: model.aging.arHistory.map((row) => ({
                month: row.xLabel,
                current: money(row.current as number),
                days1to30: money(row['1_30'] as number),
                days31to60: money(row['31_60'] as number),
                days61to90: money(row['61_90'] as number),
                over90: money(row.over_90 as number),
              })),
            }
          : 'No open invoices loaded.',
        payables: model.aging.ap
          ? { total: money(model.aging.ap.total), asOf: model.aging.ap.asOf, buckets: model.aging.ap.buckets.map((b) => ({ bucket: b.label, amount: money(b.amount), share: pct(b.share) })) }
          : 'No open bills loaded.',
        tenX: model.tenX
          ? model.tenX.rows.map((row) => ({
              line: row.label,
              annualTarget: money(row.annualTarget),
              ytdTarget: money(row.ytdTarget),
              ytdActual: money(row.ytdActual),
              varianceToGoal: money(row.ytdVariance),
              percentOfGoal: formatNumber(row.ytdAttainment, 'ratio'),
              fullYearAtCurrentPace: money(row.projectedFullYear),
              paceGap: money(row.paceGap),
            }))
          : 'The 10X plan covers 2026–2029 only.',
        byDivision: model.divisionBreakdown?.map((row) => ({
          division: row.isOtherClass ? `${row.label} (QuickBooks class, not a division; part of ARG Total)` : row.label,
          revenue: money(row.revenue),
          shareOfRevenue: pct(row.revenueShare),
          grossMargin: pct(row.grossMargin),
          netProfit: money(row.netProfit),
          netMargin: pct(row.netMargin),
          ytdRevenue: money(row.ytdRevenue),
          ytdNetProfit: money(row.ytdNetProfit),
        })),
        verifyAt: `/finance?month=${month.slice(0, 7)}&division=${division}`,
        instruction:
          'Quote these figures exactly as formatted. Lead with what the reader asked; name the period and the budget for any comparison. If the books are not closed, say the figures can still change.',
      },
      activity: `Read the Finance overview · ${model.divisionLabel} · ${model.monthLabel}`,
    };
  },
};

/** One metric across consecutive months — trends, seasonality, run of results. */
const getTrend: ToolDefinition = {
  name: 'get_trend',
  description:
    'One metric for one division across consecutive months (up to 15, ending at a chosen month), with the highest, lowest and average months and the change from first to last. Use it for "how has X moved", seasonality and run-of-results questions. To SHOW the trend, follow with make_chart.',
  input_schema: {
    type: 'object',
    required: ['metric'],
    properties: {
      metric: { type: 'string', description: 'Metric id from list_kpis.' },
      division: DIVISION_ARG,
      toMonth: { type: 'string', description: 'Last month, as YYYY-MM. Defaults to the month on screen.' },
      months: { type: 'number', description: 'How many months, 2–15. Defaults to 12.' },
    },
  },
  async run(input, context) {
    const definition = getKpiDefinition(String(input.metric));
    if (!definition) return { result: { error: `Unknown metric "${String(input.metric)}". Call list_kpis first.` } };
    const to = normaliseMonth(input.toMonth, context.session.period.month);
    const count = Math.min(Math.max(Math.round(Number(input.months ?? 12)) || 12, 2), 15);
    const division = divisionOf(input.division, context);
    const session = await sessionFor(context, to);
    const months = monthRange(addMonths(to, -(count - 1)), to);

    const points = months.map((month) => {
      const result = resolveKpi(session, definition.id, division, { month });
      return {
        month,
        label: formatMonth(month),
        value: result.value?.toNumber() ?? null,
        formatted: result.unavailable ? null : result.formatted,
        preliminary: result.periodState === 'OPEN',
      };
    });
    const present = points.filter((p) => p.value !== null) as Array<(typeof points)[number] & { value: number }>;
    const fmt = (v: number) => formatNumber(v, definition.format as Parameters<typeof formatNumber>[1]);
    const best = present.length ? present.reduce((a, b) => ((definition.higherIsBetter ? b.value > a.value : b.value < a.value) ? b : a)) : null;
    const worst = present.length ? present.reduce((a, b) => ((definition.higherIsBetter ? b.value < a.value : b.value > a.value) ? b : a)) : null;
    const first = present[0];
    const last = present[present.length - 1];

    return {
      result: {
        metric: definition.name,
        division,
        months: points.map((p) => ({ month: p.label, value: p.formatted ?? 'not available', ...(p.preliminary ? { preliminary: true } : {}) })),
        summary: present.length
          ? {
              bestMonth: `${best!.label}: ${fmt(best!.value)}`,
              worstMonth: `${worst!.label}: ${fmt(worst!.value)}`,
              average: fmt(present.reduce((sum, p) => sum + p.value, 0) / present.length),
              firstToLast: first && last && first !== last ? `${first.label} ${fmt(first.value)} → ${last.label} ${fmt(last.value)}` : null,
              monthsWithData: `${present.length} of ${points.length}`,
            }
          : 'No month in this range has data for this metric and division.',
        favourableWhen: definition.higherIsBetter ? 'higher' : 'lower',
        instruction: 'Quote the formatted values. "Best" and "worst" already account for whether higher is better.',
      },
      activity: `Read ${definition.name} over ${count} months · ${division}`,
    };
  },
};

/** Every division on one metric, ranked. */
const compareDivisions: ToolDefinition = {
  name: 'compare_divisions',
  description:
    'One metric for every division you can see, plus ARG Total, for a month — ranked best to worst (direction already accounted for), with each division\'s share of the total for dollar metrics. Use it for "which division", "who is driving", "rank" and "mix" questions.',
  input_schema: {
    type: 'object',
    required: ['metric'],
    properties: { metric: { type: 'string', description: 'Metric id from list_kpis.' }, month: MONTH_ARG },
  },
  async run(input, context) {
    const definition = getKpiDefinition(String(input.metric));
    if (!definition) return { result: { error: `Unknown metric "${String(input.metric)}". Call list_kpis first.` } };
    const month = normaliseMonth(input.month, context.session.period.month);
    const session = await sessionFor(context, month);

    const rows = session.visibleDivisions.map((code) => {
      const result = resolveKpi(session, definition.id, code, { month });
      return {
        division: session.bundle.divisions.find((d) => d.divisionCode === code)?.divisionName ?? code,
        value: result.value?.toNumber() ?? null,
        formatted: result.unavailable ? `not available — ${result.unavailable.detail}` : result.formatted,
      };
    });
    const total = session.consolidatedAvailable ? resolveKpi(session, definition.id, CONSOLIDATED_CODE, { month }) : null;
    const totalValue = total?.value?.toNumber() ?? null;
    const additive = definition.format === 'currency' && definition.category === 'base';

    const ranked = [...rows]
      .filter((row) => row.value !== null)
      .sort((a, b) => (definition.higherIsBetter ? b.value! - a.value! : a.value! - b.value!));

    return {
      result: {
        metric: definition.name,
        period: formatMonth(month),
        ranking: ranked.map((row, index) => ({
          rank: index + 1,
          division: row.division,
          value: row.formatted,
          ...(additive && totalValue ? { shareOfTotal: pct(row.value! / totalValue) } : {}),
        })),
        notAvailable: rows.filter((row) => row.value === null).map((row) => ({ division: row.division, why: row.formatted })),
        // ARG Total also includes QuickBooks classes that belong to no division;
        // naming them is what lets the shares above be reconciled to the total.
        ...(additive && session.consolidatedAvailable
          ? (() => {
              const outside = session.bundle.otherClasses
                .map((other) => ({ other, result: resolveKpi(session, definition.id, other.code, { month }) }))
                .filter(({ result }) => result.value !== null && !result.value.isZero())
                .map(({ other, result }) => ({ class: other.name, value: result.formatted }));
              return outside.length ? { inArgTotalButNotADivision: outside } : {};
            })()
          : {}),
        // Groups Westport reports together (e.g. Process Service = TP + LITS):
        // the sum of their divisions, for dollar metrics that add up.
        ...(additive
          ? (() => {
              const values = new Map(session.visibleDivisions.map((code, i) => [code, rows[i]!.value]));
              const groups = divisionGroups(session.bundle.config, session.visibleDivisions)
                .filter((group) => group.divisions.every((code) => values.get(code) !== null && values.get(code) !== undefined))
                .map((group) => {
                  const sum = group.divisions.reduce((acc, code) => acc + (values.get(code) ?? 0), 0);
                  return {
                    group: groupLabel(group),
                    value: money(sum),
                    ...(totalValue ? { shareOfTotal: pct(sum / totalValue) } : {}),
                  };
                });
              return groups.length ? { divisionGroups: groups } : {};
            })()
          : {}),
        argTotal: total ? (total.unavailable ? total.unavailable.detail : total.formatted) : 'Not visible to this user.',
        favourableWhen: definition.higherIsBetter ? 'higher' : 'lower',
      },
      activity: `Compared ${definition.name} across divisions · ${formatMonth(month)}`,
    };
  },
};

const getPeriodState: ToolDefinition = {
  name: 'get_period_state',
  description:
    'Check whether a month is closed. Any figure from an open month is preliminary and must be labelled as such in your answer.',
  input_schema: { type: 'object', properties: { month: MONTH_ARG } },
  async run(input, context) {
    const month = normaliseMonth(input.month, context.session.period.month);
    const state = context.session.bundle.periodState.get(month);
    return {
      result: {
        period: formatMonth(month),
        exists: Boolean(state),
        isClosed: state?.isClosed ?? false,
        instruction: state?.isClosed
          ? 'Books are closed. Figures are final.'
          : 'Books are NOT closed. Every figure from this month is preliminary and will change — say so.',
      },
    };
  },
};

const getReconStatus: ToolDefinition = {
  name: 'get_recon_status',
  description:
    'Check whether the standing reconciliation controls are passing. If any are failing, say so before quoting figures — they may not tie to source.',
  input_schema: { type: 'object', properties: {} },
  async run(_input, context) {
    const rows = await context.db
      .select({
        checkName: t.reconResult.checkName,
        status: t.reconResult.status,
        detail: t.reconResult.detail,
        divisionCode: t.reconResult.divisionCode,
        periodMonth: t.reconResult.periodMonth,
      })
      .from(t.reconResult)
      .where(sql`ran_at = (select max(ran_at) from recon_result)`);

    const failing = rows.filter((row) => row.status === 'FAIL');
    return {
      result: {
        totalChecks: rows.length,
        passing: rows.filter((row) => row.status === 'PASS').length,
        failing: failing.length,
        failures: failing.slice(0, 10),
        instruction:
          failing.length === 0
            ? 'All controls pass. Figures tie to source.'
            : 'Controls are failing. Warn the user before quoting any figure that depends on the affected area.',
      },
      activity: `Checked ${rows.length} reconciliation controls`,
    };
  },
};

const makeChart: ToolDefinition = {
  name: 'make_chart',
  description:
    'Render a chart or table from the metrics registry. You describe what to plot; the system resolves the figures and draws it with the same components the dashboards use. Do not describe numbers in text that you are also plotting — the chart carries them.',
  input_schema: viewSpecJsonSchema(),
  async run(input, context) {
    try {
      const executed = executeViewSpec(context.session, input);
      return {
        result: {
          rendered: true,
          summary: executed.summary,
          instruction:
            'The chart is now visible to the user. Describe what it shows in one or two sentences; do not list the values.',
        },
        view: executed.chart,
        activity: `Built a chart: ${executed.chart.title}`,
      };
    } catch (error) {
      if (error instanceof ViewSpecError) {
        return { result: { rendered: false, error: error.message } };
      }
      throw error;
    }
  },
};

// ---------------------------------------------------------------------------
// Ingestion tools — plan, preview, confirm
// ---------------------------------------------------------------------------

const listSources: ToolDefinition = {
  name: 'list_sources',
  description:
    'List the connected source systems and what can be pulled from each. Call this before proposing an extraction so you name a real source and entity.',
  input_schema: { type: 'object', properties: {} },
  async run() {
    return {
      result: {
        sources: (await connectorStatuses()).map((connector) => ({
          source: connector.sourceSystem,
          label: connector.label,
          connected: connector.isConfigured,
          entities: connector.entities.map((entity) => ({
            entity: entity.entity,
            label: entity.label,
            cadence: entity.cadence,
            description: entity.description,
          })),
        })),
        note: 'A source marked connected:false has no credentials configured. Say so plainly rather than attempting a pull.',
      },
    };
  },
};

const planExtraction: ToolDefinition = {
  name: 'plan_extraction',
  description:
    'Propose pulling data from a source system. This does NOT write anything — it records a plan and asks the user to confirm. Use it whenever the user asks you to refresh, pull, load, or import data.',
  input_schema: {
    type: 'object',
    required: ['source', 'entity'],
    properties: {
      source: {
        type: 'string',
        enum: ['QBO', 'HUBSPOT', 'SHEETS'],
        description: 'Which source system to read from.',
      },
      entity: { type: 'string', description: 'Which entity, from list_sources.' },
      fromMonth: { type: 'string', description: 'First month to pull, as YYYY-MM.' },
      toMonth: { type: 'string', description: 'Last month to pull, as YYYY-MM.' },
      reason: { type: 'string', description: 'One line on why this pull is being proposed.' },
    },
  },
  async run(input, context) {
    if (!can(context.user, 'RUN_INGESTION')) {
      return {
        result: {
          permitted: false,
          explanation:
            'This user is not permitted to run ingestion. Tell them who can (an administrator or the CFO) rather than attempting it.',
        },
      };
    }

    const source = String(input.source) as SourceSystemCode;
    const entity = String(input.entity);
    const connector = getConnector(source);

    if (!connector.entities().some((candidate) => candidate.entity === entity)) {
      return {
        result: {
          error: `"${entity}" is not an entity ${connector.label} exposes. Call list_sources.`,
        },
      };
    }

    const fallbackFrom = addMonths(context.session.period.month, -2);
    const windowStart = normaliseMonth(input.fromMonth, fallbackFrom);
    // Never past the month we are in: QuickBooks answers a future month with
    // whatever is already dated into it, which lands as a real-looking P&L.
    const thisMonth = `${new Date().toISOString().slice(0, 7)}-01`;
    const requestedEnd = normaliseMonth(input.toMonth, context.session.period.month);
    const windowEnd = requestedEnd > thisMonth ? thisMonth : requestedEnd;
    const months = monthRange(windowStart > windowEnd ? windowEnd : windowStart, windowEnd);

    // Closed months are frozen. Saying so up front is better than proposing a
    // pull that the database would reject.
    const closed = months.filter((month) => context.session.bundle.periodState.get(month)?.isClosed);

    const [run] = await context.db
      .insert(t.loadRun)
      .values({
        sourceSystem: source,
        entity,
        windowStart,
        windowEnd,
        status: 'PREVIEW',
        requestedByUserId: context.user.id,
        agentConversationId: context.conversationId,
        plan: {
          reason: input.reason ?? null,
          months: months.length,
          closedMonths: closed,
          connected: await connector.isConfigured(),
        },
      })
      .returning();

    return {
      result: {
        planned: true,
        loadRunId: run!.id,
        source: connector.label,
        entity,
        window: `${windowStart.slice(0, 7)} → ${windowEnd.slice(0, 7)}`,
        months: months.length,
        connected: await connector.isConfigured(),
        closedMonthsInWindow: closed.map((month) => month.slice(0, 7)),
        instruction: (await connector.isConfigured())
          ? 'Nothing has been written. Tell the user what you plan to pull and that they must confirm it. The confirm control is already on screen — do not ask them to type anything.'
          : `${connector.label} has no credentials configured, so this pull cannot run yet. Say so plainly and stop; do not pretend to have pulled anything.`,
      },
      pendingAction: {
        id: run!.id,
        label: `Pull ${entity.replace(/_/g, ' ')} from ${connector.label}`,
        detail: `${windowStart.slice(0, 7)} through ${windowEnd.slice(0, 7)} · ${months.length} month${months.length === 1 ? '' : 's'}${
          closed.length ? ` · ${closed.length} closed month${closed.length === 1 ? '' : 's'} will be skipped` : ''
        }${(await connector.isConfigured()) ? '' : ' · source not connected'}`,
      },
      activity: `Prepared a ${connector.label} extraction for review`,
    };
  },
};

const getLoadHistory: ToolDefinition = {
  name: 'get_load_history',
  description: 'Show recent data loads: what ran, when, how many rows, and whether it succeeded.',
  input_schema: { type: 'object', properties: {} },
  async run(_input, context) {
    const runs = await context.db
      .select()
      .from(t.loadRun)
      .orderBy(desc(t.loadRun.startedAt))
      .limit(10);

    return {
      result: {
        runs: runs.map((run) => ({
          id: run.id,
          source: run.sourceSystem,
          entity: run.entity,
          status: run.status,
          window: run.windowStart ? `${run.windowStart.slice(0, 7)} → ${run.windowEnd?.slice(0, 7)}` : null,
          rowsWritten: run.rowsWritten,
          finishedAt: run.finishedAt?.toISOString() ?? null,
          error: run.errorMessage,
        })),
      },
    };
  },
};


/**
 * Where the figures on screen actually came from.
 *
 * The question this answers — "am I looking at ARG's books or at seeded data?" —
 * is the one a reader most needs answered and the one an application is most
 * likely to leave ambiguous. Every fact table carries its source system, so the
 * answer is read from the rows themselves rather than inferred from whether a
 * connector happens to hold a credential.
 */
const getDataProvenance: ToolDefinition = {
  name: 'get_data_provenance',
  description:
    'Report which source systems loaded the warehouse and when. Use this ONLY when the user asks whether the data is live, real or up to date — never to explain where a particular figure comes from (use explain_figure for that).',
  input_schema: { type: 'object', properties: {} },
  async run(_input, context) {
    const [plSources, dealCount, budgetSources, lastLoads, connectors] = await Promise.all([
      context.db
        .select({
          sourceSystem: t.factPlActual.sourceSystem,
          months: sql<number>`count(distinct ${t.factPlActual.periodMonth})::int`,
          earliest: sql<string>`min(${t.factPlActual.periodMonth})::text`,
          latest: sql<string>`max(${t.factPlActual.periodMonth})::text`,
        })
        .from(t.factPlActual)
        .groupBy(t.factPlActual.sourceSystem),
      context.db.select({ count: sql<number>`count(*)::int` }).from(t.factDeal),
      context.db
        .select({
          sourceSystem: t.factBudget.sourceSystem,
          rows: sql<number>`count(*)::int`,
        })
        .from(t.factBudget)
        .groupBy(t.factBudget.sourceSystem),
      context.db
        .select()
        .from(t.loadRun)
        .where(eq(t.loadRun.status, 'SUCCEEDED'))
        .orderBy(desc(t.loadRun.finishedAt))
        .limit(5),
      connectorStatuses(),
    ]);

    const live = plSources.filter((row) => row.sourceSystem !== 'SEED');

    return {
      result: {
        profitAndLoss: plSources.map((row) => ({
          sourceSystem: row.sourceSystem,
          months: row.months,
          window: `${row.earliest?.slice(0, 7)} → ${row.latest?.slice(0, 7)}`,
        })),
        budgetRows: budgetSources,
        dealCount: dealCount[0]?.count ?? 0,
        sourcesConnected: connectors.map((connector) => ({
          source: connector.sourceSystem,
          connected: connector.isConfigured,
          account: connector.credential.accountLabel,
        })),
        recentLoads: lastLoads.map((run) => ({
          source: run.sourceSystem,
          entity: run.entity,
          rowsWritten: run.rowsWritten,
          finishedAt: run.finishedAt?.toISOString() ?? null,
        })),
        verdict: live.length === 0
          ? 'No month has been loaded from any source system yet, so the dashboards have nothing to show. Nothing is fabricated in its place.'
          : 'Every profit-and-loss row was loaded from a source system. Name the months and the source from the windows above.',
        instruction:
          'Answer this plainly and without softening it. A reader who believes seeded figures are their own books will act on them.',
      },
      activity: 'Checked where the figures in the warehouse came from',
    };
  },
};

/**
 * The connection state, and what to do about it.
 *
 * Distinct from list_sources, which describes what each source can supply. This
 * one answers "why can I not see my own numbers yet", which is a different
 * question and the one people actually ask.
 */
const getConnectionStatus: ToolDefinition = {
  name: 'get_connection_status',
  description:
    'Report whether each source system is signed in, which account it is signed in to, and what remains to be done before it can supply data. Call this when the user asks about connecting QuickBooks, HubSpot or Google Sheets, or reports that a connection is not working.',
  input_schema: { type: 'object', properties: {} },
  async run() {
    const connectors = await connectorStatuses();

    return {
      result: {
        sources: connectors.map((connector) => ({
          source: connector.sourceSystem,
          label: connector.label,
          connected: connector.isConfigured,
          account: connector.credential.accountLabel,
          signInAvailable: connector.oauthAvailable,
          signInLabel: connector.signInLabel,
          howToConnect: connector.oauthAvailable
            ? `Open Admin and choose "${connector.signInLabel}". Nothing else is needed — no token, no key file.`
            : connector.oauthBlockedReason,
          needsSpreadsheet: connector.needsSpreadsheet,
          lastError: connector.credential.lastError,
        })),
        instruction:
          'Tell the user exactly which step is outstanding. Do not describe a source as connected unless connected is true.',
      },
      activity: 'Checked the state of every source connection',
    };
  },
};

// ---------------------------------------------------------------------------


// ---------------------------------------------------------------------------
// Views the assistant builds and keeps
// ---------------------------------------------------------------------------

/**
 * A chart of the deal table rather than of a metric.
 *
 * `make_chart` plots the metrics registry, and everything in that registry has a
 * definition the whole application shares. Plenty of real questions are not
 * about a metric at all — "closed-won by lead source", "open pipeline by stage
 * for one rep" — and answering those by inventing a metric would put a second
 * definition of bookings into the system, which is the one thing this
 * architecture exists to prevent. So they get their own spec, counted from the
 * same deal records the HubSpot dashboard counts.
 */
const makePipelineView: ToolDefinition = {
  name: 'make_pipeline_view',
  description:
    'Chart the deal pipeline itself — grouped by stage, owner, lead source, pipeline or month, and filtered by status, owner, source, stage or amount. Use this for questions about deals rather than about a defined metric; use make_chart for anything in the metrics registry. Call list_pipeline_fields first so you filter on values that actually exist.',
  input_schema: pipelineViewJsonSchema(),
  async run(input, context) {
    try {
      const executed = executeSavedView(context.session, input);
      return {
        result: {
          rendered: true,
          summary: executed.summary,
          instruction:
            'The chart is visible to the user. Describe what it shows in a sentence or two; do not list the values. If they asked for it to be kept, call save_view with the same specification.',
        },
        view: executed.chart,
        activity: `Built a pipeline view: ${executed.chart.title}`,
      };
    } catch (error) {
      if (error instanceof ViewSpecError) {
        return { result: { rendered: false, error: error.message } };
      }
      throw error;
    }
  },
};

/**
 * The values a pipeline view can actually filter on.
 *
 * Without this the model guesses owner names and stage ids, and a filter that
 * matches nothing renders an empty chart that looks exactly like a real answer
 * of zero. Reading the live values first is what makes the difference between
 * "no deals matched" and "no such owner".
 */
const listPipelineFields: ToolDefinition = {
  name: 'list_pipeline_fields',
  description:
    'List the stages, owners, lead sources and pipelines present in the deal data, with how many deals carry each. Call this before make_pipeline_view so filters name values that exist.',
  input_schema: { type: 'object', additionalProperties: false, properties: {} },
  async run(_input, context) {
    const deals = context.session.bundle.deals;

    const tally = (pick: (deal: (typeof deals)[number]) => string) => {
      const counts = new Map<string, number>();
      for (const deal of deals) counts.set(pick(deal), (counts.get(pick(deal)) ?? 0) + 1);
      return [...counts.entries()]
        .map(([value, deals]) => ({ value, deals }))
        .sort((a, b) => b.deals - a.deals);
    };

    const stages = context.session.bundle.dealStages;
    const stageName = new Map(stages.map((stage) => [stage.stageId, stage.label]));
    const pipelineName = new Map(stages.map((stage) => [stage.pipelineId, stage.pipelineLabel]));

    return {
      result: {
        totalDeals: deals.length,
        stages: tally((deal) => (deal.dealstage ? (stageName.get(deal.dealstage) ?? deal.dealstage) : 'Not recorded')),
        owners: tally((deal) => deal.ownerName ?? 'Unassigned'),
        sources: tally((deal) => deal.sourceLabel ?? 'Not recorded'),
        pipelines: tally((deal) => (deal.pipeline ? (pipelineName.get(deal.pipeline) ?? deal.pipeline) : 'Not recorded')),
        linesOfBusiness: tally((deal) => deal.lineOfBusiness ?? 'Not recorded'),
        note:
          'Filter on these exact strings. "Not recorded" and "Unassigned" are real, selectable groups — they are what the field being empty looks like, not an error.',
      },
      activity: `Read the pipeline's stages, owners and sources`,
    };
  },
};

// ---------------------------------------------------------------------------
// Deals, by name — so nobody has to open HubSpot to see which ones
// ---------------------------------------------------------------------------

function dayBound(value: unknown, end: boolean): Date | null {
  if (typeof value !== 'string') return null;
  if (/^\d{4}-\d{2}$/.test(value)) {
    const [year, month] = value.split('-').map(Number) as [number, number];
    return end ? new Date(Date.UTC(year, month, 1)) : new Date(Date.UTC(year, month - 1, 1));
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const day = new Date(`${value}T00:00:00Z`);
    return end ? new Date(day.getTime() + 86_400_000) : day;
  }
  return null;
}

/**
 * The deals themselves, with names — which deals closed, who closed them, what
 * is sitting in a stage.
 *
 * A list, not a metric: the totals it returns are of the rows it matched, and
 * the dashboards' figures still come from get_kpi and get_leadership_review.
 */
const findDeals: ToolDefinition = {
  name: 'find_deals',
  description:
    'List HubSpot deals by name with their company, owner (for a won deal, who closed it), amount, stage, dates, lead source and Line of Business. Filter by status, owner, stage, pipeline, lead source, Line of Business, company, amount and by close, create, compliance-review or ESTIMATED CLOSE dates (HubSpot\'s Estimated Close Date). Use for "which deals closed in September and who closed them", "what is in Proposal", "Mario\'s open deals over $20k", "which deals will close by 12/31" (status open, expectedCloseTo). Set leadershipScope to read the same deals as the HubSpot Leadership dashboard (Line of Business Background Checks, Sales Pipeline).',
  input_schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      status: { type: 'string', enum: ['all', 'won', 'lost', 'open', 'closed'] },
      leadershipScope: {
        type: 'boolean',
        description: 'Only Background Checks deals in the Sales Pipeline — the HubSpot Leadership dashboard\'s deals.',
      },
      closedFrom: { type: 'string', description: 'YYYY-MM or YYYY-MM-DD, inclusive.' },
      closedTo: { type: 'string', description: 'YYYY-MM or YYYY-MM-DD, inclusive.' },
      createdFrom: { type: 'string' },
      createdTo: { type: 'string' },
      reviewedFrom: { type: 'string', description: 'Date Compliance Review Completed, from.' },
      reviewedTo: { type: 'string', description: 'Date Compliance Review Completed, to.' },
      expectedCloseFrom: {
        type: 'string',
        description:
          'Estimated Close Date (HubSpot), from — for "which deals will close by 12/31". Open deals without the custom field use their HubSpot Close Date, which is the expected date.',
      },
      expectedCloseTo: { type: 'string', description: 'Estimated Close Date, to (inclusive).' },
      owner: { type: 'string', description: 'Salesperson name, or part of it.' },
      stage: { type: 'string', description: 'Stage name as HubSpot shows it, e.g. "Proposal".' },
      pipeline: { type: 'string', description: 'Pipeline name, e.g. "Sales Pipeline".' },
      source: { type: 'string', description: 'Lead source, e.g. "Website".' },
      lineOfBusiness: { type: 'string', description: 'e.g. "Background Checks".' },
      company: { type: 'string', description: 'Company name, or part of it.' },
      minAmount: { type: 'number' },
      maxAmount: { type: 'number' },
      sort: { type: 'string', enum: ['amount', 'closedate', 'createdate'] },
      limit: { type: 'integer', minimum: 1, maximum: 100 },
    },
  },
  async run(input, context) {
    const { bundle } = context.session;
    const scope = scopeLeadership(context.session);
    const pool = input.leadershipScope ? scope.deals : bundle.deals;
    const pipelineName = new Map(bundle.dealStages.map((stage) => [stage.pipelineId, stage.pipelineLabel]));
    const company = companyNames(bundle.companies);
    const like = (value: string | null | undefined, wanted: unknown) =>
      typeof wanted !== 'string' || (value ?? '').toLowerCase().includes(wanted.toLowerCase());
    const within = (value: Date | null, fromRaw: unknown, toRaw: unknown) => {
      const from = dayBound(fromRaw, false);
      const to = dayBound(toRaw, true);
      if (!from && !to) return true;
      if (!value) return false;
      return (!from || value >= from) && (!to || value < to);
    };

    const status = typeof input.status === 'string' ? input.status : 'all';
    const matched = pool.filter((deal) => {
      if (status === 'won' && !deal.isClosedWon) return false;
      if (status === 'lost' && !(deal.isClosed && !deal.isClosedWon)) return false;
      if (status === 'open' && deal.isClosed) return false;
      if (status === 'closed' && !deal.isClosed) return false;
      if (!within(deal.closedate, input.closedFrom, input.closedTo)) return false;
      if (!within(deal.createdate, input.createdFrom, input.createdTo)) return false;
      if (!within(deal.complianceReviewCompletedAt, input.reviewedFrom, input.reviewedTo)) return false;
      if (input.expectedCloseFrom || input.expectedCloseTo) {
        const expected = deal.estimatedCloseDate ?? (deal.isClosed ? null : deal.closedate);
        if (!within(expected, input.expectedCloseFrom, input.expectedCloseTo)) return false;
      }
      if (!like(deal.ownerName ?? 'Unassigned', input.owner)) return false;
      if (typeof input.stage === 'string' && scope.stageLabel(deal.dealstage).toLowerCase() !== input.stage.toLowerCase()) {
        return false;
      }
      if (!like(deal.pipeline ? (pipelineName.get(deal.pipeline) ?? deal.pipeline) : null, input.pipeline)) return false;
      if (!like(deal.sourceLabel ?? 'Not recorded', input.source)) return false;
      if (typeof input.lineOfBusiness === 'string' && !hasOption(deal.lineOfBusiness, input.lineOfBusiness)) return false;
      if (!like(company(deal.companyId), input.company)) return false;
      if (typeof input.minAmount === 'number' && deal.amount.lessThan(input.minAmount)) return false;
      if (typeof input.maxAmount === 'number' && deal.amount.greaterThan(input.maxAmount)) return false;
      return true;
    });

    const sort = typeof input.sort === 'string' ? input.sort : status === 'won' || status === 'lost' ? 'closedate' : 'amount';
    const sorted = [...matched].sort((a, b) => {
      if (sort === 'closedate') return (b.closedate?.getTime() ?? 0) - (a.closedate?.getTime() ?? 0);
      if (sort === 'createdate') return (b.createdate?.getTime() ?? 0) - (a.createdate?.getTime() ?? 0);
      return b.amount.comparedTo(a.amount);
    });
    const limit = typeof input.limit === 'number' ? Math.min(100, Math.max(1, input.limit)) : 25;
    const total = matched.reduce((sum, deal) => sum.plus(deal.amount), new Decimal(0));

    // Who, in totals, so "who closed the most" needs no arithmetic.
    const byOwner = new Map<string, { deals: number; amount: Decimal }>();
    for (const deal of matched) {
      const owner = deal.ownerName ?? 'Unassigned';
      const entry = byOwner.get(owner) ?? { deals: 0, amount: new Decimal(0) };
      entry.deals += 1;
      entry.amount = entry.amount.plus(deal.amount);
      byOwner.set(owner, entry);
    }

    return {
      result: {
        matched: matched.length,
        totalAmount: formatNumber(total.toNumber(), 'currency'),
        shown: Math.min(limit, matched.length),
        byOwner: [...byOwner.entries()]
          .map(([owner, entry]) => ({ owner, deals: entry.deals, amount: formatNumber(entry.amount.toNumber(), 'currency') }))
          .sort((a, b) => b.deals - a.deals),
        deals: sorted.slice(0, limit).map((deal) => {
          const row = toDealRow(deal, scope.stageLabel, company);
          return {
            deal: row.name,
            company: row.company,
            owner: row.owner,
            amount: formatNumber(row.amount, 'currency'),
            stage: row.stage,
            pipeline: deal.pipeline ? (pipelineName.get(deal.pipeline) ?? deal.pipeline) : null,
            status: row.status,
            created: row.created,
            closed: row.closed,
            complianceReviewCompleted: row.reviewed,
            estimatedCloseDate: row.expectedClose,
            leadSource: row.source,
            lineOfBusiness: row.lineOfBusiness,
            createdBy: row.createdBy,
          };
        }),
        scope: input.leadershipScope ? scope.label : 'Every HubSpot deal',
        note:
          matched.length > limit
            ? `Only the first ${limit} are listed; the totals cover all ${matched.length}.`
            : undefined,
      },
      activity: `Found ${matched.length} deal${matched.length === 1 ? '' : 's'}`,
    };
  },
};

/**
 * The HubSpot Leadership review, figure by figure — the same series the page
 * draws, with the definitions they are counted on.
 */
const getLeadershipReview: ToolDefinition = {
  name: 'get_leadership_review',
  description:
    'The HubSpot Leadership dashboard\'s figures for Background Checks deals in the Sales Pipeline: the Pipeline Value tile, SQLs, MQLs, deals created, compliance reviews, proposals, total pipeline value (and minus closed lost), closed won, closed lost, average deal size (2026 and ICP over $10k) by month, and deals won / compliance reviews by lead source — each with Westport\'s definition. Use it for any question about that dashboard; use find_deals for the deals behind a figure.',
  input_schema: {
    type: 'object',
    additionalProperties: false,
    properties: { month: MONTH_ARG },
  },
  async run(input, context) {
    const month = normaliseMonth(input.month, context.session.period.month);
    const session =
      month === context.session.period.month
        ? context.session
        : await openSemanticSession(context.db, context.user, month);
    const scope = scopeLeadership(session);
    const model = loadLeadership2026(scope);
    // The Pipeline Value tile at the top of the dashboard, through the same metric.
    const pipelineValue = resolveKpi(scope.session, 'open_pipeline_value', CONSOLIDATED_CODE);

    const series = (points: MonthlySeries, format: 'count' | 'currency') =>
      Object.fromEntries(
        points.points.map((point) => [
          formatMonth(point.x as MonthKey),
          point.value === null ? 'not available' : formatNumber(point.value, format),
        ]),
      );

    return {
      result: {
        scope: scope.label,
        reportingMonth: formatMonth(month),
        thisYear: model.yearLabel,
        trailing: model.trailingLabel,
        notYetAvailable: model.gaps,
        figures: {
          pipelineValue: {
            asOf: formatMonth(month),
            value: pipelineValue.unavailable ? 'not available' : pipelineValue.formatted,
            breakdown: pipelineValue.citations.map((c) => `${c.label}: ${c.value}`),
            definition:
              'Deal stage is any of Qualified Discovery, Proposal, Solution Alignment, Contracting or Compliance Review (Sales Pipeline), any create date — the current month reads stages as of today.',
          },
          sqlsByMonth: series(model.sqlsByMonth, 'count'),
          mqlsByMonth: series(model.mqlsByMonth, 'count'),
          dealsCreatedByMonth: series(model.dealsCreatedByMonth, 'count'),
          complianceReviewsByMonth: series(model.complianceReviewsByMonth, 'count'),
          complianceReviewsThisYear: model.complianceReviewsByMonth.dealCount,
          proposalsByMonth: series(model.proposalsThisYear, 'count'),
          proposalsThisYear: model.proposalsThisYear.dealCount,
          totalPipelineValueByMonth: series(model.pipelineAddedByMonth, 'currency'),
          totalPipelineMinusClosedLostByMonth: series(model.pipelineLessLostByMonth, 'currency'),
          closedWonByMonth: series(model.closedWonByMonth, 'currency'),
          closedLostByMonth: series(model.closedLostByMonth, 'currency'),
          averageDealSizeByMonth2026: series(model.avgDealSizeByMonth, 'currency'),
          averageDealSizeByMonthIcp: series(model.avgDealSizeIcpByMonth, 'currency'),
          dealsWonByLeadSourceThisYear: model.dealsWonBySource.ytd.map((row) => ({
            source: row.label,
            deals: row.count,
            amount: formatNumber(row.amount, 'currency'),
          })),
          complianceReviewsByLeadSourceThisYear: model.complianceReviewsBySource.ytd.map((row) => ({
            source: row.label,
            deals: row.count,
            amount: formatNumber(row.amount, 'currency'),
          })),
        },
        definitions: model.definitions,
        instruction:
          'Quote these figures as given. For the deals behind any of them, call find_deals with leadershipScope true and the matching dates.',
      },
      activity: `Read the HubSpot Leadership review for ${formatMonth(month)}`,
      citations: [{ label: 'Scope', value: scope.label, source: 'HubSpot' }],
    };
  },
};

/**
 * Booked against billed, account by account — the Account billing page.
 *
 * The only path to "has this account started billing" and "how much has it
 * billed": each won HubSpot account beside the QuickBooks invoices of the
 * customer it is matched to. Nothing here is computed by the model.
 */
/**
 * The revenue picture — existing base, growth from existing customers, new
 * logos — by business line: the Revenue mix page. Westport asked the assistant this ("SHRC work … then just
 * Background Screening") and it had nothing to answer from.
 */
const getRevenueMix: ToolDefinition = {
  name: 'get_revenue_mix',
  description:
    'The revenue picture by business line (QuickBooks classes grouped into ARG divisions such as SHRC, LITS, Claims, plus groups such as Process Service = TP + LITS), for any months, in three parts that add up to revenue: EXISTING REVENUE (base) = what customers already in QuickBooks before the period billed in the same calendar months last year; EXISTING GROWTH = what they bill now minus that base, NET (billing more, minus billing less, minus lost) — can be negative; NEW LOGOS = accounts set up in QuickBooks inside the period that were not there before and had never billed. Also the gross detail (billing more / billing less / lost / cross-sell), month by month, the new-logo customers with their first-ever billing month, the customers growing and declining most, and a per-customer lookup. Records with the same QuickBooks account number (e.g. 9663 Centrica / SmartWatt) or the same name count as one customer. Pass bucket to list the accounts in one part (new logos, existing revenue or existing growth) for a business line, each with the reason it is there, its QuickBooks set-up date and first billing month. Calendar-month comparisons, never rolling 12 months. From QuickBooks Income by Customer, accrual basis. Use for "existing vs new revenue", "how much of SHRC revenue is new business", "growth from existing clients", "net new by division for the 2027 budget", whether a given customer is new or existing, and for the customer list behind any of these. The page has a Customer spreadsheet download with every customer.',
  input_schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      from: { type: 'string', description: 'First month, YYYY-MM. Defaults to January of the reporting year.' },
      to: { type: 'string', description: 'Last month, YYYY-MM. Defaults to the reporting month.' },
      division: { type: 'string', description: 'A division code or name (e.g. "SHRC"); omit for every business line.' },
      bucket: { type: 'string', enum: ['new', 'base', 'growth'], description: 'Lists the accounts in this part, with reasons: new = new logos, base = existing revenue, growth = existing growth. Combine with division, which here may also be a group such as "Process Service".' },
      customer: { type: 'string', description: 'A customer name or QuickBooks account number (or part of one): returns how that customer is classified in each business line (existing / new logo / lost), its first-ever billing month and every QuickBooks record counted with it.' },
    },
  },
  async run(input, context) {
    if (!context.session.consolidatedAvailable) {
      return {
        result: { available: false, explanation: 'Revenue by customer covers the whole company; it is available only to people who can see ARG Total.' },
      };
    }
    const month = context.session.period.month;
    const asMonth = (value: unknown) =>
      typeof value === 'string' && /^\d{4}-\d{2}/.test(value) ? (`${value.slice(0, 7)}-01` as MonthKey) : null;
    const to = asMonth(input.to) ?? month;
    const from = asMonth(input.from) ?? (`${to.slice(0, 4)}-01-01` as MonthKey);
    const months: MonthKey[] = [];
    for (let cursor = from; cursor <= to; ) {
      months.push(cursor);
      const [y, m] = cursor.split('-').map(Number) as [number, number];
      cursor = `${m === 12 ? y + 1 : y}-${String(m === 12 ? 1 : m + 1).padStart(2, '0')}-01` as MonthKey;
      if (months.length > 48) break;
    }
    const wanted = typeof input.division === 'string' ? input.division.trim().toLowerCase() : '';
    const division = wanted
      ? context.session.bundle.divisions.find(
          (d) => d.divisionCode.toLowerCase() === wanted || d.divisionName.toLowerCase().includes(wanted),
        )?.divisionCode ?? null
      : null;
    const group =
      wanted && !division
        ? divisionGroups(context.session.bundle.config, context.session.visibleDivisions).find((g) => g.name.toLowerCase().includes(wanted))
        : undefined;
    if (wanted && !division && !group) {
      return {
        result: {
          available: false,
          explanation: `There is no business line called "${input.division}". They are: ${context.session.bundle.divisions.map((d) => `${d.divisionCode} (${d.divisionName})`).join(', ')}.`,
        },
      };
    }
    const mix = await loadRevenueMix(context.db, context.session, { months, divisionCode: division });
    const fromMonth = from.slice(0, 7);
    const money = (value: number) => formatNumber(value, 'currency');
    const line = (row: (typeof mix.lines)[number]) => ({
      businessLine: row.label,
      quickBooksClasses: row.classes,
      sameMonthsLastYear: money(row.priorYearTotal),
      existingRevenueBase: money(row.existingBase),
      existingGrowthNet: money(row.existingGrowth),
      newLogos: money(row.netNew),
      revenue: money(row.total),
      newLogoShare: row.total ? `${Math.round((row.netNew / row.total) * 100)}%` : null,
      growthDetail: {
        billingMore: money(row.existingIncrease),
        billingLess: money(-row.existingDecline),
        lost: money(-row.lostRevenue),
        ofWhichCrossSellNewToThisLine: row.key === 'ARG_TOTAL' || row.key.startsWith('GROUP:') ? null : money(row.crossSell),
      },
      customers: Number.isNaN(row.existingCustomers)
        ? 'not added across lines (a customer can bill in both)'
        : { existing: row.existingCustomers, newLogos: row.newCustomers, lost: row.lostCustomers },
    });
    const customer = (c: (typeof mix.topNew)[number]) => ({
      customer: c.name,
      ...(c.alsoIncludes.length ? { sameAccountNumberAlso: c.alsoIncludes } : {}),
      businessLine: c.line,
      revenue: money(c.revenue),
      setUpInQuickBooks: setUpLabel(c) ?? 'not read yet',
      ...(c.possibleMatch ? { possibleDuplicateOf: c.possibleMatch } : {}),
    });
    const bucket = MIX_BUCKETS.find((id) => id === input.bucket);
    const bucketAccounts = bucket
      ? (() => {
          const label = group ? groupLabel(group) : (division ?? 'ARG Total');
          const all = accountsIn(accountsAcross(mix.customers, group ? group.divisions : null, label), bucket, fromMonth);
          return {
            part: MIX_BUCKET_LABELS[bucket],
            businessLine: label,
            accounts: all.length,
            total: money(all.reduce((sum, row) => sum + row.amount, 0)),
            listed: Math.min(all.length, 60),
            rows: all.slice(0, 60).map((row) => ({
              account: row.name,
              amount: money(row.amount),
              thisPeriod: money(row.revenue),
              sameMonthsLastYear: money(row.priorYear),
              setUpInQuickBooks: setUpLabel(row) ?? 'not read yet',
              firstBilled: row.firstMonth,
              why: row.reason,
              ...(row.possibleMatch ? { possibleDuplicateOf: row.possibleMatch } : {}),
            })),
          };
        })()
      : null;
    return {
      result: {
        period: `${from.slice(0, 7)} to ${to.slice(0, 7)}`,
        unavailable: mix.unavailable,
        customerHistoryFrom: mix.historyFrom,
        monthsOfHistoryBeforePeriod: mix.monthsOfHistory,
        rule:
          'Customer = QuickBooks records sharing an account number or a name, or linked to one account in Account billing, counted once; jobs count as parent. ' +
          (mix.setUpDatesLoaded
            ? 'New logo = first set up in QuickBooks inside the period, with no income in ANY business line before it. A customer set up earlier that bills for the first time now is existing growth.' +
              (mix.importDays.length ? ` Accounts dated ${mix.importDays.join(', ')} were loaded into QuickBooks in bulk that day and already existed, so they are not new logos.` : '')
            : 'New logos are PROVISIONAL: QuickBooks set-up dates have not been read yet, so a customer billing for the first time counts as new. Say so, and that pulling QuickBooks Customers in Admin applies the set-up date.') +
          '  Existing revenue (base) = existing customers\' revenue in the same calendar months last year; existing growth = their revenue now minus that base (net: billing more − billing less − lost). Existing revenue + existing growth + new logos = revenue, for every line and month. ARG Total nets each customer across lines.',
        ...(bucketAccounts ? { accountsInPart: bucketAccounts } : {}),
        firstBilledThisPeriodButSetUpEarlier: { customers: mix.firstBilledSetUpEarlier.customers, revenue: money(mix.firstBilledSetUpEarlier.revenue), countedAs: 'existing growth' },
        newLogosThatMayBeDuplicates: { customers: mix.possibleDuplicates.customers, revenue: money(mix.possibleDuplicates.revenue) },
        total: line(mix.total),
        byBusinessLine: mix.lines.map(line),
        groups: divisionGroups(context.session.bundle.config, mix.lines.map((l) => l.key)).map((group) =>
          line(sumLines(`GROUP:${group.name}`, groupLabel(group), mix.lines.filter((l) => group.divisions.includes(l.key)))),
        ),
        byMonth: mix.byMonth.map((point) => ({
          month: point.month.slice(0, 7),
          existingRevenueBase: money(point.base),
          existingGrowth: money(point.growth),
          newLogos: money(point.netNew),
          revenue: money(point.total),
        })),
        largestNewLogos: mix.topNew.map((c) => ({ ...customer(c), firstEverBilled: c.firstMonth })),
        existingGrowingMost: mix.topGrowth.map((c) => ({ ...customer(c), sameMonthsLastYear: money(c.priorYear) })),
        existingDecliningOrLost: mix.topDecline.map((c) => ({ ...customer(c), sameMonthsLastYear: money(c.priorYear), lost: c.kind === 'lost' })),
        page: '/revenue-mix',
        ...(typeof input.customer === 'string' && input.customer.trim()
          ? {
              customerLookup: (() => {
                const needle = input.customer.trim().toLowerCase();
                const found = mix.customers.filter((c) =>
                  [c.name, ...c.alsoIncludes].some((name) => name.toLowerCase().includes(needle)),
                );
                return found.length
                  ? found.slice(0, 20).map((c) => ({
                      ...customer(c),
                      classification: c.kind === 'new' ? 'new logo' : c.kind === 'lost' ? 'existing, no revenue this period' : 'existing',
                      sameMonthsLastYear: money(c.priorYear),
                      firstEverBilled: c.firstMonth,
                      why: classificationOf(c, fromMonth),
                    }))
                  : `No customer matching "${input.customer}" billed in the period or the same months last year.`;
              })(),
            }
          : {}),
      },
      activity: `Split revenue into existing base, growth and new logos, ${from.slice(0, 7)} to ${to.slice(0, 7)}`,
      citations: [{ label: 'Revenue (Income by Customer)', value: String(Math.round(mix.total.total)), source: 'QBO' }],
    };
  },
};

/**
 * What was billed on a salesperson's accounts, at any deal stage. Westport,
 * December 2026, for Petrina Reynolds's accounts: "does the stage not matter as
 * long as they are in HubSpot listed?"
 */
const getBillingByAccount: ToolDefinition = {
  name: 'get_billing_by_account',
  description:
    'What QuickBooks billed each HubSpot account in a period, WHATEVER STAGE its deals are at (open, won, lost, or no deal at all). An account is a salesperson\'s when they own a deal on it or own the company in HubSpot. Use this for "what was billed on Petrina\'s accounts", "is Morgan & Morgan billing", "which of her accounts have no billing". Returns per account: HubSpot stages, the matched QuickBooks customer and how it was matched, billed in the period, same period last year, last invoice; and for accounts with no QuickBooks customer, why, with similar names. For booked versus billed since the win, use get_account_billing instead.',
  input_schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      salesperson: { type: 'string', description: 'Name or part of it. Omit for every account.' },
      account: { type: 'string', description: 'Account or QuickBooks customer name, or part of it.' },
      from: { type: 'string', description: 'YYYY-MM or YYYY-MM-DD. Defaults to January 1 of this year.' },
      to: { type: 'string', description: 'YYYY-MM or YYYY-MM-DD, inclusive. Defaults to today.' },
      lineOfBusiness: { type: 'string', description: 'e.g. "Background Checks".' },
      only: { type: 'string', enum: ['billed', 'not_billed', 'unmatched'], description: 'Keep only accounts billed in the period, matched but not billed, or with no QuickBooks customer.' },
      limit: { type: 'integer', minimum: 1, maximum: 150 },
    },
  },
  async run(input, context) {
    if (!context.session.consolidatedAvailable) {
      return { result: { available: false, explanation: 'Billing by customer covers the whole company and is available only to people who can see ARG Total.' } };
    }
    const now = new Date();
    const start = dayBound(input.from, false) ?? new Date(Date.UTC(now.getUTCFullYear(), 0, 1));
    const end = dayBound(input.to, true) ?? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
    let owner: string | null = null;
    if (typeof input.salesperson === 'string' && input.salesperson.trim()) {
      const wanted = input.salesperson.trim().toLowerCase();
      const names = [...new Set(context.session.bundle.deals.map((deal) => deal.ownerName ?? 'Unassigned'))].sort();
      const hits = names.filter((name) => name.toLowerCase() === wanted);
      const near = hits.length ? hits : names.filter((name) => name.toLowerCase().includes(wanted));
      if (near.length !== 1) {
        return {
          result: {
            available: false,
            explanation: near.length ? `Several salespeople match "${input.salesperson}": ${near.join(', ')}. Ask which one.` : `Nobody called "${input.salesperson}" owns a deal in HubSpot.`,
            salespeople: near.length ? near : names,
          },
        };
      }
      owner = near[0]!;
    }
    const model = await loadOwnerAccounts(context.db, context.session, {
      owners: owner ? [owner] : null,
      start,
      endExclusive: end,
      linesOfBusiness: typeof input.lineOfBusiness === 'string' ? [input.lineOfBusiness] : null,
    });
    if (model.unavailable) {
      return { result: { available: false, explanation: model.unavailable, instruction: 'Say this is not available yet and why. Do not estimate billing.' } };
    }
    const needle = typeof input.account === 'string' ? input.account.trim().toLowerCase() : '';
    const rows = model.rows.filter((row) => {
      if (needle && ![row.account, row.match.customerName ?? ''].some((name) => name.toLowerCase().includes(needle))) return false;
      if (input.only === 'billed') return row.billed !== 0;
      if (input.only === 'not_billed') return Boolean(row.match.customerId) && row.billed === 0;
      if (input.only === 'unmatched') return !row.match.customerId;
      return true;
    });
    const money = (value: number) => formatNumber(value, 'currency');
    const seen = new Set<string>();
    const counted = rows.filter((row) => !row.billingKey || (!seen.has(row.billingKey) && Boolean(seen.add(row.billingKey))));
    const limit = typeof input.limit === 'number' ? Math.min(150, Math.max(1, input.limit)) : 60;
    return {
      result: {
        available: true,
        salesperson: owner ?? 'everyone',
        period: `${start.toISOString().slice(0, 10)} – ${new Date(end.getTime() - 86_400_000).toISOString().slice(0, 10)}`,
        rule: 'Deal stage does not matter: every account the salesperson holds in HubSpot is included. Billed = QuickBooks invoices less credit memos, excluding sales tax.',
        accounts: rows.length,
        matchedToQuickBooks: rows.filter((row) => row.match.customerId).length,
        notMatched: rows.filter((row) => !row.match.customerId).length,
        billed: money(counted.reduce((sum, row) => sum + row.billed, 0)),
        samePeriodLastYear: money(counted.reduce((sum, row) => sum + row.billedPriorYear, 0)),
        ...(model.priorYearPartial ? { lastYearNote: `Invoices are held only from ${model.invoicesFrom}, so last year is partial.` } : {}),
        listed: Math.min(rows.length, limit),
        rows: rows.slice(0, limit).map((row) => ({
          account: row.account,
          hubspotStages: row.stages.length ? row.stages : [STANDING_LABEL[row.standing]],
          quickBooksCustomer: row.match.customerName,
          ...(row.match.chosen ? { billedAsAllOf: row.match.chosen.map((customer) => customer.name) } : {}),
          matchedBy: row.match.method,
          ...(row.match.customerId
            ? { billed: money(row.billed), samePeriodLastYear: money(row.billedPriorYear), lastInvoice: row.lastInvoice }
            : { billed: 'unknown: not matched', whyNotMatched: row.match.reason ?? 'Marked in Admin as having no QuickBooks customer.', similarCustomers: row.match.suggestions.map((s) => s.name) }),
          ...(row.countedWith ? { sameQuickBooksCustomerAs: row.countedWith } : {}),
        })),
        page: '/accounts?view=all',
        instruction:
          'Never say an account must be closed won before billing shows. For an unmatched account say it has no matched QuickBooks customer yet, name the similar customers, and say an administrator or the CFO can choose the right one on Account billing → All HubSpot accounts.',
      },
      activity: `Read QuickBooks billing for ${owner ? `${owner}'s` : 'the'} ${rows.length} account${rows.length === 1 ? '' : 's'}`,
      link: { href: `/accounts?${new URLSearchParams({ view: 'all', ...(owner ? { owner } : {}) }).toString()}`, label: 'Open billing by account' },
    };
  },
};

/**
 * Arithmetic, done by code on figures a tool returned. The model is told never
 * to calculate; without this it had nowhere to go for "what share is that" and
 * either declined or worked it out unseen.
 */
const calculate: ToolDefinition = {
  name: 'calculate',
  description:
    'Exact arithmetic on figures other tools ALREADY returned in this conversation: a total, a difference, a percentage change, a share, an average or a ratio. Every input must be a figure a tool returned (or the user typed); anything else is refused. Use it whenever no tool returns the derived number directly. Never do the arithmetic yourself.',
  input_schema: {
    type: 'object',
    additionalProperties: false,
    required: ['operation', 'values'],
    properties: {
      operation: {
        type: 'string',
        enum: ['sum', 'difference', 'percent_change', 'share', 'average', 'ratio'],
        description: 'difference = first − second. percent_change = from the second (base) to the first. share = first as a % of second. ratio = first ÷ second.',
      },
      values: {
        type: 'array',
        minItems: 2,
        maxItems: 40,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['label', 'value'],
          properties: { label: { type: 'string' }, value: { type: 'number', description: 'Exactly as returned, sign included, e.g. 258952 for $258,952.' } },
        },
      },
      format: { type: 'string', enum: ['currency', 'number'], description: 'For sum, difference and average. Default currency.' },
    },
  },
  async run(input, context) {
    const values = (Array.isArray(input.values) ? (input.values as Array<{ label?: unknown; value?: unknown }>) : []).map((entry) => ({
      label: String(entry.label ?? ''),
      value: Number(entry.value),
    }));
    if (values.length < 2 || values.some((entry) => !Number.isFinite(entry.value))) {
      return { result: { ok: false, error: 'Give at least two numeric values.' } };
    }
    const known = evidenceNumbers(context.evidence ?? []);
    const unknown = values.filter((entry) => !known.some((n) => Math.abs(n - Math.abs(entry.value)) <= 0.5));
    if (unknown.length) {
      return {
        result: {
          ok: false,
          error: `No tool returned ${unknown.map((entry) => `${entry.label} (${entry.value})`).join(', ')}. Call the tool that returns it first, then calculate.`,
        },
      };
    }
    const operation = String(input.operation);
    const numbers = values.map((entry) => new Decimal(entry.value));
    const [a, b] = [numbers[0]!, numbers[1]!];
    if (['difference', 'percent_change', 'share', 'ratio'].includes(operation) && numbers.length !== 2) {
      return { result: { ok: false, error: `${operation} takes exactly two values.` } };
    }
    if (['percent_change', 'share', 'ratio'].includes(operation) && b.isZero()) {
      return { result: { ok: false, error: `${values[1]!.label} is zero, so a ${operation.replace('_', ' ')} is not defined. Say so.` } };
    }
    const total = numbers.reduce((sum, n) => sum.plus(n), new Decimal(0));
    const plain = (n: Decimal) => (input.format === 'number' ? n.toDecimalPlaces(2).toNumber().toLocaleString('en-US') : formatNumber(n.toNumber(), 'currency'));
    const percent = (n: Decimal) => `${n.times(100).toFixed(1)}%`;
    const answers: Record<string, () => string> = {
      sum: () => plain(total),
      average: () => plain(total.div(numbers.length)),
      difference: () => plain(a.minus(b)),
      percent_change: () => percent(a.minus(b).div(b.abs())),
      share: () => percent(a.div(b)),
      ratio: () => a.div(b).toFixed(2),
    };
    const answer = answers[operation]?.();
    if (answer === undefined) return { result: { ok: false, error: `Unknown operation ${operation}.` } };
    return { result: { ok: true, operation, inputs: values, answer }, activity: `Calculated the ${operation.replace('_', ' ')} of ${values.length} figures` };
  },
};

const getAccountBilling: ToolDefinition = {
  name: 'get_account_billing',
  description:
    'Which accounts closed won in HubSpot have started billing in QuickBooks, and how much each has billed since it was won, against what was booked and what a 12-month straight line says should have billed by now. Returns per account: owner, won and live dates, booked, expected by now, billed since won, % of expected, last invoice, status (Not billing, Behind pace, On pace, Ahead, Waiting for first invoice, No QuickBooks customer) and which QuickBooks customer it was matched to and how. Filter by won dates, owner, account name, status, Line of Business. Use this for any question about whether won deals are billing, booked versus billed for an account or a month of bookings, and alerts.',
  input_schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      wonFrom: { type: 'string', description: 'Deals won from this month or day (YYYY-MM or YYYY-MM-DD). Defaults to January of the current year.' },
      wonTo: { type: 'string', description: 'Deals won up to and including this month or day. Defaults to today.' },
      owner: { type: 'string', description: 'Salesperson / account owner, or part of the name.' },
      account: { type: 'string', description: 'Account name, or part of it.' },
      status: {
        type: 'string',
        enum: ['NOT_BILLING', 'BEHIND', 'ON_PACE', 'AHEAD', 'WAITING', 'NO_MATCH', 'REACHED', 'NEEDS_ATTENTION'],
      },
      lineOfBusiness: { type: 'string', description: 'e.g. "Background Checks".' },
      limit: { type: 'integer', minimum: 1, maximum: 100 },
    },
  },
  async run(input, context) {
    if (!context.session.consolidatedAvailable) {
      return {
        result: {
          available: false,
          explanation: 'Billing by customer covers the whole company and is available only to people who can see ARG Total.',
        },
      };
    }
    const now = new Date();
    const from = dayBound(input.wonFrom, false) ?? new Date(Date.UTC(now.getUTCFullYear(), 0, 1));
    const to = dayBound(input.wonTo, true) ?? new Date(now.getTime() + 86_400_000);
    const model = await loadAccountBilling(context.db, context.session, {
      wonFrom: from,
      wonTo: to,
      lineOfBusiness: typeof input.lineOfBusiness === 'string' ? input.lineOfBusiness : null,
    });

    if (model.unavailable) {
      return {
        result: {
          available: false,
          explanation: model.unavailable,
          instruction: 'Say this is not available yet and why. Do not estimate billing.',
        },
      };
    }

    const like = (value: string, wanted: unknown) =>
      typeof wanted !== 'string' || value.toLowerCase().includes(wanted.toLowerCase());
    const rows = model.rows.filter((row) => {
      if (!like(row.account, input.account)) return false;
      if (typeof input.owner === 'string' && !row.owners.some((owner) => like(owner, input.owner))) return false;
      if (input.status === 'NEEDS_ATTENTION') return row.status === 'NOT_BILLING' || row.status === 'BEHIND';
      if (typeof input.status === 'string' && row.status !== (input.status as BillingStatus)) return false;
      return true;
    });
    const limit = typeof input.limit === 'number' ? Math.min(100, Math.max(1, input.limit)) : 40;
    const money = (value: number) => formatNumber(value, 'currency');
    const total = (pick: (row: (typeof rows)[number]) => number) => rows.reduce((sum, row) => sum + pick(row), 0);

    return {
      result: {
        available: true,
        asOf: model.asOf,
        wonBetween: `${from.toISOString().slice(0, 10)} – ${new Date(to.getTime() - 86_400_000).toISOString().slice(0, 10)}`,
        accounts: rows.length,
        accountsBilling: rows.filter((row) => row.billedSinceWon > 0).length,
        booked: money(total((row) => row.booked)),
        expectedByNow: money(total((row) => row.expectedToDate)),
        billedSinceWon: money(total((row) => row.billedSinceWon)),
        needAttention: rows.filter((row) => row.status === 'NOT_BILLING' || row.status === 'BEHIND').length,
        rows: rows.slice(0, limit).map((row) => ({
          account: row.account,
          owners: row.owners,
          deals: row.deals.map((deal) => `${deal.name} (${money(deal.amount)}, won ${deal.closed})`),
          wonOn: row.wonOn,
          liveSince: row.goLiveOn,
          booked: money(row.booked),
          expectedByNow: money(row.expectedToDate),
          billedSinceWon: money(row.billedSinceWon),
          billedLast30Days: money(row.billedLast30Days),
          percentOfExpected: row.pctOfExpected === null ? null : `${Math.round(row.pctOfExpected * 100)}%`,
          lastInvoice: row.lastInvoice,
          status: BILLING_STATUS_LABEL[row.status],
          quickbooksCustomer: row.match.customerName,
          alsoCountedSameAccountNumber: row.match.relatedCustomers,
          whyNoMatch: row.match.reason,
          matchedBy:
            row.match.method === 'CONFIRMED'
              ? 'confirmed by Westport'
              : row.match.method === 'DOMAIN'
                ? 'shared domain (not yet confirmed)'
                : row.match.method === 'NAME'
                  ? 'same name (not yet confirmed)'
                  : 'not matched',
          billedBeforeWonLast12Months: row.billedBeforeWon ? money(row.billedBeforeWon) : undefined,
        })),
        basis:
          `Booked is the won deal amount, read as what the account bills over its first ${CONTRACT_MONTHS} months from going live; ` +
          'expected by now spreads it evenly. Billed is QuickBooks invoices less credit memos, excluding tax, since the win, ' +
          'for the matched customer and its sub-customers. Matches by domain or name are suggestions until confirmed in Admin.',
        instruction:
          'Quote these figures as given. Name accounts whose match is not yet confirmed as such. Point the reader to the Account billing page for the full list.',
      },
      activity: `Compared ${rows.length} won account${rows.length === 1 ? '' : 's'} with QuickBooks billing`,
      citations: [{ label: 'Billed since won', value: money(total((row) => row.billedSinceWon)), source: 'QuickBooks' }],
    };
  },
};

/** Keeping a view, so it is on the dashboard next month without being rebuilt. */
const saveViewTool: ToolDefinition = {
  name: 'save_view',
  description:
    'Save a chart so it appears permanently on the Views page. Pass the same specification you passed to make_chart (with kind:"metric") or make_pipeline_view (with kind:"pipeline"). Only do this when the user asks for the view to be kept, added or pinned — building a chart in conversation does not need saving.',
  input_schema: {
    type: 'object',
    additionalProperties: false,
    required: ['name', 'spec'],
    properties: {
      name: { type: 'string', description: 'What to call it on the Views page.' },
      description: { type: 'string', description: 'One line on why it exists.' },
      spec: {
        type: 'object',
        description:
          'The view specification. Include "kind": "metric" for a metrics chart or "kind": "pipeline" for a deal view.',
      },
    },
  },
  async run(input, context) {
    const name = typeof input.name === 'string' ? input.name : '';
    const spec = input.spec as Record<string, unknown> | undefined;
    if (!spec) return { result: { saved: false, error: 'No specification was given.' } };

    try {
      // Resolved before it is stored. Saving a spec that cannot render would
      // put a permanently broken card on the dashboard, and the person who
      // asked for it would not find out until they next opened the page.
      const executed = executeSavedView(context.session, spec);

      const saved = await saveView(context.db, context.user, {
        name: name || executed.chart.title,
        description: typeof input.description === 'string' ? input.description : null,
        spec,
        byAgent: true,
      });

      return {
        result: {
          saved: true,
          id: saved.id,
          summary: executed.summary,
          instruction: `Tell the user it is saved and visible on the Views page as "${saved.name}".`,
        },
        view: executed.chart,
        activity: `Saved the view "${saved.name}"`,
      };
    } catch (error) {
      return {
        result: {
          saved: false,
          error: error instanceof Error ? error.message : 'The view could not be saved.',
        },
      };
    }
  },
};

/** What is already saved, so the assistant does not build a duplicate. */
const listSavedViews: ToolDefinition = {
  name: 'list_saved_views',
  description:
    'List the views already saved to the Views page. Check here before saving a new one so you extend or replace rather than duplicating.',
  input_schema: { type: 'object', additionalProperties: false, properties: {} },
  async run(_input, context) {
    const views = await listViews(context.db, context.user);
    return {
      result: {
        views: views.map((view) => ({
          id: view.id,
          name: view.name,
          description: view.description,
          kind: view.spec.kind,
          builtByAssistant: view.createdByAgent,
        })),
      },
      activity: `Listed ${views.length} saved view${views.length === 1 ? '' : 's'}`,
    };
  },
};

export const AGENT_TOOLS: ToolDefinition[] = [
  listKpis,
  getKpi,
  comparePeriods,
  getPlStatement,
  getFinanceOverview,
  getTrend,
  compareDivisions,
  explainFigure,
  getVarianceDrivers,
  getPeriodState,
  getReconStatus,
  makeChart,
  makePipelineView,
  listPipelineFields,
  findDeals,
  getLeadershipReview,
  getAccountBilling,
  getBillingByAccount,
  getRevenueMix,
  calculate,
  ...SHAREPOINT_TOOLS,
  ...DASHBOARD_TOOLS,
  saveViewTool,
  listSavedViews,
  listSources,
  getConnectionStatus,
  getDataProvenance,
  planExtraction,
  getLoadHistory,
];

/**
 * Tools that read QuickBooks figures, and the dashboard each one belongs to.
 * Never offered to — and never run for — a person whose dashboards
 * (lib/auth/pages.ts) do not include it, whatever they ask: revenue mix comes
 * with the Revenue mix dashboard, billing with Account billing, and the rest
 * with the P&L dashboards. Without a P&L dashboard their semantic session holds
 * no QuickBooks facts either, so the KPI tools that stay read those KPIs as
 * unavailable rather than inventing them.
 */
const FINANCIAL_TOOLS = new Set([
  'get_pl_statement',
  'get_finance_overview',
  'explain_figure',
  'get_variance_drivers',
  'get_recon_status',
  'list_sharepoint_documents',
  'read_sharepoint_document',
  'propose_sharepoint_plan_load',
  'plan_extraction',
  'get_load_history',
  'get_data_provenance',
]);

type AccessHolder = Pick<SessionUser, 'canViewFinancials' | 'pages'>;

function mayUse(tool: ToolDefinition, user: AccessHolder): boolean {
  if (tool.name === 'get_revenue_mix') return seesRevenueMix(user);
  if (tool.name === 'get_account_billing' || tool.name === 'get_billing_by_account') return seesBilling(user);
  if (FINANCIAL_TOOLS.has(tool.name)) return seesFinancials(user);
  return true;
}

/** The tools this person may use. */
export function toolsFor(user: AccessHolder): ToolDefinition[] {
  return AGENT_TOOLS.filter((tool) => mayUse(tool, user));
}

export function toolByName(name: string, user?: AccessHolder): ToolDefinition | undefined {
  return (user ? toolsFor(user) : AGENT_TOOLS).find((tool) => tool.name === name);
}

/**
 * Executes a confirmed extraction.
 *
 * This is the only path that writes source data on an agent's behalf, and it
 * runs only after a human clicked confirm. The run is recorded end to end so it
 * can be reversed.
 */
export async function confirmExtraction(
  db: Database,
  user: SessionUser,
  loadRunId: string,
): Promise<{ ok: boolean; message: string }> {
  if (!can(user, 'RUN_INGESTION')) {
    return { ok: false, message: 'You are not permitted to run ingestion.' };
  }

  const [run] = await db
    .select()
    .from(t.loadRun)
    .where(and(eq(t.loadRun.id, loadRunId), eq(t.loadRun.status, 'PREVIEW')))
    .limit(1);

  if (!run) {
    return { ok: false, message: 'That extraction is no longer awaiting confirmation.' };
  }

  // Loading a budget or forecast from a registered SharePoint file.
  if (run.entity === 'sharepoint_plan') return confirmSharePointPlan(db, user, run);

  const connector = getConnector(run.sourceSystem as SourceSystemCode);
  if (!(await connector.isConfigured())) {
    await db
      .update(t.loadRun)
      .set({
        status: 'FAILED',
        errorMessage: `${connector.label} has no credentials configured.`,
        finishedAt: new Date(),
      })
      .where(eq(t.loadRun.id, loadRunId));
    return {
      ok: false,
      message: `${connector.label} is not connected. Sign in to it in Admin, then run this again — nothing was written.`,
    };
  }

  await db
    .update(t.loadRun)
    .set({ status: 'RUNNING', confirmedAt: new Date() })
    .where(eq(t.loadRun.id, loadRunId));

  // The work itself lives in lib/etl/ingest.ts, shared with the Sync button in
  // Admin. A load started from a conversation and one started from a button must
  // produce the same run, the same provenance and the same reconciliation.
  const { executeLoadRun, resumeLoadRun } = await import('@/lib/etl/ingest');

  // A pull is sliced now: the connector stops on a budget and hands back a
  // cursor rather than fetching a whole portal in one call. Keep resuming until
  // the source says there is no more, or until this request runs out of room.
  const deadline = Date.now() + 200_000;
  let outcome = await executeLoadRun(db, user, run, 'AGENT_EXTRACTION_CONFIRMED');
  let recordsRead = outcome.recordsRead;
  let rowsWritten = outcome.rowsWritten;

  while (outcome.ok && !outcome.done && Date.now() < deadline) {
    outcome = await resumeLoadRun(db, user, loadRunId);
    recordsRead += outcome.recordsRead;
    rowsWritten += outcome.rowsWritten;
  }

  if (!outcome.ok) {
    // An unmapped class or account is not a bug to be worked around — it is a
    // question for Westport, and the message names exactly what to answer.
    return {
      ok: false,
      message: `The pull did not complete and the warehouse is unchanged: ${outcome.error}`,
    };
  }

  // What was read is written and committed either way. The difference is whether
  // the source has more — and saying "the dashboards now read HubSpot" over a
  // pull that stopped two thirds of the way through is exactly the kind of
  // confident wrong answer this codebase exists to refuse.
  const summary = outcome.done
    ? `Pulled ${recordsRead.toLocaleString()} record${recordsRead === 1 ? '' : 's'} from ` +
      `${connector.label} and wrote ${rowsWritten.toLocaleString()} row` +
      `${rowsWritten === 1 ? '' : 's'} into the warehouse. The dashboards now read ` +
      `${connector.label} for this window.`
    : `Pulled ${recordsRead.toLocaleString()} record${recordsRead === 1 ? '' : 's'} from ` +
      `${connector.label} so far and wrote ${rowsWritten.toLocaleString()} row` +
      `${rowsWritten === 1 ? '' : 's'}, all committed — but ${connector.label} has more than one ` +
      `pull can take in a single request, so this window is NOT fully loaded yet. The run is ` +
      `still open and resumes where it stopped: press Pull in Admin, or ask me again, to finish ` +
      `it. Treat ${connector.label} figures for this window as incomplete until then.`;

  return {
    ok: true,
    message: outcome.notes.length ? `${summary}\n\n${outcome.notes.join('\n')}` : summary,
  };
}

export { sumPl };
