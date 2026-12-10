import { requirePage } from '@/lib/auth/access';
import type { Metadata } from 'next';
import Link from 'next/link';
import { LayoutTemplate, Plus, Sparkles } from 'lucide-react';
import { getDb } from '@/lib/db/client';
import { seesFinancials } from '@/lib/auth/pages';
import { listDashboards } from '@/lib/dashboards/custom/store';
import { DASHBOARD_TEMPLATES, WIDGET_TYPE_LABELS } from '@/lib/dashboards/custom/spec';
import { Card, CardHeader } from '@/components/ui/primitives';
import { createDashboardAction } from './actions';

export const metadata: Metadata = { title: 'Dashboards' };
export const dynamic = 'force-dynamic';

/**
 * Dashboards anyone can build — from a template, from scratch, or by asking
 * the assistant ("build me a dashboard of bookings by salesperson with the
 * open pipeline"). Each is a spec re-read on every open, for the reader's
 * own access.
 */
export default async function DashboardsPage() {
  const user = await requirePage('dashboards');
  const dashboards = await listDashboards(await getDb(), user);
  const financial = seesFinancials(user);
  const templates = DASHBOARD_TEMPLATES.filter((template) => financial || !template.financial);

  return (
    <div className="space-y-6">
      <header className="max-w-3xl">
        <h1 className="text-[19px] font-semibold tracking-tight">Dashboards</h1>
        <p className="mt-1 text-[12.5px] leading-relaxed text-[var(--text-secondary)]">
          Build your own dashboard: headline numbers, charts, deal lists, the P&amp;L and the revenue mix, side by side, with
          filters across the whole page. Start from a template, from scratch, or ask the assistant —{' '}
          <em>“build me a dashboard of bookings by salesperson, open pipeline by stage and the largest open deals”</em>. Every
          widget reads the same figures as the main pages, fresh each time it opens.
        </p>
      </header>

      <div className="grid gap-4 lg:grid-cols-[1fr_1.4fr]">
        <Card>
          <CardHeader title="New dashboard" subtitle="Blank, then add widgets in the editor" />
          <form action={createDashboardAction} className="flex flex-wrap gap-2">
            <input
              name="name"
              placeholder="Name, e.g. Weekly pipeline review"
              className="h-9 min-w-[220px] flex-1 rounded-[6px] border px-2.5 text-[12.5px]"
              style={{ borderColor: 'var(--border-strong)', background: 'var(--surface-1)' }}
            />
            <button
              type="submit"
              className="inline-flex h-9 items-center gap-1.5 rounded-[6px] px-3 text-[12.5px] font-semibold"
              style={{ background: 'var(--text-primary)', color: 'var(--text-inverse)' }}
            >
              <Plus size={14} aria-hidden /> Create
            </button>
          </form>
          <p className="mt-3 flex items-start gap-1.5 text-[11.5px] leading-relaxed text-[var(--text-muted)]">
            <Sparkles size={13} className="mt-0.5 shrink-0" aria-hidden />
            Or open the assistant (bottom right) and describe the dashboard you want. It builds it, saves it here, and can
            change it later — “add a chart of new deals by lead source”.
          </p>
        </Card>

        <Card>
          <CardHeader title="Start from a template" subtitle="A finished dashboard in one click — then change anything" />
          <div className="grid gap-2 sm:grid-cols-2">
            {templates.map((template) => (
              <form key={template.id} action={createDashboardAction}>
                <input type="hidden" name="template" value={template.id} />
                <button
                  type="submit"
                  className="flex h-full w-full flex-col items-start gap-1 rounded-[8px] border p-3 text-left transition-colors hover:bg-[var(--surface-2)]"
                  style={{ borderColor: 'var(--border)' }}
                >
                  <span className="flex items-center gap-1.5 text-[12.5px] font-semibold">
                    <LayoutTemplate size={13} aria-hidden /> {template.name}
                  </span>
                  <span className="text-[11.5px] leading-snug text-[var(--text-secondary)]">{template.description}</span>
                  <span className="text-[10.5px] text-[var(--text-muted)]">{template.spec.widgets.length} widgets</span>
                </button>
              </form>
            ))}
          </div>
        </Card>
      </div>

      <section>
        <h2 className="mb-2 text-[13px] font-semibold">Saved dashboards</h2>
        {dashboards.length === 0 ? (
          <p className="text-[12px] text-[var(--text-muted)]">None yet — create one above or ask the assistant.</p>
        ) : (
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {dashboards.map((dashboard) => {
              const kinds = [...new Set(dashboard.spec.widgets.map((widget) => WIDGET_TYPE_LABELS[widget.type].label))];
              return (
                <Link
                  key={dashboard.id}
                  href={`/dashboards/${dashboard.id}?${new URLSearchParams(
                    dashboard.spec.filters.period?.preset === 'custom' && dashboard.spec.filters.period.from && dashboard.spec.filters.period.to
                      ? { range: 'custom', from: dashboard.spec.filters.period.from, to: dashboard.spec.filters.period.to }
                      : { range: dashboard.spec.filters.period?.preset ?? 'ytd' },
                  ).toString()}`}
                  className="flex flex-col gap-1 rounded-[var(--radius-lg)] border p-4 transition-shadow hover:shadow-[var(--shadow-raised)]"
                  style={{ background: 'var(--surface-1)', borderColor: 'var(--border)' }}
                >
                  <span className="flex items-center gap-1.5 text-[13.5px] font-semibold">
                    {dashboard.name}
                    {dashboard.createdByAgent ? <Sparkles size={12} aria-label="Built by the assistant" /> : null}
                  </span>
                  {dashboard.description ? (
                    <span className="line-clamp-2 text-[12px] text-[var(--text-secondary)]">{dashboard.description}</span>
                  ) : null}
                  <span className="mt-1 text-[11px] text-[var(--text-muted)]">
                    {dashboard.spec.widgets.length} widgets · {kinds.slice(0, 4).join(', ')}
                  </span>
                  <span className="text-[10.5px] text-[var(--text-muted)]">
                    {dashboard.createdByAgent ? 'Built by the assistant for ' : 'By '}
                    {dashboard.createdByName ?? 'someone'} · updated {dashboard.updatedAt.toLocaleDateString('en-US')}
                    {dashboard.isShared ? '' : ' · private'}
                  </span>
                </Link>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
