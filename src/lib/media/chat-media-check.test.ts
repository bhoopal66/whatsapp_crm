import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  CHECK_TTL_MS,
  chatMediaCheck,
  clearChatMediaChecks,
} from './chat-media-check';

beforeEach(() => clearChatMediaChecks());

describe('chatMediaCheck', () => {
  it('asks once per person and file while the answer is fresh', async () => {
    let t = 0;
    const ask = vi.fn(async () => true);
    expect(await chatMediaCheck('tok', 'p', ask, () => t)).toBe(true);
    t = CHECK_TTL_MS - 1;
    expect(await chatMediaCheck('tok', 'p', ask, () => t)).toBe(true);
    expect(ask).toHaveBeenCalledTimes(1);
    t = CHECK_TTL_MS;
    await chatMediaCheck('tok', 'p', ask, () => t);
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it('keeps people and files apart', async () => {
    const ask = vi.fn(async () => false);
    await chatMediaCheck('tok', 'p', ask);
    await chatMediaCheck('tok', 'q', ask);
    await chatMediaCheck('other', 'p', ask);
    expect(ask).toHaveBeenCalledTimes(3);
  });

  it('never keeps a failed question', async () => {
    const ask = vi
      .fn<() => Promise<boolean>>()
      .mockRejectedValueOnce(new Error('down'))
      .mockResolvedValueOnce(true);
    await expect(chatMediaCheck('tok', 'p', ask)).rejects.toThrow('down');
    await Promise.resolve();
    expect(await chatMediaCheck('tok', 'p', ask)).toBe(true);
  });
});
