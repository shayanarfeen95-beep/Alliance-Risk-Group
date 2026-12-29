/**
 * QuickBooks Online connector — §5.1.
 *
 * Read-only. There is no write method on this object, which is how Rule 7
 * ("Never modify source systems") is enforced: not by a flag someone can flip,
 * but by the absence of any code that could.
 *
 * Class is the mechanism for division separation. Class -> division mapping goes
 * through DIM_DIVISION.qbo_class_ids, never through a literal in this file.
 */
import {
  ConnectorNotConfiguredError,
  ConnectorRequestError,
  budgetSpent,
  lastDayOfMonth,
  monthsInWindow,
  requestWithRetry,
  type EntityDescriptor,
  type FetchOptions,
  type FetchWindow,
  type RawBatch,
  type RawRecord,
  type SourceConnector,
} from './types';
import { isConnected, loadCredential, saveCredential } from './credentials';
import { proxy } from './composio';

const TOKEN_URL = 'https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer';

function baseUrl(): string {
  return process.env.QBO_ENVIRONMENT === 'sandbox'
    ? 'https://sandbox-quickbooks.api.intuit.com'
    : 'https://quickbooks.api.intuit.com';
}

const ENTITIES: EntityDescriptor[] = [
  // Reference data first, and that ordering is load-bearing.
  //
  // `syncPlan` walks this array in order, so the position of a descriptor IS
  // the order it is pulled and conformed in. With accounts and classes last,
  // a single "Pull everything" conformed the balance sheet against whatever
  // chart of accounts the warehouse happened to be holding, THEN refreshed the
  // chart — so a newly-seen account failed the balance sheet on every run and
  // was present by the time anybody looked. That is why the balance sheet kept
  // reporting accounts "not in the chart of accounts" while the chart itself
  // showed a healthy row count two lines below it on the same screen.
  {
    entity: 'accounts',
    label: 'Chart of Accounts',
    cadence: 'WEEKLY',
    description: 'Reference data. Alerts on new accounts so nothing lands unmapped.',
  },
  {
    entity: 'classes',
    label: 'Class list',
    cadence: 'WEEKLY',
    description: 'Reference data. Alerts on new classes so nothing lands unmapped.',
  },
  {
    entity: 'profit_and_loss',
    label: 'Profit & Loss by Class, by month',
    cadence: 'DAILY',
    description:
      'The five reporting lines per division per month. Open months refresh nightly; closed months are frozen.',
  },
  {
    entity: 'balance_sheet',
    label: 'Balance Sheet by Class, by month',
    cadence: 'DAILY',
    description:
      'Month-end balances. Drives DSO, DPO, CCC and Cash Runway. Availability by division depends on whether ARG classes its balance sheet (open item 1).',
  },
  {
    entity: 'budgets',
    label: 'Budgets (QuickBooks)',
    cadence: 'DAILY',
    description:
      'The profit-and-loss budgets kept in QuickBooks, by account, class and month. The budget the Finance page measures against; a budget named "Forecast" feeds the rest-of-year outlook.',
  },
  {
    entity: 'trial_balance',
    label: 'Trial Balance (company level)',
    cadence: 'ON_CLOSE',
    description:
      'Every account’s debit and credit for the month, at company level (QuickBooks gives the trial balance no class). Stored beside the other company totals and checked: debits must equal credits. Account-level detail BY division comes from the classed P&L.',
  },
  {
    entity: 'ar_aging',
    label: 'A/R Aging (open invoices)',
    cadence: 'DAILY',
    description:
      'Built from the open invoices themselves rather than an aging report: no QuickBooks aging report carries a class, so none of them can be split by division. An invoice carries its own class, balance and due date. A snapshot of today, not a reconstruction of a past month.',
  },
  {
    entity: 'ap_aging',
    label: 'A/P Aging (open bills)',
    cadence: 'DAILY',
    description:
      'Built from the open bills themselves, for the same reason as A/R. Feeds the DPO reconciliation and the aging view.',
  },
  // Billing by customer: what each account has actually been billed, so a deal
  // closed won in HubSpot can be followed into QuickBooks. Customers first —
  // invoices name the customer they bill.
  {
    entity: 'customers',
    label: 'Customers',
    cadence: 'DAILY',
    description:
      'QuickBooks customers, with their parent and their email and website domains, and the day each was set up, so a HubSpot account can be matched to the customer QuickBooks bills and a new logo can be told from an old one.',
  },
  {
    entity: 'invoices',
    label: 'Invoices and credit memos',
    cadence: 'DAILY',
    description:
      'What each customer was billed and when, from the start of last year: total less sales tax, credit memos netted. After the first pull only what changed is read.',
  },
  // Revenue by customer and business line: which revenue is existing customers
  // and which is new business.
  {
    entity: 'customer_income',
    label: 'Revenue by customer and business line',
    cadence: 'DAILY',
    description:
      'QuickBooks’ Income by Customer report, month by month and once per class, so each customer’s revenue is known per business line — and total revenue can be split into existing customers and net-new ones. Ties to the P&L’s income, accrual basis.',
  },
  // Last, so a month's final figures have landed before it is marked closed.
  {
    entity: 'book_close',
    label: 'Books closed through',
    cadence: 'DAILY',
    description:
      'QuickBooks’ own closing date (Account and Settings → Advanced → Close the books). Every month up to it is shown as closed here, as it is in QuickBooks, and is no longer rewritten by a pull.',
  },
];

