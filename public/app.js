// WalletMotion front end: no framework, no build step. State comes from /api/state every few seconds.
import { $, $$, app, modal, esc, short, fmtSol, signed, pct, cls, solscanTx, solscanAcct, coinLink, ago, hue, api, toast, brandHtml, modePill, openModal, closeModal } from '/ui.js';
import { plain, dayLabel, openPnl, closedHeading, copyNumbers } from '/figures.js';

let config = null;
let state = null;
let tab = 'dash';
let history = null;
let callouts = null;
const CALLOUT = 'CALLOUT';
const CALLER = 'CALLER:';
/** A copy that follows no wallet: the owner's pasted callouts, or a pump.fun caller. */
const isCo = (leader) => leader === CALLOUT || leader.startsWith(CALLER);
let callers = [];
let pollTimer = null;
/** The viewer's clock decides what "today" is, and on which day each trade closed: its offset now, and its time zone,
 *  whose offset may have been another one when a trade closed (summer time). */
const TZ = (() => {
  let zone = '';
  try { zone = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch { /* a browser without time zones: the offset alone */ }
  return `?tz=${-new Date().getTimezoneOffset()}${zone ? `&zone=${encodeURIComponent(zone)}` : ''}`;
})();

// ── getting in: the license key is the login ────────────────────────────
function renderAuth(error = '') {
  stopPolling();
  app.innerHTML = `
    <section class="auth"><div class="auth-in">
      ${brandHtml(config.brand)}
      <p class="tagline">Copy any wallet's trades. Your size, your fees, your exits.</p>
      <div class="card">
        <form id="auth-form" autocomplete="off">
          <div class="field"><label for="l">License key</label><input id="l" name="license" type="text" autocomplete="off" spellcheck="false" placeholder="WM-XXXX-XXXX-XXXX-XXXX" required autofocus><div class="hint">Paste the key you were given. You stay logged in on this device.</div></div>
          <button class="btn primary block" type="submit">Enter</button>
          ${error ? `<div class="err">${esc(error)}</div>` : ''}
        </form>
      </div>
      <div class="foot">Pump.fun, PumpSwap, Raydium, Meteora and more — routed automatically.</div>
    </div></section>`;
  $('#auth-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('POST', '/api/enter', { license: $('#l').value });
      await loadState();
      startPolling();
    } catch (err) {
      renderAuth(err.message);
    }
  });
}

// ── the app shell ────────────────────────────────────────────────────────
function render() {
  if (!state) return;
  const s = state;
  // Real and test kept apart here too: the real positions' profit, the test ones' beside it.
  const open = openPnl(s.positions);
  // (callouts have their own tab: the count is of the copies of wallets)
  const wallets = s.copies.filter((c) => !isCo(c.leader));
  const activeCopies = wallets.filter((c) => c.enabled).length;
  // Profit cards show real trades once there are any; until then, test trades (labelled).
  const mode = s.pnl.primary;
  const main = s.pnl[mode];
  const other = s.pnl[mode === 'live' ? 'test' : 'live'];
  const tag = mode === 'test' ? ' <span class="tag off">test</span>' : '';
  const otherNote = (v) => (other.trades ? `${mode === 'live' ? 'test' : 'live'}: ${signed(v, 3)}` : '');
  const winRate = main.trades ? `${Math.round((main.wins / main.trades) * 100)}% winners` : 'no closed trades yet';
  app.innerHTML = `
    <header class="topbar"><div class="topbar-in">
      ${brandHtml(config.brand)}
      <nav class="nav">
        <button class="${tab === 'dash' ? 'on' : ''}" data-tab="dash" title="Copy a wallet: you buy when it buys">Wallets</button>
        <button class="${tab === 'callouts' ? 'on' : ''}" data-tab="callouts" title="Copy a caller: you buy when they call a coin out on pump.fun">Callouts</button>
        <button class="${tab === 'history' ? 'on' : ''}" data-tab="history">History</button>
      </nav>
      <div class="right">
        ${modePill(s.server)}
        ${s.feeBps ? `<span class="pill" title="Platform fee on each buy and sell">Fee ${s.feeBps / 100}%</span>` : ''}
        <span class="who">${esc(s.user.username)}</span>
        <button class="btn small ghost" id="logout">Log out</button>
      </div>
    </div></header>
    <main class="page">
      <section class="grid stats">
        <div class="card stat"><div class="label">Wallet balance</div><div class="value">${s.wallet && s.wallet.sol !== null && s.wallet.sol !== undefined ? `${fmtSol(s.wallet.sol, 3)} <small>SOL</small>` : '—'}</div><div class="foot">${s.wallet ? esc(short(s.wallet.pubkey)) : 'no wallet yet'}</div></div>
        <div class="card stat"><div class="label">Profit today${tag}</div><div class="value ${cls(main.todaySol)}">${signed(main.todaySol, 3)} <small>SOL</small></div><div class="foot">last 7 days <span class="${cls(main.weekSol)}">${signed(main.weekSol, 3)}</span>${otherNote(other.todaySol) ? ` · ${otherNote(other.todaySol)}` : ''}</div></div>
        <div class="card stat"><div class="label">Profit all time${tag}</div><div class="value ${cls(main.allSol)}">${signed(main.allSol, 3)} <small>SOL</small></div><div class="foot">${main.trades} trades · ${winRate}${otherNote(other.allSol) ? ` · ${otherNote(other.allSol)}` : ''}</div></div>
        <div class="card stat"><div class="label">Open positions${open.test ? ' <span class="tag off">test</span>' : ''}</div><div class="value">${s.positions.length}</div><div class="foot"><span class="${cls(open.sol)}">${signed(open.sol)} SOL</span> unrealized${open.testSol !== null ? ` · test: ${signed(open.testSol)}` : ''} · copying ${activeCopies} of ${wallets.length}</div></div>
      </section>
      ${tab === 'history' ? renderHistory() : tab === 'callouts' ? renderCallouts() : renderDash()}
    </main>`;
  $('#logout').addEventListener('click', async () => { await api('POST', '/api/logout').catch(() => {}); state = null; renderAuth(); });
  $$('[data-tab]', app).forEach((b) => b.addEventListener('click', async () => {
    tab = b.dataset.tab;
    if (tab === 'history') history = await api('GET', `/api/history${TZ}`).catch(() => null);
    if (tab === 'callouts') callouts = await api('GET', '/api/callouts').catch(() => callouts);
    render();
  }));
  bindDash();
}

