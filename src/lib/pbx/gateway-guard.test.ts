import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';

import {
  guardSocketHost,
  installLookupGuard,
} from '../../../scripts/pbx-gateway-guard.mjs';

let undo = () => {};
let server: net.Server | undefined;
afterEach(() => {
  undo();
  server?.close();
});

async function connects(listed: boolean): Promise<boolean> {
  let reached = false;
  server = net.createServer((s) => {
    reached = true;
    s.destroy();
  });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  const url = `ws://localhost:${(server.address() as AddressInfo).port}/`;
  undo = installLookupGuard();
  guardSocketHost(url, listed);
  await new Promise<void>((resolve) => {
    const ws = new WebSocket(url);
    ws.addEventListener('close', () => resolve());
    ws.addEventListener('error', () => resolve());
  });
  await new Promise((r) => setTimeout(r, 50));
  return reached;
}

describe('the gateway socket', () => {
  it('never connects to a name that resolves to an internal address', async () => {
    expect(await connects(false)).toBe(false);
  });
  it('connects when the operator listed the host', async () => {
    expect(await connects(true)).toBe(true);
  });
  it('refuses literals, and metadata even when listed', () => {
    expect(() => guardSocketHost('wss://127.0.0.1/x', false)).toThrow();
    expect(() => guardSocketHost('wss://169.254.169.254/x', true)).toThrow();
    expect(() => guardSocketHost('wss://192.168.1.2/x', true)).not.toThrow();
  });
});
