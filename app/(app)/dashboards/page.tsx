import { requirePage } from '@/lib/auth/access';
import type { Metadata } from 'next';
import { LayoutTemplate, Plus, Sparkles } from 'lucide-react';
import { getDb } from '@/lib/db/client';
import { dataFromPages, userPages } from '@/lib/auth/pages';
import { canEditDashboard, listDashboards } from '@/lib/dashboards/custom/store';
import { DASHBOARD_TEMPLATES, WIDGET_TYPE_LABELS, dashboardHref } from '@/lib/dashboards/custom/spec';
import { Card, CardHeader } from '@/components/ui/primitives';
import { SubmitButton } from '@/components/dashboards/submit-button';
import { DashboardGallery } from '@/components/dashboards/gallery';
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
  const access = dataFromPages(userPages(user));
  const templates = DASHBOARD_TEMPLATES.filter((template) => template.needs.every((need) => access[need]));

  return (
    <div className="space-y-6">
      <header className="max-w-3xl">
        <h1 className="text-[19px] font-semibold tracking-tight">Dashboards</h1>
        <p className="mt-1 text-[12.5px] leading-relaxed text-[var(--text-secondary)]">
          Build your own dashboard: headline numbers, charts, deal lists, the P&amp;L, the revenue mix and billing by account, side by side, with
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
            <SubmitButton
              busy="Creating…"
              className="inline-flex h-9 items-center gap-1.5 rounded-[6px] px-3 text-[12.5px] font-semibold"
              style={{ background: 'var(--text-primary)', color: 'var(--text-inverse)' }}
            >
              <Plus size={14} aria-hidden /> Create
            </SubmitButton>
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
                <SubmitButton
                  busy="Opening…"
                  className="flex h-full w-full flex-col items-start gap-1 rounded-[8px] border p-3 text-left transition-colors hover:bg-[var(--surface-2)]"
                  style={{ borderColor: 'var(--border)' }}
                >
                  <span className="flex items-center gap-1.5 text-[12.5px] font-semibold">
                    <LayoutTemplate size={13} aria-hidden /> {template.name}
                  </span>
                  <span className="text-[11.5px] leading-snug text-[var(--text-secondary)]">{template.description}</span>
                  <span className="text-[10.5px] text-[var(--text-muted)]">{template.spec.widgets.length} widgets</span>
                </SubmitButton>
              </form>
            ))}
          </div>
        </Card>
      </div>

      <section>
        <DashboardGallery
          dashboards={dashboards.map((dashboard) => ({
            id: dashboard.id,
            name: dashboard.name,
            description: dashboard.description,
            href: dashboardHref(dashboard),
            widgets: dashboard.spec.widgets.length,
            kinds: [...new Set(dashboard.spec.widgets.map((widget) => WIDGET_TYPE_LABELS[widget.type].label))].slice(0, 4),
            byAssistant: dashboard.createdByAgent,
            mine: dashboard.createdByUserId === user.id,
            author: dashboard.createdByName ?? 'someone no longer here',
            created: dashboard.createdAt.toLocaleDateString('en-US'),
            updated: dashboard.updatedAt.toLocaleDateString('en-US'),
            shared: dashboard.isShared,
            canDelete: canEditDashboard(user, dashboard),
          }))}
        />
      </section>
    </div>
  );
}
