'use client';

/**
 * The dashboard editor: name, sharing, the filters it opens with, and every
 * widget — add, edit, reorder, resize, remove. Saves the whole spec at once;
 * the server validates it and the page re-renders with live figures.
 */
import { useActionState, useState } from 'react';
import { ArrowDown, ArrowUp, Pencil, Plus, Save, Trash2, X } from 'lucide-react';
import { saveDashboardAction } from '@/app/(app)/dashboards/actions';
import {
  ACCOUNT_STAGE_LABELS,
  ACCOUNT_STAGES,
  CHART_FORM_LABELS,
  CHART_FORMS,
  DEAL_GROUP_LABELS,
  DEAL_GROUPS,
  DEAL_MEASURE_LABELS,
  DEAL_MEASURES,
  DEAL_STATUS_LABELS,
  DEAL_STATUSES,
  WIDGET_TYPE_LABELS,
  WIDGET_WIDTHS,
  WIDTH_LABELS,
  newWidgetId,
  widgetAllowed,
  type DataAccess,
  type DashboardFilters,
  type DashboardSpec,
  type Widget,
  type WidgetType,
} from '@/lib/dashboards/custom/spec';

export interface EditorCatalog {
  kpis: Array<{ id: string; name: string; category: string; financial: boolean }>;
  owners: string[];
  sources: string[];
  linesOfBusiness: string[];
  pipelines: string[];
  /** The QuickBooks data this person's dashboards bring (lib/auth/pages.ts). */
  access: DataAccess;
}

const PRESETS = [
  ['ytd', 'Year to date'],
  ['this_month', 'This month'],
  ['last_month', 'Last month'],
  ['last_3_months', 'Last 3 months'],
  ['last_6_months', 'Last 6 months'],
  ['last_12_months', 'Last 12 months'],
  ['last_year', 'Last year'],
  ['custom', 'Custom months'],
] as const;

const input = 'h-8 rounded-[6px] border px-2 text-[12px]';
const inputStyle = { borderColor: 'var(--border-strong)', background: 'var(--surface-1)' } as const;

function defaultWidget(type: WidgetType, catalog: EditorCatalog): Widget {
  const id = newWidgetId(type);
  switch (type) {
    case 'kpi':
      return { type, id, width: 'third', kpi: catalog.kpis.find((k) => !k.financial || catalog.access.pl)?.id ?? 'dollars_booked', compare: 'prior_year' };
    case 'trend':
      return { type, id, width: 'half', kpis: [catalog.access.pl ? 'revenue' : 'dollars_booked'], by: 'month', form: 'line' };
    case 'deals':
      return { type, id, width: 'half', measure: 'amount', groupBy: 'month', status: 'won', dateField: 'closedate', form: 'bar' };
    case 'dealList':
      return { type, id, width: 'full', status: 'open', dateField: 'closedate', sort: 'amount', limit: 25 };
    case 'pl':
      return { type, id, width: 'half', compare: 'prior_year' };
    case 'revenueMix':
      return { type, id, width: 'half', display: 'byLine' };
    case 'accountBilling':
      return { type, id, width: 'full', display: 'accounts', stage: 'all', limit: 100 };
    case 'text':
      return { type, id, width: 'full', body: '' };
  }
}

function describe(widget: Widget, catalog: EditorCatalog): string {
  const kpiName = (id: string) => catalog.kpis.find((k) => k.id === id)?.name ?? id;
  switch (widget.type) {
    case 'kpi':
      return kpiName(widget.kpi);
    case 'trend':
      return `${widget.kpis.map(kpiName).join(', ')} by ${widget.by}`;
    case 'deals':
      return `${DEAL_MEASURE_LABELS[widget.measure]}${widget.groupBy === 'none' ? '' : ` by ${DEAL_GROUP_LABELS[widget.groupBy].toLowerCase()}`} · ${DEAL_STATUS_LABELS[widget.status ?? 'all']}`;
    case 'dealList':
      return `${DEAL_STATUS_LABELS[widget.status ?? 'all']}, by ${widget.sort}, ${widget.limit} rows`;
    case 'pl':
      return 'Profit & loss';
    case 'revenueMix':
      return `Revenue mix (${widget.display})`;
    case 'accountBilling':
      return `Billed by QuickBooks · ${ACCOUNT_STAGE_LABELS[widget.stage].toLowerCase()}`;
    case 'text':
      return widget.body.slice(0, 60) || 'Text';
  }
}