/**
 * Which QBO report backs each monthly entity, and the parameters it accepts.
 *
 * QuickBooks does NOT take the same query parameters on every report, and it
 * answers an unsupported one with a 400 rather than ignoring it. Every monthly
 * report was being sent `summarize_column_by=Classes` and a `start_date`, which
 * only the P&L and Balance Sheet accept — that is why the balance sheet run
 * FAILED outright and the trial balance and both aging pulls came back with
 * nothing to conform. Each report's real parameter shape is declared here
 * instead of being assumed uniform.
 */
interface ReportSpec {
  report: string;
  /** A range (P&L, TB) or a position at a date (aging). */
  period: 'range' | 'as_of';
  acceptsBasis: boolean;
  /**
   * Whether a per-class breakdown may be requested. Requesting one is not the
   * same as getting one: a company that does not class this report answers with
   * a single total column, which conform reports rather than mistaking for zero.
   */
  acceptsClasses: boolean;
  /** Explicit column list, for the detail reports that take one. */
  columns?: string;
}

const MONTHLY_REPORTS: Record<string, ReportSpec> = {
  profit_and_loss: { report: 'ProfitAndLoss', period: 'range', acceptsBasis: true, acceptsClasses: true },
  balance_sheet: { report: 'BalanceSheet', period: 'range', acceptsBasis: true, acceptsClasses: true },
  // QuickBooks' Trial Balance has no class dimension at all. It is pulled at
  // company level as the tie-out against the classed P&L and balance sheet;
  // asking it to summarise by class is what made it fail.
  trial_balance: { report: 'TrialBalance', period: 'range', acceptsBasis: true, acceptsClasses: false },
};

/** The query parameters one month of a report actually takes. */
export function reportParams(
  spec: ReportSpec,
  month: string,
  withClasses: boolean,
): Record<string, string> {
  const monthEnd = lastDayOfMonth(month);
  const params: Record<string, string> = {};

  if (spec.period === 'range') {
    params.start_date = month;
    params.end_date = monthEnd;
  } else {
    // Aging is as-at a single date, under a different parameter name entirely.
    params.report_date = monthEnd;
  }

  if (spec.columns) params.columns = spec.columns;
  // Rule 3: ARG reports on the accrual basis. Never mix silently.
  if (spec.acceptsBasis) params.accounting_method = 'Accrual';
  if (spec.acceptsClasses && withClasses) params.summarize_column_by = 'Classes';

  return params;
}

export const REPORT_SPECS = MONTHLY_REPORTS;

interface TokenCache {
  accessToken: string;
  expiresAt: number;
}
let tokenCache: TokenCache | null = null;