function renderDash() {
  // (callouts have their own tab)
  const coIds = new Set(state.copies.filter((c) => isCo(c.leader)).map((c) => c.id));
  const s = { ...state, copies: state.copies.filter((c) => !isCo(c.leader)), positions: state.positions.filter((p) => !isCo(p.leader)), events: state.events.filter((e) => !coIds.has(e.copyId)) };
  return `<section class="grid cols">
    <div class="stack">
      ${renderWallet()}
      <div class="card">
        <div class="card-head"><h2>Copies</h2><div class="actions">${(config.presets ?? []).map((p) => `<button class="btn small" data-preset-open="${esc(p.id)}" title="One click: the wallet, fees and sell rules filled in">${esc(p.name)} preset</button>`).join('')}<button class="btn small primary" id="new-copy">New copy</button></div></div>
        <div class="card-body flush">${s.copies.length ? s.copies.map(renderCopy).join('') : '<div class="empty"><b>No copies yet</b>Paste a wallet address, set your buy size, fees and sell rules.</div>'}</div>
      </div>
      <div class="card">
        <div class="card-head"><h2>Open positions<span class="sub">${s.positions.length}</span></h2></div>
        <div class="card-body flush">${s.positions.length ? s.positions.map(renderPosition).join('') : '<div class="empty"><b>Nothing open</b>A position appears the moment a wallet you copy buys.</div>'}</div>
      </div>
    </div>
    <div class="card">
      <div class="card-head"><h2>Activity<span class="sub">every buy, sell and skip</span></h2></div>
      <div class="card-body flush">${s.events.length ? `<ul class="feed">${s.events.map(renderEvent).join('')}</ul>` : '<div class="empty">Nothing yet.</div>'}</div>
    </div>
  </section>`;
}

function renderCallouts() {
  // The same layout as the Wallets tab: your copies (with the one-click presets), open positions, and the activity.
  const mine = state.copies.find((c) => c.leader === CALLOUT);
  const followed = state.copies.filter((c) => c.leader.startsWith(CALLER));
  const open = state.positions.filter((p) => isCo(p.leader));
  const coIds = new Set(state.copies.filter((c) => isCo(c.leader)).map((c) => c.id));
  const events = state.events.filter((e) => coIds.has(e.copyId));
  const list = callouts?.callouts ?? [];
  return `<section class="grid cols">
    <div class="stack">
      ${renderWallet()}
      <div class="card">
        <div class="card-head"><h2>Callout copies<span class="sub">${followed.length}</span></h2><div class="actions">${(config.presets ?? []).map((p) => `<button class="btn small" data-caller-preset="${esc(p.id)}" title="One click: the buy size, fees and sell rules filled in (you add the caller's wallet)">${esc(p.name)} preset</button>`).join('')}<button class="btn small primary" id="new-caller">Follow a caller</button></div></div>
        <div class="card-body flush">${followed.length ? followed.map(renderCopy).join('') : '<div class="empty"><b>No callers followed yet</b>Paste the wallet of someone who calls coins out on pump.fun. The moment they call one out, you buy it, with your own buy size, fees and sell rules.</div>'}</div>
      </div>
      <div class="card">
        <div class="card-head"><h2>Open positions<span class="sub">${open.length}</span></h2></div>
        <div class="card-body flush">${open.length ? open.map(renderPosition).join('') : '<div class="empty"><b>Nothing open</b>A position appears the moment a caller you follow calls a coin out.</div>'}</div>
      </div>
    </div>
    <div class="stack">
      <div class="card">
        <div class="card-head"><h2>Activity<span class="sub">every callout buy, sell and skip</span></h2></div>
        <div class="card-body flush">${events.length ? `<ul class="feed">${events.map(renderEvent).join('')}</ul>` : '<div class="empty">Nothing yet.</div>'}</div>
      </div>
      <div class="card">
        <div class="card-head"><h2>Owner callouts</h2><div class="actions">${mine ? '' : '<button class="btn small" id="new-callout">Turn on</button>'}</div></div>
        <div class="card-body flush">${mine ? renderCopy(mine) : '<div class="empty"><b>Off</b>Buys the coins the site owner sends out by hand.</div>'}</div>
        ${mine && list.length ? `<div class="card-body flush"><ul class="feed">${list.slice(0, 5).map((c) => `<li class="buy"><span class="ic">↗</span><div><div class="msg"><a href="${coinLink(c.mint)}" target="_blank" rel="noopener" class="mono">${esc(short(c.mint))}</a></div><div class="when">${ago(c.createdAt)}</div></div></li>`).join('')}</ul></div>` : ''}
      </div>
    </div>
  </section>`;
}

function renderWallet() {
  const w = state.wallet;
  if (!w) {
    return `<div class="card">
      <div class="card-head"><h2>Trading wallet</h2></div>
      <div class="card-body">
        <div class="note" style="margin-bottom:14px">Use a <b>fresh wallet</b> that holds only what you want to trade with — never your main wallet. The key is stored encrypted and is never shown again.</div>
        <form id="wallet-form">
          <div class="field"><label for="wk">Private key</label><textarea id="wk" class="secret" name="key" autocomplete="off" spellcheck="false" placeholder="Base58 private key, or the [12, 34, …] array exported by Phantom / solana-keygen" required></textarea></div>
          <button class="btn primary" type="submit">Import wallet</button>
        </form>
      </div>
    </div>`;
  }
  // A balance the server could not read (sol: null) is a dash, as on the top card, never "0 SOL".
  const known = w.sol !== null && w.sol !== undefined;
  return `<div class="card">
    <div class="card-head"><h2>Trading wallet</h2><div class="actions"><button class="btn small" id="copy-addr">Copy address</button><button class="btn small danger" id="remove-wallet">Remove</button></div></div>
    <div class="card-body wallet">
      <div>
        <div class="sol-big">${known ? `${fmtSol(w.sol, 4)} <small>SOL</small>` : '—'}</div>${known ? '' : '<div class="hint">The balance could not be read just now.</div>'}
        <div class="addr" style="margin-top:8px"><a href="${solscanAcct(w.pubkey)}" target="_blank" rel="noopener">${esc(w.pubkey)}</a></div>
        <div class="hint">Send SOL to this address to fund your copies.</div>
        ${(w.sol ?? 0) > 5 ? '<div class="note" style="margin-top:10px">This wallet holds more than 5 SOL. Keep only what you trade with here and move the rest to a wallet this site never sees.</div>' : ''}
      </div>
    </div>
  </div>`;
}

