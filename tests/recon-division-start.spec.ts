/**
 * "41 data checks failing", every one a month before Process Service existed.
 *
 * A division is expected from the first month it has a P&L. One that goes
 * missing after that, or never reports at all, still fails.
 */
import { afterAll, beforeAll, expect, it } from 'vitest';
import { and, eq, lt } from 'drizzle-orm';
import { createTestDb, type TestDb } from './helpers/db';
import { seedDatabase } from '@/lib/seed/load';
import * as t from '@/lib/db/schema';
import { checkDivisionSumsTieToTotal } from '@/lib/recon/checks';

let harness: TestDb;
beforeAll(async () => {
  harness = await createTestDb();
  await seedDatabase(harness.db, { quiet: true });
}, 180_000);
afterAll(async () => {
  await harness?.close();
});

const presence = async () =>
  (await checkDivisionSumsTieToTotal(harness.db))
    .filter((finding) => finding.checkName === 'All divisions present in period')
    .sort((a, b) => String(a.periodMonth).localeCompare(String(b.periodMonth)));

it('expects a division from the month it started, and not before', async () => {
  const before = await presence();
  expect(before.length).toBeGreaterThan(2);
  expect(before.every((finding) => finding.status === 'PASS')).toBe(true);
  const months = before.map((finding) => String(finding.periodMonth).slice(0, 10));

  // Closed months are write-protected; the check reads them whichever way they got there.
  await harness.db.execute("set session_replication_role = 'replica'");
  await harness.db.delete(t.factPlActual).where(and(eq(t.factPlActual.divisionCode, 'TP'), lt(t.factPlActual.periodMonth, months[1]!)));
  const later = await presence();
  expect(later[0]).toMatchObject({ status: 'PASS', detail: expect.stringMatching(/TP began later/) });

  await harness.db.delete(t.factPlActual).where(and(eq(t.factPlActual.divisionCode, 'TP'), eq(t.factPlActual.periodMonth, months[2]!)));
  const gap = await presence();
  expect(gap[2]).toMatchObject({ status: 'FAIL', detail: expect.stringMatching(/^TP did not report/) });
  expect(gap.filter((finding) => finding.status === 'FAIL')).toHaveLength(1);
});

it('does not call the month in progress incomplete before every division has booked something', async () => {
  const months = (await presence()).map((finding) => String(finding.periodMonth).slice(0, 10));
  const on = async (today: string) =>
    (await checkDivisionSumsTieToTotal(harness.db, { today: new Date(today) })).find(
      (finding) => finding.checkName === 'All divisions present in period' && String(finding.periodMonth).slice(0, 10) === months[2],
    );

  expect(await on(`${months[2]!.slice(0, 7)}-01T12:00:00Z`)).toMatchObject({ status: 'NOT_APPLICABLE', detail: expect.stringMatching(/just begun: TP has nothing/) });
  expect(await on(`${months[3]!.slice(0, 7)}-01T12:00:00Z`)).toMatchObject({ status: 'FAIL' });
});