async function accessToken(): Promise<string> {
  if (tokenCache && tokenCache.expiresAt > Date.now() + 60_000) {
    return tokenCache.accessToken;
  }

  const credential = await loadCredential('QBO');
  if (!credential) throw new ConnectorNotConfiguredError('QBO');

  const { clientId, clientSecret, refreshToken } = credential.data;
  if (!clientId || !clientSecret || !refreshToken) throw new ConnectorNotConfiguredError('QBO');

  const response = await requestWithRetry(
    TOKEN_URL,
    {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken }),
    },
    'QBO',
  );

  const json = (await response.json()) as {
    access_token: string;
    expires_in: number;
    refresh_token?: string;
  };

  // Intuit ROTATES the refresh token on every use and expires the old one. If
  // the new value is not written back, the connection works today and dies
  // silently the next time the cached access token lapses. This one line is the
  // difference between a connector that lasts and one that fails in a month.
  if (json.refresh_token && json.refresh_token !== refreshToken && credential.origin === 'database') {
    await saveCredential({
      sourceSystem: 'QBO',
      authMethod: 'OAUTH',
      data: { ...credential.data, refreshToken: json.refresh_token },
      accountLabel: credential.accountLabel,
      accountId: credential.accountId,
      scopes: credential.scopes,
      expiresAt: new Date(Date.now() + json.expires_in * 1000),
    });
  }

  tokenCache = {
    accessToken: json.access_token,
    expiresAt: Date.now() + json.expires_in * 1000,
  };
  return json.access_token;
}

/**
 * One call to QuickBooks, however the connection was authorised.
 *
 * Both paths hit the same Intuit endpoints with the same parameters, so the
 * report shapes downstream are identical and there is no second, weaker
 * ingestion route to keep in step. What differs is only who holds the token:
 * Composio injects it server-side, and this process never sees it.
 */
async function callApi(path: string, params: Record<string, string>): Promise<unknown> {
  const credential = await loadCredential('QBO');
  const realmId = credential?.data.realmId;
  if (!credential || !realmId) throw new ConnectorNotConfiguredError('QBO');

  if (credential.authMethod === 'COMPOSIO') {
    const connectedAccountId = credential.data.connectedAccountId;
    if (!connectedAccountId) throw new ConnectorNotConfiguredError('QBO');

    return proxy<unknown>({
      connectedAccountId,
      endpoint: `/v3/company/${realmId}/${path}`,
      method: 'GET',
      query: params,
      headers: { accept: 'application/json' },
    });
  }

  const url = new URL(`${baseUrl()}/v3/company/${realmId}/${path}`);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);

  const response = await requestWithRetry(
    url.toString(),
    {
      headers: {
        Authorization: `Bearer ${await accessToken()}`,
        Accept: 'application/json',
      },
    },
    'QBO',
  );
  return response.json();
}

/**
 * QBO's report API summarises by month OR by class, not both in one call, so
 * classed monthly figures come from one call per month. That is more requests
 * but it is the only shape that yields a division dimension.
 *
 * A classed request that fails is retried once, unclassed. That is open item 1
 * behaving as documented rather than as an outage: a company that does not class
 * its balance sheet gets ARG Total figures and a conform note, where before the
 * entity simply FAILED and the balance sheet never loaded at all.
 */
async function fetchMonthlyReport(
  spec: ReportSpec,
  window: FetchWindow,
  extraParams: Record<string, string> = {},
  options?: FetchOptions,
): Promise<{ records: RawRecord[]; nextCursor: string | null }> {
  const records: RawRecord[] = [];

  // The month boundary is the only place a report fetch may be interrupted.
  // Conform replaces a month wholesale, so half a month landing on its own would
  // read as a genuine collapse in that month's figures rather than as an
  // unfinished pull. A month is fetched entirely or not at all.
  // Only the months the pull asked for, when it asked: the others are already
  // held and unchanged (see FetchOptions.months).
  const inWindow = monthsInWindow(window);
  const months = options?.months ? inWindow.filter((month) => options.months!.includes(month)) : inWindow;
  const resumeAt = options?.cursor ? months.indexOf(options.cursor) : 0;
  const from = resumeAt < 0 ? 0 : resumeAt;

  for (let i = from; i < months.length; i++) {
    const month = months[i]!;

    let payload: unknown;
    try {
      payload = await callApi(`reports/${spec.report}`, {
        ...reportParams(spec, month, true),
        ...extraParams,
      });
    } catch (error) {
      if (!spec.acceptsClasses || !(error instanceof ConnectorRequestError)) throw error;
      payload = await callApi(`reports/${spec.report}`, {
        ...reportParams(spec, month, false),
        ...extraParams,
      });
    }

    records.push({ entity: spec.report, key: month, payload });

    const next = months[i + 1];
    if (next && budgetSpent(options, records.length)) return { records, nextCursor: next };
  }

  return { records, nextCursor: null };
}