// Numbers a person typed are printed as typed: plain() never writes "5e-7".
const feeText = (c) => {
  const buy = `${plain(c.priorityFeeSol)}${c.tipSol ? ` + ${plain(c.tipSol)} tip` : ''}`;
  const sp = c.sellPriorityFeeSol ?? c.priorityFeeSol;
  const st = c.sellTipSol ?? c.tipSol;
  const sell = `${plain(sp)}${st ? ` + ${plain(st)} tip` : ''}`;
  return buy === sell ? `fees ${buy}` : `fees buy ${buy} · sell ${sell}`;
};

function sellTags(sell) {
  const t = [];
  if (sell.mirror.enabled) t.push(`<span class="tag">${sell.mirror.mode === 'exit' ? 'Sell all when they sell all' : `Sell when they sell${sell.mirror.mode === 'all' ? ' · all' : ''}`}</span>`);
  if (sell.timed.length) {
    const bag = sell.timedOf === 'bag';
    const last = sell.timed.length - 1;
    t.push(`<span class="tag">${sell.timed.map((x, i) => `${bag && i === last ? 'rest' : `${plain(x.percent)}%`} @ ${plain(x.afterSec)}s`).join(' → ')}${bag ? ' · of the bag' : ''}</span>`);
  }
  if (sell.stopLoss.length) t.push(`<span class="tag">Stop ${sell.stopLoss.map((l) => `−${plain(l.lossPct)}% → ${plain(l.percent)}%`).join(', ')}</span>`);
  if (sell.deadCoin.enabled) t.push(`<span class="tag">Dead coin ${plain(sell.deadCoin.idleSec)}s</span>`);
  return t.length ? t.join('') : '<span class="tag off">No automatic sells</span>';
}

function renderCopy(c) {
  const color = hue(c.leader);
  const initials = (c.name || c.leader).replace(/[^A-Za-z0-9]/g, '').slice(0, 2).toUpperCase() || '··';
  return `<div class="row ${c.enabled ? '' : 'paused'}">
    <div class="avatar" style="background:${color}">${esc(initials)}</div>
    <div class="info">
      <div class="name">${esc(c.name)} ${state.server.live ? '<span class="pill live">LIVE</span>' : '<span class="pill test">TEST</span>'}</div>
      <div class="meta">${c.leader.startsWith(CALLER) ? `calls by <b>${esc(c.leader.length - CALLER.length > 20 ? short(c.leader.slice(CALLER.length)) : c.leader.slice(CALLER.length))}</b> on pump.fun` : c.leader === CALLOUT ? 'every callout' : `<a href="${solscanAcct(c.leader)}" target="_blank" rel="noopener" class="mono">${esc(short(c.leader))}</a>`} · buy <b>${plain(c.buySol)}</b> SOL${isCo(c.leader) ? '' : ` when they buy ≥ <b>${plain(c.minLeaderBuySol)}</b> SOL`} · ${esc(feeText(c))} SOL · slippage ${plain(c.slippagePct)}%</div>
      <div class="meta">${copyNumbers(c.stats)}</div>
      <div class="tags">${sellTags(c.sell)}</div>
    </div>
    <div class="actions">
      <label class="switch" title="${c.enabled ? 'Pause' : 'Resume'}"><input type="checkbox" data-toggle="${c.id}" ${c.enabled ? 'checked' : ''} aria-label="Copy on or off"><span></span></label>
      <button class="btn small" data-edit="${c.id}">Edit</button>
    </div>
  </div>`;
}

function renderPosition(p) {
  // (a buy still on its way has none: the timed sells count from the confirmed buy)
  const next = p.status === 'open' && p.nextTimedSell ? ` · next sell ${plain(p.nextTimedSell.percent)}% in ${p.nextTimedSell.inSec}s` : '';
  return `<div class="pos">
    <div class="pos-top">
      <div>
        <div class="coin"><a href="${coinLink(p.mint)}" target="_blank" rel="noopener" class="mono">${esc(short(p.mint))}</a><span class="dim">via ${esc(p.copyName)}</span>${p.mode === 'live' ? '<span class="pill live">LIVE</span>' : '<span class="pill test">TEST</span>'}</div>
        <div class="dim" style="font-size:12px;margin-top:2px">${p.status === 'opening' ? 'buying…' : `opened ${ago(p.openedAt)}`}${next}</div>
      </div>
      <div class="big ${cls(p.pnlSol)}">${pct(p.pnlPct)}</div>
    </div>
    <div class="line"><span>Cost <b>${fmtSol(p.costSol)}</b></span><span>Value <b>${fmtSol(p.valueSol)}</b></span><span>Sold <b>${fmtSol(p.proceedsSol)}</b></span><span>P/L <b class="${cls(p.pnlSol)}">${signed(p.pnlSol)}</b></span><span>${p.heldPct.toFixed(0)}% held</span>
      ${p.status === 'open' ? `<button class="btn small danger" style="margin-left:auto" data-sell="${p.id}">Sell now</button>` : ''}</div>
    <div class="bar"><i style="width:${Math.max(0, Math.min(100, p.heldPct))}%"></i></div>
  </div>`;
}

const ICON = { buy: '↗', sell: '↘', skip: '–', error: '!', info: 'i' };
function renderEvent(e) {
  const link = e.signature ? ` <a href="${solscanTx(e.signature)}" target="_blank" rel="noopener">view</a>` : '';
  return `<li class="${esc(e.kind)}"><span class="ic">${ICON[e.kind] || '·'}</span><div><div class="msg">${esc(e.message)}${link}</div><div class="when">${ago(e.createdAt)}</div></div></li>`;
}

