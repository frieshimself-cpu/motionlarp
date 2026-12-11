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
import { createHash } from 'node:crypto';
import { PublicKey, SystemProgram, type AddressLookupTableAccount, type VersionedTransaction } from '@solana/web3.js';
import { config } from '../config.js';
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

const ataCache = new Map<string, PublicKey>();
/** A wallet's associated token account for a coin, remembered (the same few come up in every transaction). */
function ataOf(mint: PublicKey, wallet: PublicKey, tokenProgram: PublicKey): PublicKey {
  const k = `${mint.toBase58()}:${wallet.toBase58()}:${tokenProgram.toBase58()}`;
  let v = ataCache.get(k);
  if (!v) { v = getAssociatedTokenAddressSync(mint, wallet, true, tokenProgram); if (ataCache.size > 5000) ataCache.clear(); ataCache.set(k, v); }
  return v;
}
const same = (a: PublicKey, b: PublicKey) => a.equals(b);
const anyOf = (a: PublicKey, list: PublicKey[]) => list.some((b) => a.equals(b));

/** The wallet's own wrapped-SOL accounts (a swap wraps SOL into one and closes it back). */
const wsolCache = new WeakMap<PublicKey, PublicKey[]>();
function ownWsol(wallet: PublicKey): PublicKey[] {
  let v = wsolCache.get(wallet);
  if (!v) { v = [getAssociatedTokenAddressSync(NATIVE_MINT, wallet, true, TOKEN_PROGRAM_ID), getAssociatedTokenAddressSync(NATIVE_MINT, wallet, true, TOKEN_2022_PROGRAM_ID)]; wsolCache.set(wallet, v); }
  return v;
}

/** The lookup tables a transaction was compiled with (the guard cannot read an account that sits in one otherwise). */
const tablesOf = new WeakMap<object, AddressLookupTableAccount[]>();
export function addLookupTables(tx: VersionedTransaction, tables: AddressLookupTableAccount[]): void {
  tablesOf.set(tx.message, tables);
}

const disc = (name: string) => createHash('sha256').update(`global:${name}`).digest().subarray(0, 8);
/** Jupiter's instructions that swap for a user, by their 8-byte tag, with where the signer and the output account sit
 *  among the instruction's accounts (its IDL): the plain routes and the shared-accounts ones. */
const JUPITER_IX = new Map<string, { authority: number; dest: number; destMint: number; altDest?: number }>();
for (const name of ['route', 'route_with_token_ledger', 'exact_out_route']) JUPITER_IX.set(disc(name).toString('hex'), { authority: 1, dest: 3, destMint: 5, altDest: 4 });
for (const name of ['shared_accounts_route', 'shared_accounts_route_with_token_ledger', 'shared_accounts_exact_out_route']) JUPITER_IX.set(disc(name).toString('hex'), { authority: 2, dest: 6, destMint: 8 });
const JUPITER = TRADING[3]!;
const PRIORITY_DEFAULT_UNITS = 1_400_000n;
const LAMPORTS_PER_SOL = 1_000_000_000n;

export interface GuardOptions {
  /** The platform fee's wallet (an address the owner set); SOL may go there. */
  feeWallet?: string;
  /** The most SOL one transaction may take out of the wallet in all (the trade's amount, the fees, the tip, rent): by
   *  default the server's limit per buy plus a SOL for fees. */
  maxSolOutLamports?: bigint;
}

/** Throws UnsafeTransactionError, saying why, unless the transaction is one this server may sign. */
export function assertSafeToSign(tx: VersionedTransaction, wallet: PublicKey, opts: GuardOptions = {}): void {
  try {
    check(tx, wallet, opts);
  } catch (err) {
    if (err instanceof UnsafeTransactionError) throw err;
    throw new UnsafeTransactionError(`a transaction instruction could not be read (${err instanceof Error ? err.message : String(err)})`);
  }
}

