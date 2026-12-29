/**
 * Fact loading for the semantic layer.
 *
 * Everything a set of KPIs needs for one reporting context is loaded once into a
 * bundle, then the KPI definitions compute from it. ARG's data is small — 39
 * months × 4 divisions is 156 P&L rows — so this is both faster than per-KPI
 * queries and far easier to test: a KPI is a pure function of (period, bundle,
 * divisions).
 *
 * Division entitlements are applied HERE, at load time. A KPI cannot reach data
 * the caller was not entitled to, because it was never loaded.
 */
import Decimal from 'decimal.js';
import { and, gte, inArray, isNull, lt, lte, eq, notInArray, or, sql } from 'drizzle-orm';
import { getDataMode, seedLoadRunIds } from '@/lib/data-mode';
import { d } from '@/lib/money';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import * as t from '@/lib/db/schema';
import type { Database } from '@/lib/db/client';
import { cachedByVersion } from '@/lib/db/versioned-cache';
import {
  addMonths,
  monthBounds,
  monthRange,
  type MonthKey,
  type PeriodContext,
} from './periods';

export interface DivisionRow {
  divisionCode: string;
  divisionName: string;
  lineOfBusiness: string;
  sortOrder: number;
}

/**
 * A QuickBooks class that belongs to no division — Z Alloc, Not Specified.
 *
 * Not a division: it has no budget, no headcount, no HubSpot records and no
 * place in the division selector. But it is part of ARG Total. Z Alloc holds
 * the shared costs that are allocated over the business lines only when the
 * month closes, and "Not Specified" is whatever was posted with no class; both
 * are in QuickBooks' own Total column, so an ARG Total without them disagrees
 * with the books — by $165,200 of September expenses before close, and by
 * $1.76 of revenue.
 *
 * Each one sits in the bundle under a code of its own (`CLASS:<name>`), so it is
 * summed into ARG Total by the same functions as the divisions and can be shown
 * on its own row, and it is never mistaken for a division.
 */
export interface OtherClassRow {
  code: string;
  /** The class's name as QuickBooks prints it. */
  name: string;
}

export const OTHER_CLASS_PREFIX = 'CLASS:';

export function isOtherClassCode(code: string): boolean {
  return code.startsWith(OTHER_CLASS_PREFIX);
}

export function otherClassCode(name: string): string {
  return `${OTHER_CLASS_PREFIX}${name}`;
}

export interface PlMeasures {
  revenue: Decimal;
  /** MEMO — already inside cogs. */
  payrollDirect: Decimal;
  cogs: Decimal;
  /** MEMO — already inside opex. */
  payrollExpense: Decimal;
  opex: Decimal;
  /** QuickBooks' Other Income section — below net operating income. */
  otherIncome: Decimal;
  /** QuickBooks' Other Expenses section — depreciation, amortization, interest. */
  otherExpense: Decimal;
  /** MEMO — depreciation and amortization, already inside opex or otherExpense. */
  depreciationAmortization: Decimal;
}

/** Every money field of a P&L, for sums that must not miss one. */
export const PL_FIELDS_ALL: Array<keyof PlMeasures> = [
  'revenue',
  'payrollDirect',
  'cogs',
  'payrollExpense',
  'opex',
  'otherIncome',
  'otherExpense',
  'depreciationAmortization',
];

/** Gross profit − operating expenses: QuickBooks' Net Operating Income. */
export function netOperatingIncomeOf(pl: PlMeasures): Decimal {
  return pl.revenue.minus(pl.cogs).minus(pl.opex);
}

/** Other income − other expenses: QuickBooks' Net Other Income. */
export function netOtherIncomeOf(pl: PlMeasures): Decimal {
  return pl.otherIncome.minus(pl.otherExpense);
}

/** Net operating income + net other income: QuickBooks' Net Income. */
export function netProfitOf(pl: PlMeasures): Decimal {
  return netOperatingIncomeOf(pl).plus(netOtherIncomeOf(pl));
}

export interface BsMeasures {
  cash: Decimal;
  accountsReceivable: Decimal;
  otherCurrentAssets: Decimal;
  fixedAssets: Decimal;
  accountsPayable: Decimal;
  ccLiability: Decimal;
  otherCurrentLiabilities: Decimal;
  ltLiabilities: Decimal;
  shareholderEquity: Decimal;
}

export interface GlDetail {
  accountId: string;
  accountName: string;
  reportingLine: string | null;
  amount: Decimal;
}

export interface DealRecord {
  dealId: string;
  divisionCode: string | null;
  dealName: string | null;
  amount: Decimal;
  dealstage: string | null;
  pipeline: string | null;
  isClosedWon: boolean;
  isClosed: boolean;
  createdate: Date | null;
  closedate: Date | null;
  enteredProposalAt: Date | null;
  ownerId: string | null;
  ownerName: string | null;
  /** How the business says the deal was sourced. Null when nobody recorded it. */
  sourceLabel: string | null;
  /** HubSpot's newbusiness / existingbusiness. */
  dealType: string | null;
  /** HubSpot's Line of Business, as its option label(s), "; "-joined. */
  lineOfBusiness: string | null;
  /** HubSpot's Date Compliance Review Completed. */
  complianceReviewCompletedAt: Date | null;
  /** HubSpot's "Estimated Close Date", when the portal has the field. */
  estimatedCloseDate: Date | null;
  /** Who created the deal in HubSpot (a user, not necessarily the owner). */
  createdByName: string | null;
  companyId: string | null;
}