/**
 * Every row of a QuickBooks entity, active and inactive, across all pages.
 *
 * `Active in (true, false)` is the documented way to stop QuickBooks filtering
 * to active rows. Paging by STARTPOSITION matters at ARG's size: 314 accounts
 * fits one page today, but a chart of accounts that grows past 1000 would start
 * losing its tail silently, which is the same class of failure as the active
 * filter and just as hard to notice.
 */
type QueryEntity = 'Account' | 'Class' | 'Invoice' | 'Bill' | 'Budget' | 'Customer';

const QUERY_ENTITY_TO_ENTITY: Record<QueryEntity, string> = {
  Account: 'accounts',
  Class: 'classes',
  Invoice: 'ar_aging',
  Bill: 'ap_aging',
  Budget: 'budgets',
  Customer: 'customers',
};

async function queryAll(
  entityName: QueryEntity,
  where?: string,
  fields = '*',
): Promise<RawRecord[]> {
  const pageSize = 1000;
  const records: RawRecord[] = [];
  let startPosition = 1;

  // Reference data must include INACTIVE rows; transactions must not be
  // filtered on Active at all. A deleted account still carries every balance it
  // held on earlier balance sheets, so omitting it does not remove it from the
  // report — only our ability to read one.
  const clause =
    where ??
    (entityName === 'Account' || entityName === 'Class' || entityName === 'Customer'
      ? 'Active in (true, false)'
      : null);

  for (;;) {
    const payload = (await callApi('query', {
      query:
        `select ${fields} from ${entityName}` +
        (clause ? ` where ${clause}` : '') +
        ` startposition ${startPosition} maxresults ${pageSize}`,
    })) as { QueryResponse?: Record<string, unknown[]> };

    records.push({
      entity: QUERY_ENTITY_TO_ENTITY[entityName],
      key: `page-${startPosition}`,
      payload,
    });

    const returned = (payload.QueryResponse?.[entityName] ?? []).length;
    if (returned < pageSize) break;
    startPosition += pageSize;
  }

  return records;
}

/**
 * Invoices and credit memos, a page at a time, resumable.
 *
 * Only the columns the comparison reads are asked for — QuickBooks' query
 * language takes a field list — because a full invoice carries every line item
 * and two years of them is far more than this needs to move or keep.
 *
 * The first pass reads everything dated from January of last year; later passes
 * read only what QuickBooks says was updated since the last completed one, which
 * catches edits and voids (a voided invoice is updated to zero) as well as new
 * invoices.
 */
const BILLING_FIELDS = 'Id, DocNumber, TxnDate, CustomerRef, TotalAmt, Balance, TxnTaxDetail, MetaData';
const BILLING_KINDS = ['Invoice', 'CreditMemo'] as const;

interface BillingCursor {
  kind: number;
  start: number;
}

/**
 * Income by Customer, one month and one class at a time.
 *
 * Westport, November 2026: "how much revenue will come from existing clients vs.
 * net new … by business line." The report filtered to one class gives each
 * customer's Income in that class — a plain three-column report, nothing to
 * guess about. One more call per month without a class is the company total,
 * so revenue on no class is not lost from ARG Total. Resumable between calls.
 */
async function fetchCustomerIncome(
  window: FetchWindow,
  options: FetchOptions | undefined,
): Promise<{ records: RawRecord[]; nextCursor: string | null }> {
  const classes = (
    (await callApi('query', { query: 'select Id, Name, FullyQualifiedName from Class maxresults 1000' })) as {
      QueryResponse?: { Class?: Array<{ Id?: string; Name?: string; FullyQualifiedName?: string }> };
    }
  ).QueryResponse?.Class ?? [];
  const passes: Array<{ id: string; name: string }> = [
    ...classes.filter((c) => c.Id).map((c) => ({ id: String(c.Id), name: c.FullyQualifiedName ?? c.Name ?? String(c.Id) })),
    { id: 'ALL', name: 'All' },
  ];

  const inWindow = monthsInWindow(window);
  const months = options?.months ? inWindow.filter((month) => options.months!.includes(month)) : inWindow;
  let cursor = { month: 0, pass: 0 };
  if (options?.cursor) {
    try {
      cursor = JSON.parse(options.cursor) as typeof cursor;
    } catch {
      // A cursor this code did not write is a fresh start.
    }
  }

  const records: RawRecord[] = [];
  for (let m = cursor.month; m < months.length; m++) {
    const month = months[m]!;
    for (let p = m === cursor.month ? cursor.pass : 0; p < passes.length; p++) {
      const pass = passes[p]!;
      const report = await callApi('reports/CustomerIncome', {
        start_date: month,
        end_date: lastDayOfMonth(month),
        accounting_method: 'Accrual',
        ...(pass.id === 'ALL' ? {} : { class: pass.id }),
      });
      records.push({
        entity: 'customer_income',
        key: `${month}|${pass.id}`,
        payload: { month, classId: pass.id, className: pass.name, report },
      });
      const next = p + 1 < passes.length ? { month: m, pass: p + 1 } : { month: m + 1, pass: 0 };
      if (next.month < months.length && budgetSpent(options, records.length)) {
        return { records, nextCursor: JSON.stringify(next) };
      }
    }
  }
  return { records, nextCursor: null };
}

