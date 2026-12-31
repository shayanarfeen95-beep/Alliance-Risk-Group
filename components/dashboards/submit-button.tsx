'use client';

import { useFormStatus } from 'react-dom';

/**
 * A form button that answers the first press and ignores the rest.
 *
 * Without it "Create" gave no sign it had been pressed while the new page
 * loaded, and pressing it again made another dashboard: seven empty ones in
 * nine seconds, December 2026.
 */
export function SubmitButton({
  children,
  busy,
  className,
  style,
}: {
  children: React.ReactNode;
  busy: string;
  className?: string;
  style?: React.CSSProperties;
}) {
  const { pending } = useFormStatus();
  return (
    <button
      type="submit"
      disabled={pending}
      aria-busy={pending}
      className={className}
      style={{ ...style, ...(pending ? { opacity: 0.6, cursor: 'progress' } : {}) }}
    >
      {pending ? busy : children}
    </button>
  );
}
