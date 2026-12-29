import 'server-only';
import Decimal from 'decimal.js';
import { and, eq, sql } from 'drizzle-orm';
import type { Database } from '@/lib/db/client';
import * as t from '@/lib/db/schema';
import { isDepreciationAccount, rollUpGl, type ReportingLine } from './rollup';
import { lastDayOfMonth, type RawBatch } from '@/lib/connectors/types';
import {
  CONTACT_MQL_ENTERED,
  DEAL_CREATED_BY,
  LEADERSHIP_FIELDS,
  findField,
  readField,
  type HubspotObjectType,
  type HubspotPropertyDefinition,
} from '@/lib/connectors/hubspot-fields';

/**
 * Landed data -> the warehouse the dashboards read.
 *
 * Until this file existed, a confirmed extraction wrote the provider's JSON into
 * `raw_payload` and stopped. The load history said SUCCEEDED, the connector was
 * genuinely connected, and every dashboard carried on showing seeded figures —
 * the worst possible combination, because nothing anywhere said the two were
 * unrelated. Conforming is what makes "connect QuickBooks" and "see ARG's
 * numbers" the same sentence.
 *
 * Three rules run through all of it:
 *
 *   1. **Nothing is guessed.** A QuickBooks class that maps to no division, or
 *      an account with no reporting line, stops the load and names what is
 *      unmapped. Dropping either would understate a division — or ARG Total —
 *      by exactly the amount nobody is looking for.
 *   2. **Closed months are skipped, not overwritten.** The database rejects the
 *      write anyway; skipping them deliberately means the run reports what it
 *      did rather than failing halfway through.
 *   3. **The memo relationship is preserved.** payroll_direct and
 *      payroll_expense are components of COGS and OpEx. They are rolled up
 *      through lib/etl/rollup.ts, the same function the seed uses, so there is
 *      no second place where the identity could be got wrong.
 */

export interface ConformOutcome {
  rowsWritten: number;
  /** Things the operator must know: months skipped, entities not yet conformed. */
  notes: string[];
}

/** Raised when the data cannot be conformed without inventing a mapping. */
export class UnmappedSourceDataError extends Error {
  constructor(
    message: string,
    /** The classes that caused it, carried so they can be offered for mapping. */
    public readonly classNames: string[] = [],
  ) {
    super(message);
    this.name = 'UnmappedSourceDataError';
  }
}

const n = (value: Decimal) => value.toFixed(4);

// ---------------------------------------------------------------------------
// Shared lookups
// ---------------------------------------------------------------------------

interface DivisionLookup {
  /** Class id, class name, division name and legacy code, all lowercased. */
  byKey: Map<string, string>;
  /** Classes an administrator has decided are deliberately not a division. */
  excluded: Set<string>;
  codes: string[];
}

async function divisionLookup(db: Database): Promise<DivisionLookup> {
  const rows = await db.select().from(t.dimDivision).where(eq(t.dimDivision.isActive, true));

  const byKey = new Map<string, string>();
  for (const row of rows) {
    const keys = [
      row.divisionCode,
      row.divisionName,
      ...row.legacyCodes,
      ...row.qboClassIds,
    ];
    for (const key of keys) {
      if (key) byKey.set(key.trim().toLowerCase(), row.divisionCode);
    }
  }

  // Decisions an administrator has recorded, which override nothing but extend
  // everything: a class mapped here reaches its division, and one deliberately
  // excluded stops blocking the month it appears in.
  const excluded = new Set<string>();
  for (const row of await db.select().from(t.dimClassMap)) {
    const keys = [row.classKey, row.classId, row.className];
    for (const key of keys) {
      if (!key) continue;
      const normalised = key.trim().toLowerCase();
      if (row.decision === 'MAPPED' && row.divisionCode) byKey.set(normalised, row.divisionCode);
      if (row.decision === 'EXCLUDED') excluded.add(normalised);
    }
  }

  return { byKey, excluded, codes: rows.map((row) => row.divisionCode) };
}

/**
 * The division a report column belongs to.
 *
 * Matched on the QuickBooks class id first, then on the column's visible title.
 * The id is the durable identifier; the title is what an administrator can
 * actually recognise when they have to add a mapping.
 */
function resolveDivision(
  lookup: DivisionLookup,
  classId: string | undefined,
  title: string | undefined,
): string | null {
  const candidates = [classId, title, title?.split(':').pop()];
  for (const candidate of candidates) {
    const key = candidate?.trim().toLowerCase();
    if (key && lookup.byKey.has(key)) return lookup.byKey.get(key)!;
  }
  return null;
}

/** True when somebody has decided this class is deliberately not a division. */
function isExcluded(lookup: DivisionLookup, classId: string | undefined, title: string | undefined): boolean {
  const candidates = [classId, title, title?.split(':').pop()];
  return candidates.some((candidate) => {
    const key = candidate?.trim().toLowerCase();
    return Boolean(key && lookup.excluded.has(key));
  });
}

/**
 * QuickBooks' closing date, applied to the months here.
 *
 * Westport, November 2026: "Showing months not closed in QuickBooks when they
 * are (ie, September and October closed but not reflecting)." A month was only
 * ever closed by hand in Admin. QuickBooks keeps its own closing date
 * (Preferences → AccountingInfoPrefs.BookCloseDate); every month that ends on
 * or before it is closed here too. A month this step closed is reopened if the
 * date moves back in QuickBooks; a month somebody closed in Admin is left alone.
 */
export async function conformBookClose(db: Database, payload: unknown, notes: string[]): Promise<number> {
  const preferences = (payload as { QueryResponse?: { Preferences?: Array<Record<string, unknown>> } })?.QueryResponse
    ?.Preferences?.[0] as { AccountingInfoPrefs?: { BookCloseDate?: string } } | undefined;
  const closeDate = preferences?.AccountingInfoPrefs?.BookCloseDate?.slice(0, 10) ?? null;

  await db
    .insert(t.appConfig)
    .values({
      key: 'QBO_BOOKS_CLOSED_THROUGH',
      value: closeDate ?? 'none',
      description: 'QuickBooks closing date, read from its preferences on every pull.',
      isConfirmed: true,
    })
    .onConflictDoUpdate({ target: t.appConfig.key, set: { value: closeDate ?? 'none' } });

  if (!closeDate) {
    notes.push('QuickBooks has no closing date set, so no month is marked closed from it.');
    return 0;
  }

  const periods = await db
    .select({ month: t.dimPeriod.periodMonth, isClosed: t.dimPeriod.isClosed, closedBy: t.dimPeriod.closedBy })
    .from(t.dimPeriod);
  // Only a month that holds figures is closed. A closed period refuses writes
  // at the database, so closing empty history froze it empty; such a month is
  // reopened here and closes on the pull that loads it (this step runs last).
  const withFigures = new Set(
    (await db.selectDistinct({ month: t.factPlActual.periodMonth }).from(t.factPlActual)).map((row) =>
      String(row.month).slice(0, 10),
    ),
  );
  let changed = 0;
  for (const period of periods) {
    const month = String(period.month).slice(0, 10);
    const [year, monthOfYear] = month.split('-').map(Number) as [number, number];
    const lastDay = new Date(Date.UTC(year, monthOfYear, 0)).toISOString().slice(0, 10);
    const shouldBeClosed = lastDay <= closeDate && withFigures.has(month);
    // A month before the closing date with no figures was fetched but never
    // written; its fingerprint must not let the next pull skip it.
    if (lastDay <= closeDate && !withFigures.has(month) && !period.isClosed) {
      await db
        .delete(t.syncFingerprint)
        .where(and(eq(t.syncFingerprint.sourceSystem, 'QBO'), eq(t.syncFingerprint.scope, month)));
    }
    if (shouldBeClosed && !period.isClosed) {
      await db
        .update(t.dimPeriod)
        .set({ isClosed: true, closedAt: new Date(), closedBy: null })
        .where(eq(t.dimPeriod.periodMonth, month));
      changed += 1;
    } else if (!shouldBeClosed && period.isClosed && period.closedBy === null) {
      await db.update(t.dimPeriod).set({ isClosed: false, closedAt: null }).where(eq(t.dimPeriod.periodMonth, month));
      // Forget what an earlier fetch saw for the month: it was fetched while
      // closed and never written, and its fingerprint would otherwise make the
      // next pull skip it as already loaded.
      await db
        .delete(t.syncFingerprint)
        .where(and(eq(t.syncFingerprint.sourceSystem, 'QBO'), eq(t.syncFingerprint.scope, month)));
      changed += 1;
    }
  }
  notes.push(
    `QuickBooks' books are closed through ${closeDate}; every month to then is shown as closed` +
      (changed ? ` (${changed} month${changed === 1 ? '' : 's'} updated).` : '.'),
  );
  return changed;
}

/** Names of owners whose latest HubSpot record is archived, and who are not active under another id. */
async function inactiveOwnerNames(db: Database): Promise<string[]> {
  const rows = await db
    .select({ payload: t.rawPayload.payload })
    .from(t.rawPayload)
    .where(eq(t.rawPayload.entity, '/crm/v3/owners'))
    .orderBy(t.rawPayload.fetchedAt);
  const latest = new Map<string, { name: string; archived: boolean }>();
  for (const row of rows) {
    const owner = row.payload as { id?: string; firstName?: string; lastName?: string; email?: string; archived?: boolean };
    if (!owner?.id) continue;
    const name = [owner.firstName, owner.lastName].filter(Boolean).join(' ').trim() || owner.email || `Owner ${owner.id}`;
    latest.set(owner.id, { name, archived: owner.archived === true });
  }
  const active = new Set([...latest.values()].filter((owner) => !owner.archived).map((owner) => owner.name));
  return [...new Set([...latest.values()].filter((owner) => owner.archived && !active.has(owner.name)).map((o) => o.name))].sort();
}

/**
 * One month of Income by Customer for one class (or 'ALL'), replaced whole.
 *
 * Only a report's own customer rows are stored — not a section's header or its
 * summary — so a parent's total is never added on top of its jobs; the
 * analysis rolls jobs up to their parent from the customer list.
 */
export async function conformCustomerIncome(
  db: Database,
  loadRunId: string,
  payload: unknown,
  lookup: DivisionLookup,
  notes: string[],
): Promise<number> {
  const { month, classId, className, report } = payload as {
    month: string;
    classId: string;
    className: string;
    report: QboReport;
  };
  if (!month || !classId || !report) return 0;

  const columns = report.Columns?.Column ?? [];
  let incomeIndex = columns.findIndex((column) => /^\s*(total\s+)?income\s*$/i.test(column.ColTitle ?? ''));
  if (incomeIndex < 0) incomeIndex = columns.findIndex((column) => column.ColType === 'Money');
  if (incomeIndex < 0) {
    notes.push(`Income by Customer for ${month.slice(0, 7)} (${className}) had no income column; nothing was written.`);
    return 0;
  }

  const divisionCode =
    classId === 'ALL'
      ? null
      : (resolveDivision(lookup, classId, className) ?? (isExcluded(lookup, classId, className) ? 'EXCLUDED' : null));

  const byCustomer = new Map<string, { name: string; income: Decimal }>();
  const walk = (rows: QboRow[] | undefined) => {
    for (const row of rows ?? []) {
      if (row.Rows?.Row) walk(row.Rows.Row);
      const cells = row.ColData;
      if (!cells?.length) continue;
      const name = cells[0]?.value?.trim() ?? '';
      const id = cells[0]?.id ?? (name ? `name:${name}` : '');
      if (!id || /^total/i.test(name)) continue;
      const value = amount(cells[incomeIndex]);
      if (value.isZero()) continue;
      const entry = byCustomer.get(id) ?? { name, income: new Decimal(0) };
      entry.income = entry.income.plus(value);
      byCustomer.set(id, entry);
    }
  };
  walk(report.Rows?.Row);

  await db
    .delete(t.factCustomerRevenue)
    .where(sql`${t.factCustomerRevenue.periodMonth} = ${month} and ${t.factCustomerRevenue.classKey} = ${classId}`);
  const values = [...byCustomer.entries()].map(([customerId, entry]) => ({
    periodMonth: month,
    classKey: classId,
    className,
    divisionCode,
    customerId,
    customerName: entry.name,
    income: entry.income.toFixed(4),
    loadRunId,
  }));
  for (let i = 0; i < values.length; i += 500) {
    await db.insert(t.factCustomerRevenue).values(values.slice(i, i + 500));
  }
  if (classId === 'ALL' && values.length) {
    const total = values.reduce((sum, row) => sum.plus(row.income), new Decimal(0));
    notes.push(`${month.slice(0, 7)}: ${values.length} customers billed $${total.toFixed(0)} of income.`);
  }
  return values.length;
}

/** Whether a monthly report entity already holds figures for the month. */
/**
 * A closed month whose P&L was imported with an older P&L logic, and that the
 * sync closed (QuickBooks' closing date) rather than a person.
 */
export async function plNeedsRestatement(db: Database, month: string): Promise<boolean> {
  const [period] = await db
    .select({ closedBy: t.dimPeriod.closedBy, version: t.dimPeriod.plLogicVersion })
    .from(t.dimPeriod)
    .where(eq(t.dimPeriod.periodMonth, month))
    .limit(1);
  return Boolean(period && period.closedBy === null && period.version !== PL_LOGIC_VERSION);
}

export async function monthAlreadyLoaded(db: Database, entity: string, month: string): Promise<boolean> {
  const table =
    entity === 'profit_and_loss'
      ? t.factPlActual
      : entity === 'balance_sheet'
        ? t.factBsActual
        : entity === 'trial_balance'
          ? t.factCompanyTotal
          : null;
  if (!table) return true;
  const [row] = await db
    .select({ month: table.periodMonth })
    .from(table)
    .where(eq(table.periodMonth, month))
    .limit(1);
  return Boolean(row);
}

/** Periods are a dimension with a foreign key; a month must exist to be written. */
async function ensurePeriods(db: Database, months: string[]): Promise<Set<string>> {
  const closed = new Set<string>();

  for (const month of months) {
    const [year, monthOfYear] = month.split('-').map(Number) as [number, number];
    const daysInMonth = new Date(Date.UTC(year, monthOfYear, 0)).getUTCDate();

    await db
      .insert(t.dimPeriod)
      .values({ periodMonth: month, fiscalYear: year, monthOfYear, daysInMonth })
      .onConflictDoNothing();

    const [row] = await db
      .select({ isClosed: t.dimPeriod.isClosed })
      .from(t.dimPeriod)
      .where(eq(t.dimPeriod.periodMonth, month))
      .limit(1);

    if (row?.isClosed) closed.add(month);
  }

  return closed;
}

// ---------------------------------------------------------------------------
// QuickBooks report shapes
// ---------------------------------------------------------------------------

interface QboCell {
  value?: string;
  id?: string;
}

interface QboColumn {
  ColTitle?: string;
  ColType?: string;
  MetaData?: Array<{ Name?: string; Value?: string }>;
}

interface QboRow {
  Header?: { ColData?: QboCell[] };
  Rows?: { Row?: QboRow[] };
  Summary?: { ColData?: QboCell[] };
  ColData?: QboCell[];
  type?: string;
  group?: string;
}

interface QboReport {
  Header?: { ReportName?: string; StartPeriod?: string; EndPeriod?: string };
  Columns?: { Column?: QboColumn[] };
  Rows?: { Row?: QboRow[] };
}

function amount(cell: QboCell | undefined): Decimal {
  const raw = (cell?.value ?? '').replace(/[$,\s]/g, '');
  if (!raw) return new Decimal(0);
  // QuickBooks renders negatives in parentheses in some locales.
  const negated = /^\(.*\)$/.test(raw);
  const parsed = new Decimal(raw.replace(/[()]/g, '') || '0');
  return negated ? parsed.negated() : parsed;
}

/** True when any money cell (everything after the label) holds a value. */
function carriesAmounts(cells: QboCell[] | undefined): boolean {
  return Boolean(cells?.slice(1).some((cell) => (cell.value ?? '').trim() !== ''));
}

/**
 * Every row of a QuickBooks report that carries its own money, with the section
 * it sits in and the parent accounts above it.
 *
 * The section is what tells revenue from cost — QuickBooks does not repeat that
 * on the row itself. Summary rows are skipped: they are totals of rows already
 * yielded, and including them would double every figure.
 *
 * A parent account's OWN postings are on its section HEADER, not on a child row.
 * QuickBooks draws "Litigation Support Income" as a section whose header carries
 * whatever was posted to the parent directly, with the sub-accounts beneath it
 * and a "Total …" summary of both. Skipping every header — which this used to do
 * — dropped that money outright: $162,462.70 of LITS revenue and $42,998.95 of TP
 * revenue in March 2026 alone, so ARG Total read low by a third and COGS % and
 * net margin were wrong on every view. A header is yielded whenever it carries an
 * amount; grouping headers ("Income", "Current Assets") carry none and are passed
 * over. There is no double count: the header holds only the parent's direct
 * postings, and the sub-accounts are yielded as their own rows.
 */
export function* leafRows(
  rows: QboRow[] | undefined,
  group: string | undefined,
  ancestors: string[] = [],
): Generator<{ group: string | undefined; cells: QboCell[]; ancestors: string[] }> {
  for (const row of rows ?? []) {
    const inherited = row.group ?? group;
    const header = row.Header?.ColData;

    if (header?.length && carriesAmounts(header)) {
      yield { group: inherited, cells: header, ancestors };
    }

    if (row.Rows?.Row?.length) {
      const name = header?.[0]?.value?.trim();
      yield* leafRows(row.Rows.Row, inherited, name ? [...ancestors, name] : ancestors);
      continue;
    }

    if (row.ColData?.length && row.type !== 'Section') {
      yield { group: inherited, cells: row.ColData, ancestors };
    }
  }
}

