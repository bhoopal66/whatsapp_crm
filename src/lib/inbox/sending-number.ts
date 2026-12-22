import type { NumberWriter } from '@/hooks/use-whatsapp-numbers';
import {
  isLinkedDeviceNumber,
  usableNumbers,
} from '@/lib/whatsapp/channel-management';
import { sharedStart, type NumberLoads } from '@/lib/whatsapp/spread';
import {
  isNumberDown,
  standInFor,
  type StandInNumber,
} from '@/lib/whatsapp/stand-in';

/**
 * The number a reply typed in the inbox will go out on, as far as the
 * browser can tell. It is used to warn the agent before they write a
 * reply that cannot be delivered.
 *
 * This mirrors `resolveSendChannel` for the `inbox` surface
 * (lib/whatsapp/channels.ts):
 *
 *   1. a person's pin on the chat (`send_channel_id`, migration 061);
 *   2. the chat's own number (`channel_id`, or `lastSentFrom` for a
 *      chat without one). Inbound moves it to the number the customer
 *      last wrote to, which is the number the server's
 *      follow-the-customer rule picks;
 *   3. the account's fallback, like `primaryChannel`: the default
 *      number, then a Whapi one, then any linked device (OpenWA), then
 *      the oldest. While the phones share new chats (`start.loads`,
 *      spread.ts), the one whose turn it is of those the writer may use;
 *      while that one is disconnected, the number standing in for it
 *      (stand-in.ts). Steps 1 and 2 are never replaced: the person is
 *      asked.
 *
 * Step 3 is a guess. The server's real answer there also weighs the
 * inbox route, which the browser does not load for this. It only matters
 * for a chat that has never had a number. A pin or chat number that no longer exists falls through,
 * as it does server-side.
 */
export function predictSendingNumber<
  T extends StandInNumber & { is_primary: boolean },
>(
  numbers: readonly T[],
  conversation: {
    channel_id?: string | null;
    send_channel_id?: string | null;
  },
  start?: { writer: NumberWriter; loads: NumberLoads | null }
): T | null {
  if (numbers.length === 0) return null;
  const byId = (id: string | null | undefined) =>
    id ? numbers.find((n) => n.id === id) : undefined;
  const own =
    byId(conversation.send_channel_id) ?? byId(conversation.channel_id);
  if (own) return own;
  const fallback =
    numbers.find((n) => n.is_primary) ??
    numbers.find((n) => n.provider === 'whapi') ??
    numbers.find((n) => isLinkedDeviceNumber(n.provider)) ??
    numbers[0];
  const first = start
    ? sharedStart(fallback, numbersOf(start.writer, numbers), start.loads)
    : fallback;
  return isNumberDown(first) ? (standInFor(first, numbers) ?? first) : first;
}

/** The numbers a writer may use; all of them until the allocations load. */
function numbersOf<T extends StandInNumber>(
  { allocations, userId, isAdmin }: NumberWriter,
  numbers: readonly T[]
): readonly T[] {
  return allocations
    ? usableNumbers(numbers, allocations, userId, isAdmin)
    : numbers;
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
