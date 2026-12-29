import 'server-only';
import { KPI_REGISTRY } from '@/lib/semantic/registry';
import { monthsInRange, resolveRange } from '@/lib/dashboards/range';
import { dataFromPages, userPages } from '@/lib/auth/pages';
import {
  dashboardHref,
  dashboardSpecJsonSchema,
  parseDashboardSpec,
  WIDGET_TYPE_LABELS,
  widgetAllowed,
  type DashboardSpec,
  type Widget,
} from '@/lib/dashboards/custom/spec';
import { runDashboard } from '@/lib/dashboards/custom/engine';
import { canEditDashboard, createDashboard, deleteDashboard, listDashboards, updateDashboard, type StoredDashboard } from '@/lib/dashboards/custom/store';
import type { ToolContext, ToolDefinition } from './tools';

/**
 * The assistant builds and changes dashboards.
 *
 * "AI can also create it — like BI tools creates a dashboard with the data …
 * or user or clients ask accordingly." The assistant writes a dashboard SPEC —
 * never a number — and the same validator and engine as the editor check it and
 * resolve every widget. Each build is run once before the answer, so the
 * assistant reports which widgets work and which cannot, rather than handing
 * over a page that fails when opened.
 */

const kpiIds = () => KPI_REGISTRY.map((kpi) => kpi.id);

/**
 * Runs the dashboard over the period it opens with — as the person will first
 * see it — and reports each widget, so what the assistant says matches the page.
 */
async function check(spec: DashboardSpec, context: ToolContext) {
  const { session } = context;
  const saved = spec.filters.period;
  const available = [...session.bundle.periodState.keys()].sort().reverse();
  const range = resolveRange(
    saved ? { range: saved.preset, ...(saved.preset === 'custom' ? { from: saved.from, to: saved.to } : {}) } : { range: 'ytd' },
    session.period.month,
    available,
  );
  const inRange = monthsInRange(range).filter((month) => month <= session.period.month);
  const months = inRange.length ? inRange : [session.period.month];
  const run = await runDashboard(spec, {
    db: context.db,
    user: context.user,
    session,
    period: { months, start: range.start, endExclusive: range.endExclusive, label: range.label },
    divisionCode: 'ARG_TOTAL',
    filters: spec.filters,
  });
  return {
    period: range.label,
    widgets: run.widgets.map((widget) => ({
      id: widget.id,
      type: WIDGET_TYPE_LABELS[widget.type].label,
      title: 'title' in widget && widget.title ? widget.title : widget.kind === 'chart' ? widget.chart.title : null,
      ...(widget.kind === 'error'
        ? { works: false, problem: widget.message }
        : widget.kind === 'tile'
          ? { works: true, showsNow: widget.value, detail: widget.detail }
          : { works: true }),
    })),
  };
}

const describe = (dashboard: StoredDashboard) => ({
  id: dashboard.id,
  name: dashboard.name,
  description: dashboard.description,
  widgets: dashboard.spec.widgets.map((widget) => ({ id: widget.id, type: widget.type, title: widget.title ?? null, width: widget.width })),
  filters: dashboard.spec.filters,
  link: dashboardHref(dashboard),
  builtByAssistant: dashboard.createdByAgent,
  createdBy: dashboard.createdByName,
  created: dashboard.createdAt.toISOString().slice(0, 10),
});

const GUIDE =
  'Design like a BI analyst: lead with 2–4 headline numbers (kpi widgets, or deals widgets with groupBy none) at width third; then the charts that answer the question at half or twoThirds; then tables and deal lists at full width. 6–12 widgets. Use deals widgets for anything about HubSpot deals (bookings, pipeline, salespeople, lead sources, stages, Line of Business): status won + dateField closedate = bookings; status open = pipeline; dateField createdate = new deals. Use kpi/trend widgets for registry KPIs (call list_kpis if unsure of ids), pl for the P&L and revenueMix for existing revenue / growth / new logos — those last two and QuickBooks KPIs only for people with QuickBooks access. Use accountBilling for what QuickBooks billed on accounts or on a salesperson\'s accounts: it covers every HubSpot account at any stage, so never write a text widget saying an account must be won first, and never put figures or explanations of missing data in a text widget. Put a person, Line of Business, source or pipeline asked about into filters so every widget follows it. Give every widget a clear title.';