/** The money columns of a report, with the running Total column held apart. */
function divisionColumns(
  report: QboReport,
  lookup: DivisionLookup,
): {
  columns: Array<{ index: number; divisionCode: string }>;
  unmapped: string[];
  excluded: string[];
  /** Columns on classes deliberately outside every division (Not Specified, Z Alloc). */
  excludedColumns: Array<{ index: number; title: string }>;
  /** QuickBooks' company-level column, or null when the report has none. */
  totalIndex: number | null;
} {
  const all = report.Columns?.Column ?? [];
  const columns: Array<{ index: number; divisionCode: string }> = [];
  const unmapped: string[] = [];
  const excluded: string[] = [];
  const excludedColumns: Array<{ index: number; title: string }> = [];
  let totalIndex: number | null = null;

  all.forEach((column, index) => {
    if (column.ColType !== 'Money') return;

    const title = column.ColTitle ?? '';
    const meta = Object.fromEntries(
      (column.MetaData ?? []).map((entry) => [entry.Name ?? '', entry.Value ?? '']),
    );

    // The total column is a rollup of the others; §3 says ARG Total is never a
    // row of its own, and taking it as one would double the consolidated figure.
    // It is kept aside as QuickBooks' own company figure, which is what the
    // company balance sheet and the P&L tie-out are read from.
    if (!title || /^total$/i.test(title) || meta.ColKey === 'total') {
      if (/^total$/i.test(title) || meta.ColKey === 'total') totalIndex = index;
      return;
    }

    // QuickBooks names the class id `ColKey` on a classed report's columns.
    const classRef = meta.ClassRef ?? meta.ClassId ?? meta.ColKey;
    const divisionCode = resolveDivision(lookup, classRef, title);
    if (divisionCode) columns.push({ index, divisionCode });
    // Not a division: left out of every divisional figure, and recorded per class
    // so ARG Total still includes it — QuickBooks' own Total does, and an ARG
    // Total without Z Alloc's shared costs overstates profit until month end.
    else if (isExcluded(lookup, classRef, title)) {
      excluded.push(title);
      excludedColumns.push({ index, title });
    } else unmapped.push(title);
  });

  return { columns, unmapped, excluded, excludedColumns, totalIndex };
}

/**
 * Replaces one month of one statement in fact_company_total.
 *
 * Wholesale, like the fact tables: a line that emptied since the last pull goes
 * to zero instead of leaving its old figure standing.
 */
async function writeCompanyTotals(
  db: Database,
  loadRunId: string,
  month: string,
  statement: string,
  lines: Record<string, Decimal>,
): Promise<number> {
  await db
    .delete(t.factCompanyTotal)
    .where(
      sql`${t.factCompanyTotal.periodMonth} = ${month} and ${t.factCompanyTotal.statement} = ${statement}`,
    );

  const rows = Object.entries(lines).map(([line, amount]) => ({
    periodMonth: month,
    statement,
    line,
    amount: n(amount),
    sourceSystem: 'QBO' as const,
    loadRunId,
    loadedAt: new Date(),
  }));
  if (rows.length) await db.insert(t.factCompanyTotal).values(rows);
  return rows.length;
}

const PAYROLL_PARENT = /payroll/i;
const NOT_PAYROLL = /\b(fee|fees|service|services)\b/i;

/**
 * Whether an account is payroll, judged the way ARG's chart is laid out.
 *
 * ARG keeps payroll under parent accounts — "Payroll-Direct" in COGS, "Payroll
 * Expenses" in operating expense — and every account beneath them is payroll:
 * Gross Wages-Direct, Employee Benefits-Direct, Payroll Taxes, 401K. Reading the
 * parent is what fills the two memo rows, which otherwise read $0 every month
 * because no account is ever TYPED as payroll in QuickBooks. A payroll-service
 * fee is a fee, not payroll, and stays in the total it came from.
 */
export function isPayrollAccount(name: string, ancestors: string[]): boolean {
  if (ancestors.some((parent) => PAYROLL_PARENT.test(parent))) return true;
  return PAYROLL_PARENT.test(name) && !NOT_PAYROLL.test(name);
}

/**
 * Upgrades a COGS or OpEx line to its payroll memo line.
 *
 * Totals cannot move: payroll_direct rolls up INTO cogs and payroll_expense into
 * opex (lib/etl/rollup.ts), so this only decides which memo row an account is
 * also shown on. A line somebody deliberately set to a payroll line stays as is.
 */
function withPayrollMemo(line: ReportingLine, name: string, ancestors: string[]): ReportingLine {
  if (!isPayrollAccount(name, ancestors)) return line;
  if (line === 'cogs') return 'payroll_direct';
  if (line === 'opex') return 'payroll_expense';
  return line;
}

/**
 * QuickBooks' P&L sections, translated to the reporting lines.
 *
 * Other Income and Other Expenses are their own lines. They used to be folded
 * into revenue and operating expenses, which Westport's review of 2020–2025
 * against QuickBooks caught (December 2026): revenue read slightly high and
 * gross profit wrong in 2020–2022 while net profit was right, and from 2023
 * operating expenses carried depreciation and amortization that QuickBooks
 * prints below net operating income.
 */
export function reportingLineForSection(group: string | undefined): ReportingLine | null {
  switch ((group ?? '').toLowerCase()) {
    case 'income':
      return 'revenue';
    case 'otherincome':
      return 'other_income';
    case 'cogs':
      return 'cogs';
    case 'expenses':
      return 'opex';
    case 'otherexpenses':
      return 'other_expense';
    default:
      return null;
  }
}

/** Bumped whenever the P&L import changes how QuickBooks becomes figures. */
export const PL_LOGIC_VERSION = '2026-12-10.qbo-structure';

/**
 * QuickBooks' own printed totals on a P&L, by the section group of the row that
 * carries them. Kept from the Total column so the dashboard is reconciled to
 * what QuickBooks prints — Net Income included — not to a sum of the same rows
 * the dashboard added up itself, which can only ever agree with itself.
 */
const QBO_SUMMARY_LINES: Record<string, string> = {
  income: 'qbo_total_income',
  cogs: 'qbo_total_cogs',
  grossprofit: 'qbo_gross_profit',
  expenses: 'qbo_total_expenses',
  netoperatingincome: 'qbo_net_operating_income',
  otherincome: 'qbo_total_other_income',
  otherexpenses: 'qbo_total_other_expenses',
  netotherincome: 'qbo_net_other_income',
  netincome: 'qbo_net_income',
};

export function qboSummaryTotals(rows: QboRow[] | undefined, totalIndex: number | null): Record<string, Decimal> {
  const out: Record<string, Decimal> = {};
  if (totalIndex === null) return out;
  const visit = (list: QboRow[] | undefined) => {
    for (const row of list ?? []) {
      const line = QBO_SUMMARY_LINES[(row.group ?? '').toLowerCase()];
      const cells = row.Summary?.ColData;
      if (line && cells && cells[totalIndex] && !(line in out)) out[line] = amount(cells[totalIndex]);
      if (row.Rows?.Row?.length) visit(row.Rows.Row);
    }
  };
  visit(rows);
  return out;
}

// ---------------------------------------------------------------------------
// QuickBooks — Profit & Loss
// ---------------------------------------------------------------------------

/**
 * The P&L, at account level, by class, for one month.
 *
 * Account-level first (fact_gl_balance), then the five lines rolled up from it
 * (fact_pl_actual) — rather than the other way round. That ordering is what
 * makes drill-down possible and what guarantees the two agree: the summary is
 * derived from the detail rather than being loaded alongside it.
 */
/**
 * Notes a class that blocked a load, so the mapping screen can offer it.
 *
 * The class list is loaded weekly and a P&L daily, so a class can appear on a
 * report before the list next runs. Recording it here means the screen offers
 * the thing that actually failed rather than a list that is a week old.
 */
async function noteUnmappedClasses(db: Database, names: string[]): Promise<void> {
  for (const name of names) {
    // Look for the class under its NAME and under any id already recorded for
    // it. A report column carries a title; the class list carries an id. Keying
    // one row by each produced two rows for one class, so mapping the one the
    // screen offered left the other UNMAPPED and the pull refused anyway —
    // which is exactly the "I mapped it and it still did not work" failure.
    const existing = await findClassRow(db, name);
    if (existing) continue;

    await db
      .insert(t.dimClassMap)
      .values({ classKey: name.trim().toLowerCase(), className: name, decision: 'UNMAPPED' })
      .onConflictDoNothing();
  }
}

/** The row for a class, found by key or by the name it displays under. */
export async function findClassRow(
  db: Database,
  identifier: string,
): Promise<{ classKey: string; className: string; decision: string } | null> {
  const key = identifier.trim().toLowerCase();

  const [byKey] = await db
    .select()
    .from(t.dimClassMap)
    .where(eq(t.dimClassMap.classKey, key))
    .limit(1);
  if (byKey) return byKey;

  const [byName] = await db
    .select()
    .from(t.dimClassMap)
    .where(sql`lower(${t.dimClassMap.className}) = ${key}`)
    .limit(1);
  return byName ?? null;
}

async function conformProfitAndLoss(
  db: Database,
  loadRunId: string,
  month: string,
  report: QboReport,
  lookup: DivisionLookup,
): Promise<number> {
  const { columns, unmapped, totalIndex, excludedColumns } = divisionColumns(report, lookup);

  if (unmapped.length) {
    throw new UnmappedSourceDataError(
      `The QuickBooks profit-and-loss for ${month.slice(0, 7)} has classes that map to no ` +
        `division: ${unmapped.join(', ')}. Nothing was written — loading them against the wrong ` +
        `division, or dropping them, would move revenue between two divisional P&Ls invisibly. ` +
        `Go to Admin → Class mapping and either assign each one to a division or mark it as not ` +
        `belonging to one, then pull again.`,
      unmapped,
    );
  }

  if (!columns.length) {
    throw new UnmappedSourceDataError(
      `The QuickBooks profit-and-loss for ${month.slice(0, 7)} came back with no class columns, ` +
        `so there is no division dimension to load. Check that ARG classes its profit and loss.`,
    );
  }

  // Existing mappings win. A provisional line is only ever assigned to an
  // account QuickBooks has not shown us before, and it comes from the section
  // the account sits in — which is QuickBooks' own classification, not a guess.
  const existing = new Map(
    (await db.select().from(t.dimAccount)).map((row) => [row.accountId, row]),
  );

  const balances: Array<{ divisionCode: string; accountId: string; amount: Decimal }> = [];
  /**
   * One balance per division and account, however many class columns feed it.
   *
   * Several QuickBooks classes map to one division — PS-APS, PS-Other and
   * PS-TP to LITS, CA and INV to Claims, BGI to SHRC — and an account can also
   * appear on more than one row of a column. Writing a row per column per row
   * put the same (month, division, account) into fact_gl_balance twice, and the
   * primary key refused the whole month: September 2026's P&L failed to
   * re-import from 26 October, after its month-end allocation was posted, and
   * the dashboard kept showing September as it stood before close. Mapping a
   * class to a division means its amounts are that division's, so they are
   * added together. The P&L tie-out to QuickBooks' Total column, which is exact,
   * fails loudly if this ever counts anything twice.
   */
  const balanceIndex = new Map<string, { divisionCode: string; accountId: string; amount: Decimal }>();
  const addBalance = (divisionCode: string, accountId: string, value: Decimal) => {
    const k = `${divisionCode}|${accountId}`;
    const existing = balanceIndex.get(k);
    if (existing) {
      existing.amount = existing.amount.plus(value);
      return;
    }
    const entry = { divisionCode, accountId, amount: value };
    balanceIndex.set(k, entry);
    balances.push(entry);
  };
  const seenAccounts = new Map<string, { name: string; line: ReportingLine; isDepreciation: boolean }>();
  const unmappedAccounts: string[] = [];
  const companyRows: GlRowForTotal[] = [];
  const unassignedRows = new Map<string, GlRowForTotal[]>();

  for (const { group, cells, ancestors } of leafRows(report.Rows?.Row, undefined)) {
    const label = cells[0]?.value?.trim();
    if (!label) continue;

    const accountId = cells[0]?.id?.trim() || label;
    const known = existing.get(accountId);
    // The section QuickBooks prints the account in decides its line: it is
    // QuickBooks' own classification, and it is what QuickBooks' totals add up.
    // A stored line is only the fallback for a row outside every section. (A
    // stored line used to win, which is how Other Income became revenue: the
    // chart-of-accounts sync files Other Income accounts as income.)
    const sectionLine = reportingLineForSection(group);
    let baseLine = sectionLine ?? known?.reportingLine ?? null;
    // A payroll memo chosen for an account stands within its own section:
    // direct payroll is COGS, administrative payroll is OpEx.
    if (
      (sectionLine === 'cogs' && known?.reportingLine === 'payroll_direct') ||
      (sectionLine === 'opex' && known?.reportingLine === 'payroll_expense')
    ) {
      baseLine = known.reportingLine;
    }

    if (!baseLine) {
      // A row that cannot be classified at all is not silently dropped: it is
      // money, and money that vanishes between QuickBooks and a dashboard is the
      // failure this whole system exists to prevent.
      const carries =
        columns.some((column) => !amount(cells[column.index]).isZero()) ||
        (totalIndex !== null && !amount(cells[totalIndex]).isZero());
      if (carries) unmappedAccounts.push(`${label} (section: ${group ?? 'none'})`);
      continue;
    }

    const line = withPayrollMemo(baseLine, known?.accountName ?? label, ancestors);
    const isDepreciation = isDepreciationAccount(known?.accountName ?? label, ancestors);
    seenAccounts.set(accountId, { name: label, line, isDepreciation });

    for (const column of columns) {
      const value = amount(cells[column.index]);
      if (value.isZero()) continue;
      addBalance(column.divisionCode, accountId, value);
    }

    if (totalIndex !== null) {
      companyRows.push({ accountId, reportingLine: line, amount: amount(cells[totalIndex]), isDepreciation });
    }
    for (const column of excludedColumns) {
      const value = amount(cells[column.index]);
      if (value.isZero()) continue;
      const rows = unassignedRows.get(column.title) ?? [];
      rows.push({ accountId, reportingLine: line, amount: value, isDepreciation });
      unassignedRows.set(column.title, rows);
    }
  }

  if (unmappedAccounts.length) {
    throw new UnmappedSourceDataError(
      `${unmappedAccounts.length} account${unmappedAccounts.length === 1 ? '' : 's'} in the ` +
        `${month.slice(0, 7)} profit-and-loss could not be assigned to a reporting line: ` +
        `${unmappedAccounts.slice(0, 8).join('; ')}${unmappedAccounts.length > 8 ? '; …' : ''}. ` +
        `Nothing was written. Map them in dim_account first.`,
    );
  }

  // --- dim_account ---------------------------------------------------------
  for (const [accountId, account] of seenAccounts) {
    const known = existing.get(accountId);
    if (known) {
      // The stored line follows where QuickBooks prints the account, so the
      // drill-down and the assistant read the same line the totals use.
      if (known.reportingLine !== account.line) {
        await db
          .update(t.dimAccount)
          .set({ reportingLine: account.line })
          .where(eq(t.dimAccount.accountId, accountId));
      }
      continue;
    }
    await db
      .insert(t.dimAccount)
      .values({
        accountId,
        accountName: account.name,
        accountType:
          account.line === 'revenue' || account.line === 'other_income'
            ? 'INCOME'
            : account.line === 'cogs' || account.line === 'payroll_direct'
              ? 'COGS'
              : 'EXPENSE',
        reportingLine: account.line,
      })
      .onConflictDoNothing();
  }

  // --- fact_gl_balance -----------------------------------------------------
  await db
    .delete(t.factGlBalance)
    .where(eq(t.factGlBalance.periodMonth, month));

  for (let i = 0; i < balances.length; i += 300) {
    const chunk = balances.slice(i, i + 300);
    if (!chunk.length) continue;
    await db.insert(t.factGlBalance).values(
      chunk.map((row) => ({
        periodMonth: month,
        divisionCode: row.divisionCode,
        accountId: row.accountId,
        amount: n(row.amount),
        loadRunId,
      })),
    );
  }

  // --- fact_pl_actual ------------------------------------------------------
  //
  // Rolled up through the same function the seed uses, so the memo-column
  // relationship cannot be got wrong in one place and right in the other.
  let written = balances.length;

  for (const divisionCode of new Set(balances.map((row) => row.divisionCode))) {
    const lines = rollUpGl(
      balances
        .filter((row) => row.divisionCode === divisionCode)
        .map((row) => ({
          accountId: row.accountId,
          reportingLine: seenAccounts.get(row.accountId)!.line,
          amount: row.amount,
          isDepreciation: seenAccounts.get(row.accountId)!.isDepreciation,
        })),
    );

    const values = {
      periodMonth: month,
      divisionCode,
      revenue: n(lines.revenue),
      payrollDirect: n(lines.payrollDirect),
      cogs: n(lines.cogs),
      payrollExpense: n(lines.payrollExpense),
      opex: n(lines.opex),
      otherIncome: n(lines.otherIncome),
      otherExpense: n(lines.otherExpense),
      depreciationAmortization: n(lines.depreciationAmortization),
      sourceSystem: 'QBO' as const,
      loadRunId,
      loadedAt: new Date(),
    };

    await db
      .insert(t.factPlActual)
      .values(values)
      .onConflictDoUpdate({
        target: [t.factPlActual.periodMonth, t.factPlActual.divisionCode],
        set: values,
      });

    written += 1;
  }

  // --- fact_company_total --------------------------------------------------
  //
  // QuickBooks' own TOTAL column, rolled up through the same function. It
  // includes every class — excluded ones too — so it is the figure the P&L is
  // reconciled against, not a second source of divisional truth.
  if (totalIndex !== null) {
    const company = rollUpGl(companyRows);
    written += await writeCompanyTotals(db, loadRunId, month, 'PL', {
      revenue: company.revenue,
      payroll_direct: company.payrollDirect,
      cogs: company.cogs,
      payroll_expense: company.payrollExpense,
      opex: company.opex,
      other_income: company.otherIncome,
      other_expense: company.otherExpense,
      depreciation_amortization: company.depreciationAmortization,
      ...qboSummaryTotals(report.Rows?.Row, totalIndex),
    });
  }

  // What QuickBooks holds on classes that belong to no division — "Not
  // Specified" (posted with no class) and allocation classes such as Z Alloc.
  // They are in no division, but they are in ARG Total: Z Alloc holds the
  // shared costs that are spread over the business lines only at month end, so
  // a total without it overstates profit until the books close, and ARG's
  // controller reconciles ARG Total to QuickBooks' own Total column to the
  // cent. Recorded per class and per line — the payroll memo lines too — so
  // ARG Total can include each class and the dashboards can show it on its own
  // row.
  const unassigned: Record<string, Decimal> = {
    revenue: new Decimal(0),
    cogs: new Decimal(0),
    opex: new Decimal(0),
  };
  const UNASSIGNED_LINES = {
    revenue: 'revenue',
    cogs: 'cogs',
    opex: 'opex',
    payrollDirect: 'payroll_direct',
    payrollExpense: 'payroll_expense',
    otherIncome: 'other_income',
    otherExpense: 'other_expense',
    depreciationAmortization: 'depreciation_amortization',
  } as const;
  // Account-level detail behind those lines, so a drill-down, the marketing
  // spend accounts and payroll at ARG Total add up to the same figure.
  const unassignedAccounts: Record<string, Decimal> = {};

  for (const [rawTitle, rows] of unassignedRows) {
    // `|` separates the parts of a line key; a class name must not carry one.
    const title = rawTitle.replace(/\|/g, '/');
    const lines = rollUpGl(rows);
    for (const [field, line] of Object.entries(UNASSIGNED_LINES) as Array<
      [keyof typeof UNASSIGNED_LINES, string]
    >) {
      if (lines[field].isZero()) continue;
      unassigned[line] = (unassigned[line] ?? new Decimal(0)).plus(lines[field]);
      unassigned[`${line}|${title}`] = lines[field];
    }
    for (const row of rows) {
      const k = `${title}|${row.accountId}`;
      unassignedAccounts[k] = (unassignedAccounts[k] ?? new Decimal(0)).plus(row.amount);
    }
  }
  for (const [k, value] of Object.entries(unassignedAccounts)) {
    if (value.isZero()) delete unassignedAccounts[k];
  }

  written += await writeCompanyTotals(db, loadRunId, month, 'PL_UNASSIGNED', unassigned);
  // Written even when empty, so a class that emptied since the last pull goes
  // to zero instead of leaving its old accounts standing.
  written += await writeCompanyTotals(db, loadRunId, month, 'GL_UNASSIGNED', unassignedAccounts);

  return written;
}

