import 'server-only';
import Decimal from 'decimal.js';
import type { Database } from '@/lib/db/client';
import { cachedByVersion } from '@/lib/db/versioned-cache';
import * as t from '@/lib/db/schema';
import type { SemanticSession } from '@/lib/semantic/resolve';
import type { MonthKey } from '@/lib/semantic/periods';
import { accountNumberOf, normaliseName, withoutAccountNumber } from '@/lib/billing/accounts';
import type { MixCustomer } from '@/lib/billing/mix-accounts';

export type { MixCustomer } from '@/lib/billing/mix-accounts';

/**
 * The revenue picture, by business line: existing customers' base, growth from
 * existing customers, and true net new (new logos).
 *
 * Westport, November 2026, finalising the 2027 budget: "we have some great
 * existing client growth that should be categorized separately from net new
 * across each business line." And, 3 December 2026: "we want to be able to see
 * a revenue picture showing us all components together (existing client
 * revenue, any growth from existing clients and then true net new)."
 *
 * The rules, stated on every surface that shows them:
 *   - A CUSTOMER is a QuickBooks account number: every QuickBooks record that
 *     starts with the same number (e.g. "9663 - Centrica Business Solutions…"
 *     and "9663 - SmartWatt Energy") is one customer, so a renamed or re-created
 *     record does not look like a new client. Records with the same name — case,
 *     punctuation, "Inc"/"LLC", the number and "(deleted)" set aside — are also
 *     one customer, whatever their numbers. Jobs (sub-customers) count as their
 *     parent.
 *   - NEW LOGO (true net new): "a new logo/account that is setup in QuickBooks
 *     that was not there prior" (Westport, December 2026). The customer's first
 *     QuickBooks record was created inside the period, and it had no income in
 *     ANY business line before it. A customer set up earlier that bills for the
 *     first time now is existing growth, and is labelled so. Until the customer
 *     list has been pulled with its set-up dates, first-ever income decides
 *     alone and every surface says so.
 *   - A newer record that shares a website or email domain, or most of its name,
 *     with an older one is flagged as a possible duplicate and still counted as
 *     it stands: Westport decides whether it is the same client.
 *   - Every other customer is EXISTING. Per business line, against the same
 *     calendar months a year earlier (calendar-year comparisons, never a rolling
 *     12 months — Chris, 3 December 2026):
 *       existing revenue (base) = what existing customers billed in the same
 *                                 months last year;
 *       existing growth         = what they bill now less that — NET: customers
 *                                 billing more, less customers billing less or
 *                                 nothing (lost). Can be negative.
 *   - So: existing base + existing growth + new logos = the period's revenue,
 *     in total, by business line and month by month.
 *   - The growth is also shown gross (increase, decrease, lost), so the net is
 *     never a mystery. It used to be shown gross only, which read as $752K of
 *     growth for SHRC through November 2026 when the net was about $364K.
 * Accrual basis, from QuickBooks' Income by Customer report, which ties to the
 * P&L's income.
 */

export interface MixLine {
  key: string;
  label: string;
  /** The QuickBooks class names that make it up. */
  classes: string[];
  total: number;
  /** Existing customers' revenue this period: base + growth. */
  existing: number;
  /** New-logo revenue: customers with no income before the period. */
  netNew: number;
  /** Existing customers' revenue in the same months last year. */
  existingBase: number;
  /** Existing customers' revenue now less the base: NET growth, can be negative. */
  existingGrowth: number;
  /** Gross: existing customers billing more than last year, the increase. */
  existingIncrease: number;
  /** Of the increase: existing customers new to this business line (cross-sell). */
  crossSell: number;
  /** Gross: existing customers billing less than last year (still billing), the shortfall. */
  existingDecline: number;
  /** Gross: last year's revenue from existing customers with none in the period. */
  lostRevenue: number;
  /** Every customer's revenue in the same months a year earlier. */
  priorYearTotal: number;
  /** Existing customers' revenue in the same months a year earlier. */
  existingPriorYear: number;
  existingCustomers: number;
  newCustomers: number;
  lostCustomers: number;
}

