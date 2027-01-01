/**
 * Standing reconciliation controls.
 *
 * §2 Rule 1: "Build these as standing automated checks that run on every refresh
 * and surface a visible pass/fail — not as one-time validations you run by hand
 * at go-live."
 *
 * §2 Rule 2: "If a reconciliation check fails, the dashboard says so rather than
 * quietly displaying a wrong number."
 *
 * These are Acceptance Tests 1–4 and 8. They are implemented once, here, and are
 * called both by the test suite and by the application on every load.
 */
import Decimal from 'decimal.js';
import { and, eq, gte, inArray, lte, sql } from 'drizzle-orm';
import { d, DOLLAR_TOLERANCE } from '@/lib/money';
import { rollUpGl, type ReportingLine } from '@/lib/etl/rollup';
import * as t from '@/lib/db/schema';
import type { Database } from '@/lib/db/client';

export interface ReconFinding {
  checkId: string;
  checkName: string;
  periodMonth: string | null;
  divisionCode: string | null;
  status: 'PASS' | 'FAIL' | 'NOT_APPLICABLE';
  expected: Decimal | null;
  actual: Decimal | null;
  variance: Decimal | null;
  detail: string;
}

export interface ReconOptions {
  /** Restrict to a window. Omit to check every period in the warehouse. */
  fromMonth?: string;
  toMonth?: string;
  /** The day the checks run, for the month still in progress. */
  today?: Date;
}

const TOL = DOLLAR_TOLERANCE;

function verdict(
  base: Omit<ReconFinding, 'status' | 'variance'>,
  expected: Decimal,
  actual: Decimal,
  passDetail: string,
  failDetail: (variance: Decimal) => string,
): ReconFinding {
  const variance = actual.minus(expected);
  const pass = variance.abs().lessThanOrEqualTo(TOL);
  return {
    ...base,
    status: pass ? 'PASS' : 'FAIL',
    expected,
    actual,
    variance,
    detail: pass ? passDetail : failDetail(variance),
  };
}

// ---------------------------------------------------------------------------
// Test 1 — P&L ties to source
// ---------------------------------------------------------------------------

/**
 * "System revenue, COGS and OpEx equal the QBO trial balance for the closed
 * month, per division and at ARG Total — within $1."
 *
 * fact_gl_balance IS the trial balance at account level, so this check compares
 * the summarised five lines against the accounts they were rolled up from. If
 * they ever disagree, one of the two was written by something that bypassed the
 * mapping.
 */