type GlRowForTotal = { accountId: string; reportingLine: ReportingLine; amount: Decimal; isDepreciation?: boolean };

// ---------------------------------------------------------------------------
// QuickBooks — Balance Sheet
// ---------------------------------------------------------------------------

/** The balance-sheet groupings fact_bs_actual carries, keyed by dim_account. */
const BALANCE_SHEET_FIELDS = {
  cash: 'cash',
  accounts_receivable: 'accountsReceivable',
  other_current_assets: 'otherCurrentAssets',
  fixed_assets: 'fixedAssets',
  accounts_payable: 'accountsPayable',
  cc_liability: 'ccLiability',
  other_current_liabilities: 'otherCurrentLiabilities',
  lt_liabilities: 'ltLiabilities',
  shareholder_equity: 'shareholderEquity',
} as const;

/**
 * QuickBooks' balance-sheet sections, translated to fact_bs_actual's groupings.
 *
 * The fallback for a row with no mapped account — above all "Net Income", the
 * current year's earnings, which QuickBooks prints inside equity with no account
 * id at all. Treating it as an unknown account is what failed every balance-sheet
 * load: equity without it cannot balance, and there is no account to map.
 */
function balanceSheetLineForSection(group: string | undefined): string | null {
  switch ((group ?? '').toLowerCase()) {
    case 'bankaccounts':
      return 'cash';
    case 'ar':
      return 'accounts_receivable';
    case 'othercurrentassets':
      return 'other_current_assets';
    case 'fixedassets':
    case 'otherassets':
      return 'fixed_assets';
    case 'ap':
      return 'accounts_payable';
    case 'creditcards':
      return 'cc_liability';
    case 'othercurrentliabilities':
      return 'other_current_liabilities';
    case 'longtermliabilities':
      return 'lt_liabilities';
    case 'equity':
    case 'netincome':
      return 'shareholder_equity';
    default:
      return null;
  }
}

async function balanceSheetIsClassed(db: Database): Promise<boolean> {
  const [row] = await db
    .select({ value: t.appConfig.value })
    .from(t.appConfig)
    .where(eq(t.appConfig.key, 'BALANCE_SHEET_CLASSED'))
    .limit(1);
  // Unset means the question was never asked; the classed path is the one that
  // refuses loudly, so it is the safe default.
  return row?.value !== 'false';
}

async function conformBalanceSheet(
  db: Database,
  loadRunId: string,
  month: string,
  report: QboReport,
  lookup: DivisionLookup,
  notes: string[],
): Promise<number> {
  const classed = await balanceSheetIsClassed(db);
  const { columns, unmapped, totalIndex: reportedTotal } = divisionColumns(report, lookup);

  // An unclassed report has a single money column and no TOTAL heading.
  const moneyColumns = (report.Columns?.Column ?? [])
    .map((column, index) => ({ column, index }))
    .filter(({ column }) => column.ColType === 'Money');
  const totalIndex =
    reportedTotal ?? (moneyColumns.length === 1 ? moneyColumns[0]!.index : null);

  if (classed) {
    if (unmapped.length) {
      throw new UnmappedSourceDataError(
        `The ${month.slice(0, 7)} balance sheet has classes that map to no division: ` +
          `${unmapped.join(', ')}. Nothing was written. Map them in Admin → Class mapping, or ` +
          `mark them as not belonging to a division.`,
        unmapped,
      );
    }
    if (!columns.length && totalIndex === null) {
      throw new UnmappedSourceDataError(
        `The ${month.slice(0, 7)} balance sheet came back with no money columns at all. ` +
          `Nothing was written.`,
      );
    }
  }

  const accounts = new Map(
    (await db.select().from(t.dimAccount)).map((row) => [row.accountId, row]),
  );

  type Field = (typeof BALANCE_SHEET_FIELDS)[keyof typeof BALANCE_SHEET_FIELDS];
  const totals = new Map<string, Partial<Record<Field, Decimal>>>();
  const company: Partial<Record<Field, Decimal>> = {};
  const unclassified: string[] = [];

  for (const { group, cells } of leafRows(report.Rows?.Row, undefined)) {
    const label = cells[0]?.value?.trim();
    if (!label) continue;

    const accountId = cells[0]?.id?.trim() || label;
    const known = accounts.get(accountId);
    // The account's own mapping wins; QuickBooks' section is the fallback, and
    // it is QuickBooks' classification rather than a guess.
    const mapped = known?.balanceSheetLine;
    const line =
      mapped && mapped in BALANCE_SHEET_FIELDS ? mapped : balanceSheetLineForSection(group);

    if (!line) {
      const indexes = [...columns.map((column) => column.index), ...(totalIndex === null ? [] : [totalIndex])];
      if (indexes.every((index) => amount(cells[index]).isZero())) continue;
      unclassified.push(`${label} (section: ${group ?? 'none'})`);
      continue;
    }

    const field = BALANCE_SHEET_FIELDS[line as keyof typeof BALANCE_SHEET_FIELDS];

    if (totalIndex !== null) {
      const value = amount(cells[totalIndex]);
      if (!value.isZero()) company[field] = (company[field] ?? new Decimal(0)).plus(value);
    }

    if (!classed) continue;
    for (const column of columns) {
      const value = amount(cells[column.index]);
      if (value.isZero()) continue;
      const division = totals.get(column.divisionCode) ?? {};
      division[field] = (division[field] ?? new Decimal(0)).plus(value);
      totals.set(column.divisionCode, division);
    }
  }

  if (unclassified.length) {
    throw new UnmappedSourceDataError(
      `${unclassified.length} balance-sheet row${unclassified.length === 1 ? '' : 's'} in ` +
        `${month.slice(0, 7)} could not be placed on the balance sheet: ` +
        `${unclassified.slice(0, 8).join('; ')}${unclassified.length > 8 ? '; …' : ''}. ` +
        `Nothing was written — an unplaced balance would silently understate cash, ` +
        `receivables or payables, and DSO, DPO, CCC and Cash Runway all read from them.`,
    );
  }

  const zero = new Decimal(0);
  let written = 0;

  // --- company balance sheet, from QuickBooks' TOTAL column ---------------
  if (totalIndex !== null) {
    const lines: Record<string, Decimal> = {};
    for (const [line, field] of Object.entries(BALANCE_SHEET_FIELDS)) {
      lines[line] = company[field as Field] ?? zero;
    }
    written += await writeCompanyTotals(db, loadRunId, month, 'BS', lines);

    const assets = ['cash', 'accounts_receivable', 'other_current_assets', 'fixed_assets'].reduce(
      (sum, line) => sum.plus(lines[line]!),
      zero,
    );
    const liabilitiesAndEquity = [
      'accounts_payable',
      'cc_liability',
      'other_current_liabilities',
      'lt_liabilities',
      'shareholder_equity',
    ].reduce((sum, line) => sum.plus(lines[line]!), zero);
    const gap = assets.minus(liabilitiesAndEquity);
    if (gap.abs().greaterThan(1)) {
      notes.push(
        `The ${month.slice(0, 7)} company balance sheet is out by ${gap.toFixed(2)} ` +
          `(assets ${assets.toFixed(2)}, liabilities and equity ${liabilitiesAndEquity.toFixed(2)}).`,
      );
    }
  }

  if (!classed) {
    notes.push(
      `${month.slice(0, 7)}: balance sheet loaded at company level from QuickBooks' total column. ` +
        `ARG does not class its balance sheet, so no divisional balance sheet was written.`,
    );
    return written;
  }

  for (const [divisionCode, fields] of totals) {
    const values = {
      periodMonth: month,
      divisionCode,
      cash: n(fields.cash ?? zero),
      accountsReceivable: n(fields.accountsReceivable ?? zero),
      otherCurrentAssets: n(fields.otherCurrentAssets ?? zero),
      fixedAssets: n(fields.fixedAssets ?? zero),
      accountsPayable: n(fields.accountsPayable ?? zero),
      ccLiability: n(fields.ccLiability ?? zero),
      otherCurrentLiabilities: n(fields.otherCurrentLiabilities ?? zero),
      ltLiabilities: n(fields.ltLiabilities ?? zero),
      shareholderEquity: n(fields.shareholderEquity ?? zero),
      sourceSystem: 'QBO' as const,
      loadRunId,
      loadedAt: new Date(),
    };

    await db
      .insert(t.factBsActual)
      .values(values)
      .onConflictDoUpdate({
        target: [t.factBsActual.periodMonth, t.factBsActual.divisionCode],
        set: values,
      });

    written += 1;
  }

  return written;
}

// ---------------------------------------------------------------------------
// QuickBooks — A/R and A/P aging
// ---------------------------------------------------------------------------

/**
 * Days past due -> the five buckets fact_aging carries.
 *
 * Arithmetic on a real due date, not a match against a report's column heading —
 * those headings move with the company's aging settings.
 */
export function bucketForDaysPastDue(daysPastDue: number): string {
  if (daysPastDue <= 0) return 'current';
  if (daysPastDue <= 30) return '1_30';
  if (daysPastDue <= 60) return '31_60';
  if (daysPastDue <= 90) return '61_90';
  return 'over_90';
}

const AGING_BUCKETS = ['current', '1_30', '31_60', '61_90', 'over_90'] as const;

