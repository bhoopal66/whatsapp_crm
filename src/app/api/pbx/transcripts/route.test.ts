import { beforeEach, describe, expect, it, vi } from 'vitest';

// The transcripts switch: admin and up, written only through
// pbx_set_transcripts_enabled, and off when 335 is not applied yet.

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  rpc: vi.fn(),
  settings: { data: null as unknown, error: null as unknown },
}));
vi.mock('@/lib/auth/account', () => ({
  requireRole: mocks.requireRole,
  toErrorResponse: vi.fn(() =>
    Response.json({ error: 'Forbidden' }, { status: 403 })
  ),
}));

import { GET, PUT } from './route';

function client() {
  const q: Record<string, unknown> = {};
  q.select = () => q;
  q.eq = () => q;
  q.maybeSingle = async () => mocks.settings;
  return { from: () => q, rpc: mocks.rpc };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  mocks.settings = { data: { transcripts_enabled: true }, error: null };
  mocks.requireRole.mockResolvedValue({ accountId: 'a', supabase: client() });
  mocks.rpc.mockResolvedValue({ data: false, error: null });
});

const put = (body: unknown) =>
  PUT(
    new Request('http://x/api/pbx/transcripts', {
      method: 'PUT',
      body: JSON.stringify(body),
    })
  );

describe('/api/pbx/transcripts', () => {
  it('reads the switch and whether the service is set up', async () => {
    vi.stubEnv('CALL_TRANSCRIBE_URL', 'http://whisper:8000');
    expect(await (await GET()).json()).toEqual({
      enabled: true,
      available: true,
      configured: true,
    });
    vi.stubEnv('CALL_TRANSCRIBE_URL', '');
    mocks.settings = {
      data: null,
      error: { message: 'column does not exist' },
    };
    expect(await (await GET()).json()).toEqual({
      enabled: false,
      available: false,
      configured: false,
    });
    expect(mocks.requireRole).toHaveBeenCalledWith('admin');
  });

  it('writes through the function only', async () => {
    const res = await put({ enabled: false });
    expect(await res.json()).toEqual({ enabled: false });
    expect(mocks.rpc).toHaveBeenCalledWith('pbx_set_transcripts_enabled', {
      p_enabled: false,
    });
    expect((await put({ enabled: 'yes' })).status).toBe(400);
  });

  it('refuses below admin', async () => {
    mocks.requireRole.mockRejectedValue(new Error('Insufficient role'));
    expect((await put({ enabled: true })).status).toBe(403);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
});
