/**
 * What the overnight refresh does next.
 *
 * One firing has about forty seconds, which covers a quarter of the sources. So
 * the refresh fires several times a night and each firing asks this for the
 * order: what was cut off part way, then whatever is furthest behind, then the
 * long pulls. A source already refreshed tonight is left out, so every firing
 * does new work and all of them are current by morning.
 */

/** Longer than the whole night's firings, shorter than a day. */
export const FRESH_FOR_MS = 7 * 60 * 60 * 1000;

/**
 * An unfinished pull with this many slices behind it is a long one — every
 * HubSpot contact, ninety slices — and waits until the rest is current. Put
 * first, it took most of every firing for weeks while QuickBooks went stale.
 */
export const LONG_PULL_SLICES = 5;

export interface LatestRun {
  id: string;
  status: string;
  startedAt: Date | null;
  slices: number;
}

export function refreshOrder<S extends { source: string; entity: string }>(
  steps: S[],
  latest: ReadonlyMap<string, LatestRun>,
  now: Date = new Date(),
): Array<S & { resumeRunId: string | null }> {
  // Sorting is stable, so sources never loaded keep the plan's own order:
  // reference data before the facts that read it.
  return steps
    .map((step) => {
      const run = latest.get(`${step.source}:${step.entity}`);
      const resuming = run?.status === 'RUNNING';
      const started = run?.startedAt?.getTime() ?? 0;
      return {
        step: { ...step, resumeRunId: resuming ? run!.id : null },
        fresh: !resuming && now.getTime() - started < FRESH_FOR_MS,
        group: resuming ? (run!.slices >= LONG_PULL_SLICES ? 2 : 0) : 1,
        started,
      };
    })
    .filter((row) => !row.fresh)
    .sort((a, b) => a.group - b.group || a.started - b.started)
    .map((row) => row.step);
}
