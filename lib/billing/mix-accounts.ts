/**
 * The accounts behind each part of the revenue mix.
 *
 * Westport, December 2026: "For any line of business, would like to understand
 * what accounts comprise the buckets (New Logo or Existing Revenue or Existing
 * Growth)." One set of rules for the page, a dashboard widget, the assistant
 * and the spreadsheet, so an account can never be in one bucket here and
 * another there — and every bucket's accounts add up to the figure it opens
 * from.
 *
 * Shared with the browser, so it imports nothing server-only.
 */

export interface MixCustomer {
  customerId: string;
  name: string;
  /** Other QuickBooks records counted as this customer (same number or same name). */
  alsoIncludes: string[];
  line: string;
  /** The business line's key (division code, OTHER, NO_CLASS). */
  lineKey: string;
  revenue: number;
  priorYear: number;
  kind: 'existing' | 'new' | 'lost';
  /** The day the customer was first set up in QuickBooks; null until the customer list has been pulled with it. */
  setUpOn: string | null;
  /** That day was a bulk load of accounts that already existed, so the account is older than it says. */
  broughtOver: boolean;
  /** The first month the customer billed anything, in any business line. */
  firstMonth: string;
  /** The first month it billed in this business line. */
  firstMonthInLine: string;
  /** Revenue by month of the period, YYYY-MM → amount. */
  byMonth: Record<string, number>;
  /** An older QuickBooks record that may be the same client under another name. Shown, never counted. */
  possibleMatch: string | null;
}

export type MixBucket = 'new' | 'base' | 'growth';

export const MIX_BUCKETS: MixBucket[] = ['new', 'base', 'growth'];

export const MIX_BUCKET_LABELS: Record<MixBucket, string> = {
  new: 'New logos',
  base: 'Existing revenue',
  growth: 'Existing growth',
};

export interface MixAccountRow extends MixCustomer {
  /** What the account contributes to the bucket. */
  amount: number;
  /** Why it is in the bucket, in words. */
  reason: string;
}

/**
 * One row per customer across the given business lines (all of them when null).
 * A customer billing in two lines of a group is one account of the group.
 */
export function accountsAcross(customers: MixCustomer[], lineKeys: string[] | null, label: string): MixCustomer[] {
  const wanted = lineKeys ? new Set(lineKeys) : null;
  const merged = new Map<string, MixCustomer>();
  for (const row of customers) {
    if (wanted && !wanted.has(row.lineKey)) continue;
    const held = merged.get(row.customerId);
    if (!held) {
      merged.set(row.customerId, { ...row, byMonth: { ...row.byMonth } });
      continue;
    }
    held.revenue += row.revenue;
    held.priorYear += row.priorYear;
    held.line = label;
    held.lineKey = label;
    if (row.firstMonthInLine < held.firstMonthInLine) held.firstMonthInLine = row.firstMonthInLine;
    for (const [month, amount] of Object.entries(row.byMonth)) held.byMonth[month] = (held.byMonth[month] ?? 0) + amount;
    if (held.kind !== 'new') held.kind = Math.abs(held.revenue) >= 0.5 ? 'existing' : 'lost';
  }
  return [...merged.values()];
}

const setUp = (row: MixCustomer) =>
  !row.setUpOn
    ? null
    : row.broughtOver
      ? `Already an account when the books were loaded into QuickBooks on ${row.setUpOn}`
      : `Set up in QuickBooks ${row.setUpOn}`;

/** The set-up day as shown in a list. */
export const setUpLabel = (row: Pick<MixCustomer, 'setUpOn' | 'broughtOver'>): string | null =>
  row.setUpOn && row.broughtOver ? `Before ${row.setUpOn}` : row.setUpOn;

/** Why a customer is a new logo, or is not. `from` is the period's first month, YYYY-MM. */
export function classificationOf(row: MixCustomer, from: string): string {
  if (row.kind === 'new') {
    if (row.broughtOver) return `First ever billed ${row.firstMonth}. ${setUp(row)}; its own set-up date is not held`;
    return row.setUpOn
      ? `${setUp(row)}, inside the period; first billed ${row.firstMonth}`
      : `First ever billed ${row.firstMonth}; QuickBooks set-up date not read yet`;
  }
  if (row.firstMonth >= from) {
    return row.setUpOn ? `${setUp(row)}${row.broughtOver ? '' : ', before the period'}; first billed ${row.firstMonth}` : `First billed ${row.firstMonth}`;
  }
  return row.setUpOn && !row.broughtOver && row.setUpOn.slice(0, 7) <= row.firstMonth
    ? `${setUp(row)}; billing since ${row.firstMonth}`
    : `Billing since ${row.firstMonth}`;
}

/** The accounts in one bucket, largest first; their amounts add up to the bucket. */
export function accountsIn(rows: MixCustomer[], bucket: MixBucket, from: string): MixAccountRow[] {
  const out: MixAccountRow[] = [];
  for (const row of rows) {
    if (bucket === 'new') {
      if (row.kind !== 'new' || Math.abs(row.revenue) < 0.005) continue;
      out.push({ ...row, amount: row.revenue, reason: classificationOf(row, from) });
      continue;
    }
    if (row.kind === 'new') continue;
    if (bucket === 'base') {
      if (Math.abs(row.priorYear) < 0.005) continue;
      out.push({ ...row, amount: row.priorYear, reason: classificationOf(row, from) });
      continue;
    }
    const change = row.revenue - row.priorYear;
    if (Math.abs(change) < 0.005) continue;
    const why =
      row.kind === 'lost'
        ? 'Billed last year, nothing this period'
        : change < 0
          ? 'Billing less than last year'
          : row.firstMonth >= from
            ? 'Set up earlier, billing for the first time'
            : row.firstMonthInLine >= from
              ? 'Existing customer, new to this business line'
              : Math.abs(row.priorYear) < 0.005
                ? 'Existing customer, nothing in the same months last year'
                : 'Billing more than last year';
    out.push({ ...row, amount: change, reason: why });
  }
  return out.sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount) || a.name.localeCompare(b.name));
}