/** Whole days between two dates, positive when the first is later. */
export function daysBetween(later: string, earlier: string): number {
  const a = Date.parse(`${later}T00:00:00Z`);
  const b = Date.parse(`${earlier}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b)) return 0;
  return Math.floor((a - b) / 86_400_000);
}

interface QboTransaction {
  Id?: string;
  DocNumber?: string;
  Balance?: number | string;
  DueDate?: string;
  TxnDate?: string;
  ClassRef?: { value?: string; name?: string };
  Line?: Array<{
    Amount?: number | string;
    SalesItemLineDetail?: { ClassRef?: { value?: string; name?: string } };
    AccountBasedExpenseLineDetail?: { ClassRef?: { value?: string; name?: string } };
    ItemBasedExpenseLineDetail?: { ClassRef?: { value?: string; name?: string } };
  }>;
}

/**
 * The single class a transaction belongs to, or null.
 *
 * QuickBooks puts the class in one of two places depending on a company
 * preference: on the transaction itself when it is set to one class per whole
 * transaction, or on each line when it is set to one class per line. Both are
 * read, transaction first.
 *
 * A transaction whose lines carry DIFFERENT classes returns null rather than
 * picking one or splitting the balance across them. The line amounts would make
 * a split look principled, but a part-paid invoice's remaining balance does not
 * belong to its lines in any proportion QuickBooks knows — the payment was
 * against the invoice, not against a line. Reporting it beats inventing it.
 */
export function transactionClass(transaction: QboTransaction): string | null {
  const direct = transaction.ClassRef?.name ?? transaction.ClassRef?.value;
  if (direct) return direct;

  const fromLines = new Set<string>();
  for (const line of transaction.Line ?? []) {
    const reference =
      line.SalesItemLineDetail?.ClassRef ??
      line.AccountBasedExpenseLineDetail?.ClassRef ??
      line.ItemBasedExpenseLineDetail?.ClassRef;
    const name = reference?.name ?? reference?.value;
    if (name) fromLines.add(name);
  }

  return fromLines.size === 1 ? [...fromLines][0]! : null;
}

/**
 * Open invoices and bills -> A/R and A/P by division and bucket.
 *
 * This does not read an aging report, and that is the point. No QuickBooks aging
 * report carries a class: Intuit's documented column list for the DETAIL report
 * has no klass_name, and the SUMMARY report is grouped by customer or vendor.
 * fact_aging is keyed on division, so for as long as the aging came from those
 * reports it could never be filled — which is exactly what "0 rows" and "came
 * back without a class column" were saying, twelve months in a row.
 *
 * An open transaction carries its own ClassRef, Balance and DueDate, so the
 * division is QuickBooks' own attribution and the bucket is arithmetic.
 *
 * One honest limitation, stated on the run rather than buried: open balances are
 * as they stand NOW. A past month's aging cannot be reconstructed from them,
 * because a since-paid invoice no longer has a balance to age. The snapshot is
 * therefore written against one month — the latest in the window — and not
 * spread backwards across months it cannot describe.
 */
async function conformAging(
  db: Database,
  loadRunId: string,
  month: string,
  transactions: QboTransaction[],
  lookup: DivisionLookup,
  kind: 'AR' | 'AP',
  notes: string[],
): Promise<number> {
  const label = kind === 'AR' ? 'A/R' : 'A/P';
  const asOf = lastDayOfMonth(month);

  const totals = new Map<string, Map<string, Decimal>>();
  // Every open balance, whatever its class. The company aging is what "Total
  // A/R" means to ARG, and an unclassed invoice is still money owed to ARG.
  const company = new Map<string, Decimal>(AGING_BUCKETS.map((bucket) => [bucket, new Decimal(0)]));
  const unmapped = new Set<string>();
  let unclassified = new Decimal(0);
  let counted = 0;

  for (const transaction of transactions) {
    const balance = new Decimal(String(transaction.Balance ?? 0));
    if (balance.isZero()) continue;
    counted += 1;

    // A bill with no due date is due on receipt, which is what QuickBooks shows
    // in its own aging. A missing date is not a reason to call it current.
    const due = transaction.DueDate ?? transaction.TxnDate ?? asOf;
    const bucket = bucketForDaysPastDue(daysBetween(asOf, due));
    company.set(bucket, company.get(bucket)!.plus(balance));

    const className = transactionClass(transaction);
    if (!className) {
      unclassified = unclassified.plus(balance);
      continue;
    }

    const divisionCode = resolveDivision(lookup, undefined, className);
    if (!divisionCode) {
      if (!isExcluded(lookup, undefined, className)) unmapped.add(className);
      continue;
    }

    const buckets = totals.get(divisionCode) ?? new Map<string, Decimal>();
    buckets.set(bucket, (buckets.get(bucket) ?? new Decimal(0)).plus(balance));
    totals.set(divisionCode, buckets);
  }

  if (unmapped.size) {
    throw new UnmappedSourceDataError(
      `Open ${label} transactions carry classes that map to no division: ` +
        `${[...unmapped].join(', ')}. Nothing was written — dropping them would understate ` +
        `${label} for whichever division they belong to. Map them in Admin → Class mapping, or ` +
        `mark them as not belonging to a division.`,
      [...unmapped],
    );
  }

  if (counted === 0) {
    notes.push(`No open ${label} transactions, so there is nothing to age. That is a real zero.`);
    return 0;
  }

  if (!unclassified.isZero()) {
    notes.push(
      `${unclassified.toFixed(2)} of open ${label} sits on transactions with no single class — ` +
        `either unclassed, or split across classes on their lines. It is absent from the ` +
        `divisional aging and will read as a gap against the balance sheet. It is never spread ` +
        `across divisions: the remaining balance of a part-paid invoice does not belong to its ` +
        `lines in any proportion QuickBooks knows.`,
    );
  }

  // The month is replaced wholesale for this kind, so a bucket that emptied
  // since the last pull goes to zero rather than leaving its old figure standing.
  await db
    .delete(t.factAging)
    .where(sql`${t.factAging.periodMonth} = ${month} and ${t.factAging.kind} = ${kind}`);

  const rows = [...totals].flatMap(([divisionCode, buckets]) =>
    AGING_BUCKETS.map((bucket) => ({
      periodMonth: month,
      divisionCode,
      kind,
      bucket,
      amount: n(buckets.get(bucket) ?? new Decimal(0)),
      loadRunId,
    })),
  );

  if (rows.length) await db.insert(t.factAging).values(rows);

  // The company aging rides alongside; the run's row count stays the divisional
  // rows, which is what "did the aging land" has always meant.
  await writeCompanyTotals(db, loadRunId, month, kind === 'AR' ? 'AR_AGING' : 'AP_AGING', Object.fromEntries(company));
  return rows.length;
}

// ---------------------------------------------------------------------------
// QuickBooks — reference data
// ---------------------------------------------------------------------------

interface QboQueryResponse {
  QueryResponse?: {
    Account?: Array<{
      Id?: string;
      Name?: string;
      AcctNum?: string;
      Classification?: string;
      AccountType?: string;
      Active?: boolean;
    }>;
    Class?: Array<{ Id?: string; Name?: string; Active?: boolean }>;
  };
}

/**
 * The chart of accounts.
 *
 * New accounts land with a reporting line derived from QuickBooks' own
 * classification, and existing mappings are never overwritten — an account
 * Westport has deliberately tagged as a payroll memo line must stay that way
 * through every subsequent refresh.
 */
/**
 * QuickBooks' AccountType -> the balance-sheet grouping fact_bs_actual carries.
 *
 * This is not a guess and it is not a Westport decision. QuickBooks makes every
 * account declare exactly one of these types, and each one has a single sensible
 * home among the nine columns. Leaving them NULL and waiting for somebody to map
 * 150 accounts by hand is what blocked the balance sheet for months: the P&L
 * side has always derived its reporting line from QuickBooks' own classification
 * in this very function, and holding the balance sheet to a stricter standard
 * bought nothing except an empty Finance dashboard.
 *
 * What remains a real decision is still respected: a line somebody has set is
 * never overwritten, so an account Westport deliberately regroups stays put.
 */
const ACCOUNT_TYPE_TO_BALANCE_SHEET_LINE: Record<string, string> = {
  bank: 'cash',
  'accounts receivable': 'accounts_receivable',
  'other current asset': 'other_current_assets',
  'fixed asset': 'fixed_assets',
  // QuickBooks' "Other Asset" is non-current, and fixed_assets is the only
  // non-current asset column the schema has. Grouping it there keeps total
  // assets right, which is what the balance check and Cash Runway read.
  'other asset': 'fixed_assets',
  'accounts payable': 'accounts_payable',
  'credit card': 'cc_liability',
  'other current liability': 'other_current_liabilities',
  'long term liability': 'lt_liabilities',
  equity: 'shareholder_equity',
};

/** The balance-sheet line implied by an account's QuickBooks type, if any. */
export function balanceSheetLineFor(accountType: string | undefined): string | null {
  const key = (accountType ?? '').trim().toLowerCase();
  return ACCOUNT_TYPE_TO_BALANCE_SHEET_LINE[key] ?? null;
}

/**
 * The chart of accounts.
 *
 * New accounts land with both lines derived from QuickBooks' own classification.
 * Existing accounts are left alone EXCEPT where a line is still NULL, which is
 * filled in — that backfill is what unblocks a warehouse whose accounts were
 * loaded before this mapping existed, without touching a single mapping anybody
 * has actually made.
 */
export interface AccountSync {
  /** Accounts QuickBooks returned and that are now in dim_account. */
  synced: number;
  added: number;
  updated: number;
  inactive: number;
}

async function conformAccounts(db: Database, payload: QboQueryResponse): Promise<AccountSync> {
  const accounts = payload.QueryResponse?.Account ?? [];
  const result: AccountSync = { synced: 0, added: 0, updated: 0, inactive: 0 };
  if (!accounts.length) return result;

  const existing = new Map(
    (await db.select().from(t.dimAccount)).map((row) => [row.accountId, row]),
  );

  for (const account of accounts) {
    const accountId = account.Id?.trim();
    if (!accountId) continue;

    const classification = (account.Classification ?? '').toLowerCase();
    const accountType =
      classification === 'revenue'
        ? 'INCOME'
        : classification === 'expense'
          ? 'EXPENSE'
          : classification === 'asset'
            ? 'ASSET'
            : classification === 'liability'
              ? 'LIABILITY'
              : classification === 'equity'
                ? 'EQUITY'
                : 'EXPENSE';

    // Cost of Goods Sold is its own AccountType in QuickBooks and classifies as
    // an expense, so the reporting line has to come from the type rather than
    // the classification — otherwise every COGS account lands in OpEx and gross
    // margin is wrong on every division, in every month.
    const qboType = (account.AccountType ?? '').toLowerCase();
    const isCogs = qboType.includes('cost of goods');
    // QuickBooks prints Other Income and Other Expense accounts below net
    // operating income, so they are their own lines, not revenue and OpEx.
    const isOtherIncome = qboType === 'other income';
    const isOtherExpense = qboType === 'other expense';

    const reportingLine =
      accountType === 'INCOME'
        ? isOtherIncome
          ? 'other_income'
          : 'revenue'
        : isCogs
          ? 'cogs'
          : accountType === 'EXPENSE'
            ? isOtherExpense
              ? 'other_expense'
              : 'opex'
            : null;

    const balanceSheetLine = balanceSheetLineFor(account.AccountType);
    const isActive = account.Active ?? true;
    const accountName = account.Name ?? accountId;
    const accountNumber = account.AcctNum ?? null;

    result.synced += 1;
    if (!isActive) result.inactive += 1;

    const known = existing.get(accountId);
    if (known) {
      // What QuickBooks owns — the name, the number, whether it is active — is
      // refreshed, so a renamed or deactivated account reads as it does in the
      // books. The reporting lines only ever fill a hole: a line already set by
      // Westport, by an earlier load or by hand is left exactly as it is.
      const changes: Record<string, unknown> = {};
      if (known.accountName !== accountName) changes.accountName = accountName;
      if ((known.accountNumber ?? null) !== accountNumber) changes.accountNumber = accountNumber;
      if (known.isActive !== isActive) changes.isActive = isActive;
      if (!known.reportingLine && reportingLine) changes.reportingLine = reportingLine;
      // The one correction made to a line already set: an Other Income or Other
      // Expense account filed as revenue or OpEx by the sync before those lines
      // existed. The P&L import corrects the same from the section it is printed in.
      else if (
        (reportingLine === 'other_income' && known.reportingLine === 'revenue') ||
        (reportingLine === 'other_expense' && known.reportingLine === 'opex')
      )
        changes.reportingLine = reportingLine;
      if (!known.balanceSheetLine && balanceSheetLine) changes.balanceSheetLine = balanceSheetLine;
      if (Object.keys(changes).length) {
        await db.update(t.dimAccount).set(changes).where(eq(t.dimAccount.accountId, accountId));
        result.updated += 1;
      }
      continue;
    }

    await db
      .insert(t.dimAccount)
      .values({
        accountId,
        accountNumber,
        accountName,
        accountType: isCogs ? 'COGS' : accountType,
        reportingLine,
        balanceSheetLine,
        // An inactive account still carries every balance it ever held, so it is
        // loaded and marked inactive rather than skipped. Skipping it does not
        // remove it from a prior balance sheet — it only removes our ability to
        // read one.
        isActive,
      })
      .onConflictDoNothing();
    result.added += 1;
  }

  return result;
}

/**
 * The trial balance, one month: every account's debit or credit, and the totals.
 *
 * It used to be landed and dropped — "0 rows" on the pull screen, which read as
 * QuickBooks returning nothing. It is company-level by nature (QuickBooks gives
 * it no class), so it is filed with the other company totals as statement 'TB':
 * one line per account (debit − credit) plus the two column totals, which the
 * "trial balance balances" check compares.
 */
export function readTrialBalance(report: QboReport): {
  accounts: Array<{ id: string; name: string; net: Decimal }>;
  debits: Decimal;
  credits: Decimal;
} {
  const accounts: Array<{ id: string; name: string; net: Decimal }> = [];
  let debits = new Decimal(0);
  let credits = new Decimal(0);
  let reportedDebits: Decimal | null = null;
  let reportedCredits: Decimal | null = null;

  const walk = (rows: QboRow[] | undefined) => {
    for (const row of rows ?? []) {
      if (row.Rows?.Row) walk(row.Rows.Row);
      if (row.ColData?.length) {
        const [label, debit, credit] = row.ColData;
        const name = (label?.value ?? '').trim();
        if (!name) continue;
        const d = amount(debit);
        const c = amount(credit);
        debits = debits.plus(d);
        credits = credits.plus(c);
        accounts.push({ id: (label?.id ?? name).trim(), name, net: d.minus(c) });
      }
      if (row.Summary?.ColData?.length && /total/i.test(row.Summary.ColData[0]?.value ?? '')) {
        reportedDebits = amount(row.Summary.ColData[1]);
        reportedCredits = amount(row.Summary.ColData[2]);
      }
    }
  };
  walk(report.Rows?.Row);

  // QuickBooks' own TOTAL row wins when it is there: it is what an accountant
  // sees at the foot of the report.
  return {
    accounts,
    debits: reportedDebits ?? debits,
    credits: reportedCredits ?? credits,
  };
}

async function conformTrialBalance(
  db: Database,
  loadRunId: string,
  month: string,
  report: QboReport,
  notes: string[],
): Promise<number> {
  const { accounts, debits, credits } = readTrialBalance(report);
  if (!accounts.length) {
    notes.push(`${month.slice(0, 7)}: QuickBooks returned a trial balance with no accounts.`);
    return 0;
  }

  const lines: Record<string, Decimal> = { total_debits: debits, total_credits: credits };
  for (const account of accounts) {
    const key = `account:${account.id}`;
    lines[key] = (lines[key] ?? new Decimal(0)).plus(account.net);
  }
  const written = await writeCompanyTotals(db, loadRunId, month, 'TB', lines);

  if (!debits.minus(credits).abs().lte(0.01)) {
    notes.push(
      `${month.slice(0, 7)}: the trial balance does not balance — debits ${debits.toFixed(2)}, ` +
        `credits ${credits.toFixed(2)}.`,
    );
  }
  return written;
}

/**
 * The class list.
 *
 * Nothing is written: classes map to divisions, and inventing that mapping is
 * exactly what §3 forbids. What this does is report which classes have no
 * division, which is the alert the spec asks for.
 */
async function checkClasses(
  db: Database,
  payload: QboQueryResponse,
): Promise<{ unmapped: string[]; recorded: number; active: number }> {
  const classes = payload.QueryResponse?.Class ?? [];
  if (!classes.length) return { unmapped: [], recorded: 0, active: 0 };

  const lookup = await divisionLookup(db);
  const unmapped: string[] = [];

  for (const entry of classes) {
    if (entry.Active === false) continue;

    const name = entry.Name ?? entry.Id ?? 'unnamed';
    // If a refused load already recorded this class under its name, keep that
    // row rather than creating a second one under the id. One class, one row,
    // one decision — whichever route noticed it first.
    const already = await findClassRow(db, entry.Id ?? name) ?? await findClassRow(db, name);
    const key = already?.classKey ?? (entry.Id ?? name).trim().toLowerCase();

    // Every class QuickBooks holds is recorded, whether or not it is mapped, so
    // the admin screen can list them all rather than only the ones that have
    // already caused a failure. A class already decided keeps its decision:
    // this notices classes, it does not overrule people.
    await db
      .insert(t.dimClassMap)
      .values({
        classKey: key,
        classId: entry.Id ?? null,
        className: name,
        decision: resolveDivision(lookup, entry.Id, entry.Name) ? 'MAPPED' : 'UNMAPPED',
        divisionCode: resolveDivision(lookup, entry.Id, entry.Name),
      })
      // Only the identifying fields are refreshed. A decision somebody made is
      // never overwritten by a later class-list load — this notices classes, it
      // does not overrule people.
      .onConflictDoUpdate({
        target: t.dimClassMap.classKey,
        set: { className: name, classId: entry.Id ?? null },
      });

    if (!resolveDivision(lookup, entry.Id, entry.Name) && !isExcluded(lookup, entry.Id, entry.Name)) {
      unmapped.push(name);
    }
  }

  return {
    unmapped,
    recorded: classes.length,
    active: classes.filter((entry) => entry.Active !== false).length,
  };
}

// ---------------------------------------------------------------------------
// HubSpot
// ---------------------------------------------------------------------------

interface HubspotObject {
  id: string;
  properties?: Record<string, string | null>;
  propertiesWithHistory?: Record<
    string,
    Array<{ value?: string; timestamp?: string }> | undefined
  >;
  associations?: Record<string, { results?: Array<{ id?: string; type?: string }> }>;
}

function date(value: string | null | undefined): Date | null {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * Deal attribution to a division.
 *
 * §14.3 open item 2. Until Westport confirms the rule, a deal has no division
 * and the sales and marketing dashboards report at ARG Total only — which they
 * already do, and say so. Inventing an attribution rule here would move revenue
 * between divisional P&Ls and be invisible at ARG Total, which is the error that
 * survives for a year.
 */
function dealDivision(
  properties: Record<string, string | null> | undefined,
  lookup: DivisionLookup,
): string | null {
  const property = process.env.HUBSPOT_DIVISION_PROPERTY;
  if (!property) return null;

  const raw = properties?.[property];
  if (!raw) return null;

  return lookup.byKey.get(raw.trim().toLowerCase()) ?? null;
}

/**
 * HubSpot's owners, as a map from owner id to a person's name.
 *
 * The salesperson leaderboard is grouped by this name. Read from the owner rows
 * already loaded, so a deals pull does not depend on the order the entities were
 * fetched in — and a deal whose owner is not among them keeps whatever name it
 * had rather than being demoted to Unassigned by a partial load.
 */
async function ownerNameMap(db: Database): Promise<Map<string, string>> {
  const map = new Map<string, string>();

  // Owners land in raw_payload: they are reference data about people, not a
  // fact, and the leaderboard needs only the name against the id.
  // Oldest first, so where an owner appears in more than one stored pull the
  // most recent name is the one kept.
  const rows = await db
    .select({ payload: t.rawPayload.payload })
    .from(t.rawPayload)
    .where(eq(t.rawPayload.entity, '/crm/v3/owners'))
    .orderBy(t.rawPayload.fetchedAt);

  for (const row of rows) {
    const owner = row.payload as {
      id?: string;
      firstName?: string;
      lastName?: string;
      email?: string;
    };
    if (!owner?.id) continue;

    const name = [owner.firstName, owner.lastName].filter(Boolean).join(' ').trim();
    map.set(owner.id, name || owner.email || `Owner ${owner.id}`);
  }

  // Names already attributed to deals fill any gap, so a deals-only refresh
  // never blanks a leaderboard that was populated by an earlier owners load.
  for (const row of await db
    .selectDistinct({ ownerId: t.factDeal.ownerId, ownerName: t.factDeal.ownerName })
    .from(t.factDeal)
    .where(sql`${t.factDeal.ownerName} is not null`)) {
    if (row.ownerId && row.ownerName && !map.has(row.ownerId)) {
      map.set(row.ownerId, row.ownerName);
    }
  }

  return map;
}


// ---------------------------------------------------------------------------
// QuickBooks billing by customer
// ---------------------------------------------------------------------------

/** Mailbox providers: a shared one says nothing about which company a customer is. */
const GENERIC_EMAIL_DOMAINS = new Set([
  'gmail.com', 'yahoo.com', 'outlook.com', 'hotmail.com', 'aol.com', 'icloud.com', 'me.com',
  'live.com', 'msn.com', 'comcast.net', 'att.net', 'verizon.net', 'protonmail.com', 'ymail.com',
]);

/** "https://www.Acme.com/about" or "ap@acme.com" → "acme.com". */
export function domainOf(value: string | null | undefined): string | null {
  if (!value) return null;
  let text = value.trim().toLowerCase();
  if (!text) return null;
  if (text.includes('@')) text = text.split('@').pop() ?? '';
  text = text.replace(/^[a-z]+:\/\//, '').replace(/^www\./, '');
  text = text.split(/[/?#:]/)[0] ?? '';
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(text)) return null;
  return text;
}

async function conformQboCustomers(
  db: Database,
  loadRunId: string,
  pages: unknown[],
  notes: string[],
): Promise<number> {
  type QboCustomer = {
    Id?: string;
    DisplayName?: string;
    CompanyName?: string;
    FullyQualifiedName?: string;
    ParentRef?: { value?: string };
    PrimaryEmailAddr?: { Address?: string };
    WebAddr?: { URI?: string };
    Active?: boolean;
    MetaData?: { CreateTime?: string };
  };
  const customers = pages.flatMap(
    (page) => ((page as { QueryResponse?: { Customer?: QboCustomer[] } }).QueryResponse?.Customer ?? []),
  );

  let written = 0;
  for (let index = 0; index < customers.length; index += 200) {
    const rows = customers
      .slice(index, index + 200)
      .filter((customer) => customer.Id && customer.DisplayName)
      .map((customer) => {
        const email = domainOf(customer.PrimaryEmailAddr?.Address);
        return {
          customerId: customer.Id!,
          displayName: customer.DisplayName!,
          companyName: customer.CompanyName?.trim() || null,
          fullyQualifiedName: customer.FullyQualifiedName ?? null,
          parentId: customer.ParentRef?.value ?? null,
          emailDomain: email && !GENERIC_EMAIL_DOMAINS.has(email) ? email : null,
          webDomain: domainOf(customer.WebAddr?.URI),
          active: customer.Active !== false,
          // The calendar day as QuickBooks states it, in the company's own time zone.
          createdOn: customer.MetaData?.CreateTime?.match(/^\d{4}-\d{2}-\d{2}/)?.[0] ?? null,
          loadRunId,
        };
      });
    if (!rows.length) continue;
    await db
      .insert(t.dimQboCustomer)
      .values(rows)
      .onConflictDoUpdate({
        target: t.dimQboCustomer.customerId,
        set: {
          displayName: sql`excluded.display_name`,
          companyName: sql`excluded.company_name`,
          fullyQualifiedName: sql`excluded.fully_qualified_name`,
          parentId: sql`excluded.parent_id`,
          emailDomain: sql`excluded.email_domain`,
          webDomain: sql`excluded.web_domain`,
          active: sql`excluded.active`,
          // Set once: a read without the field never blanks a day already known.
          createdOn: sql`coalesce(excluded.created_on, ${t.dimQboCustomer.createdOn})`,
          loadRunId: sql`excluded.load_run_id`,
        },
      });
    written += rows.length;
  }
  notes.push(`${written.toLocaleString()} QuickBooks customers, including inactive ones and sub-customers.`);
  return written;
}

async function conformInvoices(
  db: Database,
  loadRunId: string,
  pages: unknown[],
  notes: string[],
): Promise<number> {
  type QboBilling = {
    Id?: string;
    DocNumber?: string;
    TxnDate?: string;
    CustomerRef?: { value?: string; name?: string };
    TotalAmt?: number;
    Balance?: number;
    TxnTaxDetail?: { TotalTax?: number };
    MetaData?: { LastUpdatedTime?: string };
  };

  let invoices = 0;
  let credits = 0;
  for (const page of pages) {
    const { kind, rows } = page as { kind: 'Invoice' | 'CreditMemo'; rows: QboBilling[] };
    const sign = kind === 'CreditMemo' ? -1 : 1;
    const values = (rows ?? [])
      .filter((row) => row.Id && row.TxnDate && row.CustomerRef?.value)
      .map((row) => {
        const total = new Decimal(row.TotalAmt ?? 0);
        const tax = new Decimal(row.TxnTaxDetail?.TotalTax ?? 0);
        return {
          invoiceKey: `${kind === 'CreditMemo' ? 'CM' : 'INV'}:${row.Id}`,
          kind,
          docNumber: row.DocNumber ?? null,
          customerId: row.CustomerRef!.value!,
          customerName: row.CustomerRef!.name ?? null,
          txnDate: row.TxnDate!.slice(0, 10),
          total: total.times(sign).toFixed(4),
          tax: tax.times(sign).toFixed(4),
          billed: total.minus(tax).times(sign).toFixed(4),
          balance: new Decimal(row.Balance ?? 0).times(sign).toFixed(4),
          lastUpdated: date(row.MetaData?.LastUpdatedTime),
          loadRunId,
        };
      });
    for (let index = 0; index < values.length; index += 500) {
      const chunk = values.slice(index, index + 500);
      await db
        .insert(t.factInvoice)
        .values(chunk)
        .onConflictDoUpdate({
          target: t.factInvoice.invoiceKey,
          set: {
            docNumber: sql`excluded.doc_number`,
            customerId: sql`excluded.customer_id`,
            customerName: sql`excluded.customer_name`,
            txnDate: sql`excluded.txn_date`,
            total: sql`excluded.total`,
            tax: sql`excluded.tax`,
            billed: sql`excluded.billed`,
            balance: sql`excluded.balance`,
            lastUpdated: sql`excluded.last_updated`,
            loadRunId: sql`excluded.load_run_id`,
          },
        });
    }
    if (kind === 'CreditMemo') credits += values.length;
    else invoices += values.length;
  }
  notes.push(
    `${invoices.toLocaleString()} invoice${invoices === 1 ? '' : 's'} and ${credits.toLocaleString()} credit memo${credits === 1 ? '' : 's'} imported, by customer.`,
  );
  return invoices + credits;
}

/**
 * HubSpot users, as a map from user id to a person's name.
 *
 * "Created by" on a deal is a user id, which is a different number from the
 * owner id the same person carries. Each owner record holds both, so the name
 * comes from there.
 */
async function userNameMap(db: Database): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  const rows = await db
    .select({ payload: t.rawPayload.payload })
    .from(t.rawPayload)
    .where(eq(t.rawPayload.entity, '/crm/v3/owners'))
    .orderBy(t.rawPayload.fetchedAt);

  for (const row of rows) {
    const owner = row.payload as {
      userId?: number | string;
      firstName?: string;
      lastName?: string;
      email?: string;
    };
    if (owner?.userId === undefined || owner.userId === null) continue;
    const name = [owner.firstName, owner.lastName].filter(Boolean).join(' ').trim();
    map.set(String(owner.userId), name || owner.email || `User ${owner.userId}`);
  }
  return map;
}

/** HubSpot's field list for an object, as last loaded. Empty when never loaded. */
async function fieldCatalog(
  db: Database,
  object: HubspotObjectType,
): Promise<HubspotPropertyDefinition[]> {
  const rows = await db
    .select()
    .from(t.dimHubspotProperty)
    .where(eq(t.dimHubspotProperty.objectType, object));
  return rows.map((row) => ({
    name: row.name,
    label: row.label,
    type: row.type,
    fieldType: row.fieldType,
    groupName: row.groupName,
    options: (row.options as HubspotPropertyDefinition['options']) ?? null,
  }));
}

/** Field definitions, replaced whole per object so a deleted field does not linger. */
async function conformProperties(
  db: Database,
  loadRunId: string,
  records: Array<{ payload: unknown }>,
  notes: string[],
): Promise<number> {
  const byObject = new Map<HubspotObjectType, HubspotPropertyDefinition[]>();
  for (const record of records) {
    const field = record.payload as HubspotPropertyDefinition & { objectType?: HubspotObjectType };
    if (!field?.name || !field.objectType) continue;
    const list = byObject.get(field.objectType) ?? [];
    list.push(field);
    byObject.set(field.objectType, list);
  }

  let written = 0;
  for (const [object, fields] of byObject) {
    await db.delete(t.dimHubspotProperty).where(eq(t.dimHubspotProperty.objectType, object));
    const rows = fields.map((field) => ({
      objectType: object,
      name: field.name,
      label: field.label ?? field.name,
      type: field.type ?? null,
      fieldType: field.fieldType ?? null,
      groupName: field.groupName ?? null,
      options: field.options?.length
        ? field.options.map((option) => ({ label: option.label, value: option.value }))
        : null,
      loadRunId,
    }));
    for (let index = 0; index < rows.length; index += 200) {
      await db.insert(t.dimHubspotProperty).values(rows.slice(index, index + 200));
    }
    written += rows.length;
  }

  // Say which field each definition resolved to, so a reader of the pull log
  // can see what the leadership review is reading without opening HubSpot.
  for (const spec of Object.values(LEADERSHIP_FIELDS)) {
    const hit = findField(spec, byObject.get(spec.object));
    notes.push(
      hit
        ? `${spec.label} (${spec.object === 'deals' ? 'deal' : 'contact'}) is read from HubSpot's \`${hit.name}\` field.`
        : `No ${spec.object === 'deals' ? 'deal' : 'contact'} field is labelled “${spec.label}” in HubSpot, so the charts defined on it will read as not available until one exists.`,
    );
  }
  return written;
}

