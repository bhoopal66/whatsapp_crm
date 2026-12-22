import type { NewChatStart, NumberWriter } from '@/hooks/use-whatsapp-numbers';
import { isLinkedDeviceNumber } from '@/lib/whatsapp/channel-management';
import { accessTo, newChatNumber } from '@/lib/whatsapp/spread';
import type { StandInNumber } from '@/lib/whatsapp/stand-in';

/**
 * The number a reply typed in the inbox will go out on, as far as the
 * browser can tell. It is used to warn the agent before they write a
 * reply that cannot be delivered.
 *
 * This mirrors `resolveSendChannel` for the `inbox` surface
 * (lib/whatsapp/channels.ts):
 *
 *   1. a person's pin on the chat (`send_channel_id`, migration 061);
 *   2. the chat's own number (`channel_id`). Inbound moves it to the
 *      number the customer last wrote to, which is the number the
 *      server's follow-the-customer rule picks. When that number was
 *      removed (`wrote_on`: the gateway it was on), another on its
 *      gateway; in a chat the customer never wrote in, the number our
 *      last message went out from (`last_sent_id`, `lastSentFrom`);
 *   3. for a chat that has never had one, the number a new chat of this
 *      person starts from (`newChatNumber`), going by the sending rules
 *      or else the account's fallback, like `primaryChannel`: the default
 *      number, then a Whapi one, then any linked device (OpenWA), then the
 *      oldest. Steps 1 and 2 are never replaced: the person is asked.
 *
 * A pin or chat number that no longer exists falls through, as it does
 * server-side.
 */
export function predictSendingNumber<
  T extends StandInNumber & { is_primary: boolean },
>(
  numbers: readonly T[],
  conversation: {
    channel_id?: string | null;
    send_channel_id?: string | null;
    last_sent_id?: string | null;
    wrote_on?: string | null;
  },
  start?: NewChatStart & { writer: NumberWriter }
): T | null {
  if (numbers.length === 0) return null;
  const byId = (id: string | null | undefined) =>
    id ? numbers.find((n) => n.id === id) : undefined;
  const company = numbers.filter((n) => !n.is_personal);
  const sent = byId(conversation.last_sent_id);
  const sameGateway = company.filter(
    (n) => n.provider === conversation.wrote_on
  );
  const own =
    byId(conversation.send_channel_id) ??
    byId(conversation.channel_id) ??
    (conversation.wrote_on
      ? // `pickByProvider` on the server.
        (sameGateway.find((n) => n === sent) ??
        sameGateway.find((n) => n.is_primary) ??
        sameGateway[0])
      : sent);
  if (own) return own;
  const rule = company.find((n) => n.id === start?.ruleId);
  const fallback =
    company.find((n) => n.is_primary) ??
    company.find((n) => n.provider === 'whapi') ??
    company.find((n) => isLinkedDeviceNumber(n.provider)) ??
    numbers[0];
  return newChatNumber(
    company,
    rule ?? fallback,
    start ? accessOf(start.writer, company) : null,
    rule ? null : (start?.loads ?? null)
  );
}

/** Which numbers a writer may use: every one until the allocations load. */
export function accessOf<T extends StandInNumber>(
  { allocations, userId, isAdmin }: NumberWriter,
  numbers: readonly T[]
) {
  return accessTo(numbers, allocations ?? [], userId, isAdmin || !allocations);
}

/**
 * The number this chat's last message went out from (`messages` oldest
 * first). A company chat without a `channel_id` is on it: `withLastSent`
 * in lib/whatsapp/channels.ts, change both. The rows carry the column,
 * though `Message` does not list it.
 */
export function lastSentFrom(
  messages: ReadonlyArray<{
    conversation_id: string;
    sender_type: string;
    status: string;
    channel_id?: string | null;
  }>,
  conversationId: string | null | undefined
): string | null {
  return (
    messages.findLast(
      (m) =>
        m.conversation_id === conversationId &&
        m.sender_type !== 'customer' &&
        m.status !== 'failed' &&
        m.channel_id
    )?.channel_id ?? null
  );
}
