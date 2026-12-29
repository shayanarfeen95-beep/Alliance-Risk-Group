/**
 * Custom dashboards: a spec of widgets and filters, resolved through the same
 * definitions as the built-in pages, for the reader's own access.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb, loadSeededUser, type TestDb } from './helpers/db';
import { seedDatabase } from '@/lib/seed/load';
import { openSemanticSession, resolveKpi } from '@/lib/semantic/resolve';
import { monthBounds, type MonthKey } from '@/lib/semantic/periods';
import { runDashboard, type RenderedWidget } from '@/lib/dashboards/custom/engine';
import { DASHBOARD_TEMPLATES, parseDashboardSpec, DashboardSpecError } from '@/lib/dashboards/custom/spec';
import { createDashboard, deleteDashboard, getDashboard, listDashboards, updateDashboard } from '@/lib/dashboards/custom/store';
import { formatNumber } from '@/lib/format';
import type { SessionUser } from '@/lib/auth/session';
import * as t from '@/lib/db/schema';

let harness: TestDb;
let cfo: SessionUser;
let month: MonthKey;

beforeAll(async () => {
  harness = await createTestDb();
  await seedDatabase(harness.db);
  cfo = await loadSeededUser(harness.db, 'cfo@westportfinancial.com');
  const [row] = await harness.db.select({ m: t.dimPeriod.periodMonth }).from(t.dimPeriod).where(t.dimPeriod.isClosed as never);
  month = (row?.m ?? '2026-03-01') as MonthKey;
}, 180_000);

afterAll(async () => {
  await harness?.close();
});

async function run(spec: unknown, user: SessionUser, months: MonthKey[]) {
  const session = await openSemanticSession(harness.db, user, months[months.length - 1]!);
  return runDashboard(parseDashboardSpec(spec), {
    db: harness.db,
    user,
    session,
    period: {
      months,
      start: monthBounds(months[0]!).start,
      endExclusive: monthBounds(months[months.length - 1]!).endExclusive,
      label: 'the period',
    },
    divisionCode: 'ARG_TOTAL',
    filters: parseDashboardSpec(spec).filters,
  });
}

const byId = (widgets: RenderedWidget[], id: string) => widgets.find((w) => w.id === id)!;

describe('the dashboard spec', () => {
  it('accepts every template and rejects what it does not know', () => {
    for (const template of DASHBOARD_TEMPLATES) expect(() => parseDashboardSpec(template.spec)).not.toThrow();
    expect(() => parseDashboardSpec({ widgets: [{ type: 'pie', id: 'x' }] })).toThrow(DashboardSpecError);
  });

  it('keeps widget ids unique, so each can be edited', () => {
    const spec = parseDashboardSpec({ widgets: [{ type: 'text', id: 'a', body: '1' }, { type: 'text', id: 'a', body: '2' }] });
    expect(new Set(spec.widgets.map((w) => w.id)).size).toBe(2);
  });
});

describe('deleting through the assistant', () => {
  it('names what would go first, and deletes only once confirmed', async () => {
    const { toolByName } = await import('@/lib/ai/tools');
    const session = await openSemanticSession(harness.db, cfo, month);
    const context = { db: harness.db, user: cfo, session, conversationId: null };
    const made = await createDashboard(harness.db, cfo, { name: 'Stray test', spec: { widgets: [] } });
    const tool = toolByName('delete_dashboard', cfo)!;

    const asked = await tool.run({ dashboards: ['Stray test'] }, context);
    expect(asked.result).toMatchObject({ deleted: false, wouldDelete: [{ id: made.id }] });
    expect(await getDashboard(harness.db, cfo, made.id)).not.toBeNull();

    // Part of a name is not enough to delete on.
    const near = await tool.run({ dashboards: ['Stray'], confirmed: true }, context);
    expect(near.result).toMatchObject({ removed: [], notFound: ['stray'] });

    await tool.run({ dashboards: [made.id], confirmed: true }, context);
    expect(await getDashboard(harness.db, cfo, made.id)).toBeNull();
  });
});

describe('running a dashboard', () => {
  it('resolves a headline KPI exactly as the KPI registry does, summed over the period', async () => {
    const months = [month];
    const result = await run({ widgets: [{ type: 'kpi', id: 'rev', kpi: 'revenue', compare: 'none' }] }, cfo, months);
    const tile = byId(result.widgets, 'rev');
    const session = await openSemanticSession(harness.db, cfo, month);
    const direct = resolveKpi(session, 'revenue', 'ARG_TOTAL').value!.toNumber();
    expect(tile).toMatchObject({ kind: 'tile', value: formatNumber(direct, 'currency') });
  });

  it('renders every template widget for the CFO, with no widget failing', async () => {
    for (const template of DASHBOARD_TEMPLATES) {
      const result = await run(template.spec, cfo, [month]);
      // The seed carries no revenue by customer; the revenue-mix widgets say so rather than fail.
      const failures = result.widgets.filter(
        (w) => w.kind === 'error' && !/has not been loaded from QuickBooks|invoices have not been loaded yet/.test(w.message),
      );
      expect(failures.map((w) => `${template.id}/${w.id}: ${'message' in w ? w.message : ''}`)).toEqual([]);
    }
  });

  it('counts deals the way it says, and lists the deals behind each bar', async () => {
    const spec = {
      widgets: [
        { type: 'deals', id: 'won', measure: 'count', groupBy: 'none', status: 'won', dateField: 'closedate' },
        { type: 'deals', id: 'by-owner', measure: 'count', groupBy: 'owner', status: 'won', dateField: 'closedate', form: 'bar' },
      ],
    };
    const result = await run(spec, cfo, [month]);
    const tile = byId(result.widgets, 'won') as Extract<RenderedWidget, { kind: 'tile' }>;
    const chart = byId(result.widgets, 'by-owner') as Extract<RenderedWidget, { kind: 'chart' }>;
    const total = chart.chart.data.reduce((sum, row) => sum + Number(row.value), 0);
    expect(tile.value).toBe(formatNumber(total, 'count'));
    const drilled = Object.values(chart.chart.drill ?? {}).flat();
    expect(drilled.length).toBe(total);
    expect(drilled.every((id) => result.dealIds.includes(id))).toBe(true);
  });

  it('gives a Sales user the deal widgets and refuses the QuickBooks ones in place', async () => {
    const sales: SessionUser = { ...cfo, role: 'SALES', pages: ['sales', 'hubspot', 'dashboards'], canViewFinancials: false };
    const spec = {
      widgets: [
        { type: 'deals', id: 'deals', measure: 'amount', groupBy: 'none', status: 'won' },
        { type: 'pl', id: 'pl' },
        { type: 'kpi', id: 'rev', kpi: 'revenue' },
        { type: 'revenueMix', id: 'mix' },
      ],
    };
    const result = await run(spec, sales, [month]);
    expect(byId(result.widgets, 'deals').kind).toBe('tile');
    expect(byId(result.widgets, 'pl')).toMatchObject({ kind: 'error' });
    expect((byId(result.widgets, 'rev') as { message: string }).message).toMatch(/QuickBooks/);
    expect((byId(result.widgets, 'mix') as { message: string }).message).toMatch(/Revenue mix dashboard/);
  });

  it('gives the revenue mix widget to a Sales user the administrator gave Revenue mix', async () => {
    const sales: SessionUser = { ...cfo, role: 'SALES', pages: ['sales', 'dashboards', 'revenue_mix'], canViewFinancials: false };
    const result = await run({ widgets: [{ type: 'revenueMix', id: 'mix' }, { type: 'pl', id: 'pl' }] }, sales, [month]);
    const mix = byId(result.widgets, 'mix') as { kind: string; message?: string };
    expect(mix.message ?? '').not.toMatch(/access does not include/);
    expect((byId(result.widgets, 'pl') as { message: string }).message).toMatch(/access does not include/);
  });

  it('says plainly when a KPI does not exist', async () => {
    const result = await run({ widgets: [{ type: 'kpi', id: 'x', kpi: 'made_up' }] }, cfo, [month]);
    expect((byId(result.widgets, 'x') as { message: string }).message).toMatch(/no KPI "made_up"/);
  });
});

describe('keeping dashboards', () => {
  it('creates, lists, changes and deletes — only for its author or an administrator', async () => {
    const created = await createDashboard(harness.db, cfo, { name: 'Pipeline review', spec: DASHBOARD_TEMPLATES[0]!.spec });
    expect((await listDashboards(harness.db, cfo)).map((d) => d.name)).toContain('Pipeline review');
    const renamed = await updateDashboard(harness.db, cfo, created.id, { name: 'Pipeline review (weekly)' });
    expect(renamed.name).toBe('Pipeline review (weekly)');
    const viewer: SessionUser = { ...cfo, id: '00000000-0000-0000-0000-00000000abcd', role: 'VIEWER' };
    await expect(updateDashboard(harness.db, viewer, created.id, { name: 'mine' })).rejects.toThrow(/Duplicate it/);
    await deleteDashboard(harness.db, cfo, created.id);
    expect(await getDashboard(harness.db, cfo, created.id)).toBeNull();
  });
});

describe('the assistant builds and changes dashboards', () => {
  it('builds a dashboard from a request, saves it, checks every widget and links to it', async () => {
    const { buildDashboard, updateDashboardTool, listDashboardsTool } = await import('@/lib/ai/dashboard-tools');
    const session = await openSemanticSession(harness.db, cfo, month);
    const context = { db: harness.db, user: cfo, session, conversationId: null };
    const built = await buildDashboard.run(
      {
        name: 'Bookings by salesperson',
        description: 'Who is closing what',
        filters: { period: { preset: 'ytd' } },
        widgets: [
          { type: 'deals', id: 'booked', title: 'Booked', width: 'third', measure: 'amount', groupBy: 'none', status: 'won' },
          { type: 'deals', id: 'by-owner', title: 'Booked by salesperson', width: 'twoThirds', measure: 'amount', groupBy: 'owner', status: 'won', form: 'horizontalBar' },
          { type: 'kpi', id: 'rev', width: 'third', kpi: 'revenue' },
        ],
      },
      context,
    );
    const result = built.result as { saved: boolean; dashboard: { id: string; link: string }; widgetCheck: Array<{ works: boolean }> };
    expect(result.saved).toBe(true);
    expect(result.widgetCheck.every((w) => w.works)).toBe(true);
    expect(built.link?.href).toBe(result.dashboard.link);

    const changed = await updateDashboardTool.run(
      {
        dashboard: 'bookings by salesperson',
        changeWidgets: [{ id: 'by-owner', form: 'table' }],
        removeWidgets: ['rev'],
        addWidgets: [{ type: 'dealList', id: 'open', title: 'Largest open deals', status: 'open' }],
        filters: { dealStatus: 'all' },
      },
      context,
    );
    const after = (changed.result as { dashboard: { widgets: Array<{ id: string }> } }).dashboard.widgets.map((w) => w.id);
    expect(after).toEqual(['booked', 'by-owner', 'open']);
    const stored = await getDashboard(harness.db, cfo, result.dashboard.id);
    expect(stored!.spec.widgets.find((w) => w.id === 'by-owner')).toMatchObject({ form: 'table' });
    expect(stored!.createdByAgent).toBe(true);

    const listed = (await listDashboardsTool.run({}, context)).result as { dashboards: Array<{ name: string }> };
    expect(listed.dashboards.map((d) => d.name)).toContain('Bookings by salesperson');
  });

  it('refuses a malformed dashboard and says why, saving nothing', async () => {
    const { buildDashboard } = await import('@/lib/ai/dashboard-tools');
    const session = await openSemanticSession(harness.db, cfo, month);
    const outcome = await buildDashboard.run({ name: 'Bad', widgets: [{ type: 'gauge', id: 'g' }] }, { db: harness.db, user: cfo, session, conversationId: null });
    expect(outcome.result).toMatchObject({ saved: false });
  });
});
