import type { ReactNode } from 'react';

import { AdminOnlyLayout } from '@/components/auth/admin-only-layout';

// The call analysis trial (migration 448) opens customers' calls and
// spends the workspace's Together credit: owners and admins only. The
// guard runs on the server, so a typed URL gets the same answer as a
// hidden link; every /api/call-trial route refuses anyone else as well.
export default function Layout({ children }: { children: ReactNode }) {
  return <AdminOnlyLayout>{children}</AdminOnlyLayout>;
}
