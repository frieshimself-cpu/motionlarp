// The signing guard: the server signs only what trades. Everything signed passes through here first (src/tx/sign.ts).
// Whatever builds a transaction (a bug, a changed library, a swap service answering with something other than a swap),
// one that could move the wallet's funds anywhere but into the trade, the platform fee or a network tip is refused
// before it is signed. The wallet's keys are only used for transactions of this shape:
//
//   * priority fee, the coin's token account (made, or closed back into the wallet), the trade itself on pump.fun,
//     PumpSwap or Jupiter, our platform fee, a tip, wrapping SOL into the wallet's own wrapped-SOL account;
//   * SOL leaves the wallet only to the fee wallet, a tip account, or the wallet's own wrapped-SOL account;
//   * tokens are never handed to anyone, never approved to anyone, no authority is changed;
//   * no program that is not on the list gets the wallet's signature.
import { PublicKey, SystemProgram, type VersionedTransaction } from '@solana/web3.js';
import { getAssociatedTokenAddressSync, NATIVE_MINT, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { JITO_TIP_ACCOUNTS, SENDER_TIP_ACCOUNTS } from './tip.js';

export class UnsafeTransactionError extends Error {}

const key = (s: string) => new PublicKey(s);
const COMPUTE_BUDGET = key('ComputeBudget111111111111111111111111111111');
const ATA_PROGRAM = key('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
const MEMOS = [key('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr'), key('Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo')];
/** The programs that may get the wallet's signature besides the system and token programs: pump.fun and its fee
 *  program, PumpSwap, and Jupiter's aggregator (it calls the venues itself). */
const TRADING = [
  key('6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P'), key('pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ'),
  key('pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA'), key('JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4'),
];
const TIPS = [...SENDER_TIP_ACCOUNTS, ...JITO_TIP_ACCOUNTS].map(key);
/** What a token account made for the wallet in the same transaction may cost (rent), when it is not for a token. */
const MAX_RENT_LAMPORTS = 3_000_000n;

const same = (a: PublicKey, b: PublicKey) => a.equals(b);
const anyOf = (a: PublicKey, list: PublicKey[]) => list.some((b) => a.equals(b));

/** The wallet's own wrapped-SOL accounts (a swap wraps SOL into one and closes it back). */
const wsolCache = new WeakMap<PublicKey, PublicKey[]>();
function ownWsol(wallet: PublicKey): PublicKey[] {
  let v = wsolCache.get(wallet);
  if (!v) { v = [getAssociatedTokenAddressSync(NATIVE_MINT, wallet, true, TOKEN_PROGRAM_ID), getAssociatedTokenAddressSync(NATIVE_MINT, wallet, true, TOKEN_2022_PROGRAM_ID)]; wsolCache.set(wallet, v); }
  return v;
}

export interface GuardOptions {
  /** The platform fee's wallet (an address the owner set); SOL may go there. */
  feeWallet?: string;
}

/** Throws UnsafeTransactionError, saying why, unless the transaction is one this server may sign. */
export function assertSafeToSign(tx: VersionedTransaction, wallet: PublicKey, opts: GuardOptions = {}): void {
  const msg = tx.message;
  const keys = msg.staticAccountKeys;
  const fee = opts.feeWallet ? new PublicKey(opts.feeWallet) : null;
  const destinations = [wallet, ...ownWsol(wallet), ...TIPS, ...(fee ? [fee] : [])];
  const at = (i: number, what: string): PublicKey => {
    const k = keys[i];
    if (!k) throw new UnsafeTransactionError(`${what} reads an account from a lookup table, which cannot be checked`);
    return k;
  };
  const refuse = (n: number, why: string): never => { throw new UnsafeTransactionError(`instruction ${n + 1}: ${why}`); };

  const ixs = msg.compiledInstructions;
  // (token accounts set up for the wallet in this transaction, by account index)
  const setUpForWallet = new Set<number>();
  for (const ix of ixs) {
    const program = keys[ix.programIdIndex];
    if (!program || !(same(program, TOKEN_PROGRAM_ID) || same(program, TOKEN_2022_PROGRAM_ID))) continue;
    const d = ix.data;
    const owner = d[0] === 1 ? keys[ix.accountKeyIndexes[2] ?? -1] : d[0] === 16 || d[0] === 18 ? new PublicKey(d.subarray(1, 33)) : null;
    if (owner && same(owner, wallet) && ix.accountKeyIndexes[0] !== undefined) setUpForWallet.add(ix.accountKeyIndexes[0]);
  }

  ixs.forEach((ix, n) => {
    const program = keys[ix.programIdIndex];
    if (!program) return refuse(n, 'its program is not listed in the transaction');
    const d = ix.data;
    const acct = (i: number, what: string) => at(ix.accountKeyIndexes[i] ?? -1, what);

    if (same(program, COMPUTE_BUDGET) || same(program, ATA_PROGRAM) || anyOf(program, MEMOS) || anyOf(program, TRADING)) return;

    if (same(program, SystemProgram.programId)) {
      const type = d.length >= 4 ? new DataView(d.buffer, d.byteOffset, d.byteLength).getUint32(0, true) : -1;
      const u64 = (off: number) => new DataView(d.buffer, d.byteOffset, d.byteLength).getBigUint64(off, true);
      if (type === 2) { // Transfer
        const from = acct(0, 'a SOL transfer');
        const to = acct(1, 'a SOL transfer');
        if (same(from, wallet) && !anyOf(to, destinations)) refuse(n, `sends SOL to ${to.toBase58()}, which is not the fee wallet, a tip account or the wallet's own wrapped-SOL account`);
        return;
      }
      if (type === 11) return refuse(n, 'a SOL transfer with a seed (it moves SOL out of an account the wallet controls)');
      if (type === 0 || type === 3) { // CreateAccount, CreateAccountWithSeed
        const from = acct(0, 'a new account');
        if (!same(from, wallet)) return;
        const lamportsAt = type === 0 ? 4 : 4 + 32 + 8 + Number(u64(4 + 32)) + 0;
        const lamports = u64(lamportsAt);
        const ownerAt = type === 0 ? 4 + 8 + 8 : lamportsAt + 8 + 8;
        const owner = new PublicKey(d.subarray(ownerAt, ownerAt + 32));
        const account = ix.accountKeyIndexes[1];
        // A token account for the wallet (set up for it in this very transaction: wrapped SOL for a swap) may hold the
        // trade's SOL; anything else may hold only rent.
        const forWallet = (same(owner, TOKEN_PROGRAM_ID) || same(owner, TOKEN_2022_PROGRAM_ID)) && account !== undefined && setUpForWallet.has(account);
        if (!forWallet && lamports > MAX_RENT_LAMPORTS) refuse(n, `funds a new account with ${lamports} lamports that is not a token account set up for the wallet`);
        return;
      }
      if (type === 1 || type === 10 || type === 8 || type === 9) return refuse(n, 'changes the owner of an account, or allocates one: it takes over an account');
      return refuse(n, `a system instruction of type ${type} (a nonce, for one) is not one a trade uses`);
    }

    if (same(program, TOKEN_PROGRAM_ID) || same(program, TOKEN_2022_PROGRAM_ID)) {
      const type = d[0];
      if (type === 17 || type === 22 || type === 21) return; // SyncNative, InitializeImmutableOwner, GetAccountDataSize
      if (type === 1 || type === 16 || type === 18) { // InitializeAccount, 2, 3: only for the wallet
        const owner = type === 1 ? acct(2, 'a token account') : new PublicKey(d.subarray(1, 33));
        if (!same(owner, wallet)) refuse(n, `sets up a token account for ${owner.toBase58()}, not the wallet (the owner of the account is the wallet only)`);
        return;
      }
      if (type === 9) { // CloseAccount: the rent goes back to the wallet
        const dest = acct(1, 'closing a token account');
        if (!same(dest, wallet)) refuse(n, `closes a token account into ${dest.toBase58()}, not the wallet`);
        return;
      }
      if (type === 3 || type === 12) return refuse(n, 'a token transfer: a trade does not hand tokens to anyone');
      return refuse(n, `a token instruction (type ${type}) that approves, hands over or changes who controls tokens`);
    }

    refuse(n, `the program ${program.toBase58()} is not one this server signs for`);
  });
}

export type GuardMode = 'on' | 'log' | 'off';
/** SIGN_GUARD: "on" (default) refuses; "log" only logs what would be refused; "off" does not look. Set on the server. */
export const guardMode = (): GuardMode => {
  const v = (process.env.SIGN_GUARD ?? 'on').toLowerCase();
  return v === 'off' || v === 'log' ? v : 'on';
};
