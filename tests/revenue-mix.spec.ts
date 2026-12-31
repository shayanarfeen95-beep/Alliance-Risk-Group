/**
 * Existing customers against net-new revenue, by business line.
 *
 * Westport, November 2026, for the 2027 budget: "how much revenue will come
 * from existing clients vs. net new … by business line." The rules pinned here:
 * existing means billing in that line before the period; at ARG Total, in any
 * line; jobs count as their parent; revenue on no class is not lost.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb, type TestDb } from './helpers/db';
import * as t from '@/lib/db/schema';
import { loadRevenueMix } from '@/lib/billing/revenue-mix';
import { conformCustomerIncome } from '@/lib/etl/conform';
import type { SemanticSession } from '@/lib/semantic/resolve';

let harness: TestDb;
const session = {
  bundle: {
    divisions: [
      { divisionCode: 'SHRC', divisionName: 'SHRC' },
      { divisionCode: 'LITS', divisionName: 'LITS' },
    ],
  },
} as unknown as SemanticSession;

const row = (month: string, classKey: string, divisionCode: string | null, customerId: string, income: number) => ({
  periodMonth: month,
  classKey,
  className: classKey,
  divisionCode,
  customerId,
  customerName: customerId,
  income: income.toFixed(4),
});

beforeAll(async () => {
  harness = await createTestDb();
  await harness.db.insert(t.dimQboCustomer).values([
    { customerId: 'A', displayName: 'Acme', active: true },
    { customerId: 'A-job', displayName: 'Acme:Plant 2', parentId: 'A', active: true },
    { customerId: 'B', displayName: 'Beta', active: true },
    { customerId: 'C', displayName: 'Gamma', active: true },
  ]);
  await harness.db.insert(t.factCustomerRevenue).values([
    // Acme: an SHRC customer since 2025, through its job; new to LITS in 2026.
    row('2025-03-01', 'c1', 'SHRC', 'A-job', 1000),
    row('2026-02-01', 'c1', 'SHRC', 'A', 3000),
    row('2026-02-01', 'c2', 'LITS', 'A', 500),
    // Beta: brand new in 2026.
    row('2026-01-01', 'c1', 'SHRC', 'B', 2000),
    // Gamma: billed with no class at all.
    row('2026-01-01', 'ALL', null, 'C', 700),
    // The company reports (class ALL) carry every customer.
    row('2025-03-01', 'ALL', null, 'A-job', 1000),
    row('2026-02-01', 'ALL', null, 'A', 3500),
    row('2026-01-01', 'ALL', null, 'B', 2000),
  ]);
}, 180_000);

afterAll(async () => {
  await harness?.close();
});

const months = ['2026-01-01', '2026-02-01'] as never[];

describe('revenue mix', () => {
  it('splits each business line into existing and net new', async () => {
    const mix = await loadRevenueMix(harness.db, session, { months });
    const shrc = mix.lines.find((line) => line.key === 'SHRC')!;
    expect(shrc).toMatchObject({ total: 5000, existing: 3000, netNew: 2000, existingCustomers: 1, newCustomers: 1 });
    // Acme is new to LITS but not to ARG: growth from an existing customer (cross-sell), not a new logo.
    expect(mix.lines.find((line) => line.key === 'LITS')).toMatchObject({ total: 500, netNew: 0, existingGrowth: 500, crossSell: 500 });
    // Revenue on no class still counts.
    expect(mix.lines.find((line) => line.key === 'NO_CLASS')).toMatchObject({ total: 700 });
  });

  it('counts only customers new to ARG as new logos, and growth against last year', async () => {
    const mix = await loadRevenueMix(harness.db, session, { months });
    expect(mix.total).toMatchObject({ total: 6200, existing: 3500, netNew: 2700 });
    expect(mix.total.existingPriorYear).toBe(0);
    expect(mix.topNew.map((c) => c.name)).toContain('Beta');
    expect(mix.historyFrom).toBe('2025-03-01');
  });

  it('narrows to one business line', async () => {
    const mix = await loadRevenueMix(harness.db, session, { months, divisionCode: 'SHRC' });
    expect(mix.lines.map((line) => line.key)).toEqual(['SHRC']);
    // Each month: existing revenue (same month last year) + existing growth + new logos = revenue.
    expect(mix.byMonth).toEqual([
      { month: '2026-01-01', existing: 0, netNew: 2000, base: 0, growth: 0, total: 2000 },
      { month: '2026-02-01', existing: 3000, netNew: 0, base: 0, growth: 3000, total: 3000 },
    ]);
  });

  it('reads QuickBooks’ Income by Customer report', async () => {
    const notes: string[] = [];
    const written = await conformCustomerIncome(
      harness.db,
      null as never,
      {
        month: '2026-03-01',
        classId: 'ALL',
        className: 'All',
        report: {
          Columns: { Column: [{ ColTitle: '', ColType: 'Customer' }, { ColTitle: 'Income', ColType: 'Money' }, { ColTitle: 'Expenses', ColType: 'Money' }] },
          Rows: {
            Row: [
              { ColData: [{ value: 'Beta', id: 'B' }, { value: '1,250.00' }, { value: '0' }] },
              {
                Header: { ColData: [{ value: 'Acme', id: 'A' }] },
                Rows: { Row: [{ ColData: [{ value: 'Plant 2', id: 'A-job' }, { value: '400' }, { value: '' }] }] },
                Summary: { ColData: [{ value: 'Total Acme' }, { value: '400' }] },
              },
              { Summary: { ColData: [{ value: 'TOTAL' }, { value: '1650' }] } },
            ],
          },
        },
      },
      { divisions: new Map(), excluded: new Set() } as never,
      notes,
    );
    expect(written).toBe(2);
    expect(notes[0]).toMatch(/2 customers billed \$1650/);
  });

  it('treats every QuickBooks record under one account number as one customer, and bridges from last year', async () => {
    const other = await createTestDb();
    try {
      await other.db.insert(t.dimQboCustomer).values([
        { customerId: 'c-old', displayName: '9663 - Centrica Business Solutions Services, Inc.', active: true },
        { customerId: 'c-new', displayName: '9663 - SmartWatt Energy, Inc.', active: true },
        { customerId: 'grow', displayName: '1200 - Grower LLC', active: true },
        { customerId: 'shrink', displayName: '1300 - Shrinker LLC', active: true },
        { customerId: 'gone', displayName: '1400 - Gone LLC', active: true },
        { customerId: 'fresh', displayName: '1500 - Fresh Logo LLC', active: true },
      ]);
      await other.db.insert(t.factCustomerRevenue).values([
        // Centrica billed SHRC in 2025 on one record and in 2026 on another under the same number.
        row('2025-02-01', 'c1', 'SHRC', 'c-old', 21950),
        row('2026-04-01', 'c1', 'SHRC', 'c-new', 30000),
        row('2025-02-01', 'c1', 'SHRC', 'grow', 1000),
        row('2026-02-01', 'c1', 'SHRC', 'grow', 1600),
        row('2025-03-01', 'c1', 'SHRC', 'shrink', 900),
        row('2026-03-01', 'c1', 'SHRC', 'shrink', 400),
        row('2025-01-01', 'c1', 'SHRC', 'gone', 500),
        row('2026-05-01', 'c1', 'SHRC', 'fresh', 2500),
      ]);
      const mix = await loadRevenueMix(other.db, session, {
        months: ['2026-01-01', '2026-02-01', '2026-03-01', '2026-04-01', '2026-05-01', '2026-06-01'] as never[],
      });
      const shrc = mix.lines.find((line) => line.key === 'SHRC')!;
      expect(shrc).toMatchObject({
        priorYearTotal: 24350,
        total: 34500,
        netNew: 2500,
        newCustomers: 1,
        // Existing revenue: what every existing customer billed in the same months last year.
        existingBase: 21950 + 1000 + 900 + 500,
        // Existing growth, net: Centrica +8,050, Grower +600, Shrinker −500, Gone −500.
        existingGrowth: 8050 + 600 - 500 - 500,
        existingIncrease: 8050 + 600,
        existingDecline: 500,
        lostRevenue: 500,
        lostCustomers: 1,
        crossSell: 0,
      });
      // The three parts add up to revenue, and the gross detail to the net growth.
      expect(shrc.existingBase + shrc.existingGrowth + shrc.netNew).toBe(shrc.total);
      expect(shrc.existingIncrease - shrc.existingDecline - shrc.lostRevenue).toBe(shrc.existingGrowth);
      expect(mix.topNew.map((c) => c.name)).toEqual(['1500 - Fresh Logo LLC']);
      const centrica = mix.customers.find((c) => c.customerId === 'acct:9663')!;
      expect(centrica).toMatchObject({ kind: 'existing', firstMonth: '2025-02', name: '9663 - SmartWatt Energy, Inc.' });
      expect(centrica.alsoIncludes).toEqual(['9663 - Centrica Business Solutions Services, Inc.']);
      expect(mix.topDecline.map((c) => c.kind)).toContain('lost');
    } finally {
      await other.close();
    }
  }, 180_000);

  it('writes the customer-level spreadsheet, with the rules and every customer', async () => {
    const { revenueMixCsv } = await import('@/lib/export/revenue-mix-csv');
    const { sumLines } = await import('@/lib/billing/revenue-mix');
    const mix = await loadRevenueMix(harness.db, session, { months });
    const group = sumLines('GROUP:Both', 'Both (SHRC + LITS)', mix.lines.filter((line) => ['SHRC', 'LITS'].includes(line.key)));
    expect(group.total).toBe(5500);
    const csv = revenueMixCsv(mix, {
      periodLabel: 'Jan 26 – Feb 26',
      priorLabel: 'Jan 25 – Feb 25',
      plRevenue: new Map([['SHRC', 5000]]),
      groups: [group],
    });
    expect(csv).toMatch(/HOW EACH CUSTOMER IS CLASSIFIED/);
    expect(csv).toMatch(/Both \(SHRC \+ LITS\)/);
    expect(csv).toMatch(/SHRC,Beta,,New logo,2026-01,2026-01,0\.00,2000\.00,0\.00,0\.00,2000\.00,,First ever billed 2026-01; QuickBooks set-up date not read yet,,2000\.00,/);
    expect(csv).toMatch(/LITS,Acme,,Existing — new to this line \(cross-sell\)/);
  });

  it('counts as a new logo only an account set up in QuickBooks inside the period', async () => {
    const other = await createTestDb();
    try {
      await other.db.insert(t.dimQboCustomer).values([
        // Set up in 2024, first billed in 2026: there before, so growth.
        { customerId: 'old', displayName: '2000 - Sleeper LLC', active: true, createdOn: '2024-05-01' },
        // Set up and first billed in 2026: a new logo.
        { customerId: 'new', displayName: '2100 - Newcomer LLC', active: true, createdOn: '2026-02-03' },
        // A second record made in 2026 for a client known under another number, same name.
        { customerId: 'dup-old', displayName: '2200 - Twin, Inc.', active: false, createdOn: '2023-01-01' },
        { customerId: 'dup-new', displayName: '2201 Twin Inc', active: true, createdOn: '2026-03-01' },
        // New record, same email domain as an older client: counted as new, but flagged.
        { customerId: 'ren-old', displayName: '2300 - Harbor Freight Partners', active: true, createdOn: '2022-01-01', emailDomain: 'harbor.com' },
        { customerId: 'ren-new', displayName: '2301 - HFP Holdings', active: true, createdOn: '2026-01-10', emailDomain: 'harbor.com' },
      ]);
      await other.db.insert(t.factCustomerRevenue).values([
        row('2026-02-01', 'c1', 'SHRC', 'old', 100),
        row('2026-02-01', 'c1', 'SHRC', 'new', 200),
        row('2026-03-01', 'c2', 'LITS', 'new', 50),
        row('2026-03-01', 'c1', 'SHRC', 'dup-new', 400),
        row('2026-01-01', 'c1', 'SHRC', 'ren-new', 800),
        row('2025-01-01', 'c1', 'SHRC', 'ren-old', 10),
      ]);
      const mix = await loadRevenueMix(other.db, session, { months: ['2026-01-01', '2026-02-01', '2026-03-01'] as never[] });
      const kind = Object.fromEntries(mix.customers.map((c) => [`${c.customerId}/${c.lineKey}`, c.kind]));
      expect(kind).toMatchObject({
        'acct:2000/SHRC': 'existing',
        'acct:2100/SHRC': 'new',
        'acct:2100/LITS': 'new',
        'acct:2200/SHRC': 'existing',
        'acct:2301/SHRC': 'new',
      });
      expect(mix.setUpDatesLoaded).toBe(true);
      expect(mix.firstBilledSetUpEarlier).toEqual({ customers: 2, revenue: 500 });
      expect(mix.possibleDuplicates).toEqual({ customers: 1, revenue: 800 });
      expect(mix.customers.find((c) => c.customerId === 'acct:2301')!.possibleMatch).toMatch(/Harbor Freight.*harbor\.com/);

      // Every bucket's accounts add up to the figure it opens from: line, group and total.
      const { accountsAcross, accountsIn } = await import('@/lib/billing/mix-accounts');
      for (const [figures, keys] of [
        ...mix.lines.map((line) => [line, [line.key]] as const),
        [mix.total, null] as const,
      ]) {
        const accounts = accountsAcross(mix.customers, keys ? [...keys] : null, figures.label);
        const sum = (bucket: 'new' | 'base' | 'growth') => accountsIn(accounts, bucket, '2026-01').reduce((n, r) => n + r.amount, 0);
        expect(sum('new')).toBeCloseTo(figures.netNew, 2);
        expect(sum('base')).toBeCloseTo(figures.existingBase, 2);
        expect(sum('growth')).toBeCloseTo(figures.existingGrowth, 2);
      }
      const total = accountsIn(accountsAcross(mix.customers, null, 'ARG Total'), 'new', '2026-01');
      expect(total.find((r) => r.customerId === 'acct:2100')).toMatchObject({ amount: 250 });
      expect(total.find((r) => r.customerId === 'acct:2100')!.reason).toMatch(/Set up in QuickBooks 2026-02-03, inside the period/);
    } finally {
      await other.close();
    }
  }, 180_000);

  it('does not take the day the books were moved for the day an account was set up', async () => {
    const other = await createTestDb();
    try {
      // Sixty old clients stamped with the day of the move, one of which first bills now.
      const moved = Array.from({ length: 60 }, (_, i) => ({ customerId: `m${i}`, displayName: `Moved client ${i}`, active: true, createdOn: '2026-01-06' }));
      // And a busy day of genuinely new accounts, none of which had billed before.
      const batch = Array.from({ length: 60 }, (_, i) => ({ customerId: `n${i}`, displayName: `Fresh account ${i}`, active: true, createdOn: '2026-02-09' }));
      await other.db.insert(t.dimQboCustomer).values([...moved, ...batch]);
      await other.db.insert(t.factCustomerRevenue).values([
        ...moved.slice(1).map((c) => row('2025-02-01', 'c1', 'SHRC', c.customerId, 10)),
        row('2026-03-01', 'c1', 'SHRC', 'm0', 500),
        row('2026-02-01', 'c1', 'SHRC', 'n0', 70),
      ]);
      const mix = await loadRevenueMix(other.db, session, { months: ['2026-01-01', '2026-02-01', '2026-03-01'] as never[] });
      expect(mix.importDays).toEqual(['2026-01-06']);
      const find = (id: string) => mix.customers.find((c) => c.customerId === id)!;
      expect(find('m0')).toMatchObject({ kind: 'existing', broughtOver: true });
      expect(find('n0')).toMatchObject({ kind: 'new', broughtOver: false });
      expect(mix.total.netNew).toBe(70);
      // A new record a person has linked to an older client is that client.
      await other.db.insert(t.mapCompanyCustomer).values({ companyId: 'hub', qboCustomerId: 'm1', alsoCustomerIds: ['n0'] });
      const linked = await loadRevenueMix(other.db, session, { months: ['2026-01-01', '2026-02-01', '2026-03-01'] as never[] });
      expect(linked.total.netNew).toBe(0);
      expect(linked.total.total).toBe(mix.total.total);
      const { classificationOf, setUpLabel } = await import('@/lib/billing/mix-accounts');
      expect(setUpLabel(find('m0'))).toBe('Before 2026-01-06');
      expect(classificationOf(find('m0'), '2026-01')).toMatch(/Already an account when the books were loaded/);
    } finally {
      await other.close();
    }
  }, 180_000);

  it('answers from memory until something is written, then reads again', async () => {
    const before = await loadRevenueMix(harness.db, session, { months });
    await harness.db.insert(t.factCustomerRevenue).values([row('2026-02-01', 'c1', 'SHRC', 'B', 25)]);
    const after = await loadRevenueMix(harness.db, session, { months });
    expect(after.total.total - before.total.total).toBe(25);
  });
});
