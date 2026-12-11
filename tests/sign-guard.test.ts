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
    expect(() => guard([...budget(), createAssociatedTokenAccountIdempotentInstruction(me, wsolAta, me, NATIVE_MINT), SystemProgram.transfer({ fromPubkey: me, toPubkey: wsolAta, lamports: 7_000_000_000 }), createSyncNativeInstruction(wsolAta), program(JUPITER), createCloseAccountInstruction(wsolAta, me, me)])).not.toThrow();
  });
  it('a temporary wrapped-SOL account made in the transaction, owned by the wallet', () => {
    const temp = Keypair.generate().publicKey;
    expect(() => guard([...budget(), SystemProgram.createAccount({ fromPubkey: me, newAccountPubkey: temp, lamports: 7_002_039_280, space: 165, programId: TOKEN_PROGRAM_ID }), createInitializeAccount3Instruction(temp, NATIVE_MINT, me), program(JUPITER), createCloseAccountInstruction(temp, me, me)])).not.toThrow();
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