export interface ContactRecord {
  contactId: string;
  divisionCode: string | null;
  lifecycleStage: string | null;
  originalSource: string | null;
  becameLeadDate: Date | null;
  becameCustomerDate: Date | null;
  becameMqlDate: Date | null;
  becameSqlDate: Date | null;
  /** The contact's Lead Source, as its option label. */
  leadSource: string | null;
  /** HubSpot's Date entered Marketing Qualified Lead (Lifecycle Stage Pipeline). */
  mqlEnteredAt: Date | null;
}

export interface CompanyRecord {
  companyId: string;
  name: string | null;
  icpTier: string | null;
}

export interface DealStageRecord {
  stageId: string;
  label: string;
  pipelineId: string;
  pipelineLabel: string;
  displayOrder: number;
  isClosed: boolean;
  isWon: boolean;
}

export interface MeetingRecord {
  meetingId: string;
  divisionCode: string | null;
  meetingDate: Date;
  outcome: string | null;
  /** HubSpot's "Call and meeting type". Null when the meeting was logged without one. */
  activityType: string | null;
  ownerId: string | null;
  ownerName: string | null;
  associatedDealId: string | null;
}

export interface ConfigValue {
  value: string | null;
  isConfirmed: boolean;
  description: string | null;
}

export interface FactBundle {
  divisions: DivisionRow[];
  /**
   * Classes outside the divisions that held amounts in the window, under their
   * `CLASS:` codes in `pl` and `gl`. Only for a caller entitled to ARG Total.
   */
  otherClasses: OtherClassRow[];
  /** Division codes the caller is entitled to. */
  allowedDivisions: string[];
  periodState: Map<MonthKey, { isClosed: boolean; daysInMonth: number }>;
  pl: Map<string, PlMeasures>;
  bs: Map<string, BsMeasures>;
  agingBuckets: Map<string, Map<string, Decimal>>;
  budget: Map<string, Decimal>;
  headcount: Map<string, Decimal>;
  marketingSpend: Map<string, Decimal>;
  salesAndMarketingSpend: Map<string, Decimal>;
  gl: Map<string, GlDetail[]>;
  deals: DealRecord[];
  proposalEntries: Array<{ dealId: string; divisionCode: string | null; enteredAt: Date }>;
  /**
   * Every stage a deal has entered, not only the proposal one.
   *
   * The HubSpot Leadership view draws a funnel and a board, both of which need
   * the whole history; `proposalEntries` is the part of it New Proposals Sent
   * counts — entries into any stage named as a proposal.
   */
  stageEntries: Array<{ dealId: string; stage: string; divisionCode: string | null; enteredAt: Date }>;
  contacts: ContactRecord[];
  meetings: MeetingRecord[];
  companies: CompanyRecord[];
  /** Stage ids and the names behind them, so a stage can be matched by name. */
  dealStages: DealStageRecord[];
  config: Map<string, ConfigValue>;
  /**
   * QuickBooks' own company-level figures, keyed `${statement}|${month}` then by
   * line (see fact_company_total). Loaded only for a caller entitled to every
   * division — a company total discloses all of them — and empty otherwise.
   */
  company: Map<string, Map<string, Decimal>>;
  /** When each company statement was last loaded, keyed `${statement}|${month}`. */
  companyLoadedAt: Map<string, Date>;
  /** Budget scenarios by code: what each is called and where it came from. */
  scenarios: Map<string, { name: string; description: string | null }>;
  /**
   * Source systems that have completed at least one successful load.
   *
   * The difference between "HubSpot says ARG booked nothing this month" and
   * "HubSpot has never been read" is invisible in the facts themselves — both
   * are an empty list of deals — and the two mean opposite things to whoever is
   * looking at the number. This is what lets a metric tell them apart.
   */
  loadedSources: Set<string>;
  lastRefreshedAt: Date | null;
}

export const key = (month: MonthKey, division: string) => `${month}|${division}`;

/**
 * A stage is the Proposal stage when its NAME says so.
 *
 * New Proposals Sent read zero for every live month because it counted only
 * the stage id `proposalsent` — HubSpot's default id, and the one the seeded
 * data uses. ARG's pipelines carry their own ids (numeric, or a default id
 * renamed in HubSpot), so no live deal ever matched. The deal import and the
 * Leadership view already identify the stage by its name; this is the same
 * rule, so the metric and the dashboards count the same deals.
 */
export const PROPOSAL_STAGE_NAME = /proposal|quote/i;

/** Entries into a Proposal stage, from the full stage history. */
function proposalEntriesFrom(
  stageRows: Array<{ dealId: string; stage: string; divisionCode: string | null; enteredAt: Date }>,
  dealStageRows: Array<{ stageId: string; label: string }>,
): Array<{ dealId: string; divisionCode: string | null; enteredAt: Date }> {
  const proposalStageIds = new Set(
    dealStageRows.filter((stage) => PROPOSAL_STAGE_NAME.test(stage.label)).map((stage) => stage.stageId),
  );
  // HubSpot's own default id, for a portal (or the seeded data) that kept it.
  proposalStageIds.add('proposalsent');
  return stageRows
    .filter((row) => proposalStageIds.has(row.stage))
    .map((row) => ({ dealId: row.dealId, divisionCode: row.divisionCode, enteredAt: row.enteredAt }));
}

/** "opex|Z Alloc" → ["opex", "Z Alloc"]. Only the first `|` separates. */
function splitOnce(value: string): [string, string] {
  const at = value.indexOf('|');
  return at === -1 ? [value, ''] : [value.slice(0, at), value.slice(at + 1)];
}

const ZERO_PL: PlMeasures = {
  revenue: new Decimal(0),
  payrollDirect: new Decimal(0),
  cogs: new Decimal(0),
  payrollExpense: new Decimal(0),
  opex: new Decimal(0),
  otherIncome: new Decimal(0),
  otherExpense: new Decimal(0),
  depreciationAmortization: new Decimal(0),
};

