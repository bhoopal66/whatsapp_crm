import type { AccountNumber, NumberWriter } from '@/hooks/use-whatsapp-numbers';
import { canSendMessages, type AccountRole } from '@/lib/auth/roles';
import {
  channelDisplayName,
  isLinkedDeviceNumber,
  usableNumbers,
} from '@/lib/whatsapp/channel-management';
import { inStandInOrder, isNumberDown } from '@/lib/whatsapp/stand-in';

/**
 * The numbers to offer when an ongoing chat's own (`downId`) is
 * disconnected, best first: the connected company numbers this person may
 * use, their own before shared ones, the same gateway before the other.
 * Phone numbers only: the Cloud API refuses a plain message until the
 * customer writes to it, and the header's picker has it. Only ever an
 * offer: the CRM never switches an ongoing chat by itself. Nothing until
 * the allocations are loaded.
 */
export function numbersToSwitchTo(
  numbers: readonly AccountNumber[],
  downId: string,
  { userId, isAdmin, allocations }: NumberWriter
): AccountNumber[] {
  if (!allocations) return [];
  const usable = usableNumbers(numbers, allocations, userId, isAdmin).filter(
    (n) =>
      n.id !== downId &&
      !n.is_personal &&
      isLinkedDeviceNumber(n.provider) &&
      !isNumberDown(n)
  );
  return inStandInOrder(
    usable,
    numbers.find((n) => n.id === downId)?.provider ?? 'whapi',
    allocations.filter((a) => a.user_id === userId).map((a) => a.config_id)
  );
}

/**
 * The down number and the chat that `/api/whatsapp/send` named when it
 * refused a send, or null. Only the route's own 502 with `retryable:
 * true` counts: after any other answer the message may have gone out, and
 * sending it again from another number could reach the customer twice.
 */
export function downNumberOf(
  status: number,
  payload: unknown
): { channelId: string; conversationId: string } | null {
  if (status !== 502 || !payload || typeof payload !== 'object') return null;
  const { retryable, down_channel_id, conversation_id } = payload as Record<
    string,
    unknown
  >;
  if (retryable !== true) return null;
  if (typeof down_channel_id !== 'string' || !down_channel_id) return null;
  if (typeof conversation_id !== 'string' || !conversation_id) return null;
  return { channelId: down_channel_id, conversationId: conversation_id };
}

/**
 * Whether this person may be asked to move the chat at all. Not in a
 * personal chat (it stays on its owner's number) and not for a
 * coordinator who sees the chat only through a share (133).
 */
export function maySwitchNumber(p: {
  role: AccountRole | null | undefined;
  isPersonalChat: boolean;
  shareOnly: boolean;
}): boolean {
  return (
    !!p.role && canSendMessages(p.role) && !p.isPersonalChat && !p.shareOnly
  );
}

export interface SwitchOffer {
  /** The disconnected number, as the person knows it. */
  downName: string;
  /** Best first, never empty. */
  numbers: AccountNumber[];
}

/**
 * Whether to ask, and with which numbers; null is today's behaviour.
 * `refused` are the numbers that already refused this same message: their
 * stored status may lag, and they must not be offered a second time.
 */
export function switchOffer(p: {
  allowed: boolean;
  numbers: readonly AccountNumber[] | null;
  downId: string;
  refused?: readonly string[];
  writer: NumberWriter;
}): SwitchOffer | null {
  const down = p.numbers?.find((n) => n.id === p.downId);
  if (!p.allowed || !p.numbers || !down) return null;
  const numbers = numbersToSwitchTo(p.numbers, p.downId, p.writer).filter(
    (n) => !p.refused?.includes(n.id)
  );
  return numbers.length > 0
    ? { downName: channelDisplayName(down), numbers }
    : null;
}