export interface RevenueMix {
  months: MonthKey[];
  /** The first month any customer revenue is loaded for. */
  historyFrom: string | null;
  /** Months of history before the period: how far back "existing" can see. */
  monthsOfHistory: number;
  lines: MixLine[];
  total: MixLine;
  /** Month by month: base + growth + new logos = revenue. */
  byMonth: Array<{ month: string; existing: number; netNew: number; base: number; growth: number; total: number }>;
  topNew: MixCustomer[];
  topGrowth: MixCustomer[];
  topDecline: MixCustomer[];
  /** Every customer row (one per customer and business line). */
  customers: MixCustomer[];
  /** Whether QuickBooks' set-up dates have been read; false = new logos rest on first-ever income alone. */
  setUpDatesLoaded: boolean;
  /** Days on which existing accounts were loaded into QuickBooks in bulk: the date is the load's, not the account's. */
  importDays: string[];
  /** Customers set up before the period that billed for the first time in it: growth, not new logos. */
  firstBilledSetUpEarlier: { customers: number; revenue: number };
  /** New logos that may be an older client under another name. */
  possibleDuplicates: { customers: number; revenue: number };
  unavailable: string | null;
}

const shiftYear = (month: string, years: number) => `${Number(month.slice(0, 4)) + years}${month.slice(4)}`;
const ZERO = new Decimal(0);

