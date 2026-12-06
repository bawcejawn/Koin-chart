// Pools page: swap, add/remove liquidity, and (for the owner) create pools and claim fees.
// Security model: the page never sees your key. Each transaction is shown to you, then signed in Kondor.
// Every trade carries an on-chain minimum (min_out / min_shares / min_a+min_b), so it cancels rather than fill worse.
(() => {
  const $ = id => document.getElementById(id);
  // The pool contract and the nodes come ONLY from pools-config.js, never from the address bar: a link must not be
  // able to choose where a user's tokens go. (POOLS_CONFIG_OVERRIDE is set only by the automated page test.)
  const CFG = Object.assign({}, window.POOLS_CONFIG, window.POOLS_CONFIG_OVERRIDE || {});
  CFG.tokens = CFG.tokens.slice(); CFG.pairs = CFG.pairs.slice();
  const CONTRACT = (CFG.contract || '').trim();

  // a second public node: when one is slow, down or limits requests, reads move to the next (js/rpc-failover.js:
  // 8 seconds per request, back to the first node after a minute, a transaction is never sent twice)
  const NODES = [...new Set([CFG.rpc, ...(CFG.rpcBackups || ['https://api.koinos.io', 'https://api.koinosblocks.com'])])];
  const provider = new Provider(NODES);
  if (window.AFPRpc) window.AFPRpc.harden(provider, NODES);
  const T = {}; for (const t of CFG.tokens) T[t.sym] = t;
  const bySym = s => T[s], byId = id => CFG.tokens.find(t => t.id === id);
  const token = sym => new Contract({ id: T[sym].id, abi: TOKEN_ABI, provider });
  const pool = CONTRACT ? new Contract({ id: CONTRACT, abi: POOL_ABI, provider }) : null;
  const PERIPHERY = '17e1q6Fh5RgnuA8K7v4KvXXH4k9qHgsT5s'; // KoinDX router
  const periphery = new Contract({ id: PERIPHERY, abi: PERIPHERY_ABI, provider });
  const plainAbis = JSON.parse(JSON.stringify(Object.assign({ [CONTRACT || 'none']: POOL_ABI, '17e1q6Fh5RgnuA8K7v4KvXXH4k9qHgsT5s': PERIPHERY_ABI }, ...CFG.tokens.map(t => ({ [t.id]: TOKEN_ABI })))));
  if (CFG.baskets && window.BASKETS_ABI) plainAbis[CFG.baskets] = JSON.parse(JSON.stringify(window.BASKETS_ABI)); // so the wallet can show Baskets calls
  if (CFG.votes && window.VOTES_ABI) plainAbis[CFG.votes] = JSON.parse(JSON.stringify(window.VOTES_ABI)); // and Roadmap votes

  const W = { address: null, bal: {}, mana: 0, busy: false };
  let POOLS = [], OWNER = null, KOIN_USD = 0;
  const SEEN = {}; // pools seen at least once, by sorted pair

  // ---------- helpers ----------
  const fmt = (x, d = 4) => (+x).toLocaleString(undefined, { maximumFractionDigits: d, minimumFractionDigits: Math.min(2, d) });
  const usd = x => x ? '$' + (+x).toLocaleString(undefined, { maximumFractionDigits: x < 10 ? 2 : 0, minimumFractionDigits: x < 10 ? 2 : 0 }) : '—';
  // KOIN kept unspent by every KOIN Max button: KOIN used as mana can't move until it refills, and one transaction
  // may use up to 5 KOIN of mana (the site's normal limit; a swap measured on mainnet used ~2.8-3.5)
  const MANA_KEEP = 5;
  const toRaw = (x, dec = 8) => { const s = String(x).trim(); if (!/^\d*\.?\d*$/.test(s) || s === '' || s === '.') return 0n; const [i, f = ''] = s.split('.'); return BigInt(i || '0') * 10n ** BigInt(dec) + BigInt((f + '0'.repeat(dec)).slice(0, dec) || '0'); };
  const fromRaw = (x, dec = 8) => Number(x) / 10 ** dec;
  // exact text for an input box (never "5e-7", never rounded past the raw amount): toRaw(rawStr(x, d), d) === x
  const rawStr = (x, dec = 8) => { x = BigInt(x || 0); const neg = x < 0n; if (neg) x = -x; const d = 10n ** BigInt(dec), i = x / d, f = (x % d).toString().padStart(Number(dec), '0').replace(/0+$/, ''); return (neg ? '-' : '') + i + (f ? '.' + f : ''); };
  const short = a => a ? a.slice(0, 6) + '…' + a.slice(-4) : '';
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const slipBps = () => { const v = parseFloat($('slip').value); return BigInt(Math.round((v > 0 && v <= 20 ? v : 0.5) * 100)); };
  const big = v => BigInt(v || 0);
  const withTimeout = (p, ms, msg) => Promise.race([p, new Promise((_, r) => setTimeout(() => r(new Error(msg)), ms))]);

  // same math as the contract's _quote: fee rounded up, LP + owner fee taken from the input
  function quote(p, inSym, amountIn) {
    const inIsA = inSym === p.A;
    const rin = inIsA ? p.ra : p.rb, rout = inIsA ? p.rb : p.ra;
    if (amountIn <= 0n || rin === 0n || rout === 0n) return { out: 0n, fee: 0n };
    const fee = (amountIn * BigInt(p.fee) + 9999n) / 10000n;
    const x = amountIn - fee;
    const out = x > 0n ? (x * rout) / (rin + x) : 0n;
    return { out: out >= rout ? 0n : out, fee, rin, rout };
  }
  const findPool = (a, b) => POOLS.find(p => (p.A === a && p.B === b) || (p.A === b && p.B === a));

  // ---------- chain reads ----------
  function pb(buf) {
    const o = {}; let i = 0;
    const vr = () => { let r = 0n, s = 0n, b; do { b = buf[i++]; r |= BigInt(b & 127) << s; s += 7n; } while (b & 128); return r; };
    while (i < buf.length) { const k = Number(vr()), f = k >> 3, t = k & 7; if (t === 0) o[f] = vr(); else if (t === 2) { const l = Number(vr()); o[f] = buf.slice(i, i + l); i += l; } else break; }
    return o;
  }
  const b64 = s => Uint8Array.from(atob(String(s || '').replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
  // KOIN's USD price: the liquidity-weighted median of every KOIN/stablecoin pool with enough money in it
  // (js/koinprice.js). One near-empty pool must not move the price the whole site shows, so there is no
  // single-pool fallback: no usable pool = no USD price shown.
  let KOIN_USD_SRC = null;
  async function koinUsd() {
    try {
      if (!window.KoinPrice) return 0;
      const p = await window.KoinPrice.read((m, q) => provider.call(m, q), utils.encodeBase58, { own: CFG.contract || '' });
      KOIN_USD_SRC = p;
      return p ? p.price : 0;
    } catch (e) { return 0; }
  }
  const RANK = { KOIN: 0, vETH: 1, UP: 2, vUSDT: 8, vUSDC: 9 };
  const rank = sym => (sym in RANK ? RANK[sym] : 5);
  let LOADED = false;
  async function loadPools() {
    if (!pool) { POOLS = []; return; }
    // all pools at once (one request each, in parallel) instead of one after another
    const one = async ([a, b]) => {
      const key = [a, b].sort().join('/');
      try {
        const { result: r } = await pool.functions.get_pool({ token_a: T[a].id, token_b: T[b].id });
        // Pools can never be removed. The public API is several nodes behind one address, and one that is a
        // block or two behind (or a failed request) can briefly say a new pool doesn't exist: keep what we saw.
        if (!r || !r.exists) return SEEN[key] || null;
        let A = byId(r.token_a).sym, B = byId(r.token_b).sym;
        let p = { A, B, ra: big(r.reserve_a), rb: big(r.reserve_b), fee: +r.fee_bps, os: r.owner_share_bps === undefined ? 1000 : +r.owner_share_bps, total: big(r.total_shares), ofA: big(r.owner_fees_a), ofB: big(r.owner_fees_b), mine: 0n };
        // show pairs the same way round everywhere: KOIN first, stablecoins last (the contract itself
        // orders tokens by address; every call passes the tokens explicitly, so this is display only)
        if (rank(B) < rank(A)) { p = { ...p, A: B, B: A, ra: p.rb, rb: p.ra, ofA: p.ofB, ofB: p.ofA }; A = p.A; B = p.B; }
        // a failed share read keeps the last one seen instead of dropping the whole pool from the table
        if (W.address) { try { p.mine = big((await pool.functions.get_shares({ token_a: T[A].id, token_b: T[B].id, account: W.address })).result?.value); } catch (e) { p.mine = SEEN[key] && SEEN[key].who === W.address ? SEEN[key].mine : 0n; } p.who = W.address; }
        return (SEEN[key] = p);
      } catch (e) { console.warn('get_pool', a, b, e); return SEEN[key] || null; }
    };
    POOLS = (await Promise.all(CFG.pairs.map(one))).filter(Boolean);
    LOADED = true;
    saveCache();
  }
  // Show the last pools seen on this browser straight away, then update them from the chain.
  const CACHE_KEY = 'kc-pools-cache:' + CONTRACT;
  function saveCache() {
    try {
      const extra = CFG.tokens.filter(t => !window.POOLS_CONFIG.tokens.some(k => k.id === t.id));
      localStorage.setItem(CACHE_KEY, JSON.stringify({ extra, pairs: CFG.pairs, pools: POOLS, owner: OWNER }, (k, v) => (typeof v === 'bigint' ? { $b: v.toString() } : v)));
    } catch (e) {}
  }
  function loadCache() {
    try {
      const c = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null', (k, v) => (v && typeof v === 'object' && '$b' in v ? BigInt(v.$b) : v));
      if (!c) return;
      for (const t of c.extra || []) addToken(t);
      for (const pr of c.pairs || []) if (T[pr[0]] && T[pr[1]] && !CFG.pairs.some(([x, y]) => x === pr[0] && y === pr[1])) CFG.pairs.push(pr);
      POOLS = (c.pools || []).filter(p => T[p.A] && T[p.B]).map(p => ({ ...p, mine: 0n }));
      for (const p of POOLS) SEEN[[p.A, p.B].sort().join('/')] = p;
      if (c.owner) OWNER = c.owner;
    } catch (e) {}
  }
  let FEES = {};
  async function loadOwner() {
    // a failed read keeps the last owner and fee settings seen, so the owner area does not blink away
    try { OWNER = pool ? (await pool.functions.get_owner()).result?.value || null : null; } catch (e) {}
    try { FEES = pool ? (await pool.functions.get_fee_settings()).result || {} : {}; } catch (e) {}
    // v2 owner controls: only a v2 contract answers these (on v1 the calls fail and the controls stay hidden)
    if (pool && OWNER && W.address === OWNER) {
      try {
        const [d, pz, u] = await Promise.all([pool.functions.get_upgrade_delay(), pool.functions.get_paused(), pool.functions.get_upgrade()]);
        V2 = { delay: !!(d.result || {}).value, paused: !!(pz.result || {}).value, up: u.result || {} };
      } catch (e) { if (V2) V2.stale = true; /* keep the owner controls as last seen, marked as not refreshed */ }
    } else V2 = null;
    // v3: a proposed next owner (only a v3 contract answers; on older code the handover controls stay hidden)
    if (pool && W.address) {
      try { const v = String((await pool.functions.get_pending_owner()).result?.value || ''); PENDING = { v3: true, addr: v }; } catch (e) { if (!PENDING || !PENDING.v3) PENDING = null; }
    } else PENDING = null;
    await loadVersion();
  }
  let V2 = null, PENDING = null;
  // v4: "Move shares" shows only once the contract answers get_version with 4 or more (older code has no
  // transfer_shares). A failed read keeps what was last seen; a "no" is asked again after 10 minutes.
  let V4 = false, V4_NEXT = 0;
  async function loadVersion() {
    if (!pool || V4 || Date.now() < V4_NEXT) return;
    V4_NEXT = Date.now() + 600000;
    try { V4 = Number((await pool.functions.get_version()).result?.value || 0) >= 4; } catch (e) {}
  }
  async function loadBalances() {
    if (!W.address) return;
    // each balance on its own, two tries; a failed read keeps the last known value instead of blanking the rest
    const addr = W.address;
    const one = async t => { for (let i = 0; i < 2; i++) { try { return big((await token(t.sym).functions.balanceOf({ owner: addr })).result?.value); } catch (e) { await new Promise(r => setTimeout(r, 600)); } } return null; };
    const rows = await Promise.all(CFG.tokens.map(async t => [t.sym, await one(t)]));
    if (W.address !== addr) return;
    const prev = W.bal || {};
    W.bal = Object.fromEntries(rows.map(([k, v]) => [k, v == null ? (prev[k] ?? 0n) : v]));
    W.balErr = rows.some(([, v]) => v == null);
    W.balFor = addr; // balances on screen are this account's (until then the wallet box says it is still reading)
    try { W.mana = Number(await provider.getAccountRc(addr)) / 1e8; } catch (e) {}
  }
  // USD value of each token at its price on Koinos (vUSDT = $1, KOIN from KoinDX's KOIN/vUSDT pool, every other
  // token from its KOIN pool). Bridged tokens can trade away from their outside price, e.g. vUSDC below $1.
  const pxOf = sym => {
    const t = T[sym]; if (t.usd) return t.usd; if (sym === 'KOIN') return KOIN_USD;
    const p = POOLS.find(q => (q.A === 'KOIN' && q.B === sym) || (q.B === 'KOIN' && q.A === sym));
    if (p && p.ra && p.rb && KOIN_USD) {
      const k = fromRaw(p.A === 'KOIN' ? p.ra : p.rb, T.KOIN.dec), o = fromRaw(p.A === 'KOIN' ? p.rb : p.ra, t.dec);
      if (o > 0) return KOIN_USD * k / o;
    }
    return MARKET[sym] || 0;
  };
  const usdOf = (sym, raw) => fromRaw(raw, T[sym].dec) * pxOf(sym);
  const poolUsd = p => { const a = usdOf(p.A, p.ra), b = usdOf(p.B, p.rb); return a && b ? a + b : (a || b) * 2; };

  // KoinDX market prices (USD) per token, from each token's deepest KoinDX pair. Used to start a new pool at
  // the market price: starting off-price would let the first arbitrage trade take value from your deposit.
  let MARKET = {}, KDX = [], KDX_RAW = [], KDX_DONE = false;
  const useKdx = all => {
    const symOf = id => { const t = byId(id === 'koin' ? T.KOIN.id : id); return t && t.sym; };
    KDX = all.map(p => ({ id: p.id, a: symOf(p.token0.id), b: symOf(p.token1.id) })).filter(p => p.a && p.b && p.a !== p.b);
    KDX_RAW = all;
  };
  // KoinDX's pool list from this browser's last visit (2 days at most), so the swap can start routing at once.
  // Only the pool list: every quote re-reads the reserves of the pools it uses from the chain before it is shown
  // as live, and MARKET (the start price for a new pool) is only ever set from a fresh download.
  const KDX_CACHE = 'afp-kdx-pairs';
  const slimTok = t => ({ id: t.id, symbol: t.symbol, name: t.name, decimals: t.decimals });
  function loadKdxCache() {
    try {
      const c = JSON.parse(localStorage.getItem(KDX_CACHE) || 'null');
      if (!c || !Array.isArray(c.pairs) || !c.pairs.length || !(Date.now() - c.at < 2 * 864e5)) return;
      useKdx(c.pairs); KDX_DONE = true;
    } catch (e) {}
  }
  async function loadMarket() {
    try {
      const page = async pg => (await (await fetch(`https://api.koindx.com/v2/pairs?pageSize=100&page=${pg}`)).json()).result || [];
      // the first 3 pages at the same time (KoinDX's whole list fits today), more one by one only if they are full
      const first = [1, 2, 3].map(pg => page(pg).then(r => ({ r }), e => ({ e })));
      const all = []; let more = true;
      for (const f of first) { if (!more) break; const x = await f; if (x.e) throw x.e; all.push(...x.r); if (x.r.length < 100) more = false; }
      for (let pg = 4; more && pg < 12; pg++) { const r = await page(pg); all.push(...r); if (r.length < 100) more = false; }
      const best = {};
      for (const p of all) for (const [t, r] of [[p.token0.id, +p.reserve0], [p.token1.id, +p.reserve1]]) {
        const u = +p.reserveUSD; const id = t === 'koin' ? T.KOIN.id : t;
        if (r > 0 && u > ((best[id] || {}).liq || 0)) best[id] = { px: u / 2 / r, liq: u };
      }
      MARKET = Object.fromEntries(CFG.tokens.map(t => [t.sym, best[t.id] ? best[t.id].px : 0]));
      // KoinDX pairs between tokens this page knows, for the best-price router
      useKdx(all);
      try { localStorage.setItem(KDX_CACHE, JSON.stringify({ at: Date.now(), pairs: all.map(p => ({ id: p.id, token0: slimTok(p.token0), token1: slimTok(p.token1), reserve0: p.reserve0, reserve1: p.reserve1, reserveUSD: p.reserveUSD })) })); } catch (e) {}
    } catch (e) { MARKET = {}; }
    KDX_DONE = true;
  }

  // ---------- any token: pools created from the Owner panel are found on chain ----------
  // The pool contract announces every new pool (pool.pool_created_event). Only the owner can create pools,
  // so the owner wallet's history lists them all: no list to edit when a new pair is added.
  // your rule: no KOINDX pools. VHP is allowed only as a small seed pool (Carl, 2026-12-04: VHP in a pool is VHP
  // that is not mining), so the page lets the owner create KOIN/VHP but never pools a fake token named VHP.
  const VHP_ID = '12Y5vW6gk8GceH53YfRkRre2Rrcsgw7Naq';
  const blocked = t => /^KOINDX$/i.test(t.sym) || (/^VHP$/i.test(t.sym) && t.id !== VHP_ID);
  const isAddr = a => /^1[1-9A-HJ-NP-Za-km-z]{25,34}$/.test(a || '');
  function addToken(t) {
    const have = byId(t.id); if (have) return have;
    const tk = { id: t.id, sym: T[t.sym] ? `${t.sym}·${t.id.slice(-4)}` : t.sym, dec: t.dec, name: t.name };
    CFG.tokens.push(tk); T[tk.sym] = tk; plainAbis[tk.id] = JSON.parse(JSON.stringify(TOKEN_ABI));
    return tk;
  }
  const TOKEN_CACHE = {};
  async function lookupToken(id) {
    const known = byId(id); if (known) return known;
    if (TOKEN_CACHE[id]) return TOKEN_CACHE[id];
    const c = new Contract({ id, abi: utils.tokenAbi, provider });
    const get = f => c.functions[f]().then(r => r.result && r.result.value).catch(() => undefined);
    const [sym, dec, name] = await Promise.all([get('symbol'), get('decimals'), get('name')]);
    if (!sym || dec === undefined || dec === null) throw new Error(`${short(id)} doesn't answer like a token (no symbol or decimals). Check the address.`);
    return (TOKEN_CACHE[id] = { id, sym: String(sym).replace(/[^\w.-]/g, '').slice(0, 12) || 'TOKEN', dec: Number(dec), name: String(name || sym) });
  }
  // pools the owner created (js/pool-discovery.js: newest history first, then forward from where the last visit
  // got to; that position is a per-browser convenience in localStorage and the page works the same without it)
  async function discoverPools() {
    const who = OWNER || CFG.owner; if (!CONTRACT || !isAddr(who) || !window.AFPDiscover) return false;
    const KEY = 'afp-discover:' + CONTRACT;
    // (the finder checks the saved state and starts over if it is damaged or belongs to another owner)
    let state = {}; try { state = JSON.parse(localStorage.getItem(KEY) || '{}'); } catch (e) {}
    if (!state || typeof state !== 'object' || Array.isArray(state)) state = {};
    const pairs = await window.AFPDiscover.discover({ call: (m, p) => provider.call(m, p), decode: e => pool.decodeEvent(e), owner: who, contract: CONTRACT, state });
    try { localStorage.setItem(KEY, JSON.stringify(state)); } catch (e) {}
    const found = pairs.map(([a, b]) => ({ a, b }));
    let added = false;
    for (const f of found) {
      try {
        const ta = addToken(await lookupToken(f.a)), tb = addToken(await lookupToken(f.b));
        const has = CFG.pairs.some(([x, y]) => T[x] && T[y] && ((T[x].id === ta.id && T[y].id === tb.id) || (T[x].id === tb.id && T[y].id === ta.id)));
        if (!has) { CFG.pairs.push([ta.sym, tb.sym]); added = true; }
      } catch (e) { console.warn('pool tokens', f, e); }
    }
    return added;
  }

  // ---------- render ----------

  // ---------- 24-hour volume: the contract's own swap events from the last 24 hours, valued in USD ----------
  let VOL = null; // { 'idA/idB' (sorted): { usd, n } }, or null until the first read
  const pairKey = (a, b) => [a, b].sort().join('/');
  async function txTimes(ids) {
    const blockOf = {}, ts = {};
    for (let i = 0; i < ids.length; i += 50) {
      const r = await provider.call('transaction_store.get_transactions_by_id', { transaction_ids: ids.slice(i, i + 50) });
      (r.transactions || []).forEach((t, k) => { blockOf[(t.transaction && t.transaction.id) || ids[i + k]] = (t.containing_blocks || [])[0]; });
    }
    const bids = [...new Set(Object.values(blockOf).filter(Boolean))];
    for (let i = 0; i < bids.length; i += 50) {
      const r = await provider.call('block_store.get_blocks_by_id', { block_ids: bids.slice(i, i + 50), return_block: true, return_receipt: false });
      for (const b of r.block_items || []) ts[b.block_id] = Number((b.block && b.block.header && b.block.header.timestamp) || 0);
    }
    const out = {}; for (const id of ids) out[id] = ts[blockOf[id]] || 0; return out;
  }
  async function loadVolume() {
    if (!CONTRACT) return;
    const cutoff = Date.now() - 864e5, swaps = [];
    let seq = null;
    for (let page = 0; page < 10; page++) { // newest first, 500 at a time, until we pass 24 hours ago
      const params = { address: CONTRACT, limit: 500, ascending: false, irreversible: false };
      if (seq != null) params.seq_num = String(seq);
      const r = await provider.call('account_history.get_account_history', params);
      const vals = (r && r.values) || [];
      for (const v of vals) for (const e of ((v.trx && v.trx.receipt && v.trx.receipt.events) || [])) {
        if (e.source !== CONTRACT || e.name !== 'pool.swap_event') continue;
        const d = pb(b64(e.data));
        if (d[2] && d[3]) swaps.push({ id: v.trx.transaction.id, a: utils.encodeBase58(d[2]), b: utils.encodeBase58(d[3]), amt: BigInt(d[4] || 0n), out: BigInt(d[5] || 0n) });
      }
      if (vals.length < 500) break;
      const oldest = vals.reduce((m, v) => (+v.seq_num < +m.seq_num ? v : m), vals[0]);
      if (oldest.trx) { const t = (await txTimes([oldest.trx.transaction.id]))[oldest.trx.transaction.id]; if (t && t < cutoff) break; }
      seq = +oldest.seq_num - 1; if (seq < 0) break;
    }
    const times = swaps.length ? await txTimes([...new Set(swaps.map(x => x.id))]) : {};
    const vol = {};
    for (const x of swaps) {
      if (!(times[x.id] >= cutoff)) continue;
      const ti = byId(x.a), to = byId(x.b), k = pairKey(x.a, x.b);
      const v = vol[k] = vol[k] || { usd: 0, n: 0 };
      // valued at today's price of the token going in, or of the token coming out if the first has no price
      const vin = ti ? fromRaw(x.amt, ti.dec) * pxOf(ti.sym) : 0, vout = to ? fromRaw(x.out, to.dec) * pxOf(to.sym) : 0;
      v.n++; v.usd += vin || vout;
    }
    VOL = vol; renderPools();
  }
  const volOf = p => (VOL ? VOL[pairKey(T[p.A].id, T[p.B].id)] || { usd: 0, n: 0 } : null);
  // pools table order: largest liquidity first; click Liquidity / Volume / Your share (or pick on a phone) to change it
  let SORT = { key: 'liq', dir: -1 };
  const sortVal = { liq: p => poolUsd(p), vol: p => { const v = volOf(p); return v ? v.usd : 0; }, share: p => (p.total ? Number(p.mine) / Number(p.total) : 0) };
  function paintSort() {
    document.querySelectorAll('#list th[data-sort]').forEach(th => {
      const on = th.dataset.sort === SORT.key;
      th.setAttribute('aria-sort', on ? (SORT.dir < 0 ? 'descending' : 'ascending') : 'none');
      th.querySelector('.arr').textContent = on ? (SORT.dir < 0 ? '▼' : '▲') : '';
    });
    if ($('pSort')) $('pSort').value = SORT.key;
  }
  function renderPools() {
    const body = $('pBody');
    if (!CONTRACT) {
      body.innerHTML = CFG.pairs.slice(0, 5).map(([a, b]) => `<tr><td>${a} / ${b}</td><td><span class="feeTag">${a === 'KOIN' ? '3%' : '1%'}</span></td><td colspan="6" class="mute">planned</td></tr>`).join('');
      return;
    }
    if (!POOLS.length) { body.innerHTML = `<tr><td colspan="8" class="empty">${LOADED ? 'No pools yet.' : 'Loading pools…'}</td></tr>`; return; }
    const by = sortVal[SORT.key];
    const list = POOLS.slice().sort((x, y) => (by(y) - by(x)) * -SORT.dir || poolUsd(y) - poolUsd(x));
    paintSort();
    body.innerHTML = list.map(p => {
      const share = p.total ? Number(p.mine) / Number(p.total) * 100 : 0;
      const price = p.ra ? fromRaw(p.rb, T[p.B].dec) / fromRaw(p.ra, T[p.A].dec) : 0;
      return `<tr><td>${p.A} / ${p.B}</td><td><span class="feeTag">${p.fee / 100}%</span></td>
        <td class="resCell"><span><span>${fmt(fromRaw(p.ra, T[p.A].dec), 4)} ${p.A}</span> <span>· ${fmt(fromRaw(p.rb, T[p.B].dec), 4)} ${p.B}</span></span></td>
        <td>${price && price < 0.001 ? `1 ${p.B} = ${fmt(1 / price, 4)} ${p.A}` : `1 ${p.A} = ${fmt(price, price < 1 ? 8 : 4)} ${p.B}`}</td><td>${usd(poolUsd(p))}</td>
        <td>${(v => (v == null ? '…' : !v.n ? '$0' : v.usd ? usd(v.usd) : '—'))(volOf(p))}</td>
        <td>${p.mine ? fmt(share, 2) + '%' : '—'}</td>
        <td class="actCell"><span class="poolActs"><button type="button" class="go" data-pool-act="trade" data-a="${esc(p.A)}" data-b="${esc(p.B)}">Trade</button><button type="button" data-pool-act="add" data-a="${esc(p.A)}" data-b="${esc(p.B)}">Add liquidity</button></span></td></tr>`;
    }).join('');
    $('sPools').textContent = String(POOLS.length);
    $('sTvl').textContent = usd(POOLS.reduce((a, p) => a + poolUsd(p), 0));
    if ($('sVol')) $('sVol').textContent = VOL ? usd(Object.values(VOL).reduce((a, v) => a + v.usd, 0)) : '—';
  }
  function renderWallet() {
    const on = !!W.address;
    $('wBtns').hidden = on; $('wInfo').hidden = !on;
    $('wVia').textContent = on && viaKV(W.address) ? 'KOIN Vault' : on && viaWC(W.address) ? 'phone wallet' : '';
    if (on) {
      $('wAddr').textContent = short(W.address); $('wAddr').title = W.address;
      renderPick(W.address);
      const held = CFG.tokens.filter(t => (W.bal[t.sym] || 0n) > 0n);
      $('wBal').innerHTML = W.balFor !== W.address && !held.length ? '<div class="mute" style="grid-column:1/-1;font-size:14px">Reading balances…</div>' : (held.length ? held.map(t => `<div><b>${fmt(fromRaw(W.bal[t.sym], t.dec), t.sym === 'vETH' ? 6 : 2)}</b><span>${t.sym}</span></div>`).join('')
        : (W.balErr ? '' : '<div class="mute" style="grid-column:1/-1;font-size:14px">No KOIN, vETH, vUSDT, vUSDC or UP in this account yet.</div>'))
        + (W.balErr ? '<div class="mute" style="grid-column:1/-1;font-size:13.5px">Some balances could not be read just now; they refresh every few seconds.</div>' : '');
    }
    $('ownerBox').hidden = !(on && OWNER && OWNER === W.address);
    $('hoAcceptBox').hidden = !(on && PENDING && PENDING.addr && PENDING.addr === W.address && OWNER !== W.address);
    document.body.classList.toggle('txbusy', !!W.busy);
    window.dispatchEvent(new CustomEvent('afp:wallet', { detail: { address: W.address || null } }));
  }
  function fillSelects() {
    const syms = CFG.tokens.map(t => t.sym);
    const opt = (list, v) => list.map(s => `<option ${s === v ? 'selected' : ''}>${s}</option>`).join('');
    const lp = $('lPool').value;
    const list = CONTRACT ? POOLS.map(p => `${p.A}/${p.B}`) : CFG.pairs.slice(0, 5).map(x => x.join('/'));
    $('lPool').innerHTML = list.map(k => `<option ${k === lp ? 'selected' : ''}>${k}</option>`).join('');
    const other = v => `<option value="__other" ${v === '__other' ? 'selected' : ''}>Other token…</option>`;
    const ca = $('cA').value || 'KOIN', cb = $('cB').value || 'vETH';
    $('cA').innerHTML = opt(syms, ca) + other(ca);
    $('cB').innerHTML = opt(syms, cb) + other(cb);
    $('cAxRow').hidden = $('cA').value !== '__other'; $('cBxRow').hidden = $('cB').value !== '__other';
  }
  function renderFeeSettings() {
    $('fsNow').textContent = FEES.collector ? `Now: bot ${short(FEES.collector)} claims into ${short(FEES.fee_to)}` : 'Now: off (only you can claim)';
  }
  async function doFeeSettings() {
    const a = $('fsAddr').value.trim();
    if (!/^1[1-9A-HJ-NP-Za-km-z]{25,34}$/.test(a)) throw new Error('That does not look like a Koinos address.');
    if (!(await review({ title: 'Let the bot auto-claim fees', intro: 'The bot will claim the owner fees and can only send them to this same address. You can change or turn this off any time.', rows: [['Collector', short(a)], ['Fees go to', short(a)]] }))) return;
    await send([await op(pool, 'set_fee_settings', { fee_to: a, collector: a })], 'Set auto-claim to ' + short(a));
  }
  function renderV2() {
    $('v2Box').hidden = !V2; if (!V2) return;
    const keep = $('pfPool').value;
    const html = POOLS.map(p => `<option value="${p.A}/${p.B}">${p.A}/${p.B} · now ${p.fee / 100}% fee, owner ${(p.os ?? 1000) / 100}% of it</option>`).join('');
    if ($('pfPool').dataset.h !== html) { $('pfPool').innerHTML = html; $('pfPool').dataset.h = html; if (keep) $('pfPool').value = keep; }
    $('pzNow').textContent = (V2.paused ? 'PAUSED: swaps and deposits are stopped; withdrawals still work.' : 'Running normally.') + (V2.stale ? ' (could not refresh just now; the button checks the chain before it sends)' : '');
    $('pzGo').textContent = V2.paused ? 'Resume swaps and deposits' : 'Pause swaps and deposits';
    const t = x => new Date(Number(x)).toLocaleString();
    const a = Number(V2.up.announced_at || 0), now = Date.now();
    $('upNow').textContent = (V2.delay ? '48-hour delay: ON. ' : '48-hour delay: OFF (you can switch it on later; it is one way). ')
      + (!a ? 'No upgrade announced.' : now > Number(V2.up.allowed_until) ? 'The last announcement has expired.' : `Upgrade announced: the contract key may upload from ${t(V2.up.allowed_from)} until ${t(V2.up.allowed_until)}.`);
    $('upCancel').disabled = !a;
    $('hoBox').hidden = !(PENDING && PENDING.v3);
    if (PENDING && PENDING.v3) {
      $('hoNow').textContent = PENDING.addr ? `Proposed new owner: ${PENDING.addr}. It must connect here and press "Accept owner role".` : 'No owner change is proposed.';
      $('hoCancel').disabled = !PENDING.addr;
    }
  }
  // set_pool_fees: fee 0.01%-3%, owner cut 0-20% of the fee (the contract enforces the same caps)
  async function doPoolFees() {
    const [a, b] = ($('pfPool').value || '').split('/'); const p = findPool(a, b);
    if (!p) throw new Error('Pick a pool.');
    const num = id => parseFloat(String($(id).value).replace(',', '.'));
    const fee = Math.round(num('pfFee') * 100), os = Math.round(num('pfOwner') * 100);
    if (!(fee >= 1 && fee <= 300)) throw new Error('The pool fee must be between 0.01% and 3%.');
    if (!(os >= 0 && os <= 2000)) throw new Error('The owner cut must be between 0% and 20% of the fee.');
    if (!(await review({ title: `Change the fees of ${a}/${b}`, intro: 'Takes effect from the next trade. You can change it again any time, within the caps.', rows: [['Pool fee', `${p.fee / 100}% → ${fee / 100}%`], ['Owner cut of the fee', `${(p.os ?? 1000) / 100}% → ${os / 100}%`], ['LPs get', `${+(fee / 100 * (1 - os / 10000)).toFixed(4)}% of every trade`]] }))) return;
    await send([await op(pool, 'set_pool_fees', { token_a: T[p.A].id, token_b: T[p.B].id, fee_bps: fee, owner_share_bps: os })], `Set fees ${a}/${b} to ${fee / 100}% / ${os / 100}%`);
  }
  async function doPause() {
    const on = !((await pool.functions.get_paused()).result || {}).value; // from the chain, not the last refresh
    if (!(await review({ title: on ? 'Pause swaps and deposits' : 'Resume swaps and deposits', intro: on ? 'Every pool stops swaps and deposits. Withdrawals keep working. Resume any time.' : 'Swaps and deposits start again in every pool.', rows: [['Contract', short(CONTRACT)]] }))) return;
    await send([await op(pool, 'set_paused', { value: on })], on ? 'Pause pools' : 'Resume pools');
  }
  async function doAnnounce() {
    if (!(await review({ title: 'Announce a code upgrade', intro: V2.delay ? 'Public and on-chain. The contract key can upload new code from 48 hours after this, for 7 days.' : 'Public and on-chain. The contract key can upload new code from now, for 24 hours. Press "Cancel upgrade" after the upload.', rows: [['Contract', short(CONTRACT)]], warn: 'Only do this when you are about to upgrade (Claude gives you the steps).' }))) return;
    await send([await op(pool, 'announce_upgrade', {})], 'Announce upgrade');
  }
  // v3 owner handover, step 1 (owner): propose a new owner wallet, or cancel a proposal
  async function doPropose(cancel) {
    const to = cancel ? '' : String($('hoAddr').value || '').trim();
    if (!cancel) {
      if (!isAddr(to)) throw new Error('Paste the new owner wallet address (it starts with 1).');
      if (to === CONTRACT) throw new Error('The pool contract can not be its own owner.');
      if (to === W.address) throw new Error('That wallet is already the owner.');
    }
    if (!(await review(cancel
      ? { title: 'Cancel the owner proposal', intro: 'The proposed wallet can no longer accept. You stay the owner.', rows: [['Contract', short(CONTRACT)]] }
      : { title: 'Propose a new owner', intro: 'Nothing changes yet. The new wallet must connect here and press "Accept owner role". Then it is the owner and this wallet is not; the auto-claim setting is switched off and the new owner sets it again.', rows: [['Contract', short(CONTRACT)], ['New owner', to]], warn: 'Check every character of the address. Only that wallet can accept. Use a normal wallet, never a contract address. If it is not accepted soon, press "Cancel proposal".' }))) return;
    await send([await op(pool, 'propose_owner', { owner: to })], cancel ? 'Cancel owner proposal' : 'Propose new owner');
  }
  // step 2 (the proposed wallet): take over the owner role
  async function doAcceptOwner() {
    const v = (await pool.functions.get_pending_owner()).result?.value || ''; // from the chain, not the last refresh
    if (v !== W.address) throw new Error('This wallet is not the proposed owner (any more).');
    if (!(await review({ title: 'Accept the owner role', intro: 'This wallet becomes the pool owner at once. The old owner wallet loses every owner right: its auto-claim setting is switched off and any announced upgrade is cancelled. Set auto-claim again in the owner panel if you want it.', rows: [['Contract', short(CONTRACT)], ['New owner', W.address]] }))) return;
    await send([await op(pool, 'accept_owner', {})], 'Accept owner role');
  }
  // Baskets contract upgrade window (audit round 3): its own buttons, so the pool's are never pressed by mistake
  async function doBkAnnounce() {
    if (!CFG.baskets) throw new Error('This page does not know the Baskets contract.');
    if (!W.address || ((await bkC().functions.get_settings()).result || {}).owner !== W.address) throw new Error('Connect the Baskets owner wallet first.');
    if (!(await review({ title: 'Announce a Baskets code upgrade', intro: 'Public and on-chain. For 24 hours, ONE upload paid by this wallet and signed by the Baskets contract key is allowed. Press "Cancel Baskets upgrade" right after the upload.', rows: [['Contract', CFG.baskets]], warn: 'This is the Baskets contract, not the pool. Only do this when you are about to upgrade it (Claude gives you the steps).' }))) return;
    await send([await op(bkC(), 'announce_upgrade', {})], 'Announce Baskets upgrade');
    await paintBk();
  }
  async function doBkCancel() {
    if (!CFG.baskets) throw new Error('This page does not know the Baskets contract.');
    if (!W.address || ((await bkC().functions.get_settings()).result || {}).owner !== W.address) throw new Error('Connect the Baskets owner wallet first.');
    if (!(await review({ title: 'Cancel the Baskets upgrade window', intro: 'Closes the Baskets upload window. No upload is possible until the next announcement.', rows: [['Contract', CFG.baskets]] }))) return;
    await send([await op(bkC(), 'cancel_upgrade', {})], 'Cancel Baskets upgrade');
    await paintBk();
  }
  async function paintBk() {
    const el = $('bkUpNow'); if (!el || !CFG.baskets) return;
    try {
      const up = (await bkC().functions.get_upgrade()).result || {}, a = Number(up.announced_at || 0);
      const open = !!a && Date.now() <= Number(up.allowed_until);
      el.textContent = open ? `Baskets upgrade window OPEN until ${new Date(Number(up.allowed_until)).toLocaleString()}. Press "Cancel Baskets upgrade" unless you are uploading right now.` : 'No Baskets upgrade window open.';
      $('bkCancel').disabled = !a;
    } catch (e) { el.textContent = 'Could not read the Baskets upgrade window just now.'; }
  }
  async function doCancelUp() {
    if (!(await review({ title: 'Cancel the announced upgrade', intro: 'Closes the upload window. No upload is possible until the next announcement.', rows: [['Contract', short(CONTRACT)]] }))) return;
    await send([await op(pool, 'cancel_upgrade', {})], 'Cancel upgrade');
  }
  // AB-023: the owner wallet pays for code uploads. deploy.js builds the upload (payer = owner, signed by the contract
  // key) into a file; here the file is checked (js/prepared-upload.js), Kondor adds the owner's signature, the page
  // makes sure nothing in the transaction changed while signing, and sends it.
  // the transaction id rebuilt offline from the header fields and the operations themselves (all fields given: no node call)
  const rebuildTx = async t => { const h = t.header; return JSON.parse(JSON.stringify(await Transaction.prepareTransaction({ header: { chain_id: h.chain_id, rc_limit: h.rc_limit, nonce: h.nonce, payer: h.payer, ...(h.payee ? { payee: h.payee } : {}) }, operations: JSON.parse(JSON.stringify(t.operations)) }))); };
  const rebuildId = async t => (await rebuildTx(t)).id;
  // the pool code build "Send prepared upgrade" accepts: v4 with the AB-043 upload gate (contracts/pool/build/release/pool.wasm; a test checks it)
  const POOL_WASM_SHA256 = 'a8cf1a548de1750484714fa2d55fe87eaf651f336c5766f2a7dbde0800638c7f';
  // Baskets (audit round 3): the same flow for an upgrade of the Baskets contract (contracts/baskets/deploy.js upgrade)
  const bkC = () => new Contract({ id: CFG.baskets, abi: window.BASKETS_ABI, provider });
  const POOL_TARGET = () => ({ contract: CONTRACT, kinds: ['upgrade', 'reupload'], wasm: POOL_WASM_SHA256, name: 'pool',
    window: async () => { const up = (await pool.functions.get_upgrade()).result || {}, now = Date.now(); return !!Number(up.announced_at || 0) && !up.cancelled && now >= Number(up.allowed_from) && now <= Number(up.allowed_until); },
    owner: async () => OWNER, announce: 'Announce upgrade' });
  const BASKETS_TARGET = () => ({ contract: CFG.baskets, kinds: ['baskets-upgrade'], wasm: BASKETS_WASM_SHA256, name: 'Baskets',
    window: async () => { const up = (await bkC().functions.get_upgrade()).result || {}; return !!Number(up.announced_at || 0) && Date.now() <= Number(up.allowed_until); },
    owner: async () => ((await bkC().functions.get_settings()).result || {}).owner, announce: 'Announce Baskets upgrade' });
  async function doSendPrepared(fileObj, tgt = POOL_TARGET()) {
    if (!tgt.contract) throw new Error('This page does not know that contract.');
    if (!W.address || W.address !== OWNER || (await tgt.owner()) !== W.address) throw new Error('Connect the owner wallet first.');
    if (viaKV(W.address) || viaWC(W.address)) throw new Error('Sending a prepared upgrade needs the Kondor browser wallet (KOIN Vault and phone wallets can not add a signature to it).');
    if (W.busy) throw new Error('Another transaction is still in progress.');
    if (fileObj.size > 2e6) throw new Error('That file is too big to be a prepared upgrade.');
    const [nonce, chainId] = await Promise.all([provider.getNextNonce(W.address), provider.getChainId()]);
    const r = await window.AFPPrepared.checkPrepared(await fileObj.text(), { owner: W.address, contract: tgt.contract, kinds: tgt.kinds, name: tgt.name, nonce, chainId, rebuildId, wasmSha256: tgt.wasm });
    if (!r.ok) throw new Error('Not sent. ' + r.errors.join(' '));
    // the contract only accepts the upload inside the announced window: check before the owner signs (else mana is wasted)
    if (!(await tgt.window())) throw new Error(`Not sent. The upload window is not open: press "${tgt.announce}" first (then get a fresh file from deploy.js).`);
    if (!(await review({ title: r.file.what === 'reupload' ? 'Send the prepared re-upload' : r.file.what === 'baskets-upgrade' ? 'Send the prepared Baskets upgrade' : 'Send the prepared code upgrade', intro: 'This replaces the ' + tgt.name + ' contract\'s code with the code in the file. Compare the fingerprint with the one Claude gave you in chat: every character must match.', rows: r.rows, warn: 'Only send a file Claude gave you, right after "' + tgt.announce + '". If anything looks different, press Cancel.' }))) return;
    if (!(window.TermsGate && await window.TermsGate.beforeSend())) throw new Error('You need to agree to the Terms of Use before sending a transaction.');
    W.busy = true; renderAll();
    try {
      const tx = JSON.parse(JSON.stringify(r.tx)), id = tx.id, first = tx.signatures[0];
      toast('Check the Kondor popup to review and sign.', 'info', 8000);
      const maxRc = await provider.getAccountRc(W.address).catch(() => 0);
      if (!(Number(maxRc) > 0)) throw new Error('Could not read the owner wallet\'s mana from the node. Nothing was sent. Try again in a minute.');
      const signed = await kondor.getSigner(W.address).signTransaction(tx, plainAbis);
      // Kondor may only add the owner's signature, or re-set the mana limit; the operations (as encoded), network, nonce
      // and payer must stay exactly as checked above
      const c = await window.AFPPrepared.checkSigned(signed, r.tx, { rebuildTx, maxRc });
      if (!c.ok) throw new Error('The transaction changed while signing. Nothing was sent. ' + c.errors.join(' '));
      if (!c.direct) {
        // Kondor re-made the header (new id): the contract key must sign that final id. Save it for deploy.js send.
        const name = `${r.file.what}-tx-signed.json`;
        const blob = new Blob([JSON.stringify({ ...r.file, signed_by_owner: new Date().toISOString(), transaction: c.tx })], { type: 'application/json' });
        const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click();
        setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 5000);
        logAct({ t: Date.now(), label: 'Signed ' + r.file.what + ' saved (not sent)', id: signed.id, status: 'saved' });
        toast(`Signed and saved as ${name} in your Downloads (NOT sent yet). Now run the deploy.js send command Claude gave you.`, 'ok', 30000);
        return;
      }
      const { receipt } = await provider.sendTransaction(c.tx, true);
      logAct({ t: Date.now(), label: 'Send prepared ' + r.file.what, id, status: 'sent' });
      if (receipt && receipt.reverted) { logAct({ id, status: 'reverted' }); throw new Error('The chain refused the upload (reverted). The contract did not change. Send Claude this message.'); }
      try { await provider.wait(id, 'byBlock', 60000); logAct({ id, status: 'confirmed' }); toast('Upload confirmed. Now run the deploy.js confirm command Claude gave you.', 'ok', 15000); }
      catch (e) { logAct({ id, status: 'sent (not yet confirmed)' }); toast('Sent. Run the deploy.js confirm command in a minute.', 'info', 15000); }
      await refresh();
    } catch (e) {
      const msg = String(e && e.message || e);
      if (/reject|denied|cancel/i.test(msg)) throw new Error('You rejected the transaction in Kondor. Nothing was sent.');
      throw e;
    } finally { W.busy = false; renderAll(); }
  }
  // Baskets contract set-up (one time): contracts/baskets/deploy.js prepares ONE transaction (upload + initialize, paid by
  // the owner wallet, signed by the new contract key). The page rebuilds both operations itself and refuses the file
  // unless they match exactly: the owner wallet, the official vUSDT, the site's fee wallet (CFG.feeTo, Carl's choice
  // 3 Dec 2026) and Carl's settings (10 vUSDT a week, 50 at once, 1 vUSDT request fee).
  const BASKETS_SETTINGS = { price_per_week: '1000000000', max_active: 50, request_fee: '100000000' };
  // the fingerprint of contracts/baskets/build/release/baskets.wasm: initialize RUNS inside a transaction the owner wallet
  // signs, so only this exact code may be set up from here (a test checks it against the build)
  const BASKETS_WASM_SHA256 = '8931872a83f63bb9f8cef0e4562adbce85bc35357a1d733b861b5b6945edeb6a';
  const basketsOps = (contract, bytecodeB64) => window.AFPPrepared.basketsSetupOps(Contract, window.BASKETS_ABI, contract, bytecodeB64,
    { owner: W.address, pay_token: window.OFFICIAL_TOKENS.koinos.find(t => t.sym === 'vUSDT').id, fee_to: CFG.feeTo, ...BASKETS_SETTINGS });
  async function doSendBaskets(fileObj) {
    if (!W.address || W.address !== OWNER) throw new Error('Connect the owner wallet first.');
    if (viaKV(W.address) || viaWC(W.address)) throw new Error('Sending the Baskets setup needs the Kondor browser wallet (KOIN Vault and phone wallets can not add a signature to it).');
    if (W.busy) throw new Error('Another transaction is still in progress.');
    if (!window.BASKETS_ABI || !window.OFFICIAL_TOKENS || !window.OFFICIAL_TOKENS.koinos.some(t => t.sym === 'vUSDT')) throw new Error('This page could not load the Baskets contract description or the token list. Reload and try again.');
    if (fileObj.size > 2e6) throw new Error('That file is too big to be a Baskets setup file.');
    const [nonce, chainId] = await Promise.all([provider.getNextNonce(W.address), provider.getChainId()]);
    const r = await window.AFPPrepared.checkPreparedBaskets(await fileObj.text(), { owner: W.address, feeTo: CFG.feeTo, payToken: window.OFFICIAL_TOKENS.koinos.find(t => t.sym === 'vUSDT').id, settings: BASKETS_SETTINGS, wasmSha256: BASKETS_WASM_SHA256, nonce, chainId, rebuildId, expectedOps: basketsOps });
    if (!r.ok) throw new Error('Not sent. ' + r.errors.join(' '));
    if (!(await review({ title: 'Set up the Baskets contract', intro: 'This uploads the Baskets contract and sets it up in one transaction. Compare the fingerprint with the one Claude gave you in chat: every character must match.', rows: r.rows, warn: 'Only send a file Claude gave you. If anything looks different, press Cancel.' }))) return;
    if (!(window.TermsGate && await window.TermsGate.beforeSend())) throw new Error('You need to agree to the Terms of Use before sending a transaction.');
    W.busy = true; renderAll();
    try {
      const tx = JSON.parse(JSON.stringify(r.tx)), id = tx.id;
      toast('Check the Kondor popup to review and sign.', 'info', 8000);
      const maxRc = await provider.getAccountRc(W.address).catch(() => 0);
      if (!(Number(maxRc) > 0)) throw new Error('Could not read the owner wallet\'s mana from the node. Nothing was sent. Try again in a minute.');
      const abis = { ...plainAbis, [r.file.contract]: JSON.parse(JSON.stringify(window.BASKETS_ABI)) };
      const signed = await kondor.getSigner(W.address).signTransaction(tx, abis);
      const c = await window.AFPPrepared.checkSigned(signed, r.tx, { rebuildTx, maxRc });
      if (!c.ok) throw new Error('The transaction changed while signing. Nothing was sent. ' + c.errors.join(' '));
      if (!c.direct) {
        // Kondor re-made the header (new id): the contract key must sign that final id. Save it for deploy.js send.
        const name = 'baskets-deploy-tx-signed.json';
        const blob = new Blob([JSON.stringify({ ...r.file, signed_by_owner: new Date().toISOString(), transaction: c.tx })], { type: 'application/json' });
        const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click();
        setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 5000);
        logAct({ t: Date.now(), label: 'Signed Baskets setup saved (not sent)', id: signed.id, status: 'saved' });
        toast(`Signed and saved as ${name} in your Downloads (NOT sent yet). Now run the deploy.js send command Claude gave you.`, 'ok', 30000);
        return;
      }
      const { receipt } = await provider.sendTransaction(c.tx, true);
      logAct({ t: Date.now(), label: 'Send Baskets setup', id, status: 'sent' });
      if (receipt && receipt.reverted) { logAct({ id, status: 'reverted' }); throw new Error('The chain refused it (reverted). Nothing was set up. Send Claude this message.'); }
      try { await provider.wait(id, 'byBlock', 60000); logAct({ id, status: 'confirmed' }); toast('Sent. Now run the deploy.js confirm command Claude gave you.', 'ok', 15000); }
      catch (e) { logAct({ id, status: 'sent (not yet confirmed)' }); toast('Sent. Run the deploy.js confirm command in a minute.', 'info', 15000); }
    } catch (e) {
      const msg = String(e && e.message || e);
      if (/reject|denied|cancel/i.test(msg)) throw new Error('You rejected the transaction in Kondor. Nothing was sent.');
      throw e;
    } finally { W.busy = false; renderAll(); }
  }
  // Roadmap votes contract set-up (one time): contracts/votes/deploy.js prepares ONE transaction (paid by the owner
  // wallet, signed by the new contract key): the upload with all three permission flags on plus initialize (this wallet
  // becomes owner). The page only sends the exact committed build with its own ABI (js/prepared-upload.js
  // checkPreparedVotes; a test checks the fingerprint).
  const VOTES_WASM_SHA256 = '129ef5a9cf7d9212b48e3443548718fb303ee8de580cfd948252060bbb659c2f';
  // AB-049: only items the owner opened accept votes. Opening = set_rule(item, mode 0: one wallet, one vote), owner
  // only, and only while nobody has voted on the item yet (the contract refuses otherwise)
  async function doVtOpen() {
    if (!CFG.votes || !window.VOTES_ABI) throw new Error('This page does not know the Roadmap votes contract.');
    const item = String(($('vtItem') || {}).value || '').trim();
    if (!/^[a-z0-9-]{1,32}$/.test(item)) throw new Error('The item id must be 1 to 32 characters: a-z, 0-9 and -.');
    const vc = new Contract({ id: CFG.votes, abi: JSON.parse(JSON.stringify(window.VOTES_ABI)), provider });
    if (!W.address || ((await vc.functions.get_settings()).result || {}).owner !== W.address) throw new Error('Connect the Roadmap votes owner wallet first.');
    const t = (((await vc.functions.get_tallies({ ids: [item] })).result || {}).tallies || [])[0] || {};
    if (t.open) throw new Error('That item is already open for votes.');
    if (!(await review({ title: 'Open a Roadmap item for votes', intro: 'From now on every wallet can vote once on this item (one wallet, one vote). Votes are public and advisory.', rows: [['Item', item], ['Contract', CFG.votes]] }))) return;
    await send([await op(vc, 'set_rule', { item, mode: 0 })], 'Open Roadmap item: ' + item);
  }
  async function doSendVotes(fileObj) {
    if (!W.address || W.address !== OWNER) throw new Error('Connect the owner wallet first.');
    if (viaKV(W.address) || viaWC(W.address)) throw new Error('Sending the Roadmap votes setup needs the Kondor browser wallet (KOIN Vault and phone wallets can not add a signature to it).');
    if (W.busy) throw new Error('Another transaction is still in progress.');
    if (!window.VOTES_ABI) throw new Error('This page could not load the Roadmap votes contract description. Reload and try again.');
    if (fileObj.size > 2e6) throw new Error('That file is too big to be a Roadmap votes setup file.');
    const [nonce, chainId] = await Promise.all([provider.getNextNonce(W.address), provider.getChainId()]);
    const owner = W.address;
    const expectedOps = (contract, bytecodeB64) => window.AFPPrepared.votesSetupOps(Contract, window.VOTES_ABI, contract, bytecodeB64, owner);
    const r = await window.AFPPrepared.checkPreparedVotes(await fileObj.text(), { owner, wasmSha256: VOTES_WASM_SHA256, nonce, chainId, rebuildId, expectedOps });
    if (!r.ok) throw new Error('Not sent. ' + r.errors.join(' '));
    if (!(await review({ title: 'Set up the Roadmap votes contract', intro: 'This uploads the Roadmap votes contract and makes this wallet its owner. New code later needs this wallet AND the contract key. Compare the fingerprint with the one Claude gave you in chat: every character must match.', rows: r.rows, warn: 'Only send a file Claude gave you. If anything looks different, press Cancel.' }))) return;
    if (!(window.TermsGate && await window.TermsGate.beforeSend())) throw new Error('You need to agree to the Terms of Use before sending a transaction.');
    W.busy = true; renderAll();
    try {
      const tx = JSON.parse(JSON.stringify(r.tx)), id = tx.id;
      toast('Check the Kondor popup to review and sign.', 'info', 8000);
      const maxRc = await provider.getAccountRc(W.address).catch(() => 0);
      if (!(Number(maxRc) > 0)) throw new Error('Could not read the owner wallet\'s mana from the node. Nothing was sent. Try again in a minute.');
      const abis = { ...plainAbis, [r.file.contract]: JSON.parse(JSON.stringify(window.VOTES_ABI)) };
      const signed = await kondor.getSigner(W.address).signTransaction(tx, abis);
      const c = await window.AFPPrepared.checkSigned(signed, r.tx, { rebuildTx, maxRc });
      if (!c.ok) throw new Error('The transaction changed while signing. Nothing was sent. ' + c.errors.join(' '));
      if (!c.direct) {
        // Kondor re-made the header (new id): the contract key must sign that final id. Save it for deploy.js send.
        const name = 'votes-deploy-tx-signed.json';
        const blob = new Blob([JSON.stringify({ ...r.file, signed_by_owner: new Date().toISOString(), transaction: c.tx })], { type: 'application/json' });
        const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click();
        setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 5000);
        logAct({ t: Date.now(), label: 'Signed Roadmap votes setup saved (not sent)', id: signed.id, status: 'saved' });
        toast(`Signed and saved as ${name} in your Downloads (NOT sent yet). Now run the deploy.js send command Claude gave you.`, 'ok', 30000);
        return;
      }
      const { receipt } = await provider.sendTransaction(c.tx, true);
      logAct({ t: Date.now(), label: 'Send Roadmap votes setup', id, status: 'sent' });
      if (receipt && receipt.reverted) { logAct({ id, status: 'reverted' }); throw new Error('The chain refused it (reverted). Nothing was set up. Send Claude this message.'); }
      try { await provider.wait(id, 'byBlock', 60000); logAct({ id, status: 'confirmed' }); toast('Sent. Now run the deploy.js confirm command Claude gave you.', 'ok', 15000); }
      catch (e) { logAct({ id, status: 'sent (not yet confirmed)' }); toast('Sent. Run the deploy.js confirm command in a minute.', 'info', 15000); }
    } catch (e) {
      const msg = String(e && e.message || e);
      if (/reject|denied|cancel/i.test(msg)) throw new Error('You rejected the transaction in Kondor. Nothing was sent.');
      throw e;
    } finally { W.busy = false; renderAll(); }
  }
  function renderFees() {
    renderFeeSettings(); renderV2();
    const rows = POOLS.filter(p => p.ofA || p.ofB);
    $('feeBody').innerHTML = rows.length ? rows.map(p => `<tr><td>${p.A}/${p.B}</td><td>${fmt(fromRaw(p.ofA, T[p.A].dec), 6)} ${p.A} · ${fmt(fromRaw(p.ofB, T[p.B].dec), 6)} ${p.B}</td><td><button class="btn small" data-claim="${p.A}/${p.B}">Claim</button></td></tr>`).join('')
      : '<tr><td class="empty">No fees waiting yet.</td></tr>';
  }

  // ---------- swap ----------
  // ---------- liquidity ----------
  // shares an empty pool mints for a first deposit of a and b (the contract: floor(sqrt(a*b)) - 1000 locked shares)
  const isqrt = n => { if (n < 2n) return n; let x = n, y = (x + 1n) / 2n; while (y < x) { x = y; y = (x + n / x) / 2n; } return x; };
  const firstShares = (a, b) => { const r = isqrt(a * b); return r > 1000n ? r - 1000n : 0n; };
  // how far a pool price is from the market price, in % (0 when either is unknown)
  const priceGapPct = (pool, market) => (pool > 0 && market > 0 ? Math.abs(pool / market - 1) * 100 : 0);
  const selPool = () => { const [a, b] = ($('lPool').value || '/').split('/'); return findPool(a, b); };
  let LEDIT = 'a'; // which amount you typed last; the other one is worked out from it
  function addState() {
    const p = selPool(); if (!p) return null;
    let a = toRaw($('lA').value, T[p.A].dec), b = toRaw($('lB').value, T[p.B].dec);
    const first = p.total === 0n;
    if (!first) {
      if (LEDIT === 'b') a = p.rb ? b * p.ra / p.rb : 0n; // typed the second token: match the first to the pool ratio
      else b = p.ra ? a * p.rb / p.ra : 0n;
    }
    const minted = first ? firstShares(a, b) : (() => { const sA = a * p.total / p.ra, sB = b * p.total / p.rb; return sA < sB ? sA : sB; })();
    // first deposit: exactly what an EMPTY pool mints (sqrt(a*b) - 1000). If someone deposits first, far fewer
    // shares would be minted and the transaction cancels instead of filling at their price.
    return { p, a, b, first, minted, minShares: first ? minted : minted * (10000n - slipBps()) / 10000n };
  }
  function renderAdd() {
    $('lZTok').hidden = !zapOn();
    if (zapOn()) return renderZap();
    $('lBField').hidden = false;
    const p = selPool();
    $('lALbl').textContent = p ? `${p.A} amount` : 'Amount';
    $('lBLbl').textContent = p ? `${p.B} amount` : 'Amount';
    const s = addState();
    const go = $('lGo');
    if (!CONTRACT || !s) { go.textContent = CONTRACT ? 'Choose a pool' : 'Opening soon'; go.disabled = true; return; }
    $('lB').readOnly = false;
    const show = (raw, sym) => (raw ? rawStr(raw, T[sym].dec) : '');
    if (!s.first) { // fill the box you didn't type in
      if (LEDIT === 'b') { if (document.activeElement !== $('lA')) $('lA').value = $('lB').value ? show(s.a, s.p.A) : ''; }
      else if (document.activeElement !== $('lB')) $('lB').value = $('lA').value ? show(s.b, s.p.B) : '';
    }
    const pa = MARKET[s.p.A], pb = MARKET[s.p.B];
    if (s.first && pa && pb) {
      // first deposit: fill the other side at the KoinDX market price
      const fix = (x, d) => x.toFixed(d).replace(/\.?0+$/, '');
      if (LEDIT === 'a' && document.activeElement !== $('lB') && $('lA').value) {
        const v = fix(parseFloat($('lA').value) * pa / pb, T[s.p.B].dec);
        if (v !== $('lB').value) { $('lB').value = v; return renderAdd(); }
      } else if (LEDIT === 'b' && document.activeElement !== $('lA') && $('lB').value) {
        const v = fix(parseFloat($('lB').value) * pb / pa, T[s.p.A].dec);
        if (v !== $('lA').value) { $('lA').value = v; return renderAdd(); }
      }
    }
    const usdA = s.a && pa ? fromRaw(s.a, T[s.p.A].dec) * pa : 0, usdB = s.b && pb ? fromRaw(s.b, T[s.p.B].dec) * pb : 0;
    $('lBNote').textContent = s.first
      ? (pa && pb ? `First deposit sets the price: filled at the KoinDX price (1 ${s.p.A} = ${fmt(pa / pb, 8)} ${s.p.B})` : 'First deposit sets the price')
      : 'Matched to the pool ratio';
    if (usdA || usdB) $('lABal').textContent += `  ·  about ${usd(usdA)} + ${usd(usdB)}`;
    $('lABal').textContent = W.address ? `Balance: ${fmt(fromRaw(W.bal[s.p.A] || 0n, T[s.p.A].dec), 6)}` : '';
    $('lBBal').textContent = W.address ? `Balance: ${fmt(fromRaw(W.bal[s.p.B] || 0n, T[s.p.B].dec), 6)}` : '';
    const share = s.minted && s.p.total ? Number(s.minted) / Number(s.p.total + s.minted) * 100 : (s.first ? 100 : 0);
    $('lInfo').innerHTML = s.a && s.b ? `<span>Your share of the pool</span><b>${fmt(share, 2)}%</b><span>LP fee share on</span><b>${+(s.p.fee / 100 * (1 - (s.p.os ?? 1000) / 10000)).toFixed(4)}% of every trade (pool fee minus the ${(s.p.os ?? 1000) / 100}% owner share), shared by LPs</b>` : '';
    let label = 'Add liquidity', ok = true;
    if (!s.a || !s.b) { label = 'Enter amounts'; ok = false; }
    else if (s.first && !s.minShares) { label = 'First deposit too small'; ok = false; }
    else if (W.address && ((W.bal[s.p.A] || 0n) < s.a || (W.bal[s.p.B] || 0n) < s.b)) { label = 'Not enough balance'; ok = false; }
    else if (!W.address) label = 'Connect wallet';
    go.textContent = label; go.disabled = !ok || W.busy;
  }
  async function doAdd() {
    if (zapOn()) return doZap();
    if (!(await ensureConnected())) return;
    const s = addState();
    if (s.first) {
      if (!s.minShares) throw new Error('First deposit too small: sqrt(amount A x amount B) must be above 1,000.');
      const now = (await pool.functions.get_pool({ token_a: T[s.p.A].id, token_b: T[s.p.B].id })).result || {};
      if (BigInt(now.total_shares || 0) > 0n) { await refresh(); throw new Error('Someone has deposited into this pool since the page loaded, so it is no longer empty. The page has been refreshed: check the price and try again.'); }
    }
    // an empty pool can be opened by the owner with no deposit; then anyone's first deposit sets the price, and a
    // dust first deposit at a silly price is possible. Warn when the price you would add at is far from KoinDX's.
    const mA = MARKET[s.p.A], mB = MARKET[s.p.B];
    const at = s.first ? fromRaw(s.b, T[s.p.B].dec) / fromRaw(s.a, T[s.p.A].dec) : fromRaw(s.p.rb, T[s.p.B].dec) / fromRaw(s.p.ra, T[s.p.A].dec);
    const gap = mA && mB ? priceGapPct(at, mA / mB) : 0;
    const warn = gap > 10 ? `This ${s.first ? 'starting' : 'pool'} price (1 ${s.p.A} = ${fmt(at, 8)} ${s.p.B}) is ${fmt(gap, 0)}% away from the KoinDX price (${fmt(mA / mB, 8)} ${s.p.B}). ` +
      (s.first ? 'Traders would buy the cheap side from your deposit until the price matches. Use the KoinDX price unless you are sure.'
        : 'Traders would buy the cheap side from your deposit until the price matches. If the pool is tiny, a small swap first can bring its price back to the market, then add.') : '';
    const ok = await review({
      warn,
      title: `Add liquidity to ${s.p.A}/${s.p.B}`, intro: s.first ? 'This is the first deposit: it sets the starting price. 1,000 tiny shares are locked forever (standard protection).' : 'Amounts follow the pool\'s current ratio.',
      rows: [[s.p.A, fmt(fromRaw(s.a, T[s.p.A].dec), 8)], [s.p.B, fmt(fromRaw(s.b, T[s.p.B].dec), 8)], ['Minimum shares', s.minShares.toString()]],
    });
    if (!ok) return;
    const ops = [
      await op(token(s.p.A), 'approve', { owner: W.address, spender: CONTRACT, value: s.a.toString() }),
      await op(token(s.p.B), 'approve', { owner: W.address, spender: CONTRACT, value: s.b.toString() }),
      await op(pool, 'add_liquidity', { from: W.address, token_a: T[s.p.A].id, token_b: T[s.p.B].id, amount_a: s.a.toString(), amount_b: s.b.toString(), min_shares: s.minShares.toString() }),
    ];
    await send(ops, `Add liquidity ${s.p.A}/${s.p.B}`);
  }
  // ---------- one-token deposit ("zap") ----------
  // Swap the right part of one token for the other in the same pool, then add both: one transaction.
  // The swap moves the price a little, so the split is solved for the pool's state after the swap.
  const zapOn = () => $('lZap').checked;
  function zapState() {
    const p = selPool(); if (!p || !p.total || !p.ra || !p.rb) return null;
    const inSym = $('lZTok').value === p.B ? p.B : p.A, outSym = inSym === p.A ? p.B : p.A;
    const X = toRaw($('lA').value, T[inSym].dec);
    if (!X) return { p, inSym, outSym, X: 0n };
    const rin = inSym === p.A ? p.ra : p.rb, rout = inSym === p.A ? p.rb : p.ra;
    const f = p.fee / 10000, r = Number(rin), x = Number(X);
    // classic single-sided split for x*y=k with fee f
    let sw = (Math.sqrt(r * (r * (2 - f) ** 2 + 4 * (1 - f) * x)) - r * (2 - f)) / (2 * (1 - f));
    let sIn = BigInt(Math.max(1, Math.floor(sw)));
    if (sIn >= X) sIn = X / 2n;
    const q = quote(p, inSym, sIn);
    const k = 10000n - slipBps();
    const minOut = q.out * k / 10000n;
    // pool after the swap: input side gains the swap minus the owner share of the fee, output side loses q.out
    const ownerFee = q.fee * BigInt(p.os ?? 1000) / 10000n;
    const rin2 = rin + sIn - ownerFee, rout2 = rout - q.out;
    const keep = X - sIn;
    const sh1 = keep * p.total / rin2, sh2 = minOut * p.total / rout2;
    const shares = sh1 < sh2 ? sh1 : sh2;
    return { p, inSym, outSym, X, sIn, out: q.out, minOut, keep, shares, minShares: shares * k / 10000n };
  }
  async function doZap() {
    if (!(await ensureConnected())) return;
    await loadPools();
    const z = zapState();
    if (!z || !z.X || !z.minOut || !z.minShares) throw new Error('Amount too small for a one-token deposit.');
    const ok = await review({
      title: `Add ${z.inSym} to ${z.p.A}/${z.p.B}`,
      intro: `One transaction: swap part of your ${z.inSym} for ${z.outSym} in this pool, then add both. The pool's ${z.p.fee / 100}% fee applies to the swapped part. Anything the pool can't match stays in your wallet.`,
      rows: [['You deposit', `${fmt(fromRaw(z.X, T[z.inSym].dec), 8)} ${z.inSym}`], ['Swapped first', `${fmt(fromRaw(z.sIn, T[z.inSym].dec), 8)} ${z.inSym} → at least ${fmt(fromRaw(z.minOut, T[z.outSym].dec), 8)} ${z.outSym}`], ['Minimum shares', z.minShares.toString()]],
    });
    if (!ok) return;
    const ops = [
      await op(token(z.inSym), 'approve', { owner: W.address, spender: CONTRACT, value: z.X.toString() }),
      await op(pool, 'swap', { from: W.address, token_in: T[z.inSym].id, token_out: T[z.outSym].id, amount_in: z.sIn.toString(), min_out: z.minOut.toString() }),
      await op(token(z.outSym), 'approve', { owner: W.address, spender: CONTRACT, value: z.minOut.toString() }),
      await op(pool, 'add_liquidity', { from: W.address, token_a: T[z.inSym].id, token_b: T[z.outSym].id, amount_a: z.keep.toString(), amount_b: z.minOut.toString(), min_shares: z.minShares.toString() }),
    ];
    await send(ops, `Add ${z.inSym} to ${z.p.A}/${z.p.B}`);
  }
  function renderZap() {
    const p = selPool();
    $('lBField').hidden = true;
    const opts = p ? [p.A, p.B] : [];
    const cur = opts.includes($('lZTok').value) ? $('lZTok').value : opts[0];
    $('lZTok').innerHTML = opts.map(x => `<option ${x === cur ? 'selected' : ''}>${x}</option>`).join('');
    const z = zapState(), go = $('lGo');
    if (!CONTRACT || !p) { go.textContent = 'Choose a pool'; go.disabled = true; return; }
    if (!p.total) { $('lInfo').innerHTML = ''; go.textContent = 'Empty pool: the first deposit needs both tokens'; go.disabled = true; return; }
    $('lALbl').textContent = 'You deposit';
    $('lABal').textContent = W.address ? `Balance: ${fmt(fromRaw(W.bal[z.inSym] || 0n, T[z.inSym].dec), 6)}` : '';
    const share = z.shares && p.total ? Number(z.shares) / Number(p.total + z.shares) * 100 : 0;
    $('lInfo').innerHTML = z.X && z.out ? `<span>Half goes in as</span><b>${fmt(fromRaw(z.keep, T[z.inSym].dec), 6)} ${z.inSym}</b>
      <span>The other half becomes</span><b>${fmt(fromRaw(z.out, T[z.outSym].dec), 6)} ${z.outSym}</b>
      <span>Your share of the pool</span><b>${fmt(share, share < 0.1 ? 4 : 2)}%</b><span>Fee on the swapped half</span><b>${p.fee / 100}%</b>` : `<span>How it works</span><b style="white-space:normal;text-align:right">About half is swapped for ${z.outSym} in this pool, then both go in together. One transaction.</b>`;
    let label = `Add with ${z.inSym} only`, ok = true;
    if (!z.X) { label = 'Enter an amount'; ok = false; }
    else if (!z.minShares) { label = 'Amount too small'; ok = false; }
    else if (W.address && (W.bal[z.inSym] || 0n) < z.X) { label = `Not enough ${z.inSym}`; ok = false; }
    else if (!W.address) label = 'Connect wallet';
    go.textContent = label; go.disabled = !ok || W.busy;
  }

  function remState() {
    const p = selPool(); if (!p) return null;
    const pct = BigInt($('rPct').value);
    const shares = p.mine * pct / 100n;
    const outA = p.total ? shares * p.ra / p.total : 0n, outB = p.total ? shares * p.rb / p.total : 0n;
    const k = 10000n - slipBps();
    const s = { p, shares, outA, outB, minA: outA * k / 10000n, minB: outB * k / 10000n, to: '' };
    // one-token withdrawal ("zap out"): take the share out, then swap the guaranteed minimum of the other token for
    // the chosen one in this same pool, priced on the pool as it is after the withdrawal
    const to = $('rTo').value;
    if ((to === p.A || to === p.B) && shares && p.total) {
      const other = to === p.A ? p.B : p.A, sIn = other === p.A ? s.minA : s.minB;
      const after = { ...p, ra: p.ra - outA, rb: p.rb - outB };
      const q = quote(after, other, sIn);
      Object.assign(s, { to, other, sIn, swapOut: q.out, swapMin: q.out * k / 10000n, toMin: (to === p.A ? s.minA : s.minB) + q.out * k / 10000n });
    }
    return s;
  }
  function renderRem() {
    $('rPctLbl').textContent = $('rPct').value + '%';
    // the "You receive" choice is rebuilt for the chosen pool BEFORE anything is worked out from it
    const p0 = selPool(), rTo = $('rTo');
    if (p0 && rTo.dataset.pair !== p0.A + '/' + p0.B) { rTo.innerHTML = `<option value="">Both tokens</option><option value="${esc(p0.A)}">Only ${esc(p0.A)}</option><option value="${esc(p0.B)}">Only ${esc(p0.B)}</option>`; rTo.dataset.pair = p0.A + '/' + p0.B; }
    const s = remState(), go = $('rGo');
    if (!CONTRACT || !s) { go.disabled = true; $('rInfo').innerHTML = ''; return; }
    $('rToHint').hidden = !s.to;
    $('rInfo').innerHTML = `<span>Your shares</span><b>${s.p.mine.toString()}</b>` + (s.to
      ? `<span>You get about</span><b>${fmt(fromRaw((s.to === s.p.A ? s.outA : s.outB) + s.swapOut, T[s.to].dec), 8)} ${esc(s.to)}</b><span>At least</span><b>${fmt(fromRaw(s.toMin, T[s.to].dec), 8)} ${esc(s.to)}</b><span>Swap fee on the ${esc(s.other)} part</span><b>${s.p.fee / 100}%</b>`
      : `<span>You get about</span><b>${fmt(fromRaw(s.outA, T[s.p.A].dec), 8)} ${esc(s.p.A)} + ${fmt(fromRaw(s.outB, T[s.p.B].dec), 8)} ${esc(s.p.B)}</b>`);
    go.disabled = !s.shares || W.busy || (!!s.to && !s.swapMin);
    go.textContent = !W.address ? 'Connect wallet' : !s.p.mine ? 'You have no shares here' : s.to ? (s.swapMin ? `Remove and receive only ${s.to}` : s.shares === s.p.total ? 'The pool would be empty: choose Both tokens' : 'Amount too small to swap') : 'Remove liquidity';
    // AB-031 emergency exit: pick the frozen token of this pool (kept as a claimable balance, never called)
    const hold = $('rHold'), cur = hold.value, want = [s.p.A, s.p.B];
    // no token is preselected: the owner of the shares must choose the frozen one
    if (hold.dataset.pair !== want.join('/')) { hold.innerHTML = '<option value="">Choose…</option>' + want.map(x => `<option value="${esc(x)}">${esc(x)}</option>`).join(''); hold.dataset.pair = want.join('/'); }
    else if (want.includes(cur)) hold.value = cur;
    $('rExit').disabled = !s.shares || W.busy || !want.includes(hold.value);
    // v4: move the chosen part of the shares to another wallet
    $('rMoveBox').hidden = !V4;
    const mv = moveTarget();
    $('rMove').disabled = !s.shares || W.busy || !mv.ok;
    $('rMove').textContent = !W.address ? 'Connect wallet' : !s.p.mine ? 'You have no shares here' : mv.msg || `Move ${$('rPct').value}% of your shares`;
  }
  // the address typed in "Wallet to move them to": a real Koinos address, not this wallet, not the pool contract
  function moveTarget() {
    const to = ($('rMoveTo').value || '').trim();
    if (!to) return { ok: false, msg: 'Paste the other wallet\'s address' };
    let good = isAddr(to);
    try { if (good) good = utils.isChecksumAddress(to); } catch (e) { good = false; } // no checksum check, no move
    if (!good) return { ok: false, msg: 'That is not a Koinos address' };
    if (to === W.address) return { ok: false, msg: 'That is this wallet' };
    if (to === CONTRACT) return { ok: false, msg: 'That is the pool contract, not a wallet' };
    return { ok: true, to };
  }
  async function doMoveShares() {
    if (!(await ensureConnected())) return;
    if (!V4) throw new Error('Moving shares needs the next version of the pool contract. It is not live yet.');
    const s = remState(); if (!s || !s.shares) throw new Error('You have no shares in this pool.');
    const mv = moveTarget(); if (!mv.ok) throw new Error(mv.msg + '.');
    if (!(await review({ title: `Move shares of ${s.p.A}/${s.p.B}`, intro: `Moves ${$('rPct').value}% of your shares in this pool to another wallet. Nothing is withdrawn: the tokens stay in the pool, and the other wallet can remove them later.`, rows: [['Shares', s.shares.toString()], ['Worth about', `${fmt(fromRaw(s.outA, T[s.p.A].dec), 8)} ${s.p.A} + ${fmt(fromRaw(s.outB, T[s.p.B].dec), 8)} ${s.p.B}`], ['To wallet', mv.to]], warn: 'Check every character of the address. Shares sent to a wrong address can\'t be brought back.' }))) return;
    await send([await op(pool, 'transfer_shares', { from: W.address, to: mv.to, token_a: T[s.p.A].id, token_b: T[s.p.B].id, shares: s.shares.toString() })], `Move shares ${s.p.A}/${s.p.B}`);
    $('rMoveTo').value = '';
  }
  // AB-031: withdraw one token now, keep the frozen one recorded for this wallet (claim_balance later)
  async function doExit() {
    if (!(await ensureConnected())) return;
    const s = remState(); if (!s || !s.shares) throw new Error('You have no shares in this pool.');
    const hold = $('rHold').value; if (hold !== s.p.A && hold !== s.p.B) throw new Error('Pick the token that can\'t be moved.');
    const paid = hold === s.p.A ? s.p.B : s.p.A, paidMin = hold === s.p.A ? s.minB : s.minA, keptMin = hold === s.p.A ? s.minA : s.minB;
    if (!(await review({ title: `Emergency exit from ${s.p.A}/${s.p.B}`, intro: `Use this only if ${hold} can't be moved right now. You get ${paid} now; your ${hold} stays recorded as yours in the contract, to claim later once it can move again.`, rows: [['Shares', s.shares.toString()], ['You get now, at least', `${fmt(fromRaw(paidMin, T[paid].dec), 8)} ${paid}`], ['Recorded for you, at least', `${fmt(fromRaw(keptMin, T[hold].dec), 8)} ${hold}`]], warn: 'If both tokens can move, use the normal "Remove liquidity" button instead.' }))) return;
    await send([await op(pool, 'exit_liquidity', { from: W.address, token_a: T[s.p.A].id, token_b: T[s.p.B].id, shares: s.shares.toString(), min_a: s.minA.toString(), min_b: s.minB.toString(), hold_token: T[hold].id })], `Emergency exit ${s.p.A}/${s.p.B}`);
  }
  // amounts recorded for this wallet by an emergency exit, per pool token (empty while the contract is older than v3)
  let CLAIM_SKIP_UNTIL = 0; // the contract has no get_claimable (older than v3): ask again in 10 minutes, not every refresh
  async function loadClaimables() {
    if (!W.address || !pool || Date.now() < CLAIM_SKIP_UNTIL) return;
    const addr = W.address, syms = [...new Set(POOLS.flatMap(p => [p.A, p.B]))].filter(x => T[x]);
    const rows = await Promise.all(syms.map(async x => { try { return [x, big((await pool.functions.get_claimable({ token: T[x].id, account: addr })).result?.value)]; } catch (e) { return [x, null]; } }));
    if (W.address !== addr) return;
    if (rows.length && rows.every(([, v]) => v == null)) CLAIM_SKIP_UNTIL = Date.now() + 600000;
    W.claim = Object.fromEntries(rows.filter(([, v]) => v != null && v > 0n)); W.claimFor = addr;
  }
  function renderClaim() {
    const c = W.address && W.claimFor === W.address ? Object.entries(W.claim || {}) : []; // never another account's list
    $('rClaimBox').hidden = !c.length;
    $('rClaimBody').innerHTML = c.map(([x, v]) => `<tr><td>${esc(fmt(fromRaw(v, T[x].dec), 8))} ${esc(x)}</td><td><button class="btn small" data-claimbal="${esc(x)}" ${W.busy ? 'disabled' : ''}>Claim</button></td></tr>`).join('');
  }
  async function doClaimBalance(x) {
    if (!(await ensureConnected())) return;
    const v = W.claimFor === W.address ? (W.claim || {})[x] : 0n; if (!T[x] || !v) throw new Error('Nothing recorded for you in that token.');
    if (!(await review({ title: `Claim your recorded ${x}`, intro: `Sends the ${x} recorded for you by an emergency exit to this wallet. If ${x} still can't be moved, the claim fails and the amount stays recorded.`, rows: [['Amount', `${fmt(fromRaw(v, T[x].dec), 8)} ${x}`], ['To', short(W.address)]] }))) return;
    await send([await op(pool, 'claim_balance', { token: T[x].id, account: W.address, to: W.address })], `Claim recorded ${x}`);
  }
  async function doRemove() {
    if (!(await ensureConnected())) return;
    const s = remState();
    if (s && s.to) return doZapOut();
    if (!(await review({ title: `Remove liquidity from ${s.p.A}/${s.p.B}`, rows: [['Shares', s.shares.toString()], ['At least', `${fmt(fromRaw(s.minA, T[s.p.A].dec), 8)} ${s.p.A}`], ['and', `${fmt(fromRaw(s.minB, T[s.p.B].dec), 8)} ${s.p.B}`]] }))) return;
    await send([await op(pool, 'remove_liquidity', { from: W.address, token_a: T[s.p.A].id, token_b: T[s.p.B].id, shares: s.shares.toString(), min_a: s.minA.toString(), min_b: s.minB.toString() })], `Remove liquidity ${s.p.A}/${s.p.B}`);
  }

  async function doZapOut() {
    await loadPools(); // price the swap on fresh reserves, like the one-token deposit
    const s = remState();
    if (!s || !s.to) throw new Error('Choose which token to receive.');
    if (!s.shares || !s.sIn || !s.swapMin) throw new Error('Amount too small for a one-token withdrawal.');
    const p = s.p, other = s.other, to = s.to;
    if (!(await review({
      title: `Remove from ${p.A}/${p.B} as ${to} only`,
      intro: `One transaction: your share of the pool comes out, then the ${other} part is swapped for ${to} in this same pool. The pool's ${p.fee / 100}% fee applies to the swapped part. If the price moves past your slippage setting, nothing happens.`,
      rows: [['Shares', s.shares.toString()], ['Out of the pool, at least', `${fmt(fromRaw(s.minA, T[p.A].dec), 8)} ${p.A} + ${fmt(fromRaw(s.minB, T[p.B].dec), 8)} ${p.B}`], ['Swapped', `${fmt(fromRaw(s.sIn, T[other].dec), 8)} ${other} → at least ${fmt(fromRaw(s.swapMin, T[to].dec), 8)} ${to}`], ['You end with at least', `${fmt(fromRaw(s.toMin, T[to].dec), 8)} ${to}`]],
    }))) return;
    await send([
      await op(pool, 'remove_liquidity', { from: W.address, token_a: T[p.A].id, token_b: T[p.B].id, shares: s.shares.toString(), min_a: s.minA.toString(), min_b: s.minB.toString() }),
      await op(token(other), 'approve', { owner: W.address, spender: CONTRACT, value: s.sIn.toString() }),
      await op(pool, 'swap', { from: W.address, token_in: T[other].id, token_out: T[to].id, amount_in: s.sIn.toString(), min_out: s.swapMin.toString() }),
    ], `Remove ${p.A}/${p.B} as ${to}`);
  }

  // ---------- owner ----------
  async function doCreate() {
    const pick = async (sel, inp, which) => {
      if ($(sel).value !== '__other') return T[$(sel).value];
      const id = $(inp).value.trim();
      if (!isAddr(id)) throw new Error(`Paste the ${which} token's contract address (it starts with 1).`);
      return lookupToken(id);
    };
    const A = await pick('cA', 'cAx', 'first'), B = await pick('cB', 'cBx', 'second'), fee = +$('cFee').value;
    if (A.id === B.id) throw new Error('Pick two different tokens.');
    for (const t of [A, B]) if (blocked(t)) throw new Error(/^VHP$/i.test(t.sym) ? `This ${t.sym} is not the real VHP (${t.id}). The real VHP is ${VHP_ID}.` : `No ${t.sym} pools: that's one of your rules.`);
    const ex = (await pool.functions.get_pool({ token_a: A.id, token_b: B.id })).result;
    if (ex && ex.exists) throw new Error(`A ${A.sym}/${B.sym} pool already exists (${(+ex.fee_bps) / 100}%).`);
    const isNew = t => !window.POOLS_CONFIG.tokens.some(k => k.id === t.id);
    const rows = [['Pool', `${A.sym} / ${B.sym}`], ['Fee', `${fee / 100}% (owner gets 10% of it; you can change both later in "Pool fees")`]];
    for (const t of [A, B]) rows.push([t.sym, `${t.name && t.name !== t.sym ? esc(t.name) + ' · ' : ''}${t.dec} decimals · ${t.id}`]);
    const unknown = [A, B].filter(isNew);
    const warn = 'The fee can be changed later, up to 3%.' + (unknown.length ? ` Check ${unknown.map(t => t.sym).join(' and ')} on koinosscan.com first: a token's own code runs on every swap and deposit, and anyone can make a token with any name.` : '');
    const amtA = toRaw($('cAmtA').value, A.dec), amtB = toRaw($('cAmtB').value, B.dec);
    if (!amtA && !amtB) { // create only: the pool stays empty until someone (anyone) makes the first deposit
      if (!(await review({ title: `Create an empty ${A.sym}/${B.sym} pool at ${fee / 100}%`, intro: 'Only the pool is created: no tokens leave your wallet. It stays empty until someone adds liquidity on the Pools page, and that first deposit sets the starting price (the page fills in the KoinDX price for them).', rows, warn: warn + ' Someone could make a tiny first deposit at a wrong price. That costs nobody money, but the next provider would need a small swap to fix the price before adding.' }))) return;
      await send([await op(pool, 'create_pool', { token_a: A.id, token_b: B.id, fee_bps: fee })], `Create empty pool ${A.sym}/${B.sym} ${fee / 100}%`);
      afterCreate(A, B);
      await loadMarket(); await refresh();
      return;
    }
    if (!amtA || !amtB) throw new Error('Enter the first deposit for both tokens, or leave both empty to create an empty pool.');
    const minShares = firstShares(amtA, amtB);
    if (!minShares) throw new Error('First deposit too small: sqrt(amount A x amount B) must be above 1,000.');
    rows.push(['First deposit', `${fmt(fromRaw(amtA, A.dec), 8)} ${A.sym} + ${fmt(fromRaw(amtB, B.dec), 8)} ${B.sym}`], ['Starting price', `1 ${A.sym} = ${fmt(fromRaw(amtB, B.dec) / fromRaw(amtA, A.dec), 8)} ${B.sym}`], ['Shares minted (exact)', minShares.toString()]);
    if (!(await review({ title: `Create ${A.sym}/${B.sym} at ${fee / 100}% and add the first liquidity`, intro: 'One transaction: the pool is created and your deposit sets its price, so nobody can deposit first.', rows, warn }))) return;
    for (const t of [A, B]) if (!plainAbis[t.id]) plainAbis[t.id] = JSON.parse(JSON.stringify(TOKEN_ABI)); // so the wallet can show the approves
    await send([
      await op(pool, 'create_pool', { token_a: A.id, token_b: B.id, fee_bps: fee }),
      await op(new Contract({ id: A.id, abi: TOKEN_ABI, provider }), 'approve', { owner: W.address, spender: CONTRACT, value: amtA.toString() }),
      await op(new Contract({ id: B.id, abi: TOKEN_ABI, provider }), 'approve', { owner: W.address, spender: CONTRACT, value: amtB.toString() }),
      await op(pool, 'add_liquidity', { from: W.address, token_a: A.id, token_b: B.id, amount_a: amtA.toString(), amount_b: amtB.toString(), min_shares: minShares.toString() }),
    ], `Create pool ${A.sym}/${B.sym} ${fee / 100}% with the first deposit`);
    afterCreate(A, B);
    await loadMarket(); await refresh();
  }
  function afterCreate(A, B) {
    $('cAmtA').value = ''; $('cAmtB').value = ''; cLabel();
    const ta = addToken(A), tb = addToken(B);
    if (!CFG.pairs.some(([x, y]) => (x === ta.sym && y === tb.sym) || (x === tb.sym && y === ta.sym))) CFG.pairs.push([ta.sym, tb.sym]);
    $('cAx').value = ''; $('cBx').value = '';
  }
  // the create button says what it will do: both deposit boxes empty = create an empty pool
  function cLabel() {
    const empty = !$('cAmtA').value.trim() && !$('cAmtB').value.trim();
    $('cGo').textContent = empty ? 'Create an empty pool (no deposit)' : 'Create pool and add the first liquidity';
  }
  async function doClaim(key) {
    const [a, b] = key.split('/'); const p = findPool(a, b);
    if (!(await review({ title: `Claim owner fees from ${a}/${b}`, rows: [[a, fmt(fromRaw(p.ofA, T[p.A].dec), 8)], [b, fmt(fromRaw(p.ofB, T[p.B].dec), 8)], ['To', short(W.address)]] }))) return;
    await send([await op(pool, 'claim_owner_fees', { token_a: T[p.A].id, token_b: T[p.B].id, to: W.address })], `Claim fees ${a}/${b}`);
  }

  // ---------- wallet / transactions ----------
  // KOIN the connected wallet lets go of in an operation (an approve the pool then pulls, or a transfer), so send() can
  // keep the mana limit below the KOIN left behind: KOIN held as mana for the transaction can't move during it.
  const KOIN_OUT = new WeakMap();
  async function op(contract, fn, args) {
    const { operation } = await contract.functions[fn](args, { onlyOperation: true });
    try {
      if ((fn === 'approve' || fn === 'transfer') && W.address && (args.owner || args.from) === W.address && contract.getId() === T.KOIN.id) KOIN_OUT.set(operation, BigInt(args.value || 0));
    } catch (e) {}
    return operation;
  }

  // Kondor can share several accounts (same seed or not). Keep all of them so you can switch here without
  // disconnecting. "Accounts" asks Kondor again, to add or change which accounts this page can see.
  const loadAccts = () => { try { return JSON.parse(localStorage.getItem('kc-accounts') || '[]').filter(a => a && a.address); } catch (e) { return []; } };
  const saveAccts = list => { try { localStorage.setItem('kc-accounts', JSON.stringify(list)); } catch (e) {} };
  const acctLabel = (a, i) => `${a.name || 'Account ' + (i + 1)} · ${short(a.address)}`;
  function renderPick(cur) {
    const list = loadAccts(), sel = $('wPick');
    const many = !!cur && list.length > 1;
    sel.hidden = !many; $('wAddr').hidden = many;
    if (many) {
      const html = list.map((a, i) => `<option value="${esc(a.address)}">${acctLabel(a, i).replace(/[<>&"]/g, '')}</option>`).join('');
      if (sel.dataset.h !== html) { sel.innerHTML = html; sel.dataset.h = html; }
      sel.value = cur;
    }
  }
  async function connect() {
    if (!window.kondor) throw new Error('The Kondor connector did not load. Refresh and try again.');
    if (!(window.TermsGate && await window.TermsGate.connect())) return; // agree to the Terms on every connect
    let accounts = await withTimeout(kondor.getAccounts(), 120000, 'Kondor did not respond. Install or unlock Kondor, then try again.');
    if (!accounts || !accounts.length) throw new Error('No Kondor accounts were shared with this page.');
    // add to the accounts already shared (Kondor may share one account per request)
    const list = loadAccts();
    if (W.address && !list.some(x => x.address === W.address)) list.push({ address: W.address, name: '' });
    const before = list.length;
    for (const a of accounts) if (!list.some(x => x.address === a.address)) list.push({ address: a.address, name: a.name || '' });
    // Kondor keeps sharing the same account once a site is allowed. If nothing new came back, let the user
    // paste another address from their Kondor wallet; Kondor still asks them to approve every signature.
    if (W.address && list.length === before) {
      const typed = (window.prompt(`Kondor shared only ${accounts.map(a => short(a.address)).join(', ')} again.\n\nTo add another account from your Kondor wallet, paste its address here:`) || '').trim();
      if (!typed) return;
      if (!/^1[1-9A-HJ-NP-Za-km-z]{25,34}$/.test(typed)) throw new Error('That is not a Koinos address.');
      if (!list.some(x => x.address === typed)) list.push({ address: typed, name: '' });
      accounts = [{ address: typed }];
    }
    saveAccts(list);
    // switch to the account Kondor just shared (the newest one), so "Accounts" also works as "switch"
    await useAccount(accounts[accounts.length - 1].address);
    toast(list.length > 1 ? `${list.length} accounts shared. Pick one from the list at the top.` : 'Wallet connected: ' + short(W.address), 'ok');
  }
  // ---- WalletConnect: Koinos WalletConnect wallets (e.g. Portal) by QR code. The library (1.4 MB) loads only when picked.
  let WC = null;
  const WC_LIB = 'vendor/walletconnect-koinos-0.1.4.min.js';
  async function wcClient() {
    if (!CFG.walletConnectProjectId) throw new Error('WalletConnect is not set up on this site yet.');
    if (!window.WalletConnectKoinos) await new Promise((res, rej) => { const sc = document.createElement('script'); sc.src = WC_LIB; sc.onload = res; sc.onerror = () => rej(new Error('WalletConnect did not load. Check your connection and try again.')); document.head.appendChild(sc); });
    if (!WC) {
      const base = location.origin + location.pathname.replace(/[^/]*$/, '');
      WC = new window.WalletConnectKoinos.WebWalletConnectKoinos({
        projectId: CFG.walletConnectProjectId,
        metadata: { name: 'A Few Pools', description: 'Swap and provide liquidity on Koinos', url: base, icons: [base + 'img/logo-512.png'] },
        modalOptions: { explorerRecommendedWalletIds: 'NONE', enableExplorer: false },
      }, { autoDisconnect: false });
    }
    return WC;
  }
  async function connectWC() {
    if (!(window.TermsGate && await window.TermsGate.connect())) return;
    const wc = await wcClient(), { ChainIds, Methods } = window.WalletConnectKoinos;
    toast('Scan the QR code with a Koinos WalletConnect wallet (for example Portal). For KOIN Vault, use the KOIN Vault option.', 'info', 10000);
    const accts = await wc.connect([ChainIds.Mainnet], [Methods.SignAndSendTransaction, Methods.SignTransaction]);
    const addrs = (accts || []).map(a => String(a && a.address || a).split(':').pop()).filter(a => /^1[1-9A-HJ-NP-Za-km-z]{25,34}$/.test(a));
    if (!addrs.length) throw new Error('The phone wallet did not share an account.');
    const list = loadAccts();
    for (const a of addrs) if (!list.some(x => x.address === a)) list.push({ address: a, name: '', via: 'wc' });
    for (const x of list) if (addrs.includes(x.address)) x.via = 'wc';
    saveAccts(list);
    await useAccount(addrs[0]);
    toast('Phone wallet connected: ' + short(W.address), 'ok');
  }
  const viaWC = addr => loadAccts().some(x => x.address === addr && x.via === 'wc');
  async function wcSigner(addr) {
    const wc = await wcClient();
    // after a page reload the session may need to be opened again
    if (!(wc.getAccounts() || []).some(a => String(a).split(':').pop() === addr)) {
      const { ChainIds, Methods } = window.WalletConnectKoinos;
      toast('Reconnect your phone wallet to sign.', 'info', 8000);
      await wc.connect([ChainIds.Mainnet], [Methods.SignAndSendTransaction, Methods.SignTransaction]);
    }
    return wc.getSigner(addr, provider, window.WalletConnectKoinos.ChainIds.Mainnet);
  }
  // ---- KOIN Vault: its own pairing API (not WalletConnect). Spec: github.com/therexdev/koin-vault docs/website-integration.md
  // The site never sees a key or passkey: it asks KOIN Vault's server for a session, shows its link/QR, and each
  // transaction is a request the user reviews and approves in KOIN Vault, which builds, signs and submits it.
  const KV = 'https://koinvault.app', KV_MAX_OPS = 6, KV_KEY = 'afp-kv';
  let KVS = null, kvTimer = null, kvGen = 0;
  const viaKV = addr => loadAccts().some(x => x.address === addr && x.via === 'kv');
  async function kvApi(path, { body, query } = {}) {
    const url = new URL('/api/dapp/' + path, KV);
    if (query) url.search = new URLSearchParams(query).toString();
    const r = await fetch(url, { method: body === undefined ? 'GET' : 'POST', headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body), credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer' });
    let d = {}; try { d = await r.json(); } catch (e) {}
    if (!r.ok || d.ok !== true) { const e = new Error(d.error ? 'KOIN Vault: ' + String(d.error).slice(0, 200) : `KOIN Vault returned ${r.status}`); e.status = r.status; throw e; }
    return d;
  }
  const kvCreds = () => ({ sessionId: KVS.sessionId, secret: KVS.secret });
  const kvSave = () => { try { if (KVS) sessionStorage.setItem(KV_KEY, JSON.stringify(KVS)); else sessionStorage.removeItem(KV_KEY); } catch (e) {} };
  function kvForget(msg) {
    kvGen++; clearTimeout(kvTimer); KVS = null; kvSave();
    if (W.address && viaKV(W.address)) { W.address = null; W.bal = {}; try { localStorage.removeItem('kc-wallet'); } catch (e) {} renderAll(); }
    if (msg) toast(msg, 'info', 8000);
  }
  // keep checking the session while connected, so a disconnect in KOIN Vault also clears this page
  function kvWatch() {
    clearTimeout(kvTimer); const gen = kvGen; let wait = 3000;
    const tick = async () => {
      if (gen !== kvGen || !KVS) return;
      if (document.visibilityState === 'visible') {
        try {
          const st = await kvApi('status', { query: kvCreds() }); if (gen !== kvGen) return;
          if (!st.connected || (KVS.address && st.address !== KVS.address)) return kvForget('KOIN Vault disconnected. Connect again to continue.');
          wait = 3000;
        } catch (e) {
          if (gen !== kvGen) return;
          if (e.status === 404 || e.status === 410) return kvForget('Your KOIN Vault session ended (they last 30 minutes). Connect again to continue.');
          wait = Math.min(wait * 2, 30000); // network trouble: keep the session, retry later
        }
      }
      kvTimer = setTimeout(tick, wait);
    };
    kvTimer = setTimeout(tick, wait);
  }
  let QR_READY = null;
  const loadQr = () => QR_READY || (QR_READY = new Promise((res, rej) => { if (window.qrcode) return res(); const sc = document.createElement('script'); sc.src = 'vendor/qrcode-generator-1.4.4.js'; sc.onload = res; sc.onerror = () => rej(new Error('The QR code did not load. Use the Open KOIN Vault link instead.')); document.head.appendChild(sc); }));
  function kvDialog() {
    let d = $('kvBox');
    if (!d) {
      d = document.createElement('div'); d.id = 'kvBox'; d.className = 'kvBox'; d.hidden = true;
      d.innerHTML = `<div class="kvBack"></div><div class="kvCard" role="dialog" aria-modal="true" aria-labelledby="kvTitle">
        <h3 id="kvTitle"></h3><p class="kvText"></p><div class="kvQr" aria-hidden="true"></div>
        <a class="btn primary wide kvOpen" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">Open KOIN Vault</a>
        <p class="kvNote"></p><button type="button" class="btn wide kvCancel">Cancel</button></div>`;
      document.body.appendChild(d);
    }
    return d;
  }
  function kvShow({ title, text, link, qr, note, onCancel }) {
    const d = kvDialog();
    d.querySelector('#kvTitle').textContent = title; d.querySelector('.kvText').textContent = text;
    d.querySelector('.kvNote').textContent = note || '';
    const a = d.querySelector('.kvOpen'); a.href = link || KV + '/';
    const q = d.querySelector('.kvQr'); q.innerHTML = ''; q.hidden = !qr;
    if (qr) loadQr().then(() => { const g = window.qrcode(0, 'M'); g.addData(qr); g.make(); q.innerHTML = g.createSvgTag({ cellSize: 5, margin: 2, scalable: true }); }).catch(e => { q.textContent = e.message; });
    d.querySelector('.kvCancel').onclick = () => { d.hidden = true; if (onCancel) onCancel(); };
    d.hidden = false; a.focus();
  }
  const kvHide = () => { const d = $('kvBox'); if (d) d.hidden = true; };
  async function connectKV() {
    if (!(window.TermsGate && await window.TermsGate.connect())) return;
    const base = location.origin + location.pathname.replace(/[^/]*$/, '');
    if (!/^https:/.test(base)) throw new Error('KOIN Vault only connects to HTTPS websites. Open afewpools.com.');
    const s = await kvApi('create', { body: { name: 'A Few Pools', icon: base + 'img/icon-192.png' } });
    const link = new URL(s.uri);
    if (link.origin !== KV || link.pathname !== '/') throw new Error('KOIN Vault returned an unexpected link. Nothing was connected.');
    kvGen++; clearTimeout(kvTimer); const gen = kvGen;
    KVS = { sessionId: s.sessionId, secret: s.secret, expiresAt: s.expiresAt, address: null };
    let cancelled = false;
    kvShow({ title: 'Connect KOIN Vault', text: 'On this phone: tap Open KOIN Vault. On a computer: scan the code with Connect in KOIN Vault. Then approve A Few Pools with your passkey.',
      link: s.uri, qr: s.uri, note: 'This link works once and expires in a few minutes. Never share it.', onCancel: () => { cancelled = true; } });
    const until = Math.min(Number(s.expiresAt) || Infinity, Date.now() + 5 * 60e3);
    let addr = null;
    while (!cancelled && gen === kvGen && Date.now() < until) {
      await new Promise(r => setTimeout(r, 2000));
      if (document.visibilityState !== 'visible') continue;
      try { const st = await kvApi('status', { query: kvCreds() }); if (st.connected && /^1[1-9A-HJ-NP-Za-km-z]{25,34}$/.test(st.address || '')) { addr = st.address; break; } }
      catch (e) { if (e.status === 404 || e.status === 410) break; }
    }
    kvHide();
    if (!addr) { if (gen === kvGen) { kvApi('disconnect', { body: kvCreds() }).catch(() => {}); KVS = null; kvSave(); } if (!cancelled) throw new Error('KOIN Vault was not approved in time. Try Connect again.'); return; }
    KVS.address = addr; kvSave();
    const list = loadAccts();
    if (!list.some(x => x.address === addr)) list.push({ address: addr, name: '', via: 'kv' });
    for (const x of list) if (x.address === addr) x.via = 'kv';
    saveAccts(list);
    await useAccount(addr); kvWatch();
    toast('KOIN Vault connected: ' + short(addr), 'ok');
  }
  // sends the operations to KOIN Vault as one request; resolves with the transaction id once it reports submission
  async function kvSend(ops, label) {
    if (!KVS || KVS.address !== W.address) {
      toast('Your KOIN Vault session has ended. Connect again to sign.', 'info', 8000);
      await connectKV();
      if (!KVS || KVS.address !== W.address) throw new Error('KOIN Vault is connected to a different account than the one selected. Nothing was sent.');
    }
    if (ops.length > KV_MAX_OPS) throw new Error(`This trade needs ${ops.length} steps in one transaction; KOIN Vault allows ${KV_MAX_OPS}. Try a smaller amount (it then uses fewer routes).`);
    const req = await kvApi('request', { body: { ...kvCreds(), operations: JSON.parse(JSON.stringify(ops)), mana: 'auto' } });
    let cancelled = false;
    kvShow({ title: 'Approve in KOIN Vault', text: `${label}: open KOIN Vault, check the details there and approve with your passkey. KOIN Vault shows exactly what will be sent.`,
      link: KV + '/', note: `Mana: paid by ${req.funding && req.funding.payer === 'sponsor' ? 'KOIN Vault\'s sponsor' : 'your wallet'} (at most ${(req.funding && req.funding.maxMana) || '?'}). Keep this page open.`,
      onCancel: () => { cancelled = true; } });
    try {
      const until = Number(req.expiresAt) || Date.now() + 10 * 60e3;
      while (Date.now() < until + 5000) {
        await new Promise(r => setTimeout(r, 2000));
        let st;
        try { st = await kvApi('request-status', { query: { ...kvCreds(), requestId: req.requestId } }); }
        catch (e) { if (e.status === 404 || e.status === 410) throw new Error('The KOIN Vault request expired or the session ended. Check your activity before trying again.'); continue; }
        if (st.status === 'approved' && st.txid) return st.txid;
        if (st.status === 'rejected') throw new Error('You rejected the transaction in KOIN Vault. Nothing was sent.');
        if (st.status === 'failed') throw new Error('KOIN Vault could not send it: ' + String(st.error || 'unknown error').slice(0, 200));
        if (cancelled && st.status === 'pending') throw new Error('Stopped waiting. If you approve it in KOIN Vault later, it can still go through: check your activity.');
      }
      throw new Error('KOIN Vault did not answer in time. If you approved it, it may still go through: check your activity before trying again.');
    } finally { kvHide(); }
  }
  async function useAccount(addr) {
    if (W.busy) throw new Error('Wait for the current transaction to finish before switching accounts.');
    W.address = addr; W.bal = {}; W.mana = 0;
    try { localStorage.setItem('kc-wallet', addr); } catch (e) {}
    renderAll(); await refresh();
  }
  async function ensureConnected() { if (!W.address) await connect(); return !!W.address; }
  // opts.rcMax: a higher mana limit (raw, at most 30 KOIN) a caller knows its transaction needs (swap, rebalance, dust).
  // The mana limit (rc_limit) of a transaction, raw: twice a rough estimate from its operation count (mainnet: about
  // 1-1.2 KOIN per operation, more for KoinCity tokens like RLE), at least 8 KOIN, at most 30, raised to a caller's own
  // rcMax, and never more than the wallet's mana. Only the mana really used is consumed (it recharges). A flat 5 KOIN
  // cap blocked split swaps that the wallet had the mana for (2026-12-05): no send may be held up by a site-side cap.
  const rcCap = (rc, nOps, rcMax) => Math.min(rc, 30e8, Math.max(8e8, Math.ceil((1.5 + 1.2 * nOps) * 2e8), Math.min(+rcMax || 0, 30e8)));
  // The limit actually used: rcCap, but never more than the mana left after the KOIN this transaction moves out of the
  // wallet (a KOIN Max keeps MANA_KEEP for this), and never less than the old rule (min(mana, the caller's rcMax or
  // 5 KOIN)), so no send gets a smaller limit than before. (KOIN received mid-route and approved again counts as
  // moved too: that only ever lowers the limit, never below the old rule.)
  const manaLimit = (rc, ops, rcMax) => {
    const out = Number(ops.reduce((s, o) => s + (KOIN_OUT.get(o) || 0n), 0n));
    return Math.max(Math.min(rcCap(rc, ops.length, rcMax), rc - out), Math.min(rc, rcMax > 5e8 ? Math.min(rcMax, 30e8) : 5e8));
  };
  async function send(ops, label, opts = {}) {
    if (W.busy) throw new Error('Another transaction is still in progress.');
    if (!(window.TermsGate && await window.TermsGate.beforeSend())) throw new Error('You need to agree to the Terms of Use before sending a transaction.');
    W.busy = true; renderAll();
    let rcNow = null; // KOIN of mana read just before signing (for the plain mana messages)
    try {
      let id;
      if (viaKV(W.address)) {
        id = await kvSend(ops, label); // KOIN Vault checks mana and builds, signs and submits the transaction itself
      } else {
        const rc = Number(await provider.getAccountRc(W.address)); rcNow = rc / 1e8;
        if (rc < 5e7) throw new Error(window.AFPManaMsg ? AFPManaMsg.low({ mana: rcNow, need: opts.manaNeed }) : 'Not enough mana to send a transaction.');
        const tx = await Transaction.prepareTransaction({ header: { rc_limit: String(manaLimit(rc, ops, opts.rcMax)), payer: W.address }, operations: ops }, provider, W.address);
        const wcMode = viaWC(W.address);
        toast(wcMode ? 'Check your phone wallet to review and sign.' : 'Check the Kondor popup to review and sign.', 'info', 8000);
        const signer = wcMode ? await wcSigner(W.address) : kondor.getSigner(W.address);
        const res = await signer.sendTransaction(JSON.parse(JSON.stringify(tx)), { broadcast: true, abis: plainAbis });
        id = res.transaction.id;
        if (res.receipt && res.receipt.reverted) throw new Error('The transaction reverted (the price moved past your minimum). Nothing was traded.');
      }
      logAct({ t: Date.now(), label, id, status: 'sent' });
      let confirmed = false;
      try {
        const w = await provider.wait(id, 'byBlock', 60000);
        if (w && w.receipt && w.receipt.reverted) { logAct({ id, status: 'reverted' }); throw new Error('The transaction reverted (the price moved past your minimum). Nothing was traded.'); }
        logAct({ id, status: 'confirmed' }); toast(label + ': confirmed', 'ok'); confirmed = true;
      }
      catch (e) { if (/reverted/.test(String(e && e.message))) throw e; logAct({ id, status: 'sent (not yet confirmed)' }); }
      $('lA').value = ''; $('lB').value = ''; if (window.AFP && AFP.afterSend) AFP.afterSend();
      await refresh();
      return { id, confirmed };
    } catch (e) {
      const msg = String(e && e.message || e);
      if (/reject|denied|cancel/i.test(msg)) throw new Error('You rejected the transaction in your wallet. Nothing was sent.');
      // node mana errors (busy for ~5 minutes after a send, too little mana, KOIN locked as mana) in plain words.
      // KOIN Vault may pay the mana from its sponsor, so no wallet mana number is quoted there.
      const plain = window.AFPManaMsg && AFPManaMsg.explain(e, { mana: rcNow != null ? rcNow : viaKV(W.address) ? null : W.mana, need: opts.manaNeed, keep: MANA_KEEP });
      if (plain) throw new Error(plain);
      throw e;
    } finally { W.busy = false; renderAll(); }
  }
  function getActs() { try { return JSON.parse(localStorage.getItem('kp-activity') || '[]'); } catch (e) { return []; } }
  function logAct(e) {
    const list = getActs(); const i = list.findIndex(x => x.id === e.id);
    if (i >= 0) list[i] = Object.assign(list[i], e); else list.unshift(e);
    try { localStorage.setItem('kp-activity', JSON.stringify(list.slice(0, 200))); } catch (err) {}
    renderActs();
  }
  function renderActs() {
    const l = getActs();
    $('aBody').innerHTML = l.length ? l.map(a => `<tr><td>${esc(new Date(a.t).toLocaleString())}</td><td>${esc(a.label)}</td><td>${esc(a.status)}</td><td><a href="${esc(CFG.explorer + a.id)}" target="_blank" rel="noopener">${esc(String(a.id).slice(6, 14))}…</a></td></tr>`).join('') : '<tr><td colspan="4" class="empty">Nothing yet.</td></tr>';
  }
  function toast(msg, kind = 'info', ms = 6000) {
    const d = document.createElement('div'); d.className = 'toast ' + kind; d.textContent = msg;
    $('toasts').appendChild(d); setTimeout(() => d.remove(), ms);
  }
  function review({ title, intro, rows, warn, confirm = viaKV(W.address) ? 'Continue to KOIN Vault' : viaWC(W.address) ? 'Continue to your phone wallet' : 'Confirm in Kondor' }) {
    return new Promise(resolve => {
      const m = $('modal');
      m.querySelector('.mTitle').textContent = title;
      m.querySelector('.mIntro').textContent = intro || '';
      m.querySelector('.mRows').innerHTML = rows.map(([l, v, c]) => `<span>${esc(l)}</span><b class="${c || ''}">${esc(v)}</b>`).join('');
      const w = m.querySelector('.mWarn'); w.hidden = !warn; w.textContent = warn || '';
      const ok = m.querySelector('.mOk'), no = m.querySelector('.mNo'); ok.textContent = confirm;
      const done = v => { m.hidden = true; ok.onclick = no.onclick = null; resolve(v); };
      ok.onclick = () => done(true); no.onclick = () => done(false);
      m.hidden = false; ok.focus();
    });
  }
  const guarded = fn => async (...a) => { try { await fn(...a); } catch (e) { console.error(e); toast(String(e && e.message || e), 'err', 10000); } };

  // ---------- public stats (daily snapshots on the stats branch) ----------
  // ---------- pool stats: every live pool, from the contract now plus the daily snapshots on the stats branch ----------
  let SNAPS = [], SNAPS_AT = 0;
  async function loadSnaps() {
    if (Date.now() - SNAPS_AT < 30 * 60e3 && SNAPS.length) return;
    try {
      const t = await (await fetch('https://raw.githubusercontent.com/bawcejawn/A-Few-Pools/stats/pools.jsonl?t=' + Date.now())).text();
      SNAPS = t.trim().split('\n').filter(Boolean).map(l => JSON.parse(l)); SNAPS_AT = Date.now();
    } catch (e) { /* keep what we had */ }
  }
  async function renderStats() { await loadSnaps(); paintStats(); }
  function paintStats() {
    if (!CONTRACT || !$('stBody')) return;
    // value of one share in "pool units": sqrt(ra*rb)/shares. Only fees left in the pool make it grow.
    const val = (ra, rb, sh) => { const n = Number(sh); return n ? Math.sqrt(Number(ra) * Number(rb)) / n : 0; };
    const same = (q, p) => (q.a === T[p.A].id && q.b === T[p.B].id) || (q.a === T[p.B].id && q.b === T[p.A].id);
    const pct = x => (x * 100).toFixed(x < 0.001 ? 4 : 3) + '%';
    const rows = POOLS.map(p => {
      const hist = SNAPS.map(x => ({ at: x.at, q: x.pools.find(q => same(q, p)) })).filter(x => x.q);
      const now = val(p.ra, p.rb, p.total), first = hist[0];
      const g0 = first && val(first.q.ra, first.q.rb, first.q.shares) ? now / val(first.q.ra, first.q.rb, first.q.shares) - 1 : null;
      const old = hist.filter(x => Date.now() - new Date(x.at).getTime() >= 6.5 * 864e5).pop();
      const g7 = old && val(old.q.ra, old.q.rb, old.q.shares) ? now / val(old.q.ra, old.q.rb, old.q.shares) - 1 : null;
      const liq = poolUsd(p), kept = g0 != null && liq ? Math.max(0, g0) * liq / (1 + Math.max(0, g0)) : null;
      return `<tr><td>${esc(p.A)} / ${esc(p.B)}</td><td><span class="feeTag">${p.fee / 100}%</span></td><td>${liq ? usd(liq) : '—'}</td>
        <td>${g0 == null ? 'first snapshot pending' : `${pct(Math.max(0, g0))}${kept ? ` <span class="mute">(≈ ${usd(kept)})</span>` : ''}`}</td>
        <td>${g7 == null ? (first ? 'after 7 days' : '—') : pct(Math.max(0, g7))}</td><td>${first ? esc(first.at.slice(0, 10)) : 'today'}</td></tr>`;
    });
    $('stBody').innerHTML = rows.join('') || '<tr><td colspan="6" class="empty">No pools yet.</td></tr>';
  }

  function renderAll() { renderWallet(); renderPools(); fillSelects(); renderAdd(); renderRem(); renderClaim(); renderFees(); try { paintStats(); } catch (e) { console.warn('stats', e); } if (window.AFP) for (const f of window.AFP.onRefresh) { try { f(); } catch (e) { console.warn(e); } } }
  async function refresh() {
    // independent: one slow or failed read (price, owner, pools, balances) must not stop the others
    const [px, , , ] = await Promise.allSettled([koinUsd(), loadOwner(), loadPools(), loadBalances(), loadClaimables()]).then(r => { r.forEach(x => x.status === 'rejected' && console.warn(x.reason)); return r; });
    if (px.status === 'fulfilled' && px.value) KOIN_USD = px.value;
    $('sKoin').textContent = KOIN_USD ? '$' + KOIN_USD.toFixed(4) : '—';
    $('sKoin').title = !KOIN_USD_SRC ? '' : `From ${KOIN_USD_SRC.used === 1 ? KOIN_USD_SRC.label : `the middle price of ${KOIN_USD_SRC.used} KOIN pools, weighted by the money in each`} (about $${Math.round(KOIN_USD_SRC.depthUsd).toLocaleString('en-US')}; pools holding under $${window.KoinPrice.MIN_POOL_USD} are left out)${KOIN_USD_SRC.thin ? '. Little money behind this price right now: treat it as rough.' : ''}`;
    renderAll();
  }

  document.addEventListener('DOMContentLoaded', () => {
    $('notDeployed').hidden = !!CONTRACT;
    $('fContract').textContent = CONTRACT || 'not deployed yet';
    $('wConnect').onclick = guarded(connect);
    $('wConnectWC').onclick = guarded(connectWC);
    $('wConnectWC').hidden = !CFG.walletConnectProjectId;
    $('wConnectKV').onclick = guarded(connectKV);
    $('wDisconnect').onclick = () => { if (KVS) { kvApi('disconnect', { body: kvCreds() }).catch(() => {}); kvForget(); } if (WC) WC.disconnect().catch(() => {}); W.address = null; W.bal = {}; try { localStorage.removeItem('kc-wallet'); localStorage.removeItem('kc-accounts'); } catch (e) {} renderAll(); };
    $('wSwitch').onclick = guarded(() => (viaKV(W.address) ? connectKV() : viaWC(W.address) ? connectWC() : connect()));
    // a KOIN Vault session survives a page refresh in this tab only; check it is still live before using it
    try { const k = JSON.parse(sessionStorage.getItem(KV_KEY) || 'null'); if (k && k.sessionId && k.address) { KVS = k; kvApi('status', { query: kvCreds() }).then(st => { if (st.connected && st.address === k.address) kvWatch(); else kvForget(); }, e => { if (e.status === 404 || e.status === 410) kvForget(); else kvWatch(); }); } } catch (e) {}
    $('wPick').onchange = e => guarded(useAccount)(e.target.value);
    $('slip').onchange = () => { renderAdd(); renderRem(); if (window.AFP && AFP.onSlip) AFP.onSlip(); };
    document.querySelectorAll('.tabs button').forEach(b => b.onclick = () => {
      document.querySelectorAll('.tabs button').forEach(x => x.classList.toggle('on', x === b));
      $('lAdd').hidden = b.dataset.t !== 'add'; $('lRem').hidden = b.dataset.t !== 'remove';
    });
    document.querySelectorAll('#list th[data-sort] button').forEach(b => b.onclick = () => {
      const k = b.parentElement.dataset.sort;
      SORT = { key: k, dir: SORT.key === k ? -SORT.dir : -1 }; renderPools();
    });
    if ($('pSort')) $('pSort').onchange = () => { SORT = { key: $('pSort').value, dir: -1 }; renderPools(); };
    $('lPool').onchange = () => { LEDIT = 'a'; $('lA').value = ''; $('lB').value = ''; renderAdd(); renderRem(); };
    $('lA').oninput = () => { LEDIT = 'a'; renderAdd(); }; $('lB').oninput = () => { LEDIT = 'b'; renderAdd(); };
    $('lAMax').onclick = () => { const p = selPool(); if (p) { const sym = zapOn() ? ($('lZTok').value || p.A) : p.A; let x = W.bal[sym] || 0n; if (sym === 'KOIN') { const m = toRaw(String(Math.max(0, (Number(W.mana) || 0) - MANA_KEEP).toFixed(8))); if (m < x) x = m; } $('lA').value = rawStr(x, T[sym].dec); renderAdd(); } };
    const setZap = on => { $('lZap').checked = on; $('lOne').classList.toggle('on', on); $('lTwo').classList.toggle('on', !on); LEDIT = 'a'; $('lA').value = ''; $('lB').value = ''; renderAdd(); };
    $('lOne').onclick = () => setZap(true);
    $('lTwo').onclick = () => setZap(false);
    $('lZTok').onchange = () => { $('lA').value = ''; renderAdd(); };
    $('lGo').onclick = guarded(doAdd);
    $('rPct').oninput = renderRem; $('rTo').onchange = renderRem; $('rGo').onclick = guarded(doRemove);
    $('rExit').onclick = guarded(doExit); $('rMove').onclick = guarded(doMoveShares); $('rMoveTo').oninput = renderRem; $('rHold').onchange = renderRem;
    $('rClaimBody').onclick = e => { const b = e.target.closest('[data-claimbal]'); if (b) guarded(doClaimBalance)(b.dataset.claimbal); };
    $('cGo').onclick = guarded(doCreate);
    // create form: show the market price and fill the second amount at it (the owner can still change it)
    const cPrice = () => { const a = $('cA').value, b = $('cB').value; return MARKET[a] && MARKET[b] ? MARKET[a] / MARKET[b] : 0; };
    const cFill = () => { const px = cPrice(); $('cPx').textContent = px ? fmt(px, 8) : '? (no market price: check it yourself)';
      const x = parseFloat($('cAmtA').value); if (px && x > 0 && document.activeElement !== $('cAmtB')) $('cAmtB').value = (x * px).toFixed(8).replace(/\.?0+$/, ''); };
    for (const id of ['cA', 'cB']) $(id).addEventListener('change', cFill);
    $('cAmtA').addEventListener('input', cFill);
    for (const id of ['cAmtA', 'cAmtB']) $(id).addEventListener('input', cLabel);
    cLabel();
    $('fsGo').onclick = guarded(doFeeSettings);
    $('pfGo').onclick = guarded(doPoolFees);
    $('pfPool').onchange = () => { const [a, b] = $('pfPool').value.split('/'); const p = findPool(a, b); if (p) { $('pfFee').value = p.fee / 100; $('pfOwner').value = (p.os ?? 1000) / 100; } };
    $('pzGo').onclick = guarded(doPause);
    $('upAnnounce').onclick = guarded(doAnnounce);
    $('upCancel').onclick = guarded(doCancelUp);
    $('hoPropose').onclick = guarded(() => doPropose(false));
    $('hoCancel').onclick = guarded(() => doPropose(true));
    $('hoAccept').onclick = guarded(doAcceptOwner);
    $('upSend').onclick = () => { $('upFile').value = ''; $('upFile').click(); };
    $('upFile').onchange = e => { const f = e.target.files && e.target.files[0]; if (f) guarded(doSendPrepared)(f); };
    // the one-time Baskets setup is done once js/pools-config.js names the live contract: hide its button
    $('bkSetup').hidden = !!CFG.baskets;
    $('bkUp').hidden = !CFG.baskets;
    $('bkAnnounce').onclick = guarded(doBkAnnounce);
    $('bkCancel').onclick = guarded(doBkCancel);
    $('bkUpSend').onclick = () => { $('bkUpFile').value = ''; $('bkUpFile').click(); };
    $('bkUpFile').onchange = e => { const f = e.target.files && e.target.files[0]; if (f) guarded(fo => doSendPrepared(fo, BASKETS_TARGET()))(f); };
    paintBk();
    $('vtSetup').hidden = !!CFG.votes;
    $('bkSend').onclick = () => { $('bkFile').value = ''; $('bkFile').click(); };
    $('bkFile').onchange = e => { const f = e.target.files && e.target.files[0]; if (f) guarded(doSendBaskets)(f); };
    $('vtOpen').hidden = !CFG.votes;
    $('vtOpenBtn').onclick = guarded(doVtOpen);
    $('vtSend').onclick = () => { $('vtFile').value = ''; $('vtFile').click(); };
    $('vtFile').onchange = e => { const f = e.target.files && e.target.files[0]; if (f) guarded(doSendVotes)(f); };
    $('feeBody').onclick = e => { const b = e.target.closest('[data-claim]'); if (b) guarded(doClaim)(b.dataset.claim); };
    let saved = null; try { saved = localStorage.getItem('kc-wallet'); } catch (e) {}
    if (saved) W.address = saved;
    $('cA').addEventListener('change', () => { $('cAxRow').hidden = $('cA').value !== '__other'; });
    $('cB').addEventListener('change', () => { $('cBxRow').hidden = $('cB').value !== '__other'; });
    const discover = () => discoverPools().then(added => { if (added) return loadMarket().then(refresh); }).catch(e => console.warn('discover', e));
    loadCache(); loadKdxCache(); renderActs(); renderAll(); loadMarket().then(renderAdd); refresh().then(renderStats).then(discover);
    const vol = () => loadVolume().catch(e => console.warn('volume', e));
    setTimeout(vol, 1500); setInterval(vol, 5 * 60e3);
    setInterval(renderStats, 30 * 60e3);
    setInterval(discover, 600000);
    setInterval(refresh, 20000);
  });

  window.KP = { quote, toRaw, fromRaw, get pools() { return POOLS; } };
  // for js/pools-insights.js (positions and charts)
  window.AFP = { T, CONTRACT, MANA_KEEP, provider, fmt, fromRaw, toRaw, rawStr, usd, short, esc, pxOf, pb, b64, onRefresh: [], get pools() { return POOLS; }, get wallet() { return W.address; },
    get W() { return W; }, get KOIN_USD_SRC() { return KOIN_USD_SRC; }, get KDX_RAW() { return KDX_RAW; }, get KDX_DONE() { return KDX_DONE; }, pool, periphery, PERIPHERY, op, send, review, ensureConnected, guarded, slipBps, lookupToken, loadPools, toast, big,
    addAbi: (id, abi) => { if (!plainAbis[id]) plainAbis[id] = JSON.parse(JSON.stringify(abi || TOKEN_ABI)); } }; // abi: another contract's calls (KoinCity page)
})();
