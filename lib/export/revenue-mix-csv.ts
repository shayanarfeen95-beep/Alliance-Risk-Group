import type { MixLine, RevenueMix } from '@/lib/billing/revenue-mix';
import { classificationOf, setUpLabel } from '@/lib/billing/mix-accounts';

/**
 * The revenue mix, customer by customer, for reconciling to QuickBooks.
 *
 * From the 3 December 2026 checkpoint: "provide a customer-level spreadsheet
 * with the calculation logic so Scott can validate the totals". Three blocks:
 * the rules in words; each business line's parts beside the P&L revenue for
 * the same months; and every customer, with how it was classified, the three
 * parts it contributes, and its revenue month by month. Money as plain numbers
 * to two decimals, so the sheet adds up in Excel without reformatting.
 */
export function revenueMixCsv(
  mix: RevenueMix,
  options: {
    periodLabel: string;
    priorLabel: string;
    /** P&L revenue for each business line over the same months, where loaded. */
    plRevenue: Map<string, number>;
    groups: MixLine[];
  },
): string {
  const cell = (value: string | number | null | undefined): string => {
    if (value === null || value === undefined) return '';
    if (typeof value === 'number') return Number.isFinite(value) ? value.toFixed(2) : '';
    return /[",\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
  };
  const row = (values: Array<string | number | null | undefined>) => values.map(cell).join(',');
  const months = mix.months.map((month) => month.slice(0, 7));

  const out: string[] = [
    row([`ARG revenue mix — ${options.periodLabel} against ${options.priorLabel}`]),
    row(['Source: QuickBooks Income by Customer report, accrual basis, by class; business lines are the QuickBooks classes grouped into ARG divisions.']),
    row([`Customer history from ${mix.historyFrom?.slice(0, 7) ?? '—'}.`]),
    '',
    row(['HOW EACH CUSTOMER IS CLASSIFIED']),
    row(['1. A customer is a QuickBooks account number: every QuickBooks record starting with the same number (e.g. "9663 - Centrica…" and "9663 - SmartWatt…") is one customer. Records with the same name (ignoring case, punctuation and Inc/LLC) are also one customer, and so are records linked to one account in Account billing. Jobs (sub-customers) count as their parent.']),
    row([
      mix.setUpDatesLoaded
        ? `2. NEW LOGO: the customer was first set up in QuickBooks during ${options.periodLabel} and had no income in ANY business line before it. All of its revenue in the period is new-logo revenue. A customer set up earlier that bills for the first time now is existing growth.${mix.importDays.length ? ` Accounts dated ${mix.importDays.join(', ')} were loaded into QuickBooks in bulk that day and already existed, so they are existing.` : ''}`
        : `2. NEW LOGO (PROVISIONAL): the customer had no income in ANY business line in any month before ${options.periodLabel}. QuickBooks set-up dates have not been read yet; once they are, a customer set up before the period is existing.`,
    ]),
    row(['3. EXISTING: every other customer. Per business line:']),
    row([`   Existing revenue (base) = what it billed in the same months last year (${options.priorLabel}).`]),
    row(['   Existing growth = what it billed this period minus the base. Net: positive when billing more, negative when billing less, minus the whole base when it billed nothing (lost).']),
    row(['4. Existing revenue + existing growth + new logos = the period revenue, for every customer, business line and month.']),
    row(['5. Cross-sell: an existing ARG customer starting in a business line it never billed before — its revenue there is existing growth, not a new logo.']),
    '',
    row(['BY BUSINESS LINE']),
    row([
      'Business line',
      `Revenue ${options.priorLabel}`,
      'Existing revenue (base)',
      'Existing growth (net)',
      'New logos',
      `Revenue ${options.periodLabel}`,
      'Billing more',
      'Billing less',
      'Lost',
      'of which cross-sell',
      'Existing customers',
      'New-logo customers',
      'Lost customers',
      'P&L revenue, same months',
      'Difference to P&L',
    ]),
  ];
  for (const line of [...mix.lines, ...options.groups, mix.total]) {
    const pl = options.plRevenue.get(line.key);
    out.push(
      row([
        line.label,
        line.priorYearTotal,
        line.existingBase,
        line.existingGrowth,
        line.netNew,
        line.total,
        line.existingIncrease,
        -line.existingDecline,
        -line.lostRevenue,
        line.crossSell,
        Number.isNaN(line.existingCustomers) ? '' : String(line.existingCustomers),
        Number.isNaN(line.newCustomers) ? '' : String(line.newCustomers),
        Number.isNaN(line.lostCustomers) ? '' : String(line.lostCustomers),
        pl ?? null,
        pl === undefined ? null : line.total - pl,
      ]),
    );
  }
  out.push(
    row([
      'P&L revenue is the Total Income QuickBooks reports for the division; a difference is income not attached to a customer (e.g. journal entries) or posted with no class.',
    ]),
    '',
    row(['BY CUSTOMER']),
    row([
      'Business line',
      'Customer',
      'Also counted (same account number or name)',
      'Classification',
      'First ever billed',
      'First billed in this line',
      `Revenue ${options.priorLabel}`,
      `Revenue ${options.periodLabel}`,
      'Existing revenue (base)',
      'Existing growth',
      'New logo',
      'Set up in QuickBooks',
      'Why',
      'Possible duplicate of',
      ...months,
    ]),
  );
  const sorted = [...mix.customers].sort((a, b) => a.line.localeCompare(b.line) || b.revenue - a.revenue);
  for (const customer of sorted) {
    const isNew = customer.kind === 'new';
    out.push(
      row([
        customer.line,
        customer.name,
        customer.alsoIncludes.join(' | '),
        isNew
          ? 'New logo'
          : customer.kind === 'lost'
            ? 'Existing — no revenue this period (lost)'
            : customer.firstMonth >= (mix.months[0] ?? '').slice(0, 7)
              ? 'Existing — set up earlier, first billed this period'
            : customer.firstMonthInLine >= (mix.months[0] ?? '').slice(0, 7)
              ? 'Existing — new to this line (cross-sell)'
              : 'Existing',
        customer.firstMonth,
        customer.firstMonthInLine,
        customer.priorYear,
        customer.revenue,
        isNew ? 0 : customer.priorYear,
        isNew ? 0 : customer.revenue - customer.priorYear,
        isNew ? customer.revenue : 0,
        setUpLabel(customer),
        classificationOf(customer, (mix.months[0] ?? '').slice(0, 7)),
        customer.possibleMatch,
        ...months.map((month) => customer.byMonth[month] ?? null),
      ]),
    );
  }
  return out.join('\n') + '\n';
}