export function emptyPl(): PlMeasures {
  return { ...ZERO_PL };
}

/**
 * The window of months a bundle must cover for a given reporting context.
 * Trailing 15 months (the Finance trend block), the prior-year YTD, and the
 * budget year all have to be present or a comparison silently reads as zero.
 */
function bundleMonths(period: PeriodContext): MonthKey[] {
  const earliest = [
    period.trailingFifteenMonths[0]!,
    period.priorYearYtdMonths[0] ?? period.priorYearMonth,
    period.ytdMonths[0]!,
  ].sort()[0]!;
  // Budget comparisons can reach the end of the budget year.
  const latest = `${period.fiscalYear}-12-01`;
  return monthRange(earliest, latest > period.month ? latest : period.month);
}

export async function loadFactBundle(
  db: Database,
  period: PeriodContext,
  allowedDivisions: string[],
): Promise<FactBundle> {
  // Entitlements are part of the key: a bundle read for one set of divisions is
  // never handed to somebody with another. A shallow copy, because a session
  // without financial access empties its own bundle's maps by replacing them.
  const bundle = await cachedByVersion(
    db,
    `bundle|${period.month}|${[...allowedDivisions].sort().join(',')}`,
    () => readFactBundle(db, period, allowedDivisions),
  );
  return { ...bundle };
}

