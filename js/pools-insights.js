// Pools page extras: "Your positions" (what you hold in each pool and how it compares with just holding the
// tokens) and a price chart for each pool, both built from the chain.
(() => {
  const $ = id => document.getElementById(id);
  const A = () => window.AFP;
  const big = v => { try { return BigInt(v || 0); } catch (e) { return 0n; } };
  const ADDR = u8 => utils.encodeBase58(u8);

  async function history(address, maxPages = 6) {
    // newest first, up to maxPages * 500 entries
    const out = []; let seq = null;
    for (let p = 0; p < maxPages; p++) {
      const params = { address, limit: 500, ascending: false, irreversible: false };
      if (seq != null) params.seq_num = String(seq);
      const r = await A().provider.call('account_history.get_account_history', params);
      const vals = (r && r.values) || [];
      out.push(...vals);
      if (vals.length < 500) break;
      seq = Math.min(...vals.map(v => +v.seq_num)) - 1;
      if (seq < 0) break;
    }
    return out;
  }
  const events = (vals, name) => {
    const C = A().CONTRACT, out = [];
    for (const v of vals) for (const e of ((v.trx && v.trx.receipt && v.trx.receipt.events) || [])) if (e.source === C && e.name === name) out.push({ e, v });
    return out;
  };

  // ---------------- Your positions ----------------
  let posFor = null, flows = {};
  async function loadFlows(addr) {
    const f = {}, vals = await history(addr);
    for (const { e } of events(vals, 'pool.liquidity_event')) {
      const d = A().pb(A().b64(e.data));
      const ta = ADDR(d[2]), tb = ADDR(d[3]), key = [ta, tb].join('/');
      const s = d[7] ? 1n : -1n;
      const x = f[key] = f[key] || { a: 0n, b: 0n, n: 0 };
      x.a += s * big(d[4]); x.b += s * big(d[5]); x.n++;
    }
    // v4: shares moved in or out (transfer_shares). Deposits and withdrawals no longer tell what this wallet put in
    // for the shares it holds, so that pool's "vs holding" is not worked out (shown as —).
    for (const { e } of events(vals, 'pool.shares_transfer_event')) {
      const d = A().pb(A().b64(e.data));
      if (!d[3] || !d[4]) continue;
      const key = [ADDR(d[3]), ADDR(d[4])].join('/');
      (f[key] = f[key] || { a: 0n, b: 0n, n: 0 }).moved = true;
    }
    return f;
  }
  // one table row per pool held, from the shares one wallet has in each pool. Used by "Your positions" (the
  // connected wallet) and "Check any address" (any wallet, read only). held: [{ p, mine }], flows: from loadFlows.
  function positionRows(held, flows) {
    const { T, fmt, fromRaw, usd, pxOf } = A();
    let totNow = 0, totHold = 0, totAll = 0;
    const html = held.map(({ p, mine }) => {
      const amtA = mine * p.ra / p.total, amtB = mine * p.rb / p.total;
      const nA = fromRaw(amtA, T[p.A].dec), nB = fromRaw(amtB, T[p.B].dec);
      const now = nA * pxOf(p.A) + nB * pxOf(p.B);
      totAll += now;
      const f = flows[[T[p.A].id, T[p.B].id].join('/')] || flows[[T[p.B].id, T[p.A].id].join('/')];
      let vs = '—';
      if (f && !f.moved && (f.a > 0n || f.b > 0n)) {
        const sameOrder = flows[[T[p.A].id, T[p.B].id].join('/')] === f;
        const dA = fromRaw(sameOrder ? f.a : f.b, T[p.A].dec), dB = fromRaw(sameOrder ? f.b : f.a, T[p.B].dec);
        const hold = Math.max(0, dA) * pxOf(p.A) + Math.max(0, dB) * pxOf(p.B);
        if (hold > 0) { totNow += now; totHold += hold; const d = now - hold, pc = d / hold * 100; vs = `<span class="${d >= 0 ? 'up' : 'down'}">${d >= 0 ? '+' : ''}${usd(Math.abs(d)) === '—' ? '$0' : (d < 0 ? '-' : '') + usd(Math.abs(d))} (${d >= 0 ? '+' : ''}${fmt(pc, 2)}%)</span>`; }
      }
      const share = Number(mine) / Number(p.total) * 100;
      return `<tr><td>${p.A} / ${p.B}</td><td>${fmt(share, share < 1 ? 4 : 2)}%</td><td>${fmt(nA, 6)} ${p.A}<br>${fmt(nB, 6)} ${p.B}</td><td>${usd(now)}</td><td>${+(p.fee / 100 * (1 - (p.os ?? 1000) / 10000)).toFixed(4)}%</td><td>${vs}</td></tr>`;
    }).join('');
    return { html, totNow, totHold, totAll };
  }
  const sumLine = (r, who) => {
    const { usd } = A(), d = r.totNow - r.totHold;
    return r.totHold ? `${who} <b>${usd(r.totNow)}</b> now · <b class="${d >= 0 ? 'up' : 'down'}">${d >= 0 ? '+' : '-'}${usd(Math.abs(d))}</b> compared with just holding the tokens put in` : '';
  };
  async function renderPositions() {
    const box = $('posBody'); if (!box) return;
    const addr = A().wallet;
    if (!addr) { box.innerHTML = '<tr><td colspan="6" class="empty">Connect a wallet to see your positions.</td></tr>'; $('posSum').textContent = ''; return; }
    if (posFor !== addr) { posFor = addr; flows = {}; box.innerHTML = '<tr><td colspan="6" class="empty">Loading your positions…</td></tr>'; try { flows = await loadFlows(addr); } catch (e) { console.warn('flows', e); } if (A().wallet !== addr) return; }
    const mine = A().pools.filter(p => p.mine > 0n).map(p => ({ p, mine: p.mine }));
    if (!mine.length) { box.innerHTML = '<tr><td colspan="6" class="empty">No liquidity in A Few Pools from this wallet.</td></tr>'; $('posSum').textContent = ''; return; }
    const r = positionRows(mine, flows);
    box.innerHTML = r.html;
    $('posSum').innerHTML = sumLine(r, 'Worth');
  }

  // ---------------- Check any address (read only) ----------------
  // The pool has no LP tokens: each wallet's shares are recorded inside the contract. This reads them for any
  // address with the contract's read-only get_shares, so nothing is connected, signed or sent.
  const ADDR_RE = /^1[1-9A-HJ-NP-Za-km-z]{25,34}$/;
  const checkAddress = s => {
    const a = String(s || '').trim();
    if (!ADDR_RE.test(a)) return null;
    try { if (window.utils && utils.isChecksumAddress && !utils.isChecksumAddress(a)) return null; } catch (e) { return null; }
    return a;
  };
  let look = null; // { addr, shares: { 'A/B': bigint }, failed: ['A/B'], flows }
  async function readShares(addr, pools) {
    const { T, pool } = A(), shares = {}, failed = [];
    const res = await Promise.allSettled(pools.map(p => pool.functions.get_shares({ token_a: T[p.A].id, token_b: T[p.B].id, account: addr })));
    res.forEach((r, i) => { const k = `${pools[i].A}/${pools[i].B}`; if (r.status === 'fulfilled') shares[k] = big(r.value && r.value.result && r.value.result.value); else failed.push(k); });
    return { shares, failed };
  }
  function renderLookup() {
    const box = $('lkBody'); if (!box || !look || !look.shares) return;
    const held = A().pools.map(p => ({ p, mine: look.shares[`${p.A}/${p.B}`] || 0n })).filter(x => x.mine > 0n && x.p.total > 0n);
    const miss = look.failed.length ? `<tr><td colspan="6" class="empty">Could not read ${look.failed.map(A().esc).join(', ')} right now. Press Check again in a moment.</td></tr>` : '';
    if (!held.length) { box.innerHTML = (miss || '<tr><td colspan="6" class="empty">This address has no liquidity in A Few Pools.</td></tr>'); $('lkSum').innerHTML = `Address <b>${A().esc(look.addr)}</b>`; return; }
    const r = positionRows(held, look.flows || {});
    box.innerHTML = r.html + miss;
    $('lkSum').innerHTML = `Address <b>${A().esc(look.addr)}</b> · worth <b>${A().usd(r.totAll)}</b> in ${held.length} pool${held.length > 1 ? 's' : ''}` + (r.totHold ? '<br>' + sumLine(r, 'Its deposits are worth') : '');
  }
  async function runLookup() {
    const box = $('lkBody'), btn = $('lkGo'); if (!box) return;
    const addr = checkAddress($('lkAddr').value);
    if (!addr) { $('lkSum').textContent = ''; box.innerHTML = '<tr><td colspan="6" class="empty">That is not a Koinos address. Paste one that starts with 1 (about 34 letters and numbers).</td></tr>'; return; }
    if (!window.AFP || !A().pools.length) { box.innerHTML = '<tr><td colspan="6" class="empty">Pools are still loading. Try again in a few seconds.</td></tr>'; return; }
    btn.disabled = true; $('lkSum').textContent = '';
    box.innerHTML = '<tr><td colspan="6" class="empty">Reading this address\'s shares from the pool contract…</td></tr>';
    try {
      const pools = A().pools.slice();
      const [s, f] = await Promise.all([readShares(addr, pools), loadFlows(addr).catch(e => { console.warn('lookup flows', e); return {}; })]);
      if (checkAddress($('lkAddr').value) !== addr) return; // the box changed while reading
      look = { addr, shares: s.shares, failed: s.failed, flows: f };
      renderLookup();
    } catch (e) { box.innerHTML = '<tr><td colspan="6" class="empty">Could not read the pools right now. Try again in a moment.</td></tr>'; console.warn('lookup', e); }
    finally { btn.disabled = false; }
  }
  if (window.AFP_TEST === true) window.AFPLookupTest = { checkAddress, positionRows, readShares };

  // ---------------- Who provides liquidity (read only) ----------------
  // Every deposit or withdrawal leaves a pool.liquidity_event naming the wallet, and (from pool v4) every move of shares
  // to another wallet leaves a pool.shares_transfer_event naming the new wallet, so the wallets in those events are
  // everyone who can hold shares. Their current shares come from the
  // contract's read-only get_shares. Nothing is connected, signed or sent. Shares nobody was found for (history too
  // long to read, or a node gap) are shown as one "not found" line, never hidden.
  const LOCKED = 1000n; // minimum liquidity, locked forever by the contract's first deposit in each pool
  const pairKey = (a, b) => [a, b].sort().join('/');
  // history entries -> { 'idA/idB' (sorted): Set of wallets that ever added or removed liquidity there }
  function providerAccounts(vals) {
    const out = {};
    for (const { e } of events(vals, 'pool.liquidity_event')) {
      const d = A().pb(A().b64(e.data));
      if (!d[1] || !d[2] || !d[3]) continue;
      const k = pairKey(ADDR(d[2]), ADDR(d[3]));
      (out[k] = out[k] || new Set()).add(ADDR(d[1]));
    }
    // v4 transfer_shares: 1 from, 2 to, 3 token_a, 4 token_b
    for (const { e } of events(vals, 'pool.shares_transfer_event')) {
      const d = A().pb(A().b64(e.data));
      if (!d[2] || !d[3] || !d[4]) continue;
      const k = pairKey(ADDR(d[3]), ADDR(d[4]));
      (out[k] = out[k] || new Set()).add(ADDR(d[2]));
    }
    return out;
  }
  // shares: { wallet: bigint } for one pool -> rows sorted largest first, plus the part no wallet was found for
  function providerRows(total, shares) {
    const rows = Object.entries(shares).filter(([, s]) => s > 0n).map(([addr, s]) => ({ addr, s, pct: total > 0n ? Number(s * 1000000n / total) / 10000 : 0 }))
      .sort((x, y) => (y.s > x.s ? 1 : y.s < x.s ? -1 : 0));
    const found = rows.reduce((n, r) => n + r.s, 0n);
    const locked = total >= LOCKED ? LOCKED : total;
    const missing = total - found - locked;
    return { rows, locked, missing: missing > 0n ? missing : 0n };
  }
  const PAGES = 40; // up to 20,000 history entries, newest first
  let provCache = null; // { at, byPair, partial }
  async function loadProviderAccounts() {
    if (provCache && Date.now() - provCache.at < 120e3) return provCache;
    const vals = await history(A().CONTRACT, PAGES);
    provCache = { at: Date.now(), byPair: providerAccounts(vals), partial: vals.length >= PAGES * 500 };
    return provCache;
  }
  function whoLabel(addr) {
    const cfg = window.POOLS_CONFIG || {};
    const tags = [];
    if (A().wallet && addr === A().wallet) tags.push('you');
    if (addr === cfg.owner) tags.push('pool owner');
    if (addr === cfg.feeTo) tags.push('A Few Pools bot');
    return tags.length ? ` <span style="color:var(--mute)">(${tags.join(', ')})</span>` : '';
  }
  function fillProviderSelect() {
    const sel = $('lpPool'); if (!sel) return;
    const keep = sel.value;
    const opts = A().pools.filter(p => p.total > 0n).map(p => `${p.A}/${p.B}`);
    if (opts.join('|') === [...sel.options].map(o => o.value).join('|')) return;
    sel.innerHTML = opts.map(k => `<option value="${A().esc(k)}">${A().esc(k.replace('/', ' / '))}</option>`).join('');
    if (opts.includes(keep)) sel.value = keep;
  }
  async function runProviders() {
    const box = $('lpBody'), btn = $('lpGo'), sum = $('lpSum'); if (!box) return;
    if (!window.AFP || !A().pools.length) { box.innerHTML = '<tr><td colspan="5" class="empty">Pools are still loading. Try again in a few seconds.</td></tr>'; return; }
    const key = $('lpPool').value;
    const p = A().pools.find(x => `${x.A}/${x.B}` === key);
    if (!p) return;
    btn.disabled = true; sum.textContent = '';
    box.innerHTML = '<tr><td colspan="5" class="empty">Reading this pool\'s deposits and shares from the pool contract…</td></tr>';
    try {
      const { T, pool, fmt, fromRaw, usd, pxOf, esc } = A();
      const c = await loadProviderAccounts();
      const cfg = window.POOLS_CONFIG || {};
      const who = new Set(c.byPair[pairKey(T[p.A].id, T[p.B].id)] || []);
      for (const a of [A().wallet, cfg.owner, cfg.feeTo]) if (a) who.add(a); // always checked, even if history was cut short
      const list = [...who];
      const res = await Promise.allSettled(list.map(a => pool.functions.get_shares({ token_a: T[p.A].id, token_b: T[p.B].id, account: a })));
      if ($('lpPool').value !== key) return; // a different pool was picked while reading
      const shares = {}, failed = [];
      res.forEach((r, i) => { if (r.status === 'fulfilled') shares[list[i]] = big(r.value && r.value.result && r.value.result.value); else failed.push(list[i]); });
      const out = providerRows(p.total, shares);
      const row = (label, s) => {
        const a = fromRaw(s * p.ra / p.total, T[p.A].dec), b = fromRaw(s * p.rb / p.total, T[p.B].dec);
        const pct = Number(s * 1000000n / p.total) / 10000;
        return `<tr><td style="overflow-wrap:anywhere">${label}</td><td>${fmt(pct, pct < 1 ? 4 : 2)}%</td><td>${fmt(a, 6)} ${esc(p.A)}<br>${fmt(b, 6)} ${esc(p.B)}</td><td>${usd(a * pxOf(p.A) + b * pxOf(p.B))}</td><td>`;
      };
      let html = out.rows.map(r => row(`${esc(r.addr)}${whoLabel(r.addr)}`, r.s) + `<button class="btn" type="button" data-lp-check="${esc(r.addr)}">Check</button></td></tr>`).join('');
      if (out.missing > 0n) html += row('<span style="color:var(--mute)">Shares whose wallet was not found (older history not read)</span>', out.missing) + '</td></tr>';
      // the 1,000 locked shares (out.locked) are left out: a tiny sliver nobody owns would only confuse
      if (failed.length) html += `<tr><td colspan="5" class="empty">Could not read ${failed.length} wallet${failed.length > 1 ? 's' : ''} right now. Press Show again in a moment.</td></tr>`;
      box.innerHTML = html || '<tr><td colspan="5" class="empty">No one provides liquidity to this pool yet.</td></tr>';
      sum.innerHTML = `<b>${out.rows.length}</b> wallet${out.rows.length === 1 ? '' : 's'} provide liquidity to <b>${esc(p.A)} / ${esc(p.B)}</b>` + (c.partial ? ' (this pool contract has a very long history; only the newest 20,000 entries were read)' : '');
    } catch (e) { box.innerHTML = '<tr><td colspan="5" class="empty">Could not read the pool right now. Try again in a moment.</td></tr>'; console.warn('providers', e); }
    finally { btn.disabled = false; }
  }
  if (window.AFP_TEST === true) window.AFPProvidersTest = { providerAccounts, providerRows, pairKey };

  // ---------------- Pool chart (candles, volume, simple drawing tools) ----------------
  let chart = null, candles = null, volume = null, priceLine = null, CHS = {}, invert = false, drawn = false, busy = false;
  let userPicked = false, tf = 900, tool = 'none', pending = null, drawings = { h: [], t: [] }, drawnObjs = [];
  const LS = (() => { try { return window.localStorage; } catch (e) { return { getItem: () => null, setItem: () => {} }; } })();
  const drawKey = () => `afp-draw:${A().wallet || 'guest'}:${$('chPool').value}:${invert ? 'inv' : 'n'}`;
  const loadDrawings = () => { try { drawings = JSON.parse(LS.getItem(drawKey()) || 'null') || { h: [], t: [] }; } catch (e) { drawings = { h: [], t: [] }; } };
  const saveDrawings = () => { try { LS.setItem(drawKey(), JSON.stringify(drawings)); } catch (e) {} };

  // The market chart: KoinDX's deepest KOIN/stablecoin pool right now (most stablecoin in it). The configured
  // koinUsdPool is only the fallback: it was drained to about $78 on 2026-12-03, and its chart then showed a "crash".
  const MKT = 'MKT';
  function marketPair() {
    const T = A().T, norm = t => (t === 'koin' ? T.KOIN.id : t);
    const stable = new Set([T.vUSDT && T.vUSDT.id, T.vUSDC && T.vUSDC.id].filter(Boolean));
    let best = null, bestUsd = 0;
    for (const x of A().KDX_RAW || []) {
      const a = norm(x.token0.id), b = norm(x.token1.id);
      const usd = a === T.KOIN.id && stable.has(b) ? +x.reserve1 : b === T.KOIN.id && stable.has(a) ? +x.reserve0 : 0;
      if (usd > bestUsd) { best = x; bestUsd = usd; }
    }
    const id = best ? best.id : (window.POOLS_CONFIG || {}).koinUsdPool; if (!id) return null;
    const p = best || (A().KDX_RAW || []).find(x => x.id === id); if (!p) return null;
    const t0 = norm(p.token0.id), t1 = norm(p.token1.id);
    const sym = id => Object.values(T).find(t => t.id === id)?.sym;
    if (!sym(t0) || !sym(t1)) return null;
    return { id, t0, t1, A: 'KOIN', B: sym(t0) === 'KOIN' ? sym(t1) : sym(t0) };
  }
  // KoinDX pairs only report reserves (sync events): a swap is two syncs in a row where one side went up and the other down
  function withSwaps(syncs, src) {
    const rows = []; let prev = null;
    for (const s of syncs) {
      if (prev && ((s.ra > prev.ra && s.rb < prev.rb) || (s.ra < prev.ra && s.rb > prev.rb))) {
        const inA = s.ra > prev.ra;
        rows.push({ k: 'w', seq: s.seq, id: s.id, t: s.t, tin: inA ? src.t0 : src.t1, tout: inA ? src.t1 : src.t0, ain: inA ? s.ra - prev.ra : s.rb - prev.rb, aout: inA ? prev.rb - s.rb : prev.ra - s.ra });
      }
      rows.push(s); prev = s;
    }
    return rows;
  }
  // one history entry -> chart rows. src: a KoinDX pair (sync rows only) or null for our pool (sync and swap rows)
  const parseFor = (contract, src, since = 0) => (v, seq) => {
    const out = [];
    if (seq < since) return out;
    for (const e of (v.trx.receipt && v.trx.receipt.events) || []) {
      if (e.source !== contract) continue;
      if (src) {
        if (e.name !== 'core.sync_event') continue;
        const d = A().pb(A().b64(e.data));
        out.push({ k: 's', seq, id: v.trx.transaction.id, a: src.t0, b: src.t1, ra: big(d[1]), rb: big(d[2]) });
      } else if (e.name === 'pool.sync_event') { const d = A().pb(A().b64(e.data)); out.push({ k: 's', seq, id: v.trx.transaction.id, a: ADDR(d[1]), b: ADDR(d[2]), ra: big(d[3]), rb: big(d[4]) }); }
      else if (e.name === 'pool.swap_event') { const d = A().pb(A().b64(e.data)); out.push({ k: 'w', seq, id: v.trx.transaction.id, tin: ADDR(d[2]), tout: ADDR(d[3]), ain: big(d[4]), aout: big(d[5]) }); }
    }
    return out;
  };
  // History entries already read are kept (js/chart-history.js): each minute only the newest entries are read and
  // only new trades get time lookups.
  const call = (m, q) => A().provider.call(m, q);
  async function loadEvents(src) {
    const contract = src ? src.id : A().CONTRACT;
    const c = CHS[contract]; if (c && Date.now() - c.at < 60e3) return c.rows;
    const got = (await window.ChartHistory.rows(contract, { call, stamp, parse: parseFor(contract, src), pages: src ? 1 : 8 })).filter(r => r.t);
    const rows = src ? withSwaps(got, src) : got;
    CHS[contract] = { rows, at: Date.now() };
    return rows;
  }
  // block time of each row's transaction (two batched lookups)
  async function stamp(rows) {
    const ids = [...new Set(rows.map(r => r.id))], blockOf = {};
    for (let i = 0; i < ids.length; i += 50) {
      const r = await A().provider.call('transaction_store.get_transactions_by_id', { transaction_ids: ids.slice(i, i + 50) });
      (r.transactions || []).forEach((t, k) => { blockOf[t.transaction?.id || ids[i + k]] = (t.containing_blocks || [])[0]; });
    }
    const bids = [...new Set(Object.values(blockOf).filter(Boolean))], tsOf = {};
    for (let i = 0; i < bids.length; i += 50) {
      const r = await A().provider.call('block_store.get_blocks_by_id', { block_ids: bids.slice(i, i + 50), return_block: true, return_receipt: false });
      for (const b of r.block_items || []) tsOf[b.block_id] = Math.floor(Number(b.block?.header?.timestamp || 0) / 1000);
    }
    for (const r of rows) r.t = r.t || tsOf[blockOf[r.id]] || 0;
  }
  // The market chart: the history is prepared every 30 minutes by a GitHub job (one small file), and only the
  // trades since then are read live, so it loads in a second instead of making hundreds of lookups.
  const RAW = 'https://raw.githubusercontent.com/bawcejawn/A-Few-Pools/stats/';
  async function loadMarket(src) {
    const c = CHS[src.id]; if (c && Date.now() - c.at < 60e3) return c.rows;
    let base = null;
    try { const r = await fetch(`${RAW}market-${src.id}.json?m=${Math.floor(Date.now() / 300e3)}`); if (r.ok) base = await r.json(); } catch (e) {}
    if (!base || !(base.rows || []).length) return loadEvents(src); // no prepared file yet: read the chain directly
    const syncs = base.rows.map(([t, seq, a, b]) => ({ k: 's', seq, t, a: src.t0, b: src.t1, ra: BigInt(a), rb: BigInt(b) }));
    try {
      // only the trades after the prepared file; kept between refreshes, so each minute reads just the newest entries
      const tail = await window.ChartHistory.rows(src.id, { call, stamp, parse: parseFor(src.id, src, base.seq), size: 200, key: src.id + ':tail' });
      syncs.push(...tail.filter(x => x.t && x.seq >= base.seq));
    } catch (e) { /* the prepared history is still shown */ }
    syncs.sort((x, y) => x.seq - y.seq);
    const rows = withSwaps(syncs, src);
    CHS[src.id] = { rows, at: Date.now() };
    return rows;
  }
  function fillChartSelect() {
    const sel = $('chPool'); if (!sel) return;
    if (!A().KDX_DONE && !userPicked) return; // wait for KoinDX's data, so the chart opens straight on the market price
    const keys = A().pools.map(p => `${p.A}/${p.B}`), m = marketPair();
    if (m) keys.unshift(MKT);
    // the market chart opens first, as soon as KoinDX's data is in (until you pick another chart yourself)
    const cur = !userPicked && m ? MKT : keys.includes(sel.value) ? sel.value : keys[0];
    if (sel.value && cur !== sel.value) drawn = false;
    const label = k => (k === MKT ? `KOIN market price (KoinDX KOIN/${m.B})` : `${k} · A Few Pools`);
    const html = keys.map(k => `<option value="${k}" ${k === cur ? 'selected' : ''}>${label(k)}</option>`).join('');
    if (sel.dataset.h !== html) { sel.innerHTML = html; sel.dataset.h = html; }
  }
  function ensureChart() {
    if (chart) return;
    chart = LightweightCharts.createChart($('chart'), {
      layout: { background: { color: '#11141b' }, textColor: '#b4bac8', fontFamily: 'Inter, system-ui, sans-serif', fontSize: 14 },
      grid: { vertLines: { color: '#1b1f2a' }, horzLines: { color: '#1b1f2a' } },
      rightPriceScale: { borderColor: '#252a37', scaleMargins: { top: 0.08, bottom: 0.25 } },
      timeScale: { borderColor: '#252a37', timeVisible: true, secondsVisible: false, rightOffset: 4, barSpacing: 10, minBarSpacing: 4 },
      crosshair: { mode: LightweightCharts.CrosshairMode.Normal, vertLine: { color: '#5f6680', labelBackgroundColor: '#7c5cff' }, horzLine: { color: '#5f6680', labelBackgroundColor: '#7c5cff' } },
      autoSize: true,
      // a finger moving up or down over the chart scrolls the page; sideways moves the chart, two fingers zoom it
      handleScroll: { vertTouchDrag: false },
      // your local time (the library defaults to UTC)
      localization: { timeFormatter: t => new Date(t * 1000).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) },
    });
    chart.applyOptions({ timeScale: { tickMarkFormatter: dayTick } });
    // the price axis never zooms into a flat line (see js/chart-view.js)
    const span = { autoscaleInfoProvider: orig => { const r = orig(); return r && r.priceRange ? { ...r, priceRange: CV().minSpan(r.priceRange) } : r; } };
    candles = chart.addCandlestickSeries({ ...span, upColor: '#2fd08a', downColor: '#ff5d6c', borderVisible: false, wickUpColor: '#2fd08a', wickDownColor: '#ff5d6c', priceFormat: { type: 'price', precision: 8, minMove: 0.00000001 } });
    // a thin line through the closes, so quiet hours (no trades, flat candles) still read as a steady price
    priceLine = chart.addLineSeries({ ...span, color: 'rgba(155,135,255,.55)', lineWidth: 1, lastValueVisible: false, priceLineVisible: false, crosshairMarkerVisible: false });
    volume = chart.addHistogramSeries({ priceScaleId: 'vol', priceFormat: { type: 'volume' }, color: '#2a3145', lastValueVisible: false, priceLineVisible: false });
    chart.priceScale('vol').applyOptions({ scaleMargins: { top: 0.8, bottom: 0 } });
    chart.subscribeCrosshairMove(param => legend(param));
    chart.subscribeClick(param => onClick(param));
    // a plain mouse wheel scrolls the page past the chart instead of zooming it; Ctrl + wheel or a pinch zooms
    $('chart').addEventListener('wheel', e => { if (CV().wheelForPage(e)) e.stopPropagation(); }, { capture: true });
  }
  const CV = () => window.ChartView;
  // the opening view: the newest 90 candles, price axis back on automatic
  function homeView(n) {
    chart.priceScale('right').applyOptions({ autoScale: true });
    if (n > 90) chart.timeScale().setVisibleLogicalRange({ from: n - 90, to: n + 3 }); else chart.timeScale().fitContent();
  }
  let SHAPE = { n: 0, first: 0 };
  let LAST = null, SHOWN = null;
  // The library puts its day marks at midnight UTC, which is evening in the Americas: a plain date there named the
  // wrong day (7 PM Dec 2 showed as "Dec 2" right before Dec 3's morning). Off local midnight, show the time too.
  function dayTick(t, type) {
    const d = new Date(t * 1000);
    if (type >= 3) return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    const day = d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    return d.getHours() || d.getMinutes() ? `${day} ${d.toLocaleTimeString(undefined, { hour: 'numeric' })}` : day;
  }
  function legend(param) {
    const { fmt } = A();
    const c = param && param.time ? param.seriesData.get(candles) : LAST;
    const v = param && param.time ? param.seriesData.get(volume) : null;
    if (!c) { $('chLegend').innerHTML = ''; return; }
    const d = x => fmt(x, x < 1 ? 8 : 4);
    $('chLegend').innerHTML = `O <b>${d(c.open)}</b>H <b>${d(c.high)}</b>L <b>${d(c.low)}</b>C <b class="${c.close >= c.open ? 'up' : 'down'}">${d(c.close)}</b>${v ? `Vol <b>${fmt(v.value, 2)}</b>` : ''}`;
  }
  function paintDrawings() {
    for (const o of drawnObjs) { try { o.kind === 'h' ? candles.removePriceLine(o.obj) : chart.removeSeries(o.obj); } catch (e) {} }
    drawnObjs = [];
    for (const price of drawings.h) drawnObjs.push({ kind: 'h', obj: candles.createPriceLine({ price, color: '#9b87ff', lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: '' }) });
    for (const [t1, p1, t2, p2] of drawings.t) {
      const s = chart.addLineSeries({ color: '#ffb547', lineWidth: 2, lastValueVisible: false, priceLineVisible: false, crosshairMarkerVisible: false });
      const pts = [{ time: t1, value: p1 }, { time: t2, value: p2 }].sort((x, y) => x.time - y.time);
      if (pts[0].time === pts[1].time) pts[1].time += 1;
      s.setData(pts);
      drawnObjs.push({ kind: 't', obj: s });
    }
  }
  function onClick(param) {
    if (tool === 'none' || !param.point || !param.time) return;
    const price = candles.coordinateToPrice(param.point.y);
    if (price == null) return;
    if (tool === 'hline') { drawings.h.push(price); saveDrawings(); paintDrawings(); setTool('none'); return; }
    if (tool === 'trend') {
      if (!pending) { pending = [param.time, price]; $('chNote').textContent = 'Click the second point'; return; }
      drawings.t.push([pending[0], pending[1], param.time, price]); pending = null; saveDrawings(); paintDrawings(); setTool('none');
    }
  }
  function setTool(t) {
    tool = t; pending = null;
    for (const b of document.querySelectorAll('#chTools button')) b.classList.toggle('on', b.dataset.tool === t || (t === 'none' && b.dataset.tool === 'none'));
    $('chart').classList.toggle('drawing', t !== 'none');
    if (t === 'none') renderNote();
  }
  let NOTE = '', retries = 0;
  const renderNote = () => { $('chNote').textContent = NOTE; };
  let again = false;
  async function renderChart() {
    if (busy) { again = true; return; } // asked while drawing (e.g. a new pool picked): draw once more after
    busy = true;
    try { await drawChart(); } finally { busy = false; if (again) { again = false; renderChart(); } }
  }
  async function drawChart() {
    fillChartSelect();
    const sel = $('chPool'); if (!sel || !sel.value || !window.LightweightCharts) { if (!A().KDX_DONE) { NOTE = 'Loading price history…'; renderNote(); setTimeout(renderChart, 700); } return; }
    const key = sel.value;
    const m = key === MKT ? marketPair() : null;
    const p = m || A().pools.find(x => `${x.A}/${x.B}` === key); if (!p) return;
    const { T, fmt } = A();
    ensureChart();
    if (key !== SHOWN) {
      // a different chart: clear the old one first, so one pool's candles never show under another's name
      candles.setData([]); volume.setData([]); priceLine.setData([]); LAST = null; legend(null); drawn = false;
      NOTE = 'Loading price history…'; renderNote();
    }
    let rows = [];
    try { rows = m ? await loadMarket(m) : await loadEvents(null); retries = 0; }
    catch (e) {
      // public nodes sometimes refuse a burst of requests: try again shortly, keep showing what we have
      if (retries++ < 5) { NOTE = 'Loading price history…'; renderNote(); setTimeout(renderChart, 3000 * retries); }
      else { NOTE = 'The price history is slow to load right now; it will retry in a minute.'; renderNote(); retries = 0; }
      return;
    }
    if ($('chPool').value !== key) return; // switched while this was loading
    SHOWN = key;
    const ia = T[p.A].id, ib = T[p.B].id, da = T[p.A].dec, db = T[p.B].dec;
    const base = invert ? p.B : p.A, quote = invert ? p.A : p.B;
    // candles from every price change; volume in the quote token
    const bars = new Map(); let prev = null;
    const priceOf = (ra, rb) => { const pa = Number(rb) / 10 ** db / (Number(ra) / 10 ** da); return invert ? 1 / pa : pa; };
    for (const r of rows) {
      const bucket = Math.floor(r.t / tf) * tf;
      if (r.k === 's') {
        let ra, rb;
        if (r.a === ia && r.b === ib) { ra = r.ra; rb = r.rb; } else if (r.a === ib && r.b === ia) { ra = r.rb; rb = r.ra; } else continue;
        if (!ra || !rb) continue;
        const px = priceOf(ra, rb);
        let c = bars.get(bucket);
        if (!c) { const o = prev ?? px; c = { time: bucket, open: o, high: Math.max(o, px), low: Math.min(o, px), close: px, vol: 0 }; bars.set(bucket, c); }
        else { c.high = Math.max(c.high, px); c.low = Math.min(c.low, px); c.close = px; }
        prev = px;
      } else {
        const ids = [r.tin, r.tout];
        if (!(ids.includes(ia) && ids.includes(ib))) continue;
        const qId = invert ? ia : ib, qDec = invert ? da : db;
        const v = r.tin === qId ? Number(r.ain) / 10 ** qDec : Number(r.aout) / 10 ** qDec;
        const c = bars.get(bucket); if (c) c.vol += v; else bars.set(bucket, { time: bucket, open: prev, high: prev, low: prev, close: prev, vol: v, pendingVol: true });
      }
    }
    let data = [...bars.values()].filter(c => c.open != null).sort((x, y) => x.time - y.time);
    // empty periods become flat candles at the last price, so time is even and a few trades don't fill the screen
    if (data.length) {
      const filled = [], end = Math.floor(Date.now() / 1000 / tf) * tf, start = Math.max(data[0].time, end - tf * 400);
      let i = 0, last = null;
      while (i < data.length && data[i].time < start) last = data[i++].close;
      for (let t = start; t <= end; t += tf) {
        if (i < data.length && data[i].time === t) { last = data[i].close; filled.push(data[i++]); }
        else if (last != null) filled.push({ time: t, open: last, high: last, low: last, close: last, vol: 0 });
      }
      data = filled;
    }
    // keep the zoom and place you chose when the minute's refresh redraws the candles (js/chart-view.js)
    const view = drawn ? chart.timeScale().getVisibleLogicalRange() : null, shape = { n: data.length, first: data.length ? data[0].time : 0 };
    candles.setData(data.map(({ time, open, high, low, close }) => ({ time, open, high, low, close })));
    priceLine.setData(data.map(c => ({ time: c.time, value: c.close })));
    volume.setData(data.map(c => ({ time: c.time, value: c.vol, color: c.close >= c.open ? 'rgba(47,208,138,.35)' : 'rgba(255,93,108,.35)' })));
    LAST = data.length ? data[data.length - 1] : null; legend(null);
    const next = view && CV().nextView(view, SHAPE, shape, tf);
    if (!drawn) homeView(data.length); else if (next) chart.timeScale().setVisibleLogicalRange(next);
    SHAPE = shape; drawn = true;
    loadDrawings(); paintDrawings();
    const last = LAST ? LAST.close : 0;
    NOTE = data.length ? `1 ${base} = ${fmt(last, last < 1 ? 8 : 4)} ${quote}` : 'No trades in this pool yet.';
    if (tool === 'none') renderNote();
    // a market pool with little money in it: say so, since a few dollars can draw a "crash" like 2026-12-03's
    const warn = $('chWarn');
    if (warn) {
      let depth = 0;
      if (m && window.KoinPrice) { const s = [...rows].reverse().find(r => r.k === 's'); if (s) depth = 2 * Number(s.a === ib ? s.ra : s.rb) / 10 ** db; }
      const src = A().KOIN_USD_SRC;
      warn.hidden = !(depth > 0 && depth < window.KoinPrice.SHALLOW_USD);
      if (!warn.hidden) warn.textContent = `Heads-up: this KoinDX pool holds only about $${Math.round(depth).toLocaleString('en-US')}, so small trades move its price a lot.` + (src && src.id !== m.id ? ` The KOIN price at the top of the page comes from ${src.used > 1 ? `the middle price of ${src.used} KOIN pools, weighted by the money in each` : src.label}, so one thin pool can't move it.` : '');
    }
    // (no bot-trade marks on the chart: Carl, 2026-12-03, they clutter it; the bot page lists the bot's trades)
  }

  document.addEventListener('DOMContentLoaded', () => {
    const go = () => { if (!window.AFP) return setTimeout(go, 300); let lastKey = ''; A().onRefresh.push(() => { renderPositions(); renderLookup(); fillProviderSelect(); fillChartSelect(); if (!drawn) renderChart(); else if (chart && $('chPool').value && drawKey() !== lastKey) { lastKey = drawKey(); loadDrawings(); paintDrawings(); } }); renderChart(); };
    go();
    $('lkForm') && $('lkForm').addEventListener('submit', e => { e.preventDefault(); runLookup(); });
    $('lpForm') && $('lpForm').addEventListener('submit', e => { e.preventDefault(); runProviders(); });
    // "Check" next to a provider: show that wallet's liquidity in every pool in "Check any address"
    document.addEventListener('click', e => {
      const b = e.target.closest('[data-lp-check]'); if (!b || !$('lkAddr')) return;
      $('lkAddr').value = b.dataset.lpCheck; runLookup(); $('lookup').scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
    $('chPool') && ($('chPool').onchange = () => { userPicked = true; drawn = false; renderChart(); });
    $('chFit') && ($('chFit').onclick = () => { if (chart) homeView(SHAPE.n); });
    $('chFlip') && ($('chFlip').onclick = () => { invert = !invert; drawn = false; renderChart(); });
    for (const b of document.querySelectorAll('#chTf button')) b.onclick = () => { tf = +b.dataset.tf; for (const x of document.querySelectorAll('#chTf button')) x.classList.toggle('on', x === b); drawn = false; renderChart(); };
    for (const b of document.querySelectorAll('#chTools button')) b.onclick = () => {
      const t = b.dataset.tool;
      if (t === 'undo') { if (drawings.t.length || drawings.h.length) { (drawings.t.length ? drawings.t : drawings.h).pop(); saveDrawings(); paintDrawings(); } return; }
      if (t === 'clear') { drawings = { h: [], t: [] }; saveDrawings(); paintDrawings(); return; }
      setTool(tool === t ? 'none' : t);
      if (t === 'trend' && tool === 'trend') $('chNote').textContent = 'Click the first point';
      if (t === 'hline' && tool === 'hline') $('chNote').textContent = 'Click a price level';
    };
    document.addEventListener('click', e => {
      const tr = e.target.closest('#pBody tr'); if (!tr || !$('chPool')) return;
      const btn = e.target.closest('[data-pool-act]');
      if (!btn && e.target.closest('button, a, input, select')) return;
      const k = btn ? `${btn.dataset.a}/${btn.dataset.b}` : tr.firstElementChild && tr.firstElementChild.textContent.replace(/\s/g, '');
      if (![...$('chPool').options].some(o => o.value === k)) return;
      userPicked = true; $('chPool').value = k; drawn = false; renderChart();
      // the Trade / Add liquidity buttons take you to the swap or deposit form; only a plain row click opens the chart
      if (!btn) $('charts').scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
    setInterval(() => { if (document.visibilityState === 'visible') renderChart(); }, 60e3);
  });
})();
