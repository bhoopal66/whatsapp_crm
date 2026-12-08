// ============================================================
// Broadcast tool — the highest-risk action.
//
// Registered only when BOTH TAAMUL_ENABLE_WRITES and
// TAAMUL_ENABLE_BROADCASTS are set. A single call can message up to
// 1000 people, so on top of the env gate the tool requires an
// explicit `confirm: true` argument — the model must consciously opt
// in, and a client that echoes tool args gives the user a last look.
// Marked destructive so hosts prompt before running it.
// ============================================================

import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { TaamulClient } from '../client.js';
import { errorResult, handle, idArg, jsonResult } from './shared.js';

export function registerBroadcastTools(
  server: McpServer,
  client: TaamulClient
): void {
  server.registerTool(
    'send_broadcast',
    {
      title: 'Send broadcast',
      description:
        'Launch a template broadcast to a list of recipients (up to 1000). This sends a real WhatsApp template message to every recipient — a mass, irreversible action. You MUST set confirm=true, and you should show the full recipient list and template to the user for approval before calling. Contacts who opted out of messages are skipped (left out of accepted); if every recipient with a valid number has opted out, the call fails and nothing is sent. The call usually returns fast; poll get_broadcast for delivery progress. Name reply_assignee_id only when the user picked who handles the replies. If it times out or answers in_progress, wait and call again with exactly the same arguments: that never creates a second campaign. If it answers delivery_unconfirmed, the campaign may exist: ask the user to check the dashboard, and only if it is not there call again with a different name.',
      inputSchema: {
        name: z
          .string()
          .min(1)
          .max(200)
          .describe(
            'A name for this broadcast campaign (for your own reference).'
          ),
        template_name: idArg().describe('Meta-approved template name.'),
        template_language: z
          .string()
          .min(1)
          .max(50)
          .describe('Template language code, e.g. "en_US".'),
        recipients: z
          .array(
            z.object({
              to: z
                .string()
                .min(1)
                .max(32)
                .describe('Recipient phone number in E.164 format.'),
              params: z
                .array(z.string().max(1024))
                .max(100)
                .optional()
                .describe(
                  'Positional template body variables for this recipient.'
                ),
            })
          )
          .min(1)
          .max(1000)
          .describe(
            'Recipients (1–1000). Invalid numbers are dropped and counted as rejected.'
          ),
        flow_id: idArg()
          .optional()
          .describe(
            'Optional id of an active Flow to start for each recipient on their first reply, so the campaign continues as a guided conversation. The id is shown on the flow in the dashboard (Flows → open the flow → the URL).'
          ),
        reply_assignee_id: z
          .string()
          .nullable()
          .optional()
          .describe(
            "Optional user_id (from list_members) of the staff member each recipient's first reply is assigned to, so it lands in their inbox. Omit it, or pass null, to name nobody. Must be an active agent, team leader, admin or owner; anyone else is refused and nothing is sent. A chat an active colleague already holds stays with them. The answer's reply_assignee_id says who was set (null: nobody, and the replies follow the usual assignment rules)."
          ),
        confirm: z
          .boolean()
          .describe(
            'Must be true to actually send. A safety gate against accidental mass sends.'
          ),
      },
      annotations: {
        title: 'Send broadcast',
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: true,
      },
    },
    handle(async ({ confirm, ...body }) => {
      if (confirm !== true) {
        return errorResult(
          'Refusing to send: confirm must be true. This launches a mass broadcast to ' +
            `${body.recipients.length} recipient(s). Confirm the recipient list and template ` +
            'with the user, then call again with confirm=true.'
        );
      }
      return jsonResult(await client.sendBroadcast(body));
    })
  );
}
