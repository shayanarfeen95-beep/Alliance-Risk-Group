import { deniesRevenueMix } from '@/lib/auth/access';
import { seesFinancials } from '@/lib/auth/pages';
import { getSessionUser } from '@/lib/auth/session';
import { getDb } from '@/lib/db/client';
import * as t from '@/lib/db/schema';
import { loadRevenueMix, sumLines } from '@/lib/billing/revenue-mix';
import { revenueMixCsv } from '@/lib/export/revenue-mix-csv';
import { divisionGroups, groupLabel } from '@/lib/division-groups';
import { hasPl, sumPlOverMonths } from '@/lib/semantic/facts';
import { formatMonthShort, monthRange, type MonthKey } from '@/lib/semantic/periods';
import { CONSOLIDATED_CODE, openSemanticSession, scopeFor } from '@/lib/semantic/resolve';

export const dynamic = 'force-dynamic';
export const maxDuration = 120;

/**
 * The customer-level revenue mix as CSV — every customer behind the page's
 * totals, with how each was classified, for reconciling to QuickBooks.
 */
export async function GET(request: Request) {
  const user = await getSessionUser();
  const denied = deniesRevenueMix(user);
  if (denied || !user) return denied ?? new Response('Your session has expired.', { status: 401 });

  const params = new URL(request.url).searchParams;
  const asMonth = (value: string | null) => (value && /^\d{4}-\d{2}$/.test(value) ? (`${value}-01` as MonthKey) : null);
  const from = asMonth(params.get('from'));
  const to = asMonth(params.get('to'));
  if (!from || !to || to < from) return new Response('A period is required, as from=YYYY-MM&to=YYYY-MM.', { status: 400 });
  const months = monthRange(from, to).slice(0, 36);

  const db = await getDb();
  const session = await openSemanticSession(db, user, to);
  if (!session.consolidatedAvailable) {
    return new Response('Revenue by customer covers the whole company; it is available to people who can see ARG Total.', { status: 403 });
  }
  const division = params.get('division') || CONSOLIDATED_CODE;
  if (division !== CONSOLIDATED_CODE && !session.visibleDivisions.includes(division)) {
    return new Response('You are not entitled to that division.', { status: 403 });
  }

  const mix = await loadRevenueMix(db, session, { months, divisionCode: division });
  if (mix.unavailable) return new Response(mix.unavailable, { status: 409 });

  // P&L revenue for the same months, per business line, to reconcile against —
  // only for people who also have the P&L (Finance); otherwise left blank.
  const plRevenue = new Map<string, number>();
  const loaded = months.filter((month) => hasPl(session.bundle, month, session.visibleDivisions));
  if (seesFinancials(user) && loaded.length === months.length) {
    for (const line of mix.lines) {
      if (session.visibleDivisions.includes(line.key)) {
        plRevenue.set(line.key, sumPlOverMonths(session.bundle, months, [line.key]).revenue.toNumber());
      }
    }
    if (division === CONSOLIDATED_CODE) {
      plRevenue.set('ARG_TOTAL', sumPlOverMonths(session.bundle, months, scopeFor(session, CONSOLIDATED_CODE)).revenue.toNumber());
    }
  }
  const groups =
    division === CONSOLIDATED_CODE
      ? divisionGroups(session.bundle.config, mix.lines.map((line) => line.key)).map((group) => {
          const key = `GROUP:${group.name}`;
          const members = mix.lines.filter((line) => group.divisions.includes(line.key));
          if (members.every((line) => plRevenue.has(line.key))) {
            plRevenue.set(key, members.reduce((sum, line) => sum + plRevenue.get(line.key)!, 0));
          }
          return sumLines(key, groupLabel(group), members);
        })
      : [];

  const span = (a: MonthKey, b: MonthKey) => (a === b ? formatMonthShort(a) : `${formatMonthShort(a)} – ${formatMonthShort(b)}`);
  const shift = (month: MonthKey) => `${Number(month.slice(0, 4)) - 1}${month.slice(4)}` as MonthKey;
  const csv = revenueMixCsv(mix, {
    periodLabel: span(months[0]!, months[months.length - 1]!),
    priorLabel: span(shift(months[0]!), shift(months[months.length - 1]!)),
    plRevenue,
    groups,
  });

  await db.insert(t.auditEvent).values({
    userId: user.id,
    action: 'REVENUE_MIX_EXPORTED',
    entity: 'revenue_mix_csv',
    entityId: `${from.slice(0, 7)}..${to.slice(0, 7)}|${division}`,
    detail: { customers: mix.customers.length, bytes: csv.length },
  });

  return new Response(csv, {
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="arg-revenue-mix-${division.toLowerCase()}-${from.slice(0, 7)}-to-${to.slice(0, 7)}.csv"`,
      'cache-control': 'no-store',
    },
  });
}
