/**
 * §6 — The KPI Dictionary. All 24, defined exactly once.
 *
 * "Every KPI is defined once, in the semantic layer, and reused by every
 * dashboard, export and AI answer... Formulas below are the authority — they
 * were reverse-engineered from the live Excel and confirmed against it."
 *
 * Nothing in this file reads the database. A KPI is a pure function of
 * (period, bundle, divisions), which is why the tie-out suite can assert every
 * one of them against §13.1 without standing up a server.
 *
 * The `/kpi-dictionary` page is generated from this registry at request time, so
 * the published dictionary can never drift from the implementation.
 */
import Decimal from 'decimal.js';
import { safeDiv } from '@/lib/money';
import {
  balanceSheetFor,
  budgetFor,
  hasPl,
  sumBudget,
  sumPl,
  sumPlOverMonths,
  sumSpend,
  key,
  type FactBundle,
} from './facts';
import { addMonths, annualise, daysInMonth, monthBounds, type MonthKey } from './periods';
import type { Citation, KpiComputation, KpiDefinition, KpiInput, Unavailable } from './types';

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

const ZERO = new Decimal(0);

/**
 * §4.2 derived measures. Computed, never stored.
 *
 *   gross_profit         = revenue − cogs      // payroll_direct is NOT subtracted
 *   net_operating_income = gross_profit − opex // payroll_expense is NOT subtracted
 *   net_profit           = net_operating_income + other_income − other_expense
 *                          — QuickBooks' Net Income
 */
function grossProfitOf(pl: { revenue: Decimal; cogs: Decimal }): Decimal {
  return pl.revenue.minus(pl.cogs);
}

function netOperatingIncomeOf(pl: { revenue: Decimal; cogs: Decimal; opex: Decimal }): Decimal {
  return grossProfitOf(pl).minus(pl.opex);
}

function netProfitOf(pl: {
  revenue: Decimal;
  cogs: Decimal;
  opex: Decimal;
  otherIncome?: Decimal;
  otherExpense?: Decimal;
}): Decimal {
  return netOperatingIncomeOf(pl)
    .plus(pl.otherIncome ?? ZERO)
    .minus(pl.otherExpense ?? ZERO);
}

/**
 * Westport, November 2026: "Deal stage is any of Qualified Discovery, Proposal,
 * Solution Alignment, Contracting, or Compliance Review (Sales Pipeline) … and
 * get rid of the trailing 12 months and leave it open to any deal that meets
 * the above qualifications, no matter when the create date is."
 */
export const OPEN_PIPELINE_STAGES = [
  'Qualified Discovery',
  'Proposal',
  'Solution Alignment',
  'Contracting',
  'Compliance Review',
] as const;

/** Compared the way HubSpot's "is any of" compares: case and punctuation aside. */
function sameLabel(stored: string | null | undefined, wanted: string): boolean {
  if (!stored) return false;
  const normal = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, '');
  return normal(stored) === normal(wanted);
}

function unavailable(reason: Unavailable['reason'], detail: string): KpiComputation {
  return { value: null, unavailable: { reason, detail }, citations: [] };
}

function money(label: string, value: Decimal, source: Citation['source'], month?: MonthKey): Citation {
  return { label, value: value.toDecimalPlaces(2).toString(), source, periodMonth: month };
}

/**
 * The budget a comparison is made against when none is named.
 *
 * QuickBooks' own budget first — it is the one ARG maintains in its books, and
 * the one it asked to be measured against — then the operating budget from
 * Google Sheets.
 */
/** A budget or forecast uploaded in Admin (Excel or CSV), e.g. the 2027 budget. */
export const UPLOADED_BUDGET = 'UPLOAD_BUDGET';
export const UPLOADED_FORECAST = 'UPLOAD_FORECAST';

/**
 * The budget a year is measured against: one uploaded for that year first —
 * Westport, November 2026: "Would like to upload a Budget and Forecast for 2027
 * and be able to have regular check-ins to how we are doing to plan" — then
 * QuickBooks' own, then the Sheets budget.
 */
export function preferredBudgetScenario(bundle: FactBundle, year?: number): string {
  if (year !== undefined) {
    const prefix = `${UPLOADED_BUDGET}|${year}-`;
    for (const key of bundle.budget.keys()) if (key.startsWith(prefix)) return UPLOADED_BUDGET;
  }
  for (const key of bundle.budget.keys()) if (key.startsWith('QBO_BUDGET|')) return 'QBO_BUDGET';
  for (const key of bundle.company.keys()) if (key.startsWith('QBO_BUDGET|')) return 'QBO_BUDGET';
  return 'MONTHLY_BUDGET';
}

const NO_PL_FOR_PERIOD =
  'No profit-and-loss data has been loaded for this period and division. Showing nothing rather than zero — a missing figure must never read as $0.';

/**
 * Defect 2: the balance sheet may carry no division-level data at all.
 *
 * "If QBO cannot produce a classed balance sheet, DSO, DPO, CCC and Cash Runway
 * are ARG-Total-only in Phase 1. Flag this to Westport before building the
 * Finance dashboard."
 *
 * Open item #1 decides this. Until then the flag governs, and a division-level
 * request returns an explicit unavailable rather than a zero.
 */
function balanceSheetScope(input: KpiInput): Unavailable | null {
  const classed = input.bundle.config.get('BALANCE_SHEET_CLASSED')?.value === 'true';
  if (classed || input.isConsolidated) return null;
  return {
    reason: 'NOT_AVAILABLE_BY_DIVISION',
    detail:
      'ARG does not class its balance sheet in QuickBooks, so this metric is available at ARG Total only in Phase 1 (Defect 2, open item 1). It is not zero — the underlying data was never captured by division.',
  };
}

/**
 * §4.6: "Before you build them, confirm with Westport how a HubSpot deal is
 * attributed to a division... If no reliable attribution exists, sales and
 * marketing KPIs report at ARG Total only in Phase 1. Do not invent an
 * attribution rule."
 */
/**
 * Whether HubSpot has ever been read.
 *
 * Zero deals and no HubSpot connection produce the same empty list, and the two
 * mean opposite things: one says ARG booked nothing this month, the other says
 * nobody has looked. Reporting $0 for the second is the "showing zero instead of
 * nothing" failure §2 names, and it is worse on a freshly deployed system than
 * anywhere else, because every sales figure reads zero and looks like a
 * catastrophe rather than an empty warehouse.
 */
function hubspotNotLoaded(input: KpiInput): Unavailable | null {
  if (input.bundle.loadedSources.has('HUBSPOT')) return null;

  // Records in hand settle it regardless of what the load history says. A
  // warehouse holding deals has plainly been loaded from somewhere, and the
  // seeded dataset writes one run labelled SEED rather than one per source —
  // so keying only on the label reported "not loaded" over five hundred deals.
  if (input.bundle.deals.length || input.bundle.contacts.length || input.bundle.meetings.length) {
    return null;
  }

  return {
    reason: 'NO_DATA',
    detail:
      'HubSpot has not been loaded yet, so there are no deals, contacts or meetings to measure. ' +
      'This is not zero — nothing has been read. Sign in to HubSpot in Admin and pull, and this ' +
      'fills in.',
  };
}

/** The two HubSpot guards, in the order a reader would ask about them. */
function hubspotScope(input: KpiInput): Unavailable | null {
  return hubspotNotLoaded(input) ?? hubspotDivisionScope(input);
}

function hubspotDivisionScope(input: KpiInput): Unavailable | null {
  if (input.isConsolidated) return null;
  const attribution = input.bundle.config.get('HUBSPOT_DIVISION_ATTRIBUTION');
  if (attribution?.value && attribution.value !== 'none' && attribution.isConfirmed) return null;
  return {
    reason: 'NOT_AVAILABLE_BY_DIVISION',
    detail:
      'No confirmed rule attributes a HubSpot deal to a division, so sales and marketing metrics report at ARG Total only (open item 2). No attribution rule has been invented in its place.',
  };
}

/**
 * §6 Marketing: "Marketing spend must resolve to a specific, agreed set of QBO
 * accounts... An unagreed denominator makes all of them unusable."
 */
function spendDefinitionScope(bundle: FactBundle, configKey: string): Unavailable | null {
  const entry = bundle.config.get(configKey);
  if (entry?.value && entry.isConfirmed) return null;
  return {
    reason: 'PENDING_DEFINITION',
    detail: `The account set for ${configKey} has not been signed off by Westport (open item 4). An unagreed denominator makes this metric unusable, so it is withheld rather than estimated.`,
  };
}

