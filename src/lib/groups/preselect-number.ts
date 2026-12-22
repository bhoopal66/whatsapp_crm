import {
  predictNumber,
  type AccountNumber,
} from '@/hooks/use-whatsapp-numbers';
import { nextGroupHost, type NumberLoads } from '@/lib/whatsapp/spread';
import { isNumberDown } from '@/lib/whatsapp/stand-in';

/**
 * The number New WhatsApp group starts on: while the phones share new work
 * (`loads`), the Whapi one whose turn it is, else the one a new chat would
 * start from (`predictNumber`), a connected one before a disconnected one.
 * Whapi first even with every Whapi number down: the live OpenWA engine
 * (whatsapp-web.js) cannot create groups, and "disconnected" is the reason
 * to show, not that.
 */
export function preselectGroupNumber(
  options: AccountNumber[],
  myIds: readonly string[],
  loads: NumberLoads | null
): AccountNumber | null {
  const whapi = options.filter((n) => n.provider === 'whapi');
  const turn = nextGroupHost(whapi, loads, new Date());
  if (turn) return turn;

  const connected = options.filter((n) => !isNumberDown(n));
  for (const provider of ['whapi', 'openwa'] as const) {
    const found =
      predictNumber(connected, provider, myIds) ??
      predictNumber(options, provider, myIds);
    if (found) return found;
  }
  return null;
}
