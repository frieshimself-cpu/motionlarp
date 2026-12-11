// The signing guard: the server signs only what trades. Whatever builds a transaction (a bug, a changed library, a
// swap service answering with something else), a transaction that could move the wallet's funds anywhere but into the
// trade, the platform fee or a network tip is refused before it is signed.
import { describe, expect, it } from 'vitest';
import {
  ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, TransactionInstruction, TransactionMessage, VersionedTransaction, type AddressLookupTableAccount,
} from '@solana/web3.js';
import {
  createApproveInstruction, createAssociatedTokenAccountIdempotentInstruction, createCloseAccountInstruction, createInitializeAccount3Instruction,
  createSetAuthorityInstruction, createSyncNativeInstruction, createTransferInstruction, AuthorityType, getAssociatedTokenAddressSync, NATIVE_MINT, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID,
} from '@solana/spl-token';
import { assertSafeToSign, UnsafeTransactionError } from '../src/tx/guard.js';
import { signTx } from '../src/tx/sign.js';
import { SENDER_TIP_ACCOUNTS } from '../src/tx/tip.js';

const wallet = Keypair.generate();
const me = wallet.publicKey;
const attacker = Keypair.generate().publicKey;
const feeWallet = Keypair.generate().publicKey;
const PUMP = new PublicKey('6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P');
const PUMPSWAP = new PublicKey('pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA');
const JUPITER = new PublicKey('JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4');
const MINT = new PublicKey('EYS1CfL4EM8UXfAeuffB1mKKBJJHr1MnPeMvSzuopump');
const TIP = new PublicKey(SENDER_TIP_ACCOUNTS[0]!);
const ALLOWED = { feeWallet: feeWallet.toBase58() };

const tx = (ixs: TransactionInstruction[], tables: AddressLookupTableAccount[] = []) =>
  new VersionedTransaction(new TransactionMessage({ payerKey: me, recentBlockhash: Keypair.generate().publicKey.toBase58(), instructions: ixs }).compileToV0Message(tables));
const guard = (ixs: TransactionInstruction[], tables: AddressLookupTableAccount[] = []) => assertSafeToSign(tx(ixs, tables), me, ALLOWED);
const program = (id: PublicKey, data = 0) => new TransactionInstruction({ programId: id, keys: [{ pubkey: me, isSigner: true, isWritable: true }, { pubkey: MINT, isSigner: false, isWritable: true }], data: Buffer.from([data]) });
const budget = () => [ComputeBudgetProgram.setComputeUnitLimit({ units: 120_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1000 })];
const wsolAta = getAssociatedTokenAddressSync(NATIVE_MINT, me, true);

describe('what is signed', () => {
  it('a pump.fun buy: priority fee, the coin account, the trade, our fee, the tip', () => {
    expect(() => guard([...budget(), createAssociatedTokenAccountIdempotentInstruction(me, getAssociatedTokenAddressSync(MINT, me, true, TOKEN_2022_PROGRAM_ID), me, MINT, TOKEN_2022_PROGRAM_ID), program(PUMP), SystemProgram.transfer({ fromPubkey: me, toPubkey: feeWallet, lamports: 70_000_000 }), SystemProgram.transfer({ fromPubkey: me, toPubkey: TIP, lamports: 5_000_000 })])).not.toThrow();
  });
  it('a PumpSwap trade, and a sell that closes the empty coin account back to the wallet', () => {
    expect(() => guard([...budget(), program(PUMPSWAP), createCloseAccountInstruction(getAssociatedTokenAddressSync(MINT, me, true), me, me)])).not.toThrow();
  });
  it('a Jupiter swap: wrap SOL into our own wrapped-SOL account, sync, swap, close it back to the wallet', () => {
    expect(() => assertSafeToSign(tx([...budget(), createAssociatedTokenAccountIdempotentInstruction(me, wsolAta, me, NATIVE_MINT), SystemProgram.transfer({ fromPubkey: me, toPubkey: wsolAta, lamports: 7_000_000_000 }), createSyncNativeInstruction(wsolAta), jupRoute(), createCloseAccountInstruction(wsolAta, me, me)]), me, { ...ALLOWED, maxSolOutLamports: 8_000_000_000n })).not.toThrow();
  });
  it('a temporary wrapped-SOL account made in the transaction, owned by the wallet', () => {
    const temp = Keypair.generate().publicKey;
    expect(() => assertSafeToSign(tx([...budget(), SystemProgram.createAccount({ fromPubkey: me, newAccountPubkey: temp, lamports: 7_002_039_280, space: 165, programId: TOKEN_PROGRAM_ID }), createInitializeAccount3Instruction(temp, NATIVE_MINT, me), jupRoute(), createCloseAccountInstruction(temp, me, me)]), me, { ...ALLOWED, maxSolOutLamports: 8_000_000_000n })).not.toThrow();
  });
});