/** "+2.1s " in front of a sell that came within ten minutes of the buy. */
function afterBuy(p, f) {
  const ms = f.at - p.openedAt;
  return ms >= 0 && ms < 600_000 ? `+${(ms / 1000).toFixed(1)}s ` : '';
}

function renderHistory() {
  if (!history) return '<div class="card"><div class="empty">Loading…</div></div>';
  const h = history;
  const winRate = h.trades ? Math.round((h.wins / h.trades) * 100) : 0;
  const days = h.pnl.days;
  const both = days.some((d) => d.mode === 'live') && days.some((d) => d.mode === 'test');
  // Each number of the heading names what it covers: "150 real · … · the latest 200 of 250 closed positions (real and
  // test) are listed" (an older server sends no kind: its pnl.primary is the same thing).
  const head = closedHeading({ trades: h.trades, kind: h.kind ?? h.pnl.primary, shown: h.shown, closedAll: h.closedAll ?? h.trades });
  return `<div class="stack">
  <div class="card">
    <div class="card-head"><h2>Profit by day<span class="sub">closed positions, fees included</span></h2></div>
    <div class="card-body flush">${days.length ? `<div class="table-wrap"><table class="t-days">
      <thead><tr><th>Day</th>${both ? '<th></th>' : ''}<th class="num">Trades</th><th class="num">Winners</th><th class="num">Profit</th></tr></thead>
      <tbody>${days.slice(0, 60).map((d) => `<tr>
        <td>${esc(dayLabel(d.date))}</td>${both ? `<td>${d.mode === 'live' ? '<span class="pill live">LIVE</span>' : '<span class="tag off">test</span>'}</td>` : ''}
        <td class="num" data-label="Trades">${d.trades}</td><td class="num" data-label="Winners">${d.trades ? Math.round((d.wins / d.trades) * 100) : 0}%</td>
        <td class="num ${cls(d.pnlSol)}">${signed(d.pnlSol)} SOL</td></tr>`).join('')}</tbody></table></div>` : '<div class="empty"><b>No closed trades yet</b>Each day you trade gets a row here.</div>'}</div>
  </div>
  <div class="card">
    <div class="card-head"><h2>Closed positions<span class="sub">${esc(head.count)} · total <span class="${cls(h.totalPnlSol)}">${signed(h.totalPnlSol, 4)} SOL</span> · ${winRate}% winners${h.totalFeesSol ? ` · platform fees ${fmtSol(h.totalFeesSol)} SOL` : ''}${head.listed ? ` · ${esc(head.listed)}` : ''}</span></h2></div>
    <div class="card-body flush">${h.positions.length ? `<div class="table-wrap"><table class="t-closed">
      <thead><tr><th>Coin</th><th>Copy</th><th>Sells</th><th class="num">Cost</th><th class="num">Returned</th><th class="num">P/L</th><th>Closed</th></tr></thead>
      <tbody>${h.positions.map((p) => `<tr>
        <td><a class="mono" href="${coinLink(p.mint)}" target="_blank" rel="noopener">${esc(short(p.mint))}</a> ${p.mode === 'live' ? '' : '<span class="tag off">test</span>'}</td>
        <td data-label="via">${esc(p.copyName)}</td>
        <td>${p.fills.filter((f) => f.side === 'sell').map((f) => `<span class="tag">${afterBuy(p, f)}${esc(f.reason.replace('_', ' '))} ${fmtSol(f.sol)}${f.signature ? ` <a href="${solscanTx(f.signature)}" target="_blank" rel="noopener">↗</a>` : ''}</span>`).join('')}</td>
        <td class="num" data-label="Cost">${fmtSol(p.costSol)}</td><td class="num" data-label="Returned">${fmtSol(p.proceedsSol)}</td>
        <td class="num ${cls(p.pnlSol)}">${signed(p.pnlSol)}<div style="font-size:11.5px">${pct(p.pnlPct)}</div></td>
        <td class="dim" data-label="closed">${p.closedAt ? ago(p.closedAt) : ''}</td></tr>`).join('')}</tbody></table></div>` : '<div class="empty"><b>No closed positions yet</b>They show up here with every sell and the profit.</div>'}</div>
  </div></div>`;
}

function bindDash() {
  $('#new-copy')?.addEventListener('click', () => openEditor());
  $('#new-callout')?.addEventListener('click', () => openEditor(undefined, undefined, 'callout'));
  $$('[data-caller-preset]', app).forEach((b) => b.addEventListener('click', async () => { callers = (await api('GET', '/api/callers').catch(() => ({ callers: [] }))).callers; openEditor(undefined, config.presets.find((p) => p.id === b.dataset.callerPreset), 'caller'); }));
  $('#new-caller')?.addEventListener('click', async () => { callers = (await api('GET', '/api/callers').catch(() => ({ callers: [] }))).callers; openEditor(undefined, undefined, 'caller'); });
  $$('[data-preset-open]', app).forEach((b) => b.addEventListener('click', () => openEditor(undefined, config.presets.find((p) => p.id === b.dataset.presetOpen))));
  $$('[data-edit]', app).forEach((b) => b.addEventListener('click', () => openEditor(state.copies.find((c) => c.id === Number(b.dataset.edit)))));
  $$('[data-toggle]', app).forEach((el) => el.addEventListener('change', async () => {
    const c = state.copies.find((x) => x.id === Number(el.dataset.toggle));
    try {
      await api('PUT', `/api/copies/${c.id}`, { ...c, enabled: el.checked });
      toast(el.checked ? `Copying ${c.name}` : `${c.name} paused`);
      await loadState();
    } catch (err) { toast(err.message, true); el.checked = !el.checked; }
  }));
  $$('[data-sell]', app).forEach((b) => b.addEventListener('click', async () => {
    b.disabled = true;
    b.textContent = 'Selling…';
    try { const r = await api('POST', `/api/positions/${b.dataset.sell}/sell`); toast(r?.note ?? 'Sold'); } catch (err) { toast(err.message, true); }
    await loadState();
  }));
  $('#wallet-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('POST', '/api/wallet', { key: new FormData(e.target).get('key') });
      e.target.reset();
      toast('Wallet imported');
      await loadState();
    } catch (err) { toast(err.message, true); }
  });
  $('#copy-addr')?.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(state.wallet.pubkey); toast('Address copied'); } catch { toast(state.wallet.pubkey); }
  });
  $('#remove-wallet')?.addEventListener('click', async () => {
    try { await api('DELETE', '/api/wallet'); toast('Wallet removed'); await loadState(); } catch (err) { toast(err.message, true); }
  });
}

