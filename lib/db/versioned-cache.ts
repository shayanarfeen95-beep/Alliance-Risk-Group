import 'server-only';
import { sql } from 'drizzle-orm';
import type { Database } from './client';

/**
 * Reading the warehouse once per change, not once per page view.
 *
 * Every page opened a full bundle — every deal, two years of contacts, the P&L
 * by account — and the revenue mix read every customer of every month. The
 * figures change a few times a day; they were sent from the database hundreds
 * of times. That is what spent the Neon plan's monthly allowance and took the
 * whole site down in September, November and December 2026.
 *
 * `data_version` is a counter the database itself moves, by trigger, inside
 * every transaction that writes a table a dashboard reads (migration 0024). A
 * server that holds figures for the current number answers from memory; when
 * the number has moved, it reads again. So nothing here can go stale: there is
 * no expiry time to guess and nothing for a writer to remember to clear.
 *
 * The number is read BEFORE the figures. If a write lands in between, newer
 * figures are filed under the older number and simply read once more next time
 * — never the other way round.
 */

/** Enough for a few months and people per server without holding the warehouse in memory. */
const MAX_ENTRIES = 24;

const stores = new WeakMap<object, Map<string, Promise<unknown>>>();

export async function dataVersion(db: Database): Promise<string | null> {
  try {
    const result = (await db.execute(sql`select coalesce(sum(n), 0)::text as v from data_version`)) as unknown as
      | Array<{ v: string }>
      | { rows: Array<{ v: string }> };
    const rows = Array.isArray(result) ? result : result.rows;
    return rows[0]?.v ?? null;
  } catch {
    return null; // Before the migration: read every time, as before.
  }
}

/**
 * `load()` for the current data version, or what it returned last time.
 *
 * The value is shared between requests, so callers must treat it as read-only.
 */
export async function cachedByVersion<T>(db: Database, key: string, load: () => Promise<T>): Promise<T> {
  const version = await dataVersion(db);
  if (version === null) return load();

  const store = stores.get(db) ?? new Map<string, Promise<unknown>>();
  stores.set(db, store);
  const full = `${version}|${key}`;

  const held = store.get(full);
  if (held) {
    // Most recently used last, so the oldest is what makes room.
    store.delete(full);
    store.set(full, held);
    return held as Promise<T>;
  }

  for (const existing of store.keys()) if (!existing.startsWith(`${version}|`)) store.delete(existing);
  const pending = load().catch((error) => {
    // A failed read is not an answer to keep.
    store.delete(full);
    throw error;
  });
  store.set(full, pending);
  while (store.size > MAX_ENTRIES) store.delete(store.keys().next().value!);
  return pending;
}
