import 'server-only';
import { redirect } from 'next/navigation';
import { getSessionUser, seesFinancials, userPages, type SessionUser } from './session';
import { homePath, seesRevenueMix, type PageId } from './pages';

/**
 * The guard at the top of every dashboard page. A person who may not open the
 * page is sent to their own first dashboard, never shown an empty or partial one.
 */
export async function requirePage(page: PageId): Promise<SessionUser> {
  const user = await getSessionUser();
  if (!user) redirect('/login');
  if (!userPages(user).includes(page)) redirect(homePath(userPages(user)));
  return user;
}

/** For API routes that hand out the QuickBooks P&L (exports, templates). */
export function deniesFinancials(user: SessionUser | null): Response | null {
  if (!user) return new Response('Your session has expired.', { status: 401 });
  if (!seesFinancials(user)) {
    return new Response('Your access does not include the QuickBooks P&L (the Finance dashboard).', { status: 403 });
  }
  return null;
}

/** For the revenue mix export: open to whoever has the Revenue mix dashboard. */
export function deniesRevenueMix(user: SessionUser | null): Response | null {
  if (!user) return new Response('Your session has expired.', { status: 401 });
  if (!seesRevenueMix(user)) {
    return new Response('Your access does not include the Revenue mix dashboard.', { status: 403 });
  }
  return null;
}