async function readFactBundle(
  db: Database,
  period: PeriodContext,
  allowedDivisions: string[],
): Promise<FactBundle> {
  const months = bundleMonths(period);
  const from = months[0]!;
  const to = months[months.length - 1]!;

  const divisions = await db
    .select({
      divisionCode: t.dimDivision.divisionCode,
      divisionName: t.dimDivision.divisionName,
      lineOfBusiness: t.dimDivision.lineOfBusiness,
      sortOrder: t.dimDivision.sortOrder,
    })
    .from(t.dimDivision)
    .where(eq(t.dimDivision.isActive, true))
    .orderBy(t.dimDivision.sortOrder);

  const scoped = divisions.filter((row) => allowedDivisions.includes(row.divisionCode));
  const scopedCodes = scoped.map((row) => row.divisionCode);

  // Nothing entitled: return an empty bundle rather than an unscoped one.
  if (scopedCodes.length === 0) {
    return {
      divisions: [],
      otherClasses: [],
      allowedDivisions: [],
      periodState: new Map(),
      pl: new Map(),
      bs: new Map(),
      agingBuckets: new Map(),
      budget: new Map(),
      headcount: new Map(),
      marketingSpend: new Map(),
      salesAndMarketingSpend: new Map(),
      gl: new Map(),
      deals: [],
      proposalEntries: [],
      stageEntries: [],
      contacts: [],
      meetings: [],
      companies: [],
      dealStages: [],
      config: new Map(),
      company: new Map(),
      companyLoadedAt: new Map(),
      scenarios: new Map(),
      loadedSources: new Set(),
      lastRefreshedAt: null,
    };
  }

  // A company total is every division at once, so only a caller who may see
  // every active division gets one.
  const companyScope = divisions.every((row) => allowedDivisions.includes(row.divisionCode));

  const inWindow = (column: never) => and(gte(column, from), lte(column, to));

  /**
   * In LIVE mode, seeded rows are excluded from every read.
   *
   * Applied here rather than in each dashboard because this is the one place
   * facts enter the system: a view that forgot the filter would show fabricated
   * figures on a screen labelled live, and nothing would catch it. Every seeded
   * row carries the id of the SEED load run, including the tables with no
   * source_system column of their own, so one predicate covers all of them.
   */
  const seedRuns = (await getDataMode(db)) === 'LIVE' ? await seedLoadRunIds(db) : [];
  const excludeSeed = (column: never) =>
    seedRuns.length ? notInArray(column, seedRuns) : undefined;

  const [
    periodRows,
    plRows,
    bsRows,
    agingRows,
    budgetRows,
    headcountRows,
    glRows,
    configRows,
    lastRun,
    companyTotalRows,
    scenarioRows,
  ] = await Promise.all([
    db.select().from(t.dimPeriod),
    db
      .select()
      .from(t.factPlActual)
      .where(
        and(
          inWindow(t.factPlActual.periodMonth as never),
          inArray(t.factPlActual.divisionCode, scopedCodes),
          excludeSeed(t.factPlActual.loadRunId as never),
        ),
      ),
    db
      .select()
      .from(t.factBsActual)
      .where(
        and(
          inWindow(t.factBsActual.periodMonth as never),
          inArray(t.factBsActual.divisionCode, scopedCodes),
          excludeSeed(t.factBsActual.loadRunId as never),
        ),
      ),
    db
      .select()
      .from(t.factAging)
      .where(
        and(
          inWindow(t.factAging.periodMonth as never),
          inArray(t.factAging.divisionCode, scopedCodes),
          excludeSeed(t.factAging.loadRunId as never),
        ),
      ),
    db
      .select()
      .from(t.factBudget)
      .where(
        and(
          inArray(t.factBudget.divisionCode, scopedCodes),
          excludeSeed(t.factBudget.loadRunId as never),
        ),
      ),
    db
      .select()
      .from(t.factHeadcount)
      .where(
        and(
          inWindow(t.factHeadcount.periodMonth as never),
          inArray(t.factHeadcount.divisionCode, scopedCodes),
          excludeSeed(t.factHeadcount.loadRunId as never),
        ),
      ),
    db
      .select({
        periodMonth: t.factGlBalance.periodMonth,
        divisionCode: t.factGlBalance.divisionCode,
        accountId: t.factGlBalance.accountId,
        amount: t.factGlBalance.amount,
        accountName: t.dimAccount.accountName,
        reportingLine: t.dimAccount.reportingLine,
      })
      .from(t.factGlBalance)
      .innerJoin(t.dimAccount, eq(t.dimAccount.accountId, t.factGlBalance.accountId))
      .where(
        and(
          inWindow(t.factGlBalance.periodMonth as never),
          inArray(t.factGlBalance.divisionCode, scopedCodes),
          excludeSeed(t.factGlBalance.loadRunId as never),
        ),
      ),
    db.select().from(t.appConfig),
    db
      .select({ finishedAt: t.loadRun.finishedAt, sourceSystem: t.loadRun.sourceSystem })
      .from(t.loadRun)
      .where(
        and(
          eq(t.loadRun.status, 'SUCCEEDED'),
          excludeSeed(t.loadRun.id as never),
        ),
      )
      .orderBy(sql`${t.loadRun.finishedAt} desc nulls last`)
      .limit(1),
    companyScope
      ? db
          .select()
          .from(t.factCompanyTotal)
          .where(
            and(
              // Aging is a snapshot filed under the month it was taken, which can
              // be later than the month being viewed — so it is not windowed.
              sql`(${t.factCompanyTotal.statement} in ('AR_AGING', 'AP_AGING') or (${t.factCompanyTotal.periodMonth} >= ${from} and ${t.factCompanyTotal.periodMonth} <= ${to}))`,
              // The trial balance is account-level audit detail; no KPI reads it.
              sql`${t.factCompanyTotal.statement} <> 'TB'`,
              excludeSeed(t.factCompanyTotal.loadRunId as never),
            ),
          )
      : Promise.resolve([] as Array<typeof t.factCompanyTotal.$inferSelect>),
    db.select().from(t.budgetScenario),
  ]);

  const loadedSourceRows = await db
    .selectDistinct({ sourceSystem: t.loadRun.sourceSystem })
    .from(t.loadRun)
    .where(
      and(
        eq(t.loadRun.status, 'SUCCEEDED'),
        excludeSeed(t.loadRun.id as never),
        sql`${t.loadRun.rowsWritten} > 0`,
      ),
    );

  // HubSpot records are timestamped, not month-keyed, so they are loaded by a
  // date window covering the trailing period the dashboards can reach.
  const hubspotFrom = monthBounds(addMonths(period.month, -23)).start;
  const hubspotTo = monthBounds(period.month).endExclusive;

  // HubSpot tables are large (ARG has tens of thousands of contacts and
  // companies) and every dashboard view opens a bundle, so what is read here is
  // what the database sends on every page. Scope, window and columns are all
  // applied in SQL: reading the tables whole ran the free Neon plan out of data
  // transfer and took the site down. A row with no division stays in, as the
  // in-memory scope below has always kept it.
  const dealInScope = or(isNull(t.factDeal.divisionCode), inArray(t.factDeal.divisionCode, scopedCodes));
  const contactInScope = or(isNull(t.factContact.divisionCode), inArray(t.factContact.divisionCode, scopedCodes));
  const inHubspotWindow = (column: AnyPgColumn) =>
    and(gte(column, hubspotFrom), lt(column, hubspotTo));

  const [dealRows, stageRows, contactRows, meetingRows, companyRows, dealStageRows] =
    await Promise.all([
    // Deals are not windowed: pipeline as of month end includes deals opened
    // long before it.
    db
      .select({
        dealId: t.factDeal.dealId,
        divisionCode: t.factDeal.divisionCode,
        dealName: t.factDeal.dealName,
        amount: t.factDeal.amount,
        dealstage: t.factDeal.dealstage,
        pipeline: t.factDeal.pipeline,
        isClosedWon: t.factDeal.isClosedWon,
        isClosed: t.factDeal.isClosed,
        createdate: t.factDeal.createdate,
        closedate: t.factDeal.closedate,
        enteredProposalAt: t.factDeal.enteredProposalAt,
        ownerId: t.factDeal.ownerId,
        ownerName: t.factDeal.ownerName,
        sourceLabel: t.factDeal.sourceLabel,
        dealType: t.factDeal.dealType,
        lineOfBusiness: t.factDeal.lineOfBusiness,
        complianceReviewCompletedAt: t.factDeal.complianceReviewCompletedAt,
        estimatedCloseDate: t.factDeal.estimatedCloseDate,
        createdByName: t.factDeal.createdByName,
        companyId: t.factDeal.companyId,
      })
      .from(t.factDeal)
      .where(and(dealInScope, excludeSeed(t.factDeal.loadRunId as never))),
    db
      .select({
        dealId: t.factDealStageHistory.dealId,
        stage: t.factDealStageHistory.stage,
        enteredAt: t.factDealStageHistory.enteredAt,
        divisionCode: t.factDeal.divisionCode,
      })
      .from(t.factDealStageHistory)
      .innerJoin(t.factDeal, eq(t.factDeal.dealId, t.factDealStageHistory.dealId))
      .where(
        and(
          gte(t.factDealStageHistory.enteredAt, hubspotFrom),
          lte(t.factDealStageHistory.enteredAt, hubspotTo),
          excludeSeed(t.factDealStageHistory.loadRunId as never),
        ),
      ),
    // Every contact reading counts a lifecycle date inside a window the
    // dashboards can reach, so a contact with none of them there cannot change
    // any figure.
    db
      .select({
        contactId: t.factContact.contactId,
        divisionCode: t.factContact.divisionCode,
        lifecycleStage: t.factContact.lifecycleStage,
        originalSource: t.factContact.originalSource,
        becameLeadDate: t.factContact.becameLeadDate,
        becameCustomerDate: t.factContact.becameCustomerDate,
        becameMqlDate: t.factContact.becameMqlDate,
        becameSqlDate: t.factContact.becameSqlDate,
        leadSource: t.factContact.leadSource,
        mqlEnteredAt: t.factContact.mqlEnteredAt,
      })
      .from(t.factContact)
      .where(
        and(
          contactInScope,
          or(
            inHubspotWindow(t.factContact.becameLeadDate),
            inHubspotWindow(t.factContact.becameCustomerDate),
            inHubspotWindow(t.factContact.becameMqlDate),
            inHubspotWindow(t.factContact.becameSqlDate),
            inHubspotWindow(t.factContact.mqlEnteredAt),
          ),
          excludeSeed(t.factContact.loadRunId as never),
        ),
      ),
    db
      .select()
      .from(t.factMeeting)
      .where(
        and(
          gte(t.factMeeting.meetingDate, hubspotFrom),
          lte(t.factMeeting.meetingDate, hubspotTo),
          excludeSeed(t.factMeeting.loadRunId as never),
        ),
      ),
    // A company is read for its ICP tier, which only matters for a deal that
    // names it.
    db
      .select({ companyId: t.factCompany.companyId, name: t.factCompany.name, icpTier: t.factCompany.icpTier })
      .from(t.factCompany)
      .where(
        and(
          inArray(
            t.factCompany.companyId,
            db
              .select({ companyId: t.factDeal.companyId })
              .from(t.factDeal)
              .where(and(dealInScope, sql`${t.factDeal.companyId} is not null`)),
          ),
          excludeSeed(t.factCompany.loadRunId as never),
        ),
      ),
    // Reference data, not a fact: stages describe the pipeline itself and carry
    // no period, so they are read whole rather than windowed.
    db.select().from(t.dimDealStage),
  ]);

  // --- Shape into lookup maps ---------------------------------------------

  const periodState = new Map<MonthKey, { isClosed: boolean; daysInMonth: number }>();
  for (const row of periodRows) {
    periodState.set(row.periodMonth, { isClosed: row.isClosed, daysInMonth: row.daysInMonth });
  }

  const pl = new Map<string, PlMeasures>();
  for (const row of plRows) {
    pl.set(key(row.periodMonth, row.divisionCode), {
      revenue: d(row.revenue),
      payrollDirect: d(row.payrollDirect),
      cogs: d(row.cogs),
      payrollExpense: d(row.payrollExpense),
      opex: d(row.opex),
      otherIncome: d(row.otherIncome),
      otherExpense: d(row.otherExpense),
      depreciationAmortization: d(row.depreciationAmortization),
    });
  }

  const bs = new Map<string, BsMeasures>();
  for (const row of bsRows) {
    bs.set(key(row.periodMonth, row.divisionCode), {
      cash: d(row.cash),
      accountsReceivable: d(row.accountsReceivable),
      otherCurrentAssets: d(row.otherCurrentAssets),
      fixedAssets: d(row.fixedAssets),
      accountsPayable: d(row.accountsPayable),
      ccLiability: d(row.ccLiability),
      otherCurrentLiabilities: d(row.otherCurrentLiabilities),
      ltLiabilities: d(row.ltLiabilities),
      shareholderEquity: d(row.shareholderEquity),
    });
  }

  const agingBuckets = new Map<string, Map<string, Decimal>>();
  for (const row of agingRows) {
    const k = `${row.periodMonth}|${row.divisionCode}|${row.kind}`;
    const buckets = agingBuckets.get(k) ?? new Map<string, Decimal>();
    buckets.set(row.bucket, d(row.amount));
    agingBuckets.set(k, buckets);
  }

  const budget = new Map<string, Decimal>();
  for (const row of budgetRows) {
    budget.set(
      `${row.scenarioCode}|${row.periodMonth}|${row.divisionCode}|${row.lineItem}`,
      d(row.amount),
    );
  }

  const headcount = new Map<string, Decimal>();
  for (const row of headcountRows) {
    headcount.set(key(row.periodMonth, row.divisionCode), d(row.headcount));
  }

  const gl = new Map<string, GlDetail[]>();
  for (const row of glRows) {
    const k = key(row.periodMonth, row.divisionCode);
    const list = gl.get(k) ?? [];
    list.push({
      accountId: row.accountId,
      accountName: row.accountName,
      reportingLine: row.reportingLine,
      amount: d(row.amount),
    });
    gl.set(k, list);
  }

  const company = new Map<string, Map<string, Decimal>>();
  const companyLoadedAt = new Map<string, Date>();
  for (const row of companyTotalRows) {
    const k = `${row.statement}|${row.periodMonth}`;
    const lines = company.get(k) ?? new Map<string, Decimal>();
    lines.set(row.line, d(row.amount));
    company.set(k, lines);
    const seen = companyLoadedAt.get(k);
    if (!seen || row.loadedAt > seen) companyLoadedAt.set(k, row.loadedAt);
  }

  // --- Classes outside the divisions ---------------------------------------
  //
  // Read from what the P&L import recorded per class (PL_UNASSIGNED, and the
  // accounts behind it in GL_UNASSIGNED). Only present for a caller entitled to
  // ARG Total, because company rows are only loaded for one.
  const otherClassNames = new Set<string>();
  const otherAccountIds = new Set<string>();
  const PL_FIELDS: Record<string, keyof PlMeasures> = {
    revenue: 'revenue',
    cogs: 'cogs',
    opex: 'opex',
    payroll_direct: 'payrollDirect',
    payroll_expense: 'payrollExpense',
    other_income: 'otherIncome',
    other_expense: 'otherExpense',
    depreciation_amortization: 'depreciationAmortization',
  };
  for (const row of companyTotalRows) {
    if (row.statement === 'PL_UNASSIGNED') {
      const [line, className] = splitOnce(row.line);
      const field = PL_FIELDS[line];
      if (!className || !field) continue;
      otherClassNames.add(className);
      const k = key(row.periodMonth, otherClassCode(className));
      const measures = pl.get(k) ?? emptyPl();
      measures[field] = measures[field].plus(d(row.amount));
      pl.set(k, measures);
    } else if (row.statement === 'GL_UNASSIGNED') {
      const [className, accountId] = splitOnce(row.line);
      if (!className || !accountId) continue;
      otherClassNames.add(className);
      otherAccountIds.add(accountId);
    }
  }
  if (otherAccountIds.size) {
    const accounts = new Map(
      (
        await db
          .select({
            accountId: t.dimAccount.accountId,
            accountName: t.dimAccount.accountName,
            reportingLine: t.dimAccount.reportingLine,
          })
          .from(t.dimAccount)
          .where(inArray(t.dimAccount.accountId, [...otherAccountIds]))
      ).map((row) => [row.accountId, row]),
    );
    for (const row of companyTotalRows) {
      if (row.statement !== 'GL_UNASSIGNED') continue;
      const [className, accountId] = splitOnce(row.line);
      if (!className || !accountId) continue;
      const account = accounts.get(accountId);
      const k = key(row.periodMonth, otherClassCode(className));
      const list = gl.get(k) ?? [];
      list.push({
        accountId,
        accountName: account?.accountName ?? accountId,
        reportingLine: account?.reportingLine ?? null,
        amount: d(row.amount),
      });
      gl.set(k, list);
    }
  }
  // QuickBooks' column order: named classes alphabetically, "Not Specified" last.
  const otherClasses: OtherClassRow[] = [...otherClassNames]
    .sort((a, b) => {
      const unclassed = (name: string) => (/^not\s*specified$/i.test(name) ? 1 : 0);
      return unclassed(a) - unclassed(b) || a.localeCompare(b);
    })
    .map((name) => ({ code: otherClassCode(name), name }));

  const config = new Map<string, ConfigValue>();
  for (const row of configRows) {
    config.set(row.key, {
      value: row.value,
      isConfirmed: row.isConfirmed,
      description: row.description,
    });
  }

  // §6 Marketing: spend resolves to the agreed account sets, which are config,
  // not code. CAC's numerator is a different set from CPL's and ROAS's.
  const marketingAccounts = parseAccountList(config.get('MARKETING_SPEND_ACCOUNTS')?.value);
  const salesMarketingAccounts = parseAccountList(
    config.get('SALES_AND_MARKETING_SPEND_ACCOUNTS')?.value,
  );

  const marketingSpend = new Map<string, Decimal>();
  const salesAndMarketingSpend = new Map<string, Decimal>();
  for (const [k, details] of gl) {
    let marketing = new Decimal(0);
    let salesMarketing = new Decimal(0);
    for (const detail of details) {
      if (marketingAccounts.has(detail.accountId)) marketing = marketing.plus(detail.amount);
      if (salesMarketingAccounts.has(detail.accountId)) {
        salesMarketing = salesMarketing.plus(detail.amount);
      }
    }
    marketingSpend.set(k, marketing);
    salesAndMarketingSpend.set(k, salesMarketing);
  }

  const inScope = (divisionCode: string | null) =>
    divisionCode === null || scopedCodes.includes(divisionCode);

  return {
    divisions: scoped,
    otherClasses,
    allowedDivisions: scopedCodes,
    periodState,
    pl,
    bs,
    agingBuckets,
    budget,
    headcount,
    marketingSpend,
    salesAndMarketingSpend,
    gl,
    deals: dealRows.filter((row) => inScope(row.divisionCode)).map((row) => ({
      dealId: row.dealId,
      divisionCode: row.divisionCode,
      dealName: row.dealName,
      amount: d(row.amount),
      dealstage: row.dealstage,
      pipeline: row.pipeline,
      isClosedWon: row.isClosedWon,
      isClosed: row.isClosed,
      createdate: row.createdate,
      closedate: row.closedate,
      enteredProposalAt: row.enteredProposalAt,
      ownerId: row.ownerId,
      ownerName: row.ownerName,
      sourceLabel: row.sourceLabel,
      dealType: row.dealType,
      lineOfBusiness: row.lineOfBusiness,
      complianceReviewCompletedAt: row.complianceReviewCompletedAt,
      estimatedCloseDate: row.estimatedCloseDate,
      createdByName: row.createdByName,
      companyId: row.companyId,
    })),
    proposalEntries: proposalEntriesFrom(stageRows, dealStageRows).filter((row) => inScope(row.divisionCode)),
    stageEntries: stageRows.filter((row) => inScope(row.divisionCode)),
    contacts: contactRows.filter((row) => inScope(row.divisionCode)).map((row) => ({
      contactId: row.contactId,
      divisionCode: row.divisionCode,
      lifecycleStage: row.lifecycleStage,
      originalSource: row.originalSource,
      becameLeadDate: row.becameLeadDate,
      becameCustomerDate: row.becameCustomerDate,
      becameMqlDate: row.becameMqlDate,
      becameSqlDate: row.becameSqlDate,
      leadSource: row.leadSource,
      mqlEnteredAt: row.mqlEnteredAt,
    })),
    meetings: meetingRows.filter((row) => inScope(row.divisionCode)).map((row) => ({
      meetingId: row.meetingId,
      divisionCode: row.divisionCode,
      meetingDate: row.meetingDate,
      outcome: row.outcome,
      activityType: row.activityType,
      ownerId: row.ownerId,
      ownerName: row.ownerName,
      associatedDealId: row.associatedDealId,
    })),
    companies: companyRows.map((row) => ({
      companyId: row.companyId,
      name: row.name,
      icpTier: row.icpTier,
    })),
    dealStages: dealStageRows.map((row) => ({
      stageId: row.stageId,
      label: row.label,
      pipelineId: row.pipelineId,
      pipelineLabel: row.pipelineLabel,
      displayOrder: row.displayOrder,
      isClosed: row.isClosed,
      isWon: row.isWon,
    })),
    config,
    company,
    companyLoadedAt,
    scenarios: new Map(
      scenarioRows.map((row) => [row.scenarioCode, { name: row.scenarioName, description: row.description }]),
    ),
    loadedSources: new Set(loadedSourceRows.map((row) => row.sourceSystem)),
    lastRefreshedAt: lastRun[0]?.finishedAt ?? null,
  };
}