describe('what is refused', () => {
  const refused = (ixs: TransactionInstruction[], why: RegExp, tables: AddressLookupTableAccount[] = []) => {
    expect(() => guard(ixs, tables)).toThrow(UnsafeTransactionError);
    expect(() => guard(ixs, tables)).toThrow(why);
  };
  it('SOL sent anywhere but our fee wallet, a tip account or our own wrapped-SOL account', () => {
    refused([...budget(), program(PUMP), SystemProgram.transfer({ fromPubkey: me, toPubkey: attacker, lamports: 5_000_000_000 })], /sends SOL to/);
    refused([SystemProgram.transfer({ fromPubkey: me, toPubkey: Keypair.generate().publicKey, lamports: 1 })], /sends SOL to/);
  });
  it('a transfer with a seed, a nonce withdrawal, taking over the wallet account, or making room in it', () => {
    refused([SystemProgram.transfer({ basePubkey: me, fromPubkey: Keypair.generate().publicKey, toPubkey: attacker, lamports: 1, seed: 'x', programId: SystemProgram.programId })], /with a seed/);
    refused([SystemProgram.nonceWithdraw({ noncePubkey: Keypair.generate().publicKey, authorizedPubkey: me, toPubkey: attacker, lamports: 1 })], /nonce/);
    refused([SystemProgram.assign({ accountPubkey: me, programId: attacker })], /takes over|changes the owner/);
    refused([SystemProgram.allocate({ accountPubkey: me, space: 1 })], /takes over|changes the owner|allocates/);
  });
  it('an account made with a lot of SOL and not for a wallet-owned token account', () => {
    refused([SystemProgram.createAccount({ fromPubkey: me, newAccountPubkey: Keypair.generate().publicKey, lamports: 5_000_000_000, space: 0, programId: SystemProgram.programId })], /funds a new account/);
    // (a token-owned account that is never set up for the wallet could be taken over by whoever sets it up)
    refused([SystemProgram.createAccount({ fromPubkey: me, newAccountPubkey: Keypair.generate().publicKey, lamports: 5_000_000_000, space: 165, programId: TOKEN_PROGRAM_ID })], /funds a new account/);
    // (…or set up for someone else)
    const temp = Keypair.generate().publicKey;
    refused([SystemProgram.createAccount({ fromPubkey: me, newAccountPubkey: temp, lamports: 5_000_000_000, space: 165, programId: TOKEN_PROGRAM_ID }), createInitializeAccount3Instruction(temp, NATIVE_MINT, attacker)], /funds a new account|owner/);
  });
  it('tokens handed to someone, an approval, a changed authority, a coin account closed into another wallet', () => {
    const ata = getAssociatedTokenAddressSync(MINT, me, true);
    refused([createTransferInstruction(ata, getAssociatedTokenAddressSync(MINT, attacker), me, 1n)], /token transfer/);
    refused([createApproveInstruction(ata, attacker, me, 1_000_000n)], /token instruction/);
    refused([createSetAuthorityInstruction(ata, me, AuthorityType.AccountOwner, attacker)], /token instruction/);
    refused([createCloseAccountInstruction(ata, attacker, me)], /closes a token account into/);
    refused([createInitializeAccount3Instruction(Keypair.generate().publicKey, MINT, attacker)], /owner/);
  });
  it('a program that is not on the list (it could move the wallet\'s funds by itself)', () => {
    refused([...budget(), program(attacker)], /program/);
  });
  it('an instruction on the system or token program that reads accounts the transaction does not list itself', () => {
    const table = { key: Keypair.generate().publicKey, state: { deactivationSlot: 0n, lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, authority: undefined, addresses: [attacker, feeWallet] }, isActive: () => true } as unknown as AddressLookupTableAccount;
    // a transfer whose destination sits in a lookup table: it cannot be checked
    const ix = SystemProgram.transfer({ fromPubkey: me, toPubkey: attacker, lamports: 1 });
    refused([ix], /lookup table|sends SOL to/, [table]);
  });
});