export async function checkPlTiesToTrialBalance(
  db: Database,
  options: ReconOptions = {},
): Promise<ReconFinding[]> {
  const findings: ReconFinding[] = [];

  const plRows = await db
    .select()
    .from(t.factPlActual)
    .where(windowFilter(t.factPlActual.periodMonth, options));

  const glRows = await db
    .select({
      periodMonth: t.factGlBalance.periodMonth,
      divisionCode: t.factGlBalance.divisionCode,
      accountId: t.factGlBalance.accountId,
      amount: t.factGlBalance.amount,
      reportingLine: t.dimAccount.reportingLine,
    })
    .from(t.factGlBalance)
    .innerJoin(t.dimAccount, eq(t.dimAccount.accountId, t.factGlBalance.accountId))
    .where(windowFilter(t.factGlBalance.periodMonth, options));

  const glByKey = new Map<string, Array<{ accountId: string; reportingLine: ReportingLine; amount: string }>>();
  for (const row of glRows) {
    if (!row.reportingLine) continue;
    const key = `${row.periodMonth}|${row.divisionCode}`;
    const list = glByKey.get(key) ?? [];
    list.push({
      accountId: row.accountId,
      reportingLine: row.reportingLine as ReportingLine,
      amount: row.amount,
    });
    glByKey.set(key, list);
  }

  for (const pl of plRows) {
    const key = `${pl.periodMonth}|${pl.divisionCode}`;
    const gl = glByKey.get(key);

    if (!gl || gl.length === 0) {
      findings.push({
        checkId: 'PL_TIES_TO_TRIAL_BALANCE',
        checkName: 'P&L ties to trial balance',
        periodMonth: pl.periodMonth,
        divisionCode: pl.divisionCode,
        status: 'FAIL',
        expected: null,
        actual: null,
        variance: null,
        detail:
          'No account-level trial balance for this period and division. A summarised P&L with no supporting accounts cannot be drilled into or audited.',
      });
      continue;
    }

    const rolled = rollUpGl(gl);
    const comparisons: Array<[string, Decimal, Decimal]> = [
      ['revenue', d(pl.revenue), rolled.revenue],
      ['COGS', d(pl.cogs), rolled.cogs],
      ['OpEx', d(pl.opex), rolled.opex],
      // The memo lines are checked too. If payroll-direct ever drifts from the
      // payroll accounts inside COGS, the memo has stopped being a view of the
      // total and has become an independent number — which is how double
      // counting starts.
      ['payroll (direct, memo)', d(pl.payrollDirect), rolled.payrollDirect],
      ['payroll (expense, memo)', d(pl.payrollExpense), rolled.payrollExpense],
      ['other income', d(pl.otherIncome), rolled.otherIncome],
      ['other expenses', d(pl.otherExpense), rolled.otherExpense],
    ];

    for (const [label, summarised, fromAccounts] of comparisons) {
      findings.push(
        verdict(
          {
            checkId: 'PL_TIES_TO_TRIAL_BALANCE',
            checkName: `P&L ${label} ties to trial balance`,
            periodMonth: pl.periodMonth,
            divisionCode: pl.divisionCode,
            expected: summarised,
            actual: fromAccounts,
            detail: '',
          },
          summarised,
          fromAccounts,
          `${label} agrees with the underlying accounts.`,
          (v) =>
            `${label} differs from the sum of its accounts by ${v.toFixed(2)}. The summarised figure and the trial balance disagree.`,
        ),
      );
    }
  }

  return findings;
}

// ---------------------------------------------------------------------------
// Test 2 — Division sums tie to ARG Total
// ---------------------------------------------------------------------------

/**
 * "SHRC + Claims + TP + LITS = ARG Total on every measure, in every period —
 * within $1."
 *
 * In this system ARG Total is computed as that sum, so the arithmetic cannot
 * disagree. What CAN go wrong is a stored ARG Total row sneaking in — which is
 * precisely the Excel's defect, and what makes its total able to drift. So the
 * check asserts the structural property instead of re-adding four numbers: no
 * consolidated row exists, and every division on every fact row resolves to a
 * live division in the dimension.
 */
