import { redirect } from 'next/navigation';
import { getSessionUser } from '@/lib/auth/session';
import { homePath, userPages } from '@/lib/auth/pages';

export default async function Home() {
  const user = await getSessionUser();
  // Each person lands on their own first dashboard — a Sales user on Sales.
  redirect(user ? homePath(userPages(user)) : '/login');
}