describe('the guard stands in front of the signature', () => {
  it('a refused transaction is not signed at all', () => {
    const bad = tx([...budget(), SystemProgram.transfer({ fromPubkey: me, toPubkey: attacker, lamports: 1_000_000_000 })]);
    expect(() => signTx(bad, [wallet], ALLOWED)).toThrow(UnsafeTransactionError);
    expect(bad.signatures[0]!.every((b) => b === 0)).toBe(true);
  });
  it('an allowed transaction is signed as before', () => {
    const good = tx([...budget(), program(PUMP), SystemProgram.transfer({ fromPubkey: me, toPubkey: feeWallet, lamports: 1 })]);
    signTx(good, [wallet], ALLOWED);
    expect(good.signatures[0]!.some((b) => b !== 0)).toBe(true);
  });
  it('costs microseconds, not milliseconds', () => {
    const t = tx([...budget(), createAssociatedTokenAccountIdempotentInstruction(me, wsolAta, me, NATIVE_MINT), program(PUMP), SystemProgram.transfer({ fromPubkey: me, toPubkey: feeWallet, lamports: 1 }), SystemProgram.transfer({ fromPubkey: me, toPubkey: TIP, lamports: 1 })]);
    for (let i = 0; i < 200; i++) assertSafeToSign(t, me, ALLOWED);
    const t0 = performance.now();
    for (let i = 0; i < 2000; i++) assertSafeToSign(t, me, ALLOWED);
    expect((performance.now() - t0) / 2000).toBeLessThan(0.1); // under 0.1 ms each
  });
});

// ── the second round (from the independent review of the guard) ──────────────────────────────────────────────────────
import { createHash } from 'node:crypto';
import { addLookupTables } from '../src/tx/guard.js';

const disc = (name: string) => createHash('sha256').update(`global:${name}`).digest().subarray(0, 8);
const ata = (mint: PublicKey, owner = me, tp = TOKEN_PROGRAM_ID) => getAssociatedTokenAddressSync(mint, owner, true, tp);
const meta = (pubkey: PublicKey, isSigner = false, isWritable = true) => ({ pubkey, isSigner, isWritable });
/** A Jupiter `route` instruction (the accounts and data layout of its IDL): who signs, where the output goes, the fee. */
function jupRoute(over: { authority?: PublicKey; dest?: PublicKey; feeAccount?: PublicKey; platformFeeBps?: number; name?: string } = {}) {
  const data = Buffer.concat([disc(over.name ?? 'route'), Buffer.alloc(8), Buffer.from([over.platformFeeBps ?? 0])]);
  return new TransactionInstruction({ programId: JUPITER, data, keys: [
    meta(TOKEN_PROGRAM_ID, false, false), meta(over.authority ?? me, true), meta(wsolAta), meta(over.dest ?? ata(MINT)), meta(JUPITER, false, false),
    meta(MINT, false, false), meta(over.feeAccount ?? JUPITER, false, false), meta(Keypair.generate().publicKey, false, false), meta(JUPITER, false, false),
  ] });
}
function jupShared(over: { authority?: PublicKey; dest?: PublicKey; platformFeeBps?: number } = {}) {
  const data = Buffer.concat([disc('shared_accounts_route'), Buffer.alloc(8), Buffer.from([over.platformFeeBps ?? 0])]);
  return new TransactionInstruction({ programId: JUPITER, data, keys: [
    meta(TOKEN_PROGRAM_ID, false, false), meta(Keypair.generate().publicKey, false, false), meta(over.authority ?? me, true), meta(wsolAta), meta(Keypair.generate().publicKey), meta(Keypair.generate().publicKey),
    meta(over.dest ?? ata(MINT)), meta(NATIVE_MINT, false, false), meta(MINT, false, false), meta(JUPITER, false, false), meta(TOKEN_2022_PROGRAM_ID, false, false), meta(Keypair.generate().publicKey, false, false), meta(JUPITER, false, false),
  ] });
}

