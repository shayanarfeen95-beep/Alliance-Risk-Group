/**
 * What a page shows when it could not be drawn.
 *
 * There was no such screen: a page that failed showed the browser "This page
 * couldn't load" with nothing to do about it. The cause is deliberately not
 * guessed at here — production hides it from the browser — but the sign-in page
 * can say when the database itself is the problem, so it is one click away.
 */
export function Problem({ onRetry, reference }: { onRetry: () => void; reference?: string }) {
  const button = {
    display: 'inline-flex',
    alignItems: 'center',
    height: 36,
    padding: '0 14px',
    borderRadius: 6,
    fontSize: 13,
    fontWeight: 600,
    cursor: 'pointer',
    textDecoration: 'none',
  } as const;
  return (
    <div role="alert" style={{ maxWidth: 520, margin: '64px auto', padding: '0 24px' }}>
      <h1 style={{ fontSize: 20, fontWeight: 600 }}>This page could not be loaded</h1>
      <p style={{ marginTop: 8, fontSize: 14, lineHeight: 1.6, color: 'var(--text-secondary)' }}>
        The figures behind it could not be read just now. Nothing has been changed or lost. Try again; if it keeps
        happening, check the system status.
      </p>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 20 }}>
        <button
          type="button"
          onClick={onRetry}
          style={{ ...button, border: '1px solid var(--text-primary)', background: 'var(--text-primary)', color: 'var(--text-inverse)' }}
        >
          Try again
        </button>
        {/* A full page load on purpose: it checks the session and the database afresh. */}
        <a href="/login" style={{ ...button, border: '1px solid var(--border-strong)', color: 'var(--text-primary)' }}>
          Check system status
        </a>
      </div>
      {reference ? (
        <p style={{ marginTop: 20, fontSize: 12, color: 'var(--text-muted)' }}>Reference for support: {reference}</p>
      ) : null}
    </div>
  );
}
