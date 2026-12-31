import 'server-only';
import Decimal from 'decimal.js';
import { and, eq, gte, inArray, ne, sql } from 'drizzle-orm';
import type { Database } from '@/lib/db/client';
import { cachedByVersion } from '@/lib/db/versioned-cache';
import * as t from '@/lib/db/schema';
import type { SemanticSession } from '@/lib/semantic/resolve';
import type { DealRecord } from '@/lib/semantic/facts';
import { hasOption } from '@/lib/connectors/hubspot-fields';

/**
 * Booked against billed, account by account.
 *
 * Westport, November 2026: "determine which accounts have started billing in
 * QuickBooks compared to what is closed/won", and "if an account has gone live
 * and we anticipate it billing $100K for the 12 month period, we would like
 * live reporting of progress — and eventually alerts to the Account Manager or
 * Sales Leader."
 *
 * HubSpot knows the deal: who, how much, when it was won and when it went live.
 * QuickBooks knows the invoices: who was billed, how much, when. Nothing in
 * either system says which QuickBooks customer a HubSpot company is, so that
 * link is made here in three steps, strongest first:
 *
 *   1. A person's decision in Admin → Account matching — always wins.
 *   2. A shared domain: the HubSpot company's domain is the QuickBooks
 *      customer's website or email domain.
 *   3. The same name, once case, punctuation and "Inc"/"LLC" are set aside.
 *
 * A match by domain or name is counted, and says how it was made, so Westport
 * can confirm or correct it. Anything weaker is only offered as a suggestion and
 * counts nothing: a booking credited with another customer's invoices is worse
 * than one shown as unmatched.
 *
 * Progress is measured against a straight-line year: the deal's amount is the
 * value expected over the twelve months after it goes live, so three months in,
 * a quarter of it should have billed. That is the assumption Westport stated;
 * it is printed on the page, and the term is a parameter.
 */

export const CONTRACT_MONTHS = 12;
/** Days after go-live before an account with no invoice is flagged. */
export const FIRST_INVOICE_GRACE_DAYS = 45;
/** Below this share of the expected-to-date amount, an account is behind pace. */
export const BEHIND_PACE = 0.75;
/** Above this share, it is ahead. */
export const AHEAD_OF_PACE = 1.25;

export type MatchMethod = 'CONFIRMED' | 'DOMAIN' | 'NAME' | 'NONE' | 'REJECTED';

export type BillingStatus =
  | 'NO_MATCH'
  | 'WAITING'
  | 'NOT_BILLING'
  | 'BEHIND'
  | 'ON_PACE'
  | 'AHEAD'
  | 'REACHED';

export const STATUS_LABEL: Record<BillingStatus, string> = {
  NO_MATCH: 'No QuickBooks customer',
  WAITING: 'Waiting for first invoice',
  NOT_BILLING: 'Not billing',
  BEHIND: 'Behind pace',
  ON_PACE: 'On pace',
  AHEAD: 'Ahead of pace',
  REACHED: 'Contract value billed',
};

export interface CustomerOption {
  id: string;
  name: string;
}

export interface AccountMatch {
  method: MatchMethod;
  customerId: string | null;
  customerName: string | null;
  /** Every customer a person chose, when it is more than one: an account with a QuickBooks record per office. */
  chosen?: CustomerOption[];
  /** Weaker candidates, offered in Admin and never counted. */
  suggestions: CustomerOption[];
  /**
   * Why nothing was matched, in words — the Alpyne checkpoint could not tell
   * whether Pro Max's "No match" meant no billing, no record, or a different
   * name in each system.
   */
  reason?: string;
  /**
   * Other QuickBooks records under the same account number, whose billing is
   * counted too — a renamed or duplicated customer.
   */
  relatedCustomers?: string[];
}

export interface AccountDeal {
  id: string;
  name: string;
  owner: string;
  amount: number;
  closed: string;
  goLive: string;
  stage: string;
  lineOfBusiness: string | null;
}

