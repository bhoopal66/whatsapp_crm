import type { ReactNode } from 'react';

import { AgentOnlyLayout } from '@/components/auth/admin-only-layout';

// Agent work (428): proposals an agent made for a person to approve.
// Agent and up: a viewer or a bank guest is sent away on the server,
// whatever the sidebar shows. Which proposals come back is RLS's call
// (agent_proposals_select); the Team tab's route needs a team leader.
export default function Layout({ children }: { children: ReactNode }) {
  return <AgentOnlyLayout>{children}</AgentOnlyLayout>;
}
