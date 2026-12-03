import 'server-only';
import { and, eq } from 'drizzle-orm';
import { strFromU8, unzipSync } from 'fflate';
import type { Database } from '@/lib/db/client';
import * as t from '@/lib/db/schema';
import { loadCredential } from './credentials';
import { proxy } from './composio';
import { readSpreadsheet } from '@/lib/upload/spreadsheet';

/**
 * SharePoint, read through Microsoft Graph — only what Westport registers.
 *
 * Alpyne checkpoint, 5 November 2026: the team wanted the budget files and the
 * 10X plan read from SharePoint, with the integration "reading a specific Excel
 * document rather than the entire SharePoint folder". So nothing here lists a
 * site or searches a tenant: every read starts from a link somebody registered
 * in Admin → SharePoint, and a folder link is read one level deep (plus one
 * sub-folder level), never above it. Read-only: nothing is ever written back.
 *
 * Files are opened with the short-lived download URL Graph puts on each item,
 * so the bytes come straight from Microsoft; Excel and CSV become a table the
 * assistant can read and the budget loader can load, Word becomes text.
 */

export const SHAREPOINT_PURPOSES = [
  { id: 'budget', label: 'Annual budget' },
  { id: 'forecast', label: 'Forecast / reforecast' },
  { id: 'tenx', label: '10X plan' },
  { id: 'reference', label: 'Reference document' },
] as const;
export type SharePointPurpose = (typeof SHAREPOINT_PURPOSES)[number]['id'];

const READABLE = /\.(xlsx|csv|docx|txt|md)$/i;
const MAX_FILES_PER_FOLDER = 200;
const PREVIEW_ROWS = 80;
const PREVIEW_COLUMNS = 26;
const TEXT_LIMIT = 12_000;

interface DriveItem {
  id: string;
  name: string;
  size?: number;
  webUrl?: string;
  eTag?: string;
  lastModifiedDateTime?: string;
  folder?: { childCount?: number };
  file?: { mimeType?: string };
  parentReference?: { driveId?: string; path?: string };
  '@microsoft.graph.downloadUrl'?: string;
}

export async function sharePointConnection(db?: Database): Promise<{ connectedAccountId: string; label: string | null } | null> {
  const credential = await loadCredential('SHAREPOINT', db);
  const id = credential?.data.connectedAccountId;
  return id ? { connectedAccountId: id, label: credential?.accountLabel ?? null } : null;
}

/**
 * Which API path prefix the connection answers on. Through Microsoft Graph it is
 * /v1.0; a SharePoint-scoped connection (the tenant's own host) serves the same
 * drive API under /_api/v2.0. Tried in that order, and the one that works kept.
 */
let apiPrefix: '/v1.0' | '/_api/v2.0' | null = null;

