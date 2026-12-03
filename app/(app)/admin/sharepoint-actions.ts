'use server';

import { revalidatePath } from 'next/cache';
import { eq } from 'drizzle-orm';
import { getDb } from '@/lib/db/client';
import * as t from '@/lib/db/schema';
import { getSessionUser } from '@/lib/auth/session';
import { can } from '@/lib/auth/scope';
import { SHAREPOINT_PURPOSES, syncSharePoint } from '@/lib/connectors/sharepoint';
import type { ActionState } from './class-actions';

/**
 * Registering the SharePoint files and folders the dashboard may read.
 * Only links registered here are ever opened — nothing else in SharePoint.
 */
export async function addSharePointSourceAction(_previous: ActionState | null, formData: FormData): Promise<ActionState> {
  const user = await getSessionUser();
  if (!user) return { error: 'Your session has expired.' };
  if (!can(user, 'EDIT_MAPPINGS')) return { error: 'Only an administrator or the CFO can register SharePoint files.' };
  const url = String(formData.get('url') ?? '').trim();
  const label = String(formData.get('label') ?? '').trim();
  const purpose = String(formData.get('purpose') ?? 'reference');
  if (!/^https:\/\/[^/]+\.(sharepoint\.com|sharepoint\.us|1drv\.ms|onedrive\.live\.com)\//i.test(url)) {
    return { error: 'Paste a SharePoint or OneDrive link (https://…sharepoint.com/…) to a file or a folder.' };
  }
  if (!SHAREPOINT_PURPOSES.some((p) => p.id === purpose)) return { error: 'Choose what the file is for.' };
  const db = await getDb();
  await db.insert(t.sharepointSource).values({ url, label: label || null, purpose, addedBy: user.id });
  revalidatePath('/admin');
  return { ok: 'Registered. Press “Read SharePoint now” to read it, or it is read on the next daily refresh.' };
}

export async function removeSharePointSourceAction(_previous: ActionState | null, formData: FormData): Promise<ActionState> {
  const user = await getSessionUser();
  if (!user) return { error: 'Your session has expired.' };
  if (!can(user, 'EDIT_MAPPINGS')) return { error: 'Only an administrator or the CFO can change SharePoint links.' };
  const id = String(formData.get('id') ?? '');
  const db = await getDb();
  await db.delete(t.sharepointSource).where(eq(t.sharepointSource.id, id));
  revalidatePath('/admin');
  return { ok: 'Removed. Its documents are no longer visible to the dashboard or the assistant.' };
}

export async function readSharePointAction(_previous: ActionState | null): Promise<ActionState> {
  const user = await getSessionUser();
  if (!user) return { error: 'Your session has expired.' };
  if (!can(user, 'RUN_INGESTION')) return { error: 'You are not permitted to run a refresh.' };
  const db = await getDb();
  const outcome = await syncSharePoint(db);
  revalidatePath('/admin');
  if (outcome.errors.length && outcome.documents === 0) return { error: outcome.errors.join(' · ') };
  return {
    ok:
      `Read ${outcome.sources} link${outcome.sources === 1 ? '' : 's'}: ${outcome.documents} document${outcome.documents === 1 ? '' : 's'}, ${outcome.read} opened` +
      (outcome.changed.length ? `; changed since last read: ${outcome.changed.join(', ')}` : '') +
      (outcome.errors.length ? `. Problems: ${outcome.errors.join(' · ')}` : '.'),
  };
}