export interface AccountBillingRow {
  key: string;
  companyId: string | null;
  account: string;
  owners: string[];
  deals: AccountDeal[];
  lineOfBusiness: string | null;
  wonOn: string;
  goLiveOn: string;
  booked: number;
  /** What a straight-line year says should have billed by now. */
  expectedToDate: number;
  billedSinceWon: number;
  billedLast30Days: number;
  /** Billed in the twelve months before the first win — an existing customer. */
  billedBeforeWon: number;
  invoiceCount: number;
  firstInvoice: string | null;
  lastInvoice: string | null;
  pctOfExpected: number | null;
  pctOfContract: number | null;
  status: BillingStatus;
  match: AccountMatch;
  /** Billed per month from the month won to now. */
  monthly: Array<{ month: string; billed: number }>;
  /**
   * Every invoice day read for the customer (net of credit memos, tax
   * excluded), oldest first — so a list can total any period without another
   * round trip: since won, year to date, or months somebody picks.
   */
  invoiceDays: Array<{ date: string; billed: number }>;
}

export interface AccountBilling {
  asOf: string;
  rows: AccountBillingRow[];
  totals: {
    accounts: number;
    matched: number;
    billing: number;
    booked: number;
    expectedToDate: number;
    billedSinceWon: number;
    needAttention: number;
  };
  /** Accounts behind pace or not billing, by the person who owns them. */
  alerts: Array<{ owner: string; rows: Array<{ key: string; account: string; status: BillingStatus; detail: string }> }>;
  /** Set when QuickBooks billing has not been loaded at all. */
  unavailable: string | null;
}

export interface AccountBillingOptions {
  /** Deals won on or after this day. */
  wonFrom: Date;
  /** Deals won before this day. */
  wonTo: Date;
  lineOfBusiness?: string | null;
  /** "Now", for pace. Defaults to the moment of the call. */
  asOf?: Date;
  /** Read invoices from at least this day, for periods before the win. */
  billingFrom?: Date;
}

// ---------------------------------------------------------------------------
// Names and matching
// ---------------------------------------------------------------------------

const LEGAL_SUFFIXES = new Set([
  'inc', 'incorporated', 'llc', 'l', 'c', 'ltd', 'limited', 'corp', 'corporation', 'co', 'company',
  'the', 'pllc', 'pc', 'lp', 'llp', 'plc', 'pa',
]);

/**
 * "The Acme Company, LLC" → "acme". Words, not characters, so "Acme Co" ≠ "Acmeco".
 * Dotted abbreviations are one word first — "Morgan & Morgan, P.A." and
 * "Morgan & Morgan" are the same name, and "J.P. Morgan" is "jp morgan".
 */
