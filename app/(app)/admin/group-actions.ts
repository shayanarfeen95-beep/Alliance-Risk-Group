'use server';

import { revalidatePath } from 'next/cache';
import { getDb } from '@/lib/db/client';
import * as t from '@/lib/db/schema';
import { getSessionUser } from '@/lib/auth/session';
import { can } from '@/lib/auth/scope';
import { DIVISION_GROUPS_KEY, parseDivisionGroups } from '@/lib/division-groups';
import type { ActionState } from './class-actions';

/**
 * Saves the groups of divisions reported together (e.g. Process Service =
 * TP + LITS). A group adds total rows; it moves nothing between divisions.
 */
export async function saveDivisionGroupsAction(_previous: ActionState | null, formData: FormData): Promise<ActionState> {
  const user = await getSessionUser();
  if (!user) return { error: 'Your session has expired.' };
  if (!can(user, 'EDIT_MAPPINGS')) return { error: 'Only an administrator or the CFO can change division groups.' };

  const groups = parseDivisionGroups(String(formData.get('groups') ?? '[]'));
  if (!groups) return { error: 'The groups could not be read. Reload the page and try again.' };

  const db = await getDb();
  const known = new Set((await db.select({ code: t.dimDivision.divisionCode }).from(t.dimDivision)).map((row) => row.code));
  const cleaned = groups
    .map((group) => ({ name: group.name.slice(0, 60), divisions: [...new Set(group.divisions.filter((code) => known.has(code)))] }))
    .filter((group) => group.name && group.divisions.length >= 2);
  if (cleaned.length !== groups.length) {
    return { error: 'Each group needs a name and at least two divisions.' };
  }

  const value = JSON.stringify(cleaned);
  await db
    .insert(t.appConfig)
    .values({
      key: DIVISION_GROUPS_KEY,
      value,
      isConfirmed: true,
      description: 'Divisions reported together as total rows (e.g. Process Service = TP + LITS).',
      updatedBy: user.id,
    })
    .onConflictDoUpdate({ target: t.appConfig.key, set: { value, isConfirmed: true, updatedBy: user.id, updatedAt: new Date() } });
  await db.insert(t.auditEvent).values({
    userId: user.id,
    action: 'DIVISION_GROUPS_SAVED',
    entity: 'app_config',
    entityId: DIVISION_GROUPS_KEY,
    detail: { groups: cleaned },
  });
  revalidatePath('/', 'layout');
  return {
    ok: cleaned.length
      ? `Saved: ${cleaned.map((group) => `${group.name} = ${group.divisions.join(' + ')}`).join('; ')}.`
      : 'Saved: no groups.',
  };
}