describe('Jupiter: the output goes to the wallet', () => {
  const wrap = (sol: number) => [...budget(), createAssociatedTokenAccountIdempotentInstruction(me, wsolAta, me, NATIVE_MINT), SystemProgram.transfer({ fromPubkey: me, toPubkey: wsolAta, lamports: sol }), createSyncNativeInstruction(wsolAta)];
  it('a route into the wallet\'s own account passes, in both layouts', () => {
    expect(() => guard([...wrap(1_000_000_000), jupRoute()])).not.toThrow();
    expect(() => guard([...wrap(1_000_000_000), jupShared()])).not.toThrow();
  });
  it('a route into anyone else\'s account is refused (the wallet wrapped its SOL, then it swapped out to the attacker)', () => {
    refusedWith([...wrap(9_000_000_000), jupRoute({ dest: ata(MINT, attacker) })], /output goes to/);
    refusedWith([...wrap(9_000_000_000), jupShared({ dest: ata(MINT, attacker) })], /output goes to/);
  });
  it('a route signed for another authority, with a platform fee, or of a kind this server does not use, is refused', () => {
    refusedWith([jupRoute({ authority: attacker })], /authority/);
    refusedWith([jupRoute({ platformFeeBps: 100, feeAccount: ata(MINT, attacker) })], /platform fee/);
    refusedWith([jupRoute({ name: 'set_token_ledger' })], /Jupiter instruction/);
    refusedWith([new TransactionInstruction({ programId: JUPITER, keys: [meta(me, true)], data: Buffer.from([1, 2, 3]) })], /Jupiter instruction/);
  });
});

describe('what leaves the wallet in one transaction', () => {
  it('SOL moved out beyond what the trade was meant to spend is refused, however it is sent', () => {
    const t = tx([...budget(), createAssociatedTokenAccountIdempotentInstruction(me, wsolAta, me, NATIVE_MINT), SystemProgram.transfer({ fromPubkey: me, toPubkey: wsolAta, lamports: 9_000_000_000 })]);
    expect(() => assertSafeToSign(t, me, { ...ALLOWED, maxSolOutLamports: 10_000_000_000n })).not.toThrow();
    expect(() => assertSafeToSign(t, me, { ...ALLOWED, maxSolOutLamports: 1_000_000_000n })).toThrow(/more SOL than the trade/);
  });
  it('an absurd priority fee counts too (a price of 1e12 micro-lamports per unit)', () => {
    const t = tx([ComputeBudgetProgram.setComputeUnitLimit({ units: 120_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000_000_000_000n }), program(PUMP)]);
    expect(() => assertSafeToSign(t, me, { ...ALLOWED, maxSolOutLamports: 1_000_000_000n })).toThrow(/more SOL than the trade/);
    const ok = tx([ComputeBudgetProgram.setComputeUnitLimit({ units: 120_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 8_333_333n }), program(PUMP)]);
    expect(() => assertSafeToSign(ok, me, { ...ALLOWED, maxSolOutLamports: 1_000_000_000n })).not.toThrow();
  });
  it('without a stated amount the server\'s own limit per buy (plus fees) is the cap', () => {
    const big = tx([SystemProgram.transfer({ fromPubkey: me, toPubkey: TIP, lamports: 500_000_000_000 })]);
    expect(() => assertSafeToSign(big, me, ALLOWED)).toThrow(/more SOL than the trade/);
  });
});