/** Deals closed within the reporting month. */
function dealsClosedIn(bundle: FactBundle, month: MonthKey, divisions: string[], isConsolidated: boolean) {
  const { start, endExclusive } = monthBounds(month);
  return bundle.deals.filter((deal) => {
    if (!deal.isClosed || !deal.closedate) return false;
    if (deal.closedate < start || deal.closedate >= endExclusive) return false;
    return isConsolidated || (deal.divisionCode !== null && divisions.includes(deal.divisionCode));
  });
}

// ---------------------------------------------------------------------------
// Base measures — the P&L lines every dashboard reads
// ---------------------------------------------------------------------------

interface BaseSpec {
  id: string;
  /** The row this line is called in the pre-existing Excel model. */
  workbookLabel?: string;
  name: string;
  definition: string;
  formula: string;
  higherIsBetter: boolean;
  pick: (pl: ReturnType<typeof sumPl>) => Decimal;
  notes?: string;
}

const BASE_MEASURES: BaseSpec[] = [
  {
    id: 'revenue',
    workbookLabel: 'Total Revenue / Total Income',
    name: 'Revenue',
    definition: 'Total income for the month, from QuickBooks.',
    formula: 'QBO total income',
    higherIsBetter: true,
    pick: (pl) => pl.revenue,
  },
  {
    id: 'payroll_direct',
    workbookLabel: 'Total Payroll - Direct',
    name: 'Payroll — Direct (memo)',
    definition:
      'Direct labour payroll. A MEMO line: it is already a component of COGS and must never be subtracted separately.',
    formula: 'Sum of payroll accounts classified within COGS',
    higherIsBetter: false,
    pick: (pl) => pl.payrollDirect,
    notes:
      '§4.2 MEMO ONLY. Subtracting this alongside COGS double-counts payroll and understates profit at every division, in every month, on every dashboard.',
  },
  {
    id: 'cogs',
    workbookLabel: 'Total COGS',
    name: 'COGS',
    definition: 'Total cost of goods sold, inclusive of direct payroll.',
    formula: 'QBO total cost of goods sold (inclusive of payroll_direct)',
    higherIsBetter: false,
    pick: (pl) => pl.cogs,
  },
  {
    id: 'gross_profit',
    workbookLabel: 'Gross Profit',
    name: 'Gross Profit',
    definition: 'Revenue less COGS. Direct payroll is not subtracted — it is already inside COGS.',
    formula: 'revenue − cogs',
    higherIsBetter: true,
    pick: (pl) => grossProfitOf(pl),
    notes:
      '§13.1 guard: SHRC gross profit for March 2026 is $71,451. If it computes to $38,407 the payroll memo column has been subtracted.',
  },
  {
    id: 'payroll_expense',
    workbookLabel: 'Total Payroll Expense',
    name: 'Payroll Expense (memo)',
    definition:
      'Administrative payroll. A MEMO line: already a component of operating expense and never subtracted separately.',
    formula: 'Sum of payroll accounts classified within OpEx',
    higherIsBetter: false,
    pick: (pl) => pl.payrollExpense,
    notes: '§4.2 MEMO ONLY.',
  },
  {
    id: 'opex',
    workbookLabel: 'Total OpEx',
    name: 'Operating Expense',
    definition: 'Total operating expense, inclusive of administrative payroll.',
    formula: 'QBO total operating expense (inclusive of payroll_expense)',
    higherIsBetter: false,
    pick: (pl) => pl.opex,
  },
  {
    id: 'net_operating_income',
    workbookLabel: 'Net Operating Income',
    name: 'Net Operating Income',
    definition: 'Gross profit less operating expenses — QuickBooks’ Net Operating Income, before other income and other expenses.',
    formula: 'gross_profit − opex',
    higherIsBetter: true,
    pick: (pl) => netOperatingIncomeOf(pl),
  },
  {
    id: 'other_income',
    workbookLabel: 'Other Income',
    name: 'Other Income',
    definition: 'QuickBooks’ Other Income section (e.g. interest income), below net operating income. Not revenue.',
    formula: 'QBO total other income',
    higherIsBetter: true,
    pick: (pl) => pl.otherIncome,
  },
  {
    id: 'other_expense',
    workbookLabel: 'Other Expenses',
    name: 'Other Expenses',
    definition: 'QuickBooks’ Other Expenses section — depreciation, amortization, interest — below net operating income. Not operating expense.',
    formula: 'QBO total other expenses',
    higherIsBetter: false,
    pick: (pl) => pl.otherExpense,
  },
  {
    id: 'depreciation_amortization',
    workbookLabel: 'Depreciation & Amortization',
    name: 'Depreciation & Amortization (memo)',
    definition: 'Depreciation and amortization accounts, wherever QuickBooks lists them. A MEMO line: already inside other expenses (or operating expenses) and never subtracted again.',
    formula: 'Sum of accounts named depreciation or amortization',
    higherIsBetter: false,
    pick: (pl) => pl.depreciationAmortization,
    notes: 'MEMO ONLY.',
  },
  {
    id: 'net_profit',
    workbookLabel: 'NOI %',
    name: 'Net Profit',
    definition: 'QuickBooks’ Net Income: net operating income plus other income less other expenses.',
    formula: 'gross_profit − opex + other_income − other_expense',
    higherIsBetter: true,
    pick: (pl) => netProfitOf(pl),
  },
];

const baseDefinitions: KpiDefinition[] = BASE_MEASURES.map((spec) => ({
  workbookLabel: spec.workbookLabel,
  id: spec.id,
  name: spec.name,
  category: 'base',
  definition: spec.definition,
  formula: spec.formula,
  sourceSystem: 'QuickBooks Online',
  format: 'currency',
  higherIsBetter: spec.higherIsBetter,
  refreshCadence: 'Daily while the month is open; frozen on close',
  specReference: '§4.2',
  notes: spec.notes,
  compute: ({ period, bundle, divisions }) => {
    if (!hasPl(bundle, period.month, divisions)) {
      return unavailable('NO_DATA', NO_PL_FOR_PERIOD);
    }
    const pl = sumPl(bundle, period.month, divisions);
    return {
      value: spec.pick(pl),
      citations: [
        money('Revenue', pl.revenue, 'QBO', period.month),
        money('COGS', pl.cogs, 'QBO', period.month),
        money('OpEx', pl.opex, 'QBO', period.month),
        ...(pl.otherIncome.isZero() ? [] : [money('Other income', pl.otherIncome, 'QBO', period.month)]),
        ...(pl.otherExpense.isZero() ? [] : [money('Other expenses', pl.otherExpense, 'QBO', period.month)]),
      ],
    };
  },
}));

// Ratio measures, used by the Finance dashboard's ratio block.
const RATIOS: Array<{
  id: string;
  name: string;
  higherIsBetter: boolean;
  numerator: (pl: ReturnType<typeof sumPl>) => Decimal;
}> = [
  { id: 'cogs_pct', name: 'COGS %', higherIsBetter: false, numerator: (pl) => pl.cogs },
  { id: 'gross_profit_pct', name: 'Gross Profit %', higherIsBetter: true, numerator: grossProfitOf },
  { id: 'opex_pct', name: 'OpEx %', higherIsBetter: false, numerator: (pl) => pl.opex },
  { id: 'net_profit_pct', name: 'Net Profit %', higherIsBetter: true, numerator: netProfitOf },
];

const ratioDefinitions: KpiDefinition[] = RATIOS.map((spec) => ({
  id: spec.id,
  name: spec.name,
  category: 'base',
  definition: `${spec.name} of revenue for the month.`,
  formula: `${spec.id.replace('_pct', '')} ÷ revenue`,
  sourceSystem: 'QuickBooks Online',
  format: 'percent',
  higherIsBetter: spec.higherIsBetter,
  refreshCadence: 'Daily while the month is open; frozen on close',
  specReference: '§9.2 ratio block',
  compute: ({ period, bundle, divisions }) => {
    if (!hasPl(bundle, period.month, divisions)) return unavailable('NO_DATA', NO_PL_FOR_PERIOD);
    const pl = sumPl(bundle, period.month, divisions);
    return {
      value: safeDiv(spec.numerator(pl), pl.revenue),
      citations: [money('Revenue', pl.revenue, 'QBO', period.month)],
    };
  },
}));