function parseAccountList(value: string | null | undefined): Set<string> {
  if (!value) return new Set();
  return new Set(
    value
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean),
  );
}

// ---------------------------------------------------------------------------
// Aggregation helpers used by the KPI definitions
// ---------------------------------------------------------------------------

/** Sums the P&L measures for a set of divisions in one month. */
export function sumPl(bundle: FactBundle, month: MonthKey, divisions: string[]): PlMeasures {
  const total = emptyPl();
  for (const division of divisions) {
    const row = bundle.pl.get(key(month, division));
    if (!row) continue;
    for (const field of PL_FIELDS_ALL) total[field] = total[field].plus(row[field]);
  }
  return total;
}

/** Sums the P&L measures across many months — the YTD and trailing aggregations. */
export function sumPlOverMonths(
  bundle: FactBundle,
  months: MonthKey[],
  divisions: string[],
): PlMeasures {
  const total = emptyPl();
  for (const month of months) {
    const monthly = sumPl(bundle, month, divisions);
    for (const field of PL_FIELDS_ALL) total[field] = total[field].plus(monthly[field]);
  }
  return total;
}

/** True when at least one division reported for the month. */
export function hasPl(bundle: FactBundle, month: MonthKey, divisions: string[]): boolean {
  return divisions.some((division) => bundle.pl.has(key(month, division)));
}

