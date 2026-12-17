/**
 * Figures of the trial as text. One set of digits in every language, as on
 * the other reports. Pure and safe for the browser.
 */
import { AED_PER_USD } from './prices';

const digits = (n: number) =>
  new Intl.NumberFormat('en-US', {
    minimumFractionDigits: n,
    maximumFractionDigits: n,
  });
const whole = digits(0);
const one = digits(1);
const two = digits(2);
const four = digits(4);

export const countText = (n: number) => whole.format(n);

/** Two digits for a sum, four for the fractions of a cent one call costs. */
const price = (n: number) => (n === 0 || n >= 0.1 ? two : four).format(n);

export const usdText = (usd: number) => `$${price(usd)}`;
export const aedText = (usd: number) => `AED ${price(usd * AED_PER_USD)}`;

/** Minutes: a decimal while there are few of them. */
export const minutesText = (minutes: number) =>
  (minutes < 100 ? one : whole).format(minutes);

export const scoreText = (score: number) => one.format(score);

/** "en" → "English", in the reader's language; the code when it has none. */
export function languageName(code: string, locale: string): string {
  try {
    return (
      new Intl.DisplayNames([locale], { type: 'language' }).of(code) ?? code
    );
  } catch {
    return code;
  }
}
