// The MCP server's config reads the environment once at startup; its
// base URL decides whether the bearer key can travel in clear text.

import { afterEach, describe, expect, it, vi } from 'vitest';

import { loadConfig } from '../../../../mcp-server/src/config';

function load(baseUrl: string, extra: Record<string, string> = {}) {
  vi.stubEnv('TAAMUL_BASE_URL', baseUrl);
  vi.stubEnv('TAAMUL_API_KEY', 'k');
  for (const [name, value] of Object.entries(extra)) vi.stubEnv(name, value);
  return loadConfig();
}

afterEach(() => vi.unstubAllEnvs());

describe('the MCP server base URL', () => {
  it.each([
    'https://crm.example.com',
    'https://crm.example.com/',
    'http://localhost:3000',
    'http://127.0.0.1:3000',
    'http://[::1]:3000',
  ])('accepts %s', (url) => {
    expect(load(url).baseUrl).toBe(url.replace(/\/+$/, ''));
  });

  it('refuses plain http to another host, naming the way out', () => {
    expect(() => load('http://crm.example.com')).toThrow(
      /https.*TAAMUL_ALLOW_INSECURE_HTTP=true/
    );
  });

  it('accepts plain http to another host with the opt-in', () => {
    expect(
      load('http://crm.example.com', { TAAMUL_ALLOW_INSECURE_HTTP: 'true' })
        .baseUrl
    ).toBe('http://crm.example.com');
  });

  it('does not take a falsy opt-in for one', () => {
    expect(() =>
      load('http://crm.example.com', { TAAMUL_ALLOW_INSECURE_HTTP: 'no' })
    ).toThrow(/https/);
  });

  it.each([
    'https://user:pass@crm.example.com',
    'https://user@crm.example.com',
    'https://crm.example.com?x=1',
    'https://crm.example.com/#f',
    'https://crm.example.com#f',
  ])('refuses %s', (url) => {
    expect(() => load(url)).toThrow(/no username, password, query or fragment/);
  });

  it.each(['ftp://crm.example.com', 'crm.example.com', 'not a url'])(
    'refuses %s',
    (url) => {
      expect(() => load(url)).toThrow();
    }
  );
});