const DSO_NO_SALES = 'N/A — there is no revenue in the period, so days sales outstanding cannot be calculated (shown as N/A, not 0).';

/**
 * Days sales outstanding over a run of months, per Westport's DSO note
 * (December 2026):
 *
 *   DSO = A/R ÷ net credit sales × days in the period
 *
 * A/R is QuickBooks' balance sheet A/R at the end of the last month ('ending'),
 * or the average of A/R at the end of the month before the run and at its end
 * ('average'). Sales are QuickBooks Total Income over the same months. Days are
 * the months' calendar days: 28–31 for one month, 89–92 for three. Worked
 * example from the note: A/R $450,000, sales $300,000, 30 days → 45 days.
 *
 * Never 0 for want of data: no balance sheet, a month without a P&L, or no
 * sales reads as unavailable (N/A).
 */
export function dsoOver(input: KpiInput, months: MonthKey[], basis: 'ending' | 'average'): KpiComputation {
  const scope = balanceSheetScope(input);
  if (scope) return { value: null, unavailable: scope, citations: [] };
  const { bundle, divisions, isConsolidated } = input;
  const first = months[0]!;
  const last = months[months.length - 1]!;

  const ending = balanceSheetFor(bundle, last, divisions, isConsolidated);
  if (!ending) return unavailable('NO_DATA', 'No balance sheet loaded for this period.');
  const opening = basis === 'average' ? balanceSheetFor(bundle, addMonths(first, -1), divisions, isConsolidated) : null;
  if (basis === 'average' && !opening) {
    return unavailable('NO_DATA', 'No balance sheet is loaded for the month before the period, so average A/R cannot be formed.');
  }
  const missing = months.filter((month) => !hasPl(bundle, month, divisions));
  if (missing.length) return unavailable('NO_DATA', NO_PL_FOR_PERIOD);

  const revenue = sumPlOverMonths(bundle, months, divisions).revenue;
  if (!revenue.gt(0)) return unavailable('NO_DATA', DSO_NO_SALES);
  const days = months.reduce((sum, month) => sum + daysInMonth(month), 0);
  const ar = opening ? opening.accountsReceivable.plus(ending.accountsReceivable).div(2) : ending.accountsReceivable;
  const span = months.length === 1 ? 'month' : `${months.length} months`;

  return {
    value: ar.div(revenue).times(days),
    citations: [
      ...(opening ? [money('A/R at the start (prior month end)', opening.accountsReceivable, 'QBO', addMonths(first, -1))] : []),
      money(opening ? 'A/R at the end' : `A/R at ${span === 'month' ? 'month' : 'period'} end`, ending.accountsReceivable, 'QBO', last),
      ...(opening ? [money('Average A/R', ar, 'Derived')] : []),
      money(`Revenue for the ${span}`, revenue, 'QBO', last),
      { label: `Days in the ${span}`, value: String(days), source: 'Derived' },
    ],
    components: { accountsReceivable: ar, revenue, days: new Decimal(days) },
  };
}

// ---------------------------------------------------------------------------
// Finance (8) — source: QuickBooks Online
// ---------------------------------------------------------------------------

