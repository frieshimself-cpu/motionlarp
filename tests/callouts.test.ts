// Callouts: a pump.fun link or a coin address, sent by the owner, is bought by every user who has callouts on, with
// that user's own copy settings (buy size, slippage, fees, timed sells, stop loss).
import { beforeEach, describe, expect, it } from 'vitest';
import { Keypair } from '@solana/web3.js';
import { Engine } from '../src/engine/engine.js';
import type { Executor, FillResult, TradeRequest } from '../src/engine/executor.js';
import { CALLOUT_LEADER, isCallout, validateSettings } from '../src/engine/settings.js';
import { parseCallout } from '../src/callouts.js';
import { Store } from '../src/store.js';

const MINT = 'EYS1CfL4EM8UXfAeuffB1mKKBJJHr1MnPeMvSzuopump';
const OTHER = 'Gygj9QQby4j2jryqyqBHvLP7ctv2SaANgh4sCb69BUpA';
const WALLET_COPIED = '2526KSACRprzAPEGYFvrDLP1EFQddZ5m6j4kDPwaNXYB';
const SOL = 1_000_000_000n;

class FakeExecutor implements Executor {
  buys: (TradeRequest & { lamports: bigint })[] = [];
  sells: (TradeRequest & { tokens: bigint })[] = [];
  async buy(req: TradeRequest & { lamports: bigint }): Promise<FillResult> {
    this.buys.push(req);
    return { ok: true, signature: `B${this.buys.length}`, tokens: req.lamports, lamports: req.lamports, simulated: true };
  }
  async sell(req: TradeRequest & { tokens: bigint }): Promise<FillResult> {
    this.sells.push(req);
    return { ok: true, signature: `S${this.sells.length}`, tokens: req.tokens, lamports: req.tokens, simulated: true };
  }
  async quoteSell(_m: string, tokens: bigint) { return tokens; }
  async solBalance() { return 10n * SOL; }
  async tokenBalance() { return 0n; }
  isLive(req: { live: boolean }) { return req.live && false; }
}

let store: Store;
let ex: FakeExecutor;
let clock: number;
let engine: Engine;
const wallets = new Map<number, Keypair>();

function user(name: string, withWallet = true): number {
  const id = store.createUser(name, 'x');
  if (withWallet) { const kp = Keypair.generate(); wallets.set(id, kp); store.setWallet(id, kp.publicKey.toBase58(), 'enc'); }
  return id;
}
function calloutCopy(uid: number, patch: Record<string, unknown> = {}): number {
  return store.createCopy(uid, validateSettings({ leader: CALLOUT_LEADER, buySol: 0.5, ...patch }));
}

beforeEach(() => {
  store = new Store(':memory:');
  ex = new FakeExecutor();
  clock = 1_000_000;
  wallets.clear();
  engine = new Engine({ store, executor: ex, walletFor: (id) => wallets.get(id) ?? null, now: () => clock, priceMs: 0, maxSolPerBuy: 10, feeReserveSol: 0.01 });
});

