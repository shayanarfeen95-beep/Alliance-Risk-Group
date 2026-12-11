/**
 * Which dashboards a person may open, and which QuickBooks data follows from
 * that.
 *
 * Westport, December 2026: "Setting up ability to have various users (like
 * sales) with limited access … We want to be able to assign users by roles."
 * Then: "let the dashboards access decide by admin … if they want to give
 * revenue mix dashboard access they cannot so fix it."
 *
 * So the administrator's choice of dashboards is the whole decision. A role
 * only supplies the starting set (Sales: the HubSpot dashboards); whatever
 * dashboards the administrator ticks, the person can open — and the data
 * behind them comes with them, and nothing more:
 *   - Executive, Finance or Forecast → the QuickBooks P&L, balance sheet,
 *     cash and budget (in KPIs, dashboards, exports and the assistant);
 *   - Revenue mix → revenue by customer and business line;
 *   - Account billing → what QuickBooks billed each account (also the Billed
 *     column beside HubSpot deals).
 * Without a dashboard, its data reaches the person nowhere: not on a custom
 * dashboard, not in an export, not through the assistant.
 *
 * Shared by the server (enforcement) and the browser (the admin screen and the
 * sidebar), so it carries no server-only imports.
 */

export type PageId =
  | 'executive'
  | 'finance'
  | 'revenue_mix'
  | 'accounts'
  | 'forecast'
  | 'sales'
  | 'hubspot'
  | 'marketing'
  | 'views'
  | 'dashboards'
  | 'kpi_dictionary';

export interface PageSpec {
  id: PageId;
  label: string;
  path: string;
  /** Shows QuickBooks figures (the data that comes with the page). */
  financial: boolean;
  description: string;
}

export const PAGES: PageSpec[] = [
  { id: 'executive', label: 'Executive', path: '/executive', financial: true, description: 'Company headline: revenue, profit, cash, pipeline.' },
  { id: 'finance', label: 'Finance', path: '/finance', financial: true, description: 'P&L, ties to QuickBooks, balance sheet, cash, aging.' },
  { id: 'revenue_mix', label: 'Revenue mix', path: '/revenue-mix', financial: true, description: 'Existing base, growth and new logos by business line.' },
  { id: 'accounts', label: 'Account billing', path: '/accounts', financial: true, description: 'Won deals against what QuickBooks has billed.' },
  { id: 'forecast', label: 'Forecast', path: '/forecast', financial: true, description: 'Forecast scenarios and the locked forecast.' },
  { id: 'sales', label: 'Sales', path: '/sales', financial: false, description: 'Bookings, pipeline, salespeople (HubSpot).' },
  { id: 'hubspot', label: 'HubSpot Leadership', path: '/hubspot', financial: false, description: 'Leadership deal review (HubSpot).' },
  { id: 'marketing', label: 'Marketing', path: '/marketing', financial: false, description: 'Leads, meetings and conversion (HubSpot).' },
  { id: 'dashboards', label: 'Dashboards', path: '/dashboards', financial: false, description: 'Custom dashboards built by people or the assistant. Each widget follows the dashboards above: a P&L widget needs Finance, a revenue mix widget needs Revenue mix.' },
  { id: 'views', label: 'Views', path: '/views', financial: false, description: 'Saved custom views.' },
  { id: 'kpi_dictionary', label: 'KPI dictionary', path: '/kpi-dictionary', financial: false, description: 'How each measure is defined.' },
];

export const PAGE_IDS = PAGES.map((page) => page.id);

export type AccessRole = 'ADMIN' | 'CFO' | 'EXECUTIVE' | 'DIVISION_MANAGER' | 'VIEWER' | 'SALES';

export const ROLE_LABELS: Record<AccessRole, string> = {
  ADMIN: 'Administrator',
  CFO: 'CFO (Westport)',
  EXECUTIVE: 'Executive',
  DIVISION_MANAGER: 'Division manager',
  VIEWER: 'Viewer',
  SALES: 'Sales',
};

