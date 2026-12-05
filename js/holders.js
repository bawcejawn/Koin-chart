// Token holders page (moved out of holders.html so the page can forbid inline scripts).
(() => {
  const RAW = 'https://raw.githubusercontent.com/bawcejawn/A-Few-Pools/stats/';
  const qs = new URLSearchParams(location.search);
  const CFG = window.POOLS_CONFIG || {};
  const $ = id => document.getElementById(id);
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = (x, d = 2) => (+x).toLocaleString(undefined, { maximumFractionDigits: d, minimumFractionDigits: 0 });
  const big = s => { try { return BigInt(s); } catch (e) { return 0n; } };
  const amount = (raw, dec) => Number(big(raw)) / 10 ** dec;
  const ago = iso => { const m = Math.round((Date.now() - new Date(iso)) / 60000); return m < 1 ? 'just now' : m < 60 ? m + ' min ago' : Math.round(m / 60) + ' h ago'; };
  const short = a => `${a.slice(0, 6)}…${a.slice(-4)}`;
  // amounts: whole numbers when large, more digits when small (vETH)
  const amt = x => fmt(x, x >= 1000 ? 0 : x >= 1 ? 2 : 6);

  let INDEX = [], TOKEN = '', DATA = null, rows = [];
  let RUN = 0;          // bumps on every token change, so an older load or chain read stops painting
  let EXTRA = null;     // a token looked up by address that isn't in A Few Pools: { token, symbol }
  const inIndex = t => INDEX.some(x => x.token === t);
  const LABELS = {};
  const baseLabels = () => { for (const k of Object.keys(LABELS)) delete LABELS[k]; LABELS['17sSArs9dkLDbDjt9Vj3vjKz3Uw3o7pvQJ'] = { kind: 'bot', text: 'A Few Pools bot' };
    // KoinCity contracts hold tokens for many users (staking pools and time locks are ids inside one contract each),
    // so they are not single holders. Addresses as used by koincity.com (March 2025 bundle).
    LABELS['1JpcbhG3PtPyDS8yumjoBC4EPHnN9tQVwQ'] = { kind: 'shared', text: 'KoinCity staking contract' };
    LABELS['1FT1D2jLKeeEFcfG5Zo7WKfYNHH9MMeK5N'] = { kind: 'shared', text: 'KoinCity token lock contract' }; };
  const lab = r => r.label || LABELS[r.a];
  const isPool = r => lab(r) && (lab(r).kind === 'pool' || lab(r).kind === 'own');
  const isShared = r => lab(r) && lab(r).kind === 'shared'; // staking / lock contracts: tokens of many users
  // "Buy" button for official tokens: opens the swap prefilled (js/official-tokens.js buyLink)
  const buyBtn = (id, S) => { const u = window.OFFICIAL_TOKENS && window.OFFICIAL_TOKENS.buyLink ? window.OFFICIAL_TOKENS.buyLink(id) : ''; return u ? `<span><a class="buyBtn" href="${esc(u)}">Buy ${esc(S)}</a></span>` : ''; };
  const sym = s => (s === 'koin' ? 'KOIN' : s);

  // KoinDX: every pair contract and its two tokens (fetched once)
  let KDX = null;
  async function koindxPools() {
    if (!KDX) {
      KDX = {};
      try {
        for (let pg = 1; pg < 12; pg++) {
          const j = await (await fetch(`https://api.koindx.com/v2/pairs?pageSize=100&page=${pg}`)).json();
          for (const p of j.result || []) KDX[p.id] = `${sym(p.token0.symbol)}/${sym(p.token1.symbol)}`;
          if (!j.result || j.result.length < 100) break;
        }
      } catch (e) { console.warn('koindx pairs', e); }
    }
    for (const [id, pair] of Object.entries(KDX)) LABELS[id] = { kind: 'pool', text: `KoinDX pool · ${pair}` };
  }
  // A Few Pools: one contract holds all its pools; list the ones with this token
  // A Few Pools keeps all its pools in one contract (like Uniswap v4 or Balancer). The contract's balance is
  // split back into one row per pool here, using each pool's own reserves, so the list reads like separate pools.
  let OWN = [];
  async function ownPools(tokenSym) {
    OWN = [];
    const C = (CFG.contract || '').trim(); if (!C || !window.Contract) return;
    LABELS[C] = { kind: 'own', text: 'A Few Pools contract' };
    try {
      const provider = new Provider([...new Set([CFG.rpc || 'https://api.koinos.io', 'https://api.koinosblocks.com'])]);
      const pool = new Contract({ id: C, abi: POOL_ABI, provider });
      const others = INDEX.filter(t => t.token !== TOKEN);
      await Promise.all(others.map(async t => {
        try {
          const r = (await pool.functions.get_pool({ token_a: TOKEN, token_b: t.token })).result;
          if (!r || !r.exists) return;
          const mineA = r.token_a === TOKEN;
          OWN.push({ pair: `${tokenSym}/${t.symbol}`, fee: (+r.fee_bps) / 100, reserve: big(mineA ? r.reserve_a : r.reserve_b), ownerFees: big(mineA ? r.owner_fees_a : r.owner_fees_b) });
        } catch (e) {}
      }));
      OWN.sort((x, y) => (y.reserve > x.reserve ? 1 : -1));
    } catch (e) {}
  }
  function splitOwnRows(dec, supply) {
    const C = (CFG.contract || '').trim();
    const i = rows.findIndex(r => r.a === C && !r.label);
    if (i < 0 || !OWN.length) return;
    const total = rows[i].amt;
    const out = OWN.map(p => ({ a: C, amt: amount(p.reserve, dec), label: { kind: 'own', text: `A Few Pools · ${p.pair} ${p.fee}%` } }));
    const rest = total - out.reduce((s, r) => s + r.amt, 0);
    // the operator's unclaimed fee share isn't listed publicly (the owner sees it on the pools page); it still counts as held by the pool contract
    if (rest > total * 1e-9 && rest > 0) out.push({ a: C, amt: rest, hidden: true, label: { kind: 'own', text: 'A Few Pools contract' } });
    rows.splice(i, 1, ...out.map(r => ({ ...r, pct: supply ? r.amt / supply * 100 : 0 })));
    rows.sort((x, y) => y.amt - x.amt);
    let k = 0; rows.forEach(r => { r.rank = r.hidden ? 0 : ++k; });
  }

  function render() {
    const q = $('q').value.trim().toLowerCase();
    const only = $('onlyPools').checked, hide = $('noPools').checked;
    const show = rows.filter(r => !r.hidden && (!only || isPool(r)) && (!hide || !isPool(r)) && (!q || r.a.toLowerCase().includes(q) || (lab(r) ? lab(r).text.toLowerCase().includes(q) : false)));
    const top = show.slice(0, 1000);
    const max = rows.length ? rows[0].pct : 1;
    $('rows').innerHTML = top.length ? top.map(r => `<tr><td>${esc(r.rank)}</td>
      <td class="addr"><a href="https://koinosscan.com/address/${esc(r.a)}" target="_blank" rel="noopener">${esc(r.a)}</a></td>
      <td class="what">${lab(r) ? `<span class="tag ${lab(r).kind}">${esc(lab(r).text)}</span>` : ''}</td>
      <td>${esc(amt(Number(r.amt) || 0))}</td><td>${(Number(r.pct) || 0).toFixed(Number(r.pct) < 0.01 ? 4 : 2)}%<span class="bar" style="width:${Math.max(2, Math.round((Number(r.pct) || 0) / (Number(max) || 1) * 80))}px"></span></td></tr>`).join('') // AB-059: data-branch values never reach the page as HTML
      : `<tr><td colspan="5" class="mute">${q || only ? 'No holder matches that.' : 'No holders yet.'}</td></tr>`;
    const listed = rows.length < DATA.holderCount ? ` (largest ${rows.length.toLocaleString()} listed)` : '';
    $('count').textContent = q || only || hide ? `${show.length.toLocaleString()} shown${listed}` : listed.trim();
  }

  // Donut: holders only (no liquidity pools). Top 7 + everyone else; shares are of the tokens held outside pools.
  const HUES = ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef'], REST = '#4a505c';
  function donut() {
    const S = DATA.symbol, dec = DATA.decimals;
    const held = amount(DATA.heldTotal || '0', dec) || rows.reduce((a, r) => a + r.amt, 0);
    const inPools = rows.filter(isPool).reduce((a, r) => a + r.amt, 0);
    const inShared = rows.filter(isShared).reduce((a, r) => a + r.amt, 0);
    const people = rows.filter(r => !isPool(r) && !isShared(r));
    const outside = held - inPools - inShared; // everything not in a pool or staking/lock contract, incl. holders past the listed top
    const nPeople = DATA.holderCount - new Set(rows.filter(r => isPool(r) || isShared(r)).map(r => r.a)).size;
    $('donutTitle').textContent = inShared > 0 ? `Who holds ${S}, leaving out liquidity pools and staking/lock contracts` : `Who holds ${S}, leaving out liquidity pools`;
    if (!(outside > 0)) { $('donut').innerHTML = ''; $('legend').innerHTML = ''; $('donutSub').textContent = ''; return; }
    const top = people.slice(0, 7);
    const parts = top.map((r, i) => ({ name: lab(r) ? lab(r).text : short(r.a), addr: r.a, amt: r.amt, color: HUES[i] }));
    const restAmt = outside - top.reduce((a, r) => a + r.amt, 0);
    if (restAmt > 0) parts.push({ name: `${Math.max(0, nPeople - top.length).toLocaleString()} other holders`, amt: restAmt, color: REST });
    $('donutSub').textContent = `${nPeople.toLocaleString()} holders keep ${amt(outside)} ${S} (${(outside / held * 100).toFixed(1)}% of the ${amt(held)} ${S} held); the other ${amt(inPools)} ${S} (${(inPools / held * 100).toFixed(1)}%) sits in liquidity pools${inShared > 0 ? ` and ${amt(inShared)} ${S} (${(inShared / held * 100).toFixed(1)}%) in staking and lock contracts` : ''}. Shares below are out of the ${amt(outside)} ${S} held directly.`;
    const cx = 110, cy = 110, R = 100, r0 = 64; let a0 = -Math.PI / 2;
    const pt = (rad, a) => [cx + rad * Math.cos(a), cy + rad * Math.sin(a)];
    const arc = (a1, a2) => {
      const bigArc = a2 - a1 > Math.PI ? 1 : 0, [x1, y1] = pt(R, a1), [x2, y2] = pt(R, a2), [x3, y3] = pt(r0, a2), [x4, y4] = pt(r0, a1);
      return `M${x1},${y1}A${R},${R} 0 ${bigArc} 1 ${x2},${y2}L${x3},${y3}A${r0},${r0} 0 ${bigArc} 0 ${x4},${y4}Z`;
    };
    const paths = parts.map((p, i) => {
      p.pct = p.amt / outside * 100;
      const a1 = a0, a2 = a0 + Math.max(p.amt / outside * 2 * Math.PI, 0.0001); a0 = a2;
      return `<path data-i="${i}" d="${arc(a1, Math.min(a2, a1 + 2 * Math.PI - 0.0001))}" fill="${p.color}" stroke="var(--panel)" stroke-width="2"><title>${esc(p.name)}: ${amt(p.amt)} ${esc(S)} (${p.pct.toFixed(1)}%)</title></path>`;
    }).join('');
    $('donut').innerHTML = paths + `<text x="110" y="104" text-anchor="middle" fill="var(--ink)" font-size="22" font-weight="700">${nPeople.toLocaleString()}</text><text x="110" y="124" text-anchor="middle" fill="var(--mute)" font-size="13">holders</text>`;
    $('legend').innerHTML = parts.map((p, i) => `<li data-i="${i}"><span class="sw" style="background:${p.color}"></span><span class="nm" title="${esc(p.addr || p.name)}">${esc(p.name)}</span><span class="amt">${amt(p.amt)} ${esc(S)}</span><span class="pc">${p.pct.toFixed(1)}%</span></li>`).join('');
    const hi = i => {
      $('donut').classList.toggle('hov', i != null);
      $('donut').querySelectorAll('path').forEach(el => el.classList.toggle('on', el.dataset.i === String(i)));
      $('legend').querySelectorAll('li').forEach(el => el.classList.toggle('on', el.dataset.i === String(i)));
    };
    for (const el of [...$('donut').querySelectorAll('path'), ...$('legend').querySelectorAll('li')]) { el.onmouseenter = () => hi(el.dataset.i); el.onmouseleave = () => hi(null); }
  }

  async function loadIndex() {
    try { INDEX = await (await fetch(RAW + 'holders-index.json?t=' + Date.now())).json(); } catch (e) { INDEX = []; }
    if (!INDEX.length) INDEX = [{ token: '17t977jJZ7DYKPQsjqtStbpvmde1DditXW', symbol: 'UP', complete: true }];
    const asked = qs.get('token');
    // a shared link to any token (?token=<address>) opens that token's live lookup
    if (!TOKEN && !EXTRA && L && L.isAddress(asked) && !inIndex(asked)) EXTRA = { token: asked, symbol: short(asked) };
    const want = TOKEN || asked || (INDEX.find(t => t.symbol === 'KOIN') || INDEX[0]).token;
    options();
    $('tok').value = inIndex(want) || (EXTRA && EXTRA.token === want) ? want : INDEX[0].token;
    $('tokNote').textContent = `${INDEX.length} tokens · every token in A Few Pools`;
  }
  function options() {
    const extra = EXTRA && !inIndex(EXTRA.token) ? `<option value="${esc(EXTRA.token)}">${esc(EXTRA.symbol)} · unvetted</option>` : '';
    $('tok').innerHTML = INDEX.map(t => `<option value="${esc(t.token)}">${esc(t.symbol)}${t.complete ? '' : ' (partial)'}</option>`).join('') + extra;
  }

  // ---- any token by address (not in A Few Pools): read live from the chain in this browser ----
  // Koinos has no "list every holder" call, so this does what the GitHub job does for pool tokens, right here: read the
  // token's own history newest first (a batch at a time), note every account its events touched, then read each
  // account's balance. Only reads: nothing is signed or sent, and nothing is saved.
  const L = window.AFPHoldersLive;
  let LIVE = null;
  let provider = null;
  const prov = () => provider || (provider = new Provider([...new Set([CFG.rpc || 'https://api.koinos.io', 'https://api.koinosblocks.com'])]));
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  // a public node can hang without answering, so every read here gives up after a while and tries the other node
  const NODES = [...new Set([CFG.rpc || 'https://api.koinos.io', 'https://api.koinosblocks.com'])];
  let nodeAt = 0;
  async function rpcCall(method, params, ms = 20000) {
    for (let i = 0; ; i++) {
      const at = (nodeAt + i) % NODES.length, ctl = new AbortController(), t = setTimeout(() => ctl.abort(), ms);
      try {
        const r = await fetch(NODES[at], { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: ctl.signal });
        const j = await r.json(); if (j.error) throw new Error('node error');
        nodeAt = at; return j.result;
      } catch (e) { if (i >= 5) throw new Error("the chain node didn't answer"); await sleep(500 * (i + 1)); }
      finally { clearTimeout(t); }
    }
  }
  const timeout = (p, ms) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error('timeout')), ms))]);
  const chainHistory = async (address, seq, limit) => {
    const r = await rpcCall('account_history.get_account_history', { address, ...(seq == null ? {} : { seq_num: String(seq) }), limit, ascending: false, irreversible: false });
    return (r && r.values) || [];
  };
  async function liveStart(token, run) {
    const c = new Contract({ id: token, abi: utils.tokenAbi, provider: prov() });
    const get = f => timeout(c.functions[f](), 15000).then(r => r.result && r.result.value).catch(() => undefined);
    const [sym, dec, supply] = await Promise.all([get('symbol'), get('decimals'), get('totalSupply')]);
    if (run !== RUN) return null;
    if (sym == null || dec == null) throw new Error("This address doesn't answer like a token (it has no symbol or decimals). Check that you pasted the token's contract address, not a wallet.");
    const last = await chainHistory(token, null, 1);
    const end = last.length ? Number(last[0].seq_num || 0) + 1 : 0;
    return { token, c, symbol: L.cleanSymbol(sym), decimals: Math.min(30, Math.max(0, Math.floor(Number(dec)) || 0)), supply: String(supply || 0), end, hi: end, seen: new Set(), bal: {} };
  }
  // read one more batch of older history (newest first), then the balances of the accounts it found
  async function liveBatch(st, run) {
    const lo = Math.max(0, st.hi - L.STEP), pages = L.pageStarts(st.hi, lo), fresh = [];
    const b = $('building'); b.hidden = false;
    let next = 0, read = 0, failed = false;
    const say = () => { if (run === RUN) b.textContent = `Reading ${st.symbol}'s history from the chain: ${read.toLocaleString()} of ${(st.hi - lo).toLocaleString()} entries in this batch, ${st.seen.size.toLocaleString()} accounts found so far…`; };
    say();
    const hist = async () => {
      while (next < pages.length && run === RUN && !failed) {
        const p = pages[next++];
        let vals;
        try { vals = await chainHistory(st.token, p.seq, p.limit); } catch (e) { failed = true; throw e; }
        for (const a of L.touched(vals, st.token)) if (!st.seen.has(a)) { st.seen.add(a); fresh.push(a); }
        read += p.limit; say();
      }
    };
    await Promise.all([hist(), hist(), hist()]);
    if (run !== RUN) return false;
    st.hi = lo;
    let k = 0, done = 0;
    const bals = async () => {
      while (k < fresh.length && run === RUN) {
        const a = fresh[k++];
        for (let i = 0; i < 3; i++) { try { st.bal[a] = String((await timeout(st.c.functions.balanceOf({ owner: a }), 15000)).result?.value || 0); break; } catch (e) { await sleep(500 * (i + 1)); } }
        if (++done % 10 === 0 && run === RUN) b.textContent = `Reading balances from the chain: ${done.toLocaleString()} of ${fresh.length.toLocaleString()} accounts…`;
      }
    };
    await Promise.all(Array.from({ length: 8 }, bals));
    return run === RUN;
  }
  const liveData = st => L.build({ token: st.token, symbol: st.symbol, decimals: st.decimals, supply: st.supply, balances: st.bal, read: st.end - st.hi, total: st.end });
  // the warning shown above any token that isn't in A Few Pools
  function unvetted(sym) {
    const u = $('unvetted');
    const official = window.OFFICIAL_TOKENS && window.OFFICIAL_TOKENS.isOfficial && window.OFFICIAL_TOKENS.isOfficial('koinos', TOKEN);
    if (inIndex(TOKEN) || official) { u.hidden = true; return; }
    const trusted = [...((window.OFFICIAL_TOKENS && window.OFFICIAL_TOKENS.koinos) || []).map(t => ({ sym: t.sym, id: t.id })), ...INDEX.map(t => ({ sym: t.symbol, id: t.token }))];
    const real = sym ? L.copies(sym, TOKEN, trusted, window.AFPSafety && window.AFPSafety.look) : null;
    u.innerHTML = `<b>Unvetted token.</b> <span>It isn't in A Few Pools and isn't on the official token list, so nobody here has checked it. Anyone can make a token with any name. Showing its holders is not a reason to buy it.</span>`
      + (real ? `<br><b>Warning:</b> <span>${esc(`Its name copies ${real.sym}, but it is not the real ${real.sym}. The real one is ${real.id}.`)}</span>` : '');
    u.hidden = false;
  }
  function lookup() {
    const a = $('addr').value.trim();
    if (!L || !L.isAddress(a)) { $('addrMsg').textContent = "That isn't a Koinos address. A token address starts with 1 and is about 34 letters and numbers long."; return; }
    $('addrMsg').textContent = '';
    if (!inIndex(a)) { EXTRA = { token: a, symbol: short(a) }; options(); }
    $('tok').value = a;
    const u = new URL(location.href); u.searchParams.set('token', a); history.replaceState(null, '', u);
    $('q').value = ''; $('addr').value = ''; load();
  }

  const clear = msg => {
    $('stat').textContent = msg;
    $('rows').innerHTML = '<tr><td colspan="5" class="mute">—</td></tr>'; $('donut').innerHTML = ''; $('legend').innerHTML = ''; $('donutSub').textContent = ''; $('building').hidden = true;
  };
  async function load() {
    TOKEN = $('tok').value;
    const run = ++RUN;
    baseLabels();
    unvetted(LIVE && LIVE.token === TOKEN ? LIVE.symbol : '');
    if (!inIndex(TOKEN)) {
      // not in A Few Pools: read it live (once per visit; "Read further back" continues the same reading)
      try {
        if (!LIVE || LIVE.token !== TOKEN) {
          LIVE = null; $('stat').textContent = 'Reading this token from the chain…'; $('rows').innerHTML = '<tr><td colspan="5" class="mute">Loading…</td></tr>';
          const st = await liveStart(TOKEN, run); if (!st) return;
          LIVE = st; EXTRA = { token: st.token, symbol: st.symbol }; options(); $('tok').value = st.token; unvetted(st.symbol);
          if (!await liveBatch(st, run)) return;
        }
      } catch (e) {
        if (run === RUN) { LIVE = null; $('unvetted').hidden = true; clear(/^This address/.test(e.message) ? e.message : "Couldn't read this token: the chain node didn't answer. Try again in a minute."); }
        return;
      }
      DATA = liveData(LIVE);
      return show(run);
    }
    try {
      const r = await fetch(`${RAW}holders-${encodeURIComponent(TOKEN)}.json?t=${Date.now()}`);
      if (!r.ok) throw new Error(r.status === 404 ? 'not built yet' : 'HTTP ' + r.status);
      DATA = await r.json();
    } catch (e) {
      if (run === RUN) clear(`The holder list for this token isn't ready yet (${e.message}). It's built by a job that runs every few hours; this page fills in once it's done.`);
      return;
    }
    if (run !== RUN) return;
    return show(run);
  }
  async function show(run) {
    // stats-branch values are data: counts are forced to numbers before they reach the page
    if (DATA.holderCount != null) { DATA.holderCount = Number(DATA.holderCount); if (!isFinite(DATA.holderCount)) DATA.holderCount = null; }
    if (DATA.holderCount == null) { DATA.holderCount = DATA.holders.length; DATA.heldTotal = DATA.holders.reduce((s, h) => s + big(h.b), 0n).toString(); DATA.complete = true; }
    const dec = DATA.decimals, supply = amount(DATA.totalSupply, dec) || 0, S = DATA.symbol;
    rows = DATA.holders.map((h, i) => { const a = amount(h.b, dec); return { rank: i + 1, a: h.a, amt: a, pct: supply ? a / supply * 100 : 0 }; });
    document.title = `${S} holders · A Few Pools`;
    $('title').firstChild.textContent = `${S} holders`;
    const b = $('building');
    b.hidden = !!DATA.complete && DATA.source !== 'koinosscan';
    if (DATA.source === 'koinosscan') b.textContent = `Complete list of ${DATA.holderCount.toLocaleString()} ${S} holders from KoinosScan's public indexer (the 25 largest balances are re-checked on the chain each update). Updated ${new Date(DATA.updated).toLocaleString()}.`;
    if (DATA.source === 'live') {
      const n = DATA.historyTotal.toLocaleString();
      b.hidden = false;
      b.innerHTML = DATA.complete
        ? `<span>${esc(`Read live from the chain in your browser: all ${n} history entries of ${S}.`)}</span>`
        : `<span>${esc(`Partial list: accounts that used ${S} in its latest ${DATA.historyRead.toLocaleString()} of ${n} history entries. Accounts that haven't moved ${S} since then aren't listed yet.`)}</span> <button type="button" class="more" id="liveMore">Read further back</button>`;
      if (!DATA.complete) $('liveMore').onclick = async () => {
        const r = RUN; $('liveMore').disabled = true;
        try { if (!await liveBatch(LIVE, r)) return; } catch (e) { if (r === RUN) b.textContent = "Stopped: the chain node didn't answer. Try again in a minute."; return; }
        DATA = liveData(LIVE); baseLabels(); show(r);
      };
    } else if (!DATA.complete) b.textContent = DATA.activeSince ? `Partial list: every ${S} account active since ${new Date(DATA.activeSince).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })} (${Math.round(DATA.historyRead / DATA.historyTotal * 100)}% of ${DATA.historyTotal.toLocaleString()} history entries read). Accounts that haven't moved ${S} since then aren't listed yet; the list reaches further back every few hours.` : `Still building: ${Math.round(DATA.historyRead / DATA.historyTotal * 100)}% of ${S}'s ${DATA.historyTotal.toLocaleString()} history entries read. It grows every few hours until it's complete.`;
    const paint = () => {
      const inPools = rows.filter(isPool).reduce((a, r) => a + r.pct, 0), nPools = rows.filter(r => isPool(r) && !r.hidden).length;
      const top10 = rows.filter(r => !r.hidden).slice(0, 10).reduce((s, r) => s + r.pct, 0);
      const inShared = rows.filter(isShared).reduce((a, r) => a + r.pct, 0);
      $('stat').innerHTML = `<span><b>${(Number(DATA.holderCount) || 0).toLocaleString()}</b> holders</span><span>Supply <b>${amt(supply)}</b> ${esc(S)}</span>
        <span>Top 10 hold <b>${top10.toFixed(1)}%</b></span><span>In <b>${nPools}</b> liquidity pools: <b>${inPools.toFixed(1)}%</b></span>${inShared > 0 ? `<span>In staking &amp; locks: <b>${inShared.toFixed(1)}%</b></span>` : ''}<span>Updated <b>${ago(DATA.updated)}</b></span>${buyBtn(DATA.token, S)}
        <span>Token <a href="https://koinosscan.com/address/${esc(DATA.token)}" target="_blank" rel="noopener">${esc(short(DATA.token))}</a></span>`;
      render(); donut();
    };
    // show the list straight away, then again once pools are named (KoinDX's pair list takes a few seconds)
    paint();
    await Promise.all([koindxPools(), ownPools(S)]);
    if (run === RUN) { splitOwnRows(dec, supply); paint(); }
  }

  $('q').addEventListener('input', render);
  $('onlyPools').addEventListener('change', () => { if ($('onlyPools').checked) $('noPools').checked = false; render(); });
  $('noPools').addEventListener('change', () => { if ($('noPools').checked) $('onlyPools').checked = false; render(); });
  $('tok').addEventListener('change', () => {
    const u = new URL(location.href); u.searchParams.set('token', $('tok').value); history.replaceState(null, '', u);
    $('q').value = ''; load();
  });
  $('addrGo').addEventListener('click', lookup);
  $('addr').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); lookup(); } });
  loadIndex().then(load);
  // published lists refresh every 10 minutes; a live lookup is left as it is (reading it again takes a while)
  setInterval(() => loadIndex().then(() => { if (inIndex(TOKEN)) load(); }), 10 * 60e3);
})();