const financeDefinitions: KpiDefinition[] = [
  {
    id: 'dso',
    workbookLabel: 'Daily Sales Outstanding',
    name: 'Days Sales Outstanding',
    category: 'finance',
    definition: 'How long it takes ARG to collect what it has billed: monthly DSO.',
    formula: '(A/R at month end ÷ revenue for the month) × days in month',
    sourceSystem: 'QuickBooks Online',
    format: 'days',
    higherIsBetter: false,
    refreshCadence: 'Daily while the month is open',
    specReference: '§6 Finance; Westport DSO note, December 2026',
    notes:
      'Days in month is actual calendar days (28–31), not 30. Revenue is QuickBooks Total Income — ARG bills on account, so it stands for net credit sales. With no revenue in the month DSO is N/A, never 0.',
    compute: (input) => dsoOver(input, [input.period.month], 'ending'),
  },
  {
    id: 'dso_rolling_3m',
    name: 'DSO (rolling 3 months)',
    category: 'finance',
    definition: 'DSO over the last three months, which smooths a single month’s billing swings.',
    formula: '(A/R at the end of the 3 months ÷ revenue for the 3 months) × days in the 3 months (89–92)',
    sourceSystem: 'QuickBooks Online',
    format: 'days',
    higherIsBetter: false,
    refreshCadence: 'Daily while the month is open',
    specReference: 'Westport DSO note, December 2026',
    notes: 'The three months end with the reporting month. N/A when the three months have no revenue or one of them has no P&L loaded.',
    compute: (input) => dsoOver(input, input.period.trailingThreeMonths, 'ending'),
  },
  {
    id: 'dso_avg_ar',
    name: 'DSO (monthly, average A/R)',
    category: 'finance',
    definition: 'Monthly DSO on the average of opening and closing A/R, which steadies it when A/R moves sharply within the month.',
    formula: '(((A/R at prior month end + A/R at month end) ÷ 2) ÷ revenue for the month) × days in month',
    sourceSystem: 'QuickBooks Online',
    format: 'days',
    higherIsBetter: false,
    refreshCadence: 'Daily while the month is open',
    specReference: 'Westport DSO note, December 2026 (alternative)',
    compute: (input) => dsoOver(input, [input.period.month], 'average'),
  },
  {
    id: 'dso_rolling_3m_avg_ar',
    name: 'DSO (rolling 3 months, average A/R)',
    category: 'finance',
    definition: 'Rolling three-month DSO on the average of A/R at the start and the end of the three months.',
    formula: '(((A/R before the 3 months + A/R at their end) ÷ 2) ÷ revenue for the 3 months) × days in the 3 months',
    sourceSystem: 'QuickBooks Online',
    format: 'days',
    higherIsBetter: false,
    refreshCadence: 'Daily while the month is open',
    specReference: 'Westport DSO note, December 2026 (alternative)',
    compute: (input) => dsoOver(input, input.period.trailingThreeMonths, 'average'),
  },
  {
    id: 'dpo',
    workbookLabel: 'Daily Payables Outstanding',
    name: 'Days Payable Outstanding',
    category: 'finance',
    definition: 'How long ARG takes to pay what it owes.',
    formula: '(A/P at month end ÷ COGS for the month) × days in month',
    sourceSystem: 'QuickBooks Online',
    format: 'days',
    // Paying later conserves cash, so a higher DPO reads favourably in
    // isolation. It is presented beside DSO and CCC for exactly that reason.
    higherIsBetter: true,
    refreshCadence: 'Daily while the month is open',
    specReference: '§6 Finance',
    compute: (input) => {
      const scope = balanceSheetScope(input);
      if (scope) return { value: null, unavailable: scope, citations: [] };

      const { period, bundle, divisions, isConsolidated } = input;
      const bs = balanceSheetFor(bundle, period.month, divisions, isConsolidated);
      if (!bs) return unavailable('NO_DATA', 'No balance sheet loaded for this period.');
      const pl = sumPl(bundle, period.month, divisions);

      return {
        value: safeDiv(bs.accountsPayable, pl.cogs).times(period.daysInMonth),
        citations: [
          money('A/P at month end', bs.accountsPayable, 'QBO', period.month),
          money('COGS for the month', pl.cogs, 'QBO', period.month),
          { label: 'Days in month', value: String(period.daysInMonth), source: 'Derived' },
        ],
      };
    },
  },
  {
    id: 'ccc',
    workbookLabel: 'Cash Conversion Cycle',
    name: 'Cash Conversion Cycle',
    category: 'finance',
    definition: 'Days between paying suppliers and collecting from customers.',
    formula: 'DSO − DPO',
    sourceSystem: 'QuickBooks Online',
    format: 'days',
    higherIsBetter: false,
    refreshCadence: 'Daily while the month is open',
    specReference: '§6 Finance',
    notes:
      'Inventory days are zero — ARG is a services business. There is deliberately no DIO term.',
    compute: (input) => {
      const scope = balanceSheetScope(input);
      if (scope) return { value: null, unavailable: scope, citations: [] };

      const { period, bundle, divisions, isConsolidated } = input;
      const bs = balanceSheetFor(bundle, period.month, divisions, isConsolidated);
      if (!bs) return unavailable('NO_DATA', 'No balance sheet loaded for this period.');
      const pl = sumPl(bundle, period.month, divisions);
      if (!pl.revenue.gt(0)) return unavailable('NO_DATA', DSO_NO_SALES);

      const dso = safeDiv(bs.accountsReceivable, pl.revenue).times(period.daysInMonth);
      const dpo = safeDiv(bs.accountsPayable, pl.cogs).times(period.daysInMonth);

      return {
        value: dso.minus(dpo),
        citations: [
          { label: 'DSO', value: dso.toDecimalPlaces(1).toString(), source: 'Derived' },
          { label: 'DPO', value: dpo.toDecimalPlaces(1).toString(), source: 'Derived' },
        ],
        components: { dso, dpo },
      };
    },
  },
  {
    id: 'cash_runway',
    workbookLabel: 'Cash Runway (Months)',
    name: 'Cash Runway',
    category: 'finance',
    definition: 'Months of operating expense the current cash balance covers.',
    formula: 'Cash at month end ÷ monthly OpEx',
    sourceSystem: 'QuickBooks Online',
    format: 'months',
    higherIsBetter: true,
    refreshCadence: 'Daily while the month is open',
    specReference: '§6 Finance, §7, Defect 6',
    notes:
      'OpEx-only denominator, confirmed by Westport — not total cash out, not OpEx plus COGS. Defect 6: single-month OpEx swings materially, so a trailing-three-month-average variant is available via the `variant` option. The single-month figure is the default so it ties to the Excel.',
    compute: (input) => {
      const scope = balanceSheetScope(input);
      if (scope) return { value: null, unavailable: scope, citations: [] };

      const { period, bundle, divisions, options, isConsolidated } = input;
      const bs = balanceSheetFor(bundle, period.month, divisions, isConsolidated);
      if (!bs) return unavailable('NO_DATA', 'No balance sheet loaded for this period.');

      const useTrailing = options?.variant === 'trailing_3m';
      const denominator = useTrailing
        ? sumPlOverMonths(bundle, period.trailingThreeMonths, divisions).opex.div(
            period.trailingThreeMonths.length,
          )
        : sumPl(bundle, period.month, divisions).opex;

      return {
        value: safeDiv(bs.cash, denominator),
        citations: [
          money('Cash at month end', bs.cash, 'QBO', period.month),
          money(
            useTrailing ? 'Trailing 3-month average OpEx' : 'Monthly OpEx',
            denominator,
            'QBO',
            period.month,
          ),
        ],
        components: { cash: bs.cash, opex: denominator },
      };
    },
  },
  {
    id: 'revenue_run_rate',
    workbookLabel: 'Revenue Run Rate $',
    name: 'Revenue Run Rate',
    category: 'finance',
    definition: 'Annualised revenue, projected from year-to-date performance.',
    formula: '(YTD revenue ÷ months elapsed) × 12',
    sourceSystem: 'QuickBooks Online',
    format: 'currency',
    higherIsBetter: true,
    refreshCadence: 'Daily while the month is open',
    specReference: '§6 Finance, §7',
    notes:
      'Annualised from YTD, NOT single month × 12. §13.1: ARG Total for March 2026 is roughly $5,640,939; $6,538,128 is March alone annualised, which is the wrong method and the easiest run-rate error to make.',
    compute: ({ period, bundle, divisions }) => {
      if (!hasPl(bundle, period.month, divisions)) return unavailable('NO_DATA', NO_PL_FOR_PERIOD);
      const ytd = sumPlOverMonths(bundle, period.ytdMonths, divisions);
      return {
        value: new Decimal(annualise(ytd.revenue.toNumber(), period.monthsElapsed)),
        citations: [
          money('YTD revenue', ytd.revenue, 'QBO'),
          { label: 'Months elapsed', value: String(period.monthsElapsed), source: 'Derived' },
        ],
        components: { ytdRevenue: ytd.revenue },
      };
    },
  },
  {
    id: 'ytd_gross_margin_pct',
    workbookLabel: 'Gross Profit Run Rate %',
    name: 'YTD Gross Margin %',
    category: 'finance',
    definition: 'Year-to-date gross profit as a share of year-to-date revenue.',
    formula: 'YTD gross profit ÷ YTD revenue',
    sourceSystem: 'QuickBooks Online',
    format: 'percent',
    higherIsBetter: true,
    refreshCadence: 'Daily while the month is open',
    specReference: '§6 Finance, Defect 5',
    notes:
      'Defect 5: labelled "Gross Profit Run Rate %" in the Excel. That label is wrong — this is a year-to-date margin, not an annualised run rate. The number was always correct; only the name misled.',
    compute: ({ period, bundle, divisions }) => {
      if (!hasPl(bundle, period.month, divisions)) return unavailable('NO_DATA', NO_PL_FOR_PERIOD);
      const ytd = sumPlOverMonths(bundle, period.ytdMonths, divisions);
      return {
        value: safeDiv(grossProfitOf(ytd), ytd.revenue),
        citations: [
          money('YTD gross profit', grossProfitOf(ytd), 'Derived'),
          money('YTD revenue', ytd.revenue, 'QBO'),
        ],
      };
    },
  },
  {
    id: 'ytd_net_margin_pct',
    workbookLabel: 'Net Profit Run Rate %',
    name: 'YTD Net Margin %',
    category: 'finance',
    definition: 'Year-to-date net profit as a share of year-to-date revenue.',
    formula: 'YTD net profit ÷ YTD revenue',
    sourceSystem: 'QuickBooks Online',
    format: 'percent',
    higherIsBetter: true,
    refreshCadence: 'Daily while the month is open',
    specReference: '§6 Finance, Defect 5',
    notes: 'Defect 5: relabelled from "Net Profit Run Rate %", which it never was.',
    compute: ({ period, bundle, divisions }) => {
      if (!hasPl(bundle, period.month, divisions)) return unavailable('NO_DATA', NO_PL_FOR_PERIOD);
      const ytd = sumPlOverMonths(bundle, period.ytdMonths, divisions);
      return {
        value: safeDiv(netProfitOf(ytd), ytd.revenue),
        citations: [
          money('YTD net profit', netProfitOf(ytd), 'Derived'),
          money('YTD revenue', ytd.revenue, 'QBO'),
        ],
      };
    },
  },
  {
    id: 'budget_attainment',
    name: 'Budget vs. Actual (attainment)',
    category: 'finance',
    definition:
      'Actual revenue as a ratio of budgeted revenue, shown alongside the dollar variance.',
    formula: 'Attainment ratio = actual ÷ budget · Variance $ = actual − budget',
    sourceSystem: 'QuickBooks Online + Budget',
    format: 'ratio',
    higherIsBetter: true,
    refreshCadence: 'Daily while the month is open',
    specReference: '§6 Finance, §7',
    notes:
      'Attainment ratio, NOT variance %. A deliberate Westport convention — preserve it. The two columns are labelled distinctly ("Attainment %" and "Variance $") because in the Excel a reader sees "−36,773" beside "84%" and reasonably assumes both are variances. Direction matters: above 100% is good on revenue and gross profit, bad on COGS, OpEx and payroll.',
    compute: ({ period, bundle, divisions, options, isConsolidated }) => {
      const scenario = String(options?.scenario ?? preferredBudgetScenario(bundle, period.fiscalYear));
      const lineItem = (options?.lineItem ?? 'revenue') as 'revenue' | 'cogs' | 'opex';
      const months = options?.scope === 'ytd' ? period.ytdMonths : [period.month];

      const budget = budgetFor(bundle, scenario, months, divisions, lineItem, isConsolidated);
      if (budget === null) {
        return unavailable(
          'NO_DATA',
          `No ${scenario === 'TENX' ? '10X plan' : 'budget'} figures exist for this period and scope. ` +
            (scenario === 'TENX'
              ? 'The 10X plan covers 2026–2029 only and is blank outside that range.'
              : 'Create the budget in QuickBooks (or load a budget tab from Google Sheets) and pull again.'),
        );
      }
      if (!hasPl(bundle, period.month, divisions)) return unavailable('NO_DATA', NO_PL_FOR_PERIOD);

      const actualPl = sumPlOverMonths(bundle, months, divisions);
      const actual =
        lineItem === 'revenue' ? actualPl.revenue : lineItem === 'cogs' ? actualPl.cogs : actualPl.opex;

      return {
        value: safeDiv(actual, budget),
        citations: [
          money('Actual', actual, 'QBO'),
          money('Budget', budget, 'Budget'),
          { label: 'Scenario', value: scenario, source: 'Budget' },
        ],
        components: { actual, budget, varianceDollars: actual.minus(budget) },
      };
    },
  },
];

