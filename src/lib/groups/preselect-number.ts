import {
  predictNumber,
  type AccountNumber,
} from '@/hooks/use-whatsapp-numbers';
import { nextGroupHost, type NumberLoads } from '@/lib/whatsapp/spread';
import { isNumberDown } from '@/lib/whatsapp/stand-in';

/**
 * The number New WhatsApp group starts on: while the phones share new work
 * (`loads`), the one whose turn it is to make a group, else the one a new chat
 * would start from (`predictNumber`), a connected one before a disconnected
 * one, then a Whapi one before an OpenWA one.
 */
export function preselectGroupNumber(
  options: AccountNumber[],
  myIds: readonly string[],
  loads: NumberLoads | null
): AccountNumber | null {
  const turn = nextGroupHost(options, loads, new Date());
  if (turn) return turn;

  const connected = options.filter((n) => !isNumberDown(n));
  for (const numbers of [connected, options]) {
    const found =
      predictNumber(numbers, 'whapi', myIds) ??
      predictNumber(numbers, 'openwa', myIds);
    if (found) return found;
  }
  return null;
}