export const buildDashboard: ToolDefinition = {
  name: 'build_dashboard',
  description:
    `Build and save a full dashboard — many widgets on a grid with dashboard-wide filters — when someone asks for a dashboard, a scorecard, a page to track something, or "put X, Y and Z together". It appears in Dashboards for everyone (or only them if private), re-reads live figures every time it opens, and can be edited by hand or with update_dashboard. Returns the link and, for each widget, whether it works. ${GUIDE}`,
  input_schema: {
    type: 'object',
    additionalProperties: false,
    required: ['name', 'widgets'],
    properties: {
      name: { type: 'string', description: 'Dashboard name, e.g. "Background Checks pipeline".' },
      description: { type: 'string', description: 'One line: what it is for.' },
      private: { type: 'boolean', description: 'Only visible to the person asking. Default false (shared).' },
      ...(dashboardSpecJsonSchema(kpiIds()).properties as Record<string, unknown>),
    },
  },
  async run(input, context) {
    let spec: DashboardSpec;
    try {
      spec = parseDashboardSpec({ version: 1, filters: input.filters ?? {}, widgets: input.widgets ?? [] });
    } catch (error) {
      return { result: { saved: false, error: error instanceof Error ? error.message : String(error), fix: 'Correct the widgets and call build_dashboard again.' } };
    }
    const access = dataFromPages(userPages(context.user));
    const dropped = spec.widgets
      .filter((widget) => !widgetAllowed(widget.type, access))
      .map((widget) => widget.title ?? widget.type);
    const dashboard = await createDashboard(context.db, context.user, {
      name: String(input.name ?? 'New dashboard'),
      description: typeof input.description === 'string' ? input.description : null,
      spec,
      byAgent: true,
      isShared: input.private !== true,
    });
    const checked = await check(dashboard.spec, context);
    return {
      result: {
        saved: true,
        dashboard: describe(dashboard),
        opensOnPeriod: checked.period,
        widgetCheck: checked.widgets,
        ...(dropped.length ? { note: `Widgets whose data this person's dashboards do not include will show as unavailable for them: ${dropped.join(', ')}.` } : {}),
        instruction:
          'Tell the person the dashboard is built and saved, name what is on it in a sentence or two (any figure you quote is for opensOnPeriod — say so), and say they can open it with the button below the answer, change the filters at the top, or ask you to change it. If any widget does not work, say which and why, and offer to fix it with update_dashboard.',
      },
      activity: `Built a dashboard: ${dashboard.name} (${dashboard.spec.widgets.length} widgets)`,
      link: { href: dashboardHref(dashboard), label: `Open “${dashboard.name}”` },
    };
  },
};

async function findDashboard(context: ToolContext, ref: unknown): Promise<StoredDashboard | null> {
  const wanted = String(ref ?? '').trim().toLowerCase();
  if (!wanted) return null;
  const all = await listDashboards(context.db, context.user);
  return (
    all.find((d) => d.id === wanted) ??
    all.find((d) => d.name.toLowerCase() === wanted) ??
    all.find((d) => d.name.toLowerCase().includes(wanted)) ??
    null
  );
}

export const updateDashboardTool: ToolDefinition = {
  name: 'update_dashboard',
  description:
    'Change a saved dashboard: rename it, change its filters (period, salesperson, Line of Business, source, pipeline, deal status), add widgets, change widgets by id (only the fields given change), remove widgets by id or title, or reorder them. Name the dashboard by id or name (list_dashboards lists them). Only its author, an administrator or the CFO can change it. ' +
    GUIDE,
  input_schema: {
    type: 'object',
    additionalProperties: false,
    required: ['dashboard'],
    properties: {
      dashboard: { type: 'string', description: 'The dashboard id or name.' },
      name: { type: 'string' },
      description: { type: 'string' },
      filters: (dashboardSpecJsonSchema(kpiIds()).properties as Record<string, unknown>).filters,
      addWidgets: (dashboardSpecJsonSchema(kpiIds()).properties as Record<string, unknown>).widgets,
      changeWidgets: {
        type: 'array',
        description: 'Each: the widget id plus only the fields to change, e.g. {"id":"booked-month","form":"line","width":"full"}.',
        items: { type: 'object', required: ['id'], properties: { id: { type: 'string' } }, additionalProperties: true },
      },
      removeWidgets: { type: 'array', items: { type: 'string' }, description: 'Widget ids or titles to remove.' },
      order: { type: 'array', items: { type: 'string' }, description: 'Widget ids in the new order (others keep their order after these).' },
    },
  },
  async run(input, context) {
    const dashboard = await findDashboard(context, input.dashboard);
    if (!dashboard) return { result: { saved: false, error: `No dashboard called "${String(input.dashboard)}" is visible to this person. Call list_dashboards.` } };

    let widgets: Widget[] = [...dashboard.spec.widgets];
    const remove = new Set((Array.isArray(input.removeWidgets) ? input.removeWidgets : []).map((v) => String(v).toLowerCase()));
    if (remove.size) widgets = widgets.filter((w) => !remove.has(w.id.toLowerCase()) && !remove.has((w.title ?? '').toLowerCase()));
    for (const change of Array.isArray(input.changeWidgets) ? (input.changeWidgets as Array<Record<string, unknown>>) : []) {
      widgets = widgets.map((w) => (w.id === change.id ? ({ ...w, ...change, type: w.type } as Widget) : w));
    }
    if (Array.isArray(input.addWidgets)) widgets.push(...(input.addWidgets as Widget[]));
    if (Array.isArray(input.order)) {
      const order = (input.order as unknown[]).map(String);
      widgets.sort((a, b) => {
        const ia = order.indexOf(a.id);
        const ib = order.indexOf(b.id);
        return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
      });
    }
    const filters = input.filters && typeof input.filters === 'object' ? { ...dashboard.spec.filters, ...(input.filters as object) } : dashboard.spec.filters;

    let updated: StoredDashboard;
    try {
      updated = await updateDashboard(
        context.db,
        context.user,
        dashboard.id,
        {
          ...(typeof input.name === 'string' ? { name: input.name } : {}),
          ...(typeof input.description === 'string' ? { description: input.description } : {}),
          spec: { version: 1, filters, widgets },
        },
        true,
      );
    } catch (error) {
      return { result: { saved: false, error: error instanceof Error ? error.message : String(error) } };
    }
    const checked = await check(updated.spec, context);
    return {
      result: {
        saved: true,
        dashboard: describe(updated),
        opensOnPeriod: checked.period,
        widgetCheck: checked.widgets,
        instruction: 'Say briefly what changed and that it is saved; mention any widget that does not work and why.',
      },
      activity: `Changed the dashboard: ${updated.name}`,
      link: { href: dashboardHref(updated), label: `Open “${updated.name}”` },
    };
  },
};