export function normaliseName(value: string | null | undefined): string {
  if (!value) return '';
  return value
    .toLowerCase()
    .replace(/\b(?:[a-z]\.\s?){1,}[a-z]\b\.?/g, (letters) => letters.replace(/[.\s]/g, ''))
    .replace(/['’`]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .filter((word) => word && !LEGAL_SUFFIXES.has(word))
    .join(' ');
}

/**
 * Westport's QuickBooks customers carry their account number in front of the
 * name — "10416 - D A Collins", "10357 Town of Niskayuna", even "10403The
 * Medical Center…". HubSpot has the name alone, so the number is set aside
 * before names are compared (the name as written is compared too).
 */
export function withoutAccountNumber(value: string | null | undefined): string | null {
  if (!value) return null;
  const stripped = value.replace(/^\s*\d{4,6}(?:\s*[-–—:.]\s*|\s+|(?=[A-Za-z]))/, '');
  return stripped && stripped !== value ? stripped : null;
}

/** The QuickBooks account number at the front of a customer name, if any. */
export function accountNumberOf(value: string | null | undefined): string | null {
  return value?.match(/^\s*(\d{4,6})(?=\s*[-–—:.]|\s|[A-Za-z])/)?.[1] ?? null;
}

const DELETED = /\(deleted\)\s*$/i;

/** "Acme Corp - New Deal" → "Acme Corp": the account a deal name starts with. */
export function accountPartOfDealName(dealName: string | null): string {
  if (!dealName) return '';
  return dealName.split(/\s+[-–—|:]\s*|\s*[-–—|:]\s+/)[0] ?? dealName;
}

interface CustomerRow {
  customerId: string;
  displayName: string;
  companyName: string | null;
  fullyQualifiedName: string | null;
  parentId: string | null;
  emailDomain: string | null;
  webDomain: string | null;
  /** False for a customer made inactive in QuickBooks. */
  active?: boolean;
}

/** The top of a customer's tree: a job is billed as part of its customer. */
function topOf(id: string, byId: Map<string, CustomerRow>): string {
  let current = byId.get(id);
  const seen = new Set<string>();
  while (current?.parentId && byId.has(current.parentId) && !seen.has(current.parentId)) {
    seen.add(current.customerId);
    current = byId.get(current.parentId);
  }
  return current?.customerId ?? id;
}

type Suggestion = Omit<AccountMatch, 'method'> & { method: 'DOMAIN' | 'NAME' | 'NONE' };
interface MatchableCompany {
  name: string | null;
  domain: string | null;
  dealNames: string[];
}

export function suggestMatch(
  company: MatchableCompany,
  allCustomers: CustomerRow[],
  byId: Map<string, CustomerRow>,
): Suggestion {
  return customerMatcher(allCustomers, byId)(company);
}

/** "decision hr" and "decisionhr" are one name; short names are left alone. */
const squash = (name: string) => {
  const joined = name.replace(/ /g, '');
  return joined.length >= 6 ? joined : null;
};

/**
 * Matching against the whole customer list, indexed once: every account a
 * salesperson holds is compared, not only the handful won this year.
 */
export function customerMatcher(
  allCustomers: CustomerRow[],
  byId: Map<string, CustomerRow>,
): (company: MatchableCompany) => Suggestion {
  const nameOf = (id: string) => byId.get(id)?.displayName ?? id;
  const unique = (ids: string[]) => [...new Set(ids.map((id) => topOf(id, byId)))];

  // QuickBooks renames a deleted customer "… (deleted)"; it is never the one a
  // newly won account is billed as.
  const customers = allCustomers.filter((customer) => !DELETED.test(customer.displayName));

  const domainIndex = new Map<string, string[]>();
  const nameIndex = new Map<string, string[]>();
  const squashedIndex = new Map<string, string[]>();
  const wordIndex = new Map<string, Set<string>>();
  const wordSets = new Map<string, Array<Set<string>>>();
  const push = (index: Map<string, string[]>, key: string, id: string) => {
    const held = index.get(key);
    if (!held) index.set(key, [id]);
    else if (!held.includes(id)) held.push(id);
  };
  const words = (value: string) => new Set(value.split(' ').filter((word) => word.length > 1));
  for (const customer of customers) {
    for (const domain of [customer.webDomain, customer.emailDomain]) if (domain) push(domainIndex, domain, customer.customerId);
    const names = new Set(
      [customer.displayName, customer.companyName, customer.fullyQualifiedName?.split(':')[0]]
        .flatMap((name) => [name, withoutAccountNumber(name)])
        .map(normaliseName)
        .filter(Boolean),
    );
    const sets: Array<Set<string>> = [];
    for (const name of names) {
      push(nameIndex, name, customer.customerId);
      const joined = squash(name);
      if (joined) push(squashedIndex, joined, customer.customerId);
      const set = words(name);
      sets.push(set);
      for (const word of set) wordIndex.set(word, (wordIndex.get(word) ?? new Set<string>()).add(customer.customerId));
    }
    wordSets.set(customer.customerId, sets);
  }

  /** One customer out of several with the same name: the only one still active. */
  const single = (ids: string[]): string | null => {
    if (ids.length === 1) return ids[0]!;
    const active = ids.filter((id) => byId.get(id)?.active !== false);
    return active.length === 1 ? active[0]! : null;
  };
  const found = (method: 'DOMAIN' | 'NAME', id: string): Suggestion => ({
    method,
    customerId: id,
    customerName: nameOf(id),
    suggestions: [],
  });

  return (company) => {
    const domain = company.domain?.toLowerCase().replace(/^www\./, '') ?? null;
    if (domain) {
      const hits = unique(domainIndex.get(domain) ?? []);
      if (hits.length === 1) return found('DOMAIN', hits[0]!);
    }

    // "IVIRMA Global (Everleap Fertility)": the name in brackets is a name too.
    const withAliases = (value: string | null) =>
      value ? [value, value.replace(/\s*\([^)]*\)\s*/g, ' ').trim(), ...[...value.matchAll(/\(([^)]+)\)/g)].map((m) => m[1]!)] : [];
    const wanted = new Set(
      [...withAliases(company.name), ...company.dealNames.map(accountPartOfDealName)].map(normaliseName).filter(Boolean),
    );

    const exact = unique([...wanted].flatMap((name) => nameIndex.get(name) ?? []));
    const picked = single(exact);
    if (picked) return found('NAME', picked);

    // The same letters with the spaces elsewhere: "DecisionHR", "Decision HR".
    if (exact.length === 0) {
      const joined = unique(
        [...wanted].flatMap((name) => {
          const key = squash(name);
          return key ? (squashedIndex.get(key) ?? []) : [];
        }),
      );
      const one = single(joined);
      if (one) return found('NAME', one);
    }

    // Weaker: every word of the shorter name appears in the longer one. Offered,
    // never counted.
    const loose = new Set<string>();
    for (const target of wanted) {
      const b = words(target);
      const nearby = new Set([...b].flatMap((word) => [...(wordIndex.get(word) ?? [])]));
      for (const id of nearby) {
        const similar = (wordSets.get(id) ?? []).some((a) => {
          const [small, large] = a.size <= b.size ? [a, b] : [b, a];
          if (small.size === 0 || [...small].join('').length < 5) return false;
          return [...small].every((word) => large.has(word));
        });
        if (similar) loose.add(id);
      }
    }
    // The customer list's own order, so the same account always offers the same names.
    const candidates = [
      ...new Set([...exact, ...unique(customers.map((c) => c.customerId).filter((id) => loose.has(id)))]),
    ].slice(0, 5);
    const named = company.name ? `“${company.name}”` : 'its name';
    const reason = [
      domain
        ? `No QuickBooks customer has ${domain} as its website or email domain`
        : 'The HubSpot company has no domain, so it cannot be matched by domain',
      exact.length > 1
        ? `${exact.length} QuickBooks customers share the name ${named}, so none is picked`
        : `no QuickBooks customer is named ${named}`,
      candidates.length
        ? 'similar names are listed — pick one in Admin → Account matching if it is the same account'
        : 'nothing similar exists, so the customer is probably not set up in QuickBooks yet, or is under a different name',
    ].join('; ');
    return {
      method: 'NONE',
      customerId: null,
      customerName: null,
      suggestions: candidates.map((id) => ({ id, name: nameOf(id) })),
      reason: `${reason}.`,
    };
  };
}

