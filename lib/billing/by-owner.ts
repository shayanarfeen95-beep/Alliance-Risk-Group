import 'server-only';
import { createHash } from 'node:crypto';
import Decimal from 'decimal.js';
import { inArray } from 'drizzle-orm';
import type { Database } from '@/lib/db/client';
import { cachedByVersion } from '@/lib/db/versioned-cache';
import * as t from '@/lib/db/schema';
import type { SemanticSession } from '@/lib/semantic/resolve';
import type { DealRecord } from '@/lib/semantic/facts';
import { hasOption } from '@/lib/connectors/hubspot-fields';
import { accountPartOfDealName, invoicesSince, loadCustomerBook, type AccountMatch } from './accounts';

/**
 * What QuickBooks has billed every account a salesperson holds in HubSpot —
 * whatever stage its deals are at.
 *
 * Westport, December 2026, building a dashboard for one salesperson: "I have a
 * list of her accounts but it is not showing what was billed on them … Does
 * this mean that for each of her accounts we have to mark them as closed/won in
 * HubSpot first before it will pull the data or does the stage not matter as
 * long as they are in HubSpot listed?"
 *
 * The stage does not matter here. An account is a salesperson's when they own a
 * deal on it — open, won or lost — or own the company in HubSpot, with or
 * without a deal. Booked-versus-billed (accounts.ts) still starts from won
 * deals, because pace needs a win and an amount to measure against; this
 * answers the plainer question, "what did we bill them?"
 */

export type AccountStanding = 'WON' | 'OPEN' | 'LOST' | 'NO_DEAL';

export const STANDING_LABEL: Record<AccountStanding, string> = {
  WON: 'Closed won',
  OPEN: 'Open deal',
  LOST: 'Closed lost',
  NO_DEAL: 'No deal',
};

export interface OwnerAccountRow {
  key: string;
  companyId: string | null;
  account: string;
  owners: string[];
  standing: AccountStanding;
  /** The HubSpot stages of its deals, by name. */
  stages: string[];
  deals: Array<{ id: string; name: string; owner: string; stage: string; amount: number }>;
  match: AccountMatch;
  /** Billed in the period, net of credit memos, sales tax excluded. */
  billed: number;
  /** Billed in the same days a year earlier. */
  billedPriorYear: number;
  billedLast12Months: number;
  lastInvoice: string | null;
  /** Billed per month of the period, YYYY-MM. */
  monthly: Array<{ month: string; billed: number }>;
  /**
   * Another HubSpot account matched to the same QuickBooks customer, listed
   * first: the billing is shown on both and added up once.
   */
  countedWith: string | null;
  /** The QuickBooks account its billing belongs to: rows sharing one are added up once. */
  billingKey: string | null;
}

export interface OwnerAccounts {
  owners: string[] | null;
  rows: OwnerAccountRow[];
  totals: { accounts: number; matched: number; billing: number; billed: number; billedPriorYear: number };
  /** The first day QuickBooks invoices are held for. */
  invoicesFrom: string | null;
  /** The year-earlier comparison reaches before the invoices held. */
  priorYearPartial: boolean;
  unavailable: string | null;
}

const day = (value: Date) => value.toISOString().slice(0, 10);
const yearEarlier = (value: string) => `${Number(value.slice(0, 4)) - 1}${value.slice(4)}`.replace(/-02-29$/, '-02-28');

