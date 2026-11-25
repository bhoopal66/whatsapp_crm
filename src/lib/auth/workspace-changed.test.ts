import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }));

import { toErrorResponse } from './account';
import { brainErrorResponse } from '@/lib/brain/server';
import { caseErrorResponse } from '@/lib/cases/http';
import { memoryErrorResponse } from '@/lib/memory/contact-http';
import { vaultErrorResponse } from '@/lib/vault/http';
import { classifyRoomFailure } from '@/lib/meetings/room/sfu';

import { WorkspaceChangedError } from './workspace-changed';

describe('a screen of another workspace', () => {
  it.each([
    ['toErrorResponse', toErrorResponse],
    ['vault', vaultErrorResponse],
    ['memory', memoryErrorResponse],
    ['cases', (e: unknown) => caseErrorResponse(e, '[test]')],
    ['brain', (e: unknown) => brainErrorResponse(e, 'test')],
  ])('%s answers 412 and its code', async (_name, respond) => {
    const res = respond(new WorkspaceChangedError());
    expect(res.status).toBe(412);
    expect(await res.json()).toEqual({
      error: expect.stringContaining('another workspace'),
      code: 'workspace_changed',
    });
  });

  it('is not an ended meeting', () => {
    expect(classifyRoomFailure(412, null)).toBe('access_lost');
  });
});
