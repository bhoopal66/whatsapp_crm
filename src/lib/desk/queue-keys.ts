/**
 * Keyboard shortcuts in the sorting queue (PR-F3), decided here so they
 * are tested without a DOM. A shortcut only says what the sorter asked
 * for: the screen still runs it through the same guards as the buttons
 * (Enter files only when File is enabled, never past a misfiling guard).
 */

export type QueueKeyAction = 'next' | 'prev' | 'file' | 'reject' | 'newCase';

/** The parts of the focused element a shortcut decision reads. */
export interface QueueKeyTarget {
  tagName?: string;
  isContentEditable?: boolean;
  getAttribute?: (name: string) => string | null;
}

/** The parts of a keydown event a shortcut decision reads. */
export interface QueueKeyPress {
  key: string;
  code?: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  repeat?: boolean;
  defaultPrevented?: boolean;
  target: QueueKeyTarget | null;
}

const TYPING_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);
// Roles that take letters themselves (a text box, a list's type-ahead).
const TYPING_ROLES = new Set([
  'textbox',
  'searchbox',
  'combobox',
  'listbox',
  'option',
  'menu',
  'menuitem',
]);
// Roles that Enter already presses: Enter there is theirs, not File.
const PRESSABLE_TAGS = new Set(['BUTTON', 'A', 'SUMMARY']);
const PRESSABLE_ROLES = new Set([
  'button',
  'link',
  'radio',
  'checkbox',
  'switch',
  'tab',
]);

function role(t: QueueKeyTarget): string | null {
  return t.getAttribute?.('role') ?? null;
}

/** Whether keys typed at this element are text, not shortcuts. */
export function isTypingTarget(t: QueueKeyTarget | null): boolean {
  if (!t) return false;
  if (t.isContentEditable) return true;
  if (t.tagName && TYPING_TAGS.has(t.tagName.toUpperCase())) return true;
  const r = role(t);
  return r !== null && TYPING_ROLES.has(r);
}

function isPressable(t: QueueKeyTarget | null): boolean {
  if (!t) return false;
  if (t.tagName && PRESSABLE_TAGS.has(t.tagName.toUpperCase())) return true;
  const r = role(t);
  return r !== null && PRESSABLE_ROLES.has(r);
}

/**
 * The letter a key stands for. A non-Latin layout (Arabic, Korean) sends
 * its own letter in `key`, so the physical key (`code`) names it then.
 */
function letterOf(key: string, code: string | undefined): string | null {
  if (/^[a-z]$/i.test(key)) return key.toLowerCase();
  if (key.length === 1 && code && /^Key[A-Z]$/.test(code))
    return code.slice(3).toLowerCase();
  return null;
}

const LETTERS: Record<string, QueueKeyAction> = {
  j: 'next',
  k: 'prev',
  r: 'reject',
  n: 'newCase',
};

/**
 * What a key press asks for, or null. Never while the sorter is typing
 * (input, textarea, select, contenteditable) or with Ctrl, Meta or Alt
 * held; Enter never on a button or link (it presses that) or held down.
 */
export function queueKeyAction(e: QueueKeyPress): QueueKeyAction | null {
  if (e.defaultPrevented) return null;
  if (e.ctrlKey || e.metaKey || e.altKey) return null;
  if (isTypingTarget(e.target)) return null;
  if (e.key === 'Enter') {
    if (e.repeat || isPressable(e.target)) return null;
    return 'file';
  }
  const letter = letterOf(e.key, e.code);
  if (letter === null) return null;
  const action = LETTERS[letter] ?? null;
  if (action !== null && action !== 'next' && action !== 'prev' && e.repeat)
    return null;
  return action;
}

/**
 * The item J (+1) or K (-1) moves to, in the order on screen. It stops
 * at the ends; with nothing in focus it starts at the first item.
 */
export function stepFocus(
  items: readonly { itemId: string }[],
  focusedId: string | null,
  step: 1 | -1
): string | null {
  if (items.length === 0) return null;
  const at = items.findIndex((i) => i.itemId === focusedId);
  if (at < 0) return items[0].itemId;
  const to = Math.min(items.length - 1, Math.max(0, at + step));
  return items[to].itemId;
}
