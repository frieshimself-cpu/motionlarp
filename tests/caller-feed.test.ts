// Following a pump.fun caller: a copy whose "leader" is a caller (not a wallet) buys the moment that caller's callout
// shows on pump.fun's public New feed, with the copy's own buy size, fees and sell rules.
import { beforeEach, describe, expect, it } from 'vitest';
import { Keypair } from '@solana/web3.js';
import { Engine } from '../src/engine/engine.js';
import type { Executor, FillResult, TradeRequest } from '../src/engine/executor.js';
import { CALLER_PREFIX, CALLOUT_LEADER, SettingsError, isCallerLeader, isCallout, validateSettings } from '../src/engine/settings.js';
import { CalloutFeed, parseFeed } from '../src/callout-feed.js';
import { Store } from '../src/store.js';

const MINT = 'EYS1CfL4EM8UXfAeuffB1mKKBJJHr1MnPeMvSzuopump';
const MINT2 = 'Gygj9QQby4j2jryqyqBHvLP7ctv2SaANgh4sCb69BUpA';
const SOL = 1_000_000_000n;

class FakeExecutor implements Executor {
  buys: (TradeRequest & { lamports: bigint })[] = [];
  async buy(req: TradeRequest & { lamports: bigint }): Promise<FillResult> { this.buys.push(req); return { ok: true, signature: `B${this.buys.length}`, tokens: req.lamports, lamports: req.lamports, simulated: true }; }
  async sell(req: TradeRequest & { tokens: bigint }): Promise<FillResult> { return { ok: true, signature: 'S', tokens: req.tokens, lamports: req.tokens, simulated: true }; }
  async quoteSell(_m: string, t: bigint) { return t; }
  async solBalance() { return 10n * SOL; }
  async tokenBalance() { return 0n; }
  isLive() { return false; }
}

/** One element of `coins` as pump.fun's feed serves it (only the fields we read). */
const item = (o: { wallet?: string; id: string; mint?: string; user?: string; userId?: string; x?: string | null; at: number; chain?: string; kind?: string }) => ({
  coinMint: o.mint ?? MINT, chain: o.chain ?? 'solana',
  position: { userId: o.userId ?? 'uid-1', userName: o.user ?? 'Dearshrimp', walletAddress: o.wallet ?? null, xUsername: o.x ?? null, contentKind: o.kind ?? 'callout', callout: { calloutId: o.id, calloutTimestamp: new Date(o.at).toISOString() } },
  contentKind: o.kind ?? 'callout',
});

let store: Store; let ex: FakeExecutor; let clock: number; let engine: Engine;
const wallets = new Map<number, Keypair>();
function user(name: string): number { const id = store.createUser(name, 'x'); const kp = Keypair.generate(); wallets.set(id, kp); store.setWallet(id, kp.publicKey.toBase58(), 'enc'); return id; }
const follow = (uid: number, handle: string, patch: Record<string, unknown> = {}) => store.createCopy(uid, validateSettings({ leader: CALLER_PREFIX + handle, buySol: 7, ...patch }));

beforeEach(() => {
  store = new Store(':memory:'); ex = new FakeExecutor(); clock = 1_000_000; wallets.clear();
  engine = new Engine({ store, executor: ex, walletFor: (id) => wallets.get(id) ?? null, now: () => clock, priceMs: 0, maxSolPerBuy: 10, feeReserveSol: 0.01 });
});

describe('a copy that follows a caller', () => {
  it('is valid without a wallet, with the handle lower-cased, and is a callout kind of copy', () => {
    const s = validateSettings({ leader: ' caller:DearShrimp ', buySol: 7 });
    expect(s.leader).toBe('CALLER:dearshrimp');
    expect(isCallerLeader(s.leader)).toBe(true);
    expect(isCallout(s)).toBe(true);
    expect(s.minLeaderBuySol).toBe(0);
    expect(s.sell.mirror.enabled).toBe(false);
    expect(s.name).not.toBe('');
  });
  it('refuses an empty or odd handle', () => {
    for (const bad of ['CALLER:', 'CALLER:   ', 'CALLER:a b', 'CALLER:<script>', 'CALLER:' + 'x'.repeat(70)]) expect(() => validateSettings({ leader: bad, buySol: 1 }), bad).toThrow(SettingsError);
  });
  it('is not a wallet to watch', () => {
    const uid = user('a'); follow(uid, 'dearshrimp');
    expect(store.watchedLeaders()).toEqual([]);
    expect(store.enabledCallerHandles()).toEqual(['dearshrimp']);
  });
  it('buys the called coin at once, with its own size, and says who called it', async () => {
    const uid = user('a'); follow(uid, 'dearshrimp', { buySol: 7 });
    const n = await engine.onCallout('pf-1', MINT, CALLER_PREFIX + 'dearshrimp');
    expect(n).toBe(1);
    expect(ex.buys).toHaveLength(1);
    expect(ex.buys[0]!.lamports).toBe(7n * SOL);
    expect(ex.buys[0]!.mint).toBe(MINT);
    expect(store.events(uid, 10).some((e) => /dearshrimp called it out/.test(e.message))).toBe(true);
  });
  it('is not bought by a copy of another caller, nor by the owner\'s manual callouts, and vice versa', async () => {
    const a = user('a'); follow(a, 'someoneelse');
    const b = user('b'); store.createCopy(b, validateSettings({ leader: CALLOUT_LEADER, buySol: 1 }));
    expect(await engine.onCallout('pf-2', MINT, CALLER_PREFIX + 'dearshrimp')).toBe(0);
    expect(ex.buys).toHaveLength(0);
    const c = user('c'); follow(c, 'dearshrimp');
    expect(await engine.onCallout(1, MINT2)).toBe(1); // the manual one: only the CALLOUT copy buys
    expect(ex.buys).toHaveLength(1);
    expect(ex.buys[0]!.lamports).toBe(1n * SOL);
  });
  it('the same callout twice buys once', async () => {
    const uid = user('a'); follow(uid, 'dearshrimp');
    await engine.onCallout('pf-3', MINT, CALLER_PREFIX + 'dearshrimp');
    await engine.onCallout('pf-3', MINT, CALLER_PREFIX + 'dearshrimp');
    expect(ex.buys).toHaveLength(1);
  });
});