export const ROLE_DESCRIPTIONS: Record<AccessRole, string> = {
  ADMIN: 'Everything, including people, connections and data.',
  CFO: 'Every dashboard; closes months, locks forecasts.',
  EXECUTIVE: 'Every dashboard, read only.',
  DIVISION_MANAGER: 'Every dashboard, for the divisions given.',
  VIEWER: 'Every dashboard, read only, for the divisions given.',
  SALES: 'Starts with Sales, HubSpot Leadership, Marketing, Dashboards and Views. Tick more dashboards (e.g. Revenue mix) to add them.',
};

const SALES_PAGES: PageId[] = ['sales', 'hubspot', 'marketing', 'dashboards', 'views', 'kpi_dictionary'];

/** Dashboards that carry the full QuickBooks P&L, balance sheet, cash and budget. */
export const PL_PAGES: PageId[] = ['executive', 'finance', 'forecast'];

/** The role's starting set of dashboards. */
export function roleDefaults(role: AccessRole): { pages: PageId[]; financials: boolean } {
  if (role === 'SALES') return { pages: SALES_PAGES, financials: false };
  return { pages: PAGE_IDS, financials: true };
}

/**
 * What a person may open: the dashboards the administrator chose, else their
 * role's. The choice is authoritative — a Sales person given Revenue mix gets
 * Revenue mix. `financials` (the QuickBooks P&L, balance sheet and cash) is on
 * exactly when one of the P&L dashboards is among them.
 *
 * `canViewFinancials` is the earlier, separate QuickBooks switch. It is no
 * longer set; a stored "off" is honoured only for someone with no dashboards
 * chosen, so nobody's access widens on its own.
 */
export function effectiveAccess(
  role: AccessRole,
  pageAccess: string[] | null | undefined,
  canViewFinancials?: boolean | null,
): { pages: PageId[]; financials: boolean } {
  const defaults = roleDefaults(role);
  const pages = pageAccess
    ? PAGE_IDS.filter((id) => pageAccess.includes(id))
    : canViewFinancials === false
      ? defaults.pages.filter((id) => !PAGES.find((page) => page.id === id)!.financial)
      : defaults.pages;
  return { pages, financials: PL_PAGES.some((id) => pages.includes(id)) };
}

/** The QuickBooks data a set of dashboards brings, for the admin screen. */
export function dataFromPages(pages: PageId[]): { pl: boolean; revenueMix: boolean; billing: boolean } {
  return {
    pl: PL_PAGES.some((id) => pages.includes(id)),
    revenueMix: pages.includes('revenue_mix'),
    billing: pages.includes('accounts'),
  };
}

/** Where a person lands: their first dashboard. */
export function homePath(pages: PageId[]): string {
  const first = PAGES.find((page) => pages.includes(page.id));
  return first ? first.path : '/no-access';
}

export function pageForPath(pathname: string): PageSpec | null {
  return PAGES.find((page) => pathname === page.path || pathname.startsWith(`${page.path}/`)) ?? null;
}

/** The pages a user may open. Absent only on system users, who see everything. */
export function userPages(user: { pages?: PageId[] }): PageId[] {
  return user.pages ?? PAGE_IDS;
}

/**
 * Whether the QuickBooks P&L, balance sheet, cash and budget may reach a user
 * (they have Executive, Finance or Forecast). Absent only on system users.
 */
export function seesFinancials(user: { canViewFinancials?: boolean }): boolean {
  return user.canViewFinancials !== false;
}

/** Whether revenue by customer (the Revenue mix dashboard's data) may reach a user. */
export function seesRevenueMix(user: { pages?: PageId[] }): boolean {
  return userPages(user).includes('revenue_mix');
}

/** Whether QuickBooks billing by account (the Account billing dashboard's data) may reach a user. */
export function seesBilling(user: { pages?: PageId[] }): boolean {
  return userPages(user).includes('accounts');
}