export const listDashboardsTool: ToolDefinition = {
  name: 'list_dashboards',
  description: 'The saved dashboards this person can open, with their widgets and filters — before changing one, or when asked what dashboards exist.',
  input_schema: { type: 'object', additionalProperties: false, properties: {} },
  async run(_input, context) {
    const all = await listDashboards(context.db, context.user);
    return {
      result: { dashboards: all.map(describe), page: '/dashboards' },
      activity: `Listed ${all.length} dashboard${all.length === 1 ? '' : 's'}`,
    };
  },
};

export const deleteDashboardTool: ToolDefinition = {
  name: 'delete_dashboard',
  description:
    'Delete saved dashboards for good. Two steps: call it with the names or ids and confirmed false to see exactly what would go, tell the person, and call it again with confirmed true only after they have said yes in their next message. Only a dashboard\'s author, an administrator or the CFO can delete it.',
  input_schema: {
    type: 'object',
    additionalProperties: false,
    required: ['dashboards'],
    properties: {
      dashboards: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 30, description: 'Dashboard ids (best) or exact names, from list_dashboards.' },
      confirmed: { type: 'boolean', description: 'True only when the person has explicitly agreed to delete these dashboards.' },
    },
  },
  async run(input, context) {
    const all = await listDashboards(context.db, context.user);
    const wanted = (Array.isArray(input.dashboards) ? input.dashboards : []).map((ref) => String(ref).trim().toLowerCase());
    // Exact ids or names only: a near match is not good enough to delete on.
    const found = all.filter((d) => wanted.includes(d.id) || wanted.includes(d.name.toLowerCase()));
    const missing = wanted.filter((ref) => !found.some((d) => d.id === ref || d.name.toLowerCase() === ref));
    const allowed = found.filter((d) => canEditDashboard(context.user, d));
    const list = (items: StoredDashboard[]) =>
      items.map((d) => ({ id: d.id, name: d.name, by: d.createdByName, builtByAssistant: d.createdByAgent, created: d.createdAt.toISOString().slice(0, 10) }));
    if (input.confirmed !== true) {
      return {
        result: {
          deleted: false,
          wouldDelete: list(allowed),
          notAllowed: list(found.filter((d) => !allowed.includes(d))),
          notFound: missing,
          instruction: 'Name each dashboard that would be deleted and ask the person to confirm. Nothing has been deleted.',
        },
        activity: `Checked ${allowed.length} dashboard${allowed.length === 1 ? '' : 's'} before deleting`,
      };
    }
    for (const dashboard of allowed) await deleteDashboard(context.db, context.user, dashboard.id);
    return {
      result: { deleted: true, removed: list(allowed), notAllowed: list(found.filter((d) => !allowed.includes(d))), notFound: missing },
      activity: `Deleted ${allowed.length} dashboard${allowed.length === 1 ? '' : 's'}`,
    };
  },
};

export const DASHBOARD_TOOLS = [buildDashboard, updateDashboardTool, listDashboardsTool, deleteDashboardTool];