/**
 * §6: "Add two derived measures the Excel is missing but the dashboards need...
 * These are what 'run rate' actually means and what the Executive dashboard
 * should show."
 */
const additionalRunRates: KpiDefinition[] = (
  [
    ['gross_profit_run_rate', 'Gross Profit Run Rate', grossProfitOf],
    ['net_profit_run_rate', 'Net Profit Run Rate', netProfitOf],
  ] as const
).map(([id, name, pick]) => ({
  id,
  name,
  category: 'finance' as const,
  definition: `Annualised ${name.replace(' Run Rate', '').toLowerCase()}, projected from year-to-date.`,
  formula: `(YTD ${name.replace(' Run Rate', '').toLowerCase()} ÷ months elapsed) × 12`,
  sourceSystem: 'QuickBooks Online',
  format: 'currency' as const,
  higherIsBetter: true,
  refreshCadence: 'Daily while the month is open',
  specReference: '§6 — added; missing from the Excel',
  notes: 'Uses the same annualisation method as Revenue Run Rate.',
  compute: ({ period, bundle, divisions }: KpiInput) => {
    if (!hasPl(bundle, period.month, divisions)) return unavailable('NO_DATA', NO_PL_FOR_PERIOD);
    const ytd = sumPlOverMonths(bundle, period.ytdMonths, divisions);
    const ytdValue = pick(ytd);
    return {
      value: new Decimal(annualise(ytdValue.toNumber(), period.monthsElapsed)),
      citations: [
        money(`YTD ${name.replace(' Run Rate', '')}`, ytdValue, 'Derived'),
        { label: 'Months elapsed', value: String(period.monthsElapsed), source: 'Derived' as const },
      ],
    };
  },
}));

const cashPosition: KpiDefinition = {
  id: 'cash_position',
  name: 'Cash Position',
  category: 'finance',
  definition: 'Cash and equivalents at month end.',
  formula: 'Balance sheet cash at month end',
  sourceSystem: 'QuickBooks Online',
  format: 'currency',
  higherIsBetter: true,
  refreshCadence: 'Daily while the month is open',
  specReference: '§9.1 Executive tiles',
  compute: (input) => {
    const scope = balanceSheetScope(input);
    if (scope) return { value: null, unavailable: scope, citations: [] };
    const bs = balanceSheetFor(input.bundle, input.period.month, input.divisions, input.isConsolidated);
    if (!bs) return unavailable('NO_DATA', 'No balance sheet loaded for this period.');
    return { value: bs.cash, citations: [money('Cash', bs.cash, 'QBO', input.period.month)] };
  },
};

// ---------------------------------------------------------------------------
// Sales (9) — source: HubSpot
// ---------------------------------------------------------------------------