/**
 * Where a deal came from, from whichever property this portal records it on.
 *
 * HubSpot has no standard field for it. ARG uses `zoho_lead_source`, carried
 * over from the CRM they migrated off; a portal built inside HubSpot would use
 * `deal_source`. The candidates are tried in a fixed order and the first one
 * actually present on the record wins, so a portal that later adds the native
 * field does not silently change what the attribution panel is reading —
 * whichever it finds, it finds the same one for every deal in the same load.
 *
 * Null when none is set, which the dashboard shows as "Not recorded" rather
 * than folding into Other. Unattributed pipeline is a thing leadership needs to
 * see the size of.
 */
function sourceLabel(properties: Record<string, string | null | undefined>): string | null {
  for (const candidate of ['zoho_lead_source', 'deal_source', 'lead_source']) {
    const value = properties[candidate]?.trim();
    if (value) return value;
  }
  return null;
}

async function conformDeals(
  db: Database,
  loadRunId: string,
  records: HubspotObject[],
  lookup: DivisionLookup,
): Promise<number> {
  const ownerNames = await ownerNameMap(db);
  const userNames = await userNameMap(db);
  const stageLabels = await stageLabelMap(db);
  const catalog = await fieldCatalog(db, 'deals');

  let written = 0;

  for (const record of records) {
    const p = record.properties ?? {};
    const createdBy = p[DEAL_CREATED_BY]?.trim() || null;
    const values = {
      dealId: record.id,
      divisionCode: dealDivision(p, lookup),
      dealName: p.dealname ?? null,
      amount: new Decimal(p.amount || '0').toFixed(4),
      dealstage: p.dealstage ?? null,
      pipeline: p.pipeline ?? null,
      isClosedWon: p.hs_is_closed_won === 'true',
      isClosed: p.hs_is_closed === 'true',
      createdate: date(p.createdate),
      closedate: date(p.closedate),
      enteredProposalAt: stageEntry(record, stageLabels, /proposal|quote/i),
      ownerId: p.hubspot_owner_id ?? null,
      ownerName: ownerNames.get(p.hubspot_owner_id ?? '') ?? null,
      sourceLabel: sourceLabel(p),
      dealType: p.dealtype ?? null,
      lineOfBusiness: readField(LEADERSHIP_FIELDS.lineOfBusiness, p, catalog),
      complianceReviewCompletedAt: date(
        readField(LEADERSHIP_FIELDS.complianceReviewCompleted, p, catalog),
      ),
      estimatedCloseDate: date(readField(LEADERSHIP_FIELDS.estimatedCloseDate, p, catalog)),
      createdByUserId: createdBy,
      createdByName: createdBy ? (userNames.get(createdBy) ?? null) : null,
      companyId: record.associations?.companies?.results?.[0]?.id ?? null,
      contactId: null,
      loadRunId,
    };

    await db
      .insert(t.factDeal)
      .values(values)
      .onConflictDoUpdate({ target: t.factDeal.dealId, set: values });

    written += 1;

    // §5.2: New Proposals Sent needs the timestamp a deal ENTERED a stage, not
    // its current stage. The history is replaced wholesale per deal so a
    // corrected stage change in HubSpot does not leave a stale entry behind.
    const history = record.propertiesWithHistory?.dealstage ?? [];
    if (history.length) {
      await db.delete(t.factDealStageHistory).where(eq(t.factDealStageHistory.dealId, record.id));

      const seen = new Set<string>();
      const rows = history
        .map((entry) => ({
          stage: entry.value ?? '',
          enteredAt: date(entry.timestamp),
        }))
        .filter((entry): entry is { stage: string; enteredAt: Date } =>
          Boolean(entry.stage && entry.enteredAt),
        )
        .filter((entry) => {
          const key = `${entry.stage}|${entry.enteredAt.toISOString()}`;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        })
        .map((entry) => ({
          dealId: record.id,
          stage: entry.stage,
          enteredAt: entry.enteredAt,
          loadRunId,
        }));

      if (rows.length) await db.insert(t.factDealStageHistory).values(rows);
    }
  }

  return written;
}

/**
 * The earliest time a deal entered a stage whose NAME mentions a proposal.
 *
 * The name, not the id. This matched against the raw stage value before, which
 * works only where the id happens to read like a word — true of HubSpot's
 * defaults and of the seeded dataset, and false of ARG's real portal, where the
 * Proposal stage carries the id `presentationscheduled`. So New Proposals Sent
 * was null for every live deal while the seeded dashboard showed a healthy
 * figure: a bug that could only appear once real data arrived.
 *
 * Labels come from dim_deal_stage, loaded first. A stage whose label is unknown
 * falls back to matching the id, which is no worse than before and still catches
 * a default pipeline.
 */
function stageEntry(
  record: HubspotObject,
  labels: Map<string, string>,
  pattern: RegExp,
): Date | null {
  const history = record.propertiesWithHistory?.dealstage ?? [];
  const entries = history
    .filter((entry) => {
      const stage = entry.value ?? '';
      return pattern.test(labels.get(stage) ?? stage);
    })
    .map((entry) => date(entry.timestamp))
    .filter((value): value is Date => value !== null)
    .sort((a, b) => a.getTime() - b.getTime());

  return entries[0] ?? null;
}

/** Stage id -> label, so downstream code can match on names people recognise. */
async function stageLabelMap(db: Database): Promise<Map<string, string>> {
  const rows = await db
    .select({ stageId: t.dimDealStage.stageId, label: t.dimDealStage.label })
    .from(t.dimDealStage);
  return new Map(rows.map((row) => [row.stageId, row.label]));
}

/**
 * When a contact reached a lifecycle stage.
 *
 * HubSpot documents `hs_lifecyclestage_marketingqualifiedlead_date` and its
 * siblings, and in ARG's portal every one of them is empty — checked across a
 * hundred contacts, none carried a value. Only `lifecyclestage` itself is set.
 * So the transition exists only in that property's history, and the first time
 * a contact entered a stage is the earliest history entry naming it.
 *
 * This is also why leads-by-month has read as empty: `became_lead_date` was
 * reading one of those absent fields, so every contact had a null date and the
 * marketing dashboard counted nothing while the seed showed a full chart.
 */
function lifecycleEntry(record: HubspotObject, stage: string): Date | null {
  const history = record.propertiesWithHistory?.lifecyclestage ?? [];
  const entries = history
    .filter((entry) => (entry.value ?? '').toLowerCase() === stage)
    .map((entry) => date(entry.timestamp))
    .filter((value): value is Date => value !== null)
    .sort((a, b) => a.getTime() - b.getTime());

  return entries[0] ?? null;
}

async function conformContacts(
  db: Database,
  loadRunId: string,
  records: HubspotObject[],
): Promise<number> {
  const catalog = await fieldCatalog(db, 'contacts');
  let written = 0;

  for (const record of records) {
    const p = record.properties ?? {};
    const values = {
      contactId: record.id,
      divisionCode: null,
      lifecycleStage: p.lifecyclestage ?? null,
      originalSource: p.hs_analytics_source ?? null,
      createdate: date(p.createdate),
      // The documented field first, because a portal that populates it gives a
      // cleaner answer than history does; history when it does not.
      becameLeadDate: date(p.hs_lifecyclestage_lead_date) ?? lifecycleEntry(record, 'lead'),
      becameCustomerDate:
        date(p.hs_lifecyclestage_customer_date) ?? lifecycleEntry(record, 'customer'),
      becameMqlDate: lifecycleEntry(record, 'marketingqualifiedlead'),
      becameSqlDate: lifecycleEntry(record, 'salesqualifiedlead'),
      leadSource: readField(LEADERSHIP_FIELDS.contactLeadSource, p, catalog),
      mqlEnteredAt: date(p[CONTACT_MQL_ENTERED]),
      loadRunId,
    };

    await db
      .insert(t.factContact)
      .values(values)
      .onConflictDoUpdate({ target: t.factContact.contactId, set: values });

    written += 1;
  }

  return written;
}

/** Companies, for ICP tier and for matching a booking to billed revenue. */
async function conformCompanies(
  db: Database,
  loadRunId: string,
  records: HubspotObject[],
): Promise<number> {
  const ownerNames = await ownerNameMap(db);

  // One statement per few hundred companies, not one each: the portal holds
  // tens of thousands. The last copy of a company in the batch wins.
  const byId = new Map<string, typeof t.factCompany.$inferInsert>();
  for (const record of records) {
    const p = record.properties ?? {};
    byId.set(record.id, {
      companyId: record.id,
      name: p.name ?? null,
      icpTier: p.hs_ideal_customer_profile ?? null,
      domain: p.domain ?? null,
      ownerId: p.hubspot_owner_id || null,
      ownerName: ownerNames.get(p.hubspot_owner_id ?? '') ?? null,
      divisionCode: null,
      loadRunId,
    });
  }
  const rows = [...byId.values()];
  for (let index = 0; index < rows.length; index += 300) {
    await db
      .insert(t.factCompany)
      .values(rows.slice(index, index + 300))
      .onConflictDoUpdate({
        target: t.factCompany.companyId,
        set: {
          name: sql`excluded.name`,
          icpTier: sql`excluded.icp_tier`,
          domain: sql`excluded.domain`,
          ownerId: sql`excluded.owner_id`,
          ownerName: sql`excluded.owner_name`,
          divisionCode: sql`excluded.division_code`,
          loadRunId: sql`excluded.load_run_id`,
        },
      });
  }

  return records.length;
}

/** Stage ids and the names behind them. Loaded before deals, and read by them. */
async function conformDealStages(
  db: Database,
  loadRunId: string,
  records: unknown[],
): Promise<number> {
  let written = 0;

  for (const record of records) {
    const pipeline = record as {
      id?: string;
      label?: string;
      stages?: Array<{
        id?: string;
        label?: string;
        displayOrder?: number;
        metadata?: { isClosed?: string | boolean; probability?: string };
      }>;
    };
    if (!pipeline.id) continue;

    for (const stage of pipeline.stages ?? []) {
      if (!stage.id || !stage.label) continue;

      const isClosed =
        stage.metadata?.isClosed === true || String(stage.metadata?.isClosed) === 'true';
      // HubSpot marks a won stage with probability 1 and a lost one with 0.
      const isWon = isClosed && Number(stage.metadata?.probability ?? 0) === 1;

      const values = {
        stageId: stage.id,
        label: stage.label,
        pipelineId: pipeline.id,
        pipelineLabel: pipeline.label ?? pipeline.id,
        displayOrder: stage.displayOrder ?? 0,
        isClosed,
        isWon,
        loadRunId,
      };

      await db
        .insert(t.dimDealStage)
        .values(values)
        .onConflictDoUpdate({ target: t.dimDealStage.stageId, set: values });

      written += 1;
    }
  }

  return written;
}

