'use client';

import Link from 'next/link';
import { usePathname, useSearchParams } from 'next/navigation';
import {
  BookOpen,
  ChartPie,
  LayoutDashboard,
  Megaphone,
  Moon,
  Settings,
  Sun,
  TrendingUp,
  Wallet,
  Filter,
  LayoutGrid,
  PanelsTopLeft,
  Receipt,
  PieChart,
  Menu,
  X,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { ROLE_LABELS, type AccessRole } from '@/lib/auth/pages';

/**
 * Navigation, grouped by what you came here to do.
 *
 * A flat list of seven asks the reader to hold the whole app in their head to
 * find anything. Grouping separates the three genuinely different reasons
 * somebody opens this: to see how the business did, to plan what happens next,
 * and to set the thing up. The items and their order are unchanged — only the
 * headings are new.
 */
const NAV_GROUPS: Array<{ label: string; items: Array<{ href: string; label: string; icon: typeof Wallet }> }> = [
  {
    label: 'Dashboards',
    items: [
      { href: '/executive', label: 'Executive', icon: LayoutDashboard },
      { href: '/finance', label: 'Finance', icon: Wallet },
      { href: '/sales', label: 'Sales', icon: TrendingUp },
      { href: '/hubspot', label: 'HubSpot Leadership', icon: Filter },
      { href: '/accounts', label: 'Account billing', icon: Receipt },
      { href: '/revenue-mix', label: 'Revenue mix', icon: PieChart },
      { href: '/marketing', label: 'Marketing', icon: Megaphone },
      { href: '/dashboards', label: 'Dashboards', icon: PanelsTopLeft },
      { href: '/views', label: 'Views', icon: LayoutGrid },
    ],
  },
  {
    label: 'Planning',
    items: [{ href: '/forecast', label: 'Forecast', icon: ChartPie }],
  },
  {
    label: 'Reference & setup',
    items: [
      { href: '/kpi-dictionary', label: 'KPI dictionary', icon: BookOpen },
      { href: '/admin', label: 'Admin', icon: Settings },
    ],
  },
];

const PAGE_OF_HREF: Record<string, string> = {
  '/executive': 'executive',
  '/finance': 'finance',
  '/sales': 'sales',
  '/hubspot': 'hubspot',
  '/accounts': 'accounts',
  '/revenue-mix': 'revenue_mix',
  '/marketing': 'marketing',
  '/views': 'views',
  '/dashboards': 'dashboards',
  '/forecast': 'forecast',
  '/kpi-dictionary': 'kpi_dictionary',
};

export function Sidebar({
  userName,
  userRole,
  pages,
  showAdmin,
}: {
  userName: string;
  userRole: string;
  /** The dashboards this person may open; only those are listed. */
  pages: string[];
  showAdmin: boolean;
}) {
  // Only what this person may open (lib/auth/pages.ts); a group left empty
  // is not drawn at all.
  const groups = NAV_GROUPS.map((group) => ({
    ...group,
    items: group.items.filter((item) =>
      item.href === '/admin' ? showAdmin : pages.includes(PAGE_OF_HREF[item.href] ?? ''),
    ),
  })).filter((group) => group.items.length);
  const pathname = usePathname();
  const searchParams = useSearchParams();

  // Navigation preserves the global month and division, so moving between
  // dashboards never silently re-anchors the reporting period.
  const carried = new URLSearchParams();
  const month = searchParams.get('month');
  const division = searchParams.get('division');
  // The period travels too: the same dates on every page.
  for (const key of ['range', 'from', 'to']) {
    const value = searchParams.get(key);
    if (value) carried.set(key, value);
  }
  if (month) carried.set('month', month);
  if (division) carried.set('division', division);
  const suffix = carried.toString() ? `?${carried.toString()}` : '';

  const [open, setOpen] = useState(false);
  // Close the drawer whenever the page changes, so a tap on a link lands on the
  // page rather than on a menu still covering it.
  useEffect(() => setOpen(false), [pathname, month, division]);

  const content = (
    <>
      <div className="flex items-center gap-2.5 px-5 py-4">
        <div
          aria-hidden
          className="h-6 w-6 shrink-0 rounded-md"
          style={{ background: 'linear-gradient(135deg, var(--series-1), var(--series-3))' }}
        />
        <div className="min-w-0">
          <p className="truncate text-[13px] font-semibold leading-tight tracking-tight">
            Alliance Risk
          </p>
          <p className="text-[10px] leading-tight text-[var(--text-muted)]">Westport Financial</p>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto px-2.5 py-2">
        {groups.map((group) => (
          <div key={group.label} className="mb-3 last:mb-0">
            <p
              className="px-2.5 pb-1 text-[10px] font-semibold uppercase tracking-[0.07em]"
              style={{ color: 'var(--text-muted)' }}
            >
              {group.label}
            </p>
            <ul className="space-y-0.5">
              {group.items.map((item) => {
                const active = pathname === item.href || pathname.startsWith(`${item.href}/`);
                const Icon = item.icon;
                return (
                  <li key={item.href}>
                    <Link
                      href={`${item.href}${suffix}`}
                      aria-current={active ? 'page' : undefined}
                      className="flex items-center gap-2.5 rounded-[var(--radius)] px-2.5 py-1.5 text-[12.5px] transition-colors"
                      style={{
                        background: active ? 'var(--surface-2)' : 'transparent',
                        color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                        fontWeight: active ? 600 : 400,
                      }}
                    >
                      <Icon size={15} aria-hidden />
                      {item.label}
                    </Link>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </div>

      <div className="border-t px-4 py-3" style={{ borderColor: 'var(--border)' }}>
        <div className="mb-2.5">
          <p className="truncate text-[12px] font-medium leading-tight">{userName}</p>
          <p className="text-[10.5px] capitalize text-[var(--text-muted)]">
            {ROLE_LABELS[userRole as AccessRole] ?? userRole.toLowerCase().replace('_', ' ')}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <ThemeToggle />
          <form action="/api/logout" method="post">
            <button
              type="submit"
              className="text-[11px] text-[var(--text-muted)] underline-offset-2 hover:underline"
            >
              Sign out
            </button>
          </form>
        </div>
      </div>
    </>
  );

  return (
    <>
      {/* Phones and small tablets: a bar with a menu button, and a drawer. */}
      <div
        className="flex items-center justify-between border-b px-4 py-2.5 md:hidden"
        style={{ background: 'var(--surface-1)', borderColor: 'var(--border)' }}
      >
        <div className="flex items-center gap-2">
          <div aria-hidden className="h-5 w-5 rounded-md" style={{ background: 'linear-gradient(135deg, var(--series-1), var(--series-3))' }} />
          <span className="text-[13px] font-semibold tracking-tight">Alliance Risk</span>
        </div>
        <button
          type="button"
          onClick={() => setOpen(true)}
          aria-label="Open navigation"
          aria-expanded={open}
          className="flex h-8 w-8 items-center justify-center rounded-[var(--radius)] border"
          style={{ borderColor: 'var(--border-strong)' }}
        >
          <Menu size={16} aria-hidden />
        </button>
      </div>
      {open ? (
        <div className="fixed inset-0 z-50 md:hidden" role="dialog" aria-modal="true" aria-label="Navigation">
          <button
            type="button"
            aria-label="Close navigation"
            className="absolute inset-0 bg-black/30"
            onClick={() => setOpen(false)}
          />
          <nav
            className="absolute inset-y-0 left-0 flex w-[260px] max-w-[85vw] flex-col border-r shadow-xl"
            style={{ background: 'var(--surface-1)', borderColor: 'var(--border)' }}
          >
            <button
              type="button"
              onClick={() => setOpen(false)}
              aria-label="Close navigation"
              className="absolute right-3 top-3.5 flex h-7 w-7 items-center justify-center rounded-[var(--radius-sm)] text-[var(--text-secondary)]"
            >
              <X size={15} aria-hidden />
            </button>
            {content}
          </nav>
        </div>
      ) : null}

      {/* Desktop: the fixed sidebar. */}
      <nav
        className="sticky top-0 hidden h-dvh w-[208px] shrink-0 flex-col border-r md:flex"
        style={{ background: 'var(--surface-1)', borderColor: 'var(--border)' }}
      >
        {content}
      </nav>
    </>
  );
}

function ThemeToggle() {
  const [theme, setTheme] = useState<'light' | 'dark' | null>(null);

  useEffect(() => {
    const stored = localStorage.getItem('arg-theme');
    if (stored === 'light' || stored === 'dark') setTheme(stored);
  }, []);

  function toggle() {
    const root = document.documentElement;
    const current =
      theme ?? (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    const next = current === 'dark' ? 'light' : 'dark';
    root.setAttribute('data-theme', next);
    localStorage.setItem('arg-theme', next);
    setTheme(next);
  }

  return (
    <button
      type="button"
      onClick={toggle}
      title="Toggle light and dark"
      className="flex h-6 w-6 items-center justify-center rounded-[var(--radius-sm)] border transition-colors hover:bg-[var(--surface-2)]"
      style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
    >
      {theme === 'dark' ? <Sun size={12} aria-hidden /> : <Moon size={12} aria-hidden />}
      <span className="sr-only">Toggle theme</span>
    </button>
  );
}
