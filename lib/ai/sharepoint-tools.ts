import 'server-only';
import { and, desc, eq, ilike } from 'drizzle-orm';
import * as t from '@/lib/db/schema';
import type { Database } from '@/lib/db/client';
import type { SessionUser } from '@/lib/auth/session';
import { can } from '@/lib/auth/scope';
import { documentGrid, sharePointConnection, syncSharePoint, SHAREPOINT_PURPOSES } from '@/lib/connectors/sharepoint';
import { findLongSheetTable, loadUploadedPlan } from '@/lib/etl/conform';
import type { ToolDefinition } from './tools';

/**
 * The assistant's SharePoint tools — the Documents tab of the same assistant.
 *
 * Only documents behind a link Westport registered are ever listed or read.
 * Nothing in SharePoint is written. A change to the portal from a document
 * (loading a budget) is a preview the person confirms, landing through the
 * same loader and audit trail as an upload in Admin.
 */

async function findDocument(db: Database, ref: unknown) {
  const value = typeof ref === 'string' ? ref.trim() : '';
  if (!value) return null;
  if (/^[0-9a-f-]{36}$/i.test(value)) {
    const [row] = await db.select().from(t.sharepointDocument).where(eq(t.sharepointDocument.id, value)).limit(1);
    if (row) return row;
  }
  const [row] = await db
    .select()
    .from(t.sharepointDocument)
    .where(ilike(t.sharepointDocument.name, `%${value.replace(/[%_]/g, '')}%`))
    .orderBy(desc(t.sharepointDocument.modifiedAt))
    .limit(1);
  return row ?? null;
}

export const listSharePointDocuments: ToolDefinition = {
  name: 'list_sharepoint_documents',
  description:
    'List the SharePoint files Westport has registered for the dashboard (budget, forecast, 10X plan, reference documents) with folder, purpose, last modified, a one-line summary, and whether each changed since it was last read. Only registered links are visible — never the rest of SharePoint. Set refresh true to re-read SharePoint first.',
  input_schema: {
    type: 'object',
    additionalProperties: false,
    properties: { refresh: { type: 'boolean' }, purpose: { type: 'string', enum: SHAREPOINT_PURPOSES.map((p) => p.id) } },
  },
  async run(input, context) {
    const connection = await sharePointConnection(context.db);
    let refreshNote: string | null = null;
    if (input.refresh === true && connection) {
      const outcome = await syncSharePoint(context.db);
      refreshNote = `Re-read ${outcome.documents} documents (${outcome.read} opened)${outcome.changed.length ? `; changed: ${outcome.changed.join(', ')}` : ''}${outcome.errors.length ? `; problems: ${outcome.errors.join(' · ')}` : ''}.`;
    }
    const rows = await context.db
      .select({ doc: t.sharepointDocument, source: t.sharepointSource })
      .from(t.sharepointDocument)
      .innerJoin(t.sharepointSource, eq(t.sharepointSource.id, t.sharepointDocument.sourceId))
      .where(input.purpose ? eq(t.sharepointSource.purpose, String(input.purpose)) : undefined)
      .orderBy(desc(t.sharepointDocument.modifiedAt))
      .limit(100);
    const sources = await context.db.select().from(t.sharepointSource);
    return {
      result: {
        connected: Boolean(connection),
        registeredLinks: sources.map((s) => ({ label: s.label, purpose: s.purpose, kind: s.kind, lastRead: s.lastReadAt, problem: s.lastError })),
        documents: rows.map(({ doc, source }) => ({
          id: doc.id,
          name: doc.name,
          folder: doc.path,
          purpose: source.purpose,
          modified: doc.modifiedAt,
          summary: doc.summary,
          changedSinceLastRead: doc.changed,
          link: doc.webUrl,
        })),
        refresh: refreshNote,
        instruction: connection
          ? sources.length
            ? 'Read a document with read_sharepoint_document. To load a budget or forecast from one, use propose_sharepoint_plan_load — the user confirms it.'
            : 'No SharePoint links are registered yet. They are added in Admin → SharePoint.'
          : 'SharePoint is not connected yet: an administrator connects Microsoft 365 in Admin → SharePoint and registers the files. Say so; do not guess at file contents.',
      },
      activity: 'Listed the registered SharePoint documents',
    };
  },
};

export const readSharePointDocument: ToolDefinition = {
  name: 'read_sharepoint_document',
  description:
    'Read one registered SharePoint document: a spreadsheet comes back as rows (first 80) with its size, a Word or text document as text. Name it by id or by (part of) its file name. Combine with get_kpi / get_revenue_mix / find_deals to compare a file with QuickBooks or HubSpot.',
  input_schema: {
    type: 'object',
    additionalProperties: false,
    properties: { document: { type: 'string', description: 'Document id from list_sharepoint_documents, or part of its file name.' } },
    required: ['document'],
  },
  async run(input, context) {
    const doc = await findDocument(context.db, input.document);
    if (!doc) return { result: { found: false, explanation: 'No registered SharePoint document matches that. Call list_sharepoint_documents.' } };
    if (doc.changed) await context.db.update(t.sharepointDocument).set({ changed: false }).where(eq(t.sharepointDocument.id, doc.id));
    return {
      result: { id: doc.id, name: doc.name, folder: doc.path, modified: doc.modifiedAt, summary: doc.summary, content: doc.preview, link: doc.webUrl },
      activity: `Read ${doc.name} from SharePoint`,
      citations: [{ label: 'SharePoint document', value: doc.name, source: 'Manual' }],
    };
  },
};

