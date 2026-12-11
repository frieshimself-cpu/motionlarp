// The site tells browsers to use HTTPS only (HSTS), and to run nothing but its own scripts.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createApp } from '../src/http/app.js';
import { Engine } from '../src/engine/engine.js';
import type { Executor } from '../src/engine/executor.js';
import { Store } from '../src/store.js';

const executor: Executor = { buy: async () => ({ ok: false, error: 'x' }), sell: async () => ({ ok: false, error: 'x' }), quoteSell: async () => 1n, solBalance: async () => 1n, tokenBalance: async () => 0n, isLive: () => false };
let server: Server; let base: string;
beforeAll(async () => {
  const store = new Store(':memory:');
  const engine = new Engine({ store, executor, walletFor: () => null, priceMs: 0, maxSolPerBuy: 1, feeReserveSol: 0.01 });
  server = createApp({ store, engine, executor, masterKey: '11'.repeat(32), secureCookies: true, forgetWallet: () => {}, serverInfo: () => ({ live: false, maxSolPerBuy: 1, watching: 0, mode: 'test' }) });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

describe('security headers', () => {
  for (const path of ['/', '/api/config', '/app.js']) {
    it(`${path} says HTTPS only, no framing, no inline script`, async () => {
      const res = await fetch(base + path);
      expect(res.headers.get('strict-transport-security')).toMatch(/max-age=\d{7,}/);
      expect(res.headers.get('x-frame-options')).toBe('DENY');
      expect(res.headers.get('content-security-policy')).toMatch(/script-src 'self'/);
    });
  }
});
