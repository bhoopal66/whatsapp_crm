import type { ReactNode } from 'react';

import { StaffOnlyLayout } from '@/components/auth/admin-only-layout';

// The meeting note taker (migration 342) is every staff member's. A bank
// guest is sent away on the server; RLS decides which sessions each
// person reads (their own; owners/admins every one of the workspace).
export default function Layout({ children }: { children: ReactNode }) {
  return <StaffOnlyLayout>{children}</StaffOnlyLayout>;
}