// ---------------------------------------------------------------------------
// The comparison
// ---------------------------------------------------------------------------

const day = (value: Date) => value.toISOString().slice(0, 10);
const monthOf = (value: string) => `${value.slice(0, 7)}-01`;
const DAY_MS = 86_400_000;
const MONTH_DAYS = 365.25 / 12;

/** When a deal went live: the first time it entered a stage named "live", else its close date. */
function goLiveOf(deal: DealRecord, session: SemanticSession): Date {
  const liveStages = new Set(
    session.bundle.dealStages.filter((stage) => /live/i.test(stage.label)).map((stage) => stage.stageId),
  );
  const entries = session.bundle.stageEntries
    .filter((entry) => entry.dealId === deal.dealId && liveStages.has(entry.stage))
    .map((entry) => entry.enteredAt)
    .sort((a, b) => a.getTime() - b.getTime());
  return entries[0] ?? deal.closedate!;
}

/** One entry per invoice day, oldest first; a customer's sub-customers folded in. */
function dailyTotals(invoices: Array<{ date: string; billed: Decimal }>): Array<{ date: string; billed: number }> {
  const byDay = new Map<string, Decimal>();
  for (const invoice of invoices) {
    byDay.set(invoice.date, (byDay.get(invoice.date) ?? new Decimal(0)).plus(invoice.billed));
  }
  return [...byDay.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, billed]) => ({ date, billed: billed.toDecimalPlaces(2).toNumber() }));
}

