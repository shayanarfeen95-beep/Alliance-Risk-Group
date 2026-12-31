/**
 * Alliance Risk Group — warehouse schema.
 *
 * Spec §4 defines six tables. The grain and the relationships below are exactly
 * as specified; column names follow the spec where it names them.
 *
 * Three rules are enforced by the database itself rather than by application
 * code, because the spec requires controls that survive a developer mistake:
 *
 *   1. ARG Total is a computed rollup, never a stored row. A CHECK constraint on
 *      every fact table rejects it. (§3 — the Excel stores it as a row, which is
 *      exactly why it can drift from its parts.)
 *   2. A locked forecast is immutable. A trigger raises on UPDATE and DELETE.
 *      (§10.3 — "Enforce immutability at the database level, not only in the
 *      interface.")
 *   3. Division codes are foreign-keyed. Nothing lands unmapped and silently
 *      reads as $0. (Defect 1, Test 8.)
 *
 * Money is `numeric` — exact decimal, never float. Values are read as strings
 * and computed with decimal.js in the semantic layer. Round only for display.
 */
import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

/** Money column. 4dp so we store unrounded source values and round at display. */
const money = (name: string) => numeric(name, { precision: 18, scale: 4 });

// ---------------------------------------------------------------------------
// Enums
// ---------------------------------------------------------------------------

export const userRole = pgEnum('user_role', [
  'ADMIN', // full access incl. mappings, users, ingestion
  'CFO', // Westport — full read, close, lock, sign-off
  'EXECUTIVE', // CEO/COO — full read, no ingestion
  'DIVISION_MANAGER', // scoped to entitled divisions
  'VIEWER', // read-only, scoped
  'SALES', // sales dashboards only — never QuickBooks figures
]);

/** §2 Rule 3: every financial view states its basis. Never mix silently. */
export const accountingBasis = pgEnum('accounting_basis', ['accrual', 'cash']);

export const sourceSystem = pgEnum('source_system', [
  'QBO',
  'HUBSPOT',
  'SHEETS',
  'UPLOAD',
  'MANUAL',
  'SEED',
  'SHAREPOINT',
]);

/** The five reporting lines the Excel carries per division per month. */
export const reportingLine = pgEnum('reporting_line', [
  'revenue',
  'payroll_direct', // MEMO — a component of cogs
  'cogs',
  'payroll_expense', // MEMO — a component of opex
  'opex',
  'other_income', // QuickBooks' "Other Income" section — below net operating income
  'other_expense', // QuickBooks' "Other Expenses" section — depreciation, amortization, interest
]);

/** Budget line items. GP and NP are derived, never loaded (§4.4). */
export const budgetLineItem = pgEnum('budget_line_item', ['revenue', 'cogs', 'opex']);

export const loadRunStatus = pgEnum('load_run_status', [
  'PENDING',
  'PREVIEW', // agent computed a plan; awaiting human confirmation
  'RUNNING',
  'SUCCEEDED',
  'FAILED',
  'ROLLED_BACK',
]);

export const reconStatus = pgEnum('recon_status', ['PASS', 'FAIL', 'NOT_APPLICABLE']);

export const glAccountType = pgEnum('gl_account_type', [
  'INCOME',
  'COGS',
  'EXPENSE',
  'ASSET',
  'LIABILITY',
  'EQUITY',
]);

// ---------------------------------------------------------------------------
// Identity and access (§14.3 open item 5)
// ---------------------------------------------------------------------------

export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    email: text('email').notNull(),
    name: text('name').notNull(),
    passwordHash: text('password_hash').notNull(),
    role: userRole('role').notNull().default('VIEWER'),
    /** false = scoped to the rows in user_division_access. */
    canViewConsolidated: boolean('can_view_consolidated').notNull().default(false),
    /** The dashboards this user may open. NULL = the role's default set. */
    pageAccess: text('page_access').array(),
    /** May this user see QuickBooks figures at all? NULL = the role's default. */
    canViewFinancials: boolean('can_view_financials'),
    isActive: boolean('is_active').notNull().default(true),
    lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('users_email_key').on(sql`lower(${t.email})`)],
);

export const userDivisionAccess = pgTable(
  'user_division_access',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    divisionCode: text('division_code')
      .notNull()
      .references(() => dimDivision.divisionCode),
  },
  (t) => [primaryKey({ columns: [t.userId, t.divisionCode] })],
);

