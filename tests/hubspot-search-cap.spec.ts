/**
 * "What changed" pulls from HubSpot, past the limits that broke them.
 *
 * December 2026: Companies had failed every day since November — HubSpot
 * refuses to list more than ten thousand search results, and the pull kept
 * asking for the ten-thousand-and-first. Contacts were asked for by a date
 * HubSpot does not keep on contacts, so nothing ever matched and the position
 * was wiped: every other pull read all ninety thousand again.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestDb, loadSeededUser, type TestDb } from './helpers/db';
import { seedDatabase } from '@/lib/seed/load';
import * as t from '@/lib/db/schema';
import type { SessionUser } from '@/lib/auth/session';

type Search = { filterGroups: Array<{ filters: Array<{ propertyName: string; value: string }> }>; limit: number; after?: string };
const CAP = 10_000;
const START = Date.UTC(2026, 10, 1);
const TOTAL = 10_250;
const searches: Array<{ endpoint: string; body: Search }> = [];
let changedAt: (index: number) => number = (index) => START + index * 1000;

vi.mock('@/lib/connectors/credentials', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/connectors/credentials')>()),
  isConnected: async () => true,
  loadCredential: async () => ({ authMethod: 'COMPOSIO', data: { connectedAccountId: 'ca_test' } }),
}));

vi.mock('@/lib/connectors/composio', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/connectors/composio')>()),
  proxy: async (request: { endpoint: string; body?: unknown }) => {
    if (request.endpoint.endsWith('/search')) {
      const body = request.body as Search;
      searches.push({ endpoint: request.endpoint, body });
      const offset = Number(body.after ?? 0);
      if (offset + body.limit > CAP) throw new Error('HTTP 400: There was a problem with the request.');
      const { propertyName, value } = body.filterGroups[0]!.filters[0]!;
      const contacts = request.endpoint.includes('/contacts/');
      // Each object answers only to the property it really keeps.
      if (propertyName !== (contacts ? 'lastmodifieddate' : 'hs_lastmodifieddate')) return { total: 0, results: [] };
      const all = Array.from({ length: contacts ? 3 : TOTAL }, (_, i) => i).filter((i) => changedAt(i) >= Number(value));
      const next = offset + body.limit;
      return {
        total: all.length,
        results: all.slice(offset, next).map((i) => ({ id: String(i), properties: { [propertyName]: new Date(changedAt(i)).toISOString() } })),
        ...(next < all.length ? { paging: { next: { after: String(next) } } } : {}),
      };
    }
    if (request.endpoint.endsWith('/batch/read')) {
      return { results: (request.body as { inputs: Array<{ id: string }> }).inputs.map(({ id }) => ({ id, properties: { name: `Company ${id}` } })) };
    }
    return { results: [] };
  },
}));

const { hubspotConnector } = await import('@/lib/connectors/hubspot');
const { HUBSPOT_FIELDS_VERSION } = await import('@/lib/connectors/hubspot-fields');
const { readWatermark, runLoad } = await import('@/lib/etl/ingest');

const WINDOW = { start: '2026-11-01', end: '2026-11-01' };
let harness: TestDb;
let user: SessionUser;

beforeAll(async () => {
  harness = await createTestDb();
  await seedDatabase(harness.db);
  user = await loadSeededUser(harness.db, 'cfo@westportfinancial.com');
}, 180_000);
afterAll(async () => {
  await harness?.close();
});
beforeEach(() => {
  searches.length = 0;
  changedAt = (index) => START + index * 1000;
});

describe('more changes than HubSpot will list at once', () => {
  it('reads every record, starting a new search before the limit', async () => {
    const batch = await hubspotConnector.fetch('companies', WINDOW, { since: new Date(START) });
    expect(new Set(batch.records.map((record) => record.key)).size).toBe(TOTAL);
    expect(batch.nextCursor).toBeNull();
    expect(batch.watermark?.getTime()).toBe(changedAt(TOTAL - 1));
  });

  it('recovers a pull that stopped on the refused request', async () => {
    const batch = await hubspotConnector.fetch('companies', WINDOW, { cursor: JSON.stringify({ since: START, after: '10000' }) });
    expect(searches[0]!.body.after).toBeUndefined();
    expect(new Set(batch.records.map((record) => record.key)).size).toBe(TOTAL);
  });

  it('says so, rather than going round for ever, when they all changed at one moment', async () => {
    changedAt = () => START;
    await expect(hubspotConnector.fetch('companies', WINDOW, { since: new Date(START) })).rejects.toThrow(/Re-import everything/);
  });
});

describe('contacts', () => {
  it('are asked for by the date HubSpot keeps on contacts', async () => {
    const batch = await hubspotConnector.fetch('contacts', WINDOW, { since: new Date(START) });
    expect(batch.records).toHaveLength(3);
    const mql = await hubspotConnector.fetch('mql_contacts', WINDOW, { since: new Date(START) });
    expect(mql.records).toHaveLength(3);
  });

  it('keep their position when nothing has changed', async () => {
    const at = new Date(START + 60 * 60_000);
    await harness.db.insert(t.syncState).values({ sourceSystem: 'HUBSPOT', entity: 'contacts', watermark: at, lastSyncedAt: at, lastRecordCount: 9 });
    const outcome = await runLoad(harness.db, user, { source: 'HUBSPOT', entity: 'contacts', windowStart: WINDOW.start, windowEnd: WINDOW.end });
    expect(outcome).toMatchObject({ ok: true, recordsRead: 0 });
    expect(await readWatermark(harness.db, 'HUBSPOT', 'contacts')).toEqual(at);
  });
});

describe('an unfinished pull from before a field was added', () => {
  const run = (status: 'FAILED' | 'RUNNING' | 'SUCCEEDED', startedAt: string, plan: object) =>
    harness.db.insert(t.loadRun).values({
      sourceSystem: 'HUBSPOT', entity: 'companies', windowStart: WINDOW.start, windowEnd: WINDOW.end,
      status, requestedByUserId: user.id, startedAt: new Date(startedAt), plan,
    });

  it('is not finished off as if every record had the new field', async () => {
    await run('FAILED', '2026-12-13T07:00:00Z', { cursor: JSON.stringify({ since: START, after: '10000' }) });
    await runLoad(harness.db, user, { source: 'HUBSPOT', entity: 'companies', windowStart: WINDOW.start, windowEnd: WINDOW.end });
    // The list from the beginning, not the "what changed" search.
    expect(searches).toHaveLength(0);
    const [state] = await harness.db.select().from(t.syncState).where(eq(t.syncState.entity, 'companies'));
    expect(state!.fieldsVersion).toBe(HUBSPOT_FIELDS_VERSION.companies);
  });

  it('is left alone once a later pull has finished', async () => {
    await harness.db.delete(t.loadRun).where(eq(t.loadRun.entity, 'companies'));
    await run('FAILED', '2026-12-13T07:00:00Z', { fieldsVersion: HUBSPOT_FIELDS_VERSION.companies, cursor: JSON.stringify({ since: START }) });
    await run('SUCCEEDED', '2026-12-14T07:00:00Z', {});
    await runLoad(harness.db, user, { source: 'HUBSPOT', entity: 'companies', windowStart: WINDOW.start, windowEnd: WINDOW.end });
    expect(searches).toHaveLength(0);
  });
});
