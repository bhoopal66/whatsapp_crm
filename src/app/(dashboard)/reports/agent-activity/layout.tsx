import type { ReactNode } from 'react';

import { AdminOnlyLayout } from '@/components/auth/admin-only-layout';

// Agent activity covers every Assistant action in the workspace: owners
// and admins only. The guard runs on the server; the API route refuses
// anyone else as well (requireRole('admin')).
export default function Layout({ children }: { children: ReactNode }) {
  return <AdminOnlyLayout>{children}</AdminOnlyLayout>;
}