const salesDefinitions: KpiDefinition[] = [
  {
    id: 'dollars_booked',
    name: 'Dollars Booked',
    category: 'sales',
    definition: 'Value of deals won in the period.',
    formula: 'SUM(amount) WHERE is_closed_won = true AND closedate in period',
    sourceSystem: 'HubSpot',
    format: 'currency',
    higherIsBetter: true,
    refreshCadence: 'Daily, overnight',
    specReference: '§6 Sales',
    compute: (input) => {
      const scope = hubspotScope(input);
      if (scope) return { value: null, unavailable: scope, citations: [] };
      const closed = dealsClosedIn(input.bundle, input.period.month, input.divisions, input.isConsolidated);
      const won = closed.filter((deal) => deal.isClosedWon);
      const total = won.reduce((sum, deal) => sum.plus(deal.amount), ZERO);
      return {
        value: total,
        citations: [
          { label: 'Deals won', value: String(won.length), source: 'HubSpot' },
          money('Total value', total, 'HubSpot', input.period.month),
        ],
      };
    },
  },
  {
    id: 'count_of_bookings',
    name: 'Count of Bookings',
    category: 'sales',
    definition: 'Number of deals won in the period.',
    formula: 'COUNT(deals) WHERE is_closed_won = true AND closedate in period',
    sourceSystem: 'HubSpot',
    format: 'count',
    higherIsBetter: true,
    refreshCadence: 'Daily, overnight',
    specReference: '§6 Sales',
    compute: (input) => {
      const scope = hubspotScope(input);
      if (scope) return { value: null, unavailable: scope, citations: [] };
      const won = dealsClosedIn(input.bundle, input.period.month, input.divisions, input.isConsolidated).filter(
        (deal) => deal.isClosedWon,
      );
      return {
        value: new Decimal(won.length),
        citations: [{ label: 'Deals won', value: String(won.length), source: 'HubSpot' }],
      };
    },
  },
  {
    id: 'average_booking_value',
    name: 'Average Booking Value',
    category: 'sales',
    definition: 'Average value of a deal won in the period.',
    formula: 'Dollars Booked ÷ Count of Bookings',
    sourceSystem: 'HubSpot',
    format: 'currency',
    higherIsBetter: true,
    refreshCadence: 'Daily, overnight',
    specReference: '§6 Sales',
    compute: (input) => {
      const scope = hubspotScope(input);
      if (scope) return { value: null, unavailable: scope, citations: [] };
      const won = dealsClosedIn(input.bundle, input.period.month, input.divisions, input.isConsolidated).filter(
        (deal) => deal.isClosedWon,
      );
      const total = won.reduce((sum, deal) => sum.plus(deal.amount), ZERO);
      return {
        value: safeDiv(total, won.length),
        citations: [
          money('Dollars booked', total, 'HubSpot', input.period.month),
          { label: 'Count of bookings', value: String(won.length), source: 'HubSpot' },
        ],
      };
    },
  },
  {
    id: 'booking_rate_pct',
    name: 'Booking Rate %',
    category: 'sales',
    definition: 'Share of deals closed in the period that were won.',
    formula: 'Closed-won deals ÷ total deals closed in period (won + lost)',
    sourceSystem: 'HubSpot',
    format: 'percent',
    higherIsBetter: true,
    refreshCadence: 'Daily, overnight',
    specReference: '§6 Sales',
    notes:
      'The denominator is deals CLOSED in the period — won plus lost — not all open deals. §6: "State the denominator on the dashboard — it is the single most commonly misread sales metric."',
    compute: (input) => {
      const scope = hubspotScope(input);
      if (scope) return { value: null, unavailable: scope, citations: [] };
      const closed = dealsClosedIn(input.bundle, input.period.month, input.divisions, input.isConsolidated);
      if (closed.length === 0) {
        return unavailable('NO_DATA', 'No deals closed in this period, so there is no rate to report.');
      }
      const won = closed.filter((deal) => deal.isClosedWon);
      return {
        value: safeDiv(won.length, closed.length),
        citations: [
          { label: 'Deals won', value: String(won.length), source: 'HubSpot' },
          { label: 'Deals closed (won + lost)', value: String(closed.length), source: 'HubSpot' },
        ],
        components: { won: new Decimal(won.length), closed: new Decimal(closed.length) },
      };
    },
  },
  {
    id: 'pipeline_value',
    name: 'Pipeline Value',
    category: 'sales',
    definition: 'Total value of deals still open as of the reporting date.',
    formula: 'SUM(amount) of deals created by month end and not closed by month end',
    notes: 'Reconstructed from each deal\'s create and close dates, so a past month shows the pipeline as it stood then. Amounts are the deal\'s current amount — HubSpot does not keep amount history on this connection.',
    sourceSystem: 'HubSpot',
    format: 'currency',
    higherIsBetter: true,
    refreshCadence: 'Daily, overnight',
    specReference: '§6 Sales',
    compute: (input) => {
      const scope = hubspotScope(input);
      if (scope) return { value: null, unavailable: scope, citations: [] };
      // Open AT THE END OF THE REPORTING MONTH, not today. A deal counts if it
      // had been created by then and had not yet closed. Reading today's open
      // deals for every month made each past month, and every "vs prior month",
      // report the same figure — a flat line labelled as a trend.
      const { endExclusive } = monthBounds(input.period.month);
      const open = input.bundle.deals.filter((deal) => {
        const inScope =
          input.isConsolidated ||
          (deal.divisionCode !== null && input.divisions.includes(deal.divisionCode));
        if (!inScope) return false;
        if (deal.createdate && deal.createdate >= endExclusive) return false;
        if (!deal.isClosed) return true;
        return deal.closedate !== null && deal.closedate >= endExclusive;
      });
      const total = open.reduce((sum, deal) => sum.plus(deal.amount), ZERO);
      return {
        value: total,
        citations: [
          { label: 'Open deals at month end', value: String(open.length), source: 'HubSpot' },
          money('Pipeline value', total, 'HubSpot'),
        ],
      };
    },
  },
  {
    id: 'open_pipeline_value',
    name: 'Pipeline Value (Leadership: open stages)',
    category: 'sales',
    definition:
      'Value of the deals in an open working stage — Qualified Discovery, Proposal, Solution Alignment, Contracting or Compliance Review — whenever they were created.',
    formula: 'SUM(amount) of deals whose stage at month end is any of the five open stages',
    notes:
      'Westport\'s definition, November 2026, matching their HubSpot filter: deal stage is any of the five, no limit on create date. The current month reads each deal\'s stage today, as HubSpot does; a past month reads the stage each deal was in at that month\'s end, from its stage history. Amounts are the deal\'s current amount.',
    sourceSystem: 'HubSpot (deal stage history)',
    format: 'currency',
    higherIsBetter: true,
    refreshCadence: 'Daily, overnight',
    specReference: '§6 Sales',
    compute: (input) => {
      const scope = hubspotScope(input);
      if (scope) return { value: null, unavailable: scope, citations: [] };
      const stageIds = new Set(
        input.bundle.dealStages
          .filter((stage) => OPEN_PIPELINE_STAGES.some((name) => sameLabel(stage.label, name)))
          .map((stage) => stage.stageId),
      );
      if (stageIds.size === 0) {
        return unavailable(
          'NO_DATA',
          `Deal stages have not loaded, so deals cannot be narrowed to ${OPEN_PIPELINE_STAGES.join(', ')}.`,
        );
      }

      const { endExclusive } = monthBounds(input.period.month);
      // This month: today's stage, so the figure is the one HubSpot's own filter
      // shows. A past month: the stage the deal was in when that month ended.
      const today = endExclusive > new Date();
      const lastEntryBefore = new Map<string, { stage: string; at: Date }>();
      if (!today) {
        for (const entry of input.bundle.stageEntries) {
          if (entry.enteredAt >= endExclusive) continue;
          const seen = lastEntryBefore.get(entry.dealId);
          if (!seen || entry.enteredAt > seen.at) {
            lastEntryBefore.set(entry.dealId, { stage: entry.stage, at: entry.enteredAt });
          }
        }
      }

      const labelOf = new Map(input.bundle.dealStages.map((stage) => [stage.stageId, stage.label]));
      const byStage = new Map<string, { count: number; total: Decimal }>();
      const open = input.bundle.deals.filter((deal) => {
        const inScope =
          input.isConsolidated ||
          (deal.divisionCode !== null && input.divisions.includes(deal.divisionCode));
        if (!inScope) return false;
        if (deal.createdate && deal.createdate >= endExclusive) return false;
        const stage = today ? deal.dealstage : (lastEntryBefore.get(deal.dealId)?.stage ?? deal.dealstage);
        if (!stage || !stageIds.has(stage)) return false;
        const label = labelOf.get(stage) ?? stage;
        const row = byStage.get(label) ?? { count: 0, total: ZERO };
        byStage.set(label, { count: row.count + 1, total: row.total.plus(deal.amount) });
        return true;
      });
      const total = open.reduce((sum, deal) => sum.plus(deal.amount), ZERO);
      return {
        value: total,
        citations: [
          { label: 'Deals in an open stage', value: String(open.length), source: 'HubSpot' },
          ...[...byStage.entries()].map(([label, row]) =>
            money(`${label} (${row.count} deals)`, row.total, 'HubSpot'),
          ),
          money('Pipeline value', total, 'HubSpot'),
        ],
        components: { deals: new Decimal(open.length) },
      };
    },
  },
  {
    id: 'meetings_completed',
    name: 'Meetings Completed',
    category: 'sales',
    definition: 'Meetings held in the period.',
    formula: 'COUNT(meetings) by meeting date in period',
    sourceSystem: 'HubSpot',
    format: 'count',
    higherIsBetter: true,
    refreshCadence: 'Daily, overnight',
    specReference: '§6 Sales',
    compute: (input) => {
      const scope = hubspotScope(input);
      if (scope) return { value: null, unavailable: scope, citations: [] };
      const { start, endExclusive } = monthBounds(input.period.month);
      const held = input.bundle.meetings.filter(
        (meeting) =>
          meeting.meetingDate >= start &&
          meeting.meetingDate < endExclusive &&
          meeting.outcome === 'COMPLETED' &&
          (input.isConsolidated ||
            (meeting.divisionCode !== null && input.divisions.includes(meeting.divisionCode))),
      );
      return {
        value: new Decimal(held.length),
        citations: [{ label: 'Meetings completed', value: String(held.length), source: 'HubSpot' }],
      };
    },
  },
  {
    id: 'new_proposals_sent',
    name: 'New Proposals Sent',
    category: 'sales',
    definition: 'Deals that entered the Proposal stage during the period.',
    formula: 'COUNT(deals) entering the Proposal stage in period',
    sourceSystem: 'HubSpot (deal stage history)',
    format: 'count',
    higherIsBetter: true,
    refreshCadence: 'Daily, overnight',
    specReference: '§6 Sales, §5.2',
    notes:
      'Requires deal stage history, not current stage. A deal that entered Proposal in March and closed in April still counts in March.',
    compute: (input) => {
      const scope = hubspotScope(input);
      if (scope) return { value: null, unavailable: scope, citations: [] };
      const { start, endExclusive } = monthBounds(input.period.month);
      const entries = input.bundle.proposalEntries.filter(
        (entry) =>
          entry.enteredAt >= start &&
          entry.enteredAt < endExclusive &&
          (input.isConsolidated ||
            (entry.divisionCode !== null && input.divisions.includes(entry.divisionCode))),
      );
      // Deals, not entries: a deal moved back into Proposal, or through two
      // stages both named as a proposal, is one proposal sent.
      const deals = new Set(entries.map((entry) => entry.dealId)).size;
      return {
        value: new Decimal(deals),
        citations: [{ label: 'Deals entering Proposal', value: String(deals), source: 'HubSpot' }],
      };
    },
  },
  {
    id: 'average_close_time',
    name: 'Average Close Time',
    category: 'sales',
    definition: 'Average days from deal creation to close, for deals won in the period.',
    formula: 'AVG(closedate − createdate) in days, for deals closed-won in period',
    sourceSystem: 'HubSpot',
    format: 'days',
    higherIsBetter: false,
    refreshCadence: 'Daily, overnight',
    specReference: '§6 Sales',
    compute: (input) => {
      const scope = hubspotScope(input);
      if (scope) return { value: null, unavailable: scope, citations: [] };
      const allWon = dealsClosedIn(input.bundle, input.period.month, input.divisions, input.isConsolidated).filter(
        (deal) => deal.isClosedWon,
      );
      const won = allWon.filter((deal) => deal.createdate && deal.closedate);
      if (won.length === 0) {
        // Two different situations, said differently: nothing was won, or deals
        // were won but HubSpot holds no create date for any of them.
        return unavailable(
          'NO_DATA',
          allWon.length === 0
            ? 'No deals were won in this period, so there is no close time to average.'
            : `${allWon.length} deal${allWon.length === 1 ? ' was' : 's were'} won in this period, but none has a create date in HubSpot, so a close time cannot be measured.`,
        );
      }
      const totalDays = won.reduce((sum, deal) => {
        const days = (deal.closedate!.getTime() - deal.createdate!.getTime()) / 86_400_000;
        return sum.plus(days);
      }, ZERO);
      return {
        value: safeDiv(totalDays, won.length),
        citations: [
          { label: 'Deals won', value: String(won.length), source: 'HubSpot' as const },
          // Excluded, never counted as zero days — and said, so the average is
          // not read as covering every win.
          ...(allWon.length > won.length
            ? [{ label: 'Won deals with no create date (excluded)', value: String(allWon.length - won.length), source: 'HubSpot' as const }]
            : []),
        ],
      };
    },
  },
  {
    id: 'budgeted_sales_vs_actual',
    name: 'Budgeted Sales vs. Actual',
    category: 'sales',
    definition: 'Closed-won bookings measured against budgeted revenue.',
    formula:
      'Closed-won amount vs budgeted revenue (HubSpot + FACT_BUDGET; QBO revenue as the secondary check)',
    sourceSystem: 'HubSpot + Budget',
    format: 'ratio',
    higherIsBetter: true,
    refreshCadence: 'Daily, overnight',
    specReference: '§6 Sales',
    compute: (input) => {
      const scope = hubspotScope(input);
      if (scope) return { value: null, unavailable: scope, citations: [] };
      const { period, bundle, divisions } = input;

      const budget = budgetFor(
        bundle,
        preferredBudgetScenario(bundle, period.fiscalYear),
        [period.month],
        divisions,
        'revenue',
        input.isConsolidated,
      );
      if (budget === null) {
        return unavailable('NO_DATA', 'No budget exists for this period.');
      }
      const won = dealsClosedIn(bundle, period.month, divisions, input.isConsolidated).filter(
        (deal) => deal.isClosedWon,
      );
      const booked = won.reduce((sum, deal) => sum.plus(deal.amount), ZERO);
      const qboRevenue = sumPl(bundle, period.month, divisions).revenue;

      return {
        value: safeDiv(booked, budget),
        citations: [
          money('Dollars booked', booked, 'HubSpot', period.month),
          money('Budgeted revenue', budget, 'Budget', period.month),
          money('QBO revenue (secondary check)', qboRevenue, 'QBO', period.month),
        ],
        components: { booked, budget, varianceDollars: booked.minus(budget), qboRevenue },
      };
    },
  },
];