export async function loadRevenueMix(
  db: Database,
  session: SemanticSession,
  options: { months: MonthKey[]; divisionCode?: string | null },
): Promise<RevenueMix> {
  const months = [...options.months].sort();
  const empty: RevenueMix = {
    months,
    historyFrom: null,
    monthsOfHistory: 0,
    lines: [],
    total: blank('ARG_TOTAL', 'ARG Total'),
    byMonth: [],
    topNew: [],
    topGrowth: [],
    topDecline: [],
    customers: [],
    setUpDatesLoaded: false,
    importDays: [],
    firstBilledSetUpEarlier: { customers: 0, revenue: 0 },
    possibleDuplicates: { customers: 0, revenue: 0 },
    unavailable: null,
  };
  if (!months.length) return { ...empty, unavailable: 'No months in the period.' };
  const last = months[months.length - 1]!;
  const first = months[0]!;

  const [allRows, customers, linked] = await cachedByVersion(db, 'revenue-by-customer', async () =>
    Promise.all([
      db
        .select({
          month: t.factCustomerRevenue.periodMonth,
          classKey: t.factCustomerRevenue.classKey,
          className: t.factCustomerRevenue.className,
          divisionCode: t.factCustomerRevenue.divisionCode,
          customerId: t.factCustomerRevenue.customerId,
          customerName: t.factCustomerRevenue.customerName,
          income: t.factCustomerRevenue.income,
        })
        .from(t.factCustomerRevenue),
      db
        .select({
          id: t.dimQboCustomer.customerId,
          name: t.dimQboCustomer.displayName,
          parentId: t.dimQboCustomer.parentId,
          createdOn: t.dimQboCustomer.createdOn,
          webDomain: t.dimQboCustomer.webDomain,
          emailDomain: t.dimQboCustomer.emailDomain,
        })
        .from(t.dimQboCustomer),
      db.select({ first: t.mapCompanyCustomer.qboCustomerId, also: t.mapCompanyCustomer.alsoCustomerIds }).from(t.mapCompanyCustomer),
    ]),
  );
  const rows = allRows.filter((row) => String(row.month).slice(0, 10) <= last);

  if (rows.length === 0) {
    return {
      ...empty,
      unavailable:
        'Revenue by customer has not been loaded from QuickBooks yet. Pull QuickBooks — the “Revenue by customer and business line” step — in Admin → Data & pulls.',
    };
  }

  const importDays = bulkImportDays(customers, allRows);
  const identity = customerIdentity(
    customers,
    rows,
    importDays,
    linked.flatMap(({ first: id, also }) => (id && also.length ? [[id, ...also]] : [])),
  );
  const { customerOf } = identity;

  const divisionName = new Map(session.bundle.divisions.map((d) => [d.divisionCode, d.divisionName]));
  const lineOf = (row: (typeof rows)[number]): string =>
    row.divisionCode && row.divisionCode !== 'EXCLUDED' ? row.divisionCode : 'OTHER';

  // revenue[line][customer][month]
  const revenue = new Map<string, Map<string, Map<string, Decimal>>>();
  const classesOf = new Map<string, Set<string>>();
  const allByCustomerMonth = new Map<string, Decimal>(); // ALL report, for the unclassed remainder
  const classedByCustomerMonth = new Map<string, Decimal>();
  // Each customer's QuickBooks records, with the latest month each billed — the latest names it.
  const records = new Map<string, Map<string, string>>();
  let historyFrom: string | null = null;

  const add = (line: string, customer: string, month: string, value: Decimal) => {
    const lineMap = revenue.get(line) ?? new Map<string, Map<string, Decimal>>();
    const customerMap = lineMap.get(customer) ?? new Map<string, Decimal>();
    customerMap.set(month, (customerMap.get(month) ?? ZERO).plus(value));
    lineMap.set(customer, customerMap);
    revenue.set(line, lineMap);
  };

  for (const row of rows) {
    const month = String(row.month).slice(0, 10);
    if (!historyFrom || month < historyFrom) historyFrom = month;
    const { key: customer, record } = customerOf(row.customerId, row.customerName);
    const seen = records.get(customer) ?? new Map<string, string>();
    if (!seen.has(record) || seen.get(record)! < month) seen.set(record, month);
    records.set(customer, seen);
    const value = new Decimal(row.income);
    const key = `${customer}|${month}`;
    if (row.classKey === 'ALL') {
      allByCustomerMonth.set(key, (allByCustomerMonth.get(key) ?? ZERO).plus(value));
      continue;
    }
    classedByCustomerMonth.set(key, (classedByCustomerMonth.get(key) ?? ZERO).plus(value));
    const line = lineOf(row);
    add(line, customer, month, value);
    const set = classesOf.get(line) ?? new Set<string>();
    if (row.className) set.add(row.className);
    classesOf.set(line, set);
  }
  // Revenue on no class: the company report less every class.
  for (const [key, total] of allByCustomerMonth) {
    const rest = total.minus(classedByCustomerMonth.get(key) ?? 0);
    if (rest.abs().lt(0.5)) continue;
    const [customer, month] = key.split('|') as [string, string];
    add('NO_CLASS', customer, month, rest);
  }

  const nameOf = (customer: string) => {
    const list = [...(records.get(customer) ?? new Map<string, string>()).entries()].sort((a, b) => (a[1] < b[1] ? 1 : -1));
    return { name: list[0]?.[0] ?? customer, alsoIncludes: list.slice(1).map(([name]) => name) };
  };

  const inPeriod = new Set(months);
  const priorYearMonths = new Set(months.map((month) => shiftYear(month, -1)));
  const sumWhere = (series: Map<string, Decimal> | undefined, test: (month: string) => boolean) => {
    let total = ZERO;
    for (const [month, value] of series ?? []) if (test(month)) total = total.plus(value);
    return total;
  };
  const earnedBefore = (series: Map<string, Decimal> | undefined) =>
    sumWhere(series, (month) => month < first).gt(0.5);

  const customersOverall = new Map<string, Map<string, Decimal>>();
  for (const lineMap of revenue.values()) {
    for (const [customer, series] of lineMap) {
      const merged = customersOverall.get(customer) ?? new Map<string, Decimal>();
      for (const [month, value] of series) merged.set(month, (merged.get(month) ?? ZERO).plus(value));
      customersOverall.set(customer, merged);
    }
  }
  // New logo is decided once, across every business line: set up in QuickBooks
  // inside the period, and nothing billed before it.
  const existingCustomer = new Set(
    [...customersOverall]
      .filter(([customer, series]) => {
        const setUpOn = identity.setUpOn(customer);
        // An account carried over by a bulk load was there before the load, so
        // before a period that starts in the month of it.
        const there = setUpOn !== null && (setUpOn < first || (importDays.has(setUpOn) && setUpOn.slice(0, 7) === first.slice(0, 7)));
        return earnedBefore(series) || there;
      })
      .map(([customer]) => customer),
  );
  const firstBilled = new Map(
    [...customersOverall].map(([customer, series]) => [
      customer,
      [...series.entries()].filter(([, v]) => v.gt(0)).map(([m]) => m).sort()[0] ?? first,
    ]),
  );

  const customerRows: MixCustomer[] = [];
  const summarise = (key: string, label: string, lineMap: Map<string, Map<string, Decimal>>, record: boolean): MixLine => {
    const line = blank(key, label);
    line.classes = [...(classesOf.get(key) ?? [])].sort();
    for (const [customer, series] of lineMap) {
      const value = sumWhere(series, (month) => inPeriod.has(month)).toNumber();
      const priorYear = sumWhere(series, (month) => priorYearMonths.has(month)).toNumber();
      const has = Math.abs(value) >= 0.5;
      const hadLastYear = Math.abs(priorYear) >= 0.5;
      if (!has && !hadLastYear) continue;
      line.priorYearTotal += priorYear;
      const existing = existingCustomer.has(customer);
      let kind: MixCustomer['kind'];
      if (!existing) {
        line.total += value;
        line.netNew += value;
        line.newCustomers += 1;
        kind = 'new';
      } else {
        line.total += value;
        line.existing += value;
        line.existingBase += priorYear;
        line.existingPriorYear += priorYear;
        line.existingGrowth += value - priorYear;
        if (!has) {
          // Billed in the same months last year, nothing in the period.
          line.lostRevenue += priorYear;
          line.lostCustomers += 1;
          kind = 'lost';
        } else {
          line.existingCustomers += 1;
          const up = Math.max(value - priorYear, 0);
          line.existingIncrease += up;
          if (up > 0 && !earnedBefore(series)) line.crossSell += up;
          line.existingDecline += Math.max(priorYear - value, 0);
          kind = 'existing';
        }
      }
      if (record) {
        const { name, alsoIncludes } = nameOf(customer);
        const inLine = [...series.entries()].filter(([, v]) => v.gt(0)).map(([m]) => m).sort()[0] ?? first;
        const byMonthOf: Record<string, number> = {};
        for (const month of months) {
          const amount = series.get(month);
          if (amount && !amount.isZero()) byMonthOf[month.slice(0, 7)] = amount.toNumber();
        }
        customerRows.push({
          customerId: customer,
          name,
          alsoIncludes,
          line: label,
          lineKey: key,
          revenue: has ? value : 0,
          priorYear,
          kind,
          setUpOn: identity.setUpOn(customer),
          broughtOver: importDays.has(identity.setUpOn(customer) ?? ''),
          possibleMatch: kind === 'new' ? identity.possibleMatch(customer) : null,
          firstMonth: (firstBilled.get(customer) ?? first).slice(0, 7),
          firstMonthInLine: inLine.slice(0, 7),
          byMonth: byMonthOf,
        });
      }
    }
    return line;
  };

  const labelFor = (key: string) =>
    key === 'OTHER'
      ? 'Other classes (Z Alloc, Not Specified…)'
      : key === 'NO_CLASS'
        ? 'No class in QuickBooks'
        : (divisionName.get(key) ?? key);
  const order = [...session.bundle.divisions.map((d) => d.divisionCode), 'OTHER', 'NO_CLASS'];
  const wantDivision = options.divisionCode && options.divisionCode !== 'ARG_TOTAL' ? options.divisionCode : null;
  const lines = order
    .filter((key) => revenue.has(key))
    .filter((key) => !wantDivision || key === wantDivision)
    .map((key) => summarise(key, labelFor(key), revenue.get(key)!, true))
    .filter((line) => Math.abs(line.total) >= 0.5 || Math.abs(line.priorYearTotal) >= 0.5);

  const total = wantDivision
    ? { ...(lines[0] ?? blank(wantDivision, labelFor(wantDivision))) }
    : summarise('ARG_TOTAL', 'ARG Total', customersOverall, false);

  // Month by month, at the level shown.
  const scopeMap = wantDivision ? (revenue.get(wantDivision) ?? new Map()) : customersOverall;
  // Month against the same month last year, so the three parts add up to the
  // month's revenue and the months add up to the period.
  const byMonth = months.map((month) => {
    const lastYear = shiftYear(month, -1);
    let existing = 0;
    let netNew = 0;
    let base = 0;
    for (const [customer, series] of scopeMap) {
      const value = series.get(month)?.toNumber() ?? 0;
      if (existingCustomer.has(customer)) {
        existing += value;
        base += series.get(lastYear)?.toNumber() ?? 0;
      } else netNew += value;
    }
    return { month, existing, netNew, base, growth: existing - base, total: existing + netNew };
  });

  // Counted once per customer, over the lines shown.
  const tally = (test: (row: MixCustomer) => boolean) => {
    const matching = customerRows.filter(test);
    return {
      customers: new Set(matching.map((row) => row.customerId)).size,
      revenue: matching.reduce((sum, row) => sum + row.revenue, 0),
    };
  };

  const monthsOfHistory = historyFrom
    ? Math.max(0, (Number(first.slice(0, 4)) - Number(historyFrom.slice(0, 4))) * 12 + Number(first.slice(5, 7)) - Number(historyFrom.slice(5, 7)))
    : 0;

  return {
    months,
    historyFrom,
    monthsOfHistory,
    lines,
    total,
    byMonth,
    topNew: customerRows.filter((row) => row.kind === 'new').sort((a, b) => b.revenue - a.revenue).slice(0, 15),
    topGrowth: customerRows
      .filter((row) => row.kind === 'existing' && row.revenue - row.priorYear > 0)
      .sort((a, b) => b.revenue - b.priorYear - (a.revenue - a.priorYear))
      .slice(0, 15),
    topDecline: customerRows
      .filter((row) => row.kind !== 'new' && row.revenue - row.priorYear < 0)
      .sort((a, b) => a.revenue - a.priorYear - (b.revenue - b.priorYear))
      .slice(0, 15),
    customers: customerRows,
    setUpDatesLoaded: identity.datesLoaded,
    importDays: [...importDays].sort(),
    firstBilledSetUpEarlier: tally((row) => row.kind === 'existing' && row.firstMonth >= first.slice(0, 7)),
    possibleDuplicates: tally((row) => row.kind === 'new' && row.possibleMatch !== null),
    unavailable: null,
  };
}