async function conformMeetings(
  db: Database,
  loadRunId: string,
  records: HubspotObject[],
): Promise<number> {
  const ownerNames = await ownerNameMap(db);
  let written = 0;

  for (const record of records) {
    const p = record.properties ?? {};
    const meetingDate = date(p.hs_meeting_start_time);
    // A meeting with no start time cannot be counted in a period, and counting
    // it in the wrong one would overstate Meetings Completed for that month.
    if (!meetingDate) continue;

    const values = {
      meetingId: record.id,
      divisionCode: null,
      meetingDate,
      outcome: p.hs_meeting_outcome ?? null,
      // Left null rather than bucketed into "Other": a meeting HubSpot has no
      // type for is a gap in how the team logs meetings, and the dashboard says
      // so. Folding it into a named category would hide the gap and inflate
      // whichever category absorbed it.
      activityType: p.hs_activity_type?.trim() || null,
      ownerId: p.hubspot_owner_id ?? null,
      ownerName: ownerNames.get(p.hubspot_owner_id ?? '') ?? null,
      associatedDealId: record.associations?.deals?.results?.[0]?.id ?? null,
      loadRunId,
    };

    await db
      .insert(t.factMeeting)
      .values(values)
      .onConflictDoUpdate({ target: t.factMeeting.meetingId, set: values });

    written += 1;
  }

  return written;
}

// ---------------------------------------------------------------------------
// Google Sheets
// ---------------------------------------------------------------------------

/**
 * The budget and headcount sheets.
 *
 * The layout expected is the one a budget sheet already has: a header row whose
 * first columns name the division and the line item, and whose remaining columns
 * are months. Headers are matched loosely — "Division", "division", "Div" — and
 * month columns are recognised from their value, so renaming a tab or reordering
 * months does not break the load.
 *
 * A sheet whose header row cannot be found is reported as such rather than
 * loaded as zeroes. A budget of zero and a budget that failed to load look
 * identical on a variance chart, and one of them is a lie.
 */
interface SheetTable {
  headerIndex: number;
  divisionColumn: number;
  lineItemColumn: number | null;
  months: Array<{ index: number; month: string }>;
}

/** Recognises 2026-03, 3/1/2026, "Mar 2026" and a Sheets serial date. */
export function parseMonthHeader(value: unknown): string | null {
  if (value === null || value === undefined) return null;

  if (typeof value === 'number' && value > 20000 && value < 80000) {
    // Google serial dates count from 30 December 1899.
    const epoch = Date.UTC(1899, 11, 30);
    const parsed = new Date(epoch + value * 86_400_000);
    return `${parsed.getUTCFullYear()}-${String(parsed.getUTCMonth() + 1).padStart(2, '0')}-01`;
  }

  const text = String(value).trim();
  if (!text) return null;

  const iso = text.match(/^(\d{4})-(\d{1,2})(?:-\d{1,2})?$/);
  if (iso) return `${iso[1]}-${String(Number(iso[2])).padStart(2, '0')}-01`;

  const parsed = new Date(`${text} 1, 2000`.replace(/\s+1, 2000$/, ' 1, 2000'));
  const named = text.match(/^([A-Za-z]{3,9})[\s-]+(\d{4})$/);
  if (named) {
    const monthIndex = new Date(`${named[1]} 1, 2000`).getMonth();
    if (!Number.isNaN(monthIndex)) {
      return `${named[2]}-${String(monthIndex + 1).padStart(2, '0')}-01`;
    }
  }

  const slashed = text.match(/^(\d{1,2})\/(?:\d{1,2}\/)?(\d{4})$/);
  if (slashed) return `${slashed[2]}-${String(Number(slashed[1])).padStart(2, '0')}-01`;

  void parsed;
  return null;
}

/**
 * Is this row a HEADER, or a row of data that happens to contain a keyword?
 *
 * ARG's sheet is why this exists. Its layout is one row per month per division,
 * with a "Row Type" column whose value is literally "Division". The old detector
 * looked for any cell matching /^div(ision)?$/ and found it — in the DATA. It
 * then scanned that data row for month columns, hit the Excel serial in "Month
 * Start" and the raw figures, and read revenue and headcount numbers as dates.
 *
 * A header row is mostly words. Requiring that is what stops a data row being
 * mistaken for one, and it is checked before anything else is believed.
 */
function looksLikeHeaderRow(row: string[]): boolean {
  const filled = row.map((cell) => String(cell ?? '').trim()).filter(Boolean);
  if (filled.length < 2) return false;

  const numeric = filled.filter((cell) => /^[$(]?-?[\d,.]+%?\)?$/.test(cell)).length;
  // A header may legitimately carry a year or a date as a column title, so this
  // is a majority test rather than an absolute one.
  return numeric * 2 < filled.length;
}

/** A column whose header names one of the five reporting concepts. */
// A forecast log prefixes its figures — "FC Revenue" beside "Act Revenue" — so
// the forecast prefix is accepted and an actuals column never is.
const FORECAST_PREFIX = String.raw`(?:(?:fc|fcst|forecast(?:ed)?)\s+)?`;
const LONG_VALUE_COLUMNS: Array<{ line: 'revenue' | 'cogs' | 'opex'; pattern: RegExp }> = [
  { line: 'revenue', pattern: new RegExp(`^${FORECAST_PREFIX}revenue\\b`, 'i') },
  { line: 'cogs', pattern: new RegExp(`^${FORECAST_PREFIX}(cogs|cost of (goods|sales))\\b`, 'i') },
  { line: 'opex', pattern: new RegExp(`^${FORECAST_PREFIX}(opex|operating expenses?)\\b`, 'i') },
];

export interface LongSheetTable {
  headerIndex: number;
  monthColumn: number;
  yearColumn: number | null;
  divisionColumn: number;
  rowTypeColumn: number | null;
  /** Reporting line -> the column carrying its figure. */
  valueColumns: Array<{ line: 'revenue' | 'cogs' | 'opex'; index: number }>;
  headcountColumn: number | null;
}

/**
 * The LONG layout: one row per month per division, values across the columns.
 *
 * This is the shape ARG's connector workbook actually uses, and the shape a
 * spreadsheet ends up in whenever somebody maintains it as a list rather than a
 * grid. It is detected before the wide layout because a long sheet also contains
 * a Division column, so the wide detector would half-match it and read the wrong
 * cells — which is exactly what happened.
 */
export function findLongSheetTable(values: string[][]): LongSheetTable | null {
  for (let index = 0; index < Math.min(values.length, 15); index++) {
    const row = (values[index] ?? []).map((cell) => String(cell ?? '').trim());
    if (!looksLikeHeaderRow(row)) continue;

    const lowered = row.map((cell) => cell.toLowerCase());

    const divisionColumn = lowered.findIndex((cell) => /^div(ision)?$/.test(cell));
    if (divisionColumn === -1) continue;

    // A month column names the month, rather than being one month's figures.
    const monthColumn = lowered.findIndex((cell) => /^(month|period|month name)$/.test(cell));
    if (monthColumn === -1) continue;

    const yearColumn = lowered.findIndex((cell) => /^(year|fiscal year|fy)$/.test(cell));
    const rowTypeColumn = lowered.findIndex((cell) => /^(row ?type|type|level)$/.test(cell));

    const valueColumns = LONG_VALUE_COLUMNS.flatMap(({ line, pattern }) => {
      const column = row.findIndex((cell) => pattern.test(cell));
      return column === -1 ? [] : [{ line, index: column }];
    });

    const headcountColumn = row.findIndex((cell) => /^head\s*count\b|^fte\b/i.test(cell));

    if (!valueColumns.length && headcountColumn === -1) continue;

    return {
      headerIndex: index,
      monthColumn,
      yearColumn: yearColumn === -1 ? null : yearColumn,
      divisionColumn,
      rowTypeColumn: rowTypeColumn === -1 ? null : rowTypeColumn,
      valueColumns,
      headcountColumn: headcountColumn === -1 ? null : headcountColumn,
    };
  }

  return null;
}

/**
 * A month from a name plus a year held in a separate column.
 *
 * "JAN" alone is not a month — it is a month NAME. Pairing it with the Year
 * column is what makes it one, and refusing to guess the year is what stops a
 * 2026 budget quietly loading against the current calendar year.
 */
export function monthFromNameAndYear(name: unknown, year: unknown): string | null {
  const text = String(name ?? '').trim();
  const yearText = String(year ?? '').trim();
  if (!text || !/^\d{4}$/.test(yearText)) return null;

  const months = [
    'jan', 'feb', 'mar', 'apr', 'may', 'jun',
    'jul', 'aug', 'sep', 'oct', 'nov', 'dec',
  ];
  const index = months.indexOf(text.slice(0, 3).toLowerCase());
  if (index === -1) return null;

  return `${yearText}-${String(index + 1).padStart(2, '0')}-01`;
}

export function findSheetTable(values: string[][]): SheetTable | null {
  for (let index = 0; index < Math.min(values.length, 10); index++) {
    const row = values[index] ?? [];
    // Checked first: a data row carrying the word "Division" in a Row Type
    // column is not a header, and believing it was is what read ARG's revenue
    // figures as dates.
    if (!looksLikeHeaderRow(row.map((cell) => String(cell ?? '')))) continue;

    const lowered = row.map((cell) => String(cell ?? '').trim().toLowerCase());

    const divisionColumn = lowered.findIndex((cell) => /^div(ision)?$/.test(cell));
    if (divisionColumn === -1) continue;

    const lineItemColumn = lowered.findIndex((cell) => /^(line ?item|line|item|metric)$/.test(cell));

    const months: Array<{ index: number; month: string }> = [];
    row.forEach((cell, columnIndex) => {
      if (columnIndex === divisionColumn || columnIndex === lineItemColumn) return;
      const month = parseMonthHeader(cell);
      if (month) months.push({ index: columnIndex, month });
    });

    // Two months, not one. A single "month" in a header row is far more often a
    // stray year or an id than a genuine one-month report.
    if (months.length >= 2) {
      return { headerIndex: index, divisionColumn, lineItemColumn, months };
    }
  }

  return null;
}

const MONTH_NAMES = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** "JAN", "Jan", "January" — a month NAME with no year. */
function monthNameIndex(value: unknown): number {
  const text = String(value ?? '').trim().toLowerCase();
  if (!/^[a-z]{3,9}\.?$/.test(text)) return -1;
  const index = MONTH_NAMES.indexOf(text.slice(0, 3));
  if (index === -1) return -1;
  // "Mar" and "March" are months; "Marketing" is not.
  const full = new Date(Date.UTC(2000, index, 1)).toLocaleString('en-US', { month: 'long', timeZone: 'UTC' });
  return full.toLowerCase().startsWith(text.replace(/\.$/, '')) ? index : -1;
}

/** Which reporting line a section title names; null for derived lines (GP, NOI). */
function sectionLine(title: string): 'revenue' | 'cogs' | 'opex' | null {
  const text = title.trim().toLowerCase();
  // Derived lines are recomputed, never imported: loading GP beside revenue and
  // COGS would let the identity drift the moment someone edits one cell.
  if (/\b(gp|gross profit|noi|net|ebitda|margin|profit)\b/.test(text)) return null;
  if (/\bcogs\b|cost of (goods|sales|revenue)/.test(text)) return 'cogs';
  if (/\bop\s*ex\b|operating expense/.test(text)) return 'opex';
  if (/\brev(enue)?s?\b|\bsales\b/.test(text)) return 'revenue';
  return null;
}

export interface SectionedCell<Line extends string = 'revenue' | 'cogs' | 'opex'> {
  periodMonth: string;
  divisionLabel: string;
  lineItem: Line;
  amount: string;
}

/**
 * The SECTIONED layout: a title row naming the line ("Monthly Rev $",
 * "COGS Budget (10X Plan)"), then a Divisions × JAN…DEC grid under it, repeated
 * for each line.
 *
 * This is how ARG's own FP&A workbook lays out both the Monthly Budget and the
 * 10X plan, and neither of the other readers could see it: the header says
 * "Divisions", not "Division", and its months are bare names with the year held
 * elsewhere — in the sheet title ("Budget - 2026") or in a row of years above
 * the months (the 10X plan runs 2026 to 2028 across one row). So every budget
 * pull failed with "no header row this can read" on a sheet that was full.
 *
 * The year is never guessed: a month column with no year above it and no year
 * in the title is not read.
 */
export function readSectionedGrid(values: unknown[][]): { cells: SectionedCell[]; sections: string[] } | null {
  return readSections(values, sectionLine, null);
}

/**
 * The same layout for headcount: a Divisions × JAN…DEC grid of people, under a
 * "Headcount" title or under no title at all.
 */
export function readHeadcountGrid(values: unknown[][]): { cells: SectionedCell<'headcount'>[]; sections: string[] } | null {
  return readSections(
    values,
    (title) => (/head\s*count|\bfte\b|employees?|staff|people/i.test(title) ? 'headcount' : null),
    'headcount',
  );
}

function readSections<Line extends string>(
  values: unknown[][],
  classify: (title: string) => Line | null,
  /** The line a grid is read as before any title has named one. */
  untitled: Line | null,
): { cells: SectionedCell<Line>[]; sections: string[] } | null {
  const text = (cell: unknown) => String(cell ?? '').trim();

  let titleYear: number | null = null;
  for (const row of values.slice(0, 6)) {
    for (const cell of row ?? []) {
      const match = text(cell).match(/\b(20\d{2})\b/);
      if (match && !/^\d+(\.\d+)?$/.test(text(cell))) {
        titleYear = Number(match[1]);
        break;
      }
    }
    if (titleYear) break;
  }

  const cells: SectionedCell<Line>[] = [];
  const sections: string[] = [];
  let line: Line | null = untitled;
  let titled = false;
  let grid: { divisionColumn: number; months: Array<{ index: number; month: string }> } | null = null;
  let sawHeader = false;

  for (let index = 0; index < values.length; index++) {
    const row = values[index] ?? [];
    const filled = row.map(text).filter(Boolean);

    // A title: one lone piece of text. Starts a new section and forgets the
    // previous grid, so rows can never be read under the wrong line.
    if (filled.length === 1 && !/^-?[\d,.]+$/.test(filled[0]!)) {
      const named = classify(filled[0]!);
      // Before the first title that names a line, an untitled grid keeps its
      // default; once titles are in use, a title naming nothing ends the section.
      if (named || titled) {
        line = named;
        titled = true;
      }
      grid = null;
      if (named) sections.push(filled[0]!);
      continue;
    }

    const divisionColumn = row.findIndex((cell) => /^div(ision)?s?$/i.test(text(cell)));
    const monthColumns = row
      .map((cell, column) => ({ column, month: monthNameIndex(cell) }))
      .filter((entry) => entry.month !== -1);

    if (divisionColumn !== -1 && monthColumns.length >= 2) {
      sawHeader = true;
      // Years from the row above, carried rightward from wherever each one sits
      // (a year labels the block of months that starts under it).
      const above = values[index - 1] ?? [];
      const months: Array<{ index: number; month: string }> = [];
      for (const { column, month } of monthColumns) {
        let year: number | null = null;
        for (let left = column; left >= 0; left--) {
          const candidate = text(above[left]);
          if (/^20\d{2}$/.test(candidate)) {
            year = Number(candidate);
            break;
          }
        }
        year ??= titleYear;
        if (!year) continue;
        months.push({ index: column, month: `${year}-${String(month + 1).padStart(2, '0')}-01` });
      }
      grid = line && months.length ? { divisionColumn, months } : null;
      continue;
    }

    if (!grid || !line) continue;
    const label = text(row[grid.divisionColumn]);
    if (!label) continue;

    for (const month of grid.months) {
      const raw = text(row[month.index]).replace(/[$,\s]/g, '');
      if (!raw || !/^-?\d+(\.\d+)?(e-?\d+)?$/i.test(raw)) continue;
      cells.push({ periodMonth: month.month, divisionLabel: label, lineItem: line, amount: raw });
    }
  }

  return sawHeader ? { cells, sections } : null;
}

function normaliseLineItem(value: string): 'revenue' | 'cogs' | 'opex' | null {
  const text = value.trim().toLowerCase();
  if (/^rev/.test(text) || text.includes('sales')) return 'revenue';
  if (text.includes('cogs') || text.includes('cost of')) return 'cogs';
  if (text.includes('opex') || text.includes('operating expense') || text.includes('expense')) {
    return 'opex';
  }
  return null;
}

/** What each budget scenario is called on screen. */
const SCENARIO_NAMES: Record<string, { name: string; sortOrder: number }> = {
  QBO_BUDGET: { name: 'QuickBooks Budget', sortOrder: 0 },
  MONTHLY_BUDGET: { name: 'FY Operating Budget (Sheets)', sortOrder: 1 },
  TENX: { name: '10X Growth Plan', sortOrder: 2 },
  FORECAST: { name: 'Forecast', sortOrder: 3 },
  UPLOAD_BUDGET: { name: 'Uploaded budget', sortOrder: -1 },
};

