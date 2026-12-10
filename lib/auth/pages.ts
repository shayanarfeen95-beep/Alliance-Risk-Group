/**
 * Which dashboards a person may open, and whether they may see QuickBooks
 * figures at all.
 *
 * Westport, December 2026: "Setting up ability to have various users (like
 * sales) with limited access and the way it is currently we are not able to
 * remove the Finance piece. We want to be able to assign users by roles." And
 * from the 3 December checkpoint: give Chris Meyer and Mike the sales views
 * "without seeing QuickBooks financial data".
 *
 * Two settings per person, each defaulting from their role:
 *   - pages: the dashboards they may open (the sidebar shows only those);
 *   - financials: whether any QuickBooks figure reaches them. Off means off
 *     everywhere — the financial pages, the exports, the Billed column beside
 *     HubSpot deals, and the assistant, whose QuickBooks data is never loaded
 *     for them.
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
  /** Shows QuickBooks figures: closed to anyone without financial access. */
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
  { id: 'dashboards', label: 'Dashboards', path: '/dashboards', financial: false, description: 'Custom dashboards built by people or the assistant. QuickBooks widgets follow the person’s QuickBooks access.' },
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
  SALES: 'Sales, HubSpot Leadership, Marketing, Dashboards and Views. No QuickBooks figures anywhere.',
};

const SALES_PAGES: PageId[] = ['sales', 'hubspot', 'marketing', 'dashboards', 'views', 'kpi_dictionary'];

/** The role's default: which pages, and whether QuickBooks figures are shown. */
export function roleDefaults(role: AccessRole): { pages: PageId[]; financials: boolean } {
  if (role === 'SALES') return { pages: SALES_PAGES, financials: false };
  return { pages: PAGE_IDS, financials: true };
}

/**
 * What a person may open: their own choice where one is set, else their role's.
 * Without financial access the financial pages are removed whatever was chosen.
 */
export function effectiveAccess(
  role: AccessRole,
  pageAccess: string[] | null | undefined,
  canViewFinancials: boolean | null | undefined,
): { pages: PageId[]; financials: boolean } {
  const defaults = roleDefaults(role);
  const financials = canViewFinancials ?? defaults.financials;
  const chosen = pageAccess
    ? PAGE_IDS.filter((id) => pageAccess.includes(id))
    : defaults.pages;
  const pages = chosen.filter((id) => financials || !PAGES.find((page) => page.id === id)!.financial);
  return { pages, financials };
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

/** Whether QuickBooks figures may reach a user. Absent only on system users. */
export function seesFinancials(user: { canViewFinancials?: boolean }): boolean {
  return user.canViewFinancials !== false;
}