interface CustomerRecord {
  id: string;
  name: string;
  parentId: string | null;
  createdOn: string | null;
  webDomain: string | null;
  emailDomain: string | null;
}

/**
 * Days whose "created" date is a bulk load of accounts that already existed.
 *
 * When a company's books are moved into a new QuickBooks file every customer is
 * stamped with the day of the move: at ARG, 2,513 of them on 6 January 2026,
 * 2,208 of which had billed in earlier months. An account cannot bill before it
 * exists, so a day on which most of a large batch already had is a load, not a
 * day of new business.
 */
export function bulkImportDays(
  customers: Array<{ id: string; createdOn: string | null }>,
  rows: Array<{ customerId: string; month: unknown; income: unknown }>,
): Set<string> {
  const firstBilled = new Map<string, string>();
  for (const row of rows) {
    if (!(Number(row.income) > 0)) continue;
    const month = String(row.month).slice(0, 7);
    if (month < (firstBilled.get(row.customerId) ?? '9999')) firstBilled.set(row.customerId, month);
  }
  const days = new Map<string, { created: number; billedBefore: number }>();
  for (const customer of customers) {
    if (!customer.createdOn) continue;
    const day = String(customer.createdOn).slice(0, 10);
    const held = days.get(day) ?? { created: 0, billedBefore: 0 };
    held.created += 1;
    if ((firstBilled.get(customer.id) ?? '9999') < day.slice(0, 7)) held.billedBefore += 1;
    days.set(day, held);
  }
  return new Set(
    [...days].filter(([, { created, billedBefore }]) => created >= 50 && billedBefore * 2 >= created).map(([day]) => day),
  );
}

