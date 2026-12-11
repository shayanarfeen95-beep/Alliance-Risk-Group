'use server';

import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { getDb } from '@/lib/db/client';
import { getSessionUser } from '@/lib/auth/session';
import { userPages } from '@/lib/auth/pages';
import { DASHBOARD_TEMPLATES, dashboardHref } from '@/lib/dashboards/custom/spec';
import { createDashboard, deleteDashboard, getDashboard, updateDashboard } from '@/lib/dashboards/custom/store';

export interface DashboardActionState {
  error?: string;
  ok?: string;
}

async function user() {
  const current = await getSessionUser();
  if (!current) redirect('/login');
  if (!userPages(current).includes('dashboards')) redirect('/');
  return current;
}

/** A new dashboard — blank, or from a template — opened straight into the editor. */
export async function createDashboardAction(formData: FormData): Promise<void> {
  const current = await user();
  const templateId = String(formData.get('template') ?? '');
  const template = DASHBOARD_TEMPLATES.find((entry) => entry.id === templateId);
  const name = String(formData.get('name') ?? '').trim() || template?.name || 'New dashboard';
  const created = await createDashboard(await getDb(), current, {
    name,
    description: template?.description ?? null,
    spec: template?.spec ?? { version: 1, filters: { period: { preset: 'ytd' } }, widgets: [] },
  });
  revalidatePath('/dashboards');
  redirect(dashboardHref(created, template ? {} : { edit: '1' }));
}

/** Saves the whole dashboard from the editor. */
export async function saveDashboardAction(
  _previous: DashboardActionState | null,
  formData: FormData,
): Promise<DashboardActionState> {
  const current = await user();
  const id = String(formData.get('id') ?? '');
  let spec: unknown;
  try {
    spec = JSON.parse(String(formData.get('spec') ?? '{}'));
  } catch {
    return { error: 'The dashboard could not be read. Reload the page and try again.' };
  }
  try {
    await updateDashboard(await getDb(), current, id, {
      name: String(formData.get('name') ?? ''),
      description: String(formData.get('description') ?? ''),
      isShared: formData.get('isShared') === 'on',
      spec,
    });
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'The dashboard could not be saved.' };
  }
  revalidatePath(`/dashboards/${id}`);
  revalidatePath('/dashboards');
  return { ok: 'Saved.' };
}

export async function duplicateDashboardAction(formData: FormData): Promise<void> {
  const current = await user();
  const db = await getDb();
  const source = await getDashboard(db, current, String(formData.get('id') ?? ''));
  if (!source) redirect('/dashboards');
  const copy = await createDashboard(db, current, {
    name: `${source.name} (copy)`,
    description: source.description,
    spec: source.spec,
  });
  revalidatePath('/dashboards');
  redirect(dashboardHref(copy, { edit: '1' }));
}

export async function deleteDashboardAction(formData: FormData): Promise<void> {
  const current = await user();
  await deleteDashboard(await getDb(), current, String(formData.get('id') ?? ''));
  revalidatePath('/dashboards');
  redirect('/dashboards');
}