async function graph<T>(connectedAccountId: string, endpoint: string, query?: Record<string, string>): Promise<T> {
  const path = endpoint.replace(/^\/v1\.0/, '');
  const prefixes = apiPrefix ? [apiPrefix] : (['/v1.0', '/_api/v2.0'] as const);
  let lastError: unknown;
  for (const prefix of prefixes) {
    try {
      const result = await proxy<T>({ connectedAccountId, endpoint: `${prefix}${path}`, method: 'GET', query });
      apiPrefix = prefix;
      return result;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/** Graph's "shares" token for a sharing or browser link. */
export function shareToken(url: string): string {
  const base64 = Buffer.from(url.trim(), 'utf8').toString('base64').replace(/=+$/, '').replace(/\//g, '_').replace(/\+/g, '-');
  return `u!${base64}`;
}

/** What a registered link points at. */
export async function resolveLink(connectedAccountId: string, url: string): Promise<DriveItem> {
  return graph<DriveItem>(connectedAccountId, `/v1.0/shares/${shareToken(url)}/driveItem`);
}

async function children(connectedAccountId: string, driveId: string, itemId: string): Promise<DriveItem[]> {
  const page = await graph<{ value?: DriveItem[] }>(connectedAccountId, `/v1.0/drives/${driveId}/items/${itemId}/children`, {
    $top: '200',
  });
  return page.value ?? [];
}

async function item(connectedAccountId: string, driveId: string, itemId: string): Promise<DriveItem> {
  return graph<DriveItem>(connectedAccountId, `/v1.0/drives/${driveId}/items/${itemId}`);
}

/** The text of a Word document's body. */
export function readDocx(bytes: Uint8Array): string {
  const files = unzipSync(bytes);
  const xml = files['word/document.xml'] ? strFromU8(files['word/document.xml']!) : '';
  return xml
    .replace(/<w:p[ >][\s\S]*?<\/w:p>/g, (paragraph) => `${[...paragraph.matchAll(/<w:t[^>]*>([\s\S]*?)<\/w:t>/g)].map((m) => m[1]).join('')}\n`)
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** A file as the assistant reads it. */
export function previewOf(name: string, bytes: Uint8Array): { summary: string; preview: unknown; grid?: string[][] } {
  if (/\.(xlsx|csv)$/i.test(name)) {
    const grid = readSpreadsheet(bytes, name);
    const rows = grid.slice(0, PREVIEW_ROWS).map((row) => row.slice(0, PREVIEW_COLUMNS));
    const width = grid.reduce((max, row) => Math.max(max, row.length), 0);
    return {
      summary: `Spreadsheet, ${grid.length} rows × ${width} columns${grid.length > PREVIEW_ROWS ? ` (first ${PREVIEW_ROWS} rows kept for reading)` : ''}.`,
      preview: { kind: 'table', rows, totalRows: grid.length },
      grid,
    };
  }
  const text = /\.docx$/i.test(name) ? readDocx(bytes) : new TextDecoder().decode(bytes);
  return {
    summary: `Document, ${text.split(/\s+/).filter(Boolean).length.toLocaleString()} words.`,
    preview: { kind: 'text', text: text.slice(0, TEXT_LIMIT), truncated: text.length > TEXT_LIMIT },
  };
}

/** The bytes of a file, straight from Microsoft's pre-authenticated download link. */
export async function downloadItem(connectedAccountId: string, driveId: string, itemId: string): Promise<Uint8Array> {
  const fresh = await item(connectedAccountId, driveId, itemId);
  const url = fresh['@microsoft.graph.downloadUrl'];
  if (!url) throw new Error('SharePoint gave no download link for this file — check that the connected account can open it.');
  const response = await fetch(url);
  if (!response.ok) throw new Error(`SharePoint download failed with HTTP ${response.status}.`);
  return new Uint8Array(await response.arrayBuffer());
}

export interface SyncOutcome {
  sources: number;
  documents: number;
  read: number;
  changed: string[];
  errors: string[];
}

/**
 * Reads every registered link: resolves it, lists a folder's files, and reads
 * each readable file that is new or modified since it was last read.
 */
export async function syncSharePoint(db: Database): Promise<SyncOutcome> {
  const outcome: SyncOutcome = { sources: 0, documents: 0, read: 0, changed: [], errors: [] };
  const connection = await sharePointConnection(db);
  if (!connection) {
    outcome.errors.push('SharePoint is not connected. Connect Microsoft 365 in Admin → SharePoint first.');
    return outcome;
  }
  const sources = await db.select().from(t.sharepointSource);
  for (const source of sources) {
    outcome.sources += 1;
    try {
      const root = await resolveLink(connection.connectedAccountId, source.url);
      const driveId = root.parentReference?.driveId;
      if (!driveId) throw new Error('The link did not resolve to a SharePoint drive item.');
      const files: Array<{ entry: DriveItem; path: string }> = [];
      if (root.folder) {
        for (const child of await children(connection.connectedAccountId, driveId, root.id)) {
          if (child.folder) {
            for (const grandchild of await children(connection.connectedAccountId, driveId, child.id)) {
              if (grandchild.file) files.push({ entry: grandchild, path: `${root.name}/${child.name}` });
            }
          } else if (child.file) files.push({ entry: child, path: root.name });
          if (files.length >= MAX_FILES_PER_FOLDER) break;
        }
      } else files.push({ entry: root, path: '' });

      await db
        .update(t.sharepointSource)
        .set({ kind: root.folder ? 'folder' : 'file', name: root.name, driveId, itemId: root.id, lastError: null, lastReadAt: new Date() })
        .where(eq(t.sharepointSource.id, source.id));

      for (const { entry, path } of files) {
        outcome.documents += 1;
        const [existing] = await db
          .select()
          .from(t.sharepointDocument)
          .where(and(eq(t.sharepointDocument.sourceId, source.id), eq(t.sharepointDocument.itemId, entry.id)))
          .limit(1);
        const modified = entry.lastModifiedDateTime ? new Date(entry.lastModifiedDateTime) : null;
        const unchanged = existing && existing.etag === (entry.eTag ?? null) && existing.readAt;
        const base = {
          sourceId: source.id,
          driveId,
          itemId: entry.id,
          name: entry.name,
          path,
          size: entry.size ?? null,
          modifiedAt: modified,
          webUrl: entry.webUrl ?? null,
          etag: entry.eTag ?? null,
        };
        if (unchanged) {
          await db.update(t.sharepointDocument).set(base).where(eq(t.sharepointDocument.id, existing.id));
          continue;
        }
        let summary = 'Not a file type the dashboard reads (Excel, CSV, Word or text); listed only.';
        let preview: unknown = null;
        if (READABLE.test(entry.name)) {
          const bytes = await downloadItem(connection.connectedAccountId, driveId, entry.id);
          ({ summary, preview } = previewOf(entry.name, bytes));
          outcome.read += 1;
        }
        const values = { ...base, summary, preview, readAt: new Date(), changed: Boolean(existing) };
        if (existing) {
          await db.update(t.sharepointDocument).set(values).where(eq(t.sharepointDocument.id, existing.id));
          outcome.changed.push(entry.name);
        } else {
          await db.insert(t.sharepointDocument).values(values);
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      outcome.errors.push(`${source.label ?? source.url}: ${message}`);
      await db.update(t.sharepointSource).set({ lastError: message.slice(0, 500) }).where(eq(t.sharepointSource.id, source.id));
    }
  }
  return outcome;
}

/** A registered document as a grid — for loading a budget from it. */
export async function documentGrid(db: Database, documentId: string): Promise<{ name: string; grid: string[][]; purpose: string }> {
  const [row] = await db
    .select({ doc: t.sharepointDocument, purpose: t.sharepointSource.purpose })
    .from(t.sharepointDocument)
    .innerJoin(t.sharepointSource, eq(t.sharepointSource.id, t.sharepointDocument.sourceId))
    .where(eq(t.sharepointDocument.id, documentId))
    .limit(1);
  if (!row) throw new Error('That SharePoint document is not registered here.');
  if (!/\.(xlsx|csv)$/i.test(row.doc.name)) throw new Error(`${row.doc.name} is not a spreadsheet.`);
  const connection = await sharePointConnection(db);
  if (!connection) throw new Error('SharePoint is not connected.');
  const bytes = await downloadItem(connection.connectedAccountId, row.doc.driveId, row.doc.itemId);
  return { name: row.doc.name, grid: readSpreadsheet(bytes, row.doc.name), purpose: row.purpose };
}
