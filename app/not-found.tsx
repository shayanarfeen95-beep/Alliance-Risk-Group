import Link from 'next/link';

export const metadata = { title: 'Page not found' };

export default function NotFound() {
  return (
    <main style={{ maxWidth: 520, margin: '64px auto', padding: '0 24px' }}>
      <h1 style={{ fontSize: 20, fontWeight: 600 }}>There is no page here</h1>
      <p style={{ marginTop: 8, fontSize: 14, lineHeight: 1.6, color: 'var(--text-secondary)' }}>
        The link may be old, or the dashboard it pointed to may have been deleted.
      </p>
      <p style={{ marginTop: 20, fontSize: 13 }}>
        <Link href="/" style={{ textDecoration: 'underline', textUnderlineOffset: 3 }}>Go to your first dashboard</Link>
      </p>
    </main>
  );
}