/** Creates the scenario on first use, and keeps its description current. */
async function ensureScenario(
  db: Database,
  scenarioCode: string,
  months: string[],
  description?: string,
): Promise<void> {
  const sorted = [...months].sort();
  const meta = SCENARIO_NAMES[scenarioCode] ?? { name: scenarioCode, sortOrder: 9 };
  const [existing] = await db
    .select()
    .from(t.budgetScenario)
    .where(eq(t.budgetScenario.scenarioCode, scenarioCode))
    .limit(1);

  if (!existing) {
    await db.insert(t.budgetScenario).values({
      scenarioCode,
      scenarioName: meta.name,
      description: description ?? null,
      firstMonth: sorted[0]!,
      lastMonth: sorted[sorted.length - 1]!,
      sortOrder: meta.sortOrder,
    });
    return;
  }

  await db
    .update(t.budgetScenario)
    .set({
      ...(description ? { description } : {}),
      firstMonth: sorted[0]! < existing.firstMonth ? sorted[0]! : existing.firstMonth,
      lastMonth: sorted[sorted.length - 1]! > existing.lastMonth ? sorted[sorted.length - 1]! : existing.lastMonth,
    })
    .where(eq(t.budgetScenario.scenarioCode, scenarioCode));
}

async function conformBudget(
  db: Database,
  loadRunId: string,
  scenarioCode: 'MONTHLY_BUDGET' | 'TENX' | 'FORECAST' | 'UPLOAD_BUDGET',
  values: string[][],
  lookup: DivisionLookup,
  source: { system: 'SHEETS' | 'UPLOAD'; description: string } = {
    system: 'SHEETS',
    description: `Google Sheets, loaded ${new Date().toISOString().slice(0, 10)}`,
  },
): Promise<{ written: number; notes: string[] }> {
  const rows: Array<{ periodMonth: string; divisionCode: string; lineItem: 'revenue' | 'cogs' | 'opex'; amount: Decimal }> = [];
  const unmappedDivisions = new Set<string>();
  const unmappedLines = new Set<string>();

  /**
   * The LONG layout is tried first, and ARG's workbook is in it: one row per
   * month per division, Revenue / COGS / OpEx across the columns.
   *
   * Order matters. A long sheet also has a Division column, so the wide detector
   * half-matches it and then reads whichever numeric cells happen to sit in the
   * serial-date range as months — which is how revenue figures became dates.
   */
  const longTable = findLongSheetTable(values);

  if (longTable) {
    for (let index = longTable.headerIndex + 1; index < values.length; index++) {
      const row = values[index] ?? [];

      // A "Total" row is a rollup of the divisions beside it. Loading it would
      // double every figure; §3 says ARG Total is computed, never stored.
      const rowType =
        longTable.rowTypeColumn === null
          ? ''
          : String(row[longTable.rowTypeColumn] ?? '').trim().toLowerCase();
      if (rowType && rowType !== 'division') continue;

      const divisionLabel = String(row[longTable.divisionColumn] ?? '').trim();
      if (!divisionLabel) continue;

      const divisionCode = lookup.byKey.get(divisionLabel.toLowerCase());
      if (!divisionCode) {
        if (!/^(arg[\s_-]*total|total|consolidated)$/i.test(divisionLabel)) {
          unmappedDivisions.add(divisionLabel);
        }
        continue;
      }

      const periodMonth =
        monthFromNameAndYear(
          row[longTable.monthColumn],
          longTable.yearColumn === null ? null : row[longTable.yearColumn],
        ) ?? parseMonthHeader(row[longTable.monthColumn]);

      if (!periodMonth) continue;

      for (const column of longTable.valueColumns) {
        const raw = String(row[column.index] ?? '').replace(/[$,\s]/g, '');
        if (!raw) continue;
        rows.push({
          periodMonth,
          divisionCode,
          lineItem: column.line,
          amount: new Decimal(raw || '0'),
        });
      }
    }
  }

  const table = longTable ? null : findSheetTable(values);
  const sectioned = longTable || table ? null : readSectionedGrid(values);
  if (!longTable && !table && !sectioned) {
    throw new UnmappedSourceDataError(
      'That sheet has no header row this can read. Nothing was written. Three shapes are ' +
        'understood: one row per month per division with Revenue/COGS/OpEx columns; a grid ' +
        'with Division and Line Item columns and one column per month; or titled sections ' +
        '("Monthly Rev $", "COGS Budget") each holding a Divisions × JAN…DEC grid.',
    );
  }

  if (sectioned) {
    for (const cell of sectioned.cells) {
      const divisionCode = lookup.byKey.get(cell.divisionLabel.toLowerCase());
      if (!divisionCode) {
        if (!/^(arg[\s_-]*total|total|consolidated)$/i.test(cell.divisionLabel)) {
          unmappedDivisions.add(cell.divisionLabel);
        }
        continue;
      }
      rows.push({
        periodMonth: cell.periodMonth,
        divisionCode,
        lineItem: cell.lineItem,
        amount: new Decimal(cell.amount),
      });
    }
  }

  if (table) {

  for (let index = table.headerIndex + 1; index < values.length; index++) {
    const row = values[index] ?? [];
    const divisionLabel = String(row[table.divisionColumn] ?? '').trim();
    if (!divisionLabel) continue;

    const divisionCode = lookup.byKey.get(divisionLabel.toLowerCase());
    if (!divisionCode) {
      // ARG Total rows in a budget sheet are a rollup, not a division. Skipping
      // them is correct; anything else unrecognised is reported.
      if (!/^(arg[\s_-]*total|total|consolidated)$/i.test(divisionLabel)) {
        unmappedDivisions.add(divisionLabel);
      }
      continue;
    }

    const lineLabel =
      table.lineItemColumn === null ? '' : String(row[table.lineItemColumn] ?? '').trim();
    const lineItem = normaliseLineItem(lineLabel);
    if (!lineItem) {
      if (lineLabel) unmappedLines.add(lineLabel);
      continue;
    }

    for (const month of table.months) {
      const raw = String(row[month.index] ?? '').replace(/[$,\s]/g, '');
      if (!raw) continue;
      rows.push({
        periodMonth: month.month,
        divisionCode,
        lineItem,
        amount: new Decimal(raw || '0'),
      });
    }
  }
  }

  if (!rows.length) {
    throw new UnmappedSourceDataError(
      'The sheet was read, but no row matched a division and a line item (revenue, COGS or ' +
        'OpEx), so there was nothing to load. Nothing was written.',
    );
  }

  await ensurePeriods(db, [...new Set(rows.map((row) => row.periodMonth))]);

  await ensureScenario(db, scenarioCode, rows.map((row) => row.periodMonth), source.description);

  for (const row of rows) {
    const values = {
      scenarioCode,
      periodMonth: row.periodMonth,
      divisionCode: row.divisionCode,
      lineItem: row.lineItem,
      amount: n(row.amount),
      sourceSystem: source.system,
      loadRunId,
    };

    await db
      .insert(t.factBudget)
      .values(values)
      .onConflictDoUpdate({
        target: [
          t.factBudget.scenarioCode,
          t.factBudget.periodMonth,
          t.factBudget.divisionCode,
          t.factBudget.lineItem,
        ],
        set: values,
      });
  }

  const notes: string[] = [];
  if (unmappedDivisions.size) {
    notes.push(
      `Skipped rows for ${[...unmappedDivisions].join(', ')} — no division of that name. ` +
        `Add it to dim_division, or correct the sheet.`,
    );
  }
  if (unmappedLines.size) {
    notes.push(
      `Skipped line items not recognised as revenue, COGS or OpEx: ${[...unmappedLines].join(', ')}.`,
    );
  }

  return { written: rows.length, notes };
}

async function conformHeadcount(
  db: Database,
  loadRunId: string,
  values: string[][],
  lookup: DivisionLookup,
): Promise<number> {
  const rows: Array<{ periodMonth: string; divisionCode: string; headcount: string }> = [];

  // The LONG layout first, for the same reason as the budget: a long sheet has a
  // Division column too, so the wide detector half-matches it and then reads a
  // headcount figure that happens to fall in the serial-date range as a month.
  const longTable = findLongSheetTable(values);

  if (longTable && longTable.headcountColumn !== null) {
    for (let index = longTable.headerIndex + 1; index < values.length; index++) {
      const row = values[index] ?? [];

      const rowType =
        longTable.rowTypeColumn === null
          ? ''
          : String(row[longTable.rowTypeColumn] ?? '').trim().toLowerCase();
      if (rowType && rowType !== 'division') continue;

      const divisionCode = lookup.byKey.get(
        String(row[longTable.divisionColumn] ?? '').trim().toLowerCase(),
      );
      if (!divisionCode) continue;

      const periodMonth =
        monthFromNameAndYear(
          row[longTable.monthColumn],
          longTable.yearColumn === null ? null : row[longTable.yearColumn],
        ) ?? parseMonthHeader(row[longTable.monthColumn]);
      if (!periodMonth) continue;

      const raw = String(row[longTable.headcountColumn] ?? '').replace(/[,\s]/g, '');
      if (!raw) continue;
      rows.push({ periodMonth, divisionCode, headcount: new Decimal(raw).toFixed(2) });
    }
  }

  const table = longTable ? null : findSheetTable(values);
  const sectioned = longTable || table ? null : readHeadcountGrid(values);
  if (!longTable && !table && !sectioned) {
    throw new UnmappedSourceDataError(
      'The headcount sheet has no header row this can read. Nothing was written. Three shapes are ' +
        'understood: one row per month per division with a Headcount column; a grid with a ' +
        'Division column and one column per month; or, like the budget tab, a Divisions × ' +
        'JAN…DEC grid with the year in the title.',
    );
  }

  if (sectioned) {
    for (const cell of sectioned.cells) {
      const divisionCode = lookup.byKey.get(cell.divisionLabel.toLowerCase());
      if (!divisionCode) continue;
      rows.push({ periodMonth: cell.periodMonth, divisionCode, headcount: new Decimal(cell.amount).toFixed(2) });
    }
  }

  if (table) {
    for (let index = table.headerIndex + 1; index < values.length; index++) {
      const row = values[index] ?? [];
      const divisionCode = lookup.byKey.get(
        String(row[table.divisionColumn] ?? '').trim().toLowerCase(),
      );
      if (!divisionCode) continue;

      for (const month of table.months) {
        const raw = String(row[month.index] ?? '').replace(/[,\s]/g, '');
        if (!raw) continue;
        rows.push({ periodMonth: month.month, divisionCode, headcount: new Decimal(raw).toFixed(2) });
      }
    }
  }

  if (!rows.length) return 0;

  await ensurePeriods(db, [...new Set(rows.map((row) => row.periodMonth))]);

  for (const row of rows) {
    const values = {
      periodMonth: row.periodMonth,
      divisionCode: row.divisionCode,
      headcount: row.headcount,
      sourceSystem: 'SHEETS' as const,
      loadRunId,
    };

    await db
      .insert(t.factHeadcount)
      .values(values)
      .onConflictDoUpdate({
        target: [t.factHeadcount.periodMonth, t.factHeadcount.divisionCode],
        set: values,
      });
  }

  return rows.length;
}

// ---------------------------------------------------------------------------
// QuickBooks — budgets
// ---------------------------------------------------------------------------

interface QboBudget {
  Id?: string;
  Name?: string;
  StartDate?: string;
  EndDate?: string;
  BudgetType?: string;
  BudgetEntryType?: string;
  Active?: boolean;
  MetaData?: { LastUpdatedTime?: string };
  BudgetDetail?: Array<{
    BudgetDate?: string;
    Amount?: number | string;
    AccountRef?: { value?: string; name?: string };
    ClassRef?: { value?: string; name?: string };
  }>;
}

const FORECAST_NAME = /forecast|outlook|fcst/i;

/** The months a detail's amount belongs to, and the share of it each gets. */
function budgetMonths(date: string, entryType: string | undefined): string[] {
  const first = `${date.slice(0, 7)}-01`;
  const span = /quarter/i.test(entryType ?? '') ? 3 : /annual|year/i.test(entryType ?? '') ? 12 : 1;
  const [year, month] = first.split('-').map(Number) as [number, number];
  return Array.from({ length: span }, (_, offset) => {
    const shifted = new Date(Date.UTC(year, month - 1 + offset, 1));
    return `${shifted.getUTCFullYear()}-${String(shifted.getUTCMonth() + 1).padStart(2, '0')}-01`;
  });
}

/**
 * Which budgets are current: one per scenario per year, the most recently edited.
 *
 * QuickBooks keeps every budget anybody ever made — last year's, a draft, the
 * one revised in June. Summing them would double the plan; picking by name would
 * break the first time someone renames one. The newest active profit-and-loss
 * budget for each year wins, and a budget whose name says "forecast" is the
 * forecast rather than the budget.
 */
export function currentBudgets(budgets: QboBudget[]): Array<{ scenario: 'QBO_BUDGET' | 'FORECAST'; budget: QboBudget }> {
  const chosen = new Map<string, { scenario: 'QBO_BUDGET' | 'FORECAST'; budget: QboBudget }>();
  for (const budget of budgets) {
    if (budget.Active === false) continue;
    if (budget.BudgetType && !/profit/i.test(budget.BudgetType)) continue;
    const scenario = FORECAST_NAME.test(budget.Name ?? '') ? 'FORECAST' : 'QBO_BUDGET';
    const year = (budget.StartDate ?? budget.BudgetDetail?.[0]?.BudgetDate ?? '').slice(0, 4);
    const key = `${scenario}|${year}`;
    const current = chosen.get(key);
    const stamp = budget.MetaData?.LastUpdatedTime ?? '';
    if (!current || stamp > (current.budget.MetaData?.LastUpdatedTime ?? '')) {
      chosen.set(key, { scenario, budget });
    }
  }
  return [...chosen.values()];
}