function check(tx: VersionedTransaction, wallet: PublicKey, opts: GuardOptions): void {
  const msg = tx.message;
  const keys = msg.staticAccountKeys;
  const fee = opts.feeWallet ? new PublicKey(opts.feeWallet) : null;
  const destinations = [wallet, ...ownWsol(wallet), ...TIPS, ...(fee ? [fee] : [])];
  const maxOut = opts.maxSolOutLamports ?? BigInt(Math.round((config.maxSolPerBuy + 1) * 1e9));
  // Accounts loaded from lookup tables, in the order the instructions index them: every table's writable ones, then
  // every table's read-only ones. Known only for the tables the transaction was built with (addLookupTables).
  const tables = tablesOf.get(msg) ?? [];
  const loaded: (PublicKey | null)[] = [];
  const lookups = msg.addressTableLookups ?? [];
  for (const kind of ['writableIndexes', 'readonlyIndexes'] as const) {
    for (const l of lookups) {
      const table = tables.find((t) => t.key.equals(l.accountKey));
      for (const i of l[kind]) loaded.push(table?.state.addresses[i] ?? null);
    }
  }
  const resolve = (index: number, what: string): PublicKey => {
    const k = index < keys.length ? keys[index] : loaded[index - keys.length];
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
    const owner = d[0] === 1 ? resolve(ix.accountKeyIndexes[2] ?? -1, 'a token account') : d[0] === 16 || d[0] === 18 ? new PublicKey(d.subarray(1, 33)) : null;
    if (owner && same(owner, wallet) && ix.accountKeyIndexes[0] !== undefined) setUpForWallet.add(ix.accountKeyIndexes[0]);
  }
  /** An account that is the wallet's own: its associated token account for the mint, or one set up for it here. */
  const walletOwns = (index: number, mintIndex: number): boolean => {
    if (setUpForWallet.has(index)) return true;
    const account = resolve(index, 'an output account');
    const mint = resolve(mintIndex, 'a mint');
    return [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID].some((tp) => same(account, ataOf(mint, wallet, tp))) || anyOf(account, ownWsol(wallet));
  };

  const view = (d: Uint8Array) => new DataView(d.buffer, d.byteOffset, d.byteLength);
  let solOut = 0n; // what leaves the wallet in this transaction, as far as its instructions say
  let unitLimit: bigint | null = null;
  let unitPrice = 0n;

  ixs.forEach((ix, n) => {
    const program = keys[ix.programIdIndex];
    if (!program) return refuse(n, 'its program is not listed in the transaction');
    const d = ix.data;
    const acct = (i: number, what: string) => resolve(ix.accountKeyIndexes[i] ?? -1, what);

    if (same(program, COMPUTE_BUDGET)) {
      if (d[0] === 2 && d.length >= 5) unitLimit = BigInt(view(d).getUint32(1, true));
      if (d[0] === 3 && d.length >= 9) unitPrice = view(d).getBigUint64(1, true);
      return;
    }
    if (anyOf(program, MEMOS)) return;

    if (same(program, ATA_PROGRAM)) {
      // create (0 or no data) or create-idempotent (1): for the wallet, by the wallet, with a real token program, at
      // the address the wallet's token account for that coin has. Nothing else ("recover nested" moves tokens).
      const kind = d.length === 0 ? 0 : d[0];
      const ok = (kind === 0 || kind === 1) && same(acct(0, 'an associated token account'), wallet) && same(acct(2, 'an associated token account'), wallet)
        && (same(acct(5, 'an associated token account'), TOKEN_PROGRAM_ID) || same(acct(5, 'an associated token account'), TOKEN_2022_PROGRAM_ID))
        && same(acct(1, 'an associated token account'), ataOf(acct(3, 'an associated token account'), wallet, acct(5, 'an associated token account')));
      if (!ok) refuse(n, 'an associated token account that is not the wallet\'s own (made for someone else, with another program, or "recover nested")');
      return;
    }

    if (same(program, JUPITER)) {
      const layout = JUPITER_IX.get(Buffer.from(d.subarray(0, 8)).toString('hex'));
      if (!layout) return refuse(n, 'a Jupiter instruction of a kind this server does not use');
      if (!same(acct(layout.authority, 'a swap'), wallet)) refuse(n, 'a swap whose authority is not the wallet');
      if (d[d.length - 1] !== 0) refuse(n, 'a swap with a platform fee (this server uses none: the fee would go to someone else)');
      const destIndex = ix.accountKeyIndexes[layout.dest];
      if (destIndex === undefined || !walletOwns(destIndex, ix.accountKeyIndexes[layout.destMint] ?? -1)) refuse(n, 'a swap whose output goes to an account that is not the wallet\'s own');
      if (layout.altDest !== undefined) {
        const alt = ix.accountKeyIndexes[layout.altDest];
        if (alt !== undefined && !same(resolve(alt, 'a swap'), JUPITER) && !walletOwns(alt, ix.accountKeyIndexes[layout.destMint] ?? -1)) refuse(n, 'a swap whose output goes to an account that is not the wallet\'s own');
      }
      return;
    }
    if (anyOf(program, TRADING)) return; // pump.fun, its fee program, PumpSwap: bounded by the cap on what leaves the wallet

    if (same(program, SystemProgram.programId)) {
      const type = d.length >= 4 ? view(d).getUint32(0, true) : -1;
      if (type === 2) { // Transfer
        const from = acct(0, 'a SOL transfer');
        const to = acct(1, 'a SOL transfer');
        if (same(from, wallet)) {
          if (!anyOf(to, destinations)) refuse(n, `sends SOL to ${to.toBase58()}, which is not the fee wallet, a tip account or the wallet's own wrapped-SOL account`);
          solOut += view(d).getBigUint64(4, true);
        }
        return;
      }
      if (type === 11) return refuse(n, 'a SOL transfer with a seed (it moves SOL out of an account the wallet controls)');
      if (type === 0 || type === 3) { // CreateAccount, CreateAccountWithSeed
        const from = acct(0, 'a new account');
        if (!same(from, wallet)) return;
        const seedLen = type === 3 ? Number(view(d).getBigUint64(4 + 32, true)) : 0;
        if (type === 3 && !(seedLen >= 0 && seedLen <= 32)) refuse(n, 'a new account with a seed that is not valid');
        const lamportsAt = type === 0 ? 4 : 4 + 32 + 8 + seedLen;
        const lamports = view(d).getBigUint64(lamportsAt, true);
        const ownerAt = lamportsAt + 16;
        const owner = new PublicKey(d.subarray(ownerAt, ownerAt + 32));
        const account = ix.accountKeyIndexes[1];
        // A token account set up for the wallet in this very transaction (wrapped SOL for a swap) may hold the trade's
        // SOL. Anything else made with a seed is refused; a plain one may hold only rent (it must sign itself).
        const forWallet = (same(owner, TOKEN_PROGRAM_ID) || same(owner, TOKEN_2022_PROGRAM_ID)) && account !== undefined && setUpForWallet.has(account);
        if (!forWallet && (type === 3 || lamports > MAX_RENT_LAMPORTS)) refuse(n, `funds a new account with ${lamports} lamports that is not a token account set up for the wallet`);
        solOut += lamports;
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

  // The priority fee is SOL out of the wallet too: price (micro-lamports per unit) times the unit limit.
  solOut += (unitPrice * (unitLimit ?? PRIORITY_DEFAULT_UNITS)) / 1_000_000n;
  if (solOut > maxOut) throw new UnsafeTransactionError(`takes ${solOut} lamports out of the wallet: more SOL than the trade (at most ${maxOut} lamports with its fees, tip and rent)`);
}

export type GuardMode = 'on' | 'log' | 'off';
/** SIGN_GUARD: "on" (default) refuses; "log" only logs what would be refused; "off" does not look. Set on the server. */
export const guardMode = (): GuardMode => {
  const v = (process.env.SIGN_GUARD ?? 'on').toLowerCase();
  return v === 'off' || v === 'log' ? v : 'on';
};