async function fetchBilling(
  options: FetchOptions | undefined,
): Promise<{ records: RawRecord[]; nextCursor: string | null; watermark: Date | null }> {
  const pageSize = 1000;
  const records: RawRecord[] = [];
  let watermark: Date | null = null;

  let cursor: BillingCursor = { kind: 0, start: 1 };
  if (options?.cursor) {
    try {
      cursor = JSON.parse(options.cursor) as BillingCursor;
    } catch {
      // A cursor this code did not write is a fresh start, not a failure.
    }
  }

  const horizon = `${new Date().getUTCFullYear() - 1}-01-01`;
  const clause = options?.since
    ? `MetaData.LastUpdatedTime >= '${options.since.toISOString().replace(/\.\d{3}Z$/, 'Z')}'`
    : `TxnDate >= '${horizon}'`;

  for (;;) {
    const kind = BILLING_KINDS[cursor.kind];
    if (!kind) return { records, nextCursor: null, watermark };

    const payload = (await callApi('query', {
      query: `select ${BILLING_FIELDS} from ${kind} where ${clause} startposition ${cursor.start} maxresults ${pageSize}`,
    })) as { QueryResponse?: Record<string, Array<{ MetaData?: { LastUpdatedTime?: string } }>> };

    const rows = payload.QueryResponse?.[kind] ?? [];
    records.push({ entity: 'invoices', key: `${kind}-${cursor.start}`, payload: { kind, rows } });
    for (const row of rows) {
      const updated = row.MetaData?.LastUpdatedTime ? new Date(row.MetaData.LastUpdatedTime) : null;
      if (updated && !Number.isNaN(updated.getTime()) && (!watermark || updated > watermark)) {
        watermark = updated;
      }
    }

    cursor = rows.length < pageSize ? { kind: cursor.kind + 1, start: 1 } : { kind: cursor.kind, start: cursor.start + pageSize };
    if (!BILLING_KINDS[cursor.kind]) return { records, nextCursor: null, watermark };
    if (budgetSpent(options, records.reduce((sum, record) => sum + ((record.payload as { rows: unknown[] }).rows.length), 0))) {
      return { records, nextCursor: JSON.stringify(cursor), watermark };
    }
  }
}

/**
 * Every transaction type that moves a P&L or balance-sheet figure.
 *
 * Fed to QuickBooks' change-data-capture endpoint, which lists what was created,
 * edited or deleted since a moment (up to 30 days back). Payroll paychecks are
 * not exposed by Intuit's API at all, which is one reason the latest months are
 * always re-checked regardless of what this reports.
 */
const CDC_ENTITIES = [
  'Invoice', 'SalesReceipt', 'CreditMemo', 'RefundReceipt', 'Payment', 'Deposit',
  'Bill', 'BillPayment', 'VendorCredit', 'Purchase', 'JournalEntry', 'Transfer',
];

/** QuickBooks keeps change data for 30 days; a day's margin stays inside it. */
export const CDC_HORIZON_DAYS = 29;