/** QuickBooks' customers as billing sees them: who is who, and which records are one account. */
export async function loadCustomerBook(db: Database) {
  const [customers, invoices, decisions] = await cachedByVersion(db, 'customer-book', async () =>
    Promise.all([
      db
        .select({
          customerId: t.dimQboCustomer.customerId,
          displayName: t.dimQboCustomer.displayName,
          companyName: t.dimQboCustomer.companyName,
          fullyQualifiedName: t.dimQboCustomer.fullyQualifiedName,
          parentId: t.dimQboCustomer.parentId,
          emailDomain: t.dimQboCustomer.emailDomain,
          webDomain: t.dimQboCustomer.webDomain,
          active: t.dimQboCustomer.active,
        })
        .from(t.dimQboCustomer),
      db.select({ n: sql<number>`count(*)::int`, from: sql<string | null>`min(${t.factInvoice.txnDate})::text` }).from(t.factInvoice),
      db.select().from(t.mapCompanyCustomer),
    ]),
  );
  const byId = new Map<string, CustomerRow>(customers.map((customer) => [customer.customerId, customer]));
  const decided = new Map(decisions.map((row) => [row.companyId, row.qboCustomerId ? [row.qboCustomerId, ...row.alsoCustomerIds] : []]));

  // A customer's billing includes its sub-customers.
  const children = new Map<string, string[]>();
  // Every QuickBooks record under the same account number is the same account:
  // a rename (IVIRMA → Everleap Fertility, all "10371 - …"), a duplicate, a
  // typo copy. Billing follows the account, not the one record matched.
  const byNumber = new Map<string, string[]>();
  for (const customer of customers) {
    if (customer.parentId) children.set(customer.parentId, [...(children.get(customer.parentId) ?? []), customer.customerId]);
    const number = accountNumberOf(customer.displayName);
    if (number) byNumber.set(number, [...(byNumber.get(number) ?? []), customer.customerId]);
  }
  const subtree = (id: string): string[] => {
    const out = new Set<string>();
    const stack = [id];
    while (stack.length) {
      const next = stack.pop()!;
      if (out.has(next)) continue;
      out.add(next);
      stack.push(...(children.get(next) ?? []));
    }
    return [...out];
  };
  const siblingsOf = (id: string): string[] => {
    const number = accountNumberOf(byId.get(id)?.displayName);
    return number ? (byNumber.get(number) ?? [id]) : [id];
  };
  const suggest = customerMatcher(customers, byId);
  const chosenIds = (match: AccountMatch) => match.chosen?.map((customer) => customer.id) ?? (match.customerId ? [match.customerId] : []);

  return {
    byId,
    siblingsOf,
    /** Every record billed as this account: the customers matched, those under the same number, and their jobs. */
    recordsOf: (match: AccountMatch): string[] => [...new Set(chosenIds(match).flatMap(siblingsOf).flatMap(subtree))],
    /** The first day an invoice is held for. */
    invoicesFrom: invoices[0]?.from?.slice(0, 10) ?? null,
    unavailable:
      customers.length === 0 || Number(invoices[0]?.n ?? 0) === 0
        ? 'QuickBooks invoices have not been loaded yet, so no account can be compared with what it has billed. ' +
          'Pull QuickBooks — the “Customers” and “Invoices and credit memos” steps — in Admin → Data & pulls.'
        : null,
    /** A person's decision first, then a shared domain, then the same name. */
    match(companyId: string | null, company: MatchableCompany): AccountMatch {
      const made: AccountMatch =
        companyId && decided.has(companyId)
          ? (() => {
              const ids = decided.get(companyId) ?? [];
              const customerId = ids[0] ?? null;
              const name = (id: string) => byId.get(id)?.displayName ?? id;
              return {
                method: customerId ? ('CONFIRMED' as const) : ('REJECTED' as const),
                customerId,
                customerName: customerId ? `${name(customerId)}${ids.length > 1 ? ` and ${ids.length - 1} more` : ''}` : null,
                ...(ids.length > 1 ? { chosen: ids.map((id) => ({ id, name: name(id) })) } : {}),
                suggestions: [],
              };
            })()
          : suggest(company);
      if (made.customerId) {
        const ids = chosenIds(made);
        const related = [...new Set(ids.flatMap(siblingsOf))].filter((id) => !ids.includes(id));
        if (related.length) made.relatedCustomers = related.map((id) => byId.get(id)?.displayName ?? id);
      }
      return made;
    },
  };
}

