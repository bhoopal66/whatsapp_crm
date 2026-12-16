import type { AccountNumber, NumberWriter } from '@/hooks/use-whatsapp-numbers';
import {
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
