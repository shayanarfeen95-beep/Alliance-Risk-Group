/**
 * Days sales outstanding, per Westport's DSO note (December 2026):
 * "DSO = Accounts Receivable / Net Credit Sales × Days in Period", both monthly
 * and rolling three-month, with average-A/R alternatives, and N/A rather than 0
 * when there are no sales.
 */
import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { dsoOver, getKpiDefinition } from '@/lib/semantic/registry';
import { emptyPl, key, type FactBundle } from '@/lib/semantic/facts';
import { buildPeriodContext, type MonthKey } from '@/lib/semantic/periods';
import type { KpiInput } from '@/lib/semantic/types';

const D = 'SHRC';

function input(month: string, revenue: Record<string, number>, ar: Record<string, number>): KpiInput {
  const pl = new Map();
  for (const [m, value] of Object.entries(revenue)) pl.set(key(m as MonthKey, D), { ...emptyPl(), revenue: new Decimal(value) });
  const company = new Map();
  for (const [m, value] of Object.entries(ar)) company.set(`BS|${m}`, new Map([['accounts_receivable', new Decimal(value)]]));
  const bundle = { pl, bs: new Map(), company, config: new Map() } as unknown as FactBundle;
  return { period: buildPeriodContext(month as MonthKey), bundle, divisions: [D], isConsolidated: true };
}

describe('DSO', () => {
  it("reproduces the note's example: $450,000 A/R ÷ $300,000 sales × 30 days = 45 days", () => {
    const result = dsoOver(input('2026-11-01', { '2026-11-01': 300_000 }, { '2026-11-01': 450_000 }), ['2026-11-01'], 'ending');
    expect(result.value!.toNumber()).toBe(45);
  });

  it('uses the real calendar days — 31 for December', () => {
    const result = dsoOver(input('2026-12-01', { '2026-12-01': 310_000 }, { '2026-12-01': 100_000 }), ['2026-12-01'], 'ending');
    expect(result.value!.toNumber()).toBe(10);
  });

  it('rolls three months: ending A/R ÷ three months of sales × their 91 days', () => {
    const months = ['2026-09-01', '2026-10-01', '2026-11-01'] as MonthKey[];
    const result = dsoOver(
      input('2026-11-01', { '2026-09-01': 300_000, '2026-10-01': 300_000, '2026-11-01': 310_000 }, { '2026-11-01': 455_000 }),
      months,
      'ending',
    );
    // 30 + 31 + 30 = 91 days; 455,000 / 910,000 × 91 = 45.5
    expect(result.value!.toNumber()).toBeCloseTo(45.5, 10);
  });

  it('on average A/R uses (beginning + ending) ÷ 2', () => {
    const result = dsoOver(
      input('2026-11-01', { '2026-11-01': 300_000 }, { '2026-10-01': 350_000, '2026-11-01': 450_000 }),
      ['2026-11-01'],
      'average',
    );
    expect(result.value!.toNumber()).toBe(40); // 400,000 / 300,000 × 30
  });

  it('shows N/A, never 0, when there are no sales', () => {
    const result = dsoOver(input('2026-11-01', { '2026-11-01': 0 }, { '2026-11-01': 450_000 }), ['2026-11-01'], 'ending');
    expect(result.value).toBeNull();
    expect(result.unavailable?.detail).toMatch(/N\/A/);
  });

  it('is N/A when a month of the rolling window has no P&L loaded', () => {
    const months = ['2026-09-01', '2026-10-01', '2026-11-01'] as MonthKey[];
    const result = dsoOver(input('2026-11-01', { '2026-11-01': 300_000 }, { '2026-11-01': 450_000 }), months, 'ending');
    expect(result.value).toBeNull();
  });

  it('is registered as monthly, rolling 3-month and both average-A/R variants', () => {
    for (const id of ['dso', 'dso_rolling_3m', 'dso_avg_ar', 'dso_rolling_3m_avg_ar']) {
      expect(getKpiDefinition(id)?.format).toBe('days');
    }
  });
});