/** The name a record is compared by: number, "(deleted)", brackets and legal form set aside. */
function comparableName(name: string): string {
  const plain = name.replace(/\((?:deleted|inactive)[^)]*\)/gi, ' ').trim();
  return normaliseName(withoutAccountNumber(plain) ?? plain);
}

/**
 * Which QuickBooks records are one customer, since when, and what else a new
 * one might be.
 *
 * Built over the WHOLE customer list, not only the records that billed: an old
 * record under the same number or name that never billed still means the account
 * was there before.
 */
function customerIdentity(
  customers: CustomerRecord[],
  rows: Array<{ customerId: string; customerName: string | null }>,
  importDays: Set<string>,
  /** Records a person has said are one account (Account billing). */
  linked: string[][],
) {
  const byId = new Map(customers.map((customer) => [customer.id, customer]));
  const topOf = (id: string): string => {
    let current = id;
    const seen = new Set<string>();
    while (byId.get(current)?.parentId && !seen.has(current)) {
      seen.add(current);
      current = byId.get(current)!.parentId!;
    }
    return current;
  };

  // Records that only a report names (no longer in the customer list) join too.
  const names = new Map<string, string>();
  for (const customer of customers) names.set(topOf(customer.id), byId.get(topOf(customer.id))?.name ?? customer.name);
  const recordOf = (customerId: string) => (customerId.startsWith('name:') ? customerId : topOf(customerId));
  for (const row of rows) {
    const record = recordOf(row.customerId);
    if (!names.has(record)) names.set(record, row.customerName ?? record.replace(/^name:/, ''));
  }

  // Union of the records sharing an account number or a name.
  const parent = new Map<string, string>();
  const find = (id: string): string => {
    let root = id;
    while (parent.has(root) && parent.get(root) !== root) root = parent.get(root)!;
    parent.set(id, root);
    return root;
  };
  const firstWith = new Map<string, string>();
  for (const [record, name] of names) {
    find(record);
    const number = accountNumberOf(name);
    const plain = comparableName(name);
    for (const mark of [number ? `#${number}` : null, plain.length >= 4 ? `=${plain}` : null]) {
      if (!mark) continue;
      const other = firstWith.get(mark);
      if (other) parent.set(find(record), find(other));
      else firstWith.set(mark, record);
    }
  }

  for (const ids of linked) {
    const held = ids.map(topOf).filter((record) => names.has(record));
    for (const record of held.slice(1)) {
      const [a, b] = [find(held[0]!), find(record)];
      if (a !== b) parent.set(b, a);
    }
  }

  const members = new Map<string, string[]>();
  for (const record of names.keys()) {
    const root = find(record);
    members.set(root, [...(members.get(root) ?? []), record]);
  }
  const keyOfRoot = new Map<string, string>();
  const rootOfKey = new Map<string, string>();
  for (const [root, list] of members) {
    const number = list.map((record) => accountNumberOf(names.get(record)!)).filter(Boolean).sort()[0];
    const key = number ? `acct:${number}` : root;
    keyOfRoot.set(root, key);
    rootOfKey.set(key, root);
  }

  // The earliest day any record of the customer — jobs included — was created.
  const setUp = new Map<string, string>();
  let datesLoaded = false;
  for (const customer of customers) {
    if (!customer.createdOn) continue;
    datesLoaded = true;
    const root = find(topOf(customer.id));
    const day = String(customer.createdOn).slice(0, 10);
    if (!setUp.has(root) || day < setUp.get(root)!) setUp.set(root, day);
  }

  const domains = new Map<string, Set<string>>();
  for (const customer of customers) {
    for (const domain of [customer.webDomain, customer.emailDomain]) {
      if (!domain) continue;
      const root = find(topOf(customer.id));
      domains.set(domain, (domains.get(domain) ?? new Set<string>()).add(root));
    }
  }
  const wordsOf = new Map<string, string[][]>();
  for (const [root, list] of members) {
    wordsOf.set(root, list.map((record) => comparableName(names.get(record)!).split(' ').filter((word) => word.length > 1)));
  }
  const nameOfRoot = (root: string) => names.get(members.get(root)![0]!)!;
  const olderThan = (other: string, root: string) => {
    const [a, b] = [setUp.get(other), setUp.get(root)];
    return a === undefined || b === undefined || a < b || (importDays.has(a) && !importDays.has(b));
  };

  return {
    datesLoaded,
    customerOf(customerId: string, customerName: string | null): { key: string; record: string } {
      const record = recordOf(customerId);
      return { key: keyOfRoot.get(find(record)) ?? record, record: names.get(record) ?? customerName ?? record };
    },
    setUpOn: (key: string): string | null => setUp.get(rootOfKey.get(key) ?? '') ?? null,
    /** An older customer sharing a domain, or whose name starts with (or is the start of) this one's. */
    possibleMatch(key: string): string | null {
      const root = rootOfKey.get(key);
      if (!root) return null;
      for (const customer of customers) {
        if (find(topOf(customer.id)) !== root) continue;
        for (const domain of [customer.webDomain, customer.emailDomain]) {
          const sharing = domain ? [...(domains.get(domain) ?? [])] : [];
          // A domain many customers share is a broker's or a parent's, not an identity.
          const other = sharing.length <= 3 ? sharing.find((id) => id !== root && olderThan(id, root)) : undefined;
          if (other) return `${nameOfRoot(other)} (same domain, ${domain})`;
        }
      }
      for (const mine of wordsOf.get(root) ?? []) {
        for (const [other, lists] of wordsOf) {
          if (other === root || !olderThan(other, root)) continue;
          for (const theirs of lists) {
            const [short, long] = mine.length <= theirs.length ? [mine, theirs] : [theirs, mine];
            if (short.length < 2 && (short[0]?.length ?? 0) < 7) continue;
            if (short.length && short.every((word, index) => word === long[index])) return `${nameOfRoot(other)} (similar name)`;
          }
        }
      }
      return null;
    },
  };
}

