import 'server-only';
import { redirect } from 'next/navigation';
import { getSessionUser, seesFinancials, userPages, type SessionUser } from './session';
import { homePath, type PageId } from './pages';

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

/** For API routes that hand out QuickBooks figures (exports, templates). */
export function deniesFinancials(user: SessionUser | null): Response | null {
  if (!user) return new Response('Your session has expired.', { status: 401 });
  if (!seesFinancials(user)) {
    return new Response('Your access does not include QuickBooks financial data.', { status: 403 });
  }
  return null;
}
