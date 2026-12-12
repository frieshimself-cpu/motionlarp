// pump.fun's callouts, read from the public New feed the site itself shows (no key): a user "calls out" a coin and it
// appears there with who called it. A copy that follows a caller (leader `CALLER:<handle>`) buys the coin at once with
// its own size and sell rules, as a copy of a wallet buys what the wallet buys.
//
// The feed is polled about three times a second, and only while some copy follows a caller. A callout is acted on once (its id
// is remembered, and the buy is keyed by it), and only while it is fresh: a restart, or a copy switched on later, never
// buys what was called minutes ago.
import { PublicKey } from '@solana/web3.js';
import type { Engine } from './engine/engine.js';
import { CALLER_PREFIX } from './engine/settings.js';
import { log } from './log.js';
import type { Store } from './store.js';

const FEED_URL = 'https://frontend-api-v3.pump.fun/home-feed/new?pageSize=20&chain=solana&minCostBasisUsd=0&minCalloutMarketCapUsd=0';

export interface FeedCallout {
  id: string;
  mint: string;
  /** The caller by every name a copy may follow: pump.fun username, user id, X username, wallet address (lower-cased). */
  handles: string[];
  at: number; // when it was called (ms)
  /** The caller's wallet as pump.fun spells it (handles hold it lower-cased). */
  wallet: string;
  /** For the picker on the site. */
  symbol: string;
  followers: number;
  calls: number;
}

const isMint = (s: unknown): s is string => {
  if (typeof s !== 'string' || s.length < 32 || s.length > 44) return false;
  try { return new PublicKey(s).toBytes().length === 32; } catch { return false; }
};

/** The callouts in one page of the feed (reposts, quotes and other chains are not callouts to act on). */
export function parseFeed(page: unknown): FeedCallout[] {
  const coins = (page as { coins?: unknown })?.coins;
  if (!Array.isArray(coins)) return [];
  const out: FeedCallout[] = [];
  for (const c of coins) {
    try {
      const pos = c?.position;
      const co = pos?.callout;
      if (!co || (c.contentKind ?? pos.contentKind) !== 'callout' || (c.chain ?? 'solana') !== 'solana') continue;
      const id = String(co.calloutId ?? '');
      const at = Date.parse(String(co.calloutTimestamp ?? ''));
      if (!id || !Number.isFinite(at) || !isMint(c.coinMint)) continue;
      const handles = [pos.userName, pos.userId, pos.xUsername, pos.walletAddress].filter((h): h is string => typeof h === 'string' && h.length > 0).map((h) => h.toLowerCase());
      if (handles.length) out.push({ id, mint: c.coinMint, handles: [...new Set(handles)], at, wallet: typeof pos.walletAddress === 'string' ? pos.walletAddress : '', symbol: String(c.symbol ?? '').slice(0, 20), followers: Number(pos.followerCount) || 0, calls: Number(pos.totalCallouts) || 0 });
    } catch { /* an item that is not shaped like a callout is not one */ }
  }
  return out;
}

export interface FeedDeps {
  store: Store;
  engine: Engine;
  fetchPage?: () => Promise<unknown>;
  now?: () => number;
  /** Callouts older than this are left alone. */
  maxAgeMs?: number;
}

export class CalloutFeed {
  private readonly seen = new Set<string>();
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  /** After a failed read (pump.fun busy, a limit) the feed is left alone until then. */
  private pauseUntil = 0;
  /** What the last poll did, for the status page. */
  status = { polls: 0, lastOk: 0, lastError: '', acted: 0, lastLagMs: null as number | null };

  constructor(private readonly deps: FeedDeps) {}

  private get now(): number { return (this.deps.now ?? Date.now)(); }

  /** One look at the feed: buys the fresh callouts of the callers somebody follows. Never throws. */
  async poll(): Promise<void> {
    const { store, engine } = this.deps;
    const followed = new Set(store.enabledCallerHandles());
    if (!followed.size || this.now < this.pauseUntil) return;
    try {
      const page = await (this.deps.fetchPage ?? defaultFetch)();
      this.status.polls++;
      this.status.lastOk = this.now;
      const maxAge = this.deps.maxAgeMs ?? 45_000;
      for (const c of parseFeed(page)) {
        if (this.seen.has(c.id)) continue;
        this.seen.add(c.id);
        if (this.seen.size > 5000) this.seen.delete(this.seen.values().next().value as string);
        if (this.now - c.at > maxAge) continue;
        for (const h of c.handles) {
          if (!followed.has(h)) continue;
          this.status.lastLagMs = this.now - c.at;
          const n = await engine.onCallout(c.id, c.mint, CALLER_PREFIX + h);
          this.status.acted++;
          log.info('caller callout', { caller: h, mint: c.mint, copies: n, seenAfterMs: this.status.lastLagMs });
        }
      }
    } catch (err) {
      this.pauseUntil = this.now + 2_000;
      this.status.lastError = err instanceof Error ? err.message.slice(0, 160) : String(err).slice(0, 160);
      log.warn('callout feed read failed', { error: this.status.lastError });
    }
  }

  private recent: { at: number; list: FeedCallout[] } = { at: 0, list: [] };
  /** The latest callouts (any caller), for picking who to follow; read at most every 5 s. */
  async recentCallouts(): Promise<FeedCallout[]> {
    if (this.now - this.recent.at < 5000) return this.recent.list;
    const list = parseFeed(await (this.deps.fetchPage ?? defaultFetch)());
    this.recent = { at: this.now, list };
    return list;
  }

  /** Every 300 ms: the feed shows a callout about 2 s after it is made (median), so each 100 ms saved is real. */
  start(everyMs = 300): void {
    if (this.timer) return;
    const tick = async () => {
      if (!this.busy) { this.busy = true; try { await this.poll(); } finally { this.busy = false; } }
    };
    this.timer = setInterval(() => void tick(), everyMs);
    this.timer.unref?.();
  }
  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = null; }
}

async function defaultFetch(): Promise<unknown> {
  const res = await fetch(process.env.CALLER_FEED_URL || FEED_URL, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(4000) });
  if (!res.ok) throw new Error(`pump.fun feed answered ${res.status}`);
  return res.json();
}