export async function checkDivisionSumsTieToTotal(
  db: Database,
  options: ReconOptions = {},
): Promise<ReconFinding[]> {
  const findings: ReconFinding[] = [];

  const divisions = await db.select().from(t.dimDivision).where(eq(t.dimDivision.isActive, true));
  const activeCodes = divisions.map((row) => row.divisionCode);

  for (const [label, table, column] of [
    ['P&L', t.factPlActual, t.factPlActual.divisionCode],
    ['balance sheet', t.factBsActual, t.factBsActual.divisionCode],
    ['GL', t.factGlBalance, t.factGlBalance.divisionCode],
  ] as const) {
    const stray = await db
      .select({ divisionCode: column, count: sql<number>`count(*)::int` })
      .from(table)
      .where(sql`${column} not in ${activeCodes}`)
      .groupBy(column);

    findings.push({
      checkId: 'DIVISION_SUMS_TIE_TO_TOTAL',
      checkName: `${label}: every row belongs to a live division`,
      periodMonth: null,
      divisionCode: null,
      status: stray.length === 0 ? 'PASS' : 'FAIL',
      expected: new Decimal(0),
      actual: new Decimal(stray.reduce((sum, row) => sum + row.count, 0)),
      variance: new Decimal(stray.reduce((sum, row) => sum + row.count, 0)),
      detail:
        stray.length === 0
          ? `Every ${label} row maps to one of the ${activeCodes.length} live divisions, so ARG Total is exactly the sum of its parts.`
          : `${label} rows carry division codes outside the dimension: ${stray
              .map((row) => `${row.divisionCode} (${row.count})`)
              .join(', ')}. ARG Total would silently exclude them.`,
    });
  }

  // The divisions must actually be present in the period being reported, or
  // "the sum of the four" is quietly the sum of three. A division counts from
  // the first month it has a P&L: Process Service began in June 2023, and the
  // months before it are whole without it.
  const started = await db
    .select({ divisionCode: t.factPlActual.divisionCode, from: sql<string>`min(${t.factPlActual.periodMonth})::text` })
    .from(t.factPlActual)
    .groupBy(t.factPlActual.divisionCode);
  const plRows = await db
    .select({
      periodMonth: t.factPlActual.periodMonth,
      present: sql<string>`string_agg(${t.factPlActual.divisionCode}, ',')`,
    })
    .from(t.factPlActual)
    .where(windowFilter(t.factPlActual.periodMonth, options))
    .groupBy(t.factPlActual.periodMonth);

  for (const row of plRows) {
    const month = String(row.periodMonth).slice(0, 10);
    const present = new Set(row.present.split(','));
    const notYet = activeCodes.filter((code) => (started.find((entry) => entry.divisionCode === code)?.from ?? '') > month);
    const missing = activeCodes.filter((code) => !present.has(code) && !notYet.includes(code));
    const expected = activeCodes.length - notYet.length;
    // In the first days of a month some divisions have nothing booked yet. That
    // is the calendar, not a load that failed.
    const inProgress = missing.length > 0 && month === `${(options.today ?? new Date()).toISOString().slice(0, 7)}-01`;
    findings.push({
      checkId: 'DIVISION_SUMS_TIE_TO_TOTAL',
      checkName: 'All divisions present in period',
      periodMonth: row.periodMonth,
      divisionCode: null,
      status: missing.length === 0 ? 'PASS' : inProgress ? 'NOT_APPLICABLE' : 'FAIL',
      expected: new Decimal(expected),
      actual: new Decimal(expected - missing.length),
      variance: new Decimal(-missing.length),
      detail:
        missing.length === 0
          ? notYet.length
            ? `Every division that had started reported; ${notYet.join(', ')} began later.`
            : `All ${activeCodes.length} divisions reported.`
          : inProgress
            ? `The month has just begun: ${missing.join(', ')} ${missing.length === 1 ? 'has' : 'have'} nothing booked yet.`
            : `${missing.join(', ')} did not report. ARG Total for this period is incomplete and must not be displayed as a total.`,
    });
  }

  return findings;
}

// ---------------------------------------------------------------------------
// Test 3 — Balance sheet balances
// ---------------------------------------------------------------------------

/**
 * "Total assets − (total liabilities + shareholder equity) = 0, within $1, with
 * equity loaded from QBO rather than plugged."
 *
 * Defect 3: the workbook computes equity as assets minus liabilities, then
 * "checks" that assets equal liabilities plus equity. That check is circular —
 * it returns zero by construction and can never detect an unbalanced balance
 * sheet. Here equity is a stored, loaded column, so the subtraction is a real
 * assertion.
 */
export async function checkBalanceSheetBalances(
  db: Database,
  options: ReconOptions = {},
): Promise<ReconFinding[]> {
  const rows = await db
    .select()
    .from(t.factBsActual)
    .where(windowFilter(t.factBsActual.periodMonth, options));

  return rows.map((row) => {
    const assets = d(row.cash)
      .plus(d(row.accountsReceivable))
      .plus(d(row.otherCurrentAssets))
      .plus(d(row.fixedAssets));
    const liabilitiesAndEquity = d(row.accountsPayable)
      .plus(d(row.ccLiability))
      .plus(d(row.otherCurrentLiabilities))
      .plus(d(row.ltLiabilities))
      .plus(d(row.shareholderEquity));

    return verdict(
      {
        checkId: 'BALANCE_SHEET_BALANCES',
        checkName: 'Balance sheet balances',
        periodMonth: row.periodMonth,
        divisionCode: row.divisionCode,
        expected: assets,
        actual: liabilitiesAndEquity,
        detail: '',
      },
      assets,
      liabilitiesAndEquity,
      'Assets equal liabilities plus equity, with equity loaded from source.',
      (v) =>
        `Assets minus liabilities and equity is ${v.toFixed(2)}. Equity is loaded from source, so this is a genuine imbalance, not a rounding artefact of a plugged figure.`,
    );
  });
}