/** Billed per customer record and day since a day, net of credit memos and tax. */
export async function invoicesSince(
  db: Database,
  customerIds: string[],
  since: string,
): Promise<Map<string, Array<{ date: string; billed: Decimal; count: number }>>> {
  const rows = customerIds.length
    ? await db
        .select({
          customerId: t.factInvoice.customerId,
          txnDate: t.factInvoice.txnDate,
          billed: sql<string>`sum(${t.factInvoice.billed})`,
          count: sql<number>`count(*)::int`,
        })
        .from(t.factInvoice)
        .where(and(inArray(t.factInvoice.customerId, customerIds), gte(t.factInvoice.txnDate, since)))
        .groupBy(t.factInvoice.customerId, t.factInvoice.txnDate)
    : [];
  const out = new Map<string, Array<{ date: string; billed: Decimal; count: number }>>();
  for (const row of rows) {
    const date = typeof row.txnDate === 'string' ? row.txnDate.slice(0, 10) : day(row.txnDate as unknown as Date);
    const list = out.get(row.customerId) ?? [];
    list.push({ date, billed: new Decimal(row.billed ?? 0), count: Number(row.count) });
    out.set(row.customerId, list);
  }
  return out;
}

export async function loadAccountBilling(
  db: Database,
  session: SemanticSession,
  options: AccountBillingOptions,
): Promise<AccountBilling> {
  const { bundle } = session;
  const asOf = options.asOf ?? new Date();
  const stageLabel = new Map(bundle.dealStages.map((stage) => [stage.stageId, stage.label]));

  const won = bundle.deals.filter(
    (deal) =>
      deal.isClosedWon &&
      deal.closedate !== null &&
      deal.closedate >= options.wonFrom &&
      deal.closedate < options.wonTo &&
      (!options.lineOfBusiness || hasOption(deal.lineOfBusiness, options.lineOfBusiness)),
  );

  // --- QuickBooks reference data -----------------------------------------
  const book = await loadCustomerBook(db);
  const { unavailable } = book;

  // --- HubSpot accounts ---------------------------------------------------
  const companyIds = [...new Set(won.map((deal) => deal.companyId).filter((id): id is string => Boolean(id)))];
  const companies = companyIds.length
    ? await db
        .select({ companyId: t.factCompany.companyId, name: t.factCompany.name, domain: t.factCompany.domain })
        .from(t.factCompany)
        .where(inArray(t.factCompany.companyId, companyIds))
    : [];
  const companyById = new Map(companies.map((company) => [company.companyId, company]));

  const groups = new Map<string, DealRecord[]>();
  for (const deal of won) {
    const key = deal.companyId ?? `deal:${deal.dealId}`;
    groups.set(key, [...(groups.get(key) ?? []), deal]);
  }

  // Match every account first, so invoices are read only for the customers
  // that matter rather than for the whole ledger.
  const matches = new Map<string, AccountMatch>();
  for (const [key, deals] of groups) {
    const companyId = deals[0]!.companyId;
    const company = companyId ? companyById.get(companyId) : undefined;
    matches.set(
      key,
      book.match(companyId, {
        name: company?.name ?? null,
        domain: company?.domain ?? null,
        dealNames: deals.map((deal) => deal.dealName ?? ''),
      }),
    );
  }

  const treeOf = new Map([...matches].map(([key, match]) => [key, book.recordsOf(match)]));
  const allIds = [...new Set([...treeOf.values()].flat())];

  const earliestWon = won.reduce<Date | null>(
    (min, deal) => (!min || deal.closedate! < min ? deal.closedate! : min),
    null,
  );
  const yearBeforeFirstWin = earliestWon ? new Date(earliestWon.getTime() - 366 * DAY_MS) : asOf;
  const since =
    options.billingFrom && options.billingFrom < yearBeforeFirstWin ? options.billingFrom : yearBeforeFirstWin;

  const invoicesOf = await invoicesSince(db, allIds, day(since));

  // --- One row per account ------------------------------------------------
  const rows: AccountBillingRow[] = [];
  for (const [key, deals] of groups) {
    const match = matches.get(key)!;
    const companyId = deals[0]!.companyId;
    const company = companyId ? companyById.get(companyId) : undefined;

    const accountDeals: AccountDeal[] = deals.map((deal) => ({
      id: deal.dealId,
      name: deal.dealName ?? `Deal ${deal.dealId}`,
      owner: deal.ownerName ?? 'Unassigned',
      amount: deal.amount.toNumber(),
      closed: day(deal.closedate!),
      goLive: day(goLiveOf(deal, session)),
      stage: deal.dealstage ? (stageLabel.get(deal.dealstage) ?? deal.dealstage) : '—',
      lineOfBusiness: deal.lineOfBusiness,
    }));

    const wonOn = accountDeals.map((deal) => deal.closed).sort()[0]!;
    const goLiveOn = accountDeals.map((deal) => deal.goLive).sort()[0]!;
    const booked = deals.reduce((sum, deal) => sum.plus(deal.amount), new Decimal(0));

    // Each deal is on its own clock: a second deal won later has billed for less time.
    const expected = accountDeals.reduce((sum, deal) => {
      const months = Math.max(0, (asOf.getTime() - new Date(`${deal.goLive}T00:00:00Z`).getTime()) / DAY_MS / MONTH_DAYS);
      return sum.plus(new Decimal(deal.amount).times(Math.min(1, months / CONTRACT_MONTHS)));
    }, new Decimal(0));

    const invoices = treeOf.get(key)!.flatMap((id) => invoicesOf.get(id) ?? []);
    const sinceWon = invoices.filter((invoice) => invoice.date >= wonOn);
    const yearBefore = day(new Date(new Date(`${wonOn}T00:00:00Z`).getTime() - 365 * DAY_MS));
    const before = invoices.filter((invoice) => invoice.date < wonOn && invoice.date >= yearBefore);
    const last30 = day(new Date(asOf.getTime() - 30 * DAY_MS));

    const sum = (list: typeof invoices) => list.reduce((total, invoice) => total.plus(invoice.billed), new Decimal(0));
    const billedSinceWon = sum(sinceWon);
    const dates = sinceWon.filter((invoice) => !invoice.billed.isZero()).map((invoice) => invoice.date).sort();

    const monthlyMap = new Map<string, Decimal>();
    for (const invoice of sinceWon) {
      const month = monthOf(invoice.date);
      monthlyMap.set(month, (monthlyMap.get(month) ?? new Decimal(0)).plus(invoice.billed));
    }
    const monthly: AccountBillingRow['monthly'] = [];
    for (let cursor = new Date(`${monthOf(wonOn)}T00:00:00Z`); cursor <= asOf; cursor.setUTCMonth(cursor.getUTCMonth() + 1)) {
      const month = day(cursor);
      monthly.push({ month, billed: (monthlyMap.get(month) ?? new Decimal(0)).toNumber() });
    }

    const daysLive = (asOf.getTime() - new Date(`${goLiveOn}T00:00:00Z`).getTime()) / DAY_MS;
    const pctOfExpected = expected.gt(0) ? billedSinceWon.div(expected).toNumber() : null;
    const status: BillingStatus = !match.customerId
      ? 'NO_MATCH'
      : billedSinceWon.lte(0)
        ? daysLive > FIRST_INVOICE_GRACE_DAYS
          ? 'NOT_BILLING'
          : 'WAITING'
        : booked.gt(0) && billedSinceWon.gte(booked)
          ? 'REACHED'
          : pctOfExpected === null
            ? 'ON_PACE'
            : pctOfExpected < BEHIND_PACE
              ? 'BEHIND'
              : pctOfExpected > AHEAD_OF_PACE
                ? 'AHEAD'
                : 'ON_PACE';

    rows.push({
      key,
      companyId,
      account: company?.name ?? accountPartOfDealName(deals[0]!.dealName) ?? key,
      owners: [...new Set(accountDeals.map((deal) => deal.owner))],
      deals: accountDeals,
      lineOfBusiness: deals[0]!.lineOfBusiness,
      wonOn,
      goLiveOn,
      booked: booked.toNumber(),
      expectedToDate: expected.toNumber(),
      billedSinceWon: billedSinceWon.toNumber(),
      billedLast30Days: sum(sinceWon.filter((invoice) => invoice.date >= last30)).toNumber(),
      billedBeforeWon: sum(before).toNumber(),
      invoiceCount: sinceWon.reduce((total, invoice) => total + invoice.count, 0),
      firstInvoice: dates[0] ?? null,
      lastInvoice: dates[dates.length - 1] ?? null,
      pctOfExpected,
      pctOfContract: booked.gt(0) ? billedSinceWon.div(booked).toNumber() : null,
      status,
      match,
      monthly,
      invoiceDays: dailyTotals(invoices),
    });
  }

  rows.sort((a, b) => b.booked - a.booked || a.account.localeCompare(b.account));

  const attention = (row: AccountBillingRow) => row.status === 'NOT_BILLING' || row.status === 'BEHIND';
  const alertsByOwner = new Map<string, AccountBilling['alerts'][number]['rows']>();
  for (const row of rows.filter(attention)) {
    for (const owner of row.owners) {
      alertsByOwner.set(owner, [
        ...(alertsByOwner.get(owner) ?? []),
        {
          key: row.key,
          account: row.account,
          status: row.status,
          detail:
            row.status === 'NOT_BILLING'
              ? `Live since ${row.goLiveOn}, nothing billed yet`
              : `${Math.round((row.pctOfExpected ?? 0) * 100)}% of the amount expected by now has billed`,
        },
      ]);
    }
  }

  return {
    asOf: day(asOf),
    rows,
    totals: {
      accounts: rows.length,
      matched: rows.filter((row) => row.match.customerId).length,
      billing: rows.filter((row) => row.billedSinceWon > 0).length,
      booked: rows.reduce((total, row) => total + row.booked, 0),
      expectedToDate: rows.reduce((total, row) => total + row.expectedToDate, 0),
      billedSinceWon: rows.reduce((total, row) => total + row.billedSinceWon, 0),
      needAttention: rows.filter(attention).length,
    },
    alerts: [...alertsByOwner.entries()]
      .map(([owner, list]) => ({ owner, rows: list }))
      .sort((a, b) => b.rows.length - a.rows.length || a.owner.localeCompare(b.owner)),
    unavailable,
  };
}

