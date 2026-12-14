import type { ReactNode } from 'react';

import {
  AgentOnlyLayout,
  SalesOnlyLayout,
} from '@/components/auth/admin-only-layout';

// Agent work (428): proposals an agent made for a person to approve.
// Agent and up: a viewer or a bank guest is sent away on the server,
// whatever the sidebar shows. A sales area, as cases: a restricted
// department (192) is sent away too, and its three routes refuse it.
// Which proposals come back is RLS's call (agent_proposals_select); the
// Team tab's route needs a team leader.
export default function Layout({ children }: { children: ReactNode }) {
  return (
    <AgentOnlyLayout>
      <SalesOnlyLayout>{children}</SalesOnlyLayout>
    </AgentOnlyLayout>
  );
}