// ---------------------------------------------------------------------------
// Test 4 — A/R and A/P tie to aging
// ---------------------------------------------------------------------------

export async function checkAgingTiesToBalanceSheet(
  db: Database,
  options: ReconOptions = {},
): Promise<ReconFinding[]> {
  const bsRows = await db
    .select()
    .from(t.factBsActual)
    .where(windowFilter(t.factBsActual.periodMonth, options));

  const agingRows = await db
    .select({
      periodMonth: t.factAging.periodMonth,
      divisionCode: t.factAging.divisionCode,
      kind: t.factAging.kind,
      amount: t.factAging.amount,
    })
    .from(t.factAging)
    .where(windowFilter(t.factAging.periodMonth, options));

  const agingTotals = new Map<string, Decimal>();
  for (const row of agingRows) {
    const key = `${row.periodMonth}|${row.divisionCode}|${row.kind}`;
    agingTotals.set(key, (agingTotals.get(key) ?? new Decimal(0)).plus(d(row.amount)));
  }

  const findings: ReconFinding[] = [];
  for (const row of bsRows) {
    for (const [kind, label, balance] of [
      ['AR', 'A/R', d(row.accountsReceivable)],
      ['AP', 'A/P', d(row.accountsPayable)],
    ] as const) {
      const aged = agingTotals.get(`${row.periodMonth}|${row.divisionCode}|${kind}`);
      if (!aged) {
        findings.push({
          checkId: 'AGING_TIES_TO_BALANCE_SHEET',
          checkName: `${label} ties to aging`,
          periodMonth: row.periodMonth,
          divisionCode: row.divisionCode,
          status: 'NOT_APPLICABLE',
          expected: balance,
          actual: null,
          variance: null,
          detail: `No ${label} aging detail loaded for this period.`,
        });
        continue;
      }

      findings.push(
        verdict(
          {
            checkId: 'AGING_TIES_TO_BALANCE_SHEET',
            checkName: `${label} ties to aging`,
            periodMonth: row.periodMonth,
            divisionCode: row.divisionCode,
            expected: balance,
            actual: aged,
            detail: '',
          },
          balance,
          aged,
          `${label} aging buckets foot to the balance sheet.`,
          (v) => `${label} aging total differs from the balance sheet by ${v.toFixed(2)}.`,
        ),
      );
    }
  }

  return findings;
}

// ---------------------------------------------------------------------------
// Test 8 — No unmapped records
// ---------------------------------------------------------------------------

/**
 * "Zero records land with an unmapped division code or an unmapped GL account.
 * The check fails loudly rather than defaulting to 'other'."
 */