export function sumBs(
  bundle: FactBundle,
  month: MonthKey,
  divisions: string[],
): BsMeasures | null {
  const present = divisions.filter((division) => bundle.bs.has(key(month, division)));
  if (present.length === 0) return null;

  const total: BsMeasures = {
    cash: new Decimal(0),
    accountsReceivable: new Decimal(0),
    otherCurrentAssets: new Decimal(0),
    fixedAssets: new Decimal(0),
    accountsPayable: new Decimal(0),
    ccLiability: new Decimal(0),
    otherCurrentLiabilities: new Decimal(0),
    ltLiabilities: new Decimal(0),
    shareholderEquity: new Decimal(0),
  };

  for (const division of present) {
    const row = bundle.bs.get(key(month, division))!;
    for (const field of Object.keys(total) as Array<keyof BsMeasures>) {
      total[field] = total[field].plus(row[field]);
    }
  }
  return total;
}

const BS_LINE_TO_FIELD: Record<string, keyof BsMeasures> = {
  cash: 'cash',
  accounts_receivable: 'accountsReceivable',
  other_current_assets: 'otherCurrentAssets',
  fixed_assets: 'fixedAssets',
  accounts_payable: 'accountsPayable',
  cc_liability: 'ccLiability',
  other_current_liabilities: 'otherCurrentLiabilities',
  lt_liabilities: 'ltLiabilities',
  shareholder_equity: 'shareholderEquity',
};