export const sessions = pgTable('sessions', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

// ---------------------------------------------------------------------------
// §4.1 DIM_DIVISION — one row per division, with legacy codes as aliases
// ---------------------------------------------------------------------------

/**
 * §2 Rule 8: "Divisions live in a dimension table. ARG has restructured its
 * divisions twice already. Assume it happens again." No division code is
 * hardcoded anywhere in application logic — everything reads this table.
 *
 * `legacyCodes` carries BGI / CA,INV / PS - TP / PS - APS,PS - Other so the
 * balance-sheet tab's stale six-code scheme maps cleanly on load (Defect 1).
 */
export const dimDivision = pgTable('dim_division', {
  divisionCode: text('division_code').primaryKey(),
  divisionName: text('division_name').notNull(),
  lineOfBusiness: text('line_of_business').notNull(),
  legacyCodes: text('legacy_codes').array().notNull().default(sql`'{}'::text[]`),
  qboClassIds: text('qbo_class_ids').array().notNull().default(sql`'{}'::text[]`),
  primaryOperationalSystem: text('primary_operational_system'),
  sortOrder: integer('sort_order').notNull(),
  isActive: boolean('is_active').notNull().default(true),
});

// ---------------------------------------------------------------------------
// Period dimension — drives the open/closed label and the closed-month freeze
// ---------------------------------------------------------------------------

/**
 * §5.3: an open month refreshes nightly and must be labeled as open on the face
 * of every view; a closed month is frozen, and a later restatement creates a new
 * version rather than silently overwriting history.
 */
export const dimPeriod = pgTable('dim_period', {
  periodMonth: date('period_month').primaryKey(),
  fiscalYear: integer('fiscal_year').notNull(),
  /** §7: "months elapsed" is the month number — March = 3. */
  monthOfYear: integer('month_of_year').notNull(),
  /** §6 DSO/DPO: actual calendar days, not 30. */
  daysInMonth: integer('days_in_month').notNull(),
  isClosed: boolean('is_closed').notNull().default(false),
  closedAt: timestamp('closed_at', { withTimezone: true }),
  closedBy: uuid('closed_by').references(() => users.id),
  restatementVersion: integer('restatement_version').notNull().default(1),
  /** The P&L logic the month was imported with (see PL_LOGIC_VERSION). */
  plLogicVersion: text('pl_logic_version'),
});

// ---------------------------------------------------------------------------
// Account dimension — the §5.1 "land the GL at account level" upgrade
// ---------------------------------------------------------------------------

/**
 * Westport's recommendation, accepted: land the full trial balance at account
 * level and roll up to the five reporting lines through this mapping. Buys
 * drill-down, a self-generating audit pack, and an agent that can answer "why
 * did OpEx jump in March?" rather than only "what was OpEx in March?".
 */
export const dimAccount = pgTable(
  'dim_account',
  {
    accountId: text('account_id').primaryKey(),
    accountNumber: text('account_number'),
    accountName: text('account_name').notNull(),
    accountType: glAccountType('account_type').notNull(),
    parentAccountId: text('parent_account_id'),
    /** NULL = unmapped. Loads fail loudly on unmapped accounts (Test 8). */
    reportingLine: reportingLine('reporting_line'),
    /** Balance-sheet grouping: cash | accounts_receivable | ... | shareholder_equity */
    balanceSheetLine: text('balance_sheet_line'),
    isActive: boolean('is_active').notNull().default(true),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('dim_account_reporting_line_idx').on(t.reportingLine)],
);

/**
 * §6 Marketing: "CAC's numerator (sales and marketing) is a different set from
 * CPL's and ROAS's (marketing only). Get both account lists signed off by
 * Westport before you publish any of these four."
 *
 * Both sets are data, not code. Until an account carries the tag, the dependent
 * KPIs render as "pending definition" rather than computing on a guess.
 */
export const accountSpendTag = pgTable(
  'account_spend_tag',
  {
    accountId: text('account_id')
      .notNull()
      .references(() => dimAccount.accountId, { onDelete: 'cascade' }),
    /** MARKETING_SPEND | SALES_AND_MARKETING_SPEND */
    tag: text('tag').notNull(),
    approvedBy: text('approved_by'),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
  },
  (t) => [primaryKey({ columns: [t.accountId, t.tag] })],
);

// ---------------------------------------------------------------------------
// §4.2 FACT_PL_ACTUAL — grain: month × division
// ---------------------------------------------------------------------------

/**
 * Replaces the manual "Running P&L Rollup" tab — the one a human types into.
 *
 * payrollDirect and payrollExpense are MEMO ONLY. They are already inside cogs
 * and opex respectively and must never be subtracted separately. Getting this
 * wrong double-counts payroll and understates profit at every division, in every
 * month, on every dashboard. See the tie-out guard in tests/tieout.spec.ts:
 * SHRC gross profit is $71,451 — if you get $38,407 you subtracted the memo.
 */
export const factPlActual = pgTable(
  'fact_pl_actual',
  {
    periodMonth: date('period_month')
      .notNull()
      .references(() => dimPeriod.periodMonth),
    divisionCode: text('division_code')
      .notNull()
      .references(() => dimDivision.divisionCode),
    revenue: money('revenue').notNull().default('0'),
    payrollDirect: money('payroll_direct').notNull().default('0'),
    cogs: money('cogs').notNull().default('0'),
    payrollExpense: money('payroll_expense').notNull().default('0'),
    opex: money('opex').notNull().default('0'),
    /** QuickBooks' Other Income section. Below net operating income. */
    otherIncome: money('other_income').notNull().default('0'),
    /** QuickBooks' Other Expenses section. Below net operating income. */
    otherExpense: money('other_expense').notNull().default('0'),
    /** MEMO — depreciation and amortization, already inside opex or other expense. */
    depreciationAmortization: money('depreciation_amortization').notNull().default('0'),
    basis: accountingBasis('basis').notNull().default('accrual'),
    sourceSystem: sourceSystem('source_system').notNull(),
    loadRunId: uuid('load_run_id').references(() => loadRun.id),
    loadedAt: timestamp('loaded_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.periodMonth, t.divisionCode] }),
    // §3: ARG Total is a rollup, never a row.
    check('fact_pl_actual_no_total', sql`${t.divisionCode} <> 'ARG_TOTAL'`),
    index('fact_pl_actual_period_idx').on(t.periodMonth),
  ],
);

// ---------------------------------------------------------------------------
// §4.3 FACT_BS_ACTUAL — month-end balances. Drives DSO, DPO, CCC, Cash Runway
// ---------------------------------------------------------------------------

export const factBsActual = pgTable(
  'fact_bs_actual',
  {
    periodMonth: date('period_month')
      .notNull()
      .references(() => dimPeriod.periodMonth),
    divisionCode: text('division_code')
      .notNull()
      .references(() => dimDivision.divisionCode),
    cash: money('cash').notNull().default('0'),
    accountsReceivable: money('accounts_receivable').notNull().default('0'),
    otherCurrentAssets: money('other_current_assets').notNull().default('0'),
    fixedAssets: money('fixed_assets').notNull().default('0'),
    accountsPayable: money('accounts_payable').notNull().default('0'),
    ccLiability: money('cc_liability').notNull().default('0'),
    otherCurrentLiabilities: money('other_current_liabilities').notNull().default('0'),
    ltLiabilities: money('lt_liabilities').notNull().default('0'),
    /**
     * Defect 3: the workbook computes equity as assets minus liabilities, then
     * "checks" that assets equal liabilities plus equity — circular, returns zero
     * by construction, proves nothing. Load it from QBO as its own figure so the
     * balance check is a real assertion.
     */
    shareholderEquity: money('shareholder_equity').notNull().default('0'),
    basis: accountingBasis('basis').notNull().default('accrual'),
    sourceSystem: sourceSystem('source_system').notNull(),
    loadRunId: uuid('load_run_id').references(() => loadRun.id),
    loadedAt: timestamp('loaded_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.periodMonth, t.divisionCode] }),
    check('fact_bs_actual_no_total', sql`${t.divisionCode} <> 'ARG_TOTAL'`),
  ],
);

/** A/R and A/P aging buckets — feeds the aging view and the DSO/DPO reconciliation. */
export const factAging = pgTable(
  'fact_aging',
  {
    periodMonth: date('period_month')
      .notNull()
      .references(() => dimPeriod.periodMonth),
    divisionCode: text('division_code')
      .notNull()
      .references(() => dimDivision.divisionCode),
    /** 'AR' | 'AP' */
    kind: text('kind').notNull(),
    /** 'current' | '1_30' | '31_60' | '61_90' | 'over_90' */
    bucket: text('bucket').notNull(),
    amount: money('amount').notNull().default('0'),
    loadRunId: uuid('load_run_id').references(() => loadRun.id),
  },
  (t) => [
    primaryKey({ columns: [t.periodMonth, t.divisionCode, t.kind, t.bucket] }),
    check('fact_aging_no_total', sql`${t.divisionCode} <> 'ARG_TOTAL'`),
  ],
);

/** Account-level trial balance (§5.1 upgrade). Rolls up to the five lines. */
export const factGlBalance = pgTable(
  'fact_gl_balance',
  {
    periodMonth: date('period_month')
      .notNull()
      .references(() => dimPeriod.periodMonth),
    divisionCode: text('division_code')
      .notNull()
      .references(() => dimDivision.divisionCode),
    accountId: text('account_id')
      .notNull()
      .references(() => dimAccount.accountId),
    amount: money('amount').notNull().default('0'),
    basis: accountingBasis('basis').notNull().default('accrual'),
    loadRunId: uuid('load_run_id').references(() => loadRun.id),
  },
  (t) => [
    primaryKey({ columns: [t.periodMonth, t.divisionCode, t.accountId] }),
    check('fact_gl_balance_no_total', sql`${t.divisionCode} <> 'ARG_TOTAL'`),
    index('fact_gl_period_division_idx').on(t.periodMonth, t.divisionCode),
  ],
);

/**
 * QuickBooks' own company-level figures — the TOTAL column of each report.
 *
 * Two jobs, both about agreeing with the books rather than with ourselves:
 *
 *   1. **The balance sheet.** ARG's balance sheet is not usable by class: the
 *      classed report shows CLAIMS with $424k of assets against $942k of
 *      liabilities and equity, $849k of assets on "Not Specified" and −$2.16M on
 *      "Z Alloc". Only the TOTAL column balances, so the balance sheet, working
 *      capital, DSO, DPO and Cash Runway at ARG Total are read from here.
 *   2. **The P&L tie-out.** ARG Total is the four divisions plus the classes
 *      that belong to no division — Not Specified, Z Alloc — exactly as
 *      QuickBooks' own Total column is. Holding QuickBooks' total beside ours is
 *      what lets the Finance page say "ties to QuickBooks" or name the difference.
 *
 * `statement` is 'PL', 'BS', 'AR_AGING' or 'AP_AGING'; `line` is a P&L reporting
 * line, a fact_bs_actual field, or an aging bucket. 'PL_UNASSIGNED' holds what
 * sits on each class outside the divisions (`line|class`), and 'GL_UNASSIGNED'
 * the accounts behind it (`class|accountId`) — both part of ARG Total.
 * Company-level rows carry no division, so this table is read only by users
 * entitled to every division.
 */
export const factCompanyTotal = pgTable(
  'fact_company_total',
  {
    periodMonth: date('period_month')
      .notNull()
      .references(() => dimPeriod.periodMonth),
    statement: text('statement').notNull(),
    line: text('line').notNull(),
    amount: money('amount').notNull().default('0'),
    sourceSystem: sourceSystem('source_system').notNull(),
    loadRunId: uuid('load_run_id').references(() => loadRun.id),
    loadedAt: timestamp('loaded_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.periodMonth, t.statement, t.line] })],
);

// ---------------------------------------------------------------------------
// §4.4 FACT_BUDGET — month × division × scenario × line item
// ---------------------------------------------------------------------------

/**
 * 'MONTHLY_BUDGET' (FY2026 operating budget) and 'TENX' (10X growth plan,
 * 2026–2029) load today; a third scenario must not require a schema change, so
 * scenario_code is a plain text key rather than an enum.
 *
 * GP and NP are derived, never loaded — the workbook's GP and NP tables are
 * recomputed so the identity always holds.
 */
export const budgetScenario = pgTable('budget_scenario', {
  scenarioCode: text('scenario_code').primaryKey(),
  scenarioName: text('scenario_name').notNull(),
  description: text('description'),
  firstMonth: date('first_month').notNull(),
  lastMonth: date('last_month').notNull(),
  sortOrder: integer('sort_order').notNull().default(0),
});

export const factBudget = pgTable(
  'fact_budget',
  {
    scenarioCode: text('scenario_code')
      .notNull()
      .references(() => budgetScenario.scenarioCode),
    periodMonth: date('period_month').notNull(),
    divisionCode: text('division_code')
      .notNull()
      .references(() => dimDivision.divisionCode),
    lineItem: budgetLineItem('line_item').notNull(),
    amount: money('amount').notNull().default('0'),
    sourceSystem: sourceSystem('source_system').notNull(),
    loadRunId: uuid('load_run_id').references(() => loadRun.id),
  },
  (t) => [
    primaryKey({ columns: [t.scenarioCode, t.periodMonth, t.divisionCode, t.lineItem] }),
    check('fact_budget_no_total', sql`${t.divisionCode} <> 'ARG_TOTAL'`),
  ],
);

// ---------------------------------------------------------------------------
// §4.5 FACT_FORECAST — locked forecasts are accountability records
// ---------------------------------------------------------------------------

/**
 * A version per lock event. Named scenarios (base / upside / downside) live as
 * unlocked versions for the same month; exactly one is promoted to the official
 * locked forecast.
 *
 * Defect 4 / §10.3: a locked version can never be edited or deleted. A
 * correction creates a new version and both remain visible with a reason on the
 * record. Enforced by trigger `prevent_locked_forecast_mutation`, not by the UI.
 */
export const forecastVersion = pgTable(
  'forecast_version',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    periodMonth: date('period_month')
      .notNull()
      .references(() => dimPeriod.periodMonth),
    scenarioName: text('scenario_name').notNull(),
    isOfficial: boolean('is_official').notNull().default(false),
    isLocked: boolean('is_locked').notNull().default(false),
    lockedAt: timestamp('locked_at', { withTimezone: true }),
    lockedBy: uuid('locked_by').references(() => users.id),
    /** Populated when this version corrects an earlier locked one. */
    supersedesVersionId: uuid('supersedes_version_id'),
    correctionReason: text('correction_reason'),
    notes: text('notes'),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('forecast_version_period_idx').on(t.periodMonth),
    // A locked version must carry who and when — an accountability record with
    // no attribution is not one.
    check(
      'forecast_version_lock_attributed',
      sql`(${t.isLocked} = false) OR (${t.lockedAt} IS NOT NULL AND ${t.lockedBy} IS NOT NULL)`,
    ),
  ],
);

export const factForecast = pgTable(
  'fact_forecast',
  {
    forecastVersionId: uuid('forecast_version_id')
      .notNull()
      .references(() => forecastVersion.id, { onDelete: 'cascade' }),
    periodMonth: date('period_month').notNull(),
    divisionCode: text('division_code')
      .notNull()
      .references(() => dimDivision.divisionCode),

    // --- The five assumptions the user enters (§10.1) ---
    assumRevenuePctOfBudget: numeric('assum_revenue_pct_of_budget', { precision: 12, scale: 6 })
      .notNull()
      .default('1'),
    assumPayrollDirectPct: numeric('assum_payroll_direct_pct', { precision: 12, scale: 6 })
      .notNull()
      .default('0'),
    assumCogsPct: numeric('assum_cogs_pct', { precision: 12, scale: 6 }).notNull().default('0'),
    assumPayrollExpenseAmt: money('assum_payroll_expense_amt').notNull().default('0'),
    assumOpexAmt: money('assum_opex_amt').notNull().default('0'),

    // --- Computed and stored at lock time. All five populated, always.
    // Defect 4: in the Excel the FC Gross Profit column has never been
    // populated in any row, which gates off every gross-profit variance column.
    fcRevenue: money('fc_revenue').notNull().default('0'),
    fcPayrollDirect: money('fc_payroll_direct').notNull().default('0'),
    fcCogs: money('fc_cogs').notNull().default('0'),
    fcGrossProfit: money('fc_gross_profit').notNull().default('0'),
    fcPayrollExpense: money('fc_payroll_expense').notNull().default('0'),
    fcOpex: money('fc_opex').notNull().default('0'),
    fcNetProfit: money('fc_net_profit').notNull().default('0'),

    /** Denormalised from the version so the trigger can guard row-level writes. */
    isLocked: boolean('is_locked').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.forecastVersionId, t.periodMonth, t.divisionCode] }),
    check('fact_forecast_no_total', sql`${t.divisionCode} <> 'ARG_TOTAL'`),
  ],
);

/**
 * Defect 4 / §10.3: "Block entry of a month's actuals until that month's
 * forecast is locked, or the lock is explicitly waived with a captured reason."
 * The waiver is a record, not a checkbox.
 */
export const forecastLockWaiver = pgTable('forecast_lock_waiver', {
  id: uuid('id').primaryKey().defaultRandom(),
  periodMonth: date('period_month')
    .notNull()
    .references(() => dimPeriod.periodMonth),
  reason: text('reason').notNull(),
  waivedBy: uuid('waived_by')
    .notNull()
    .references(() => users.id),
  waivedAt: timestamp('waived_at', { withTimezone: true }).notNull().defaultNow(),
});

// ---------------------------------------------------------------------------
// §4.6 HubSpot facts — landed at natural grain, never pre-aggregated
// ---------------------------------------------------------------------------

/**
 * "Do not pre-aggregate on load — ARG will want to slice these by owner, source
 * and pipeline stage."
 *
 * divisionCode is nullable on purpose. §4.6: "Before you build them, confirm
 * with Westport how a HubSpot deal is attributed to a division... If no reliable
 * attribution exists, sales and marketing KPIs report at ARG Total only in
 * Phase 1. Do not invent an attribution rule." A null here means exactly that,
 * and the KPI layer reports at ARG Total rather than guessing.
 */
export const factDeal = pgTable(
  'fact_deal',
  {
    dealId: text('deal_id').primaryKey(),
    divisionCode: text('division_code').references(() => dimDivision.divisionCode),
    dealName: text('deal_name'),
    amount: money('amount').notNull().default('0'),
    dealstage: text('dealstage'),
    pipeline: text('pipeline'),
    isClosedWon: boolean('is_closed_won').notNull().default(false),
    isClosed: boolean('is_closed').notNull().default(false),
    createdate: timestamp('createdate', { withTimezone: true }),
    closedate: timestamp('closedate', { withTimezone: true }),
    /** §6 Sales: from stage history, not current stage. */
    enteredProposalAt: timestamp('entered_proposal_at', { withTimezone: true }),
    ownerId: text('owner_id'),
    /**
     * The salesperson's name. Nullable — an unassigned deal is a real state and
     * must read as "unassigned" rather than vanishing from a filtered view.
     */
    ownerName: text('owner_name'),
    /**
     * How the deal was sourced, as the business records it.
     *
     * Distinct from a contact's original traffic source: "Employee Referral" and
     * "Trade Show/Conference" are not things HubSpot's analytics can observe,
     * they are things a salesperson states. Pipeline attribution is read off
     * this, so it is carried on the deal rather than inferred from a contact.
     */
    sourceLabel: text('source_label'),
    /**
     * HubSpot's Deal Type — `newbusiness` or `existingbusiness`.
     *
     * What leadership means by "new business": revenue from a customer ARG did
     * not have before, as opposed to renewal and expansion. It is the filter the
     * booked-versus-actual comparison hangs on, because the two answer different
     * questions for a new logo and for an existing account.
     */
    dealType: text('deal_type'),
    /**
     * HubSpot's Line of Business, as the option LABEL people see ("Background
     * Checks"), several joined by "; ". The Leadership dashboard is scoped on it.
     */
    lineOfBusiness: text('line_of_business'),
    /** HubSpot's "Date Compliance Review Completed" — a deal property, not a meeting. */
    complianceReviewCompletedAt: timestamp('compliance_review_completed_at', { withTimezone: true }),
    /** HubSpot's "Estimated Close Date", when the portal has the field. */
    estimatedCloseDate: timestamp('estimated_close_date', { withTimezone: true }),
    /** HubSpot's "Created by": a user id, which is not an owner id. */
    createdByUserId: text('created_by_user_id'),
    /** That user's name, resolved from the owners list at load. */
    createdByName: text('created_by_name'),
    /** The company the deal is against, for ICP tiering and revenue matching. */
    companyId: text('company_id'),
    contactId: text('contact_id'),
    loadRunId: uuid('load_run_id').references(() => loadRun.id),
  },
  (t) => [
    index('fact_deal_closedate_idx').on(t.closedate),
    index('fact_deal_division_idx').on(t.divisionCode),
    index('fact_deal_owner_idx').on(t.ownerName),
    index('fact_deal_source_idx').on(t.sourceLabel),
  ],
);

/** §5.2: required for New Proposals Sent — the timestamp a deal entered a stage. */
export const factDealStageHistory = pgTable(
  'fact_deal_stage_history',
  {
    dealId: text('deal_id')
      .notNull()
      .references(() => factDeal.dealId, { onDelete: 'cascade' }),
    stage: text('stage').notNull(),
    enteredAt: timestamp('entered_at', { withTimezone: true }).notNull(),
    loadRunId: uuid('load_run_id').references(() => loadRun.id),
  },
  (t) => [
    primaryKey({ columns: [t.dealId, t.stage, t.enteredAt] }),
    index('fact_deal_stage_entered_idx').on(t.stage, t.enteredAt),
  ],
);

export const factContact = pgTable(
  'fact_contact',
  {
    contactId: text('contact_id').primaryKey(),
    divisionCode: text('division_code').references(() => dimDivision.divisionCode),
    lifecycleStage: text('lifecycle_stage'),
    originalSource: text('original_source'),
    createdate: timestamp('createdate', { withTimezone: true }),
    /** §6 Marketing: leads counted by the date the contact became a lead. */
    becameLeadDate: timestamp('became_lead_date', { withTimezone: true }),
    /**
     * When the contact entered Marketing Qualified Lead and Sales Qualified Lead.
     *
     * Derived from HubSpot's property history for `lifecyclestage`, not from the
     * `hs_lifecyclestage_*_date` fields — those exist in HubSpot's documentation
     * but return empty for every contact in ARG's portal, which is why lead
     * counts by month read as nothing. History is the only place the transition
     * is actually recorded.
     */
    becameMqlDate: timestamp('became_mql_date', { withTimezone: true }),
    becameSqlDate: timestamp('became_sql_date', { withTimezone: true }),
    becameCustomerDate: timestamp('became_customer_date', { withTimezone: true }),
    /** The contact's Lead Source, as its option label. */
    leadSource: text('lead_source'),
    /**
     * HubSpot's "Date entered Marketing Qualified Lead (Lifecycle Stage
     * Pipeline)" — hs_v2_date_entered_marketingqualifiedlead, the field ARG's
     * own SQL report reads. Kept beside the history-derived became_mql_date
     * because the two can differ, and the review is defined on this one.
     */
    mqlEnteredAt: timestamp('mql_entered_at', { withTimezone: true }),
    loadRunId: uuid('load_run_id').references(() => loadRun.id),
  },
  (t) => [index('fact_contact_lead_date_idx').on(t.becameLeadDate)],
);

export const factMeeting = pgTable(
  'fact_meeting',
  {
    meetingId: text('meeting_id').primaryKey(),
    divisionCode: text('division_code').references(() => dimDivision.divisionCode),
    meetingDate: timestamp('meeting_date', { withTimezone: true }).notNull(),
    outcome: text('outcome'),
    /**
     * HubSpot's "Call and meeting type" (`hs_activity_type`).
     *
     * The axis a leadership review is actually read along — Discovery Calls,
     * Demos and Compliance Reviews are not separate objects, they are values of
     * this one field. Nullable because HubSpot does not require it, and a
     * meeting logged without a type is a real meeting that has to keep counting
     * in the total rather than disappearing from it.
     */
    activityType: text('activity_type'),
    ownerId: text('owner_id'),
    /** The salesperson's name, resolved at load exactly as it is on a deal. */
    ownerName: text('owner_name'),
    associatedDealId: text('associated_deal_id'),
    loadRunId: uuid('load_run_id').references(() => loadRun.id),
  },
  (t) => [
    index('fact_meeting_date_idx').on(t.meetingDate),
    index('fact_meeting_type_idx').on(t.activityType),
  ],
);

/** §6 Operations: headcount arrives monthly. Sheets import or file upload. */
export const factHeadcount = pgTable(
  'fact_headcount',
  {
    periodMonth: date('period_month')
      .notNull()
      .references(() => dimPeriod.periodMonth),
    divisionCode: text('division_code')
      .notNull()
      .references(() => dimDivision.divisionCode),
    headcount: numeric('headcount', { precision: 10, scale: 2 }).notNull(),
    sourceSystem: sourceSystem('source_system').notNull(),
    loadRunId: uuid('load_run_id').references(() => loadRun.id),
  },
  (t) => [
    primaryKey({ columns: [t.periodMonth, t.divisionCode] }),
    check('fact_headcount_no_total', sql`${t.divisionCode} <> 'ARG_TOTAL'`),
  ],
);

// ---------------------------------------------------------------------------
// Load provenance — every load timestamped, reproducible and reversible
// ---------------------------------------------------------------------------

/**
 * §1 Layer 2: "Every load timestamped and reproducible."
 *
 * One agent extraction maps to exactly one load_run, which can be rolled back.
 * The agent previews a run (status PREVIEW) and writes nothing until a human
 * confirms.
 */
export const loadRun = pgTable(
  'load_run',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    sourceSystem: sourceSystem('source_system').notNull(),
    entity: text('entity').notNull(),
    windowStart: date('window_start'),
    windowEnd: date('window_end'),
    status: loadRunStatus('status').notNull().default('PENDING'),
    /** Set when an agent proposed this run; null for scheduled refreshes. */
    requestedByUserId: uuid('requested_by_user_id').references(() => users.id),
    agentConversationId: uuid('agent_conversation_id'),
    confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
    rowsRead: integer('rows_read').notNull().default(0),
    rowsWritten: integer('rows_written').notNull().default(0),
    /** Snapshot of replaced rows so a run can be reversed exactly. */
    reversalSnapshot: jsonb('reversal_snapshot'),
    plan: jsonb('plan'),
    errorMessage: text('error_message'),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (t) => [index('load_run_started_idx').on(t.startedAt)],
);

/** Raw landing. Conform reads from here, so a reload never re-hits the API. */
export const rawPayload = pgTable(
  'raw_payload',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    loadRunId: uuid('load_run_id')
      .notNull()
      .references(() => loadRun.id, { onDelete: 'cascade' }),
    sourceSystem: sourceSystem('source_system').notNull(),
    entity: text('entity').notNull(),
    payload: jsonb('payload').notNull(),
    fetchedAt: timestamp('fetched_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('raw_payload_run_idx').on(t.loadRunId)],
);

// ---------------------------------------------------------------------------
// Reconciliation controls (§2 Rule 1, §13 tests 1–4)
// ---------------------------------------------------------------------------

/**
 * "Build these as standing automated checks that run on every refresh and
 * surface a visible pass/fail — not as one-time validations you run by hand at
 * go-live."
 */
export const reconResult = pgTable(
  'recon_result',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    checkId: text('check_id').notNull(),
    checkName: text('check_name').notNull(),
    periodMonth: date('period_month'),
    divisionCode: text('division_code'),
    status: reconStatus('status').notNull(),
    expected: money('expected'),
    actual: money('actual'),
    variance: money('variance'),
    /** §2 Rule 2: rounding and timing are valid. "Unknown" is not. */
    detail: text('detail'),
    loadRunId: uuid('load_run_id').references(() => loadRun.id),
    ranAt: timestamp('ran_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('recon_result_ran_idx').on(t.ranAt), index('recon_result_check_idx').on(t.checkId)],
);

/** A failing check needs a human explanation. The form rejects "unknown". */
export const varianceExplanation = pgTable('variance_explanation', {
  id: uuid('id').primaryKey().defaultRandom(),
  reconResultId: uuid('recon_result_id')
    .notNull()
    .references(() => reconResult.id, { onDelete: 'cascade' }),
  /** 'ROUNDING' | 'TIMING' | 'SOURCE_CORRECTION' | 'MAPPING' */
  category: text('category').notNull(),
  explanation: text('explanation').notNull(),
  explainedBy: uuid('explained_by')
    .notNull()
    .references(() => users.id),
  explainedAt: timestamp('explained_at', { withTimezone: true }).notNull().defaultNow(),
});

// ---------------------------------------------------------------------------
// Agent layer
// ---------------------------------------------------------------------------

export const agentConversation = pgTable('agent_conversation', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  title: text('title'),
  /** The chat this question belongs to: the first question's id. */
  threadId: uuid('thread_id'),
  /** The page and filters the agent was invoked from. */
  pageContext: jsonb('page_context'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * §11 Requirement 6: "Log every question and answer. Westport reviews the log
 * during the audit pass." Every prompt, tool call, view spec and result lands
 * here — including refusals, which are the most useful rows in the table.
 */
export const aiQueryLog = pgTable(
  'ai_query_log',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    conversationId: uuid('conversation_id').references(() => agentConversation.id, {
      onDelete: 'cascade',
    }),
    userId: uuid('user_id').references(() => users.id),
    role: text('role').notNull(), // user | assistant | tool
    content: text('content'),
    toolName: text('tool_name'),
    toolInput: jsonb('tool_input'),
    toolOutput: jsonb('tool_output'),
    /** True when the assistant declined rather than estimating (§11 req 3). */
    wasRefusal: boolean('was_refusal').notNull().default(false),
    citations: jsonb('citations'),
    model: text('model'),
    latencyMs: integer('latency_ms'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('ai_query_log_created_idx').on(t.createdAt)],
);

/**
 * A generated chart or table. Stores the validated view spec, never rendered
 * markup and never the numbers — re-executing the spec through resolveKpi is
 * what guarantees a pinned view can never drift from the dashboards.
 */
export const generatedView = pgTable('generated_view', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  conversationId: uuid('conversation_id').references(() => agentConversation.id, {
    onDelete: 'set null',
  }),
  title: text('title').notNull(),
  spec: jsonb('spec').notNull(),
  /** Pinned views appear on the named dashboard for their owner. */
  pinnedTo: text('pinned_to'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/** Named standing goals the agent evaluates on refresh and on close. */
export const agentGoal = pgTable('agent_goal', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  /** What the owner wrote. Quoted back in findings; never interpreted as logic. */
  instruction: text('instruction').notNull(),
  /**
   * The built-in rule that actually runs, from `lib/ai/goals.ts`.
   *
   * Goals evaluate in TypeScript against `resolveKpi`, not by handing the
   * instruction text to a model each night. An exception that lands on the CEO's
   * dashboard has to fire for the same reason every time.
   */
  evaluator: text('evaluator').notNull(),
  params: jsonb('params'),
  /** 'ON_REFRESH' | 'ON_CLOSE' | 'MONTHLY' */
  cadence: text('cadence').notNull().default('ON_REFRESH'),
  isActive: boolean('is_active').notNull().default(true),
  lastEvaluatedAt: timestamp('last_evaluated_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/** What a goal evaluation found. Feeds the Executive exception panel. */
export const agentFinding = pgTable(
  'agent_finding',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    goalId: uuid('goal_id').references(() => agentGoal.id, { onDelete: 'cascade' }),
    periodMonth: date('period_month'),
    divisionCode: text('division_code'),
    /** 'good' | 'warning' | 'serious' | 'critical' */
    severity: text('severity').notNull(),
    headline: text('headline').notNull(),
    detail: text('detail'),
    citations: jsonb('citations'),
    isAcknowledged: boolean('is_acknowledged').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('agent_finding_created_idx').on(t.createdAt)],
);

/** Excel/CSV staged for agent column-mapping. Committed only after a diff review. */
export const uploadFile = pgTable('upload_file', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  filename: text('filename').notNull(),
  contentType: text('content_type'),
  sizeBytes: integer('size_bytes'),
  /** Parsed sheet -> rows, before any mapping is applied. */
  parsed: jsonb('parsed'),
  /** Agent's proposed column -> field mapping, shown to the user as a diff. */
  proposedMapping: jsonb('proposed_mapping'),
  status: text('status').notNull().default('PARSED'),
  loadRunId: uuid('load_run_id').references(() => loadRun.id),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/** Monthly close narrative drafted by the agent, edited and signed by Westport. */
export const monthlyCommentary = pgTable(
  'monthly_commentary',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    periodMonth: date('period_month')
      .notNull()
      .references(() => dimPeriod.periodMonth),
    divisionCode: text('division_code'),
    draft: text('draft').notNull(),
    edited: text('edited'),
    signedBy: uuid('signed_by').references(() => users.id),
    signedAt: timestamp('signed_at', { withTimezone: true }),
    citations: jsonb('citations'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('monthly_commentary_key').on(t.periodMonth, t.divisionCode)],
);

// ---------------------------------------------------------------------------
// Audit + configuration
// ---------------------------------------------------------------------------

export const auditEvent = pgTable(
  'audit_event',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').references(() => users.id),
    action: text('action').notNull(),
    entity: text('entity'),
    entityId: text('entity_id'),
    detail: jsonb('detail'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('audit_event_created_idx').on(t.createdAt)],
);

/**
 * A view somebody built and kept.
 *
 * The dashboards answer the questions the build anticipated. A saved view is how
 * a question nobody anticipated gets a permanent home — "closed-won by lead
 * source for the Claims division, last six months" is a legitimate thing to want
 * on screen every month, and it should not require a developer.
 *
 * What is stored is a SPEC, never a result set and never a number. The figures
 * are resolved through the semantic layer every time the view is opened, so a
 * saved view cannot drift from the dashboards, cannot preserve a stale figure,
 * and cannot outlive a metric definition changing — it re-resolves or it fails
 * loudly. It is also why a view is safe to share: it carries no data, so it
 * shows each reader exactly what their own entitlements allow.
 */
export const savedView = pgTable(
  'saved_view',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    description: text('description'),
    /** A ViewSpec. Validated on write and again on read. */
    spec: jsonb('spec').notNull(),
    /** Who built it — a view is attributable like everything else here. */
    createdByUserId: uuid('created_by_user_id').references(() => users.id),
    /** True when it was the assistant that built it, on somebody's instruction. */
    createdByAgent: boolean('created_by_agent').notNull().default(false),
    /** Visible to everyone who can see the data, or only to its author. */
    isShared: boolean('is_shared').notNull().default(true),
    /** Where it appears — a dashboard slug, or null for the views page only. */
    pinnedTo: text('pinned_to'),
    sortOrder: integer('sort_order').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('saved_view_pinned_idx').on(t.pinnedTo)],
);

/**
 * Dashboards people build, and the assistant builds on request: a spec of
 * filters and widgets (lib/dashboards/custom/spec.ts), re-resolved on every
 * open through the same definitions as the built-in pages.
 */
export const customDashboard = pgTable(
  'custom_dashboard',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    description: text('description'),
    spec: jsonb('spec').notNull(),
    createdByUserId: uuid('created_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    createdByAgent: boolean('created_by_agent').notNull().default(false),
    isShared: boolean('is_shared').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('custom_dashboard_updated_idx').on(t.updatedAt)],
);

/**
 * Deal stages, as this portal actually defines them.
 *
 * Stage ids are opaque and portal-specific: ARG's "Proposal" stage has the id
 * `presentationscheduled`, and its "Compliance Review" stage is `1383067404`.
 * Code that recognised a stage by matching words against the id therefore found
 * nothing — New Proposals Sent was null for every live deal while looking
 * perfectly healthy on seeded data, where the ids happen to read like words.
 *
 * So the labels are loaded as reference data and everything downstream matches
 * on those. A portal that renames a stage keeps working; a portal that invents
 * one is described correctly rather than dropped.
 */
export const dimDealStage = pgTable('dim_deal_stage', {
  stageId: text('stage_id').primaryKey(),
  label: text('label').notNull(),
  pipelineId: text('pipeline_id').notNull(),
  pipelineLabel: text('pipeline_label').notNull(),
  displayOrder: integer('display_order').notNull().default(0),
  /** HubSpot's own closed-won / closed-lost marking for the stage. */
  isClosed: boolean('is_closed').notNull().default(false),
  isWon: boolean('is_won').notNull().default(false),
  loadRunId: uuid('load_run_id').references(() => loadRun.id),
});

/**
 * QuickBooks customers, so billing can be read account by account.
 *
 * A sub-customer (a job) carries its parent, and a customer's billing includes
 * its jobs. The email and website domains are what a HubSpot company is matched
 * on first: a shared domain is firmer evidence than a similar name.
 */
export const dimQboCustomer = pgTable('dim_qbo_customer', {
  customerId: text('customer_id').primaryKey(),
  displayName: text('display_name').notNull(),
  companyName: text('company_name'),
  fullyQualifiedName: text('fully_qualified_name'),
  parentId: text('parent_id'),
  emailDomain: text('email_domain'),
  webDomain: text('web_domain'),
  active: boolean('active').notNull().default(true),
  /**
   * The day this record was set up in QuickBooks (MetaData.CreateTime). What
   * makes a customer a new logo: "a new logo/account that is setup in
   * QuickBooks that was not there prior" — Westport, December 2026.
   */
  createdOn: date('created_on'),
  loadRunId: uuid('load_run_id').references(() => loadRun.id),
});

/**
 * QuickBooks invoices and credit memos: what each customer was billed, and when.
 *
 * `billed` is the total less sales tax — revenue, not cash — and negative for a
 * credit memo, so a customer's billing nets its credits.
 */
export const factInvoice = pgTable(
  'fact_invoice',
  {
    /** `INV:<id>` or `CM:<id>`: QuickBooks numbers each type separately. */
    invoiceKey: text('invoice_key').primaryKey(),
    kind: text('kind').notNull(),
    docNumber: text('doc_number'),
    customerId: text('customer_id').notNull(),
    customerName: text('customer_name'),
    txnDate: date('txn_date').notNull(),
    total: money('total').notNull().default('0'),
    tax: money('tax').notNull().default('0'),
    billed: money('billed').notNull().default('0'),
    balance: money('balance').notNull().default('0'),
    lastUpdated: timestamp('last_updated', { withTimezone: true }),
    loadRunId: uuid('load_run_id').references(() => loadRun.id),
  },
  (t) => [index('fact_invoice_customer_idx').on(t.customerId, t.txnDate)],
);

/**
 * Revenue by customer, month and QuickBooks class (business line), from the
 * Income by Customer report. `class_key` 'ALL' is the unfiltered company report,
 * which also holds revenue on no class.
 */
export const factCustomerRevenue = pgTable(
  'fact_customer_revenue',
  {
    periodMonth: date('period_month').notNull(),
    classKey: text('class_key').notNull(),
    className: text('class_name'),
    divisionCode: text('division_code'),
    customerId: text('customer_id').notNull(),
    customerName: text('customer_name'),
    income: money('income').notNull().default('0'),
    loadRunId: uuid('load_run_id').references(() => loadRun.id),
  },
  (t) => [
    primaryKey({ columns: [t.periodMonth, t.classKey, t.customerId], name: 'fact_customer_revenue_pk' }),
    index('fact_customer_revenue_customer_idx').on(t.customerId, t.periodMonth),
  ],
);

/**
 * Which QuickBooks customer a HubSpot company is — when a person has decided.
 *
 * Suggested matches are computed, never stored: only Westport's confirmation,
 * correction or rejection lives here. A null customer is the explicit answer
 * "this company has no QuickBooks customer".
 */
export const mapCompanyCustomer = pgTable('map_company_customer', {
  companyId: text('company_id').primaryKey(),
  qboCustomerId: text('qbo_customer_id'),
  /** The other QuickBooks customers chosen with it: one client, a record per office. */
  alsoCustomerIds: jsonb('also_customer_ids').$type<string[]>().notNull().default([]),
  decidedByUserId: uuid('decided_by_user_id').references(() => users.id),
  decidedAt: timestamp('decided_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * HubSpot's field definitions, so a field is found by the label people use.
 *
 * Custom properties carry internal names nobody types — Westport's definitions
 * say "Line of Business" and "Date Compliance Review Completed", and HubSpot
 * stores them under whatever name was generated when they were created. The
 * options are kept so a stored value can be shown as the label HubSpot shows.
 */
export const dimHubspotProperty = pgTable(
  'dim_hubspot_property',
  {
    objectType: text('object_type').notNull(),
    name: text('name').notNull(),
    label: text('label').notNull(),
    type: text('type'),
    fieldType: text('field_type'),
    groupName: text('group_name'),
    options: jsonb('options'),
    loadRunId: uuid('load_run_id').references(() => loadRun.id),
  },
  (t) => [primaryKey({ name: 'dim_hubspot_property_pk', columns: [t.objectType, t.name] })],
);

/**
 * Companies, for the two questions that cannot be answered from a deal alone:
 * which tier of customer this is, and whether the revenue QuickBooks recorded
 * belongs to the same customer HubSpot booked.
 */
export const factCompany = pgTable('fact_company', {
  companyId: text('company_id').primaryKey(),
  name: text('name'),
  /** HubSpot's Ideal Customer Profile Tier — Tier 1 / 2 / 3. */
  icpTier: text('icp_tier'),
  domain: text('domain'),
  /** The company's owner in HubSpot — an account can be somebody's with no deal on it. */
  ownerId: text('owner_id'),
  ownerName: text('owner_name'),
  divisionCode: text('division_code').references(() => dimDivision.divisionCode),
  loadRunId: uuid('load_run_id').references(() => loadRun.id),
});

/**
 * How far each source has been read.
 *
 * Without this, every pull re-fetched every record a source had ever held —
 * sixty-four thousand contacts on a portal where a hundred had changed. Nothing
 * was duplicated, because conform upserts by id, but the work was almost
 * entirely redundant and a refresh took long enough that people stopped running
 * it. A sync that is too slow to run is a sync that does not happen.
 *
 * The watermark is the newest modification timestamp this system has SUCCESSFULLY
 * conformed for an entity. The next pull asks the source for everything modified
 * after it. It advances only when an entity finishes: a run that stops halfway
 * leaves the watermark where it was, so the records it did not reach are fetched
 * again next time rather than being skipped forever. Re-fetching a record costs
 * a second; missing one silently is a wrong figure nobody goes looking for.
 */
export const syncState = pgTable(
  'sync_state',
  {
    sourceSystem: sourceSystem('source_system').notNull(),
    entity: text('entity').notNull(),
    /** Newest source-side modification time fully processed. Null = never synced. */
    watermark: timestamp('watermark', { withTimezone: true }),
    lastSyncedAt: timestamp('last_synced_at', { withTimezone: true }),
    /** Records read on the last completed pass, for the "nothing changed" message. */
    lastRecordCount: integer('last_record_count').notNull().default(0),
    /**
     * The set of fields the last completed pass asked for. A different set
     * means records not modified since were read without the new fields, so
     * the watermark no longer covers them and the next pass starts over.
     */
    fieldsVersion: text('fields_version'),
  },
  (t) => [primaryKey({ columns: [t.sourceSystem, t.entity] })],
);

/**
 * What each piece of source data looked like the last time it was imported.
 *
 * One row per QuickBooks month of a report, per Sheets tab, per reference list.
 * A pull compares what it fetched against this fingerprint and imports only what
 * is new or different — so pressing Pull, or the nightly refresh, does not
 * re-import a year of unchanged books every time, and the log can say exactly
 * which months were new, which changed and which were left alone.
 */
export const syncFingerprint = pgTable(
  'sync_fingerprint',
  {
    sourceSystem: text('source_system').notNull(),
    entity: text('entity').notNull(),
    /** A month (YYYY-MM-01) for a monthly report; 'all' for a whole list or tab. */
    scope: text('scope').notNull(),
    contentHash: text('content_hash').notNull(),
    /** Last time the source was fetched and compared. */
    checkedAt: timestamp('checked_at', { withTimezone: true }).notNull().defaultNow(),
    /** Last time the content was different and was imported. */
    changedAt: timestamp('changed_at', { withTimezone: true }).notNull().defaultNow(),
    loadRunId: uuid('load_run_id').references(() => loadRun.id),
  },
  (t) => [primaryKey({ columns: [t.sourceSystem, t.entity, t.scope] })],
);

/**
 * What each QuickBooks class means.
 *
 * Class is how ARG separates divisions in QuickBooks, and the mapping used to
 * live only in seeded arrays on dim_division — so a class the seed had never
 * heard of could not be mapped at all. Conform refuses a month containing one,
 * which is right: loading it against the wrong division, or dropping it, moves
 * revenue between two divisional P&Ls invisibly. But with nowhere to record the
 * decision, "refuses" meant "nothing ever loads", and the first real QuickBooks
 * pull wrote zero rows.
 *
 * Three states, and the third is the one that was missing:
 *
 *   UNMAPPED  Nobody has said what this is. A month containing it is refused.
 *             This is the safe default and it is deliberately obstructive.
 *   MAPPED    It belongs to a division. Its figures load against that division.
 *   EXCLUDED  It is deliberately not a division — an allocation bucket, an
 *             unclassified catch-all, a class kept for a purpose that is not
 *             divisional reporting. Its figures are left out, the month loads,
 *             and every affected view says so rather than quietly under-reporting.
 *
 * A decision is recorded with who made it and when, because it changes what the
 * divisional P&Ls say and is exactly the kind of thing an auditor asks about.
 */
export const dimClassMap = pgTable('dim_class_map', {
  /** Normalised class id or name — whichever the report column carries. */
  classKey: text('class_key').primaryKey(),
  classId: text('class_id'),
  className: text('class_name').notNull(),
  divisionCode: text('division_code').references(() => dimDivision.divisionCode),
  decision: text('decision').notNull().default('UNMAPPED'),
  decidedByUserId: uuid('decided_by_user_id').references(() => users.id),
  decidedAt: timestamp('decided_at', { withTimezone: true }),
  firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Open items that are Westport decisions, not developer guesses (§14.3). They
 * live as data and are visible in the admin area rather than silently assumed.
 * e.g. BALANCE_SHEET_CLASSED, HUBSPOT_DIVISION_ATTRIBUTION.
 */
export const appConfig = pgTable('app_config', {
  key: text('key').primaryKey(),
  value: text('value'),
  description: text('description'),
  /** When false the dependent surfaces render "pending definition". */
  isConfirmed: boolean('is_confirmed').notNull().default(false),
  updatedBy: uuid('updated_by').references(() => users.id),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

// ---------------------------------------------------------------------------
// Source credentials
// ---------------------------------------------------------------------------

/**
 * Credentials for a source system, one row per source.
 *
 * `secret` is ciphertext (see lib/crypto/secrets.ts), never a token. Everything
 * else is deliberately readable: an operator has to be able to see which
 * QuickBooks company is linked and when the token expires without decrypting
 * anything, or nobody will trust the connection state shown on screen.
 */
export const connectorCredential = pgTable('connector_credential', {
  sourceSystem: text('source_system').primaryKey(),
  /** 'CONNECTED' | 'EXPIRED' | 'ERROR' */
  status: text('status').notNull().default('CONNECTED'),
  /** 'OAUTH' | 'TOKEN' | 'SERVICE_ACCOUNT' */
  authMethod: text('auth_method').notNull(),
  secret: text('secret').notNull(),
  /** Human-readable target, e.g. the QuickBooks company name. */
  accountLabel: text('account_label'),
  /** Provider-side identifier — QBO realm id, HubSpot portal id, sheet id. */
  accountId: text('account_id'),
  scopes: text('scopes'),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  lastRefreshedAt: timestamp('last_refreshed_at', { withTimezone: true }),
  lastError: text('last_error'),
  connectedByUserId: uuid('connected_by_user_id').references(() => users.id),
  connectedAt: timestamp('connected_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/** Single-use CSRF state for the OAuth round trip. Deleted on use. */
export const oauthState = pgTable(
  'oauth_state',
  {
    state: text('state').primaryKey(),
    sourceSystem: text('source_system').notNull(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    redirectTo: text('redirect_to'),
    codeVerifier: text('code_verifier'),
    /**
     * Set when the flow is brokered by Composio. The connection is created
     * before the user leaves, so this is known up front — and taking it from
     * here rather than from the callback's query string is what stops a crafted
     * callback from binding the dashboard to another company's books.
     */
    composioConnectedAccountId: text('composio_connected_account_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (t) => [index('oauth_state_expiry_idx').on(t.expiresAt)],
);

// ---------------------------------------------------------------------------
// SharePoint — only the files and folders Westport registers
// ---------------------------------------------------------------------------

export const sharepointSource = pgTable('sharepoint_source', {
  id: uuid('id').primaryKey().defaultRandom(),
  url: text('url').notNull(),
  label: text('label'),
  /** budget | forecast | tenx | reference */
  purpose: text('purpose').notNull().default('reference'),
  /** file | folder, once resolved. */
  kind: text('kind'),
  name: text('name'),
  driveId: text('drive_id'),
  itemId: text('item_id'),
  addedBy: uuid('added_by').references(() => users.id),
  addedAt: timestamp('added_at', { withTimezone: true }).notNull().defaultNow(),
  lastReadAt: timestamp('last_read_at', { withTimezone: true }),
  lastError: text('last_error'),
});

export const sharepointDocument = pgTable(
  'sharepoint_document',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    sourceId: uuid('source_id')
      .notNull()
      .references(() => sharepointSource.id, { onDelete: 'cascade' }),
    driveId: text('drive_id').notNull(),
    itemId: text('item_id').notNull(),
    name: text('name').notNull(),
    path: text('path'),
    size: bigint('size', { mode: 'number' }),
    modifiedAt: timestamp('modified_at', { withTimezone: true }),
    webUrl: text('web_url'),
    etag: text('etag'),
    /** One line: what the file holds. */
    summary: text('summary'),
    /** { kind: 'table', rows } or { kind: 'text', text } — what the assistant reads. */
    preview: jsonb('preview'),
    /** Modified in SharePoint since it was last read. */
    changed: boolean('changed').notNull().default(false),
    readAt: timestamp('read_at', { withTimezone: true }),
  },
  (t) => [unique('sharepoint_document_item_uq').on(t.sourceId, t.driveId, t.itemId)],
);