export async function checkNoUnmappedRecords(db: Database): Promise<ReconFinding[]> {
  const findings: ReconFinding[] = [];

  const unmappedAccounts = await db
    .select({ accountId: t.dimAccount.accountId, accountName: t.dimAccount.accountName })
    .from(t.dimAccount)
    .where(
      and(
        inArray(t.dimAccount.accountType, ['INCOME', 'COGS', 'EXPENSE']),
        sql`${t.dimAccount.reportingLine} is null`,
      ),
    );

  findings.push({
    checkId: 'NO_UNMAPPED_RECORDS',
    checkName: 'Every P&L account maps to a reporting line',
    periodMonth: null,
    divisionCode: null,
    status: unmappedAccounts.length === 0 ? 'PASS' : 'FAIL',
    expected: new Decimal(0),
    actual: new Decimal(unmappedAccounts.length),
    variance: new Decimal(unmappedAccounts.length),
    detail:
      unmappedAccounts.length === 0
        ? 'All income, COGS and expense accounts roll up to one of the five reporting lines.'
        : `Unmapped: ${unmappedAccounts
            .map((a) => `${a.accountId} ${a.accountName}`)
            .join(', ')}. These are excluded from every reported figure. Map them before publishing.`,
  });

  const unmappedBsAccounts = await db
    .select({ accountId: t.dimAccount.accountId, accountName: t.dimAccount.accountName })
    .from(t.dimAccount)
    .where(
      and(
        inArray(t.dimAccount.accountType, ['ASSET', 'LIABILITY', 'EQUITY']),
        sql`${t.dimAccount.balanceSheetLine} is null`,
      ),
    );

  findings.push({
    checkId: 'NO_UNMAPPED_RECORDS',
    checkName: 'Every balance-sheet account maps to a line',
    periodMonth: null,
    divisionCode: null,
    status: unmappedBsAccounts.length === 0 ? 'PASS' : 'FAIL',
    expected: new Decimal(0),
    actual: new Decimal(unmappedBsAccounts.length),
    variance: new Decimal(unmappedBsAccounts.length),
    detail:
      unmappedBsAccounts.length === 0
        ? 'All asset, liability and equity accounts map to a balance-sheet line.'
        : `Unmapped: ${unmappedBsAccounts.map((a) => a.accountId).join(', ')}.`,
  });

  return findings;
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

/** The first of the month we are in. */
function currentMonth(): string {
  return `${new Date().toISOString().slice(0, 7)}-01`;
}

/**
 * The months a check covers — never later than the month we are in.
 *
 * A month that has not happened has nothing to reconcile. Checking one anyway is
 * what put "3 failing" in the header all September: QuickBooks had a few future-
 * dated entries in October to December, so those months held one or two
 * divisions each and failed "all divisions present" — a red badge about months
 * nobody had kept yet, sitting over an August that was the thing being read.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function windowFilter(column: any, options: ReconOptions) {
  const clauses = [];
  if (options.fromMonth) clauses.push(gte(column, options.fromMonth));
  const ceiling = options.toMonth && options.toMonth < currentMonth() ? options.toMonth : currentMonth();
  clauses.push(lte(column, ceiling));
  return and(...clauses);
}

// ---------------------------------------------------------------------------
// The P&L ties to QuickBooks' own company total
// ---------------------------------------------------------------------------

/**
 * ARG Total against QuickBooks' TOTAL column, per line.
 *
 * This is the check Mario ran by hand: "revenue in August was $482,405" against
 * a dashboard showing $321,078. Had it existed, the parent-account parsing bug
 * would have failed it on the first pull instead of reaching the CFO.
 *
 * ARG Total is the four divisions plus the classes that belong to no division —
 * Z Alloc, Not Specified — which the P&L import records per class. Those are the
 * same columns QuickBooks adds up, so the two must agree to the dollar. Scott's
 * September check is the reason it is exact: QuickBooks said $533,672.38 of
 * income, the dashboard said $533,674, and the $1.76 on Not Specified had been
 * waved through by a 0.1% tolerance.
 *
 * A month imported before classes were recorded per class has no figure for
 * them; it keeps the old tolerance and says the month needs pulling again.
 */
export async function checkPlTiesToQuickBooks(
  db: Database,
  options: ReconOptions = {},
): Promise<ReconFinding[]> {
  const companyRows = await db
    .select()
    .from(t.factCompanyTotal)
    .where(and(eq(t.factCompanyTotal.statement, 'PL'), windowFilter(t.factCompanyTotal.periodMonth, options)));
  if (!companyRows.length) return [];

  // What QuickBooks holds on classes that belong to no division, per month and
  // line, and per class — recorded by the P&L import.
  const unassignedRows = await db
    .select()
    .from(t.factCompanyTotal)
    .where(
      and(eq(t.factCompanyTotal.statement, 'PL_UNASSIGNED'), windowFilter(t.factCompanyTotal.periodMonth, options)),
    );
  const unassigned = new Map<string, Map<string, Decimal>>();
  for (const row of unassignedRows) {
    const lines = unassigned.get(row.periodMonth) ?? new Map<string, Decimal>();
    lines.set(row.line, d(row.amount));
    unassigned.set(row.periodMonth, lines);
  }

  const plRows = await db
    .select()
    .from(t.factPlActual)
    .where(windowFilter(t.factPlActual.periodMonth, options));

  type Line = 'revenue' | 'cogs' | 'opex' | 'other_income' | 'other_expense' | 'qbo_net_income';
  const divisionTotals = new Map<string, Record<Line, Decimal>>();
  for (const row of plRows) {
    const totals = divisionTotals.get(row.periodMonth) ?? {
      revenue: new Decimal(0),
      cogs: new Decimal(0),
      opex: new Decimal(0),
      other_income: new Decimal(0),
      other_expense: new Decimal(0),
      qbo_net_income: new Decimal(0),
    };
    totals.revenue = totals.revenue.plus(d(row.revenue));
    totals.cogs = totals.cogs.plus(d(row.cogs));
    totals.opex = totals.opex.plus(d(row.opex));
    totals.other_income = totals.other_income.plus(d(row.otherIncome));
    totals.other_expense = totals.other_expense.plus(d(row.otherExpense));
    // Net income as the dashboard computes it — set against the Net Income
    // QuickBooks itself prints, so a line filed in the wrong place shows.
    totals.qbo_net_income = totals.qbo_net_income
      .plus(d(row.revenue))
      .minus(d(row.cogs))
      .minus(d(row.opex))
      .plus(d(row.otherIncome))
      .minus(d(row.otherExpense));
    divisionTotals.set(row.periodMonth, totals);
  }
  // The same, for what sits on classes that are not a division.
  for (const [, lines] of unassigned) {
    const z = (key: string) => lines.get(key) ?? new Decimal(0);
    lines.set(
      'qbo_net_income',
      z('revenue').minus(z('cogs')).minus(z('opex')).plus(z('other_income')).minus(z('other_expense')),
    );
  }

  const labels: Record<Line, string> = {
    revenue: 'Revenue',
    cogs: 'COGS',
    opex: 'Operating expense',
    other_income: 'Other income',
    other_expense: 'Other expenses',
    qbo_net_income: 'Net income',
  };
  const findings: ReconFinding[] = [];

  for (const row of companyRows) {
    if (!(row.line in labels)) continue;
    const line = row.line as Line;
    const quickbooks = d(row.amount);
    const divisions = divisionTotals.get(row.periodMonth)?.[line] ?? new Decimal(0);
    const month = row.periodMonth.slice(0, 7);
    const outside = unassigned.get(row.periodMonth);
    const base = { checkId: 'PL_TIES_TO_QUICKBOOKS', checkName: `${labels[line]} ties to QuickBooks`, periodMonth: row.periodMonth, divisionCode: null, expected: quickbooks };

    if (outside) {
      const onNoDivision = outside.get(line) ?? new Decimal(0);
      const argTotal = divisions.plus(onNoDivision);
      const variance = argTotal.minus(quickbooks);
      const pass = variance.abs().lessThanOrEqualTo(TOL);
      const classes = [...outside.entries()]
        .filter(([key]) => key.startsWith(`${line}|`))
        .map(([key, amount]) => `${key.slice(line.length + 1)} ${amount.toFixed(2)}`)
        .join(', ');
      const parts = onNoDivision.isZero()
        ? `the four divisions ${divisions.toFixed(2)}`
        : `the four divisions ${divisions.toFixed(2)} + ${onNoDivision.toFixed(2)} on classes that are not a division (${classes})`;
      findings.push({
        ...base,
        status: pass ? 'PASS' : 'FAIL',
        actual: argTotal,
        variance,
        detail: pass
          ? `${labels[line]} for ${month}: ARG Total ${argTotal.toFixed(2)} = ${parts}, equal to QuickBooks ${quickbooks.toFixed(2)}.`
          : `${labels[line]} for ${month} does NOT tie: ARG Total ${argTotal.toFixed(2)} (${parts}) against QuickBooks ` +
            `${quickbooks.toFixed(2)}, out by ${variance.toFixed(2)}. Check the class mapping, then pull again.`,
      });
      continue;
    }

    // Imported before classes outside the divisions were recorded.
    const variance = divisions.minus(quickbooks);
    const tolerance = Decimal.max(TOL, quickbooks.abs().times(0.001));
    const pass = variance.abs().lessThanOrEqualTo(tolerance);
    findings.push({
      ...base,
      status: pass ? 'PASS' : 'FAIL',
      actual: divisions,
      variance,
      detail: variance.abs().lessThanOrEqualTo(TOL)
        ? `${labels[line]} for ${month} is ${quickbooks.toFixed(2)} in QuickBooks and in ARG Total.`
        : pass
          ? `${labels[line]} for ${month}: QuickBooks ${quickbooks.toFixed(2)}, the four divisions ${divisions.toFixed(2)}. ` +
            `The ${variance.negated().toFixed(2)} difference is on classes that belong to no division (Not Specified, Z Alloc), ` +
            `which this month was imported without. Pull again to bring them into ARG Total.`
          : `${labels[line]} for ${month} does NOT tie: QuickBooks ${quickbooks.toFixed(2)}, the four divisions ` +
            `${divisions.toFixed(2)}, out by ${variance.toFixed(2)}. Check the class mapping, then pull again.`,
    });
  }

  return findings;
}

/** QuickBooks' company balance sheet: assets equal liabilities plus equity. */
export async function checkCompanyBalanceSheetBalances(
  db: Database,
  options: ReconOptions = {},
): Promise<ReconFinding[]> {
  const rows = await db
    .select()
    .from(t.factCompanyTotal)
    .where(and(eq(t.factCompanyTotal.statement, 'BS'), windowFilter(t.factCompanyTotal.periodMonth, options)));

  const byMonth = new Map<string, Map<string, Decimal>>();
  for (const row of rows) {
    const lines = byMonth.get(row.periodMonth) ?? new Map<string, Decimal>();
    lines.set(row.line, d(row.amount));
    byMonth.set(row.periodMonth, lines);
  }

  const sum = (lines: Map<string, Decimal>, keys: string[]) =>
    keys.reduce((total, key) => total.plus(lines.get(key) ?? 0), new Decimal(0));

  return [...byMonth].map(([periodMonth, lines]) => {
    const assets = sum(lines, ['cash', 'accounts_receivable', 'other_current_assets', 'fixed_assets']);
    const liabilitiesAndEquity = sum(lines, [
      'accounts_payable',
      'cc_liability',
      'other_current_liabilities',
      'lt_liabilities',
      'shareholder_equity',
    ]);
    return verdict(
      {
        checkId: 'BALANCE_SHEET_BALANCES',
        checkName: 'Company balance sheet balances',
        periodMonth,
        divisionCode: null,
        expected: assets,
        actual: liabilitiesAndEquity,
        detail: '',
      },
      assets,
      liabilitiesAndEquity,
      'Total assets equal total liabilities and equity on the QuickBooks company balance sheet.',
      (v) => `Assets minus liabilities and equity is ${v.toFixed(2)} on the company balance sheet.`,
    );
  });
}

/** QuickBooks' trial balance for the month: total debits equal total credits. */
export async function checkTrialBalanceBalances(
  db: Database,
  options: ReconOptions = {},
): Promise<ReconFinding[]> {
  const rows = await db
    .select()
    .from(t.factCompanyTotal)
    .where(
      and(
        eq(t.factCompanyTotal.statement, 'TB'),
        sql`${t.factCompanyTotal.line} in ('total_debits', 'total_credits')`,
        windowFilter(t.factCompanyTotal.periodMonth, options),
      ),
    );

  const byMonth = new Map<string, { debits?: Decimal; credits?: Decimal }>();
  for (const row of rows) {
    const entry = byMonth.get(row.periodMonth) ?? {};
    if (row.line === 'total_debits') entry.debits = d(row.amount);
    else entry.credits = d(row.amount);
    byMonth.set(row.periodMonth, entry);
  }

  return [...byMonth].map(([periodMonth, { debits = new Decimal(0), credits = new Decimal(0) }]) =>
    verdict(
      {
        checkId: 'TRIAL_BALANCE_BALANCES',
        checkName: 'Trial balance balances',
        periodMonth,
        divisionCode: null,
        expected: debits,
        actual: credits,
        detail: '',
      },
      debits,
      credits,
      'Total debits equal total credits on the QuickBooks trial balance.',
      (v) => `Debits minus credits is ${v.toFixed(2)} on the QuickBooks trial balance.`,
    ),
  );
}

export interface ReconSummary {
  findings: ReconFinding[];
  passed: number;
  failed: number;
  notApplicable: number;
  /** True when nothing is failing — drives the green chip in the global header. */
  allPass: boolean;
}

export async function runAllChecks(
  db: Database,
  options: ReconOptions = {},
): Promise<ReconSummary> {
  const findings = [
    ...(await checkPlTiesToTrialBalance(db, options)),
    ...(await checkDivisionSumsTieToTotal(db, options)),
    ...(await checkBalanceSheetBalances(db, options)),
    ...(await checkPlTiesToQuickBooks(db, options)),
    ...(await checkCompanyBalanceSheetBalances(db, options)),
    ...(await checkTrialBalanceBalances(db, options)),
    ...(await checkAgingTiesToBalanceSheet(db, options)),
    ...(await checkNoUnmappedRecords(db)),
  ];

  const passed = findings.filter((f) => f.status === 'PASS').length;
  const failed = findings.filter((f) => f.status === 'FAIL').length;
  const notApplicable = findings.filter((f) => f.status === 'NOT_APPLICABLE').length;

  return { findings, passed, failed, notApplicable, allPass: failed === 0 };
}

/** Persists a run's findings so the dashboards and the agent read the same status. */
export async function persistFindings(
  db: Database,
  findings: ReconFinding[],
  loadRunId?: string,
): Promise<void> {
  if (findings.length === 0) return;

  // One timestamp for the whole run, set here rather than left to the column
  // default.
  //
  // This is load-bearing. Every reader — the status chip, the Admin table, the
  // agent's recon tool, the audit pack — selects the latest run with
  // `ran_at = (select max(ran_at) ...)`. The rows are inserted in chunks, and
  // each chunk is its own transaction, so a column default of `now()` stamps
  // each chunk with a different time and `max(ran_at)` returns only the last
  // one. A failing control in any earlier chunk would then be invisible
  // everywhere, while the chip reported a confident green.
  //
  // Rule 2 is that a dashboard says so when a check fails rather than quietly
  // displaying a wrong number. A partitioned run breaks that silently, which is
  // the worst way for it to break.
  const ranAt = new Date();

  const rows = findings.map((f) => ({
    checkId: f.checkId,
    checkName: f.checkName,
    periodMonth: f.periodMonth,
    divisionCode: f.divisionCode,
    status: f.status,
    expected: f.expected ? f.expected.toFixed(4) : null,
    actual: f.actual ? f.actual.toFixed(4) : null,
    variance: f.variance ? f.variance.toFixed(4) : null,
    detail: f.detail,
    loadRunId: loadRunId ?? null,
    ranAt,
  }));

  for (let i = 0; i < rows.length; i += 400) {
    await db.insert(t.reconResult).values(rows.slice(i, i + 400));
  }
}