// ---------------------------------------------------------------------------
// Marketing (5) — source: HubSpot + QuickBooks Online
// ---------------------------------------------------------------------------

function leadsIn(bundle: FactBundle, month: MonthKey, divisions: string[], isConsolidated: boolean) {
  const { start, endExclusive } = monthBounds(month);
  return bundle.contacts.filter(
    (contact) =>
      contact.becameLeadDate !== null &&
      contact.becameLeadDate >= start &&
      contact.becameLeadDate < endExclusive &&
      (isConsolidated ||
        (contact.divisionCode !== null && divisions.includes(contact.divisionCode))),
  );
}

const marketingDefinitions: KpiDefinition[] = [
  {
    id: 'leads_received',
    name: 'Leads Received',
    category: 'marketing',
    definition: 'Contacts that became leads during the period.',
    formula: 'COUNT(contacts) WHERE lifecycle_stage = Lead, by the date the contact became a lead',
    sourceSystem: 'HubSpot',
    format: 'count',
    higherIsBetter: true,
    refreshCadence: 'Daily, overnight',
    specReference: '§6 Marketing',
    compute: (input) => {
      const scope = hubspotScope(input);
      if (scope) return { value: null, unavailable: scope, citations: [] };
      const leads = leadsIn(input.bundle, input.period.month, input.divisions, input.isConsolidated);
      return {
        value: new Decimal(leads.length),
        citations: [{ label: 'Leads', value: String(leads.length), source: 'HubSpot' }],
      };
    },
  },
  {
    id: 'cost_per_lead',
    name: 'Cost Per Lead',
    category: 'marketing',
    definition: 'Marketing spend divided by the number of leads received.',
    formula: 'Marketing spend (QBO) ÷ lead count (HubSpot)',
    sourceSystem: 'QuickBooks Online + HubSpot',
    format: 'currency_precise',
    higherIsBetter: false,
    refreshCadence: 'Monthly with the close',
    specReference: '§6 Marketing',
    notes: 'Uses the marketing-only account set — a different set from CAC\'s numerator.',
    compute: (input) => {
      const pending = spendDefinitionScope(input.bundle, 'MARKETING_SPEND_ACCOUNTS');
      if (pending) return { value: null, unavailable: pending, citations: [] };
      const scope = hubspotScope(input);
      if (scope) return { value: null, unavailable: scope, citations: [] };

      const spend = sumSpend(input.bundle.marketingSpend, [input.period.month], input.divisions);
      const leads = leadsIn(input.bundle, input.period.month, input.divisions, input.isConsolidated);
      if (leads.length === 0) {
        return unavailable('NO_DATA', 'No leads were received in this period, so there is no cost per lead to calculate.');
      }
      return {
        value: safeDiv(spend, leads.length),
        citations: [
          money('Marketing spend', spend, 'QBO', input.period.month),
          { label: 'Leads', value: String(leads.length), source: 'HubSpot' },
        ],
      };
    },
  },
  {
    id: 'roas',
    name: 'Return on Ad Spend',
    category: 'marketing',
    definition: 'Revenue from attributed closed-won deals per dollar of ad spend.',
    formula: 'Revenue from attributed closed-won deals ÷ ad spend',
    sourceSystem: 'HubSpot + QuickBooks Online',
    format: 'ratio',
    higherIsBetter: true,
    refreshCadence: 'Monthly with the close',
    specReference: '§6 Marketing',
    notes: 'Uses the marketing-only account set.',
    compute: (input) => {
      const pending = spendDefinitionScope(input.bundle, 'MARKETING_SPEND_ACCOUNTS');
      if (pending) return { value: null, unavailable: pending, citations: [] };
      const scope = hubspotScope(input);
      if (scope) return { value: null, unavailable: scope, citations: [] };

      const spend = sumSpend(input.bundle.marketingSpend, [input.period.month], input.divisions);
      if (spend.isZero()) {
        return unavailable('NO_DATA', 'No marketing spend was recorded in this period, so there is no return on ad spend to calculate.');
      }
      const won = dealsClosedIn(input.bundle, input.period.month, input.divisions, input.isConsolidated).filter(
        (deal) => deal.isClosedWon,
      );
      const revenue = won.reduce((sum, deal) => sum.plus(deal.amount), ZERO);
      return {
        value: safeDiv(revenue, spend),
        citations: [
          money('Closed-won revenue', revenue, 'HubSpot', input.period.month),
          money('Marketing spend', spend, 'QBO', input.period.month),
        ],
      };
    },
  },
  {
    id: 'marketing_efficiency_ratio',
    name: 'Marketing Efficiency Ratio',
    category: 'marketing',
    definition: 'Total revenue generated per dollar of marketing spend.',
    formula: 'Total revenue ÷ total marketing spend',
    sourceSystem: 'QuickBooks Online',
    format: 'ratio',
    higherIsBetter: true,
    refreshCadence: 'Monthly with the close',
    specReference: '§6 Marketing',
    compute: (input) => {
      const pending = spendDefinitionScope(input.bundle, 'MARKETING_SPEND_ACCOUNTS');
      if (pending) return { value: null, unavailable: pending, citations: [] };

      const spend = sumSpend(input.bundle.marketingSpend, [input.period.month], input.divisions);
      if (spend.isZero()) {
        return unavailable('NO_DATA', 'No marketing spend recorded in this period.');
      }
      const revenue = sumPl(input.bundle, input.period.month, input.divisions).revenue;
      return {
        value: safeDiv(revenue, spend),
        citations: [
          money('Total revenue', revenue, 'QBO', input.period.month),
          money('Marketing spend', spend, 'QBO', input.period.month),
        ],
      };
    },
  },
  {
    id: 'customer_acquisition_cost',
    name: 'Customer Acquisition Cost',
    category: 'marketing',
    definition: 'Sales and marketing spend per new customer won in the period.',
    formula: 'Sales & marketing spend ÷ new customers won in period',
    sourceSystem: 'QuickBooks Online + HubSpot',
    format: 'currency_precise',
    higherIsBetter: false,
    refreshCadence: 'Monthly with the close',
    specReference: '§6 Marketing',
    notes:
      "CAC's numerator is the sales AND marketing account set — a different, larger set than the marketing-only one used by CPL and ROAS. §6 is explicit that these are two separate lists and both need Westport's sign-off.",
    compute: (input) => {
      const pending = spendDefinitionScope(input.bundle, 'SALES_AND_MARKETING_SPEND_ACCOUNTS');
      if (pending) return { value: null, unavailable: pending, citations: [] };
      const scope = hubspotScope(input);
      if (scope) return { value: null, unavailable: scope, citations: [] };

      const spend = sumSpend(
        input.bundle.salesAndMarketingSpend,
        [input.period.month],
        input.divisions,
      );
      const { start, endExclusive } = monthBounds(input.period.month);
      const newCustomers = input.bundle.contacts.filter(
        (contact) =>
          contact.becameCustomerDate !== null &&
          contact.becameCustomerDate >= start &&
          contact.becameCustomerDate < endExclusive &&
          (input.isConsolidated ||
            (contact.divisionCode !== null && input.divisions.includes(contact.divisionCode))),
      );
      if (newCustomers.length === 0) {
        return unavailable('NO_DATA', 'No new customers were won in this period, so there is no acquisition cost to calculate.');
      }
      return {
        value: safeDiv(spend, newCustomers.length),
        citations: [
          money('Sales & marketing spend', spend, 'QBO', input.period.month),
          { label: 'New customers', value: String(newCustomers.length), source: 'HubSpot' },
        ],
      };
    },
  },
];

