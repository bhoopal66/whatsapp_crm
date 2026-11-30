import assert from 'node:assert/strict';
import { test } from 'node:test';

import agent from '../agent.ts';

test('the agent has no default tools (no shell, files or web)', () => {
  assert.equal((agent as { defaultTools?: unknown }).defaultTools, false);
});
