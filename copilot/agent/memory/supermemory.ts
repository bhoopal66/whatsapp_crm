import supermemory from '@supermemory/eve';
import { defineMemory } from 'eve/memory';
import { byPrincipal } from 'eve/memory/scope';

import { captureEnabled } from '../lib/config.ts';

/**
 * Durable memory per staff member, per workspace. The principal is
 * eve's "<issuer>:<subject>" of the app-signed token, the subject being
 * "<workspace id>:<user id>" (channels/eve.ts), so `byPrincipal` keeps every person's memory, in
 * every workspace, apart; the model can never choose or change it.
 *
 * Recall and the deliberate `remember` tool are on. Automatic capture
 * of whole conversations is OFF unless COPILOT_MEMORY_CAPTURE=true:
 * tool results carry customers' names, numbers and messages, which must
 * not be copied into an outside memory store by default (docs/copilot.md,
 * "Privacy").
 */
export default defineMemory({
  namespace: 'taamul-connect-copilot-v1',
  description:
    "Recall and manage durable context for the current staff member: their working preferences, decisions, and lessons learned about banks, products and processes. Never customers' personal details.",
  provider: supermemory({
    apiKey: () => process.env.SUPERMEMORY_API_KEY!,
    capture: { enabled: captureEnabled(process.env) },
  }),
  scope: byPrincipal,
});