// ---------------------------------------------------------------------------
// Operations (2) — Phase 1 limited
// ---------------------------------------------------------------------------

const operationsDefinitions: KpiDefinition[] = [
  {
    id: 'revenue_per_employee',
    name: 'Revenue per Employee',
    category: 'operations',
    definition: 'Monthly revenue divided by headcount.',
    formula: 'Revenue (QBO) ÷ headcount',
    sourceSystem: 'QuickBooks Online + monthly headcount',
    format: 'currency',
    higherIsBetter: true,
    refreshCadence: 'Monthly',
    specReference: '§6 Operations',
    compute: ({ period, bundle, divisions }) => {
      if (!hasPl(bundle, period.month, divisions)) return unavailable('NO_DATA', NO_PL_FOR_PERIOD);
      let headcount = ZERO;
      for (const division of divisions) {
        headcount = headcount.plus(bundle.headcount.get(key(period.month, division)) ?? 0);
      }
      if (headcount.isZero()) {
        return unavailable(
          'NO_DATA',
          'No headcount has been recorded for this period. Import it from Sheets or upload it — the figure is not assumed.',
        );
      }
      const revenue = sumPl(bundle, period.month, divisions).revenue;
      return {
        value: safeDiv(revenue, headcount),
        citations: [
          money('Revenue', revenue, 'QBO', period.month),
          { label: 'Headcount', value: headcount.toString(), source: 'Manual', periodMonth: period.month },
        ],
      };
    },
  },
  {
    id: 'customer_onboarding_time',
    name: 'Customer Onboarding Time',
    category: 'operations',
    definition: 'Days from close to first service date.',
    formula: 'Close date (HubSpot) to first service date (operational system)',
    sourceSystem: 'HubSpot + operational system',
    format: 'days',
    higherIsBetter: false,
    refreshCadence: 'Phase 2',
    specReference: '§6 Operations, §15.1',
    notes:
      '§6: "Defer if the operational system is not available in Phase 1 — do not substitute a proxy." TrackOps, ServeManager, Tazworks and iSolved are assessed but not integrated in this phase, so this metric is deliberately withheld.',
    compute: () =>
      unavailable(
        'DEFERRED_TO_PHASE_2',
        'First service date lives in the operational systems (TrackOps, ServeManager, Tazworks), which are assessed but not integrated in Phase 1. §6 says to defer rather than substitute a proxy, so no estimate is offered.',
      ),
  },
];

// ---------------------------------------------------------------------------
// The registry
// ---------------------------------------------------------------------------

/**
 * Working capital — what Mario asked for by name: "This should come from the
 * Balance Sheet." Current assets less current liabilities, from the company
 * balance sheet at ARG Total.
 */
function currentPosition(bs: NonNullable<ReturnType<typeof balanceSheetFor>>) {
  const currentAssets = bs.cash.plus(bs.accountsReceivable).plus(bs.otherCurrentAssets);
  const currentLiabilities = bs.accountsPayable.plus(bs.ccLiability).plus(bs.otherCurrentLiabilities);
  return { currentAssets, currentLiabilities };
}

const workingCapitalDefinitions: KpiDefinition[] = [
  {
    id: 'working_capital',
    name: 'Working Capital',
    category: 'finance',
    definition: 'Current assets less current liabilities at month end, from the QuickBooks balance sheet.',
    formula: '(cash + A/R + other current assets) − (A/P + credit cards + other current liabilities)',
    sourceSystem: 'QuickBooks Online',
    format: 'currency',
    higherIsBetter: true,
    refreshCadence: 'Daily while the month is open',
    specReference: 'Client request, September 2026',
    compute: (input) => {
      const scope = balanceSheetScope(input);
      if (scope) return { value: null, unavailable: scope, citations: [] };
      const { period, bundle, divisions, isConsolidated } = input;
      const bs = balanceSheetFor(bundle, period.month, divisions, isConsolidated);
      if (!bs) return unavailable('NO_DATA', 'No balance sheet loaded for this period.');
      const { currentAssets, currentLiabilities } = currentPosition(bs);
      return {
        value: currentAssets.minus(currentLiabilities),
        citations: [
          money('Current assets', currentAssets, 'QBO', period.month),
          money('Current liabilities', currentLiabilities, 'QBO', period.month),
        ],
        components: { currentAssets, currentLiabilities },
      };
    },
  },
  {
    id: 'current_ratio',
    name: 'Current Ratio',
    category: 'finance',
    definition: 'Current assets divided by current liabilities. Above 1.0× means short-term obligations are covered.',
    formula: 'current assets ÷ current liabilities',
    sourceSystem: 'QuickBooks Online',
    format: 'multiple',
    higherIsBetter: true,
    refreshCadence: 'Daily while the month is open',
    specReference: 'Client request, September 2026',
    compute: (input) => {
      const scope = balanceSheetScope(input);
      if (scope) return { value: null, unavailable: scope, citations: [] };
      const { period, bundle, divisions, isConsolidated } = input;
      const bs = balanceSheetFor(bundle, period.month, divisions, isConsolidated);
      if (!bs) return unavailable('NO_DATA', 'No balance sheet loaded for this period.');
      const { currentAssets, currentLiabilities } = currentPosition(bs);
      return {
        value: safeDiv(currentAssets, currentLiabilities),
        citations: [
          money('Current assets', currentAssets, 'QBO', period.month),
          money('Current liabilities', currentLiabilities, 'QBO', period.month),
        ],
      };
    },
  },
];

export const KPI_REGISTRY: KpiDefinition[] = [
  ...baseDefinitions,
  ...ratioDefinitions,
  ...financeDefinitions,
  ...additionalRunRates,
  cashPosition,
  ...workingCapitalDefinitions,
  ...salesDefinitions,
  ...marketingDefinitions,
  ...operationsDefinitions,
];

const BY_ID = new Map(KPI_REGISTRY.map((definition) => [definition.id, definition]));

export function getKpiDefinition(id: string): KpiDefinition | undefined {
  return BY_ID.get(id);
}

export function listKpis(category?: KpiDefinition['category']): KpiDefinition[] {
  return category ? KPI_REGISTRY.filter((k) => k.category === category) : KPI_REGISTRY;
}

/**
 * The 24 named in §6, as distinct from the base P&L measures and the two
 * run-rate measures the spec asks us to add.
 */
export const SPEC_KPI_IDS = [
  // Finance (8)
  'dso',
  'dpo',
  'ccc',
  'cash_runway',
  'revenue_run_rate',
  'ytd_gross_margin_pct',
  'ytd_net_margin_pct',
  'budget_attainment',
  // Sales (9)
  'budgeted_sales_vs_actual',
  'meetings_completed',
  'dollars_booked',
  'count_of_bookings',
  'average_booking_value',
  'booking_rate_pct',
  'new_proposals_sent',
  'pipeline_value',
  'average_close_time',
  // Marketing (5)
  'leads_received',
  'cost_per_lead',
  'roas',
  'marketing_efficiency_ratio',
  'customer_acquisition_cost',
  // Operations (2)
  'customer_onboarding_time',
  'revenue_per_employee',
] as const;

export function isSpecKpi(id: string): boolean {
  return (SPEC_KPI_IDS as readonly string[]).includes(id);
}
