import { format } from 'date-fns';

/**
 * The clock time shown on everything in a chat thread (message bubbles,
 * notes, tag and pin notes, the number-switch line): 24-hour, the same
 * everywhere. The notes used the browser's locale, so one thread showed
 * "13:20" on a message and "01:20 PM" on the note under it.
 */
export function threadTime(at: string | number | Date): string {
  return format(new Date(at), 'HH:mm');
}