/** QuickBooks' company balance sheet for a month, or null when none is loaded. */
export function companyBs(bundle: FactBundle, month: MonthKey): BsMeasures | null {
  const lines = bundle.company.get(`BS|${month}`);
  if (!lines) return null;
  const total = {} as BsMeasures;
  for (const [line, field] of Object.entries(BS_LINE_TO_FIELD)) {
    total[field] = lines.get(line) ?? new Decimal(0);
  }
  return total;
}

/**
 * The balance sheet for a reporting scope.
 *
 * At ARG Total it is QuickBooks' own company balance sheet whenever one is
 * loaded: ARG's classed balance sheet does not balance by class, so a sum of
 * divisional rows is not a balance sheet. At division level it is the
 * divisional rows, when ARG classes its balance sheet at all.
 */
export function balanceSheetFor(
  bundle: FactBundle,
  month: MonthKey,
  divisions: string[],
  isConsolidated: boolean,
): BsMeasures | null {
  if (isConsolidated) {
    const company = companyBs(bundle, month);
    if (company) return company;
  }
  return sumBs(bundle, month, divisions);
}

/** QuickBooks' company P&L for a month — the tie-out figure — or null. */
export function companyPl(bundle: FactBundle, month: MonthKey): PlMeasures | null {
  const lines = bundle.company.get(`PL|${month}`);
  if (!lines) return null;
  const zero = new Decimal(0);
  return {
    revenue: lines.get('revenue') ?? zero,
    payrollDirect: lines.get('payroll_direct') ?? zero,
    cogs: lines.get('cogs') ?? zero,
    payrollExpense: lines.get('payroll_expense') ?? zero,
    opex: lines.get('opex') ?? zero,
    otherIncome: lines.get('other_income') ?? zero,
    otherExpense: lines.get('other_expense') ?? zero,
    depreciationAmortization: lines.get('depreciation_amortization') ?? zero,
  };
}

