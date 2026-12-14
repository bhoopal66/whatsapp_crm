import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it } from 'vitest';

import { dropsSavedKey, saveNotetakerSettings } from './settings';

const A = 'https://vexa.example.org';
const B = 'https://elsewhere.example.net';

describe('dropsSavedKey', () => {
  it('drops the key when the address changes without a new key', () => {
    expect(dropsSavedKey(A, { vexaUrl: B })).toBe(true);
    expect(dropsSavedKey(A, { vexaUrl: null })).toBe(true);
    expect(dropsSavedKey(null, { vexaUrl: B })).toBe(true);
  });

  it('keeps the key when the address is unchanged or not sent', () => {
    expect(dropsSavedKey(A, { vexaUrl: A })).toBe(false);
    expect(dropsSavedKey(A, { enabled: true })).toBe(false);
    expect(dropsSavedKey(null, { vexaUrl: null })).toBe(false);
  });

  it('leaves a save that sends a key (or removes it) to that key', () => {
    expect(dropsSavedKey(A, { vexaUrl: B, apiKey: 'vxa_new_key_1' })).toBe(
      false
    );
    expect(dropsSavedKey(A, { vexaUrl: B, apiKey: null })).toBe(false);
  });
});

/** The settings table of one workspace: one saved row, the upsert caught. */
function fakeAdmin(saved: { vexa_url: string | null } | null) {
  const upserts: Record<string, unknown>[] = [];
  const db = {
    from: (table: string) => {
      expect(table).toBe('notetaker_settings');
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: saved, error: null }),
          }),
        }),
        upsert: async (row: Record<string, unknown>) => {
          upserts.push(row);
          return { error: null };
        },
      };
    },
  };
  return { admin: db as unknown as SupabaseClient, upserts };
}

describe('saveNotetakerSettings', () => {
  it('clears the saved key when the address moves to another server', async () => {
    const { admin, upserts } = fakeAdmin({ vexa_url: A });
    await saveNotetakerSettings(admin, 'acct', 'user', { vexaUrl: B });
    expect(upserts).toHaveLength(1);
    expect(upserts[0]).toHaveProperty('api_key_encrypted', null);
    expect(upserts[0]).toHaveProperty('vexa_url', B);
  });

  it('keeps the saved key when the same address is saved again', async () => {
    const { admin, upserts } = fakeAdmin({ vexa_url: A });
    await saveNotetakerSettings(admin, 'acct', 'user', {
      vexaUrl: A,
      botName: 'Notes',
    });
    expect(upserts[0]).not.toHaveProperty('api_key_encrypted');
  });

  it('stores the new key sent with a new address', async () => {
    const { admin, upserts } = fakeAdmin({ vexa_url: A });
    await saveNotetakerSettings(admin, 'acct', 'user', {
      vexaUrl: B,
      apiKey: 'vxa_new_key_1',
    });
    const stored = upserts[0].api_key_encrypted;
    expect(typeof stored).toBe('string');
    expect(stored).not.toContain('vxa_new_key_1');
  });
});
