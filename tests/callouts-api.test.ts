// The callouts over HTTP: the owner sends one from the admin page, each user sees the list and has one callout copy.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { Keypair } from '@solana/web3.js';
import { createApp } from '../src/http/app.js';
import { Engine } from '../src/engine/engine.js';
import type { Executor } from '../src/engine/executor.js';
import { Store } from '../src/store.js';

const MINT = 'EYS1CfL4EM8UXfAeuffB1mKKBJJHr1MnPeMvSzuopump';
const buys: { mint: string; lamports: bigint }[] = [];
const executor: Executor = {
  buy: async (r) => { buys.push({ mint: r.mint, lamports: r.lamports }); return { ok: true, signature: `B${buys.length}`, tokens: 1000n, lamports: r.lamports, simulated: true }; },
  sell: async (r) => ({ ok: true, signature: 'S', tokens: r.tokens, lamports: 1n, simulated: true }),
  quoteSell: async () => 1n, solBalance: async () => 5_000_000_000n, tokenBalance: async () => 0n, isLive: () => false,
};
let server: Server; let base: string; let store: Store;
const kp = Keypair.generate();

beforeAll(async () => {
  store = new Store(':memory:');
  const engine = new Engine({ store, executor, walletFor: () => kp, priceMs: 0, maxSolPerBuy: 10, feeReserveSol: 0.01 });
  server = createApp({ store, engine, executor, masterKey: '11'.repeat(32), secureCookies: false, forgetWallet: () => {}, serverInfo: () => ({ live: false, maxSolPerBuy: 10, watching: 0, mode: 'test' }), adminPassword: 'correct horse battery', verifyCoin: async (m: string) => m === MINT });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

class Client {
  cookies = new Map<string, string>();
  async call(method: string, path: string, body?: unknown) {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', 'x-requested-with': 'motionlarp', cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ') }, body: body === undefined ? undefined : JSON.stringify(body) });
    for (const c of res.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv!.indexOf('='); this.cookies.set(kv!.slice(0, i), kv!.slice(i + 1)); }
    const text = await res.text();
    return { status: res.status, body: JSON.parse(text) as Record<string, any>, text };
  }
}

describe('callouts over HTTP', () => {
  const admin = new Client(); const tom = new Client(); const ann = new Client();
  it('only the owner can send one', async () => {
    expect((await tom.call('POST', '/api/admin/callouts', { text: MINT })).status).toBe(401);
    expect((await admin.call('POST', '/api/admin/login', { password: 'correct horse battery' })).status).toBe(200);
  });
  it('a user makes one callout copy, with the same settings as any copy; a second one is refused', async () => {
    const mk = async (label: string) => (await admin.call('POST', '/api/admin/licenses', { label })).body.key as string;
    expect((await tom.call('POST', '/api/enter', { license: await mk('Tom') })).status).toBe(200);
    expect((await ann.call('POST', '/api/enter', { license: await mk('Ann') })).status).toBe(200);
    const body = { leader: 'CALLOUT', buySol: 0.4, slippagePct: 35, sell: { timed: [{ afterSec: 5, percent: 100 }] } };
    expect((await tom.call('POST', '/api/copies', body)).status).toBe(200);
    expect((await tom.call('POST', '/api/copies', body)).status).toBe(409);
    expect((await ann.call('POST', '/api/copies', { ...body, enabled: false })).status).toBe(200); // paused
    const s = await tom.call('GET', '/api/state');
    expect((s.body.copies as any[])[0]).toMatchObject({ leader: 'CALLOUT', name: 'Callouts', buySol: 0.4 });
  });
  it('refuses a callout that holds no coin, or two', async () => {
    expect((await admin.call('POST', '/api/admin/callouts', { text: 'buy now' })).status).toBe(400);
    expect((await admin.call('POST', '/api/admin/callouts', { text: `${MINT} Gygj9QQby4j2jryqyqBHvLP7ctv2SaANgh4sCb69BUpA` })).status).toBe(400);
    expect(buys).toHaveLength(0);
  });
  it('refuses an address that is not a coin (checked on the chain): not listed, nothing bought', async () => {
    const r = await admin.call('POST', '/api/admin/callouts', { text: 'Gygj9QQby4j2jryqyqBHvLP7ctv2SaANgh4sCb69BUpA' });
    expect(r.status).toBe(400);
    expect(String(r.body.error)).toMatch(/not a coin/);
    expect(store.recentCallouts(5)).toHaveLength(0);
    expect(buys).toHaveLength(0);
  });
  it('sends a callout: every enabled callout copy buys it, at its own size, and it is listed', async () => {
    const r = await admin.call('POST', '/api/admin/callouts', { text: `new one https://pump.fun/coin/${MINT}` });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, mint: MINT, copies: 1 }); // Ann is paused
    await new Promise((x) => setTimeout(x, 50));
    expect(buys).toEqual([{ mint: MINT, lamports: 400_000_000n }]);
    const list = await tom.call('GET', '/api/callouts');
    expect(list.body.callouts[0]).toMatchObject({ mint: MINT });
    expect((await admin.call('GET', '/api/admin/state')).body.callouts).toMatchObject({ copies: 1 });
  });
  it('the same coin sent again does not buy a second time for someone already holding it', async () => {
    await admin.call('POST', '/api/admin/callouts', { text: MINT });
    await new Promise((x) => setTimeout(x, 50));
    expect(buys).toHaveLength(1);
  });
  it('the list needs a login', async () => {
    expect((await new Client().call('GET', '/api/callouts')).status).toBe(401);
  });
});
