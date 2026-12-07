import { describe, expect, it, vi } from 'vitest';

import { randomUuidV4, shareWaHistory } from '../api';

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function fakeSb() {
  const rpc = vi.fn(async () => ({ data: 'msg-1', error: null }));
  return { sb: { rpc } as never, rpc };
}

describe('shareWaHistory', () => {
  it('passes the dialog client id through', async () => {
    const { sb, rpc } = fakeSb();
    await shareWaHistory(sb, {
      channelId: 'c',
      importId: 'i',
      body: 'b',
      clientId: 'id-1',
    });
    expect(rpc).toHaveBeenCalledWith('chat_share_wa_history', {
      p_channel: 'c',
      p_import: 'i',
      p_body: 'b',
      p_client_id: 'id-1',
    });
  });

  it('makes a uuid when the dialog has none (401 requires one)', async () => {
    const { sb, rpc } = fakeSb();
    await shareWaHistory(sb, {
      channelId: 'c',
      importId: 'i',
      body: 'b',
      clientId: undefined,
    });
    const args = (rpc.mock.calls[0] as unknown[])[1] as { p_client_id: string };
    expect(args.p_client_id).toMatch(UUID);
  });
});

describe('randomUuidV4', () => {
  it('sets the version and variant bits', () => {
    expect(randomUuidV4((b) => b.fill(0xff))).toBe(
      'ffffffff-ffff-4fff-bfff-ffffffffffff'
    );
    expect(randomUuidV4((b) => b.fill(0))).toBe(
      '00000000-0000-4000-8000-000000000000'
    );
  });
});
