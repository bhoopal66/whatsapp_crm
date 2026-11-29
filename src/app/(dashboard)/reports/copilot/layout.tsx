import type { ReactNode } from 'react';

import { AdminOnlyLayout } from '@/components/auth/admin-only-layout';

// The Copilot reads the whole workspace through an account-wide API key:
// owners and admins only. The guard runs on the server; the /api/copilot
// routes refuse anyone else as well (requireRole('admin')).
export default function Layout({ children }: { children: ReactNode }) {
  return <AdminOnlyLayout>{children}</AdminOnlyLayout>;
}