describe('reading pump.fun\'s feed', () => {
  it('takes real callouts on Solana, names the caller every way it is known, and skips reposts and other chains', () => {
    const feed = { coins: [item({ id: 'c1', at: 5 }), item({ id: 'c2', at: 6, kind: 'repost' }), item({ id: 'c3', at: 7, chain: 'base' }), item({ id: 'c4', at: 8, x: 'TheKol' })] };
    const got = parseFeed(feed);
    expect(got.map((c) => c.id)).toEqual(['c1', 'c4']);
    expect(got[0]!.handles).toEqual(['dearshrimp', 'uid-1']);
    expect(got[1]!.handles).toContain('thekol');
    expect(got[1]!.mint).toBe(MINT);
    expect(parseFeed({ nothing: true })).toEqual([]);
    expect(parseFeed(null)).toEqual([]);
  });
  it('drops items with a missing or invalid coin address', () => {
    expect(parseFeed({ coins: [item({ id: 'x', mint: 'nope', at: 1 })] })).toEqual([]);
  });
});

describe('following a caller by their wallet', () => {
  const W = 'CnPWKinPe6ZomPrVUZkqm23UgSPXN4bP9Y47MvAhK5bR';
  it('the feed names the caller by wallet too', () => {
    expect(parseFeed({ coins: [item({ id: 'w1', at: 1, wallet: W })] })[0]!.handles).toContain(W.toLowerCase());
  });
  it('a copy made from just the wallet address buys when that wallet\'s owner calls a coin out', async () => {
    const uid = user('a');
    const s = validateSettings({ leader: CALLER_PREFIX + W, buySol: 7 });
    expect(s.leader).toBe(CALLER_PREFIX + W.toLowerCase());
    store.createCopy(uid, s);
    const feed = new CalloutFeed({ store, engine, fetchPage: async () => ({ coins: [item({ id: 'w2', at: clock - 800, wallet: W, user: 'Whoever' })] }), now: () => clock, maxAgeMs: 45_000 });
    await feed.poll();
    expect(ex.buys).toHaveLength(1);
    expect(ex.buys[0]!.lamports).toBe(7n * SOL);
  });
});

describe('the feed loop', () => {
  const run = async (pages: unknown[], opts: { now?: number } = {}) => {
    let i = 0;
    const fetchPage = async () => pages[Math.min(i++, pages.length - 1)];
    const feed = new CalloutFeed({ store, engine, fetchPage, now: () => opts.now ?? clock, maxAgeMs: 45_000 });
    return feed;
  };
  it('buys a fresh callout of a followed caller once, however many polls show it', async () => {
    const uid = user('a'); follow(uid, 'dearshrimp');
    const page = { coins: [item({ id: 'c1', at: clock - 3_000 })] };
    const feed = await run([page]);
    await feed.poll(); await feed.poll(); await feed.poll();
    expect(ex.buys).toHaveLength(1);
  });
  it('leaves old callouts alone (a restart or a late enable must not buy what was called minutes ago)', async () => {
    const uid = user('a'); follow(uid, 'dearshrimp');
    const feed = await run([{ coins: [item({ id: 'old', at: clock - 120_000 })] }]);
    await feed.poll();
    expect(ex.buys).toHaveLength(0);
  });
  it('does nothing when nobody follows the caller, and fetches nothing when nobody follows anyone', async () => {
    let fetched = 0;
    const feed = new CalloutFeed({ store, engine, fetchPage: async () => { fetched++; return { coins: [item({ id: 'c1', at: clock })] }; }, now: () => clock, maxAgeMs: 45_000 });
    await feed.poll();
    expect(fetched).toBe(0);
    const uid = user('a'); follow(uid, 'somebody');
    await feed.poll();
    expect(fetched).toBe(1);
    expect(ex.buys).toHaveLength(0);
  });
  it('matches the caller by user id or X name too, case-insensitively', async () => {
    const a = user('a'); follow(a, 'uid-1');
    const b = user('b'); follow(b, 'thekol');
    const feed = await run([{ coins: [item({ id: 'c1', at: clock - 1000, x: 'TheKol' })] }]);
    await feed.poll();
    expect(ex.buys).toHaveLength(2);
  });
  it('survives a failing fetch and keeps going', async () => {
    const uid = user('a'); follow(uid, 'dearshrimp');
    let n = 0;
    const feed = new CalloutFeed({ store, engine, fetchPage: async () => { if (n++ === 0) throw new Error('boom'); return { coins: [item({ id: 'c1', at: clock - 500 })] }; }, now: () => clock, maxAgeMs: 45_000 });
    await expect(feed.poll()).resolves.toBeUndefined();
    await feed.poll(); // (right after a failure the feed is left alone for a moment: nothing is read)
    expect(n).toBe(1);
    clock += 3_000;
    await feed.poll();
    expect(ex.buys).toHaveLength(1);
  });
  it('remembers what it has acted on across a restart (the callout is a row, so a second run buys nothing)', async () => {
    const uid = user('a'); follow(uid, 'dearshrimp');
    const page = { coins: [item({ id: 'c1', at: clock - 1000 })] };
    const f1 = await run([page]); await f1.poll();
    const f2 = await run([page]); await f2.poll();
    expect(ex.buys).toHaveLength(1);
  });
});
