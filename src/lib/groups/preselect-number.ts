import {
  predictNumber,
  type AccountNumber,
} from '@/hooks/use-whatsapp-numbers';
import { isNumberDown } from '@/lib/whatsapp/stand-in';

/**
 * The number New WhatsApp group starts on: the one a new chat would start
 * from (`predictNumber`), a connected one before a disconnected one. Whapi
 * first even with every Whapi number down: the live OpenWA engine
 * (whatsapp-web.js) cannot create groups, and "disconnected" is the reason
 * to show, not that.
 */
export function preselectGroupNumber(
  options: AccountNumber[],
  myIds: readonly string[]
): AccountNumber | null {
  const connected = options.filter((n) => !isNumberDown(n));
  for (const provider of ['whapi', 'openwa'] as const) {
    const found =
      predictNumber(connected, provider, myIds) ??
      predictNumber(options, provider, myIds);
    if (found) return found;
  }
  return null;
}
