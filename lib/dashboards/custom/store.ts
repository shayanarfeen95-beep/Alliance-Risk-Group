import 'server-only';
import { and, desc, eq, or } from 'drizzle-orm';
import type { Database } from '@/lib/db/client';
import * as t from '@/lib/db/schema';
import type { SessionUser } from '@/lib/auth/session';
import { parseDashboardSpec, type DashboardSpec } from './spec';

/**
 * Where custom dashboards are kept. A dashboard is visible to its author and,
 * when shared, to everyone — each reader still sees only what their own access
 * allows, because the widgets resolve for the reader, not the author.
 */

export interface StoredDashboard {
  id: string;
  name: string;
  description: string | null;
  spec: DashboardSpec;
  createdByUserId: string | null;
  createdByName: string | null;
  createdByAgent: boolean;
  isShared: boolean;
  createdAt: Date;
  updatedAt: Date;
}

/** May this person change or delete the dashboard? Its author, or an administrator or the CFO. */
export function canEditDashboard(user: SessionUser, dashboard: Pick<StoredDashboard, 'createdByUserId'>): boolean {
  return dashboard.createdByUserId === user.id || user.role === 'ADMIN' || user.role === 'CFO';
}

function visibleTo(user: SessionUser) {
  return or(eq(t.customDashboard.isShared, true), eq(t.customDashboard.createdByUserId, user.id));
}

function toStored(row: typeof t.customDashboard.$inferSelect & { createdByName?: string | null }): StoredDashboard {
  let spec: DashboardSpec;
  try {
    spec = parseDashboardSpec(row.spec);
  } catch {
    spec = { version: 1, filters: {}, widgets: [] };
  }
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    spec,
    createdByUserId: row.createdByUserId,
    createdByName: row.createdByName ?? null,
    createdByAgent: row.createdByAgent,
    isShared: row.isShared,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export async function listDashboards(db: Database, user: SessionUser): Promise<StoredDashboard[]> {
  const rows = await db
    .select({ dashboard: t.customDashboard, createdByName: t.users.name })
    .from(t.customDashboard)
    .leftJoin(t.users, eq(t.users.id, t.customDashboard.createdByUserId))
    .where(visibleTo(user))
    .orderBy(desc(t.customDashboard.updatedAt));
  return rows.map((row) => toStored({ ...row.dashboard, createdByName: row.createdByName }));
}

export async function getDashboard(db: Database, user: SessionUser, id: string): Promise<StoredDashboard | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const [row] = await db
    .select({ dashboard: t.customDashboard, createdByName: t.users.name })
    .from(t.customDashboard)
    .leftJoin(t.users, eq(t.users.id, t.customDashboard.createdByUserId))
    .where(and(eq(t.customDashboard.id, id), visibleTo(user)))
    .limit(1);
  return row ? toStored({ ...row.dashboard, createdByName: row.createdByName }) : null;
}

export async function createDashboard(
  db: Database,
  user: SessionUser,
  input: { name: string; description?: string | null; spec: unknown; byAgent?: boolean; isShared?: boolean },
): Promise<StoredDashboard> {
  const spec = parseDashboardSpec(input.spec);
  const [row] = await db
    .insert(t.customDashboard)
    .values({
      name: input.name.trim().slice(0, 120) || 'Untitled dashboard',
      description: input.description?.trim().slice(0, 400) || null,
      spec,
      createdByUserId: user.id,
      createdByAgent: Boolean(input.byAgent),
      isShared: input.isShared ?? true,
    })
    .returning();
  await db.insert(t.auditEvent).values({
    userId: user.id,
    action: input.byAgent ? 'DASHBOARD_BUILT_BY_ASSISTANT' : 'DASHBOARD_CREATED',
    entity: 'custom_dashboard',
    entityId: row!.id,
    detail: { name: row!.name, widgets: spec.widgets.length },
  });
  return toStored(row!);
}

export async function updateDashboard(
  db: Database,
  user: SessionUser,
  id: string,
  changes: { name?: string; description?: string | null; spec?: unknown; isShared?: boolean },
  byAgent = false,
): Promise<StoredDashboard> {
  const existing = await getDashboard(db, user, id);
  if (!existing) throw new Error('That dashboard does not exist, or is not shared with you.');
  if (!canEditDashboard(user, existing)) throw new Error('Only the person who built this dashboard, an administrator or the CFO can change it. Duplicate it to make your own.');
  const spec = changes.spec === undefined ? undefined : parseDashboardSpec(changes.spec);
  const [row] = await db
    .update(t.customDashboard)
    .set({
      ...(changes.name !== undefined ? { name: changes.name.trim().slice(0, 120) || existing.name } : {}),
      ...(changes.description !== undefined ? { description: changes.description?.trim().slice(0, 400) || null } : {}),
      ...(spec ? { spec } : {}),
      ...(changes.isShared !== undefined ? { isShared: changes.isShared } : {}),
      updatedAt: new Date(),
    })
    .where(eq(t.customDashboard.id, id))
    .returning();
  await db.insert(t.auditEvent).values({
    userId: user.id,
    action: byAgent ? 'DASHBOARD_CHANGED_BY_ASSISTANT' : 'DASHBOARD_CHANGED',
    entity: 'custom_dashboard',
    entityId: id,
    detail: { name: row!.name, widgets: spec?.widgets.length },
  });
  return toStored(row!);
}

export async function deleteDashboard(db: Database, user: SessionUser, id: string): Promise<void> {
  const existing = await getDashboard(db, user, id);
  if (!existing) return;
  if (!canEditDashboard(user, existing)) throw new Error('Only the person who built this dashboard, an administrator or the CFO can delete it.');
  await db.delete(t.customDashboard).where(eq(t.customDashboard.id, id));
  await db.insert(t.auditEvent).values({
    userId: user.id,
    action: 'DASHBOARD_DELETED',
    entity: 'custom_dashboard',
    entityId: id,
    detail: { name: existing.name },
  });
}
