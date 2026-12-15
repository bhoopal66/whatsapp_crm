import type { ReactNode } from 'react';

import { SalesOnlyLayout } from '@/components/auth/admin-only-layout';

// Case questions (429) are every staff member's, as their sidebar row,
// except a restricted department (192): its three routes refuse one
// (`assertSalesAccess`), so the screen could only show an error. Sent to
// their own inbox on the server, whatever the sidebar shows.
export default function Layout({ children }: { children: ReactNode }) {
  return <SalesOnlyLayout>{children}</SalesOnlyLayout>;
}
