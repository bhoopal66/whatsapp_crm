import { readFileSync } from 'node:fs';

import { expect, it } from 'vitest';

import { forwardDialogKey } from '@/lib/inbox/forward-entry';

// The thread's blocks (cards, banners, dialogs) are siblings. When two of
// them share a React key, React draws one again on each update and forgets
// the old copy, whose buttons then do nothing: "Ask to unlock" on the
// blocked-send card, from 2026-11-25 to 2026-12-16. There is no DOM here to
// show that, so this holds the rule: none is keyed by the bare chat id.
it('keys no block of the thread by the bare chat id', () => {
  const thread = readFileSync(
    new URL('./message-thread.tsx', import.meta.url),
    'utf8'
  );
  expect(thread).not.toMatch(/key=\{conversation\.id\}/);
  expect(thread).toContain('forwardDialogKey(forwarding, conversation.id)');
  expect(forwardDialogKey(null, 'A')).not.toBe('A');
});