// ── copy editor ──────────────────────────────────────────────────────────
/** A number box's starting text: what was saved, written out in plain digits (the editor's check takes it back). */
const box = (v) => esc(plain(v));

function stageRow(kind, a, b, of = "of what's left") {
  const first = kind === 'timed'
    ? `<span>After</span><div class="unit"><input type="text" inputmode="decimal" min="0" step="any" value="${box(a)}" data-a aria-label="seconds"><span>sec</span></div>`
    : `<span>At −</span><div class="unit"><input type="text" inputmode="decimal" min="1" max="99" step="any" value="${box(a)}" data-a aria-label="loss percent"><span>%</span></div>`;
  return `<div class="stage" data-row="${kind}">${first}<span>sell</span><div class="unit"><input type="text" inputmode="decimal" min="0.01" max="100" step="any" value="${box(b)}" data-b aria-label="percent to sell"><span>%</span></div><span class="rest dim">${of}</span><button type="button" class="btn small ghost" data-remove aria-label="Remove">✕</button></div>`;
}

function rule(id, title, desc, on, body) {
  return `<div class="rule ${on ? '' : 'off'}" data-rule="${id}">
    <div class="head"><div><div class="t">${title}</div><div class="d">${desc}</div></div>
    <label class="switch"><input type="checkbox" data-on ${on ? 'checked' : ''} aria-label="${esc(title)} on or off"><span></span></label></div>
    <div class="body">${body}</div></div>`;
}

const OF = { left: "of what's left", bag: 'of the original bag' };

