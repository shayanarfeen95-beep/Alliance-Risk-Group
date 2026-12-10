/**
 * The P&L follows QuickBooks' own structure.
 *
 * Westport's review of 2020–2025 against QuickBooks (December 2026): revenue
 * read slightly high and gross profit wrong in 2020–2022 while net profit was
 * right ("SHRC revenue says 1,193,592 in the dashboard … QuickBooks shows
 * 1,193,492"); from 2023 operating expenses were wrong while depreciation and
 * amortization appeared. QuickBooks' Other Income had been counted as revenue
 * and its Other Expenses as operating expense. Pinned here: each sits on its own
 * line, net profit is QuickBooks' Net Income, QuickBooks' printed totals are
 * kept for the tie-out, and a closed month imported the old way is restated.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Decimal from 'decimal.js';
import { and, eq } from 'drizzle-orm';
import { createTestDb, type TestDb } from './helpers/db';
import { seedDatabase } from '@/lib/seed/load';
import { conformBatch, PL_LOGIC_VERSION, reportingLineForSection } from '@/lib/etl/conform';
import { netProfit, rollUpGl } from '@/lib/etl/rollup';
import * as t from '@/lib/db/schema';
import type { RawBatch } from '@/lib/connectors/types';

const MONTH = '2019-06-01';
let harness: TestDb;

beforeAll(async () => {
  harness = await createTestDb();
  await seedDatabase(harness.db);
  await harness.db
    .insert(t.dimClassMap)
    .values([{ classKey: 'not specified', className: 'Not Specified', decision: 'EXCLUDED' }])
    .onConflictDoNothing();
  // Interest Income as the chart-of-accounts sync used to file it: as revenue.
  await harness.db
    .insert(t.dimAccount)
    .values({ accountId: '900', accountName: 'Interest Income', accountType: 'INCOME', reportingLine: 'revenue' })
    .onConflictDoNothing();
}, 180_000);

afterAll(async () => {
  await harness?.close();
});

const COLUMNS = {
  Column: [
    { ColTitle: '', ColType: 'Account', MetaData: [{ Name: 'ColKey', Value: 'account' }] },
    { ColTitle: 'SHRC', ColType: 'Money', MetaData: [{ Name: 'ColKey', Value: '1193432' }] },
    { ColTitle: 'Not Specified', ColType: 'Money', MetaData: [{ Name: 'ColKey', Value: 'not_specified' }] },
    { ColTitle: 'TOTAL', ColType: 'Money', MetaData: [{ Name: 'ColKey', Value: 'total' }] },
  ],
};
const cell = (values: string[]) => values.map((value) => ({ value }));
const data = (id: string, name: string, values: [string, string, string]) => ({
  type: 'Data',
  ColData: [{ value: name, id }, ...cell(values)],
});
const section = (group: string, title: string, rows: unknown[], total: [string, string, string]) => ({
  type: 'Section',
  group,
  Header: { ColData: [{ value: title }, ...cell(['', '', ''])] },
  Rows: { Row: rows },
  Summary: { ColData: [{ value: `Total ${title}` }, ...cell(total)] },
});
const subtotal = (group: string, title: string, total: [string, string, string]) => ({
  type: 'Section',
  group,
  Summary: { ColData: [{ value: title }, ...cell(total)] },
});

function report(scale = 1) {
  const v = (n: number) => (n * scale).toFixed(2);
  return {
    Header: { ReportName: 'ProfitAndLoss', StartPeriod: MONTH, EndPeriod: '2019-06-30', SummarizeColumnsBy: 'Classes' },
    Columns: COLUMNS,
    Rows: {
      Row: [
        section('Income', 'Income', [data('287', 'Background', [v(1000), '', v(1000)])], [v(1000), '', v(1000)]),
        section('COGS', 'Cost of Goods Sold', [data('367', 'Process Servers', [v(300), '', v(300)])], [v(300), '', v(300)]),
        subtotal('GrossProfit', 'Gross Profit', [v(700), '', v(700)]),
        section('Expenses', 'Expenses', [data('620', 'Rent', [v(200), '', v(200)])], [v(200), '', v(200)]),
        subtotal('NetOperatingIncome', 'Net Operating Income', [v(500), '', v(500)]),
        section('OtherIncome', 'Other Income', [data('900', 'Interest Income', [v(100), '', v(100)])], [v(100), '', v(100)]),
        section(
          'OtherExpenses',
          'Other Expenses',
          [
            data('910', 'Depreciation Expense', [v(50), '', v(50)]),
            data('911', 'Amortization Expense', ['', v(25), v(25)]),
          ],
          [v(50), v(25), v(75)],
        ),
        subtotal('NetOtherIncome', 'Net Other Income', [v(50), v(-25), v(25)]),
        subtotal('NetIncome', 'Net Income', [v(550), v(-25), v(525)]),
      ],
    },
  };
}

function batch(payload: unknown): RawBatch {
  return {
    sourceSystem: 'QBO',
    entity: 'profit_and_loss',
    window: { start: MONTH, end: MONTH },
    records: [{ entity: 'profit_and_loss', key: MONTH, payload }],
    fetchedAt: new Date(),
  };
}

async function shrc() {
  const [row] = await harness.db
    .select()
    .from(t.factPlActual)
    .where(and(eq(t.factPlActual.periodMonth, MONTH), eq(t.factPlActual.divisionCode, 'SHRC')));
  return row!;
}

async function companyLines() {
  const rows = await harness.db
    .select()
    .from(t.factCompanyTotal)
    .where(and(eq(t.factCompanyTotal.periodMonth, MONTH), eq(t.factCompanyTotal.statement, 'PL')));
  return Object.fromEntries(rows.map((row) => [row.line, new Decimal(row.amount).toFixed(2)]));
}

describe('QuickBooks P&L sections', () => {
  it('maps every section to its own line', () => {
    expect(reportingLineForSection('Income')).toBe('revenue');
    expect(reportingLineForSection('OtherIncome')).toBe('other_income');
    expect(reportingLineForSection('Expenses')).toBe('opex');
    expect(reportingLineForSection('OtherExpenses')).toBe('other_expense');
  });

  it('nets other income and expenses into net profit, not revenue and OpEx', () => {
    const lines = rollUpGl([
      { accountId: 'a', reportingLine: 'revenue', amount: 1000 },
      { accountId: 'b', reportingLine: 'cogs', amount: 300 },
      { accountId: 'c', reportingLine: 'opex', amount: 200 },
      { accountId: 'd', reportingLine: 'other_income', amount: 100 },
      { accountId: 'e', reportingLine: 'other_expense', amount: 75, isDepreciation: true },
    ]);
    expect(lines.revenue.toNumber()).toBe(1000);
    expect(lines.opex.toNumber()).toBe(200);
    expect(lines.depreciationAmortization.toNumber()).toBe(75);
    expect(netProfit(lines).toNumber()).toBe(525);
  });
});

describe('importing a P&L with Other Income and Other Expenses', () => {
  it('keeps revenue and OpEx as QuickBooks prints them', async () => {
    await conformBatch(harness.db, null as never, batch(report()));
    const row = await shrc();
    expect(new Decimal(row.revenue).toFixed(2)).toBe('1000.00');
    expect(new Decimal(row.cogs).toFixed(2)).toBe('300.00');
    expect(new Decimal(row.opex).toFixed(2)).toBe('200.00');
    expect(new Decimal(row.otherIncome).toFixed(2)).toBe('100.00');
    expect(new Decimal(row.otherExpense).toFixed(2)).toBe('50.00');
    expect(new Decimal(row.depreciationAmortization).toFixed(2)).toBe('50.00');
  });

  it('corrects an account the sync had filed as revenue', async () => {
    const [account] = await harness.db.select().from(t.dimAccount).where(eq(t.dimAccount.accountId, '900'));
    expect(account!.reportingLine).toBe('other_income');
  });

  it("keeps QuickBooks' printed totals, Net Income included, for the tie-out", async () => {
    const lines = await companyLines();
    expect(lines.revenue).toBe('1000.00');
    expect(lines.other_income).toBe('100.00');
    expect(lines.other_expense).toBe('75.00');
    expect(lines.depreciation_amortization).toBe('75.00');
    expect(lines.qbo_total_income).toBe('1000.00');
    expect(lines.qbo_gross_profit).toBe('700.00');
    expect(lines.qbo_net_operating_income).toBe('500.00');
    expect(lines.qbo_net_income).toBe('525.00');
    // The class outside the divisions carries the amortization.
    const unassigned = await harness.db
      .select()
      .from(t.factCompanyTotal)
      .where(and(eq(t.factCompanyTotal.periodMonth, MONTH), eq(t.factCompanyTotal.statement, 'PL_UNASSIGNED')));
    expect(unassigned.find((row) => row.line === 'other_expense|Not Specified')?.amount).toMatch(/^25/);
  });

  it('records the P&L logic the month was imported with', async () => {
    const [period] = await harness.db.select().from(t.dimPeriod).where(eq(t.dimPeriod.periodMonth, MONTH));
    expect(period!.plLogicVersion).toBe(PL_LOGIC_VERSION);
  });
});

describe('restating a closed month', () => {
  it('re-imports a month the sync closed under an older P&L logic, once', async () => {
    await harness.db
      .update(t.dimPeriod)
      .set({ isClosed: true, closedAt: new Date(), plLogicVersion: 'older' })
      .where(eq(t.dimPeriod.periodMonth, MONTH));

    const outcome = await conformBatch(harness.db, null as never, batch(report(2)));
    expect(outcome.notes.join(' ')).toMatch(/Restated 1 closed month/);
    expect(new Decimal((await shrc()).revenue).toFixed(2)).toBe('2000.00');
    const [period] = await harness.db.select().from(t.dimPeriod).where(eq(t.dimPeriod.periodMonth, MONTH));
    expect(period!.isClosed).toBe(true);
    expect(period!.plLogicVersion).toBe(PL_LOGIC_VERSION);
    expect(period!.restatementVersion).toBeGreaterThan(1);
  });

  it('leaves a closed month alone once it is on the current logic', async () => {
    const outcome = await conformBatch(harness.db, null as never, batch(report(3)));
    expect(outcome.notes.join(' ')).toMatch(/closed and was left untouched/);
    expect(new Decimal((await shrc()).revenue).toFixed(2)).toBe('2000.00');
  });

  it('never restates a month a person closed', async () => {
    const [user] = await harness.db.select().from(t.users).limit(1);
    await harness.db
      .update(t.dimPeriod)
      .set({ plLogicVersion: 'older', closedBy: user!.id })
      .where(eq(t.dimPeriod.periodMonth, MONTH));
    const outcome = await conformBatch(harness.db, null as never, batch(report(4)));
    expect(outcome.notes.join(' ')).toMatch(/closed and was left untouched/);
    expect(new Decimal((await shrc()).revenue).toFixed(2)).toBe('2000.00');
  });
});