describe('reading a callout', () => {
  it('finds the coin in a pump.fun link, a bare address, or a sentence around either', () => {
    expect(parseCallout(MINT)).toBe(MINT);
    expect(parseCallout(`https://pump.fun/coin/${MINT}`)).toBe(MINT);
    expect(parseCallout(`  https://pump.fun/coin/${MINT}?utm=x  `)).toBe(MINT);
    expect(parseCallout(`new gem 🚀 CA: ${MINT} send it`)).toBe(MINT);
    expect(parseCallout(`https://pump.fun/advanced/coin/${MINT}`)).toBe(MINT);
  });
  it('refuses what is not one coin address: nothing, words, a short string, two different addresses', () => {
    expect(parseCallout('')).toBeNull();
    expect(parseCallout('buy this now')).toBeNull();
    expect(parseCallout('EYS1CfL4EM8UXfAeuff')).toBeNull();
    expect(parseCallout(`${MINT} ${OTHER}`)).toBeNull(); // which one?
    expect(parseCallout('0OIl0OIl0OIl0OIl0OIl0OIl0OIl0OIl0OIl')).toBeNull(); // characters base58 does not have
  });
  it('refuses well-known tokens that are not new coins, and an address with letters glued on', () => {
    for (const a of ['USD1ttGY1N17NEEHLmELoaybftRBUSErhqYiQzvEmJB', 'J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn', 'mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So', 'bSo13r4TkiE4KumL71LsHTPpL2euBYLFx6h9HP3piy1', '2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo', 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4']) expect(parseCallout(a)).toBeNull();
    expect(parseCallout(`${MINT}abcdef`)).toBeNull(); // a longer string: not this address
    expect(parseCallout(`x${MINT}`)).toBeNull();
  });
  it('takes the same address twice as one', () => {
    expect(parseCallout(`${MINT} ${MINT}`)).toBe(MINT);
  });
  it('refuses the system program and other addresses that are not coins', () => {
    expect(parseCallout('11111111111111111111111111111111')).toBeNull();
    expect(parseCallout('So11111111111111111111111111111111111111112')).toBeNull();
  });
});

describe('callout settings', () => {
  it('are the same settings as a copy, with no wallet to follow', () => {
    const s = validateSettings({ leader: CALLOUT_LEADER, buySol: 0.5, slippagePct: 40, tipSol: 0.002, sell: { timed: [{ afterSec: 2, percent: 100 }], stopLoss: [{ lossPct: 30, percent: 100 }] } });
    expect(isCallout(s)).toBe(true);
    expect(s).toMatchObject({ leader: CALLOUT_LEADER, name: 'Callouts', buySol: 0.5, slippagePct: 40, tipSol: 0.002, minLeaderBuySol: 0 });
    expect(s.sell.timed).toEqual([{ afterSec: 2, percent: 100 }]);
    expect(s.sell.stopLoss).toEqual([{ lossPct: 30, percent: 100 }]);
  });
  it('never sell when a wallet sells: there is no wallet', () => {
    const s = validateSettings({ leader: CALLOUT_LEADER, sell: { mirror: { enabled: true, mode: 'same' } } });
    expect(s.sell.mirror.enabled).toBe(false);
  });
  it('are not mistaken for a copy of a real wallet', () => {
    expect(isCallout(validateSettings({ leader: WALLET_COPIED }))).toBe(false);
    expect(() => validateSettings({ leader: 'callout' })).toThrow(/wallet/);
  });
});

describe('what the server watches', () => {
  it('never tries to follow the callouts as a wallet, neither by the copy nor by its open positions', async () => {
    const uid = user('alice');
    calloutCopy(uid);
    store.createCopy(uid, validateSettings({ leader: WALLET_COPIED, buySol: 0.1 }));
    await engine.onCallout(1, MINT);
    await engine.idle();
    expect(store.activePositions(uid)).toHaveLength(1);
    expect(store.watchedLeaders()).toEqual([WALLET_COPIED]);
  });
});

describe('a callout bought by the users who have callouts on', () => {
  it('buys for every enabled callout copy, each at its own size and settings', async () => {
    const a = user('alice'); const b = user('bob');
    calloutCopy(a, { buySol: 0.5, slippagePct: 30 });
    calloutCopy(b, { buySol: 2, slippagePct: 80, tipSol: 0.003 });
    const started = await engine.onCallout(1, MINT);
    await engine.idle();
    expect(started).toBe(2);
    expect(ex.buys.map((x) => [x.lamports, x.slippagePct, x.tipSol]).sort()).toEqual([[SOL / 2n, 30, 0], [2n * SOL, 80, 0.003]].sort());
    expect(store.activePositions(a)[0]).toMatchObject({ status: 'open', mint: MINT, costLamports: SOL / 2n });
    expect(store.events(a).map((e) => e.message).join('|')).toMatch(/Bought .* — called out/);
    expect(store.events(a).map((e) => e.message).join('|')).not.toMatch(/they bought/);
    expect(store.activePositions(b)[0]).toMatchObject({ status: 'open', mint: MINT, costLamports: 2n * SOL });
  });
  it('skips a paused copy, a disabled user, a user with no wallet, and says why in their feed', async () => {
    const paused = user('paused'); const nowallet = user('nowallet', false); const ok = user('ok');
    calloutCopy(paused, { enabled: false }); calloutCopy(nowallet); calloutCopy(ok);
    store.setUserDisabled?.(paused, true);
    const started = await engine.onCallout(1, MINT);
    await engine.idle();
    expect(started).toBe(1); // the paused copy and the user with no wallet bought nothing (the latter says why)
    expect(ex.buys).toHaveLength(1);
    expect(store.events(nowallet).map((e) => e.message).join('|')).toMatch(/no wallet imported/);
  });
  it('does not buy a coin the user already holds, nor twice the same callout', async () => {
    const a = user('alice');
    calloutCopy(a);
    await engine.onCallout(1, MINT);
    await engine.onCallout(1, MINT); // the same callout arriving again
    await engine.onCallout(2, MINT); // sent again by the owner: already holding it
    await engine.idle();
    expect(ex.buys).toHaveLength(1);
    expect(store.events(a).some((e) => /already holding this coin/.test(e.message))).toBe(true);
  });
  it('can buy a different coin next, and the same coin again once the first position is closed', async () => {
    const a = user('alice');
    calloutCopy(a, { sell: { timed: [{ afterSec: 2, percent: 100 }] } });
    await engine.onCallout(1, MINT); await engine.idle();
    await engine.onCallout(2, OTHER); await engine.idle();
    expect(ex.buys.map((x) => x.mint)).toEqual([MINT, OTHER]);
  });
  it('is sold by the copy\'s own timed sells and stop loss, like any copy', async () => {
    const a = user('alice');
    calloutCopy(a, { sell: { timed: [{ afterSec: 2, percent: 100 }] } });
    await engine.onCallout(1, MINT); await engine.idle();
    expect(store.activePositions(a)).toHaveLength(1);
    clock += 3_000;
    await engine.tick(); await engine.idle();
    expect(ex.sells).toHaveLength(1);
    expect(store.activePositions(a)).toHaveLength(0);
  });
  it('is never sold because "a wallet sold": the safety net leaves a callout position alone', async () => {
    const a = user('alice');
    calloutCopy(a);
    await engine.onCallout(1, MINT); await engine.idle();
    await engine.reconcile();
    await engine.idle();
    expect(ex.sells).toHaveLength(0);
    expect(store.activePositions(a)).toHaveLength(1);
  });
  it('a copy of a real wallet is untouched by a callout, and a callout copy by a wallet\'s trade', async () => {
    const a = user('alice');
    store.createCopy(a, validateSettings({ leader: WALLET_COPIED, buySol: 0.1, minLeaderBuySol: 0 }));
    calloutCopy(a, { buySol: 0.7 });
    await engine.onCallout(1, MINT); await engine.idle();
    expect(ex.buys.map((x) => x.lamports)).toEqual([700_000_000n]);
    await engine.onLeaderTrade({ signature: 'L1', leader: WALLET_COPIED, mint: OTHER, side: 'buy', solLamports: SOL, tokenAmount: 1n, tokensBefore: 0n, tokensAfter: 1n, venue: 'pumpfun', slot: 1, blockTime: null });
    await engine.idle();
    expect(ex.buys.map((x) => x.lamports)).toEqual([700_000_000n, 100_000_000n]);
  });
  it('is held to the same limit as any buy: above the server\'s max per buy it is skipped', async () => {
    const a = user('alice');
    calloutCopy(a, { buySol: 15 });
    await engine.onCallout(1, MINT); await engine.idle();
    expect(ex.buys).toHaveLength(0);
    expect(store.events(a)[0]!.message).toMatch(/above the server limit/);
  });
});

describe('how many bought, and what keeps their wallets ready', () => {
  it('counts the positions really opened, not the copies that were asked', async () => {
    const ok = user('ok'); const none = user('none', false); const held = user('held');
    calloutCopy(ok); calloutCopy(none); calloutCopy(held);
    await engine.onCallout(1, OTHER); await engine.idle(); // `held` buys OTHER first
    ex.buys.length = 0;
    store.activePositions(held).forEach((p) => store.updatePosition(p.id, { status: 'open' }));
    expect(await engine.onCallout(2, MINT)).toBe(2);
  });
  it('says so when the server is stopping, so nothing is sent as if it bought', async () => {
    const a = user('alice'); calloutCopy(a);
    engine.stop();
    expect(await engine.onCallout(1, MINT)).toBe(-1);
    expect(ex.buys).toHaveLength(0);
  });
  it('keeps the SOL balance of a user who has only callouts ready, like any copy', async () => {
    const a = user('alice'); calloutCopy(a);
    let reads = 0;
    ex.solBalance = async () => { reads++; return 10n * SOL; };
    await engine.keepBalancesFresh();
    expect(reads).toBe(1);
  });
});

describe('the list of callouts', () => {
  it('keeps the latest callouts, newest first, with who sent them', () => {
    const one = store.insertCallout({ mint: MINT, text: `https://pump.fun/coin/${MINT}`, now: 1_000 });
    const two = store.insertCallout({ mint: OTHER, text: OTHER, now: 2_000 });
    expect(two).toBeGreaterThan(one);
    expect(store.recentCallouts(10).map((c) => c.mint)).toEqual([OTHER, MINT]);
    expect(store.recentCallouts(1)).toHaveLength(1);
  });
});