export async function qboChangedMonths(since: Date): Promise<{ months: string[]; undated: number }> {
  const payload = (await callApi('cdc', {
    entities: CDC_ENTITIES.join(','),
    changedSince: since.toISOString().replace(/\.\d{3}Z$/, 'Z'),
  })) as {
    CDCResponse?: Array<{ QueryResponse?: Array<Record<string, unknown>> }>;
  };

  const months = new Set<string>();
  let undated = 0;
  for (const response of payload.CDCResponse ?? []) {
    for (const group of response.QueryResponse ?? []) {
      for (const [key, value] of Object.entries(group)) {
        if (!Array.isArray(value) || !CDC_ENTITIES.includes(key)) continue;
        for (const item of value as Array<{ TxnDate?: string; status?: string }>) {
          if (item.TxnDate && /^\d{4}-\d{2}/.test(item.TxnDate)) months.add(`${item.TxnDate.slice(0, 7)}-01`);
          else undated += 1;
        }
      }
    }
  }
  return { months: [...months].sort(), undated };
}

export const qboConnector: SourceConnector = {
  sourceSystem: 'QBO',
  label: 'QuickBooks Online',

  entities: () => ENTITIES,

  isConfigured: () => isConnected('QBO'),

  changedMonths: qboChangedMonths,

  async fetch(entity: string, window: FetchWindow, options?: FetchOptions): Promise<RawBatch> {
    if (!(await qboConnector.isConfigured())) throw new ConnectorNotConfiguredError('QBO');

    let records: RawRecord[];
    let nextCursor: string | null = null;

    switch (entity) {
      // Aging comes from the open transactions themselves, not from an aging
      // report. Neither AgedReceivables nor AgedReceivableDetail carries a class
      // column — Intuit's documented column list for the detail report has no
      // klass_name in it, and the summary report is grouped by customer or
      // vendor — so no aging report can be split by division, which is what
      // fact_aging is keyed on. Invoice and Bill both expose ClassRef, Balance
      // and DueDate, so the division is QuickBooks' own attribution and the
      // bucket is arithmetic on a real due date.
      case 'ar_aging':
        records = await queryAll('Invoice', "Balance > '0'");
        break;
      case 'ap_aging':
        records = await queryAll('Bill', "Balance > '0'");
        break;
      case 'profit_and_loss':
      case 'balance_sheet':
      case 'trial_balance': {
        const spec = MONTHLY_REPORTS[entity]!;
        ({ records, nextCursor } = await fetchMonthlyReport(spec, window, {}, options));
        break;
      }
      // Reference data is paged and includes INACTIVE records.
      //
      // QuickBooks' query language filters to active rows unless told otherwise,
      // and `maxresults 1000` silently truncates beyond the first page. Both
      // defaults were wrong here in the same way: a deleted account still
      // carries its historical balances on every prior balance sheet, so
      // omitting it does not remove it from the report — it removes it from
      // dim_account and blocks the month. That is what "27 balance-sheet
      // accounts have no balance_sheet_line … (deleted)" was.
      case 'accounts':
        records = await queryAll('Account');
        break;
      case 'classes':
        records = await queryAll('Class');
        break;
      // Every budget, active or not; conform chooses which one is current. A
      // budget is not windowed by the pull: it is a plan for a whole year, and a
      // partial one would read as a budget that stops in the month the pull did.
      case 'budgets':
        records = await queryAll('Budget');
        break;
      // Every customer, active or not: an inactive customer can still have
      // been billed this year.
      case 'customers':
        records = await queryAll(
          'Customer',
          undefined,
          'Id, DisplayName, CompanyName, FullyQualifiedName, ParentRef, Job, PrimaryEmailAddr, WebAddr, Active, MetaData',
        );
        break;
      case 'book_close': {
        const payload = await callApi('query', { query: 'select * from Preferences' });
        records = [{ entity: 'book_close', key: 'preferences', payload }];
        break;
      }
      case 'customer_income': {
        const income = await fetchCustomerIncome(window, options);
        return {
          sourceSystem: 'QBO',
          entity,
          window,
          records: income.records,
          fetchedAt: new Date(),
          nextCursor: income.nextCursor,
        };
      }
      case 'invoices': {
        const billing = await fetchBilling(options);
        return {
          sourceSystem: 'QBO',
          entity,
          window,
          records: billing.records,
          fetchedAt: new Date(),
          nextCursor: billing.nextCursor,
          watermark: billing.watermark,
        };
      }
      default:
        throw new Error(`Unknown QBO entity "${entity}".`);
    }

    return { sourceSystem: 'QBO', entity, window, records, fetchedAt: new Date(), nextCursor };
  },
};