async function conformQboBudgets(
  db: Database,
  loadRunId: string,
  budgets: QboBudget[],
  lookup: DivisionLookup,
  notes: string[],
): Promise<number> {
  const selected = currentBudgets(budgets);
  if (!selected.length) {
    notes.push(
      budgets.length
        ? 'QuickBooks holds budgets, but none is an active profit-and-loss budget, so none was loaded.'
        : 'QuickBooks holds no budgets. Budget columns stay blank until one is created in QuickBooks ' +
            '(or a budget tab is loaded from Google Sheets).',
    );
    return 0;
  }

  const accounts = new Map((await db.select().from(t.dimAccount)).map((row) => [row.accountId, row]));
  const budgetLine = (line: string | null | undefined): 'revenue' | 'cogs' | 'opex' | null =>
    line === 'revenue' ? 'revenue' : line === 'cogs' || line === 'payroll_direct' ? 'cogs' : line === 'opex' || line === 'payroll_expense' ? 'opex' : null;

  let written = 0;

  for (const { scenario, budget } of selected) {
    const divisional = new Map<string, Decimal>();
    const company = new Map<string, Decimal>();
    const unplacedAccounts = new Set<string>();
    const unmappedClasses = new Set<string>();

    for (const detail of budget.BudgetDetail ?? []) {
      if (!detail.BudgetDate) continue;
      const value = new Decimal(String(detail.Amount ?? 0));
      if (value.isZero()) continue;

      const accountId = detail.AccountRef?.value ?? '';
      const line = budgetLine(accounts.get(accountId)?.reportingLine);
      if (!line) {
        // A balance-sheet account in a P&L budget, or one not yet in the chart.
        unplacedAccounts.add(detail.AccountRef?.name ?? accountId);
        continue;
      }

      const months = budgetMonths(detail.BudgetDate, budget.BudgetEntryType);
      const share = value.div(months.length);

      const classRef = detail.ClassRef;
      const divisionCode = classRef
        ? resolveDivision(lookup, classRef.value, classRef.name)
        : null;
      if (classRef && !divisionCode && !isExcluded(lookup, classRef.value, classRef.name)) {
        unmappedClasses.add(classRef.name ?? classRef.value ?? '?');
      }

      for (const month of months) {
        const companyKey = `${month}|${line}`;
        company.set(companyKey, (company.get(companyKey) ?? new Decimal(0)).plus(share));
        if (divisionCode) {
          const k = `${month}|${divisionCode}|${line}`;
          divisional.set(k, (divisional.get(k) ?? new Decimal(0)).plus(share));
        }
      }
    }

    const months = [...new Set([...company.keys()].map((k) => k.split('|')[0]!))].sort();
    if (!months.length) {
      notes.push(`The QuickBooks budget "${budget.Name}" has no profit-and-loss amounts to load.`);
      continue;
    }

    await ensurePeriods(db, months);
    await ensureScenario(
      db,
      scenario,
      months,
      `QuickBooks budget “${budget.Name ?? budget.Id}”${budget.MetaData?.LastUpdatedTime ? `, last edited ${budget.MetaData.LastUpdatedTime.slice(0, 10)}` : ''}`,
    );

    // The chosen budget replaces the scenario for its months wholesale, so a line
    // somebody deleted from the budget goes to zero instead of lingering.
    await db
      .delete(t.factBudget)
      .where(
        sql`${t.factBudget.scenarioCode} = ${scenario} and ${t.factBudget.periodMonth} >= ${months[0]} and ${t.factBudget.periodMonth} <= ${months[months.length - 1]}`,
      );

    for (const [k, value] of divisional) {
      const [periodMonth, divisionCode, lineItem] = k.split('|') as [string, string, 'revenue' | 'cogs' | 'opex'];
      await db.insert(t.factBudget).values({
        scenarioCode: scenario,
        periodMonth,
        divisionCode,
        lineItem,
        amount: n(value),
        sourceSystem: 'QBO',
        loadRunId,
      });
      written += 1;
    }

    // The whole budget, whatever its class — what ARG Total is measured against.
    for (const month of months) {
      written += await writeCompanyTotals(db, loadRunId, month, scenario, {
        revenue: company.get(`${month}|revenue`) ?? new Decimal(0),
        cogs: company.get(`${month}|cogs`) ?? new Decimal(0),
        opex: company.get(`${month}|opex`) ?? new Decimal(0),
      });
    }

    notes.push(
      `Loaded the QuickBooks ${scenario === 'FORECAST' ? 'forecast' : 'budget'} “${budget.Name}” ` +
        `for ${months[0]!.slice(0, 7)} → ${months[months.length - 1]!.slice(0, 7)}` +
        (divisional.size ? '.' : ' at company level only — it is not split by class, so divisions show no budget.'),
    );
    if (unplacedAccounts.size) {
      notes.push(
        `Budget lines on accounts with no P&L reporting line were left out: ${[...unplacedAccounts].slice(0, 8).join(', ')}.`,
      );
    }
    if (unmappedClasses.size) {
      notes.push(
        `Budget lines on classes that map to no division count toward ARG Total only: ${[...unmappedClasses].join(', ')}.`,
      );
    }
  }

  return written;
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

/**
 * Conforms one landed batch into the warehouse.
 *
 * Called immediately after the raw payloads are stored, inside the same load
 * run, so `rows_written` on the run means rows in the fact tables rather than
 * rows in a landing table nothing reads.
 */
export async function conformBatch(
  db: Database,
  loadRunId: string,
  batch: RawBatch,
): Promise<ConformOutcome> {
  // One transaction per batch. Conforming a month replaces its account-level
  // balances, so a failure partway through would otherwise leave that month
  // holding some of the new figures and none of the old ones — a month that
  // silently reads low, which is worse than a month that failed to load.
  try {
    return await db.transaction(async (tx) =>
      conformInTransaction(tx as unknown as Database, loadRunId, batch),
    );
  } catch (error) {
    // A refusal rolls the transaction back, and that has to include the fact
    // tables — but NOT the record of which class caused it. Written here, on
    // the outer connection, so the class survives the rollback and reaches the
    // mapping screen. Otherwise the pull fails, names a class, and offers
    // nowhere to decide it: the exact dead end this was built to remove.
    if (error instanceof UnmappedSourceDataError && error.classNames.length) {
      await noteUnmappedClasses(db, error.classNames).catch(() => {
        // Recording the class is a convenience; the refusal is the point, and
        // it must not be replaced by a failure to write a hint about it.
      });
    }
    throw error;
  }
}


/**
 * The months a batch of HubSpot records falls into, within believable bounds.
 *
 * Open deals legitimately carry close dates in the future, so the forward bound
 * is generous rather than absent — but a mistyped date should not conjure a
 * period in 2087 and a month selector that runs to the next century. Anything
 * outside the range is ignored here; the record itself is still written, and the
 * date it carries is still the date it carries.
 */
function hubspotMonths(records: HubspotObject[]): string[] {
  const now = new Date();
  const floor = Date.UTC(now.getUTCFullYear() - 10, now.getUTCMonth(), 1);
  const ceiling = Date.UTC(now.getUTCFullYear() + 2, now.getUTCMonth(), 1);

  const months = new Set<string>();

  for (const record of records) {
    const p = record.properties ?? {};
    for (const raw of [p.closedate, p.createdate, p.hs_meeting_start_time, p.hs_timestamp]) {
      const parsed = date(raw);
      if (!parsed) continue;

      const stamp = Date.UTC(parsed.getUTCFullYear(), parsed.getUTCMonth(), 1);
      if (stamp < floor || stamp > ceiling) continue;

      months.add(
        `${parsed.getUTCFullYear()}-${String(parsed.getUTCMonth() + 1).padStart(2, '0')}-01`,
      );
    }
  }

  return [...months].sort();
}

async function conformInTransaction(
  db: Database,
  loadRunId: string,
  batch: RawBatch,
): Promise<ConformOutcome> {
  const lookup = await divisionLookup(db);
  const notes: string[] = [];
  let rowsWritten = 0;

  if (batch.sourceSystem === 'QBO') {
    /**
     * Aging is a SNAPSHOT, so it is handled before the per-month loop.
     *
     * Open balances are as they stand now. A past month's aging cannot be
     * reconstructed from them — a since-paid invoice has no balance left to age
     * — so the snapshot is written against one month rather than repeated into
     * every month of the window, which would state twelve different months of
     * history that all happen to be today.
     */
    if (batch.entity === 'ar_aging' || batch.entity === 'ap_aging') {
      const kind = batch.entity === 'ar_aging' ? 'AR' : 'AP';
      const entityName = kind === 'AR' ? 'Invoice' : 'Bill';

      const transactions = batch.records.flatMap((record) => {
        const payload = record.payload as { QueryResponse?: Record<string, unknown[]> };
        return (payload.QueryResponse?.[entityName] ?? []) as QboTransaction[];
      });

      const snapshotMonth = `${batch.window.end.slice(0, 7)}-01`;
      const closedSnapshot = await ensurePeriods(db, [snapshotMonth]);

      if (closedSnapshot.has(snapshotMonth)) {
        notes.push(
          `${snapshotMonth.slice(0, 7)} is closed, so the ${kind === 'AR' ? 'A/R' : 'A/P'} aging ` +
            `snapshot was not written into it.`,
        );
        return { rowsWritten, notes };
      }

      rowsWritten += await conformAging(
        db,
        loadRunId,
        snapshotMonth,
        transactions,
        lookup,
        kind,
        notes,
      );
      notes.push(
        `Aged against ${lastDayOfMonth(snapshotMonth)} from ${transactions.length.toLocaleString()} ` +
          `open ${entityName.toLowerCase()}${transactions.length === 1 ? '' : 's'}. This is today's ` +
          `position, not a reconstruction of that month.`,
      );
      return { rowsWritten, notes };
    }

    // Billing by customer — not monthly reports, so before the per-month loop.
    if (batch.entity === 'customers') {
      rowsWritten += await conformQboCustomers(db, loadRunId, batch.records.map((record) => record.payload), notes);
      return { rowsWritten, notes };
    }
    if (batch.entity === 'customer_income') {
      for (const record of batch.records) {
        rowsWritten += await conformCustomerIncome(db, loadRunId, record.payload, lookup, notes);
      }
      return { rowsWritten, notes };
    }
    if (batch.entity === 'book_close') {
      rowsWritten += await conformBookClose(db, batch.records[0]?.payload, notes);
      return { rowsWritten, notes };
    }
    if (batch.entity === 'invoices') {
      rowsWritten += await conformInvoices(db, loadRunId, batch.records.map((record) => record.payload), notes);
      return { rowsWritten, notes };
    }

    if (batch.entity === 'budgets') {
      const budgets = batch.records.flatMap((record) => {
        const payload = record.payload as { QueryResponse?: { Budget?: QboBudget[] } };
        return payload.QueryResponse?.Budget ?? [];
      });
      rowsWritten += await conformQboBudgets(db, loadRunId, budgets, lookup, notes);
      return { rowsWritten, notes };
    }

    // One record per month for the report entities; the month is the record key.
    const months = batch.records.map((record) => record.key).filter((key) => /^\d{4}-\d{2}-\d{2}$/.test(key));
    const closed = months.length ? await ensurePeriods(db, months) : new Set<string>();
    const restated: string[] = [];

    for (const record of batch.records) {
      // A closed month is not rewritten — but one that was never loaded is
      // loaded once. QuickBooks' closing date (book_close) marks every month
      // up to it closed, including history nobody had pulled yet; treating
      // those as frozen left 2023 empty when history back to 2020 was loaded.
      let restating = false;
      if (closed.has(record.key) && (await monthAlreadyLoaded(db, batch.entity, record.key))) {
        // A restatement: a closed month imported with an older P&L logic is
        // re-imported once from QuickBooks, so a correction to how QuickBooks
        // becomes figures reaches the closed years too. Only months closed by
        // the sync (QuickBooks' own closing date); a month a person closed is
        // left as they closed it, and said so.
        if (batch.entity === 'profit_and_loss' && (await plNeedsRestatement(db, record.key))) {
          restating = true;
        } else {
          notes.push(`${record.key.slice(0, 7)} is closed and was left untouched.`);
          continue;
        }
      }

      switch (batch.entity) {
        case 'profit_and_loss':
          if (restating) await db.execute(sql`select set_config('arg.allow_restatement', 'on', true)`);
          rowsWritten += await conformProfitAndLoss(
            db,
            loadRunId,
            record.key,
            record.payload as QboReport,
            lookup,
          );
          await db
            .update(t.dimPeriod)
            .set({
              plLogicVersion: PL_LOGIC_VERSION,
              ...(restating ? { restatementVersion: sql`${t.dimPeriod.restatementVersion} + 1` } : {}),
            })
            .where(eq(t.dimPeriod.periodMonth, record.key));
          if (restating) {
            await db.execute(sql`select set_config('arg.allow_restatement', 'off', true)`);
            restated.push(record.key);
          }
          break;
        case 'balance_sheet':
          rowsWritten += await conformBalanceSheet(
            db,
            loadRunId,
            record.key,
            record.payload as QboReport,
            lookup,
            notes,
          );
          break;
        case 'accounts': {
          const sync = await conformAccounts(db, record.payload as QboQueryResponse);
          rowsWritten += sync.synced;
          notes.push(
            `${sync.synced} accounts in QuickBooks' chart of accounts (${sync.synced - sync.inactive} ` +
              `active, ${sync.inactive} inactive or deleted, kept because they carry past balances): ` +
              `${sync.added} new, ${sync.updated} updated, the rest unchanged.`,
          );
          break;
        }
        case 'classes': {
          const { unmapped, recorded, active } = await checkClasses(db, record.payload as QboQueryResponse);
          rowsWritten += recorded;
          notes.push(
            `${recorded} QuickBooks class${recorded === 1 ? '' : 'es'} (${active} active). ` +
              (unmapped.length
                ? `${unmapped.length} not yet decided: ${unmapped.join(', ')}. Assign each to a division, or ` +
                  `mark it as not a division (it is then counted in ARG Total on its own line), in Admin → ` +
                  `Class mapping; a profit and loss that uses one is refused until then.`
                : 'Every active class maps to a division.'),
          );
          break;
        }
        case 'trial_balance':
          rowsWritten += await conformTrialBalance(
            db,
            loadRunId,
            record.key,
            record.payload as QboReport,
            notes,
          );
          break;
        default:
          notes.push(`${batch.entity.replace(/_/g, ' ')} was landed but is not conformed into a fact table.`);
          return { rowsWritten, notes };
      }
    }

    if (restated.length) {
      notes.push(
        `Restated ${restated.length} closed month${restated.length === 1 ? '' : 's'} from QuickBooks ` +
          `(${restated.length <= 4 ? restated.map((m) => m.slice(0, 7)).join(', ') : `${restated[0]!.slice(0, 7)} … ${restated[restated.length - 1]!.slice(0, 7)}`}): ` +
          `imported with an older P&L logic, now as QuickBooks prints them — Other Income and Other Expenses ` +
          `(depreciation, amortization, interest) on their own lines below net operating income.`,
      );
    }

    return { rowsWritten, notes };
  }

  if (batch.sourceSystem === 'HUBSPOT') {
    const records = batch.records.map((record) => record.payload as HubspotObject);

    // Register the months this batch actually falls into.
    //
    // A period is a month the business has data for, and HubSpot creates them
    // exactly as QuickBooks does — but only the QuickBooks and budget paths ever
    // called ensurePeriods, so dim_period stopped at the end of the seeded
    // history. Deals closing after that had no period to belong to, the month
    // selector could not offer those months, and a warehouse full of live
    // pipeline read as zero on every screen.
    const months = hubspotMonths(records);
    if (months.length) await ensurePeriods(db, months);

    switch (batch.entity) {
      case 'deals':
        rowsWritten = await conformDeals(db, loadRunId, records, lookup);
        if (!process.env.HUBSPOT_DIVISION_PROPERTY) {
          notes.push(
            'Deals loaded without a division: HUBSPOT_DIVISION_PROPERTY is unset (open item 2), ' +
              'so sales and marketing report at ARG Total only rather than on an invented ' +
              'attribution rule.',
          );
        }
        break;
      case 'deal_stages':
        rowsWritten = await conformDealStages(db, loadRunId, batch.records.map((r) => r.payload));
        notes.push(
          rowsWritten
            ? `${rowsWritten} deal stages named. Stage ids are opaque, so "reached Proposal" cannot be evaluated without these.`
            : 'HubSpot returned no pipelines, so stage names are unknown and proposal counts will be empty.',
        );
        break;
      case 'companies':
        rowsWritten = await conformCompanies(db, loadRunId, records);
        break;
      case 'contacts':
      case 'mql_contacts':
        rowsWritten = await conformContacts(db, loadRunId, records);
        break;
      case 'properties':
        rowsWritten = await conformProperties(db, loadRunId, batch.records, notes);
        break;
      case 'meetings':
        rowsWritten = await conformMeetings(db, loadRunId, records);
        break;
      case 'owners': {
        // Owners are reference data, already landed in raw_payload by the
        // caller. What conforming means here is attaching the names to the deals
        // that carry their ids, so the salesperson leaderboard has something to
        // group by.
        const names = await ownerNameMap(db);
        for (const [ownerId, ownerName] of names) {
          await db
            .update(t.factDeal)
            .set({ ownerName })
            .where(eq(t.factDeal.ownerId, ownerId));
        }
        // And who created each deal, which is recorded as a user id.
        for (const [userId, userName] of await userNameMap(db)) {
          await db
            .update(t.factDeal)
            .set({ createdByName: userName })
            .where(eq(t.factDeal.createdByUserId, userId));
        }
        // Who has left: HubSpot lists them only when asked for archived
        // owners. Westport: "Sales reps showing that are no longer active in
        // HubSpot, do these automatically purge?" Their deals keep their name;
        // the salesperson picker and leaderboard leave them out.
        const inactive = await inactiveOwnerNames(db);
        await db
          .insert(t.appConfig)
          .values({
            key: 'HUBSPOT_INACTIVE_OWNERS',
            value: JSON.stringify(inactive),
            description: 'Salespeople archived in HubSpot, read on every owners pull.',
            isConfirmed: true,
          })
          .onConflictDoUpdate({ target: t.appConfig.key, set: { value: JSON.stringify(inactive) } });
        if (inactive.length) notes.push(`${inactive.length} former salespeople (archived in HubSpot) are left out of the pickers.`);
        rowsWritten = names.size;
        notes.push(
          names.size
            ? `${names.size} salespeople named; the leaderboard groups deals by these.`
            : 'HubSpot returned no owners, so deals will show as Unassigned on the leaderboard.',
        );
        break;
      }
      default:
        notes.push(`${batch.entity} was landed but is not conformed into a fact table.`);
    }

    return { rowsWritten, notes };
  }

  if (batch.sourceSystem === 'SHEETS') {
    const payload = batch.records[0]?.payload as
      | { values?: string[][]; absent?: boolean; tabs?: string[] }
      | undefined;
    const values = payload?.values ?? [];

    if (payload?.absent) {
      notes.push(
        `No ${batch.entity.replace(/_/g, ' ')} tab in the connected spreadsheet, so none was loaded. ` +
          `Tabs it has: ${(payload.tabs ?? []).join(', ') || '(none listed)'}. A tab with ` +
          `"${batch.entity === 'headcount' ? 'Headcount' : 'Forecast'}" in its name is picked up ` +
          `on the next pull.`,
      );
      return { rowsWritten, notes };
    }

    if (!values.length) {
      const range = (batch.records[0]?.payload as { range?: string } | undefined)?.range;
      throw new UnmappedSourceDataError(
        `The range ${range ?? 'requested'} came back empty. Nothing was written — an empty budget ` +
          `and a budget that failed to load look identical on a variance chart. The connector ` +
          `picks the tab from the spreadsheet's real tab names, so an empty result here means the ` +
          `tab it matched genuinely has no rows, not that the tab is missing.`,
      );
    }

    switch (batch.entity) {
      case 'monthly_budget': {
        const result = await conformBudget(db, loadRunId, 'MONTHLY_BUDGET', values, lookup);
        rowsWritten = result.written;
        notes.push(...result.notes);
        break;
      }
      case 'tenx_budget': {
        const result = await conformBudget(db, loadRunId, 'TENX', values, lookup);
        rowsWritten = result.written;
        notes.push(...result.notes);
        break;
      }
      case 'forecast': {
        const result = await conformBudget(db, loadRunId, 'FORECAST', values, lookup);
        rowsWritten = result.written;
        notes.push(...result.notes);
        break;
      }
      case 'headcount':
        rowsWritten = await conformHeadcount(db, loadRunId, values, lookup);
        break;
      default:
        notes.push(`${batch.entity} was landed but is not conformed into a fact table.`);
    }

    return { rowsWritten, notes };
  }

  return { rowsWritten, notes: [`${batch.sourceSystem} has no conform step.`] };
}


/**
 * A budget or forecast someone uploaded (Excel or CSV) — Westport's 2027 budget.
 * The same reader as the Google Sheets budget: one row per month per division
 * with Revenue / COGS / OpEx across, or divisions and lines down with months
 * across. Upserted, so uploading a revised file replaces the months it covers.
 */
export async function loadUploadedPlan(
  db: Database,
  loadRunId: string,
  kind: 'budget' | 'forecast',
  values: string[][],
  description: string,
): Promise<{ written: number; notes: string[]; months: string[] }> {
  const lookup = await divisionLookup(db);
  const scenario = kind === 'budget' ? 'UPLOAD_BUDGET' : 'FORECAST';
  const result = await conformBudget(db, loadRunId, scenario, values, lookup, { system: 'UPLOAD', description });
  const [row] = await db
    .select({ first: t.budgetScenario.firstMonth, last: t.budgetScenario.lastMonth })
    .from(t.budgetScenario)
    .where(eq(t.budgetScenario.scenarioCode, scenario))
    .limit(1);
  return { ...result, months: row ? [String(row.first), String(row.last)] : [] };
}
