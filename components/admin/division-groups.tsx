'use client';

/**
 * Admin → Class mapping → Division groups: divisions reported together, such
 * as Process Service = TP + LITS. They appear as total rows on Finance (By
 * division) and Revenue mix, and the assistant reports them.
 */
import { useActionState, useState } from 'react';
import { Plus, X } from 'lucide-react';
import { Card, CardHeader } from '@/components/ui/primitives';
import { saveDivisionGroupsAction } from '@/app/(app)/admin/group-actions';
import type { DivisionGroup } from '@/lib/division-groups';

export function DivisionGroupsEditor({
  groups: initial,
  isDefault,
  divisions,
  canEdit,
}: {
  groups: DivisionGroup[];
  isDefault: boolean;
  divisions: Array<{ divisionCode: string; divisionName: string }>;
  canEdit: boolean;
}) {
  const [groups, setGroups] = useState<DivisionGroup[]>(initial);
  const [state, save, pending] = useActionState(saveDivisionGroupsAction, null);
  const update = (index: number, next: Partial<DivisionGroup>) =>
    setGroups(groups.map((group, i) => (i === index ? { ...group, ...next } : group)));

  return (
    <Card>
      <CardHeader
        title="Division groups"
        subtitle="Divisions reported together, e.g. Process Service = TP + LITS. They add total rows on Finance (By division) and Revenue mix, and the assistant reports them; nothing moves between divisions."
      />
      {isDefault ? (
        <p className="mb-2 text-[11.5px] text-[var(--text-muted)]">
          Showing the group Westport named (Process Service = TP + LITS); save to keep, change or remove it.
        </p>
      ) : null}
      <form action={save} className="space-y-2">
        <input type="hidden" name="groups" value={JSON.stringify(groups)} />
        {groups.map((group, index) => (
          <div key={index} className="flex flex-wrap items-center gap-2 rounded-[var(--radius)] border p-2" style={{ borderColor: 'var(--border)' }}>
            <input
              value={group.name}
              disabled={!canEdit}
              onChange={(e) => update(index, { name: e.target.value })}
              placeholder="Group name, e.g. Process Service"
              className="h-8 w-56 rounded-[6px] border px-2 text-[12px]"
              style={{ borderColor: 'var(--border-strong)', background: 'var(--surface-1)' }}
            />
            {divisions.map((division) => {
              const on = group.divisions.includes(division.divisionCode);
              return (
                <button
                  key={division.divisionCode}
                  type="button"
                  disabled={!canEdit}
                  onClick={() =>
                    update(index, {
                      divisions: on
                        ? group.divisions.filter((code) => code !== division.divisionCode)
                        : [...group.divisions, division.divisionCode],
                    })
                  }
                  className="rounded-full border px-2.5 py-1 text-[11px] font-medium"
                  style={{
                    borderColor: on ? 'var(--text-primary)' : 'var(--border)',
                    background: on ? 'var(--surface-2)' : 'transparent',
                    color: on ? 'var(--text-primary)' : 'var(--text-muted)',
                  }}
                >
                  {division.divisionName}
                </button>
              );
            })}
            {canEdit ? (
              <button type="button" aria-label="Remove group" onClick={() => setGroups(groups.filter((_, i) => i !== index))}>
                <X size={13} className="text-[var(--text-muted)]" />
              </button>
            ) : null}
          </div>
        ))}
        {canEdit ? (
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setGroups([...groups, { name: '', divisions: [] }])}
              className="inline-flex items-center gap-1 rounded-[5px] border px-2.5 py-1 text-[11.5px]"
              style={{ borderColor: 'var(--border)' }}
            >
              <Plus size={12} aria-hidden /> Add a group
            </button>
            <button
              type="submit"
              disabled={pending}
              className="rounded-[5px] border px-3 py-1 text-[11.5px] font-medium disabled:opacity-50"
              style={{ borderColor: 'var(--text-primary)', background: 'var(--text-primary)', color: 'var(--text-inverse)' }}
            >
              {pending ? 'Saving…' : 'Save groups'}
            </button>
          </div>
        ) : null}
        {state?.error ? <p className="text-[11.5px]" style={{ color: 'var(--status-critical)' }}>{state.error}</p> : null}
        {state?.ok ? <p className="text-[11.5px]" style={{ color: 'var(--status-good)' }}>{state.ok}</p> : null}
      </form>
    </Card>
  );
}