/** Business lines added together — a group of divisions (e.g. Process Service = TP + LITS). */
export function sumLines(key: string, label: string, lines: MixLine[]): MixLine {
  const out = blank(key, label);
  const fields: Array<keyof MixLine> = [
    'total',
    'existing',
    'netNew',
    'existingBase',
    'existingGrowth',
    'existingIncrease',
    'crossSell',
    'existingDecline',
    'lostRevenue',
    'priorYearTotal',
    'existingPriorYear',
  ];
  for (const line of lines) {
    for (const field of fields) (out[field] as number) += line[field] as number;
    out.classes.push(...line.classes);
  }
  // A customer can bill in both lines, so customer counts are not added.
  out.existingCustomers = Number.NaN;
  out.newCustomers = Number.NaN;
  out.lostCustomers = Number.NaN;
  return out;
}

function blank(key: string, label: string): MixLine {
  return {
    key,
    label,
    classes: [],
    total: 0,
    existing: 0,
    netNew: 0,
    existingBase: 0,
    existingGrowth: 0,
    existingIncrease: 0,
    crossSell: 0,
    existingDecline: 0,
    lostRevenue: 0,
    priorYearTotal: 0,
    existingPriorYear: 0,
    existingCustomers: 0,
    newCustomers: 0,
    lostCustomers: 0,
  };
}
