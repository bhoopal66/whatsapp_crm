import { describe, expect, it } from 'vitest';
import {
  contentSecurityPolicy,
  cspHeaderName,
  cspModeFromEnv,
  cspNonce,
  NONCE_SHAPE,
  originOf,
} from './csp';

const directive = (csp: string, name: string) =>
  csp.split('; ').find((d) => d.startsWith(`${name} `));

describe('contentSecurityPolicy', () => {
  it('is this when nothing is configured', () => {
    expect(contentSecurityPolicy({}, { nonce: 'bm9uY2U=' })).toBe(
      [
        "default-src 'self'",
        "script-src 'self' 'nonce-bm9uY2U=' 'strict-dynamic' 'wasm-unsafe-eval'",
        "script-src-attr 'none'",
        "object-src 'none'",
        "worker-src 'self' blob:",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob: https:",
        "media-src 'self' blob: https:",
        "font-src 'self' data:",
        "frame-src 'self' https://*.supabase.co",
        "connect-src 'self' blob: https://*.supabase.co wss://*.supabase.co https://rtc.live.cloudflare.com",
        "frame-ancestors 'none'",
        "base-uri 'none'",
        "manifest-src 'self'",
        "form-action 'self'",
        'report-uri /api/csp-report',
      ].join('; ')
    );
  });

  it('never allows inline scripts or eval in production', () => {
    for (const csp of [
      contentSecurityPolicy({}),
      contentSecurityPolicy({}, { nonce: 'x' }),
      contentSecurityPolicy(
        { supabaseUrl: 'https://db.example.com', pbxOrigin: 'p.example.com' },
        { nonce: 'x' }
      ),
    ]) {
      const scripts = directive(csp, 'script-src')!;
      expect(scripts).not.toContain("'unsafe-inline'");
      expect(scripts).not.toContain("'unsafe-eval'");
      expect(scripts).not.toMatch(/\shttps?:(\s|$)|\*/);
    }
    expect(
      directive(
        contentSecurityPolicy({}, { nonce: 'x', dev: true }),
        'script-src'
      )
    ).toContain("'unsafe-eval'");
  });

  it('makes a new nonce every time, of characters a header may hold', () => {
    const made = new Set(Array.from({ length: 200 }, () => cspNonce()));
    expect(made.size).toBe(200);
    for (const n of made) expect(n).toMatch(/^[A-Za-z0-9+/]{22}==$/);
  });

  it('adds the SDK, the PBX (https + wss) and the self-hosted Supabase origin', () => {
    const csp = contentSecurityPolicy({
      supabaseUrl: 'https://db.example.com/',
      linkusSdkUrl: 'https://cdn.example.com/sdk/ys-webrtc.umd.js',
      pbxOrigin: 'pbx.example.com:8088',
    });
    expect(directive(csp, 'script-src')).toBe(
      "script-src 'self' 'wasm-unsafe-eval' https://cdn.example.com"
    );
    expect(directive(csp, 'connect-src')).toBe(
      "connect-src 'self' blob: https://*.supabase.co wss://*.supabase.co https://rtc.live.cloudflare.com https://db.example.com wss://db.example.com https://pbx.example.com:8088 wss://pbx.example.com:8088"
    );
    expect(directive(csp, 'media-src')).toBe(
      "media-src 'self' blob: https: https://db.example.com"
    );
    expect(directive(csp, 'frame-src')).toBe(
      "frame-src 'self' https://*.supabase.co https://db.example.com"
    );
  });

  it('ignores a same-origin SDK path, junk, and a non-https PBX', () => {
    const csp = contentSecurityPolicy({
      linkusSdkUrl: '/vendor/ys-webrtc.umd.js',
      pbxOrigin: 'http://pbx.example.com',
    });
    expect(csp).toBe(contentSecurityPolicy({}));
    expect(originOf('not a url; script-src *')).toBeNull();
    expect(originOf('http://localhost:54321', ['https:', 'http:'])).toBe(
      'http://localhost:54321'
    );
  });

  it('pairs a plain-http Supabase origin with ws: for Realtime', () => {
    const csp = contentSecurityPolicy({
      supabaseUrl: 'http://localhost:54321',
    });
    expect(directive(csp, 'connect-src')).toBe(
      "connect-src 'self' blob: https://*.supabase.co wss://*.supabase.co https://rtc.live.cloudflare.com http://localhost:54321 ws://localhost:54321"
    );
  });
});

describe('CSP_MODE', () => {
  it('enforces by default', () => {
    expect(cspModeFromEnv(undefined)).toBe('enforce');
    expect(cspModeFromEnv('')).toBe('enforce');
    expect(cspModeFromEnv('enforce')).toBe('enforce');
    expect(cspHeaderName(cspModeFromEnv(undefined))).toBe(
      'Content-Security-Policy'
    );
  });

  it('switches to report-only', () => {
    expect(cspModeFromEnv('report-only')).toBe('report-only');
    expect(cspModeFromEnv(' Report-Only ')).toBe('report-only');
    expect(cspHeaderName('report-only')).toBe(
      'Content-Security-Policy-Report-Only'
    );
  });

  it('enforces on an unknown value: there is no off', () => {
    for (const raw of ['off', 'none', 'false', 'reportonly', 'report_only'])
      expect(cspModeFromEnv(raw), raw).toBe('enforce');
  });
});

describe('NONCE_SHAPE', () => {
  it('accepts every nonce cspNonce makes', () => {
    for (let i = 0; i < 200; i++) expect(cspNonce()).toMatch(NONCE_SHAPE);
  });

  it('refuses one that could leave its quotes or start a directive', () => {
    for (const bad of [
      '',
      "abc' 'unsafe-inline",
      'abc; script-src *',
      'abc def',
      'abc===',
      '=abc',
      'abc\n',
    ])
      expect(NONCE_SHAPE.test(bad), JSON.stringify(bad)).toBe(false);
  });

  it('a malformed nonce never reaches the policy: it falls back to none', () => {
    const bad = "x' 'unsafe-inline";
    const csp = contentSecurityPolicy({}, { nonce: bad });
    expect(csp).toBe(contentSecurityPolicy({}));
    expect(csp).not.toContain('nonce-');
    expect(csp).not.toContain("'unsafe-inline' 'strict-dynamic'");
  });
});