/** Top-level QuickBooks customers, for choosing a match by hand. */
export async function listCustomerOptions(db: Database): Promise<CustomerOption[]> {
  const rows = await db
    .select({ id: t.dimQboCustomer.customerId, name: t.dimQboCustomer.displayName, parentId: t.dimQboCustomer.parentId })
    .from(t.dimQboCustomer);
  return rows
    .filter((row) => !row.parentId)
    .map((row) => ({ id: row.id, name: row.name }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Records Westport's decision about which QuickBooks customer an account is.
 *
 * `customerId` null is the explicit answer "no QuickBooks customer"; `auto`
 * withdraws the decision and goes back to the suggested match. Several ids say
 * the account is billed as all of them.
 */
export async function decideAccountMatch(
  db: Database,
  userId: string,
  decision: { companyId: string; customerId: string | string[] | null | 'auto' },
): Promise<void> {
  if (decision.customerId === 'auto') {
    await db.delete(t.mapCompanyCustomer).where(sql`${t.mapCompanyCustomer.companyId} = ${decision.companyId}`);
    return;
  }
  const ids = decision.customerId === null ? [] : [...new Set([decision.customerId].flat())];
  if (ids.length) {
    const held = await db
      .select({ id: t.dimQboCustomer.customerId })
      .from(t.dimQboCustomer)
      .where(inArray(t.dimQboCustomer.customerId, ids));
    if (held.length < ids.length) throw new Error('That QuickBooks customer is not in the customer list — pull QuickBooks customers first.');
    // Two accounts may be one customer (added up once), but not share only part
    // of their billing: no total could then count each invoice once.
    const others = await db.select().from(t.mapCompanyCustomer).where(ne(t.mapCompanyCustomer.companyId, decision.companyId));
    for (const other of others) {
      const theirs = other.qboCustomerId ? [other.qboCustomerId, ...other.alsoCustomerIds] : [];
      const shared = theirs.filter((id) => ids.includes(id));
      if (shared.length && shared.length < theirs.length && shared.length < ids.length) {
        const [company] = await db.select({ name: t.factCompany.name }).from(t.factCompany).where(eq(t.factCompany.companyId, other.companyId));
        throw new Error(`Some of these QuickBooks customers are already part of ${company?.name ?? 'another account'}. Untick them here, or change that account first.`);
      }
    }
  }
  const values = {
    companyId: decision.companyId,
    qboCustomerId: ids[0] ?? null,
    alsoCustomerIds: ids.slice(1),
    decidedByUserId: userId,
    decidedAt: new Date(),
  };
  await db
    .insert(t.mapCompanyCustomer)
    .values(values)
    .onConflictDoUpdate({ target: t.mapCompanyCustomer.companyId, set: values });
}