describe('accounts made for the wallet', () => {
  it('an associated token account is created for the wallet, by the wallet, with a real token program', () => {
    expect(() => guard([createAssociatedTokenAccountIdempotentInstruction(me, ata(MINT), me, MINT)])).not.toThrow();
  });
  it('one owned by someone else, one with a program of the attacker\'s, and "recover nested" are refused', () => {
    refusedWith([createAssociatedTokenAccountIdempotentInstruction(me, ata(MINT, attacker), attacker, MINT)], /associated token account/);
    refusedWith([createAssociatedTokenAccountIdempotentInstruction(me, ata(MINT), me, MINT, attacker)], /associated token account/);
    refusedWith([new TransactionInstruction({ programId: new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'), data: Buffer.from([2]), keys: [meta(ata(MINT)), meta(MINT, false, false), meta(ata(MINT, attacker)), meta(attacker), meta(MINT, false, false), meta(me, true), meta(TOKEN_PROGRAM_ID, false, false)] })], /associated token account/);
  });
  it('an account made with a seed is only ever a token account set up for the wallet', () => {
    const base = me;
    const seeded = (owner: PublicKey) => SystemProgram.createAccountWithSeed({ fromPubkey: me, basePubkey: base, seed: 'wsol', newAccountPubkey: Keypair.generate().publicKey, lamports: 2_000_000, space: 165, programId: owner });
    refusedWith([seeded(attacker)], /funds a new account/);
  });
  it('malformed instruction data is a refusal, not a crash', () => {
    const bad = new TransactionInstruction({ programId: SystemProgram.programId, keys: [meta(me, true), meta(attacker)], data: Buffer.concat([Buffer.from([3, 0, 0, 0]), Buffer.alloc(32), Buffer.from([255, 255, 255, 255, 255, 255, 255, 127])]) });
    expect(() => guard([bad])).toThrow(UnsafeTransactionError);
  });
});

describe('lookup tables', () => {
  const table = (addresses: PublicKey[]) => ({ key: Keypair.generate().publicKey, state: { deactivationSlot: 0xffffffffffffffffn, lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, authority: undefined, addresses }, isActive: () => true }) as unknown as AddressLookupTableAccount;
  it('a fee or tip account that sits in one of the tables the transaction was built with is still checked, and passes', () => {
    const t = table([feeWallet, TIP]);
    const built = tx([...budget(), program(PUMP), SystemProgram.transfer({ fromPubkey: me, toPubkey: feeWallet, lamports: 1 }), SystemProgram.transfer({ fromPubkey: me, toPubkey: TIP, lamports: 1 })], [t]);
    expect(() => assertSafeToSign(built, me, ALLOWED)).toThrow(/lookup table/); // unknown tables: not checkable
    addLookupTables(built, [t]);
    expect(() => assertSafeToSign(built, me, ALLOWED)).not.toThrow();
  });
  it('an attacker\'s account in a table is resolved and refused', () => {
    const t = table([attacker]);
    const built = tx([SystemProgram.transfer({ fromPubkey: me, toPubkey: attacker, lamports: 1 })], [t]);
    addLookupTables(built, [t]);
    expect(() => assertSafeToSign(built, me, ALLOWED)).toThrow(/sends SOL to/);
  });
});

describe('log mode', () => {
  it('only logs what it would refuse, malformed instructions included, and signs', () => {
    process.env.SIGN_GUARD = 'log';
    try {
      const bad = tx([SystemProgram.transfer({ fromPubkey: me, toPubkey: attacker, lamports: 1 })]);
      signTx(bad, [wallet], ALLOWED);
      expect(bad.signatures[0]!.some((b) => b !== 0)).toBe(true);
    } finally { delete process.env.SIGN_GUARD; }
  });
});

function refusedWith(ixs: TransactionInstruction[], why: RegExp) {
  expect(() => guard(ixs)).toThrow(UnsafeTransactionError);
  expect(() => guard(ixs)).toThrow(why);
}