function openEditor(copy, preset, kind) {
  // A callout copy is the same settings with no wallet to follow: its wallet, minimum and "sell when they sell" are
  // out of sight (they hold their fixed values).
  const caller = copy ? copy.leader.startsWith(CALLER) : kind === 'caller';
  const callout = caller || (copy ? copy.leader === CALLOUT : kind === 'callout');
  // A preset fills everything, the buy amount included; every field can still be changed before saving.
  const d = copy || { ...config.defaults, ...(preset ? structuredClone(preset.settings) : {}), sell: structuredClone((preset?.settings ?? config.defaults).sell), ...(callout ? { leader: caller ? CALLER : CALLOUT, name: caller ? '' : 'Callouts', minLeaderBuySol: 0, ...(preset ? {} : { buySol: 0.1 }) } : {}) };
  if (callout) {
    d.sell.mirror = { ...d.sell.mirror, enabled: false };
    // A coin called out has no wallet to follow out of it: a new callout setup starts with a stop loss on (sell it all
    // at 30 % down), which can be changed or switched off like any rule.
    if (!copy && !preset && !d.sell.stopLoss.length) d.sell.stopLoss = [{ lossPct: 30, percent: 100 }];
  }
  const timedOf = d.sell.timedOf === 'bag' ? 'bag' : 'left';
  const mirrorMode = ['all', 'exit'].includes(d.sell.mirror.mode) ? d.sell.mirror.mode : 'same';
  const presets = config.presets ?? [];
  const live = state.server.live;
  const sp = d.sellPriorityFeeSol ?? d.priorityFeeSol;
  const st = d.sellTipSol ?? d.tipSol ?? 0;
  openModal(`
    <form id="copy-form" novalidate>
    <div class="modal-head"><h3>${copy ? `Edit ${esc(copy.name)}` : callout ? 'Callouts' : 'New copy'}</h3><button type="button" class="btn small ghost" id="cancel-x" aria-label="Close">✕</button></div>
    <div class="modal-body">
      ${!copy && (caller || !callout) && presets.length ? `<div class="group preset-bar">
        <div class="title">One-click setup</div>
        <div class="presets">${presets.map((p) => `<button type="button" class="btn ${preset?.id === p.id ? 'primary' : ''}" data-use-preset="${esc(p.id)}">${esc(p.name)}</button>`).join('')}
          <span class="dim" style="font-size:12.5px">${preset ? `<b>${esc(preset.name)}</b> is filled in below. Check the buy amount${caller ? ', add the caller\'s wallet' : ''} and press Start copying.` : caller ? 'Fills in the buy size, the fees and the sell rules for you.' : 'Fills in the wallet, the fees and the sell rules for you.'}</span></div>
      </div>` : ''}
      <div class="group">
        <div class="title">Who and how much</div>
        ${caller ? '<div class="hint" style="margin-bottom:10px">The moment this caller calls a coin out on pump.fun, it is bought with the settings below.</div>' : callout ? '<div class="hint" style="margin-bottom:10px">Every coin that is called out is bought with the settings below.</div>' : ''}
        ${caller ? `<div class="field" style="margin-bottom:10px"><label for="f-caller">Caller's wallet address</label><input id="f-caller" type="text" list="callers-list" value="${esc(copy ? d.leader.slice(CALLER.length) : '')}" placeholder="Paste the wallet of the person who calls coins out (a pump.fun username works too)" autocomplete="off" spellcheck="false" required><datalist id="callers-list">${callers.map((c) => `<option value="${esc(c.wallet || c.handle)}">${esc(c.handle)} · ${esc(c.symbol)} · ${c.followers} followers</option>`).join('')}</datalist><div class="hint">${callers.length ? 'Paste their wallet, or pick one who is calling coins out right now.' : 'The wallet they trade and call out from.'}</div></div>` : ''}
        <div class="row2" ${callout ? 'style="display:none"' : ''}>
          <div class="field"><label for="f-leader">${copy ? 'Wallet to copy' : 'Wallets to copy'}</label>${copy
            ? `<input id="f-leader" type="text" value="${esc(d.leader)}" placeholder="Solana wallet address" autocomplete="off" spellcheck="false" required>`
            : `<textarea id="f-leader" rows="2" style="min-height:42px" placeholder="One wallet address — or several, one per line" autocomplete="off" spellcheck="false" required>${esc(preset || callout ? d.leader : '')}</textarea><div class="hint">Several addresses make one copy each, with these same settings.</div>`}</div>
          <div class="field"><label for="f-name">Nickname</label><input id="f-name" type="text" value="${esc(d.name)}" maxlength="40" placeholder="Optional"></div>
        </div>
        <div class="row2">
          <div class="field"><label for="f-buy">Your buy</label><div class="unit"><input id="f-buy" type="text" inputmode="decimal" min="0.001" step="any" value="${box(d.buySol)}"><span>SOL</span></div><div class="hint" id="buy-hint"></div></div>
          <div class="field" ${callout ? 'style="display:none"' : ''}><label for="f-min">Only when they buy at least</label><div class="unit"><input id="f-min" type="text" inputmode="decimal" min="0" step="any" value="${box(d.minLeaderBuySol)}"><span>SOL</span></div><div class="hint">Their smaller buys are skipped.</div></div>
        </div>
      </div>

      <div class="group">
        <div class="title">Trading fees</div>
        <div class="row4">
          <div class="field"><label for="f-prio">Buy priority fee</label><div class="unit"><input id="f-prio" type="text" inputmode="decimal" min="0" max="0.1" step="any" value="${box(d.priorityFeeSol)}"><span>SOL</span></div></div>
          <div class="field"><label for="f-tip">Buy tip</label><div class="unit"><input id="f-tip" type="text" inputmode="decimal" min="0" max="0.5" step="any" value="${box(d.tipSol ?? 0)}"><span>SOL</span></div></div>
          <div class="field"><label for="f-sprio">Sell priority fee</label><div class="unit"><input id="f-sprio" type="text" inputmode="decimal" min="0" max="0.1" step="any" value="${box(sp)}"><span>SOL</span></div></div>
          <div class="field"><label for="f-stip">Sell tip</label><div class="unit"><input id="f-stip" type="text" inputmode="decimal" min="0" max="0.5" step="any" value="${box(st)}"><span>SOL</span></div></div>
        </div>
        <div class="row2">
          <div class="field"><label for="f-slip">Slippage</label><div class="unit"><input id="f-slip" type="text" inputmode="decimal" min="0.5" max="100" step="any" value="${box(d.slippagePct)}"><span>%</span></div></div>
          <div class="hint" style="align-self:center">Priority fee: paid to the network on every transaction. Tip: an extra payment to land sooner, sent through Helius Sender; 0 for none. A tip of 0.001 SOL or more uses every fast lane.</div>
        </div>
      </div>

      <div class="group">
        <div class="title">Sell rules</div>
        ${callout ? '<div style="display:none">' : ''}${rule('mirror', 'Sell when they sell', 'When the wallet sells, you sell.', d.sell.mirror.enabled,
          `<div class="seg" id="f-mirror-mode"><button type="button" data-v="same" class="${mirrorMode === 'same' ? 'on' : ''}">Same % as them</button><button type="button" data-v="all" class="${mirrorMode === 'all' ? 'on' : ''}">Sell everything</button><button type="button" data-v="exit" class="${mirrorMode === 'exit' ? 'on' : ''}">Only their full exit</button></div>
           <div class="hint" id="mirror-hint"></div>`)}${callout ? '</div>' : ''}
        ${rule('timed', 'Timed sells', 'Sell parts of your bag at set times after your buy lands.', d.sell.timed.length > 0,
          `<div class="seg" id="f-timed-of" style="margin-bottom:10px"><button type="button" data-v="left" class="${timedOf === 'left' ? 'on' : ''}">% of what's left</button><button type="button" data-v="bag" class="${timedOf === 'bag' ? 'on' : ''}">% of the original bag</button></div>
           <div class="hint" id="timed-hint" style="margin:0 0 10px"></div>
           <div id="timed-rows">${(d.sell.timed.length ? d.sell.timed : [{ afterSec: 3, percent: 25 }, { afterSec: 6, percent: 50 }, { afterSec: 9, percent: 100 }]).map((t) => stageRow('timed', t.afterSec, t.percent, OF[timedOf])).join('')}</div>
           <div class="presets"><button type="button" class="btn small" data-add="timed">Add step</button><span class="dim" style="font-size:12px">Presets</span>
             <button type="button" class="btn small ghost" data-preset="25,50,100@3">25/50/100% every 3s</button>
             <button type="button" class="btn small ghost" data-preset="50,100@10">50/100% every 10s</button>
             <button type="button" class="btn small ghost" data-preset="100@30">All after 30s</button></div>`)}
        ${rule('stop', 'Stop loss', 'Sell when the price falls below what you paid.', d.sell.stopLoss.length > 0,
          `<div id="stop-rows">${(d.sell.stopLoss.length ? d.sell.stopLoss : [{ lossPct: 30, percent: 100 }]).map((l) => stageRow('stop', l.lossPct, l.percent)).join('')}</div>
           <button type="button" class="btn small" data-add="stop">Add level</button>`)}
        ${rule('dead', 'Dead coin', 'Nobody is trading it any more: get out.', d.sell.deadCoin.enabled,
          `<div class="stage idle"><span>No trades for</span><div class="unit"><input id="f-idle" type="text" inputmode="decimal" min="5" step="1" value="${box(d.sell.deadCoin.idleSec)}"><span>sec</span></div><span>→ sell everything</span></div>`)}
      </div>

      <div class="group" style="margin-bottom:0">
        <label style="display:flex;align-items:center;gap:10px;margin:0;color:var(--text);font-size:13.5px"><span class="switch"><input type="checkbox" id="f-once" ${d.oncePerCoin ? 'checked' : ''}><span></span></span>Buy each coin only once</label>
        <div class="hint" style="margin-top:10px">${live ? 'The site is live: this copy trades with real SOL from your wallet.' : 'The site is in test mode: trades are simulated, nothing is sent.'}</div>
      </div>
      <div id="form-err"></div>
    </div>
    <div class="modal-foot">
      <div>${copy ? '<button type="button" class="btn danger" id="delete-copy">Delete</button>' : ''}</div>
      <div style="display:flex;gap:8px"><button type="button" class="btn" id="cancel">Cancel</button><button type="submit" class="btn primary">${copy ? 'Save changes' : callout ? 'Turn on callouts' : 'Start copying'}</button></div>
    </div>
    </form>`);
  const form = $('#copy-form');
  const seg = (el) => $$('button', el).forEach((b) => b.addEventListener('click', () => $$('button', el).forEach((x) => x.classList.toggle('on', x === b))));
  seg($('#f-mirror-mode'));
  seg($('#f-timed-of'));
  const MIRROR_HINT = {
    same: 'They sell 40% of their bag, you sell 40% of yours.',
    all: 'Any sell of theirs, even a small one, sells your whole bag.',
    exit: 'They sell their whole bag in one go: you sell everything. They only take a part: nothing happens.',
  };
  const TIMED_HINT = {
    left: 'Each step sells a share of what you still hold at that moment.',
    bag: 'Each step sells a share of the coins your buy received, on its own clock. The last step always sells everything that is left.',
  };
  const hints = () => {
    $('#mirror-hint').textContent = MIRROR_HINT[$('#f-mirror-mode .on').dataset.v];
    const of = $('#f-timed-of .on').dataset.v;
    $('#timed-hint').textContent = TIMED_HINT[of];
    $$('#timed-rows .rest', form).forEach((el) => { el.textContent = OF[of]; });
  };
  hints();
  // A buy above the site's limit is skipped by the server: say so here, before it is saved.
  const buyHint = () => {
    const max = state.server.maxSolPerBuy ?? config.server.maxSolPerBuy;
    const over = Number($('#f-buy').value) > max;
    const el = $('#buy-hint');
    el.className = over ? 'hint down' : 'hint';
    el.textContent = over
      ? `Above the site limit of ${plain(max)} SOL per buy: these buys are skipped until the owner raises "Max per buy" on the admin page.`
      : `Site limit ${plain(max)} SOL per buy${state.feeBps ? ` · platform fee ${state.feeBps / 100}%` : ''}`;
  };
  buyHint();
  $('#f-buy').addEventListener('input', buyHint);
  $('#f-mirror-mode').addEventListener('click', hints);
  $('#f-timed-of').addEventListener('click', hints);
  $$('[data-use-preset]', form).forEach((b) => b.addEventListener('click', () => openEditor(undefined, presets.find((p) => p.id === b.dataset.usePreset), caller ? 'caller' : undefined)));
  $$('[data-rule] [data-on]', form).forEach((cb) => cb.addEventListener('change', () => cb.closest('.rule').classList.toggle('off', !cb.checked)));
  form.addEventListener('click', (e) => {
    const t = e.target.closest('button');
    if (!t) return;
    if (t.hasAttribute('data-remove')) t.closest('.stage').remove();
    if (t.dataset.add === 'timed') $('#timed-rows').insertAdjacentHTML('beforeend', stageRow('timed', '', 100, OF[$('#f-timed-of .on').dataset.v]));
    if (t.dataset.add === 'stop') $('#stop-rows').insertAdjacentHTML('beforeend', stageRow('stop', '', 100));
    if (t.dataset.preset) {
      const [parts, every] = t.dataset.preset.split('@');
      $('#timed-rows').innerHTML = parts.split(',').map((p, i) => stageRow('timed', Number(every) * (i + 1), p, OF[$('#f-timed-of .on').dataset.v])).join('');
    }
  });
  $('#cancel').addEventListener('click', closeModal);
  $('#cancel-x').addEventListener('click', closeModal);
  $('#delete-copy')?.addEventListener('click', async () => {
    try { await api('DELETE', `/api/copies/${copy.id}`); closeModal(); toast('Copy deleted'); await loadState(); } catch (err) { toast(err.message, true); }
  });
  // Wallets this editor has already added from a list that then failed part way, and the nickname they were numbered
  // under: the next press adds the rest, numbered on.
  let added = 0;
  let addedAs = null;
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    // The answer to the last press is gone once the next one is made (it stayed on screen until the server answered).
    $('#form-err').innerHTML = '';
    const on = (id) => $(`[data-rule="${id}"] [data-on]`, form).checked;
    // An empty box is sent as empty (the server then says which box), never as 0: "after 0 s sell 100 %" would sell
    // the whole bag the moment the buy lands.
    // Every number box: a comma is the decimal point ("0,05" is 0.05, never 5), anything that is not a plain number
    // is refused with the box's name, and a required box left empty is refused (the server would put its default in).
    const bad = [];
    const parse = (el, label, empty) => {
      const t = el.value.trim().replace(',', '.');
      if (t === '') { if (empty === undefined) bad.push(`${label}: enter a number`); return empty ?? null; }
      if (!/^\d*\.?\d+$/.test(t)) { bad.push(`${label}: "${el.value.trim()}" is not a number`); return null; }
      return Number(t);
    };
    const num = (el) => parse(el, el.getAttribute('aria-label') || 'a box', null);
    const rows = (sel, a, b) => $$(sel, form).map((r) => ({ [a]: num($('[data-a]', r)), [b]: num($('[data-b]', r)) }));
    const callerName = caller ? $('#f-caller').value.trim().replace(/^@/, '') : '';
    const leaders = caller ? (callerName ? [CALLER + callerName] : []) : [...new Set($('#f-leader').value.split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean))];
    if (caller && !callerName) bad.push('Caller: paste the wallet address of the person to follow');
    if (!caller && !copy && !leaders.length) bad.push('Wallet to copy: paste the address of the wallet to copy');
    const nick = $('#f-name').value.trim();
    const body = {
      leader: copy ? (caller ? leaders[0] : copy.leader === CALLOUT ? CALLOUT : leaders[0] ?? '') : leaders[0] ?? '',
      name: nick,
      enabled: copy ? copy.enabled : true,
      buySol: parse($('#f-buy'), 'Your buy'),
      minLeaderBuySol: parse($('#f-min'), 'Only when they buy at least', 0),
      slippagePct: parse($('#f-slip'), 'Slippage'),
      priorityFeeSol: parse($('#f-prio'), 'Buy priority fee'),
      tipSol: parse($('#f-tip'), 'Buy tip', 0),
      sellPriorityFeeSol: parse($('#f-sprio'), 'Sell priority fee'),
      sellTipSol: parse($('#f-stip'), 'Sell tip', 0),
      oncePerCoin: $('#f-once').checked,
      sell: {
        mirror: { enabled: on('mirror'), mode: $('#f-mirror-mode .on').dataset.v },
        timed: on('timed') ? rows('[data-row="timed"]', 'afterSec', 'percent') : [],
        timedOf: $('#f-timed-of .on').dataset.v,
        stopLoss: on('stop') ? rows('[data-row="stop"]', 'lossPct', 'percent') : [],
        deadCoin: { enabled: on('dead'), idleSec: on('dead') ? parse($('#f-idle'), 'No trades for') : (parse($('#f-idle'), 'No trades for', 120) ?? 120) },
      },
    };
    if (bad.length) { $('#form-err').innerHTML = `<div class="err">${esc(bad.join(' · '))}</div>`; return; }
    let done = 0;
    const from = nick === addedAs ? added : 0;
    try {
      if (copy) await api('PUT', `/api/copies/${copy.id}`, body);
      else {
        // One copy per wallet, same settings; a nickname gets a number when it is shared.
        const numbered = !!nick && (leaders.length > 1 || from > 0);
        for (const [i, leader] of leaders.entries()) {
          await api('POST', '/api/copies', { ...body, leader, name: numbered ? `${nick} ${from + i + 1}` : nick });
          done++;
        }
      }
      closeModal();
      toast(copy ? 'Saved' : leaders.length > 1 ? `Copying ${leaders.length} wallets` : 'Copying started');
      await loadState();
    } catch (err) {
      const which = !copy && leaders.length > 1 ? `Wallet ${done + 1} (${short(leaders[done] ?? '')}): ` : '';
      let partial = '';
      if (done) {
        // The wallets just added leave the box: pressing Start copying again once the one that failed is corrected adds
        // only the rest (it added the first ones a second time).
        $('#f-leader').value = leaders.slice(done).join('\n');
        added = from + done;
        addedAs = nick;
        partial = `. ${done} of ${leaders.length} were added; the box now holds the ${leaders.length - done} not added yet.`;
        loadState();
      }
      $('#form-err').innerHTML = `<div class="err">${esc(which + (partial ? err.message.replace(/\.$/, '') : err.message) + partial)}</div>`;
    }
  });
  setTimeout(() => (copy || preset ? $('#f-buy') : caller ? $('#f-caller') : $('#f-leader')).focus(), 30);
}

// ── data loop ────────────────────────────────────────────────────────────
/** Polls in a row that failed: an update restarts the site in a second or two, which is not worth an error. */
let failedPolls = 0;
async function loadState() {
  try {
    state = await api('GET', `/api/state${TZ}`);
    failedPolls = 0;
    if (tab === 'history') history = await api('GET', `/api/history${TZ}`).catch(() => history);
    if (tab === 'callouts') callouts = await api('GET', '/api/callouts').catch(() => callouts);
    // Never re-draw under someone typing (the private key box above all). A switch is not typing, and neither is
    // the login form: after Enter in the key box the dashboard must replace it. Nor while text on the page is being
    // selected (to copy an address): the re-draw would drop the selection.
    const a = document.activeElement;
    const typing = a && app.contains(a) && (a.tagName === 'TEXTAREA' || (a.tagName === 'INPUT' && a.type !== 'checkbox')) && !a.closest('#auth-form');
    const sel = window.getSelection();
    const selecting = !!sel && !sel.isCollapsed && app.contains(sel.anchorNode);
    const idle = modal.hidden && !typing && !selecting && !$('#wk')?.value;
    // A new version of the site is running (an update): the page reloads itself to match, once nobody is typing.
    const running = state.server?.version;
    if (idle && running && config?.server?.version && running !== config.server.version) { location.reload(); return; }
    if (idle) redraw();
  } catch (err) {
    if (err.status === 401) { state = null; renderAuth(); return; }
    // From the third failed refresh in a row: the site is down for longer than an update's restart. Said in words a
    // person understands (it said "Failed to fetch", "request failed (502)"), and again on each failed refresh until
    // it answers.
    if (++failedPolls >= 3) toast(err.unreachable ? 'The site cannot be reached right now (an update restarts it for a few seconds, or the connection dropped): trying again every few seconds…' : err.message, true);
  }
}
/** Re-draws the page keeping where its scrolled lists were (the activity list jumped back to the top every 3 s, a
 *  sideways-scrolled History table jumped back to its left edge). */
function redraw() {
  const kept = $$('.feed, .table-wrap').map((el) => [el.scrollTop, el.scrollLeft]);
  render();
  $$('.feed, .table-wrap').forEach((el, i) => { if (kept[i]) { el.scrollTop = kept[i][0]; el.scrollLeft = kept[i][1]; } });
}
function startPolling() {
  stopPolling();
  pollTimer = setInterval(() => { if (!document.hidden) loadState(); }, 3000);
}
function stopPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
}

async function boot() {
  for (let attempt = 0; !config; attempt++) {
    try { config = await api('GET', '/api/config'); } catch {
      app.innerHTML = '<section class="auth"><div class="auth-in"><p class="tagline">Reconnecting…</p></div></section>';
      await new Promise((r) => setTimeout(r, Math.min(1500 * (attempt + 1), 8000)));
    }
  }
  document.title = `${config.brand} — copy trading`;
  if (location.pathname.startsWith('/admin')) {
    const { bootAdmin } = await import('/admin.js');
    return bootAdmin(config);
  }
  // Only "not logged in" shows the login form. Anything else (the site restarting for an update, a network blip)
  // waits and tries again, so nobody is thrown out of a session that is still good.
  for (let attempt = 0; ; attempt++) {
    try {
      state = await api('GET', `/api/state${TZ}`);
      render();
      startPolling();
      return;
    } catch (err) {
      if (err.status === 401) return renderAuth();
      app.innerHTML = `<section class="auth"><div class="auth-in">${brandHtml(config.brand)}<p class="tagline">Reconnecting…</p></div></section>`;
      await new Promise((r) => setTimeout(r, Math.min(1500 * (attempt + 1), 8000)));
    }
  }
}
boot();