export const proposeSharePointPlanLoad: ToolDefinition = {
  name: 'propose_sharepoint_plan_load',
  description:
    'Prepare loading a registered SharePoint spreadsheet as the budget or a forecast (e.g. "load the 2027 budget from SharePoint"). Checks the file can be read in a budget layout and shows the user a confirm control; NOTHING is written until they confirm. After confirming, Finance, Executive and the tiles measure that year against it.',
  input_schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      document: { type: 'string', description: 'Document id or part of its file name.' },
      kind: { type: 'string', enum: ['budget', 'forecast'] },
    },
    required: ['document', 'kind'],
  },
  async run(input, context) {
    if (!can(context.user, 'EDIT_MAPPINGS')) {
      return { result: { allowed: false, explanation: 'Only an administrator or the CFO can load a budget or forecast.' } };
    }
    const doc = await findDocument(context.db, input.document);
    if (!doc) return { result: { found: false, explanation: 'No registered SharePoint document matches that.' } };
    const kind = input.kind === 'forecast' ? 'forecast' : 'budget';
    let check: string;
    try {
      const { grid } = await documentGrid(context.db, doc.id);
      const layout = findLongSheetTable(grid);
      check = layout
        ? `Readable: one row per month per division (header on row ${layout.headerIndex + 1}), ${grid.length - layout.headerIndex - 1} data rows.`
        : `Readable as a table of ${grid.length} rows; the loader will try the wide layout (divisions and lines down, months across).`;
    } catch (error) {
      return { result: { readable: false, explanation: error instanceof Error ? error.message : String(error) } };
    }
    const [run] = await context.db
      .insert(t.loadRun)
      .values({
        sourceSystem: 'SHAREPOINT',
        entity: 'sharepoint_plan',
        status: 'PREVIEW',
        requestedByUserId: context.user.id,
        agentConversationId: context.conversationId,
        plan: { documentId: doc.id, name: doc.name, kind },
      })
      .returning();
    return {
      result: {
        planned: true,
        document: doc.name,
        kind,
        check,
        instruction: 'Nothing has been written. Tell the user what will be loaded and that they confirm it with the control on screen.',
      },
      pendingAction: {
        id: run!.id,
        label: `Load ${doc.name} as the ${kind}`,
        detail: `From SharePoint${doc.path ? ` · ${doc.path}` : ''} · ${check}`,
      },
      activity: `Prepared loading ${doc.name} as the ${kind}`,
    };
  },
};

export const SHAREPOINT_TOOLS = [listSharePointDocuments, readSharePointDocument, proposeSharePointPlanLoad];

/** The confirm step for a SharePoint plan load (called from confirmExtraction). */
export async function confirmSharePointPlan(
  db: Database,
  user: SessionUser,
  run: { id: string; plan: unknown },
): Promise<{ ok: boolean; message: string }> {
  if (!can(user, 'EDIT_MAPPINGS')) return { ok: false, message: 'Only an administrator or the CFO can load a budget or forecast.' };
  const plan = (run.plan ?? {}) as { documentId?: string; kind?: 'budget' | 'forecast'; name?: string };
  if (!plan.documentId) return { ok: false, message: 'That load names no document.' };
  await db.update(t.loadRun).set({ status: 'RUNNING', confirmedAt: new Date() }).where(eq(t.loadRun.id, run.id));
  try {
    const { grid, name } = await documentGrid(db, plan.documentId);
    const result = await loadUploadedPlan(
      db,
      run.id,
      plan.kind ?? 'budget',
      grid,
      `SharePoint: ${name}, confirmed by ${user.name ?? user.email} on ${new Date().toISOString().slice(0, 10)}`,
    );
    await db
      .update(t.loadRun)
      .set({ status: 'SUCCEEDED', rowsRead: grid.length, rowsWritten: result.written, finishedAt: new Date() })
      .where(and(eq(t.loadRun.id, run.id)));
    await db.update(t.sharepointDocument).set({ changed: false }).where(eq(t.sharepointDocument.id, plan.documentId));
    const span = result.months.length === 2 ? `, ${result.months[0]!.slice(0, 7)} to ${result.months[1]!.slice(0, 7)}` : '';
    return {
      ok: true,
      message: `Loaded ${result.written.toLocaleString()} ${plan.kind ?? 'budget'} figures from ${name}${span}.${result.notes.length ? ` ${result.notes.join(' ')}` : ''}`,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await db.update(t.loadRun).set({ status: 'FAILED', errorMessage: message, finishedAt: new Date() }).where(eq(t.loadRun.id, run.id));
    return { ok: false, message: `Nothing was loaded: ${message}` };
  }
}
