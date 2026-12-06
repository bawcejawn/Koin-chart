// KoinCity stakes page (koincity.html forwards to ./?view=koincity, see js/views.js). Carl's ask (2026-12-04): show ONLY
// the KoinCity stake pools and token locks that belong to the connected wallet, with just two actions: Unstake and Claim.
// It reads two KoinCity contracts and builds three calls, nothing else (ABIs in js/koincityabi.js, trimmed to these):
//   staking 1JpcbhG3PtPyDS8yumjoBC4EPHnN9tQVwQ  claim { contract, user } and unstake { contract, user, amount }
//   token lock 1FT1D2jLKeeEFcfG5Zo7WKfYNHH9MMeK5N  unlockTokenLock { value: lock id } (the receiver only, after the end)
// `user` is always the connected wallet and unstake always takes out everything staked, so the page can only move a
// wallet's own tokens back to that same wallet. Every call is shown in the review box and signed in the wallet; the
// page never sees a key. Based on Carl's earlier recovery tool (github.com/bawcejawn/Koincity-stake-pools).
// Token trust (audit round 3, AB-042): anyone can make a lock for any wallet, in any token, with any note, and a stake
// pool's creator picks its tokens. Claim / Unstake make KoinCity call that token's own transfer inside the user's
// signed transaction, so every row carries the token addresses and the creator, the review box names each token's
// full address and whether it is official, on KoinDX's list or known KoinCity token code, and warns for any other
// token. Known code is re-read right after Confirm, before the wallet is asked to sign (narrows, can't close, the gap).
(() => {
  const STAKING = '1JpcbhG3PtPyDS8yumjoBC4EPHnN9tQVwQ';
  const LOCKS = '1FT1D2jLKeeEFcfG5Zo7WKfYNHH9MMeK5N';
  const PAGE = 8, LOCK_PAGE = 20;
  const isAddr = a => typeof a === 'string' && /^1[1-9A-HJ-NP-Za-km-z]{25,34}$/.test(a);
  const digits = v => (/^\d+$/.test(String(v == null ? '' : v)) ? String(v).replace(/^0+(?=\d)/, '') : '0');
  const pos = v => digits(v) !== '0';

  // ---------- pure parts (tested in tests/site/koincity.test.js) ----------
  // raw integer string -> "12.5" with no float rounding
  function units(raw, dec) {
    const d = Math.max(0, Math.min(30, Number(dec) || 0));
    let v = digits(raw);
    if (!d) return v;
    v = v.padStart(d + 1, '0');
    const frac = v.slice(-d).replace(/0+$/, '');
    return v.slice(0, -d) + (frac ? '.' + frac : '');
  }
  // one getStakes entry -> a row, or null when this wallet has nothing staked and nothing to claim there
  function stakeRow(e) {
    const u = (e && e.user_info_result) || {}, info = (e && e.stake_contract_info_result) || {}, c = info.create_arguments || {};
    const id = Number(e && e.contract);
    if (!Number.isInteger(id) || id < 1) return null;
    const staked = digits(u.staked), rewards = digits(u.current_user_rewards);
    if (!pos(staked) && !pos(rewards)) return null;
    const st = info.staking_token || {}, rw = info.rewards_token || {};
    return {
      id, title: String(c.title || '').slice(0, 80),
      staked, rewards, ended: !!e.ended,
      stakeToken: isAddr(c.stakingToken) ? c.stakingToken : '', rewardToken: isAddr(c.rewardsToken) ? c.rewardsToken : '',
      creator: isAddr(c.user) ? c.user : '',
      stakeSym: String(st.symbol || '?').slice(0, 16), stakeDec: Number(st.decimals || 0),
      rewardSym: String(rw.symbol || '?').slice(0, 16), rewardDec: Number(rw.decimals || 0),
    };
  }
  function pickStakes(entries) {
    const byId = new Map();
    for (const e of entries || []) { const r = stakeRow(e); if (r) byId.set(r.id, r); }
    return [...byId.values()].sort((a, b) => a.id - b.id);
  }
  // getMyTokenLocks rows -> the locks this wallet can claim now or later: it is the receiver and it is not claimed yet.
  // `now` is the chain's block time (ms) when the contract gives it, else the clock.
  function pickLocks(rows, address, now) {
    const out = new Map();
    for (const r of rows || []) {
      const p = (r && r.lock_params) || {}, it = p.locks_item || {}, id = Number(r && r.lock_id);
      // getMyTokenLocks lists locks under their receiver and under their token, so the receiver check matters
      if (!Number.isInteger(id) || id < 1 || it.receiver !== address || it.claimed || !pos(it.amount)) continue;
      const t = r.token_info || {}, end = Number(it.endDate || 0), at = Number(p.blocktime || now || Date.now());
      out.set(id, {
        id, amount: digits(it.amount), end, ready: end > 0 && end <= at,
        token: isAddr(it.token) ? it.token : '', creator: isAddr(it.owner) ? it.owner : '',
        sym: String(t.symbol || '?').slice(0, 16), dec: Number(t.decimals || 0),
        what: String(it.description || '').slice(0, 80),
      });
    }
    return [...out.values()].sort((a, b) => a.id - b.id);
  }
  // the token contracts whose own code runs when this call is sent: a claim pays the rewards token, a lock release
  // pays the lock's token, an unstake pays back the staked token (and may pay rewards too, so both are named)
  function tokensFor(kind, row) {
    const ids = kind === 'claim' ? [row.rewardToken] : kind === 'unstake' ? [row.stakeToken, row.rewardToken] : [row.token];
    return [...new Set(ids.map(x => x || ''))];
  }
  // what the site knows about a token: 'official' (js/official-tokens.js), 'listed' (KoinDX's own token list),
  // 'code' (runs the known KoinCity token code, js/token-safety.js KNOWN_CODE), 'blocked', else 'unchecked'.
  // `knownCode` says whether a code read matched; lists are passed in so this stays a pure function.
  function trustOf(id, { official = [], listed = () => false, blocked = () => false, knownCode = () => false } = {}) {
    if (!isAddr(id)) return 'unchecked';
    if (blocked(id)) return 'blocked';
    if (official.includes(id)) return 'official';
    if (listed(id)) return 'listed';
    if (knownCode(id)) return 'code';
    return 'unchecked';
  }
  const TRUST_LABEL = { official: 'official token', listed: "on KoinDX's token list", code: 'known KoinCity token code', blocked: 'BLOCKED scam token', unchecked: 'not checked' };
  const warnFor = id => 'Not checked: token ' + (id || '(no address given)') + " is not on the official list or KoinDX's list, and its code is not one we have checked. Its own code runs in your transaction and can move your other tokens. Only continue if you know and trust whoever made it.";
  // the only three calls this page sends; each checks its input so a bad row can never become a different call
  function callArgs(kind, row, address) {
    if (!isAddr(address)) throw new Error('Connect a wallet first.');
    if (kind === 'claim') return { contract: STAKING, method: 'claim', args: { contract: row.id, user: address } };
    if (kind === 'unstake') {
      if (!pos(row.staked)) throw new Error('Nothing is staked in this pool.');
      return { contract: STAKING, method: 'unstake', args: { contract: row.id, user: address, amount: digits(row.staked) } };
    }
    if (kind === 'release') {
      if (!row.ready) throw new Error('This lock has not reached its end date yet.');
      return { contract: LOCKS, method: 'unlockTokenLock', args: { value: row.id } };
    }
    throw new Error('Unknown action.');
  }

  // a lock's end date as 2027-03-01 (one word, so the Spanish pattern matches). Its creator picks any uint64, so an
  // absurd or missing date shows as "?" instead of breaking the page.
  const day = ms => { const n = Number(ms); return Number.isFinite(n) && n > 0 && n < 8.64e15 ? new Date(n).toISOString().slice(0, 10) : '?'; };
  const core = { STAKING, LOCKS, units, stakeRow, pickStakes, pickLocks, callArgs, day, tokensFor, trustOf, TRUST_LABEL, warnFor };
  if (typeof module !== 'undefined' && module.exports) { module.exports = core; return; }

  // ---------- page ----------
  const $ = id => document.getElementById(id);
  const A = () => window.AFP;
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ABI = window.KOINCITY_ABI;
  let K = null; // contracts, made once the wallet code has its provider
  const kc = () => {
    if (!K) {
      const provider = A().provider;
      K = { staking: new Contract({ id: STAKING, abi: ABI.staking, provider }), lock: new Contract({ id: LOCKS, abi: ABI.lock, provider }) };
      if (A().addAbi) { A().addAbi(STAKING, ABI.staking); A().addAbi(LOCKS, ABI.lock); } // so the wallet can show the call
    }
    return K;
  };
  // public nodes sometimes answer a big page with a bandwidth error: retry a few times, a little slower each time
  async function tries(fn) {
    for (let i = 0; ; i++) {
      try { return await fn(); } catch (e) { if (i >= 3) throw e; await new Promise(r => setTimeout(r, 400 * (i + 1))); }
    }
  }
  async function loadStakes(address) {
    const s = kc().staking;
    const total = Number(((await tries(() => s.functions.getTotalStakes({}))).result || {}).value || 0);
    const entries = [];
    for (let start = total; start >= 1; start -= PAGE) {
      const limit = Math.min(PAGE, start);
      let got = null;
      try { got = ((await tries(() => s.functions.getStakes({ start, limit, user: address }))).result || {}).stake_info_entry || []; } catch (e) { got = null; }
      if (got && got.length === limit) { entries.push(...got); continue; }
      for (let id = start; id > start - limit; id--) { // a short or failed page: read those pools one by one
        const one = await tries(() => s.functions.getStakes({ start: id, limit: 1, user: address }));
        entries.push(...(((one.result || {}).stake_info_entry) || []));
      }
    }
    return pickStakes(entries);
  }
  async function loadLocks(address) {
    const l = kc().lock;
    const count = Number(((await tries(() => l.functions.getMyTokenLocksCount({ value: address }))).result || {}).value || 0);
    const rows = [];
    // start is a 1-based position in this wallet's list (checked on mainnet 2026-12-04: start 5 = the 5th lock)
    for (let start = 1; start <= count; start += LOCK_PAGE) {
      const limit = Math.min(LOCK_PAGE, count - start + 1);
      rows.push(...(((await tries(() => l.functions.getMyTokenLocks({ address, start, limit, direction: 0 }))).result || {}).value || []));
    }
    return pickLocks(rows, address, Date.now());
  }

  // ---------- token trust on the page ----------
  const CODE = new Map(); // token id -> true when its code read matched known KoinCity token code
  const trustCtx = () => {
    const E = window.AFPSwapEngine, SF = window.AFPSafety;
    return {
      official: ((window.OFFICIAL_TOKENS || {}).koinos || []).map(t => t.id),
      listed: id => !!(E && typeof E.allowListed === 'function' && E.allowListed(id)),
      blocked: id => !!(SF && SF.BLOCKED && Object.prototype.hasOwnProperty.call(SF.BLOCKED, id)),
      knownCode: id => CODE.get(id) === true,
    };
  };
  const trust = id => trustOf(id, trustCtx());
  // reads a token's code record from the chain (read-only); true only when it is exactly the known KoinCity code
  async function codeKnown(id) {
    const SF = window.AFPSafety, P = A().provider;
    if (!isAddr(id) || !SF || !SF.knownCode || !P || typeof P.invokeGetContractMetadata !== 'function') return false;
    try { const r = await P.invokeGetContractMetadata(id); return !!(r && r.value && SF.knownCode(r.value.hash)); } catch (e) { return false; }
  }
  // after a load: check the code of every token that is not official or listed, then show the result
  async function checkCodes(my) {
    const ids = new Set();
    for (const r of S.stakes) { ids.add(r.stakeToken); ids.add(r.rewardToken); }
    for (const r of S.locks) ids.add(r.token);
    let changed = false;
    for (const id of ids) {
      if (!isAddr(id) || CODE.has(id) || trust(id) !== 'unchecked') continue;
      const ok = await codeKnown(id);
      if (my !== seq) return;
      CODE.set(id, ok); changed = changed || ok;
    }
    if (changed) render();
  }
  const tokLine = (label, id) => `<span class="kcAddr">${label}: ${id ? esc(id) : '(no address given)'} · ${esc(TRUST_LABEL[trust(id)])}</span>`;
  const warnLine = ids => ids.some(id => trust(id) === 'unchecked') ? '<span class="kcWarn">Not checked: this token\'s own code runs when you claim. Read the warning before you confirm.</span>' : '';

  let S = { who: null, stakes: [], locks: [], busy: false }, seq = 0;
  const fmt = (raw, dec) => { const x = units(raw, dec), [w, f = ''] = x.split('.'); return BigInt(w).toLocaleString() + (f ? '.' + f.slice(0, 6) : ''); };

  function render() {
    const note = $('kcNote'), box = $('kcList');
    if (!note || !box) return;
    const who = A() && A().wallet;
    if (!who) { note.textContent = 'Connect a wallet to see your KoinCity stakes and locks.'; box.innerHTML = ''; return; }
    if (S.who !== who || S.loading) { note.textContent = 'Reading your KoinCity stakes and locks…'; box.innerHTML = ''; return; }
    if (S.err) { note.textContent = 'Could not read KoinCity right now. Try again in a minute.'; box.innerHTML = '<button class="btn" type="button" data-kc="reload">Try again</button>'; return; }
    if (!S.stakes.length && !S.locks.length) { note.textContent = 'This wallet has no KoinCity stakes or locks.'; box.innerHTML = ''; return; }
    note.textContent = '';
    const off = S.busy ? ' disabled' : '';
    // a blocked token never gets a button; the pool name and lock note are the creator's words, shown as such
    const can = (kind, r) => !tokensFor(kind, r).some(id => trust(id) === 'blocked');
    const stakes = S.stakes.map((r, i) => `<div class="kcRow">
      <div class="kcWhat"><b>KoinCity pool ${r.id}</b>${r.title ? `<span class="kcNote">Name set by its creator: “${esc(r.title)}”</span>` : ''}${r.staked !== '0' ? `<span>Staked: ${esc(fmt(r.staked, r.stakeDec))} ${esc(r.stakeSym)}</span>` : ''}<span>Rewards: ${esc(fmt(r.rewards, r.rewardDec))} ${esc(r.rewardSym)}</span>${tokLine('Staked token', r.stakeToken)}${tokLine('Rewards token', r.rewardToken)}<span class="kcAddr">Made by: ${r.creator ? esc(r.creator) : '?'}</span>${warnLine(tokensFor('unstake', r))}</div>
      <div class="kcBtns">${r.rewards !== '0' && can('claim', r) ? `<button class="btn primary" type="button" data-kc="claim" data-i="${i}"${off}>Claim</button>` : ''}${r.staked !== '0' && can('unstake', r) ? `<button class="btn" type="button" data-kc="unstake" data-i="${i}"${off}>Unstake</button>` : ''}</div>
    </div>`).join('');
    const locks = S.locks.map((r, i) => `<div class="kcRow">
      <div class="kcWhat"><b>Token lock ${r.id}</b><span>Locked: ${esc(fmt(r.amount, r.dec))} ${esc(r.sym)}</span><span>${r.ready ? 'Ready to claim' : 'Unlocks ' + esc(day(r.end))}</span>${tokLine('Token', r.token)}<span class="kcAddr">Made by: ${r.creator ? esc(r.creator) : '?'}</span>${r.what ? `<span class="kcNote">Note from its creator (not from A Few Pools): “${esc(r.what)}”</span>` : ''}${warnLine([r.token])}</div>
      <div class="kcBtns">${r.ready && can('release', r) ? `<button class="btn primary" type="button" data-kc="release" data-i="${i}"${off}>Claim</button>` : ''}</div>
    </div>`).join('');
    box.innerHTML = (stakes ? `<h3>Stakes</h3>${stakes}` : '') + (locks ? `<h3>Locks</h3>${locks}` : '');
  }

  async function load() {
    const who = A() && A().wallet, my = ++seq;
    S = { who, stakes: [], locks: [], busy: S.busy, loading: !!who };
    render();
    if (!who) return;
    try {
      const [stakes, locks] = await Promise.all([loadStakes(who), loadLocks(who)]);
      if (my !== seq) return;
      Object.assign(S, { stakes, locks, loading: false, err: false });
      checkCodes(my).catch(e => console.warn('koincity', e));
    } catch (e) {
      console.warn('koincity', e);
      if (my !== seq) return;
      Object.assign(S, { loading: false, err: true });
    }
    try { render(); } catch (e) { console.warn('koincity', e); S.err = true; render(); }
  }

  async function act(kind, row) {
    const who = A().wallet;
    const c = callArgs(kind, row, who);
    const ids = tokensFor(kind, row);
    const before = new Map(ids.map(id => [id, trust(id)]));
    if ([...before.values()].includes('blocked')) throw new Error('This token is on our blocked list. Nothing was sent.');
    const pool = 'KoinCity pool ' + row.id;
    const lines = kind === 'claim'
      ? { title: 'Claim rewards', rows: [['Pool', pool], ['You get', fmt(row.rewards, row.rewardDec) + ' ' + row.rewardSym], ['Rewards token', (row.rewardToken || '?') + ' (' + TRUST_LABEL[before.get(row.rewardToken)] + ')'], ['Pool made by', row.creator || '?'], ['To', A().short(who)]] }
      : kind === 'unstake'
        ? { title: 'Unstake everything', rows: [['Pool', pool], ['You get back', fmt(row.staked, row.stakeDec) + ' ' + row.stakeSym], ['Staked token', (row.stakeToken || '?') + ' (' + TRUST_LABEL[before.get(row.stakeToken)] + ')'], ['Rewards token', (row.rewardToken || '?') + ' (' + TRUST_LABEL[before.get(row.rewardToken)] + ')'], ['Pool made by', row.creator || '?'], ['To', A().short(who)]], warn: row.ended ? '' : 'This pool is still paying rewards. Once you unstake, you stop receiving them.' }
        : { title: 'Claim locked tokens', rows: [['Lock', 'Token lock ' + row.id], ['You get', fmt(row.amount, row.dec) + ' ' + row.sym], ['Token', (row.token || '?') + ' (' + TRUST_LABEL[before.get(row.token)] + ')'], ['Lock made by', row.creator || '?'], ['To', A().short(who)]] };
    const warns = ids.filter(id => before.get(id) === 'unchecked').map(warnFor);
    const warn = [...warns, lines.warn].filter(Boolean).join(' ');
    const ok = await A().review({ title: lines.title, warn, intro: 'This calls KoinCity\'s own contract. The tokens go back to your connected wallet. It uses a little mana, which recharges.', rows: lines.rows });
    if (!ok) return;
    if (A().wallet !== who) throw new Error('You switched wallets while the review box was open. Nothing was sent. Check the list and try again.');
    // checked at the last moment: a token trusted only for its code is read again now, so a code swap during the
    // review is caught before the wallet opens (this narrows the gap; a swap while the wallet popup is open can't be seen)
    for (const id of ids) {
      if (before.get(id) !== 'code') continue;
      if (!(await codeKnown(id))) { CODE.set(id, false); render(); throw new Error('The code of token ' + id + ' changed while the review box was open, so nothing was sent. Read the warning on the list before you try again.'); }
    }
    const k = c.contract === STAKING ? kc().staking : kc().lock;
    const { operation } = await k.functions[c.method](c.args, { onlyOperation: true });
    S.busy = true; render();
    try {
      await A().send([operation], 'KoinCity: ' + lines.title);
    } catch (e) {
      if (/revert/i.test(String(e && e.message))) throw new Error('KoinCity\'s contract refused this, so nothing moved. Only a little mana was used, and it recharges.');
      throw e;
    } finally { S.busy = false; render(); }
    await load();
  }

  document.addEventListener('DOMContentLoaded', () => {
    if (!$('koincity') || window.AFP_VIEW !== 'koincity' || !ABI || !A()) return;
    $('koincity').addEventListener('click', ev => {
      const b = ev.target.closest('button[data-kc]'); if (!b || b.disabled) return;
      if (b.dataset.kc === 'reload') { load(); return; }
      const row = (b.dataset.kc === 'release' ? S.locks : S.stakes)[Number(b.dataset.i)];
      if (row) A().guarded(() => act(b.dataset.kc, row))();
    });
    window.addEventListener('afp:wallet', () => { if ((A().wallet || null) !== S.who) load(); });
    load();
  });
})();
