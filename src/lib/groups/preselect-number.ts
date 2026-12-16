import {
  predictNumber,
  type AccountNumber,
} from '@/hooks/use-whatsapp-numbers';
import { isNumberDown } from '@/lib/whatsapp/stand-in';

/**
 * The number New WhatsApp group starts on: the one a new chat would start
 * from (`predictNumber`), Whapi first, because the live OpenWA engine
 * (whatsapp-web.js) cannot create groups. A connected number comes before
 * a disconnected one; only with none connected is a disconnected one shown.
 */
export function preselectGroupNumber(
  options: AccountNumber[],
  myIds: readonly string[]
): AccountNumber | null {
  const pick = (numbers: AccountNumber[]) =>
    predictNumber(numbers, 'whapi', myIds) ??
    predictNumber(numbers, 'openwa', myIds);
  return pick(options.filter((n) => !isNumberDown(n))) ?? pick(options);
}
