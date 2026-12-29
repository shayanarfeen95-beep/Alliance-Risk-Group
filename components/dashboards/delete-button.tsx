'use client';

import { useState } from 'react';
import { Trash2 } from 'lucide-react';
import { deleteDashboardAction } from '@/app/(app)/dashboards/actions';

/** Delete, asked once more before it happens. */
export function DeleteDashboardButton({ id, name }: { id: string; name: string }) {
  const [asking, setAsking] = useState(false);
  const button = 'inline-flex h-8 items-center gap-1.5 rounded-[6px] border px-3 text-[12px]';
  if (!asking) {
    return (
      <button type="button" onClick={() => setAsking(true)} className={`${button} text-[var(--text-muted)]`} style={{ borderColor: 'var(--border)' }}>
        <Trash2 size={12} aria-hidden /> Delete
      </button>
    );
  }
  return (
    <form action={deleteDashboardAction} className="flex items-center gap-2" aria-label={`Delete ${name}`}>
      <input type="hidden" name="id" value={id} />
      <button type="submit" className={`${button} font-medium`} style={{ borderColor: 'var(--status-critical)', background: 'var(--status-critical)', color: 'var(--text-inverse)' }}>
        Delete for good
      </button>
      <button type="button" onClick={() => setAsking(false)} className={button} style={{ borderColor: 'var(--border)' }}>
        Keep
      </button>
    </form>
  );
}
