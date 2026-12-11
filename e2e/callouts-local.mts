// Local end-to-end check of the Callouts tab: a throwaway server (paper executor, in-memory database) on a free port and
// a headless browser. Nothing here touches the live site.
import { createRequire } from 'node:module';
import { Keypair } from '@solana/web3.js';
const W = process.cwd(); // run from the repository root: npx tsx e2e/callouts-local.mts
const require = createRequire(`${W}/package.json`);
const { chromium } = require('playwright');
const { createApp } = await import(`${W}/src/http/app.ts`);
const { Engine } = await import(`${W}/src/engine/engine.ts`);
const { Store } = await import(`${W}/src/store.ts`);
const OUT = process.env.OUT ?? '/tmp';
const MINT = 'EYS1CfL4EM8UXfAeuffB1mKKBJJHr1MnPeMvSzuopump';
const buys: unknown[] = [];
const executor = {
  buy: async (r: any) => { buys.push({ mint: r.mint, lamports: String(r.lamports), slippage: r.slippagePct }); return { ok: true, signature: 'B1', tokens: 1_000_000n, lamports: r.lamports, simulated: true }; },
  sell: async (r: any) => ({ ok: true, signature: 'S1', tokens: r.tokens, lamports: r.tokens, simulated: true }),
  quoteSell: async (_m: string, t: bigint) => t, solBalance: async () => 5_000_000_000n, tokenBalance: async () => 0n, isLive: () => false,
};
const store = new Store(':memory:');
const kps = new Map<number, ReturnType<typeof Keypair.generate>>();
const engine = new Engine({ store, executor: executor as any, walletFor: (id) => kps.get(id) ?? null, priceMs: 500, maxSolPerBuy: 10, feeReserveSol: 0.01 });
const server = createApp({ store, engine, executor: executor as any, masterKey: '11'.repeat(32), secureCookies: false, forgetWallet: () => {}, serverInfo: () => ({ live: false, maxSolPerBuy: 10, watching: 0, mode: 'test' }), adminPassword: 'correct horse battery', feeBpsFor: () => 0, presetsFor: undefined } as any);
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${(server.address() as any).port}`;
const ok = (name: string, cond: boolean, extra?: unknown) => { console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${cond ? '' : ` ${JSON.stringify(extra)}`}`); if (!cond) process.exitCode = 1; };

// an account with a wallet, made through the API the page uses
async function api(method: string, path: string, body?: unknown, cookie = '') {
  const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', 'x-requested-with': 'motionlarp', cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { res, json: await res.json().catch(() => ({})) as any, cookie: res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ') };
}
const adm = await api('POST', '/api/admin/login', { password: 'correct horse battery' });
const lic = await api('POST', '/api/admin/licenses', { label: 'Tom' }, adm.cookie);
const tom = await api('POST', '/api/enter', { license: lic.json.key });
const uid = store.users()[0]!.id;
const kp = Keypair.generate(); kps.set(uid, kp); store.setWallet(uid, kp.publicKey.toBase58(), 'enc');

const browser = await chromium.launch();
try {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addCookies(tom.cookie.split('; ').map((kv) => { const i = kv.indexOf('='); return { name: kv.slice(0, i), value: kv.slice(i + 1), url: base }; }));
  const dialogs: string[] = [];
  const page = await ctx.newPage();
  page.on('dialog', async (d: any) => { dialogs.push(d.message()); await d.dismiss(); });
  const errors: string[] = []; page.on('pageerror', (e: any) => errors.push(String(e)));
  await page.goto(base + '/');
  await page.waitForSelector('[data-tab="callouts"]');
  ok('the user page has a Callouts tab', true);
  await page.click('[data-tab="callouts"]');
  await page.waitForSelector('#new-callout');
  await page.screenshot({ path: `${OUT}/1-callouts-off.png` });
  await page.click('#new-callout');
  await page.waitForSelector('#copy-form');
  const visible = async (sel: string) => page.locator(sel).first().isVisible();
  ok('the callout editor hides the wallet, minimum and "sell when they sell"', !(await visible('#f-leader')) && !(await visible('#f-min')) && !(await visible('[data-rule="mirror"]')));
  ok('…and shows the same buy, fees and sell rules as a copy', (await visible('#f-buy')) && (await visible('#f-slip')) && (await visible('[data-rule="timed"]')) && (await visible('[data-rule="stop"]')));
  await page.screenshot({ path: `${OUT}/2-callout-editor.png` });
  await page.fill('#f-buy', '0.4');
  await page.fill('#f-slip', '35');
  await page.click('#copy-form button[type="submit"]');
  await page.waitForSelector('.row .name', { timeout: 5000 });
  const copyText = await page.locator('.row').first().innerText();
  ok('the callout copy is saved and shown on the Callouts tab', /Callouts/.test(copyText) && /every callout/.test(copyText) && /0\.4/.test(copyText), copyText);
  await page.screenshot({ path: `${OUT}/3-callouts-on.png` });
  await page.click('[data-tab="dash"]');
  await page.waitForTimeout(400);
  ok('the Dashboard does not list the callout copy', !/every callout/.test(await page.locator('main').innerText()));

  // the owner's side
  const octx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await octx.addCookies(adm.cookie.split('; ').map((kv) => { const i = kv.indexOf('='); return { name: kv.slice(0, i), value: kv.slice(i + 1), url: base }; }));
  const admin = await octx.newPage();
  admin.on('dialog', async (d: any) => { dialogs.push(d.message()); await d.dismiss(); });
  await admin.goto(base + '/admin');
  await admin.waitForSelector('#callout-form');
  await admin.fill('#callout-text', 'hello');
  await admin.click('#callout-send');
  await admin.waitForTimeout(300);
  ok('a message with no coin is refused on the page, nothing asked', !(await admin.locator('#callout-yes').count()));
  await admin.fill('#callout-text', `look https://pump.fun/coin/${MINT}`);
  await admin.click('#callout-send');
  await admin.waitForSelector('#callout-yes');
  ok('sending asks inside the page first, naming the coin and the number of users', /EYS1/.test(await admin.locator('.note').last().innerText()) && /1 user/.test(await admin.locator('.note').last().innerText()));
  ok('nothing bought before the owner says yes', buys.length === 0);
  await admin.screenshot({ path: `${OUT}/4-admin-ask.png` });
  await admin.click('#callout-no');
  ok('Cancel buys nothing and closes the question', !(await admin.locator('#callout-yes').count()) && buys.length === 0);
  await admin.fill('#callout-text', MINT);
  await admin.click('#callout-send');
  await admin.waitForSelector('#callout-yes');
  await admin.click('#callout-yes');
  await admin.waitForFunction(() => /buying now/.test(document.body.innerText), null, { timeout: 5000 });
  await admin.waitForTimeout(800);
  ok('Yes buys the coin for the user, with their own size and slippage', buys.length === 1 && (buys[0] as any).lamports === '400000000' && (buys[0] as any).slippage === 35, buys);
  await admin.screenshot({ path: `${OUT}/5-admin-sent.png` });

  await page.click('[data-tab="callouts"]');
  await page.waitForSelector('.pos', { timeout: 8000 });
  const t = await page.locator('main').innerText();
  ok('the user sees the position and the callout in the list', /EYS1/.test(t) && /Latest callouts/.test(t));
  await page.screenshot({ path: `${OUT}/6-callouts-position.png` });
  ok('no browser popups at all', dialogs.length === 0, dialogs);
  ok('no page errors', errors.length === 0, errors);
} finally {
  await browser.close();
  server.close();
}