/** QuickBooks' own printed totals on the P&L, summed over months. */
export interface QboPrintedPl {
  totalIncome: Decimal | null;
  grossProfit: Decimal | null;
  totalExpenses: Decimal | null;
  netOperatingIncome: Decimal | null;
  totalOtherIncome: Decimal | null;
  totalOtherExpenses: Decimal | null;
  netOtherIncome: Decimal | null;
  netIncome: Decimal | null;
  /** Months that carry QuickBooks' printed totals (pulled after this was added). */
  monthsWithTotals: number;
}

/**
 * What QuickBooks itself prints as Total Income, Gross Profit, Net Income…,
 * added up over the months. A line QuickBooks printed in no month is null;
 * a missing Other Income section in one month is zero for that month, as
 * QuickBooks omits an empty section.
 */
export function qboPrintedPl(bundle: FactBundle, months: MonthKey[]): QboPrintedPl {
  const names = {
    totalIncome: 'qbo_total_income',
    grossProfit: 'qbo_gross_profit',
    totalExpenses: 'qbo_total_expenses',
    netOperatingIncome: 'qbo_net_operating_income',
    totalOtherIncome: 'qbo_total_other_income',
    totalOtherExpenses: 'qbo_total_other_expenses',
    netOtherIncome: 'qbo_net_other_income',
    netIncome: 'qbo_net_income',
  } as const;
  const out = { monthsWithTotals: 0 } as QboPrintedPl;
  for (const field of Object.keys(names) as Array<keyof typeof names>) out[field] = null;
  for (const month of months) {
    const lines = bundle.company.get(`PL|${month}`);
    if (!lines?.has('qbo_net_income')) continue;
    out.monthsWithTotals += 1;
    const zero = new Decimal(0);
    const netIncome = lines.get('qbo_net_income')!;
    const income = lines.get('qbo_total_income') ?? zero;
    // QuickBooks leaves a subtotal off when it would repeat the line above it:
    // no Other sections → no Net Operating Income (it equals Net Income); no
    // COGS → no Gross Profit (it equals Total Income).
    const month_: Record<keyof typeof names, Decimal> = {
      totalIncome: income,
      grossProfit: lines.get('qbo_gross_profit') ?? income.minus(lines.get('qbo_total_cogs') ?? zero),
      totalExpenses: lines.get('qbo_total_expenses') ?? zero,
      netOperatingIncome: lines.get('qbo_net_operating_income') ?? netIncome,
      totalOtherIncome: lines.get('qbo_total_other_income') ?? zero,
      totalOtherExpenses: lines.get('qbo_total_other_expenses') ?? zero,
      netOtherIncome: lines.get('qbo_net_other_income') ?? zero,
      netIncome,
    };
    for (const field of Object.keys(names) as Array<keyof typeof names>) {
      out[field] = (out[field] ?? zero).plus(month_[field]);
    }
  }
  return out;
}

export function sumBudget(
  bundle: FactBundle,
  scenario: string,
  months: MonthKey[],
  divisions: string[],
  lineItem: 'revenue' | 'cogs' | 'opex',
): Decimal {
  let total = new Decimal(0);
  for (const month of months) {
    for (const division of divisions) {
      total = total.plus(bundle.budget.get(`${scenario}|${month}|${division}|${lineItem}`) ?? 0);
    }
  }
  return total;
}

/**
 * A scenario's budget for a scope, over some months.
 *
 * At ARG Total the whole budget is used when QuickBooks supplied one — including
 * lines not split by class, which belong to no division but are still part of
 * the plan ARG Total is measured against. Otherwise it is the divisional sum.
 */
export function budgetFor(
  bundle: FactBundle,
  scenario: string,
  months: MonthKey[],
  divisions: string[],
  lineItem: 'revenue' | 'cogs' | 'opex',
  isConsolidated: boolean,
): Decimal | null {
  if (isConsolidated && months.every((month) => bundle.company.has(`${scenario}|${month}`))) {
    return months.reduce(
      (total, month) => total.plus(bundle.company.get(`${scenario}|${month}`)?.get(lineItem) ?? 0),
      new Decimal(0),
    );
  }
  // The LINE must be budgeted, not just the scenario. A division budgeted for
  // revenue with its costs kept unclassed has no COGS budget — reading that as $0
  // makes its gross-profit budget equal its revenue, which is a wrong number
  // rather than a missing one.
  const budgeted = months.some((month) =>
    divisions.some((division) => bundle.budget.has(`${scenario}|${month}|${division}|${lineItem}`)),
  );
  // ARG keeps its QuickBooks budget at company level — not split by class — and
  // the same budget by division in the Monthly Budget sheet (the two agree to
  // the cent on COGS and OpEx). So a division, or a total whose QuickBooks months
  // are incomplete, reads the sheet rather than showing no budget at all.
  if (!budgeted && scenario === 'QBO_BUDGET') {
    return budgetFor(bundle, 'MONTHLY_BUDGET', months, divisions, lineItem, false);
  }
  if (!budgeted) return null;
  return sumBudget(bundle, scenario, months, divisions, lineItem);
}

/** True when any budget row exists for the scenario in the window. */
export function hasBudget(
  bundle: FactBundle,
  scenario: string,
  months: MonthKey[],
  divisions: string[],
): boolean {
  return months.some((month) =>
    divisions.some((division) =>
      (['revenue', 'cogs', 'opex'] as const).some((line) =>
        bundle.budget.has(`${scenario}|${month}|${division}|${line}`),
      ),
    ),
  );
}

export function sumSpend(
  map: Map<string, Decimal>,
  months: MonthKey[],
  divisions: string[],
): Decimal {
  let total = new Decimal(0);
  for (const month of months) {
    for (const division of divisions) {
      total = total.plus(map.get(key(month, division)) ?? 0);
    }
  }
  return total;
}
