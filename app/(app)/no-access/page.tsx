import type { Metadata } from 'next';
import { Card } from '@/components/ui/primitives';

export const metadata: Metadata = { title: 'No dashboards yet' };

/** Where a person with no dashboards assigned lands, instead of an error. */
export default function NoAccessPage() {
  return (
    <Card>
      <h1 className="text-[16px] font-semibold">No dashboards assigned yet</h1>
      <p className="mt-2 max-w-xl text-[12.5px] leading-relaxed text-[var(--text-secondary)]">
        Your account is set up, but no dashboards have been given to it. Ask an administrator to choose your
        dashboards in Admin → People &amp; access.
      </p>
    </Card>
  );
}