export async function loadOwnerAccounts(
  db: Database,
  session: SemanticSession,
  options: {
    /** Salespeople exactly as HubSpot names them; null for every account with a deal. */
    owners: string[] | null;
    start: Date;
    endExclusive: Date;
    linesOfBusiness?: string[] | null;
  },
): Promise<OwnerAccounts> {
  const owners = options.owners?.length ? options.owners : null;
  const book = await loadCustomerBook(db);
  const stageLabel = new Map(session.bundle.dealStages.map((stage) => [stage.stageId, stage.label]));
  const ownerOf = (deal: DealRecord) => deal.ownerName ?? 'Unassigned';

  // --- Whose accounts --------------------------------------------------------
  const lines = options.linesOfBusiness?.length ? options.linesOfBusiness : null;
  const inLine = (deal: DealRecord) => !lines || lines.some((line) => hasOption(deal.lineOfBusiness, line));
  const wanted = new Set<string>();
  for (const deal of session.bundle.deals) {
    if (inLine(deal) && (!owners || owners.includes(ownerOf(deal)))) wanted.add(deal.companyId ?? `deal:${deal.dealId}`);
  }
  // Companies the person owns outright. A Line of Business belongs to a deal,
  // so a company with none cannot be placed in one.
  const owned =
    owners && !lines
      ? await cachedByVersion(db, `companies-of|${[...owners].sort().join('|')}`, async () =>
          db
            .select({ companyId: t.factCompany.companyId, name: t.factCompany.name, domain: t.factCompany.domain, ownerName: t.factCompany.ownerName })
            .from(t.factCompany)
            .where(inArray(t.factCompany.ownerName, owners)),
        )
      : [];
  for (const company of owned) wanted.add(company.companyId);

  const dealsOf = new Map<string, DealRecord[]>();
  for (const deal of session.bundle.deals) {
    const key = deal.companyId ?? `deal:${deal.dealId}`;
    if (!wanted.has(key) || !inLine(deal)) continue;
    const list = dealsOf.get(key) ?? [];
    list.push(deal);
    dealsOf.set(key, list);
  }
  const companyIds = [...wanted].filter((key) => !key.startsWith('deal:')).sort();
  const companies = companyIds.length
    ? await cachedByVersion(db, `companies|${createHash('sha256').update(companyIds.join(',')).digest('hex')}`, async () =>
        db
          .select({ companyId: t.factCompany.companyId, name: t.factCompany.name, domain: t.factCompany.domain, ownerName: t.factCompany.ownerName })
          .from(t.factCompany)
          .where(inArray(t.factCompany.companyId, companyIds)),
      )
    : [];
  const companyById = new Map(companies.map((company) => [company.companyId, company]));

  // --- Which QuickBooks customer each is -------------------------------------
  const accounts = [...wanted].map((key) => {
    const deals = dealsOf.get(key) ?? [];
    const companyId = key.startsWith('deal:') ? null : key;
    const company = companyId ? companyById.get(companyId) : undefined;
    return {
      key,
      companyId,
      company,
      deals,
      match: book.match(companyId, {
        name: company?.name ?? null,
        domain: company?.domain ?? null,
        dealNames: deals.map((deal) => deal.dealName ?? ''),
      }),
    };
  });

  // --- What was billed -------------------------------------------------------
  const from = day(options.start);
  const to = day(options.endExclusive);
  const [priorFrom, priorTo] = [yearEarlier(from), yearEarlier(to)];
  const twelveMonthsAgo = yearEarlier(to);
  const records = new Map<string, string[]>();
  for (const { key, match } of accounts) {
    if (match.customerId) records.set(key, book.recordsOf(match));
  }
  // Accounts sharing any QuickBooks record are one for adding up.
  const group = new Map<string, string>();
  const rootOf = (id: string): string => {
    let root = id;
    while (group.has(root)) root = group.get(root)!;
    return root;
  };
  for (const list of records.values()) {
    for (const id of list) {
      const [a, b] = [rootOf(list[0]!), rootOf(id)];
      if (a !== b) group.set(a < b ? b : a, a < b ? a : b);
    }
  }
  const billingKeyOf = (key: string) => rootOf(records.get(key)![0]!);
  const ids = [...new Set([...records.values()].flat())];
  const invoicesOf = await cachedByVersion(
    db,
    `invoices|${priorFrom}|${createHash('sha256').update([...ids].sort().join(',')).digest('hex')}`,
    () => invoicesSince(db, ids, priorFrom),
  );

  const months: string[] = [];
  for (
    let cursor = new Date(Date.UTC(options.start.getUTCFullYear(), options.start.getUTCMonth(), 1));
    cursor < options.endExclusive && months.length < 60;
    cursor.setUTCMonth(cursor.getUTCMonth() + 1)
  ) {
    months.push(day(cursor).slice(0, 7));
  }

  const rows: OwnerAccountRow[] = accounts.map(({ key, companyId, company, deals, match }) => {
    const invoices = match.customerId ? records.get(key)!.flatMap((id) => invoicesOf.get(id) ?? []) : [];
    const sum = (start: string, end: string) =>
      invoices
        .filter((invoice) => invoice.date >= start && invoice.date < end)
        .reduce((total, invoice) => total.plus(invoice.billed), new Decimal(0))
        .toNumber();
    const byMonth = new Map<string, Decimal>();
    let lastInvoice: string | null = null;
    for (const invoice of invoices) {
      if (invoice.billed.gt(0) && invoice.date < to && (!lastInvoice || invoice.date > lastInvoice)) lastInvoice = invoice.date;
      if (invoice.date < from || invoice.date >= to) continue;
      const month = invoice.date.slice(0, 7);
      byMonth.set(month, (byMonth.get(month) ?? new Decimal(0)).plus(invoice.billed));
    }
    const stage = (deal: DealRecord) => (deal.dealstage ? (stageLabel.get(deal.dealstage) ?? deal.dealstage) : 'No stage');
    return {
      key,
      companyId,
      account: company?.name || accountPartOfDealName(deals[0]?.dealName ?? null) || company?.domain || `Unnamed HubSpot company ${key}`,
      owners: [...new Set([...deals.map(ownerOf), ...(company?.ownerName ? [company.ownerName] : [])])],
      standing: deals.some((deal) => deal.isClosedWon)
        ? 'WON'
        : deals.some((deal) => !deal.isClosed)
          ? 'OPEN'
          : deals.length
            ? 'LOST'
            : 'NO_DEAL',
      stages: [...new Set(deals.map(stage))],
      deals: deals.map((deal) => ({
        id: deal.dealId,
        name: deal.dealName ?? `Deal ${deal.dealId}`,
        owner: ownerOf(deal),
        stage: stage(deal),
        amount: deal.amount.toNumber(),
      })),
      match,
      billed: sum(from, to),
      billedPriorYear: sum(priorFrom, priorTo),
      billedLast12Months: sum(twelveMonthsAgo, to),
      lastInvoice,
      monthly: months.map((month) => ({ month, billed: (byMonth.get(month) ?? new Decimal(0)).toNumber() })),
      countedWith: null,
      billingKey: match.customerId ? billingKeyOf(key) : null,
    };
  });

  const rank: Record<AccountStanding, number> = { WON: 0, OPEN: 1, LOST: 2, NO_DEAL: 3 };
  rows.sort(
    (a, b) =>
      b.billed - a.billed ||
      Number(Boolean(b.match.customerId)) - Number(Boolean(a.match.customerId)) ||
      rank[a.standing] - rank[b.standing] ||
      a.account.localeCompare(b.account),
  );

  // Two HubSpot companies can be one QuickBooks account: added up once.
  const countedAs = new Map<string, string>();
  for (const row of rows) {
    if (!row.billingKey) continue;
    const held = countedAs.get(row.billingKey);
    if (held) row.countedWith = held;
    else countedAs.set(row.billingKey, row.account);
  }
  const counted = rows.filter((row) => !row.countedWith);

  return {
    owners,
    rows,
    totals: {
      accounts: rows.length,
      matched: rows.filter((row) => row.match.customerId).length,
      billing: counted.filter((row) => row.billed > 0).length,
      billed: counted.reduce((sum, row) => sum + row.billed, 0),
      billedPriorYear: counted.reduce((sum, row) => sum + row.billedPriorYear, 0),
    },
    invoicesFrom: book.invoicesFrom,
    priorYearPartial: book.invoicesFrom !== null && book.invoicesFrom.slice(0, 7) > priorFrom.slice(0, 7),
    unavailable: book.unavailable,
  };
}
