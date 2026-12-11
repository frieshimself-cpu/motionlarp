// The signing guard on REAL transactions: our own pump.fun / PumpSwap builds and a real Jupiter swap response, signed
// (by a throwaway key, nothing sent). Any refusal here would be a legitimate trade the guard blocks.
import { Keypair, PublicKey } from '@solana/web3.js';
const W = process.cwd(); // run from the repository root: npx tsx e2e/guard-real.mts (reads the real chain, sends nothing)
process.env.RPC_URL ||= 'https://api.mainnet-beta.solana.com';
process.env.FEE_WALLET = '463MEnMeGyJekNZFQSTUABBEbLnvMTALbT6ZmsxAbAdq';
const { ChainExecutor } = await import(`${W}/src/engine/executor.ts`);
const { WSOL_MINT } = await import(`${W}/src/watch/parse.ts`);
const ex: any = new ChainExecutor();
const wallet = Keypair.generate();
const req = { wallet, mint: '', slippagePct: 50, priorityFeeSol: 0.001, tipSol: 0.005, live: true, feeBps: 100, lamports: 100_000_000n };
let bad = 0;
const check = async (name: string, f: () => Promise<unknown>) => {
  try { await f(); console.log('PASS', name); } catch (e: any) { bad++; console.log('FAIL', name, '-', String(e.message ?? e).slice(0, 300)); }
};
const coins: [string, string][] = [['PumpSwap (graduated)', 'ARjzQgzTnX2K4MvBFpwDdgskJfSndXaF7VL2xmqPbVMY'], ['pump curve (classic)', 'EYS1CfL4EM8UXfAeuffB1mKKBJJHr1MnPeMvSzuopump'], ['pump curve (Token-2022)', '9TKbd3VFaMSXsEAicD9JVQWpWwAoLi4fSgWmZL2cpump']];
for (const [label, mint] of coins) {
  await check(`${label}: buy built and signed`, async () => {
    const pool = await ex.pf.resolve(mint);
    const venue = ex.pf.venueFor(pool);
    const built = await venue.buildBuy({ pool, user: wallet.publicKey, lamportsIn: 100_000_000n, slippagePct: 50 });
    const { withFee } = await import(`${W}/src/fee.ts`);
    const ixs = withFee(built.instructions, wallet.publicKey, 100_000_000n, 100, process.env.FEE_WALLET!);
    await ex.nativeTx({ ...req, mint }, ixs.instructions, true);
  });
}
for (const [label, mint] of coins) {
  await check(`${label}: sell built and signed (the coin account closed back to the wallet)`, async () => {
    const pool = await ex.pf.resolve(mint);
    const venue = ex.pf.venueFor(pool);
    const built = await venue.buildSell({ pool, user: wallet.publicKey, tokensIn: 1_000_000n, slippagePct: 50 });
    const { withFee } = await import(`${W}/src/fee.ts`);
    const { createCloseAccountInstruction, getAssociatedTokenAddressSync } = await import('@solana/spl-token');
    const ixs = withFee(built.instructions, wallet.publicKey, built.expectedOut, 100, process.env.FEE_WALLET!);
    await ex.nativeTx({ ...req, mint }, [...ixs.instructions, createCloseAccountInstruction(getAssociatedTokenAddressSync(new PublicKey(mint), wallet.publicKey, true, pool.tokenProgram), wallet.publicKey, wallet.publicKey, [], pool.tokenProgram)], false);
  });
}
// a real Jupiter swap response (BONK), signed through the same path as a live Jupiter buy
await check('Jupiter coin (BONK): the swap Jupiter built, with our fee and tip appended, signed', async () => {
  const mint = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
  const r = await ex.jupiterTx({ ...req, mint }, WSOL_MINT, mint, 100_000_000n, () => 1_000_000n, true);
  if (!r.tx.signatures[0].some((b: number) => b !== 0)) throw new Error('not signed');
});
await check('Jupiter coin (BONK): a sell, signed', async () => {
  const mint = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
  const r = await ex.jupiterTx({ ...req, mint }, mint, WSOL_MINT, 5_000_000_000n, () => 1_000_000n, false);
  if (!r.tx.signatures[0].some((b: number) => b !== 0)) throw new Error('not signed');
});
console.log(bad === 0 ? 'ALL REAL TRANSACTIONS PASSED THE GUARD' : `${bad} REFUSED`);
