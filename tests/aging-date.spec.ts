/**
 * On January 1 the A/R aging said nothing was "not yet due" and a third of it was
 * a month late: open invoices were aged against January 31.
 */
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { createTestDb, type TestDb } from './helpers/db';
import { seedDatabase } from '@/lib/seed/load';
import * as t from '@/lib/db/schema';
import { agingDate, businessDay, type RawBatch } from '@/lib/connectors/types';
import { conformBatch } from '@/lib/etl/conform';
import { compareBatch, saveFingerprints } from '@/lib/etl/fingerprint';

let harness: TestDb;
beforeAll(async () => {
  harness = await createTestDb();
  await seedDatabase(harness.db, { quiet: true });
}, 180_000);
afterAll(async () => {
  vi.useRealTimers();
  await harness?.close();
});

const batch = (): RawBatch => ({
  sourceSystem: 'QBO',
  entity: 'ar_aging',
  window: { start: '2027-01-01', end: '2027-01-01' },
  records: [{ entity: 'ar_aging', key: 'page-1', payload: { QueryResponse: { Invoice: [
    { Id: '1', Balance: 900, DueDate: '2027-01-15', ClassRef: { name: 'SHRC' } },
    { Id: '2', Balance: 400, DueDate: '2026-12-20', ClassRef: { name: 'SHRC' } },
  ] } } }],
  fetchedAt: new Date(),
});

it('ages against today inside the month and its last day afterwards', () => {
  expect(agingDate('2027-01-01', new Date('2027-01-01T12:00:00Z'))).toBe('2027-01-01');
  expect(agingDate('2026-12-01', new Date('2027-01-01T12:00:00Z'))).toBe('2026-12-31');
  // Ten at night in New York is already tomorrow in UTC.
  expect(businessDay(new Date('2027-01-02T03:00:00Z'))).toBe('2027-01-01');
});

it('keeps an invoice due later this month out of past due', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-01-01T12:00:00Z') });
  const outcome = await conformBatch(harness.db, null as never, batch());
  const rows = await harness.db.select().from(t.factAging)
    .where(and(eq(t.factAging.periodMonth, '2027-01-01'), eq(t.factAging.kind, 'AR'), eq(t.factAging.divisionCode, 'SHRC')));
  const buckets = Object.fromEntries(rows.map((row) => [row.bucket, Number(row.amount)]));
  expect(buckets).toMatchObject({ current: 900, '1_30': 400, '31_60': 0 });
  expect(outcome.notes.join(' ')).toContain('Aged against 2027-01-01');
  vi.useRealTimers();
});

it('ages the same open invoices again the next day, and not twice in one day', async () => {
  const at = (day: string) => compareBatch(harness.db, batch(), true, new Date(`${day}T12:00:00Z`));
  const first = await at('2027-01-04');
  await saveFingerprints(harness.db, 'QBO', 'ar_aging', first, null as never);
  expect((await at('2027-01-04')).batch.records).toHaveLength(0);
  expect((await at('2027-01-05')).batch.records).toHaveLength(1);
});
