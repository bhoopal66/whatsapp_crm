import type { ReactNode } from 'react';

import { AdminOnlyLayout } from '@/components/auth/admin-only-layout';

// The Submissions report covers every case of the workspace: owners and
// admins only. The guard runs on the server, so a typed URL gets the
// same answer as a hidden link; the API route and submission_dashboard
// (migration 445) refuse anyone else as well.
export default function Layout({ children }: { children: ReactNode }) {
  return <AdminOnlyLayout>{children}</AdminOnlyLayout>;
}
