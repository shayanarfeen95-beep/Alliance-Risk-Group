/**
 * Whether the database refused because the Neon plan's allowance is spent.
 *
 * Neon answers with HTTP 402, or Postgres code 53000, and "exceeded the quota"
 * — on the driver's error itself or on the cause it wraps, depending on which
 * driver threw.
 */
export function isQuotaRefusal(error: unknown): boolean {
  for (let current = error, depth = 0; current && depth < 4; depth += 1) {
    const text = current instanceof Error ? current.message : String(current);
    if (/exceeded the (compute time |data transfer )?quota|HTTP status 402/i.test(text)) return true;
    current = current instanceof Error ? (current as Error & { cause?: unknown }).cause : undefined;
  }
  return false;
}
