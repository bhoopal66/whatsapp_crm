/**
 * Server-only. What follows a message that is new on a submission group's page,
 * whichever number reported it: the hosting one, or a staff member's while that
 * one is down (own-phones.ts). The case's SLA, the customer's documents folder
 * (178), the case intake (183) and the second brain.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { recordGroupCustomerText } from '@/lib/brain/sink';
import { caseIntakeQueueFor, caseSlaInboundHook } from '@/lib/cases/server';
import { groupDocumentFiler } from '@/lib/customer-docs/group-documents';
import type { WhatsAppChannel } from '@/lib/whatsapp/channels';

import type {
  CaseSlaHook,
  GroupCustomerDocument,
  GroupCustomerText,
} from './inbound';

export interface SubmissionInboundHooks {
  hooks: {
    caseSla: CaseSlaHook;
    customerDocument: (doc: GroupCustomerDocument) => void;
    customerText: (msg: GroupCustomerText) => Promise<void>;
  };
  /**
   * The hooks collect; this, after the messages, files the documents and then
   * does the intake, which reads what the filer wrote. Never throws. Only a
   * newly recorded message was collected, so a retry files nothing twice.
   */
  run: () => Promise<void>;
}

export function submissionInboundHooks(
  admin: SupabaseClient,
  opts: {
    /** The number to fetch a file from that has no copy of ours yet. */
    channel: () => WhatsAppChannel;
    /** The intake may ask the customer something in the group. */
    intake: boolean;
  }
): SubmissionInboundHooks {
  const filer = groupDocumentFiler({ admin, channel: opts.channel });
  const intake = opts.intake ? caseIntakeQueueFor(admin) : null;
  return {
    hooks: {
      caseSla: caseSlaInboundHook(admin),
      customerDocument: (doc) => {
        filer.hook(doc);
        intake?.document(doc);
      },
      customerText: async (msg) => {
        intake?.text(msg);
        await recordGroupCustomerText(msg);
      },
    },
    run: async () => {
      await filer.run();
      await intake?.run();
    },
  };
}
