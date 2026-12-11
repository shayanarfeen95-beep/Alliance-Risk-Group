'use client';

/**
 * Admin → SharePoint: connect Microsoft 365, register the exact files and
 * folders the dashboard may read, read them, and see what was read.
 */
import { useActionState } from 'react';
import { useFormStatus } from 'react-dom';
import { ExternalLink, FileSpreadsheet, FileText, FolderOpen, RefreshCw } from 'lucide-react';
import { Card, CardHeader } from '@/components/ui/primitives';
import {
  addSharePointSourceAction,
  readSharePointAction,
  removeSharePointSourceAction,
} from '@/app/(app)/admin/sharepoint-actions';

export interface SharePointSourceRow {
  id: string;
  url: string;
  label: string | null;
  purpose: string;
  kind: string | null;
  name: string | null;
  lastReadAt: string | null;
  lastError: string | null;
  documents: Array<{ id: string; name: string; path: string | null; summary: string | null; modifiedAt: string | null; changed: boolean; webUrl: string | null }>;
}

const PURPOSE_LABEL: Record<string, string> = {
  budget: 'Annual budget',
  forecast: 'Forecast',
  tenx: '10X plan',
  reference: 'Reference',
};

export function SharePointPanel({
  connected,
  accountLabel,
  composioReady,
  sources,
  canEdit,
}: {
  connected: boolean;
  accountLabel: string | null;
  composioReady: boolean;
  sources: SharePointSourceRow[];
  canEdit: boolean;
}) {
  const [addState, add] = useActionState(addSharePointSourceAction, null);
  const [readState, read] = useActionState(readSharePointAction, null);
  const [removeState, remove] = useActionState(removeSharePointSourceAction, null);

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader
          title="SharePoint"
          subtitle="The budget, forecast and 10X plan files — read only from the links registered here, never the rest of SharePoint"
        />
        <div className="mb-3 rounded-[8px] p-3 text-[12px] leading-relaxed" style={{ background: 'var(--surface-2)' }}>
          <p className="font-semibold">No Microsoft login needed — share a link</p>
          <ol className="mt-1 list-decimal space-y-0.5 pl-5 text-[11.5px] text-[var(--text-secondary)]">
            <li>In SharePoint, open the file (the 2027 budget, the 10X plan…) and press <strong>Share</strong>.</li>
            <li>
              Choose <strong>Anyone with the link</strong> and <strong>Can view</strong>, then <strong>Copy link</strong>.
            </li>
            <li>Paste it below, give it a label and say what it is, then press <strong>Read SharePoint now</strong>.</li>
          </ol>
          <p className="mt-1 text-[11px] text-[var(--text-muted)]">
            The dashboard opens that one file as a guest — it has no account, cannot see anything else, and cannot change
            the file. Remove the link here, or stop sharing it in SharePoint, and it can no longer be read. Folders, and
            files shared only inside the organisation, need the Microsoft 365 sign-in instead.
          </p>
        </div>
        <div className="grid gap-4 lg:grid-cols-[1fr_1.2fr]">
          <div className="space-y-2 text-[12px]">
            <p>
              <span className="font-semibold">Microsoft 365: </span>
              {connected ? (
                <span style={{ color: 'var(--status-good)' }}>Connected{accountLabel ? ` · ${accountLabel}` : ''}</span>
              ) : (
                <span className="text-[var(--text-secondary)]">Not signed in — shared links are read without it</span>
              )}
            </p>
            {!connected && canEdit ? (
              composioReady ? (
                <a
                  href="/api/connect/sharepoint/start"
                  className="inline-flex items-center gap-1.5 rounded-[6px] border px-3 py-1.5 text-[12px] font-medium"
                  style={{ borderColor: 'var(--border-strong)' }}
                  title="Only needed for folders, or for files shared only inside the organisation"
                >
                  Optional: sign in with Microsoft 365
                </a>
              ) : (
                <p className="text-[11.5px] text-[var(--text-muted)]">The connection service is not configured on this deployment.</p>
              )
            ) : null}
            <p className="text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
              Read-only either way. The dashboard opens nothing it was not given a link to. Files are re-read every morning
              and when you press Read now; a file changed since it was last read is flagged here and to the assistant.
            </p>
            <form action={read}>
              <ReadButton disabled={sources.length === 0} />
            </form>
            {readState?.error ? <p className="text-[11.5px]" style={{ color: 'var(--status-critical)' }}>{readState.error}</p> : null}
            {readState?.ok ? <p className="text-[11.5px]" style={{ color: 'var(--status-good)' }}>{readState.ok}</p> : null}
          </div>

          <form action={add} className="flex flex-col gap-2 rounded-[8px] border p-3" style={{ borderColor: 'var(--border)' }}>
            <p className="text-[11.5px] font-semibold">Register a file or folder</p>
            <input
              name="url"
              required
              disabled={!canEdit}
              placeholder="https://…sharepoint.com/:x:/s/Finance/… — an “Anyone with the link” file link"
              className="h-8 rounded-[6px] border px-2 text-[12px]"
              style={{ borderColor: 'var(--border-strong)', background: 'var(--surface-1)' }}
            />
            <div className="flex flex-wrap gap-2">
              <input
                name="label"
                disabled={!canEdit}
                placeholder="Label, e.g. 2027 budget"
                className="h-8 flex-1 rounded-[6px] border px-2 text-[12px]"
                style={{ borderColor: 'var(--border-strong)', background: 'var(--surface-1)' }}
              />
              <select
                name="purpose"
                disabled={!canEdit}
                defaultValue="budget"
                className="h-8 rounded-[6px] border px-2 text-[12px]"
                style={{ borderColor: 'var(--border-strong)', background: 'var(--surface-1)' }}
              >
                {Object.entries(PURPOSE_LABEL).map(([id, label]) => (
                  <option key={id} value={id}>{label}</option>
                ))}
              </select>
              <Submit label="Register" disabled={!canEdit} />
            </div>
            {addState?.error ? <p className="text-[11.5px]" style={{ color: 'var(--status-critical)' }}>{addState.error}</p> : null}
            {addState?.ok ? <p className="text-[11.5px]" style={{ color: 'var(--status-good)' }}>{addState.ok}</p> : null}
          </form>
        </div>
      </Card>

      <Card>
        <CardHeader title="Registered links" subtitle="What the dashboard and the assistant can read" />
        {removeState?.ok ? <p className="mb-2 text-[11.5px]" style={{ color: 'var(--status-good)' }}>{removeState.ok}</p> : null}
        {sources.length === 0 ? (
          <p className="text-[12px] text-[var(--text-muted)]">
            None yet. Once Westport shares the budget and 10X plan files, paste their links above.
          </p>
        ) : (
          <ul className="space-y-3">
            {sources.map((source) => (
              <li key={source.id} className="rounded-[8px] border p-3" style={{ borderColor: 'var(--border)' }}>
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <p className="flex items-center gap-1.5 text-[12.5px] font-semibold">
                      {source.kind === 'folder' ? <FolderOpen size={14} aria-hidden /> : <FileSpreadsheet size={14} aria-hidden />}
                      {source.label ?? source.name ?? 'Not read yet'}
                      <span className="rounded-full px-2 py-0.5 text-[10px] font-medium" style={{ background: 'var(--surface-2)' }}>
                        {PURPOSE_LABEL[source.purpose] ?? source.purpose}
                      </span>
                    </p>
                    <p className="mt-0.5 max-w-[640px] truncate text-[10.5px] text-[var(--text-muted)]" title={source.url}>{source.url}</p>
                    <p className="text-[10.5px] text-[var(--text-muted)]">
                      {source.lastReadAt ? `Last read ${new Date(source.lastReadAt).toLocaleString('en-US')}` : 'Not read yet'}
                    </p>
                    {source.lastError ? (
                      <p className="text-[11px]" style={{ color: 'var(--status-critical)' }}>Problem: {source.lastError}</p>
                    ) : null}
                  </div>
                  {canEdit ? (
                    <form action={remove}>
                      <input type="hidden" name="id" value={source.id} />
                      <Submit label="Remove" subtle />
                    </form>
                  ) : null}
                </div>
                {source.documents.length ? (
                  <ul className="mt-2 space-y-1 border-t pt-2" style={{ borderColor: 'var(--border)' }}>
                    {source.documents.map((doc) => (
                      <li key={doc.id} className="flex flex-wrap items-center gap-x-2 text-[11.5px]">
                        <FileText size={12} aria-hidden className="text-[var(--text-muted)]" />
                        <span className="font-medium">{doc.name}</span>
                        {doc.path ? <span className="text-[var(--text-muted)]">{doc.path}</span> : null}
                        {doc.changed ? (
                          <span className="rounded-full px-1.5 text-[10px] font-medium" style={{ background: 'var(--status-serious-wash, var(--surface-2))', color: 'var(--status-serious)' }}>
                            changed
                          </span>
                        ) : null}
                        <span className="text-[var(--text-secondary)]">{doc.summary}</span>
                        {doc.modifiedAt ? <span className="text-[var(--text-muted)]">· modified {doc.modifiedAt.slice(0, 10)}</span> : null}
                        {doc.webUrl ? (
                          <a href={doc.webUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-0.5 underline">
                            open <ExternalLink size={10} aria-hidden />
                          </a>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </li>
            ))}
          </ul>
        )}
        <p className="mt-3 text-[11px] text-[var(--text-muted)]">
          In the assistant, the SharePoint tab asks about these files in the same chat as everything else — e.g. “compare
          the 2027 budget file with this year’s actuals”. Loading a file as the budget is shown for confirmation first,
          then goes through the same loader and audit trail as Admin → Budget upload.
        </p>
      </Card>
    </div>
  );
}

function ReadButton({ disabled }: { disabled?: boolean }) {
  const { pending } = useFormStatus();
  return (
    <button
      type="submit"
      disabled={pending || disabled}
      className="inline-flex items-center gap-1.5 rounded-[6px] border px-3 py-1.5 text-[12px] font-medium disabled:opacity-40"
      style={{ borderColor: 'var(--border-strong)' }}
    >
      <RefreshCw size={12} aria-hidden className={pending ? 'animate-spin' : ''} /> {pending ? 'Reading…' : 'Read SharePoint now'}
    </button>
  );
}

function Submit({ label, subtle, disabled }: { label: string; subtle?: boolean; disabled?: boolean }) {
  const { pending } = useFormStatus();
  return (
    <button
      type="submit"
      disabled={pending || disabled}
      className="h-8 rounded-[6px] border px-3 text-[12px] font-medium disabled:opacity-40"
      style={{
        borderColor: subtle ? 'var(--border)' : 'var(--text-primary)',
        background: subtle ? 'transparent' : 'var(--text-primary)',
        color: subtle ? 'var(--text-secondary)' : 'var(--text-inverse)',
      }}
    >
      {pending ? '…' : label}
    </button>
  );
}
