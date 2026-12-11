// Reading a callout: the coin in a pump.fun link, a bare address, or a sentence around either.
import { isWalletAddress } from './engine/settings.js';

/** Addresses that are not coins: pasted by mistake, they must never be bought. */
const NOT_COINS = new Set([
  '11111111111111111111111111111111', // System
  'So11111111111111111111111111111111111111112', // wrapped SOL
  'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
  'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
  'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL',
  'ComputeBudget111111111111111111111111111111',
  '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P', // pump.fun
  'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA', // PumpSwap
  'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', // USDC
  'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', // USDT
]);

/** The one coin address in the text, or null when there is none, or more than one different. */
export function parseCallout(text: string): string | null {
  const found = new Set<string>();
  for (const m of String(text ?? '').matchAll(/[1-9A-HJ-NP-Za-km-z]{32,44}/g)) {
    if (isWalletAddress(m[0]) && !NOT_COINS.has(m[0])) found.add(m[0]);
  }
  return found.size === 1 ? [...found][0]! : null;
}