export function DashboardEditor({
  dashboard,
  catalog,
}: {
  dashboard: { id: string; name: string; description: string | null; isShared: boolean; spec: DashboardSpec };
  catalog: EditorCatalog;
}) {
  const [name, setName] = useState(dashboard.name);
  const [description, setDescription] = useState(dashboard.description ?? '');
  const [isShared, setIsShared] = useState(dashboard.isShared);
  const [filters, setFilters] = useState<DashboardFilters>(dashboard.spec.filters ?? {});
  const [widgets, setWidgets] = useState<Widget[]>(dashboard.spec.widgets);
  const [editing, setEditing] = useState<Widget | null>(null);
  const [state, save, pending] = useActionState(saveDashboardAction, null);

  const spec: DashboardSpec = { version: 1, filters, widgets };
  const move = (index: number, by: number) => {
    const next = [...widgets];
    const [item] = next.splice(index, 1);
    next.splice(Math.max(0, Math.min(next.length, index + by)), 0, item!);
    setWidgets(next);
  };
  const upsert = (widget: Widget) => {
    setWidgets(widgets.some((w) => w.id === widget.id) ? widgets.map((w) => (w.id === widget.id ? widget : w)) : [...widgets, widget]);
    setEditing(null);
  };
  const types = (Object.keys(WIDGET_TYPE_LABELS) as WidgetType[]).filter((type) => widgetAllowed(type, catalog.access));
  const single = (values: string[] | undefined) => values?.[0] ?? '';

  return (
    <form action={save} className="space-y-4 rounded-[var(--radius-lg)] border p-4" style={{ borderColor: 'var(--border-strong)', background: 'var(--surface-1)' }}>
      <input type="hidden" name="id" value={dashboard.id} />
      <input type="hidden" name="spec" value={JSON.stringify(spec)} />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-[14px] font-semibold">Edit dashboard</h2>
        <div className="flex items-center gap-2">
          {state?.error ? <span className="text-[11.5px]" style={{ color: 'var(--status-critical)' }}>{state.error}</span> : null}
          {state?.ok ? <span className="text-[11.5px]" style={{ color: 'var(--status-good)' }}>{state.ok}</span> : null}
          <button
            type="submit"
            disabled={pending}
            className="inline-flex h-8 items-center gap-1.5 rounded-[6px] px-3 text-[12px] font-semibold disabled:opacity-50"
            style={{ background: 'var(--text-primary)', color: 'var(--text-inverse)' }}
          >
            <Save size={13} aria-hidden /> {pending ? 'Saving…' : 'Save dashboard'}
          </button>
        </div>
      </div>

      <div className="grid gap-2 md:grid-cols-[1fr_2fr_auto]">
        <input name="name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Name" className={input} style={inputStyle} />
        <input name="description" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="What it is for (optional)" className={input} style={inputStyle} />
        <label className="flex items-center gap-1.5 text-[12px]">
          <input type="checkbox" name="isShared" checked={isShared} onChange={(e) => setIsShared(e.target.checked)} />
          Shared with everyone
        </label>
      </div>

      <fieldset className="rounded-[8px] border p-3" style={{ borderColor: 'var(--border)' }}>
        <legend className="px-1 text-[11.5px] font-semibold">Opens with these filters</legend>
        <div className="flex flex-wrap gap-2 text-[11.5px]">
          <label className="flex items-center gap-1">
            Period
            <select
              value={filters.period?.preset ?? 'ytd'}
              onChange={(e) => setFilters({ ...filters, period: { ...(filters.period ?? {}), preset: e.target.value as never } })}
              className={input}
              style={inputStyle}
            >
              {PRESETS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
          {filters.period?.preset === 'custom' ? (
            <>
              <input type="month" value={filters.period.from ?? ''} onChange={(e) => setFilters({ ...filters, period: { ...filters.period!, from: e.target.value } })} className={input} style={inputStyle} />
              <input type="month" value={filters.period.to ?? ''} onChange={(e) => setFilters({ ...filters, period: { ...filters.period!, to: e.target.value } })} className={input} style={inputStyle} />
            </>
          ) : null}
          {(
            [
              ['owners', 'Salesperson', catalog.owners],
              ['linesOfBusiness', 'Line of Business', catalog.linesOfBusiness],
              ['sources', 'Lead source', catalog.sources],
              ['pipelines', 'Pipeline', catalog.pipelines],
            ] as const
          ).map(([key, label, options]) => (
            <label key={key} className="flex items-center gap-1">
              {label}
              <select
                value={single(filters[key])}
                onChange={(e) => setFilters({ ...filters, [key]: e.target.value ? [e.target.value] : undefined })}
                className={`${input} max-w-[170px]`}
                style={inputStyle}
              >
                <option value="">All</option>
                {options.map((option) => <option key={option} value={option}>{option}</option>)}
              </select>
            </label>
          ))}
          <label className="flex items-center gap-1">
            Deals
            <select
              value={filters.dealStatus ?? 'all'}
              onChange={(e) => setFilters({ ...filters, dealStatus: e.target.value === 'all' ? undefined : (e.target.value as never) })}
              className={input}
              style={inputStyle}
            >
              {DEAL_STATUSES.map((status) => <option key={status} value={status}>{DEAL_STATUS_LABELS[status]}</option>)}
            </select>
          </label>
        </div>
      </fieldset>

      <div>
        <p className="mb-1.5 text-[11.5px] font-semibold">Widgets, in order (left to right, top to bottom)</p>
        {widgets.length === 0 ? <p className="text-[12px] text-[var(--text-muted)]">No widgets yet — add one below.</p> : null}
        <ul className="space-y-1.5">
          {widgets.map((widget, index) => (
            <li key={widget.id} className="flex flex-wrap items-center gap-2 rounded-[6px] border px-2 py-1.5 text-[12px]" style={{ borderColor: 'var(--border)' }}>
              <span className="rounded-full px-2 py-0.5 text-[10.5px] font-medium" style={{ background: 'var(--surface-2)' }}>
                {WIDGET_TYPE_LABELS[widget.type].label}
              </span>
              <span className="min-w-0 flex-1 truncate">
                <span className="font-medium">{widget.title || describe(widget, catalog)}</span>
                {widget.title ? <span className="text-[var(--text-muted)]"> · {describe(widget, catalog)}</span> : null}
              </span>
              <select
                value={widget.width}
                onChange={(e) => setWidgets(widgets.map((w) => (w.id === widget.id ? { ...w, width: e.target.value as never } : w)))}
                className="h-7 rounded-[5px] border px-1 text-[11px]"
                style={inputStyle}
                aria-label="Width"
              >
                {WIDGET_WIDTHS.map((width) => <option key={width} value={width}>{WIDTH_LABELS[width]} width</option>)}
              </select>
              <IconButton label="Move up" onClick={() => move(index, -1)} disabled={index === 0}><ArrowUp size={12} /></IconButton>
              <IconButton label="Move down" onClick={() => move(index, 1)} disabled={index === widgets.length - 1}><ArrowDown size={12} /></IconButton>
              <IconButton label="Edit" onClick={() => setEditing(widget)}><Pencil size={12} /></IconButton>
              <IconButton label="Remove" onClick={() => setWidgets(widgets.filter((w) => w.id !== widget.id))}><Trash2 size={12} /></IconButton>
            </li>
          ))}
        </ul>
        <div className="mt-2 flex flex-wrap gap-1.5">
          {types.map((type) => (
            <button
              key={type}
              type="button"
              onClick={() => setEditing(defaultWidget(type, catalog))}
              title={WIDGET_TYPE_LABELS[type].hint}
              className="inline-flex items-center gap-1 rounded-[5px] border px-2 py-1 text-[11.5px] hover:bg-[var(--surface-2)]"
              style={{ borderColor: 'var(--border)' }}
            >
              <Plus size={11} aria-hidden /> {WIDGET_TYPE_LABELS[type].label}
            </button>
          ))}
        </div>
      </div>

      {editing ? <WidgetForm widget={editing} catalog={catalog} onCancel={() => setEditing(null)} onSave={upsert} /> : null}
      <p className="text-[11px] text-[var(--text-muted)]">
        Press Save dashboard to see the changes with live figures. Widgets that read QuickBooks are shown only to people with
        QuickBooks access.
      </p>
    </form>
  );
}

function IconButton({ label, onClick, disabled, children }: { label: string; onClick: () => void; disabled?: boolean; children: React.ReactNode }) {
  return (
    <button type="button" aria-label={label} title={label} onClick={onClick} disabled={disabled} className="rounded-[4px] border p-1 disabled:opacity-30" style={{ borderColor: 'var(--border)' }}>
      {children}
    </button>
  );
}

function WidgetForm({
  widget: initial,
  catalog,
  onCancel,
  onSave,
}: {
  widget: Widget;
  catalog: EditorCatalog;
  onCancel: () => void;
  onSave: (widget: Widget) => void;
}) {
  const [widget, setWidget] = useState<Widget>(initial);
  const patch = (changes: Record<string, unknown>) => setWidget({ ...widget, ...changes } as Widget);
  const kpis = catalog.kpis.filter((kpi) => catalog.access.pl || !kpi.financial);
  const categories = [...new Set(kpis.map((kpi) => kpi.category))];
  const kpiSelect = (value: string, onChange: (value: string) => void, allowEmpty = false) => (
    <select value={value} onChange={(e) => onChange(e.target.value)} className={`${input} max-w-[260px]`} style={inputStyle}>
      {allowEmpty ? <option value="">—</option> : null}
      {categories.map((category) => (
        <optgroup key={category} label={category}>
          {kpis.filter((kpi) => kpi.category === category).map((kpi) => <option key={kpi.id} value={kpi.id}>{kpi.name}</option>)}
        </optgroup>
      ))}
    </select>
  );
  const select = <T extends string>(value: T, options: readonly T[], labels: Record<T, string>, onChange: (value: T) => void) => (
    <select value={value} onChange={(e) => onChange(e.target.value as T)} className={input} style={inputStyle}>
      {options.map((option) => <option key={option} value={option}>{labels[option]}</option>)}
    </select>
  );
  const field = (label: string, control: React.ReactNode) => (
    <label className="flex flex-col gap-1 text-[11px] text-[var(--text-secondary)]">
      {label}
      {control}
    </label>
  );

  return (
    <div className="space-y-3 rounded-[8px] border p-3" style={{ borderColor: 'var(--text-primary)' }}>
      <div className="flex items-center justify-between">
        <p className="text-[12.5px] font-semibold">{WIDGET_TYPE_LABELS[widget.type].label}</p>
        <button type="button" aria-label="Cancel" onClick={onCancel}><X size={13} /></button>
      </div>
      <div className="flex flex-wrap gap-3">
        {field('Title', <input value={widget.title ?? ''} onChange={(e) => patch({ title: e.target.value || undefined })} placeholder="Automatic if empty" className={`${input} w-64`} style={inputStyle} />)}
        {field('Width', select(widget.width, WIDGET_WIDTHS, WIDTH_LABELS, (width) => patch({ width })))}

        {widget.type === 'kpi' ? (
          <>
            {field('KPI', kpiSelect(widget.kpi, (kpi) => patch({ kpi })))}
            {field('Compare with', select(widget.compare, ['prior_year', 'prior_period', 'none'] as const, { prior_year: 'Same period last year', prior_period: 'The period before', none: 'Nothing' }, (compare) => patch({ compare })))}
          </>
        ) : null}

        {widget.type === 'trend' ? (
          <>
            {[0, 1, 2, 3].map((i) =>
              field(`KPI ${i + 1}`, kpiSelect(widget.kpis[i] ?? '', (value) => {
                const next = [...widget.kpis];
                if (value) next[i] = value;
                else next.splice(i, 1);
                patch({ kpis: next.filter(Boolean).slice(0, 4) });
              }, i > 0)),
            )}
            {field('Across', select(widget.by, ['month', 'division'] as const, { month: 'Months', division: 'Divisions' }, (by) => patch({ by })))}
            {field('Chart', select(widget.form, ['line', 'area', 'bar', 'stackedBar', 'table'] as const, CHART_FORM_LABELS, (form) => patch({ form })))}
          </>
        ) : null}

        {widget.type === 'deals' ? (
          <>
            {field('Measure', select(widget.measure, DEAL_MEASURES, DEAL_MEASURE_LABELS, (measure) => patch({ measure })))}
            {field('Group by', select(widget.groupBy, DEAL_GROUPS, DEAL_GROUP_LABELS, (groupBy) => patch({ groupBy })))}
            {field('Which deals', select(widget.status ?? 'all', DEAL_STATUSES, DEAL_STATUS_LABELS, (status) => patch({ status })))}
            {field('In the period by', select(widget.dateField, ['closedate', 'createdate'] as const, { closedate: 'Close date', createdate: 'Create date' }, (dateField) => patch({ dateField })))}
            {widget.groupBy !== 'none' ? field('Chart', select(widget.form, CHART_FORMS, CHART_FORM_LABELS, (form) => patch({ form }))) : null}
            {widget.groupBy !== 'none' && widget.groupBy !== 'month'
              ? field('Largest groups', <input type="number" min={3} max={50} value={widget.limit ?? ''} onChange={(e) => patch({ limit: e.target.value ? Number(e.target.value) : undefined })} placeholder="All" className={`${input} w-20`} style={inputStyle} />)
              : null}
          </>
        ) : null}

        {widget.type === 'dealList' ? (
          <>
            {field('Which deals', select(widget.status ?? 'all', DEAL_STATUSES, DEAL_STATUS_LABELS, (status) => patch({ status })))}
            {field('In the period by', select(widget.dateField, ['closedate', 'createdate'] as const, { closedate: 'Close date', createdate: 'Create date' }, (dateField) => patch({ dateField })))}
            {field('Sorted by', select(widget.sort, ['amount', 'closedate', 'createdate'] as const, { amount: 'Amount', closedate: 'Close date', createdate: 'Create date' }, (sort) => patch({ sort })))}
            {field('Rows', <input type="number" min={5} max={200} value={widget.limit} onChange={(e) => patch({ limit: Number(e.target.value) || 25 })} className={`${input} w-20`} style={inputStyle} />)}
          </>
        ) : null}

        {widget.type === 'pl'
          ? field('Compare with', select(widget.compare, ['prior_year', 'none'] as const, { prior_year: 'Same months last year', none: 'Nothing' }, (compare) => patch({ compare })))
          : null}

        {widget.type === 'revenueMix'
          ? field('Show', select(widget.display, ['byLine', 'byMonth', 'table'] as const, { byLine: 'By business line (chart)', byMonth: 'By month (chart)', table: 'Table' }, (display) => patch({ display })))
          : null}

        {widget.type === 'accountBilling' ? (
          <>
            {field('Show', select(widget.display, ['accounts', 'byMonth', 'total'] as const, { accounts: 'Account list', byMonth: 'By month (chart)', total: 'One number' }, (display) => patch({ display, width: display === 'total' ? 'third' : display === 'byMonth' ? 'half' : 'full' })))}
            {field('Which accounts', select(widget.stage, ACCOUNT_STAGES, ACCOUNT_STAGE_LABELS, (stage) => patch({ stage })))}
            {widget.display === 'accounts'
              ? field('Rows', <input type="number" min={5} max={300} value={widget.limit} onChange={(e) => patch({ limit: Number(e.target.value) || 100 })} className={`${input} w-20`} style={inputStyle} />)
              : null}
          </>
        ) : null}

        {widget.type === 'text'
          ? field('Text', <textarea value={widget.body} onChange={(e) => patch({ body: e.target.value })} rows={3} className="w-[480px] max-w-full rounded-[6px] border p-2 text-[12px]" style={inputStyle} />)
          : null}
      </div>
      <button
        type="button"
        onClick={() => onSave(widget)}
        className="inline-flex h-8 items-center gap-1.5 rounded-[6px] border px-3 text-[12px] font-medium"
        style={{ borderColor: 'var(--text-primary)' }}
      >
        Keep this widget
      </button>
    </div>
  );
}
