// Which number the contact screens' two send actions will go out on,
// predicted for the caption under the buttons and the message dialog.
// The send route decides; this only says what it will most likely do.

import {
  predictNumber,
  type AccountNumber,
  type NumberWriter,
} from '@/hooks/use-whatsapp-numbers';
import {
  isLinkedDeviceNumber,
  usableNumbers,
} from '@/lib/whatsapp/channel-management';
import { sharedStart, type NumberLoads } from '@/lib/whatsapp/spread';
import { phoneToStartFrom } from '@/lib/whatsapp/stand-in';

import type { ContactThread } from './contact-thread';

export interface SendChannelPrediction {
  /**
   * A plain message: sent with `provider: 'whapi'` or `'openwa'`, which
   * the server reads as "a phone number" (free-form at any time; the Meta
   * number is not).
   */
  messageChannel: AccountNumber | null;
  /** An approved template: sent with `provider: 'meta'`. */
  templateChannel: AccountNumber | null;
}

/**
 * Mirrors resolveSendTarget: a person's pin on the chat wins when it is
 * the kind of number the button asks for, or when that kind is not
 * connected at all. Then, for a plain message, the chat's own phone
 * number, else the one a new chat of this person starts from
 * (`phoneToStartFrom`; while the phones share new chats, `loads`, the one
 * whose turn it is); for a template, the Meta number. With neither, the
 * account's primary number (else the first).
 */
export function predictSendChannels(
  list: readonly AccountNumber[],
  thread: Pick<ContactThread, 'pin' | 'home'>,
  { userId, isAdmin, allocations }: NumberWriter,
  loads: NumberLoads | null
): SendChannelPrediction {
  const numbers = [...list];
  const fallback = numbers.find((c) => c.is_primary) ?? numbers[0] ?? null;
  const pinned = thread.pin
    ? numbers.find((c) => c.id === thread.pin)
    : undefined;
  const mine = (allocations ?? [])
    .filter((a) => a.user_id === userId)
    .map((a) => a.config_id);
  const isPhone = (c: AccountNumber) =>
    !c.is_personal && isLinkedDeviceNumber(c.provider);

  const phone = () => {
    const own = numbers.find((c) => c.id === thread.home && isPhone(c));
    if (own) return own;
    const usable = allocations
      ? usableNumbers(numbers, allocations, userId, isAdmin)
      : numbers;
    const start = phoneToStartFrom(
      numbers,
      'whapi',
      mine,
      allocations && new Set(usable.map((c) => c.id))
    );
    return start && sharedStart(start, usable, loads);
  };
  const meta = () => predictNumber(numbers, 'meta', [thread.home, ...mine]);
  const pick = (
    isKind: (c: AccountNumber) => boolean,
    start: () => AccountNumber | null
  ) =>
    (pinned && (isKind(pinned) || !numbers.some(isKind)) ? pinned : start()) ??
    fallback;
  return {
    messageChannel: pick(isPhone, phone),
    templateChannel: pick((c) => c.provider === 'meta', meta),
  };
}
