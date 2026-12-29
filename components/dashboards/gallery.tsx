'use client';

/**
 * The saved dashboards, with the ones a person may remove one click from gone.
 *
 * Westport, December 2026: "It is showing 5-6 new dashboards created by me and
 * that is not accurate … Would like to be able to delete those." Deleting used
 * to mean opening each one first. Here one can be deleted from its card, or
 * several ticked and deleted together; both ask first, naming what goes.
 */
import { useState, useTransition } from 'react';
import Link from 'next/link';
import { Sparkles, Trash2 } from 'lucide-react';
import { deleteDashboardsAction, type DashboardActionState } from '@/app/(app)/dashboards/actions';

export interface GalleryDashboard {
  id: string;
  name: string;
  description: string | null;
  href: string;
  widgets: number;
  kinds: string[];
  byAssistant: boolean;
  mine: boolean;
  author: string;
  created: string;
  updated: string;
  shared: boolean;
  canDelete: boolean;
}

export function DashboardGallery({ dashboards }: { dashboards: GalleryDashboard[] }) {
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [asking, setAsking] = useState<string[] | null>(null);
  const [state, setState] = useState<DashboardActionState | null>(null);
  const [pending, start] = useTransition();

  const removable = dashboards.filter((dashboard) => dashboard.canDelete);
  const chosen = removable.filter((dashboard) => picked.has(dashboard.id));
  const toggle = (id: string) => {
    const next = new Set(picked);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setPicked(next);
  };
  const remove = (ids: string[]) =>
    start(async () => {
      setState(await deleteDashboardsAction(ids));
      setAsking(null);
      setPicked(new Set());
    });

  const button = 'inline-flex h-8 items-center gap-1.5 rounded-[6px] border px-3 text-[12px] font-medium disabled:opacity-40';

  return (
    <div>
      <div className="mb-2 flex min-h-8 flex-wrap items-center justify-between gap-2">
        <h2 className="text-[13px] font-semibold">Saved dashboards</h2>
        {removable.length > 1 ? (
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className={button}
              style={{ borderColor: 'var(--border)' }}
              onClick={() => setPicked(chosen.length === removable.length ? new Set() : new Set(removable.map((d) => d.id)))}
            >
              {chosen.length === removable.length ? 'Clear selection' : 'Select all'}
            </button>
            <button
              type="button"
              className={button}
              style={{ borderColor: 'var(--border-strong)' }}
              disabled={!chosen.length || pending}
              onClick={() => setAsking(chosen.map((d) => d.id))}
            >
              <Trash2 size={12} aria-hidden /> Delete selected{chosen.length ? ` (${chosen.length})` : ''}
            </button>
          </div>
        ) : null}
      </div>

      {asking ? (
        <div
          role="alertdialog"
          aria-label="Delete dashboards"
          className="mb-3 flex flex-wrap items-center gap-3 rounded-[var(--radius)] border px-3 py-2.5 text-[12.5px]"
          style={{ borderColor: 'var(--status-critical)', background: 'var(--status-critical-wash)' }}
        >
          <p className="min-w-[220px] flex-1">
            Delete {asking.map((id) => `“${dashboards.find((d) => d.id === id)?.name ?? 'dashboard'}”`).join(', ')}? This cannot be undone.
          </p>
          <button
            type="button"
            className={button}
            style={{ borderColor: 'var(--status-critical)', background: 'var(--status-critical)', color: 'var(--text-inverse)' }}
            disabled={pending}
            onClick={() => remove(asking)}
          >
            {pending ? 'Deleting…' : `Delete ${asking.length === 1 ? 'dashboard' : `${asking.length} dashboards`}`}
          </button>
          <button type="button" className={button} style={{ borderColor: 'var(--border-strong)', background: 'var(--surface-1)' }} disabled={pending} onClick={() => setAsking(null)}>
            Keep
          </button>
        </div>
      ) : null}

      {state?.ok ? <p role="status" className="mb-2 text-[12px]" style={{ color: 'var(--status-good)' }}>{state.ok}</p> : null}
      {state?.error ? <p role="alert" className="mb-2 text-[12px]" style={{ color: 'var(--status-critical)' }}>{state.error}</p> : null}

      {dashboards.length === 0 ? (
        <p className="text-[12px] text-[var(--text-muted)]">None yet. Create one above or ask the assistant.</p>
      ) : (
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {dashboards.map((dashboard) => (
            <div
              key={dashboard.id}
              className="relative flex rounded-[var(--radius-lg)] border transition-shadow hover:shadow-[var(--shadow-raised)]"
              style={{ background: 'var(--surface-1)', borderColor: picked.has(dashboard.id) ? 'var(--text-primary)' : 'var(--border)' }}
            >
              <Link href={dashboard.href} className={`flex min-w-0 flex-1 flex-col gap-1 p-4 ${dashboard.canDelete ? 'pr-20' : ''}`}>
                <span className="flex items-center gap-1.5 text-[13.5px] font-semibold">
                  {dashboard.name}
                  {dashboard.byAssistant ? <Sparkles size={12} aria-label="Built by the assistant" /> : null}
                </span>
                {dashboard.description ? <span className="line-clamp-2 text-[12px] text-[var(--text-secondary)]">{dashboard.description}</span> : null}
                <span className="mt-1 text-[11.5px] text-[var(--text-muted)]">
                  {dashboard.widgets} widget{dashboard.widgets === 1 ? '' : 's'}{dashboard.kinds.length ? ` · ${dashboard.kinds.join(', ')}` : ''}
                </span>
                <span className="text-[11px] text-[var(--text-muted)]">
                  {dashboard.byAssistant ? 'Built by the assistant from ' : 'Made from '}
                  {dashboard.mine ? `your login (${dashboard.author})` : `${dashboard.author}’s login`} on {dashboard.created}
                  {dashboard.updated !== dashboard.created ? ` · changed ${dashboard.updated}` : ''}
                  {dashboard.shared ? '' : ' · private'}
                </span>
              </Link>
              {dashboard.canDelete ? (
                <div className="absolute right-3 top-3 flex items-center gap-2">
                  <button
                    type="button"
                    aria-label={`Delete ${dashboard.name}`}
                    title="Delete this dashboard"
                    onClick={() => setAsking([dashboard.id])}
                    className="rounded-[4px] p-1 text-[var(--text-muted)] hover:bg-[var(--surface-2)] hover:text-[var(--status-critical)]"
                  >
                    <Trash2 size={14} aria-hidden />
                  </button>
                  <input
                    type="checkbox"
                    aria-label={`Select ${dashboard.name}`}
                    checked={picked.has(dashboard.id)}
                    onChange={() => toggle(dashboard.id)}
                    className="h-4 w-4"
                  />
                </div>
              ) : null}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
