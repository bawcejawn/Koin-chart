// A Few Pools trading bot.
// - Buys VHP in the KoinDX pool when it beats burning by >= minEdgePct, at the size that gives the most extra VHP,
//   always keeping reserveKoin in the wallet, then sends all VHP to the producer address.
// - Runs loss-proof loop trades (one transaction, minimum return >= amount in).
// - "paper" mode reads the real chain and records what it would do, without signing anything.
const fs = require('fs');
const path = require('path');
const { makeChain, loadSigner, ADDR, LoopCore, isOwn, ownParts, TRANSPORT } = require('./chain');
const { Serializer, utils } = require('koilib');
// Step 2: loops may also start from these (profit stays in that token, building balances for liquidity adds).
// vUSDT and vUSDC count 1:1 as one token for closing a loop (both 8 decimals), only while their KoinDX prices stay
// inside loops.pegBandPct (pegEquiv).
const VETH = '1Tf1QKv3gVYLjq34yURSHw5ErTYbFjqTG', VUSDT = '12VoHz41a4HtfiyhTWbg9RXqGMRbYk6pXh', VUSDC = '1N8iYrYEJdCVK1rhbqv3qZUzHcpoeKmFnj';
// Code scan (Carl, 2026-12-04: "use all the Koincity tokens in the loops ... any new token should also get a code
// scan before being brought into our loops"). A token on no list may join the loops only if its code is byte-for-byte
// one we checked: KNOWN_CODE holds the sha256 of the KoinCity token template that UP (official), RLE and 17
// KoinDX-listed tokens run (the site's js/token-safety.js holds the same hash). RLE's code was read on chain 2026-12-04: exactly this hash. Each such token's code is read before it first
// joins (and again every CODE_RECHECK_MS at scans), and read again right before every loop trade that uses it:
// unreadable or changed code means it is left out (fail closed). loops.codeTokens: false turns this off.
const RLE = '1Ee4FLRyLWEhmhGZzwiRe82yXtJmq5J7yJ';
// the live pool and Baskets contracts (js/pools-config.js CFG.contract and CFG.baskets; a test checks they match).
// Used only by the read-only upgrade watch when config.json has no pool address (AB-047)
const LIVE_POOL = '17JXKTCKbhAemkUnU7414frEXBj2X6DebR', LIVE_BASKETS = '175Wqv9SybhhC4j27wRYqFGRHmQ3k153Ch';
const KNOWN_CODE = Object.freeze(['ad3776a10baeca82b244292daef4217fc09071e1faa920838f1d979c9ea223dc']);
const CODE_RECHECK_MS = 30 * 60e3, CODE_SCAN_MAX = 120;
const SYMS = { [VETH]: 'vETH', [VUSDT]: 'vUSDT', [VUSDC]: 'vUSDC', '17t977jJZ7DYKPQsjqtStbpvmde1DditXW': 'UP', [RLE]: 'RLE', koin: 'KOIN', vhp: 'VHP' };
// names learned from the KoinDX token list / pairs API (only plain short symbols are kept: they go into the log)
const LEARNED = new Map();
// a different token calling itself KOIN, VHP, vUSDC... is refused, so a log line never passes it off as the real one
const BUILTIN = new Set(Object.values(SYMS).map(x => x.toLowerCase()));
const learnSym = (id, sym) => { if (id && typeof sym === 'string' && /^[A-Za-z0-9.$_-]{1,12}$/.test(sym) && !SYMS[id] && !BUILTIN.has(sym.toLowerCase())) LEARNED.set(id, sym); };
const symOf = t => SYMS[t] || LEARNED.get(t) || String(t).slice(0, 6) + '…';
// log amounts: 4 decimals, or 8 when small, so a tiny loop profit never shows as +0.0000
const amt = v => (v !== 0 && Math.abs(v) < 0.01 ? v.toFixed(8) : v.toFixed(4));
const LOOP_TX_MANA_KOIN = 20; // mana ceiling (rc_limit) for one loop or buy; measured use is 4-9
const BIG_TX_MANA = 5000000000n; // 50 KOIN ceiling for fee claims / conversions / liquidity adds (loops and buys use 20)
const MANA_SHORT = /insufficient pending account resources/i;
const { Notifier, dailyReport, monthlyReport } = require('./notify');
const { RemotePause } = require('./guard');

const E8 = 100000000n;
const toK = raw => Number(raw) / 1e8;
const fromK = x => BigInt(Math.floor(x * 1e8));
const nowIso = () => new Date().toISOString();

// Carl 2026-12-05: make the bot window easier to read. Each window line starts with a plain local time
// ("Sat, Dec 5, 12:29 AM") and every loop or VHP buy gets its own tag: green LOOP, purple VHP BUY.
// Only the window changes; data/bot.log keeps the exact UTC time for reports and troubleshooting.
// Carl picked mockup A: one line per trade, a coloured tag, then the route, the amounts and the gain.
const C = { loop: '\x1b[30;102m', vhp: '\x1b[97;45m', gain: '\x1b[92m', vgain: '\x1b[95m', dim: '\x1b[90m', off: '\x1b[0m' };
// LOOP KOIN>vUSDT>KOIN [koindx+afp]: 10.0000 -> 10.0100 (+0.0100 KOIN){ tx }
const LOOP_RE = /^LOOP (\S+) (\[[^\]]*\]): (\S+) -> (\S+) \(\+(.+?)\)( \{.*\})?$/;
// BUY VHP: 42.8754 KOIN -> 44.0123 VHP (+1.1369 vs burning, edge 2.65%){ tx }
const VHP_RE = /^BUY VHP: (\S+) KOIN -> (\S+) VHP \(\+(\S+) vs burning(?:, ([^)]*))?\)( \{.*\})?$/;
// quiet lines (nothing traded) are grey, so trades stand out
const QUIET_RE = /^(watching: |SENT |\(paper\) would send |summary )/;
function localTime(now = new Date(), tz) {
  const o = { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' };
  try { return new Intl.DateTimeFormat('en-US', { ...o, timeZone: tz || undefined }).format(now); }
  catch (e) { return new Intl.DateTimeFormat('en-US', o).format(now); }
}
function consoleLine(msg, { live = false, tz, color = false, now = new Date() } = {}) {
  const paint = (code, s) => (color ? code + s + C.off : s);
  const head = `${localTime(now, tz)}  ${live ? 'LIVE ' : 'PAPER'}  `;
  const text = String(msg);
  let m = text.match(LOOP_RE);
  if (m) {
    const route = m[1].split('>').join(' > ');
    // the venues and the tx id stay on the line, in grey at the end (nothing is lost; bot.log has the full line too)
    return head + (color ? `${C.loop} LOOP ${C.off}` : '[LOOP]') + ` ${route}   ${m[3]} -> ${m[4]}   ${paint(C.gain, '+' + m[5])}   ${paint(C.dim, m[2] + (m[6] || ''))}`;
  }
  m = text.match(VHP_RE);
  if (m) return head + (color ? `${C.vhp} VHP BUY ${C.off}` : '[VHP BUY]') + ` ${m[1]} KOIN -> ${m[2]} VHP   ${paint(C.vgain, `+${m[3]} VHP vs burning`)}${m[4] || m[5] ? '   ' + paint(C.dim, [m[4], (m[5] || '').trim()].filter(Boolean).join(' ')) : ''}`;
  return QUIET_RE.test(text) ? paint(C.dim, head + text) : head + text;
}
// colours only in a real window (not when the output goes to a file), and never with NO_COLOR set
const useColor = () => !!(process.stdout && process.stdout.isTTY) && !process.env.NO_COLOR;

class Bot {
  constructor(cfg, opts = {}) {
    this.cfg = cfg;
    this.chain = opts.chain || makeChain(cfg.rpc, cfg.verifyRpc || []);
    this.live = cfg.mode === 'live';
    this.dataDir = opts.dataDir || path.join(__dirname, '..', 'data');
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.signer = this.live ? (opts.signer || loadSigner(opts.wif || readKey(cfg))) : null;
    this.address = this.live ? this.signer.getAddress() : 'PAPER';
    this.paper = { koin: fromK(cfg.paper.startKoin), vhp: 0n, sentVhp: 0n, tokens: Object.fromEntries(Object.entries(cfg.paper.startTokens || {}).map(([t, v]) => [t, fromK(v)])) };
    this.shadow = new Map(); // paper mode: pool -> {realA, realB, simA, simB}
    this.lastHeight = 0;
    this.lastLoopScan = 0;
    this.busy = false;
    this.lowWarned = 0;
    this.notifier = opts.notifier || new Notifier(cfg, (m) => this.log(m), this.dataDir);
    this.stopFile = opts.stopFile || path.join(__dirname, '..', 'STOP');
    this.remotePause = opts.remotePause || (cfg.remotePause === false ? null : new RemotePause((cfg.github && cfg.github.repo) || 'bawcejawn/A-Few-Pools', this.notifier.token));
    this.stats = { buys: 0, koinSpent: 0n, vhpGot: 0n, loops: 0, loopProfit: 0n, skipped: 0, skipWhy: {}, errors: 0, startedAt: nowIso() };
    if (!this.live) this.loadPaperState();
  }

  log(msg, extra) {
    const tail = extra ? ' ' + JSON.stringify(extra) : '';
    const line = `[${nowIso()}] ${this.live ? 'LIVE ' : 'PAPER'} ${msg}${tail}`;
    // the window gets an easy-to-read local time and a coloured LOOP / VHP BUY tag; bot.log keeps the exact UTC line
    console.log(consoleLine(msg + tail, { live: this.live, tz: this.cfg.timeZone, color: useColor() }));
    fs.appendFileSync(path.join(this.dataDir, 'bot.log'), line + '\n');
  }
  // same message at most once per `everyMs` (keeps the log readable when nothing changes)
  logEvery(key, everyMs, msg, extra) {
    this.quiet = this.quiet || new Map();
    const last = this.quiet.get(key) || 0;
    if (Date.now() - last < everyMs) return;
    this.quiet.set(key, Date.now());
    this.log(msg, extra);
  }
  record(entry) {
    fs.appendFileSync(path.join(this.dataDir, 'ledger.jsonl'), JSON.stringify({ t: nowIso(), mode: this.cfg.mode, ...entry }, (k, v) => (typeof v === 'bigint' ? v.toString() : v)) + '\n');
  }

  // ---- reserves, with paper-mode shadowing so a pretend trade "moves" the pool until a real trade does ----
  async reserves(pair) {
    return this.shadowOf(pair, await this.chain.reserves(pair));
  }
  // paper mode: the pool as it would be after our pretend trades
  shadowOf(pair, real) {
    const s = this.shadow.get(pair);
    if (!s) return real;
    if (s.realA === real.a && s.realB === real.b) return { a: s.simA, b: s.simB };
    // Someone else traded the real pool. Our pretend trade would still be in it, so apply their
    // change on top of our shadow instead of forgetting it (otherwise paper re-buys the same edge).
    const a = s.simA + (real.a - s.realA), b = s.simB + (real.b - s.realB);
    const next = { realA: real.a, realB: real.b, simA: a > 1n ? a : 1n, simB: b > 1n ? b : 1n };
    this.shadow.set(pair, next);
    return { a: next.simA, b: next.simB };
  }
  shadowTrade(pair, realBefore, simAfter) {
    if (this.live) return;
    this.shadow.set(pair, { realA: realBefore.a, realB: realBefore.b, simA: simAfter.a, simB: simAfter.b });
  }

  // ---- wallet ----
  async wallet() {
    if (!this.live) return { koin: this.paper.koin, vhp: this.paper.vhp, mana: this.paper.koin };
    const [koin, vhp, mana] = await Promise.all([
      this.chain.balance('koin', this.address), this.chain.balance('vhp', this.address), this.chain.mana(this.address),
    ]);
    return { koin, vhp, mana };
  }
  // KOIN the bot may spend now: keep the reserve, and KOIN can only move with its mana (minus ~2 KOIN for the tx itself)
  spendable(w) {
    const reserve = fromK(this.cfg.reserveKoin);
    const byBalance = w.koin - reserve;
    // keep enough mana for the next transactions after this one: the VHP transfer and at least one loop's fee
    // (a VHP buy that used it all left the bot at ~1 mana, so even UP loops, which move no KOIN, had to wait hours)
    // (+10: this transaction's own fee, ~4-5, and the follow-up VHP send, so a loop's 20 still fits afterwards)
    const byMana = w.mana - fromK(this.cfg.manaReserveKoin ?? 5) - fromK(LOOP_TX_MANA_KOIN + 10);
    const s = byBalance < byMana ? byBalance : byMana;
    return s > 0n ? s : 0n;
  }

  // Mana held back for VHP buys (cfg.vhpManaReserveKoin). Loops, fee claims and reinvesting only use mana
  // above it; VHP buys can use all of it. Mana refills by itself (~1/5 of the bot's KOIN per day).
  // Only as much as a VHP buy could actually spend: with no KOIN above the reserve there is nothing to keep mana for
  vhpManaReserve(w) {
    const r = fromK(this.cfg.vhpManaReserveKoin ?? 0);
    if (!w) return r;
    // a VHP buy can only spend KOIN above the reserve AND what it leaves for loops (bankroll, float while loops
    // pay, loopManaKoin): the same vhpKeep() vhpPlan uses, at the last VHP gap seen (none yet: a small gap)
    const canBuy = w.koin - fromK(this.cfg.reserveKoin) - this.vhpKeep(this.lastEdge ?? 0);
    return canBuy <= 0n ? 0n : canBuy < r ? canBuy : r;
  }
  // what a loop may spend: like spendable(), but never dipping into the VHP reserve
  loopSpendable(w) {
    const s = this.spendable(w);
    const room = w.mana - this.vhpManaReserve(w) - fromK(this.cfg.manaReserveKoin ?? 5) - fromK(LOOP_TX_MANA_KOIN); // 20 = one loop's own mana ceiling (rc_limit)
    const cap = room < s ? room : s;
    return cap > 0n ? cap : 0n;
  }
  // true when mana is down at the VHP reserve: loops and fee work wait for it to refill
  manaHeld(w, what) {
    const r = this.vhpManaReserve(w);
    if (r <= 0n || w.mana - r > fromK(15)) { this.manaPaused = false; return false; }
    if (!this.manaPaused) this.log(`${what} paused: mana ${toK(w.mana).toFixed(0)} is at the ${toK(r).toFixed(0)} kept for VHP buys. It refills by itself (about ${(toK(w.koin) / 5 / 24).toFixed(0)}/hour); loops resume above ${(toK(r) + 15).toFixed(0)}.`);
    this.manaPaused = true;
    return true;
  }

  // Cross-check the pools we are about to trade against the other nodes. A bad read can never lose money
  // (every trade carries an on-chain minimum return), but this stops us even trying on a wrong price.
  async verified(pairs, reals, what) {
    const v = await this.chain.verify(pairs, reals, this.cfg.verifyNeed || 1);
    if (v.ok) return true;
    this.skip('nodesDisagree');
    this.record({ kind: 'verify-fail', what, sources: v.sources, bad: v.bad });
    this.logEvery('verify:' + what, 300e3, `SKIP ${what}: nodes disagree on pool reserves (${v.bad.length} mismatches, ${v.sources} sources)`);
    return false;
  }

  // count one skip, by reason, so the summary says WHY (skipped is the total, kept for old readers):
  //  vhpNoKoin  VHP is under burn but the bot has no KOIN free above the reserve and the loop bankroll/float
  //  vhpNoMana  VHP is under burn and there is KOIN, but not the mana to move it (mana refills by itself)
  //  nodesDisagree  the nodes gave different pool reserves, so the trade was not tried
  skip(why) {
    this.stats.skipped++;
    const w = this.stats.skipWhy || (this.stats.skipWhy = {});
    w[why] = (w[why] || 0) + 1;
  }

  // Permission for `spender` (KoinDX router or our pool) to move exactly `value` of `token` to `to` in this transaction.
  // With the Bot Guard on: a one-time guard allowance (nothing else can move the bot's tokens).
  // Without it: an exact-amount approve on the token.
  async spendOp(token, spender, to, value) {
    // KOIN asks the bot's Bot Guard, which takes a one-shot allowance. Other tokens (vUSDC, vETH, vUSDT...)
    // check their own approve list first and refuse a contract caller otherwise ("from has not authorized
    // transfer"), so for them it's an exact-amount approve to the one contract, inside the same transaction:
    // the swap uses all of it, and if anything fails the approve is undone with the rest.
    const isKoin = token === 'koin' || token === ADDR.KOIN;
    if (this.guardOn && isKoin) return this.chain.guardAllowanceOp(this.address, token, spender, to, value);
    return this.chain.approveOp(token, this.address, value, spender);
  }

  // how much of `token` is worth `koinAmount` KOIN (KoinDX prices); used so a UP loop needs the same real profit as a KOIN loop
  async inToken(token, koinAmount) {
    try {
      const book = await priceBook();
      const pk = book.get(ADDR.KOIN), pt = book.get(token);
      if (!pk || !pt) return koinAmount * 1000000n; // unknown price: effectively never
      return BigInt(Math.ceil(Number(koinAmount) * pk / pt));
    } catch (e) { return koinAmount * 1000000n; }
  }

  async tokenBalance(token) {
    if (!this.live) return (this.paper.tokens || {})[token] || 0n;
    return this.chain.balance(token, this.address);
  }

  unlistedAllowed() {
    return !!(this.cfg.loops.includeUnlisted && (!this.live || this.guardOn));
  }

  // ONE pause check for everything the bot signs: the STOP file, "paused": true in config, or the remote pause.
  async isPaused() {
    if (this.stopped()) return true;
    if (this.remotePause && await this.remotePause.check()) {
      this.logEvery('remote-pause:' + this.remotePause.reason, 600e3, `PAUSED remotely: ${this.remotePause.reason}. To resume, set "paused": false in pause.json on the bot-control branch (on github.com).`);
      return true;
    }
    return false;
  }
  // every transaction the bot signs goes through here, so a pause stops all of them (checked again at send time)
  async sign(ops, rcLimit) {
    if (await this.isPaused()) throw new Error('paused: nothing was signed');
    return rcLimit === undefined ? this.chain.send(this.signer, ops) : this.chain.send(this.signer, ops, rcLimit);
  }

  stopped() {
    if (this.cfg.paused || fs.existsSync(this.stopFile)) {
      this.logEvery('stopped', 600e3, `STOPPED: ${this.cfg.paused ? '"paused": true in config' : 'STOP file present'} - not trading. Delete the STOP file (or run resume-bot.bat) to resume.`);
      return true;
    }
    return false;
  }

  // does this token run exactly code we checked (KNOWN_CODE), read from the chain right now? Any error: no.
  async codeOkNow(id) {
    if ((this.cfg.loops || {}).codeTokens === false || !this.chain || typeof this.chain.codeHash !== 'function') return false;
    if (this.live && !this.guardOn) return false;
    try { return KNOWN_CODE.includes(await this.chain.codeHash(id)); } catch (e) { return false; }
  }
  // the code scan, at each loop scan: every token in a usable pool that is not otherwise known (listed, your own
  // pools' tokens, allowTokens) is read before it can join; a passed token is read again every CODE_RECHECK_MS.
  // A failed read is retried at the next scan. Returns the tokens that may join now.
  // Live, only with the Bot Guard on: the token's own code runs inside the bot's signed transaction, and its admin could
  // upload new code between our last read and the block; the Guard stops any contract but the router and our pool
  // from moving the bot's funds (the same rule as loops.includeUnlisted).
  async codeTokensOk(koindx, isKnown) {
    const ok = new Set();
    if ((this.cfg.loops || {}).codeTokens === false) return ok;
    if (this.live && !this.guardOn) { this.logEvery('codeguard', 3600e3, 'code scan: KoinCity-template tokens stay out of live loops until the Bot Guard is on'); return ok; }
    const seen = this.codeSeen = this.codeSeen || new Map(); // id -> { ok, at }
    const minUsd = (this.cfg.loops || {}).minPoolUsd ?? 0;
    const ids = [...new Set((koindx || []).filter(p => !(p.usd < minUsd)).flatMap(p => [p.t0, p.t1]))].filter(id => id && !isKnown(id));
    const due = ids.filter(id => { const s = seen.get(id); return !s || Date.now() - s.at >= CODE_RECHECK_MS; }).slice(0, CODE_SCAN_MAX);
    const joined = [];
    for (let i = 0; i < due.length; i += 4) {
      await Promise.all(due.slice(i, i + 4).map(async id => {
        let good = false, read = true;
        try { good = KNOWN_CODE.includes(await this.chain.codeHash(id)); } catch (e) { read = false; }
        const was = seen.get(id);
        // a failed read is tried again in 5 minutes (not every scan, so a struggling node isn't flooded)
        seen.set(id, read ? { ok: good, at: Date.now() } : { ok: false, at: Date.now() - CODE_RECHECK_MS + 5 * 60e3 });
        if (good && !(was && was.ok)) joined.push(id);
        if (!good && was && was.ok) this.log(`code scan: ${symOf(id)} (${id}) ${read ? 'no longer runs the checked code' : 'could not be read'}; left out of loops`);
      }));
    }
    // one line for all the tokens that joined (at start: every template token at once), not one line each
    if (joined.length) {
      const names = joined.map(symOf), shown = names.slice(0, 8).join(', ');
      this.log(`code scan: ${joined.length} token${joined.length > 1 ? 's' : ''} run${joined.length > 1 ? '' : 's'} the checked token template and may join loops (${shown}${names.length > 8 ? ` and ${names.length - 8} more` : ''})`);
    }
    for (const id of ids) { const s = seen.get(id); if (s && s.ok) ok.add(id); }
    return ok;
  }
  loopStarts() {
    const c = this.cfg.loops;
    return [...new Set([...(c.starts || ['koin']), ...(c.alsoStart ?? [VETH, VUSDT, VUSDC])])];
  }
  loopEquiv() {
    const m = new Map();
    (this.cfg.loops.pegged ?? [[VUSDT, VUSDC]]).forEach((g, i) => g.forEach(t => m.set(t, i)));
    return m;
  }
  // The 1:1 groups that hold right now: a group counts only while KoinDX's own prices for all its tokens are known
  // and within loops.pegBandPct (default 10%, Carl's choice 2026-12-03: loops keep closing gaps in a normal depeg and stop only when one coin falls far enough that its bridge may be broken) of each other. If one stablecoin loses its peg (or a price is missing),
  // loops must end in the token they started from, so the bot never keeps buying the weaker one as if it were equal.
  pegEquiv(pairs) {
    const band = Number(this.cfg.loops.pegBandPct ?? PEG_BAND_PCT) / 100;
    const best = new Map();
    for (const p of pairs || []) for (const [id, r] of [[p.t0, p.r0], [p.t1, p.r1]]) {
      if (!(r > 0) || !(p.usd > 0)) continue;
      const cur = best.get(id);
      if (!cur || p.usd > cur.usd) best.set(id, { usd: p.usd, price: p.usd / 2 / r });
    }
    const all = this.loopEquiv(), m = new Map(), broken = [];
    const groups = new Map(); for (const [t, i] of all) groups.set(i, [...(groups.get(i) || []), t]);
    for (const [i, g] of groups) {
      const ps = g.map(t => (best.get(t) || {}).price);
      const ok = Number.isFinite(band) && band >= 0 && ps.every(x => x > 0) && Math.max(...ps) / Math.min(...ps) - 1 <= band;
      if (ok) g.forEach(t => m.set(t, i)); else broken.push(g.map(symOf).join('/') + (ps.every(x => x > 0) ? ` ${((Math.max(...ps) / Math.min(...ps) - 1) * 100).toFixed(2)}% apart` : ' (no price)'));
    }
    if (broken.length) this.logEvery('peg-broken', 3600e3, `peg check: ${broken.join(', ')} is outside the ${(band * 100).toFixed(2)}% band on KoinDX; those loops must end in the token they start from`);
    return m;
  }
  static pegHolds(equiv, l) { return !l.end || l.end === l.start || (equiv && equiv.has(l.start) && equiv.get(l.start) === equiv.get(l.end)); }
  // a token amount's worth in KOIN (raw units), from the price book; 0 if unknown
  async koinValue(token, amt) {
    if (token === 'koin') return amt;
    try { const b = await priceBook(); const pk = b.get(ADDR.KOIN), pt = b.get(token); return pk && pt ? BigInt(Math.floor(Number(amt) * pt / pk)) : 0n; } catch (e) { return 0n; }
  }

  // ---- strategy 1: buy VHP below burn ----
  async vhpCheck() { const p = await this.vhpPlan(); if (p) await this.vhpBuy(p); }

  // the best VHP buy right now, without trading: { amountIn, out, gain (extra VHP vs burning), ... } or null
  async vhpPlan() {
    const c = this.cfg.vhp;
    if (!c.enabled) return null;
    const real = await this.chain.reserves(ADDR.VHP_PAIR);
    const r = await this.reserves(ADDR.VHP_PAIR); // a = VHP, b = KOIN
    const edgePct = (Number(r.a) * 0.9975 / Number(r.b) - 1) * 100;
    this.lastEdge = edgePct;
    this.vhpEdgeRearm(edgePct);
    if (edgePct < c.minEdgePct) return null;
    const w = await this.wallet();
    const float = this.loopFloat(edgePct);
    const keep = this.vhpKeep(edgePct);
    const capAll = this.spendable(w);
    const cap = capAll > keep ? capAll - keep : 0n;
    const hop = [{ rin: r.b, rout: r.a }];
    let best = LoopCore.bestSize(hop, r.b);
    // vhp.stopEdgePct (0 = off, buy all the way down to the 1:1 burn as before): buy only down to this gap, so
    // each KOIN goes in at a better price, and the rest of the gap is left for the next opening (it often grows
    // back as people keep selling). The trigger is still vhp.minEdgePct.
    const stop = this.vhpStopFor(w);
    this.lastStop = stop; // shown on the watching line (it changes when the bot is flush)
    if (stop > 0 && best.amountIn > 0n) best = { ...best, amountIn: Bot.vhpStopSize(hop, r, best.amountIn, stop) };
    // the gap is at or just above the stop: nothing worth buying yet (this is waiting by choice, not a lack of KOIN)
    if (stop > 0 && best.amountIn < fromK(c.minTradeKoin)) return null;
    const amountIn = best.amountIn < cap ? best.amountIn : cap;
    const extra = best.amountIn > cap ? (LoopCore.simulate(hop, best.amountIn) - best.amountIn) - (LoopCore.simulate(hop, cap) - cap) : 0n;
    // a gap at the alert level that the bot can't fill: one email (vhpEdgeAlert), which also carries the top-up
    // numbers, so the separate top-up email below stays for smaller gaps only (never two emails for one gap)
    const edgeAlertOn = this.vhpEdgeAlert(edgePct, best, cap, extra);
    // only email about a shortfall when topping up would actually be worth it
    if (this.live && !edgeAlertOn && !this.vhpAlertRecent() && best.amountIn > cap + E8 && extra >= fromK(c.alertExtraVhp ?? 10)) {
      const short = best.amountIn - cap;
      // the email is a public GitHub issue: no gap, buy size or extra VHP in it (Carl 2026-12-04); the window has them
      this.logEvery('vhp-topup', 2 * 3600e3, `VHP top-up email: best buy ${toK(best.amountIn).toFixed(2)} KOIN at +${edgePct.toFixed(2)}%, bot can spend ${toK(cap).toFixed(2)}, short ${toK(short).toFixed(2)} KOIN (+${toK(extra).toFixed(2)} VHP)`);
      this.notifier.send('alert', 'shortfall', `Bot needs ${Math.ceil(toK(short)).toLocaleString('en-US')} more KOIN for a VHP buy`,
        Bot.publicTopUpBody(this.address, 'a VHP buy', short) + `, or take it yourself: https://afewpools.com/vhp.html#buy`, 2 * 3600e3).catch(() => {});
    }
    // Buy down to the best size: the pool's own price after the buy ends just above the 1:1 burn, so every
    // bit of extra VHP is taken. Skip only dust (gain smaller than minGainVhp).
    const gain = amountIn > 0n ? LoopCore.simulate(hop, amountIn) - amountIn : 0n;
    if (amountIn >= fromK(c.minTradeKoin) && gain < fromK(c.minGainVhp ?? 0.5)) return null;
    if (amountIn < fromK(c.minTradeKoin)) {
      // which limit bit (only the count and the log, never the trade): spendable() takes the smaller of KOIN above
      // the reserve and usable mana, then the loop money (keep) comes off. No KOIN left after keep: a KOIN limit,
      // however much mana there is; otherwise mana is the limit when it is the smaller one.
      const byKoin = w.koin - fromK(this.cfg.reserveKoin);
      const byMana = w.mana - fromK(this.cfg.manaReserveKoin ?? 5) - fromK(LOOP_TX_MANA_KOIN + 10);
      const noMana = byKoin - keep > 0n && byMana < byKoin;
      this.skip(noMana ? 'vhpNoMana' : 'vhpNoKoin');
      if (!this.live && this.cfg.paper.autoRefill) {
        // paper test: pretend the owner topped the bot up, so a 2-day test measures every opportunity
        const target = fromK(this.cfg.paper.startKoin);
        const added = target - this.paper.koin;
        this.paper.koin = target;
        this.stats.refills = (this.stats.refills || 0) + 1;
        this.stats.refilledKoin = (this.stats.refilledKoin || 0n) + added;
        this.record({ kind: 'paper-refill', koinAdded: toK(added), edgePct: +edgePct.toFixed(3) });
        this.log(`(paper) top-up needed: refilled ${toK(added).toFixed(2)} KOIN back to ${this.cfg.paper.startKoin} (refill #${this.stats.refills})`);
        return null;
      }
      this.logEvery('topup', 600e3, `VHP edge ${edgePct.toFixed(2)}% but only ${toK(cap).toFixed(2)} KOIN spendable (reserve ${this.cfg.reserveKoin} KOIN${float > 0n ? ` + ${toK(float).toFixed(0)} kept for loops` : ''}${noMana ? `; limit is mana: ${toK(byMana > 0n ? byMana : 0n).toFixed(0)} usable of ${toK(w.mana).toFixed(0)} mana, it refills by itself` : ''}). Top up the bot.`);
      return null;
    }
    const out = LoopCore.simulate(hop, amountIn);
    if (out <= amountIn) return null;
    return { c, r, real, w, edgePct, amountIn, out, gain: out - amountIn };
  }

  // the gap a VHP buy stops at (vhp.stopEdgePct; 0 = all the way to 1:1). When the bot is flush, KOIN is not
  // scarce, so it buys deeper: mana above vhp.richManaPct % of the KOIN balance AND KOIN above vhp.richKoin ->
  // vhp.richStopEdgePct (Carl, 2026-12-02: mana over 70% and KOIN over 20,000 -> down to 0.001%). Unset = off.
  vhpStopFor(w) {
    const c = this.cfg.vhp || {};
    const stop = +(c.stopEdgePct || 0);
    const rich = c.richStopEdgePct;
    if (rich == null || rich === '' || !(+rich >= 0) || !w || !(w.koin > 0n)) return stop;
    const manaPct = Number(w.mana * 1000000n / w.koin) / 10000;
    const rk = +(c.richKoin ?? 20000), rm = +(c.richManaPct ?? 70);
    if (!Number.isFinite(rk) || rk < 0 || !Number.isFinite(rm)) return stop; // a typo in config.json never stalls the bot
    if (manaPct > rm && w.koin > fromK(rk)) return +rich;
    return stop;
  }

  // the biggest buy (up to `max`) that leaves the pool's VHP price at least `stopPct`% under burn (r.a VHP, r.b KOIN)
  static vhpStopSize(hop, r, max, stopPct) {
    const edgeAfter = m => (Number(r.a - LoopCore.simulate(hop, m)) * 0.9975 / Number(r.b + m) - 1) * 100;
    if (edgeAfter(max) >= stopPct) return max;
    let lo = 0n, hi = max; // edgeAfter falls as the buy grows: find the last size still at or above stopPct
    while (hi - lo > 1n) { const m = (lo + hi) / 2n; if (edgeAfter(m) >= stopPct) lo = m; else hi = m; }
    return lo;
  }

  // VHP-below-burn email from the live bot, from its own node, seconds after the gap opens (the GitHub alert can be
  // hours late). Quiet by design (Carl, 2026-12-02: fast, but never annoying):
  //  - only when the gap reaches vhp.alertEdgePct (default 5%; 0 = off) AND the bot can't fill the best buy itself
  //    (when it can, it just buys: nothing for Carl to do, the daily summary reports it);
  //  - one email per opening: quiet until the gap falls under 80% of the level;
  //  - at most one per vhp.alertEveryMin (default 60), also across restarts (the notifier keeps the time on disk);
  //  - live mode only; this email replaces the top-up email for gaps at the level, and no top-up email follows
  //    within the same hour (one email, not two).
  // Returns true when the gap is at the alert level and the bot is short, so the caller skips the top-up email.
  vhpEdgeRearm(edgePct) {
    const level = (this.cfg.vhp || {}).alertEdgePct ?? 5;
    if (this.vhpAlertOpen && !(edgePct >= level * 0.8)) this.vhpAlertOpen = false; // closed: the next opening may email
  }
  // true within vhp.alertEveryMin of the last VHP edge email (also across restarts: the notifier keeps the time on disk)
  vhpAlertRecent() {
    const every = ((this.cfg.vhp || {}).alertEveryMin ?? 60) * 60e3;
    // a top-up email in the last hour counts too, so a gap that widens from 3% to 5% does not send a second email
    const st = this.notifier.state || {};
    const last = Math.max(this.vhpAlertAt || 0, st['k:vhp-edge'] || 0, st['k:shortfall'] || 0);
    return !!every && Date.now() - last < every;
  }
  vhpEdgeAlert(edgePct, best, cap, extra) {
    const c = this.cfg.vhp || {};
    const level = c.alertEdgePct ?? 5;
    if (!this.live || !(level > 0) || !(edgePct >= level)) return false;
    const short = best.amountIn > cap + E8 && extra >= fromK(c.alertExtraVhp ?? 10) ? best.amountIn - cap : 0n;
    if (!short) return false; // the bot takes it (nearly) all itself: nothing worth a top-up
    if (this.vhpAlertOpen) return true;
    const every = (c.alertEveryMin ?? 60) * 60e3;
    if (this.vhpAlertRecent()) return true; // too soon: the latch is not set, so a gap still open after the hour emails then
    this.vhpAlertOpen = true;
    this.vhpAlertAt = Date.now();
    // public GitHub issue: no gap %, alert level, buy size or extra VHP (Carl 2026-12-04); the log line below has them
    this.notifier.send('alert', 'vhp-edge', `Bot needs ${Math.ceil(toK(short)).toLocaleString('en-US')} more KOIN for a VHP buy`,
      // same title as the smaller top-up email, so the issue doesn't tell anyone the gap passed your alert level
      (cap > 0n ? 'The bot is taking the part it can pay for now (unless a paying loop goes first). ' : 'The bot has no KOIN to spend on it right now (reserve, loop money or mana). ')
      + Bot.publicTopUpBody(this.address, 'the rest', short) + `, or take it yourself: https://afewpools.com/vhp.html#buy`, every).catch(() => {});
    this.log(`VHP edge alert: +${edgePct.toFixed(2)}% (level ${level}%), bot short by ${toK(short).toFixed(2)} KOIN`);
    return true;
  }

  // KOIN a VHP buy at this gap leaves alone for loops (vhpPlan and the VHP mana hold both use this, so they agree).
  vhpKeep(edgePct) {
    // Moving KOIN uses the same amount of mana, and mana takes ~5 days to refill. Loops make KOIN, VHP buys spend it,
    // so VHP buys leave loopManaKoin of mana untouched for loops (unless the gap is big, vhp.bigEdgePct+).
    const keep = edgePct >= ((this.cfg.vhp || {}).bigEdgePct ?? 3) ? 0n : fromK((this.cfg.loops || {}).loopManaKoin ?? 0);
    // Loop float: KOIN a VHP buy never spends, so loops always have capital for the next gap (loops give their
    // KOIN back; a buy turns it into VHP for good). Only a very big VHP gap (loops.floatOverrideEdgePct+) uses it.
    const float = this.loopFloat(edgePct);
    return float > keep ? float : keep;
  }

  loopFloat(edgePct) {
    const l = this.cfg.loops || {};
    if (!l.enabled) return 0n;
    // standing bankroll: always left for loops, so the bot can act the moment a gap opens (VHP buys never use it)
    const bankroll = fromK(l.bankrollKoin ?? 500);
    if (edgePct >= (l.floatOverrideEdgePct ?? 15)) return bankroll;
    // the bigger float is only held while loops are actually paying (a KOIN loop worth loopsFirstMinKoin+ in the
    // last floatHoldMin minutes); when loops are quiet, idle KOIN above the bankroll goes to VHP below burn
    if (Date.now() - (this.lastGoodLoopAt || 0) > (l.floatHoldMin ?? 30) * 60e3) return bankroll;
    const float = fromK(l.floatKoin ?? 1000);
    return float > bankroll ? float : bankroll;
  }

  async vhpBuy({ c, r, real, w, edgePct, amountIn, out }) {
    const slip = BigInt(Math.round(c.slippagePct * 100));
    let minOut = out * (10000n - slip) / 10000n;
    if (minOut <= amountIn) minOut = amountIn + 1n; // never accept less than burning would give
    const info = { edgePct: +edgePct.toFixed(3), koinIn: toK(amountIn), vhpOut: toK(out), extraVhp: toK(out - amountIn), minOut: toK(minOut) };
    if (!(await this.verified([ADDR.VHP_PAIR], [real], 'VHP buy'))) return;
    if (this.live) {
      const ops = [];
      ops.push(await this.spendOp('koin', ADDR.PERIPHERY, ADDR.VHP_PAIR, amountIn));
      ops.push(await this.chain.swapOp(this.address, amountIn, minOut, ['koin', 'vhp']));
      // same transaction: send the guaranteed minimum straight to the producer (the few VHP above it follow next block)
      ops.push(await this.chain.transferOp('vhp', this.address, this.cfg.producerAddress, minOut + w.vhp));
      const tx = await this.sign(ops);
      info.tx = tx.id;
      if (tx.receipt && tx.receipt.rc_used) info.manaUsed = toK(BigInt(tx.receipt.rc_used));
    } else {
      this.paper.koin -= amountIn; this.paper.vhp += out;
      this.shadowTrade(ADDR.VHP_PAIR, real, { a: r.a - out, b: r.b + amountIn });
    }
    this.stats.buys++; this.stats.koinSpent += amountIn; this.stats.vhpGot += out;
    this.log(`BUY VHP: ${info.koinIn.toFixed(4)} KOIN -> ${info.vhpOut.toFixed(4)} VHP (+${info.extraVhp.toFixed(4)} vs burning, edge ${info.edgePct}%)`, info.tx ? { tx: info.tx } : undefined);
    this.record({ kind: 'vhp-buy', ...info });
    try { await this.sweepVhp(); } catch (e) { this.log('VHP send to producer will retry next block: ' + e.message); }
  }

  // send all VHP to the producer address
  async sweepVhp() {
    const w = await this.wallet();
    if (w.vhp < fromK(this.cfg.vhp.sweepMinVhp)) return;
    const to = this.cfg.producerAddress;
    if (this.live) {
      // a plain transfer needs very little mana: keep its reservation small
      const tx = await this.sign([await this.chain.transferOp('vhp', this.address, to, w.vhp)], 300000000n);
      this.log(`SENT ${toK(w.vhp).toFixed(4)} VHP to producer ${to}`, { tx: tx.id });
      this.record({ kind: 'vhp-sweep', vhp: toK(w.vhp), to, tx: tx.id });
    } else {
      this.paper.sentVhp += w.vhp; this.paper.vhp = 0n;
      this.log(`(paper) would send ${toK(w.vhp).toFixed(4)} VHP to producer ${to}`);
      this.record({ kind: 'vhp-sweep', vhp: toK(w.vhp), to });
    }
  }

  // ---- strategy 2: loss-proof loops (KoinDX pairs and our own pools) ----
  // Biggest margin first, then trade the next one down, until no loop pays: one scan runs up to
  // maxRounds loops back to back, each re-reading the live (or paper-shadow) reserves.
  // Per-block mode (default when your own node is first in "rpc"): every minute the KoinDX API gives the map of
  // ~60 loops closest to paying; EVERY BLOCK those are re-priced from your node and any that pays is taken.
  fastLoops() {
    const c = this.cfg.loops;
    if (c.everyBlock === false || c.everyBlock === 'off') return false;
    return c.everyBlock === true || /^https?:\/\/(127\.0\.0\.1|localhost)/.test(String((this.cfg.rpc || [])[0] || ''));
  }

  async loopCheck(round = 0, found = null) {
    const f = found || await this.loopFind(round);
    if (!f) return;
    return this.loopTrade(f, round);
  }

  // the best paying loop right now, without trading: { best, known, c } (best may be null), or null
  // compare: price loops now even between scans (for the VHP-vs-loop choice), reusing the last pool list
  async loopFind(round = 0, compare = false) {
    const c = this.cfg.loops;
    if (!c.enabled) return null;
    if ((this.manaShortUntil || 0) > Date.now()) return null; // the node just said the bot's mana is busy
    const fast = this.fastLoops() || (compare && !!this.scan);
    if (round === 0) {
      const due = !this.scan || Date.now() - this.lastLoopScan >= c.scanEverySec * 1000;
      if (!due && !fast) return null;
      if (due) {
        this.lastLoopScan = Date.now();
        // KoinDX unreachable: no fresh peg check, so cross-peg loops stop until the next good scan (fail closed)
        let got; try { got = await Promise.all([fetchPairs(), fetchListed()]); } catch (e) { if (this.scan) this.scan.peg = new Map(); throw e; }
        const [koindx, listed] = got;
        const ownT = new Set((this.cfg.ownPools && this.cfg.ownPools.pairs || []).flat().flatMap(t => (t === 'koin' || t === ADDR.KOIN ? ['koin', ADDR.KOIN] : [t])));
        const codeOk = await this.codeTokensOk(koindx, id => listed.has(id) || ownT.has(id) || (c.allowTokens || []).includes(id) || id === 'koin' || id === ADDR.KOIN);
        this.scan = { koindx, listed, peg: this.pegEquiv(koindx), codeOk };
        this.cycles = null;
      }
    }
    this.blockRes = new Map(); // fresh on-chain reserves for this pass (pools shared by many loops are read once)
    this.token0s = this.token0s || new Map();
    const realRes = id => { if (!this.blockRes.has(id)) this.blockRes.set(id, this.chain.reserves(id)); return this.blockRes.get(id); };
    const tok0 = id => { if (!this.token0s.has(id)) this.token0s.set(id, this.chain.token0(id).catch(e => { this.token0s.delete(id); throw e; })); return this.token0s.get(id); }; // a failed read is retried later, never kept
    const { koindx, listed } = this.scan;
    const own = this.cfg.ownPools && this.cfg.ownPools.contract ? await this.chain.ownPools(this.cfg.ownPools.contract, await this.ownPairs()) : [];
    // tokens of the pools YOU listed in config.json (not every pool found on chain) count as known
    const ownTokens = new Set((this.cfg.ownPools && this.cfg.ownPools.pairs || []).flat().flatMap(t => (t === 'koin' || t === ADDR.KOIN ? ['koin', ADDR.KOIN] : [t])));
    // Unlisted tokens run their own code inside our signed transaction. Live trading only allows them
    // once the Bot Guard is on the bot's address (it blocks any contract but the router/our pool from moving funds).
    const unlistedOk = this.unlistedAllowed();
    const codeOk = this.scan.codeOk || new Set();
    const known = id => listed.has(id) || ownTokens.has(id) || (c.allowTokens || []).includes(id) || codeOk.has(id);
    const allow = id => unlistedOk || known(id);
    if (!this.cycles) {
      // fast: loops within 0.5% of paying by the (slightly stale) API numbers; slow: only ones that pay now
      const found = LoopCore.findLoops([...koindx, ...own], this.loopStarts(), { equiv: this.scan.peg || new Map(), maxHops: c.maxHops ?? 5, revisit: c.revisitTokens !== false, minEdge: fast ? (c.nearEdge ?? 0.995) : (c.minCandidateEdge ?? 1.0001), minUsd: c.minPoolUsd, allowToken: allow });
      // the best loops for EACH starting token: KOIN loops used to fill every slot, so UP loops were never watched
      const per = fast ? (c.watchLoops ?? 60) : 12;
      const byStart = {};
      for (const l of found.sort((x, y) => y.edge - x.edge)) (byStart[l.start] = byStart[l.start] || []).push(l);
      this.cycles = [...(byStart.koin || []).slice(0, per), ...Object.entries(byStart).filter(([k]) => k !== 'koin').flatMap(([, v]) => v.slice(0, fast ? (c.watchLoopsOther ?? per) : per))];
    }
    const cands = this.cycles.map(l => ({ l, est: LoopCore.estimate(l) }));
    this.lastLoopBest = 0; this.lastLoopCount = 0; this.lastOtherCount = 0; this.lastOtherPriced = 0;
    this.lastWatchedOther = this.cycles.filter(l => l.start !== 'koin').length;
    if (!cands.length) return null;
    const w = await this.wallet();
    // while mana is held for VHP, loops don't trade, but KOIN loops are still priced so a big missed one is reported
    const held = this.manaHeld(w, 'KOIN loops');
    let missed = null; // the KOIN loop that would pay the most more with more KOIN/mana in the bot
    // each loop costs ~3.5-6 KOIN of mana (measured), which refills by itself; the minimum is yours (loops.minProfitKoin)
    const floorK = fromK(c.minProfitKoin);
    let best = null;
    this.badLoops = this.badLoops || new Map();
    this.badPools = this.badPools || new Map();
    for (const { l } of cands) {
      // a loop the chain just refused is parked for a while, so the next-best loop gets its turn
      if ((this.badLoops.get(Bot.loopKey(l)) || 0) > Date.now()) continue;
      // a loop that ends in its pegged partner runs only while that peg holds (checked with every scan)
      if (!Bot.pegHolds(this.scan.peg, l)) continue;
      // a pool the node could not read a moment ago is skipped for a few minutes (every loop through it)
      if (l.edges.some(e => (this.badPools.get(e.p.id) || 0) > Date.now())) continue;
      const hops = [], reals = [];
      let at = null;
      try {
        for (const e of l.edges) {
          at = e.p.id;
          const real = await realRes(e.p.id);
          const r = this.live ? real : this.shadowOf(e.p.id, real);
          const fwd = (await tok0(e.p.id)) === (e.from === 'koin' ? ADDR.KOIN : e.from === 'vhp' ? ADDR.VHP : e.from);
          hops.push({ rin: fwd ? r.a : r.b, rout: fwd ? r.b : r.a, fwd, pool: e.p.id, venue: e.p.venue, feeBps: e.p.feeBps, from: e.from, to: e.to });
          reals.push(real);
        }
      } catch (e) {
        // the node is down, or a bug in this code: stop the whole check (as before), so it shows as an error
        const msg = String(e && e.message ? e.message : e);
        if (TRANSPORT.test(msg) || e instanceof TypeError || e instanceof RangeError) throw e;
        // one pool the node answers for but cannot read (a broken or odd contract) must not stop every other
        // loop and the VHP buy: skip that pool for a few minutes and go on with the rest
        const mins = c.unreadablePoolMin ?? 5;
        this.badPools.set(at, Date.now() + mins * 60e3);
        this.logEvery('unreadable:' + at, 3600e3, `pool ${at} could not be read, loops through it skipped for ${mins} min (${msg.slice(0, 160)})`);
        continue;
      }
      // loops can start from KOIN, or from another token the bot holds (e.g. UP); profit stays in that token
      if (l.start !== 'koin' && w.mana < fromK((this.cfg.manaReserveKoin ?? 5) + LOOP_TX_MANA_KOIN)) continue;
      const cap = held && l.start === 'koin' ? 0n : l.start === 'koin' ? this.loopSpendable(w) : l.start === 'vhp' ? w.vhp : await this.tokenBalance(l.start);
      if (l.start === 'koin') {
        // what this loop would pay at its best size if the bot had the KOIN (and mana) for it
        const full = LoopCore.bestSize(hops, hops[0].rin);
        if (full.amountIn > cap && full.profit > 0n) {
          const now = cap > 0n ? LoopCore.bestSize(hops, cap).profit : 0n;
          const more = full.profit - (now > 0n ? now : 0n);
          if (!missed || more > missed.more) missed = { more, need: full.amountIn - cap, size: full.amountIn, profit: full.profit, path: [l.start, ...l.edges.map(e => e.to)] };
        }
      }
      if (cap <= 0n) continue;
      if (l.start !== 'koin') this.lastOtherPriced++; // the bot holds this start token, so the loop was really priced
      const b = LoopCore.bestSize(hops, hops[0].rin < cap ? hops[0].rin : cap);
      // per-token minimum (in KOIN value), e.g. loops.minProfitByToken[UP] = 0.00001; otherwise loops.minProfitKoin
      const perTok = l.start !== 'koin' && c.minProfitByToken && c.minProfitByToken[l.start];
      const minProfit = l.start === 'koin' ? floorK : await this.inToken(l.start, perTok ? fromK(perTok) : floorK);
      if (b.profit < minProfit) { if (l.start === 'koin' && b.profit > 0n && toK(b.profit) > this.lastLoopBest) this.lastLoopBest = toK(b.profit); continue; }
      const plan = this.planSegments(hops, b.amountIn);
      // "best" in the log is what the loop really pays as it would be sent (after splitting into swaps)
      if (l.start === 'koin' && plan && plan.profit > 0n && toK(plan.profit) > this.lastLoopBest) this.lastLoopBest = toK(plan.profit);
      if (!plan || plan.profit < minProfit) continue;
      this.lastLoopCount++; if (l.start !== 'koin') this.lastOtherCount++;
      // KOIN loops first; loops from other tokens (UP, vETH, vUSDT, vUSDC) when no KOIN loop pays, the one worth the
      // most in KOIN first (their profits are in different tokens, so compare by value, never raw amounts)
      if (best && best.l.start === 'koin' && l.start !== 'koin') continue;
      const value = l.start === 'koin' ? plan.profit : await this.koinValue(l.start, plan.profit);
      if (!best || (l.start === 'koin' && best.l.start !== 'koin') || value > best.value) best = { l, hops, reals, b, plan, value };
    }
    if (best && best.l.start === 'koin' && best.plan.profit >= fromK(c.loopsFirstMinKoin ?? 1)) this.lastGoodLoopAt = Date.now();
    this.reportMissedLoop(missed);
    return { best, known, c };
  }

  // A loop the bot can only take part of (or none of) for lack of KOIN or mana: log it, and email when topping
  // up would make loops.alertExtraKoin+ more KOIN (at most every 2 hours)
  reportMissedLoop(m) {
    this.lastMissed = m;
    const min = fromK(this.cfg.loops.alertExtraKoin ?? 10);
    if (!m || m.more < min) return;
    const name = t => (t === 'koin' ? 'KOIN' : t.slice(0, 6) + '…');
    const line = `Loop ${m.path.map(name).join('>')} would make +${toK(m.more).toFixed(2)} KOIN more with ${Math.ceil(toK(m.need)).toLocaleString('en-US')} more KOIN in the bot (best size ${toK(m.size).toFixed(0)} KOIN, +${toK(m.profit).toFixed(2)} KOIN)`;
    this.logEvery('missedloop', 300e3, 'MISSED: ' + line + '. Send KOIN to ' + this.address + ' (KOIN also brings the mana to move it).');
    // public GitHub issue: no path, profit or size (Carl 2026-12-04); the MISSED line in the window has them
    if (this.live) this.notifier.send('alert', 'loop-shortfall', `Bot needs ${Math.ceil(toK(m.need)).toLocaleString('en-US')} more KOIN for a loop`,
      Bot.publicTopUpBody(this.address, 'a loop', m.need) + '. Received KOIN also brings the mana needed to move it. Gaps like this close when someone trades, so it may be gone later.', 2 * 3600e3).catch(() => {});
  }

  // Body of a top-up email. Alert emails become comments on a PUBLIC GitHub issue (A-Few-Pools-status), so they
  // carry only what you need to act: how much KOIN and where to send it. Never the bot's trade levels, the gaps or
  // loop paths it sees, or trade sizes (Carl 2026-12-04: don't give away the thresholds); the bot window has those.
  static publicTopUpBody(address, what, short) {
    return `Topping up about **${Math.ceil(toK(short)).toLocaleString('en-US')} KOIN** would let the bot take ${what}. Send KOIN to \`${address}\``;
  }

  static loopKey(l) { return l.start + '>' + l.edges.map(e => e.p.id + '>' + e.to).join('|'); }

  async loopTrade({ best, known, c }, round = 0) {
    if (!best) return;
    const { l, hops, reals, plan } = best;
    const pathIds = [l.start, ...l.edges.map(e => e.to)];
    const keep = BigInt(Math.round(c.keepProfitPct * 100));
    let minOut = plan.amountIn + plan.profit * keep / 10000n;
    if (minOut <= plan.amountIn) minOut = plan.amountIn + 1n;
    const unlisted = pathIds.filter(t => !known(t));
    const info = { unlisted: unlisted.length ? [...new Set(unlisted)] : undefined, path: pathIds, venues: plan.segs.map(sg => sg.venue), amountIn: toK(plan.amountIn), amountOut: toK(plan.amountOut), profit: toK(plan.profit), minOut: toK(minOut) };
    // a token that is in this loop only because of the code scan: read its code again right before trading; changed
    // or unreadable means no trade, and it is left out of loops until a later scan finds the checked code again
    const byCode = (this.scan && this.scan.codeOk) || new Set();
    for (const t of new Set(pathIds)) {
      if (byCode.has(t) && !(await this.codeOkNow(t))) {
        byCode.delete(t); if (this.codeSeen) this.codeSeen.delete(t);
        this.cycles = null;
        this.log(`loop skipped: ${symOf(t)}'s code changed or could not be read just now; it stays out of loops until it matches again`);
        return;
      }
    }
    if (!(await this.verified(hops.map(h => h.pool), reals, 'loop ' + pathIds.join('>')))) return;
    if (this.live) {
      const ops = [];
      plan.segs.forEach((sg, i) => { sg.minOut = i === plan.segs.length - 1 ? minOut : sg.minOut; });
      for (const sg of plan.segs) {
        const spender = sg.venue === 'own' ? ownParts(sg.pool).c : ADDR.PERIPHERY;
        ops.push(await this.spendOp(sg.tokens[0], spender, sg.venue === 'own' ? spender : sg.hops[0].pool, sg.amountIn));
        ops.push(sg.venue === 'own'
          ? await this.chain.ownSwapOp(spender, this.address, sg.tokens[0], sg.tokens[1], sg.amountIn, sg.minOut)
          : await this.chain.swapOp(this.address, sg.amountIn, sg.minOut, sg.tokens));
      }
      let tx;
      try { tx = await this.sign(ops); }
      catch (e) {
        const msg = String(e && e.message ? e.message : e);
        if (TRANSPORT.test(msg)) throw e;
        // a clash with another of the bot's own transactions, not a problem with the loop: try again next block
        if (/nonce/i.test(msg)) { this.log('loop waits a block (another bot transaction was still pending)'); return; }
        // out of mana for now (the node counts the mana every pending transaction of the bot may use): nothing is
        // wrong with the loop, so don't park it, and don't try every other loop this block either; retry next block
        if (MANA_SHORT.test(msg)) { this.manaShortUntil = Date.now() + 15e3; this.logEvery('manashort', 300e3, `loops wait for mana: the node says the bot's mana is busy (${msg.slice(0, 120)}). Retrying every block.`); return; }
        // the chain refused it (nothing was sent, no mana used): park this loop and try the next one
        const mins = c.failCooldownMin ?? 30;
        (this.badLoops = this.badLoops || new Map()).set(Bot.loopKey(l), Date.now() + mins * 60e3);
        this.log(`LOOP refused, parked ${mins} min: ${pathIds.map(symOf).join('>')} [${info.venues.join('+')}] pools ${hops.map(h => h.pool).join(',')}: ${msg.slice(0, 300)}`);
        this.record({ kind: 'loop-refused', ...info, pools: hops.map(h => h.pool), error: msg.slice(0, 300), round });
        if (round + 1 < (c.maxRounds ?? 10)) return this.loopCheck(round + 1);
        return;
      }
      info.tx = tx.id;
      if (tx.receipt && tx.receipt.rc_used) info.manaUsed = toK(BigInt(tx.receipt.rc_used));
    } else {
      // move each pool in the shadow book
      const st = new Map();
      LoopCore.simulate(hops, plan.amountIn, st);
      const done = new Set();
      hops.forEach((h, i) => {
        if (done.has(h.pool)) return; done.add(h.pool);
        const r = st.get(h.pool), [ta, tb] = h.fwd ? [h.from, h.to] : [h.to, h.from];
        this.shadowTrade(h.pool, reals[i], { a: r[ta], b: r[tb] });
      });
      if (l.start === 'koin') this.paper.koin += plan.profit;
      else if (l.start === 'vhp') this.paper.vhp += plan.profit;
      else if (!l.end || l.end === l.start) this.paper.tokens[l.start] = (this.paper.tokens[l.start] || 0n) + plan.profit;
      else { this.paper.tokens[l.start] = (this.paper.tokens[l.start] || 0n) - plan.amountIn; this.paper.tokens[l.end] = (this.paper.tokens[l.end] || 0n) + plan.amountOut; }
    }
    this.stats.loops++;
    if (l.start === 'koin') this.stats.loopProfit += plan.profit;
    else { this.stats.loopProfitOther = this.stats.loopProfitOther || {}; this.stats.loopProfitOther[l.start] = toK(plan.profit) + (this.stats.loopProfitOther[l.start] || 0); }
    if (l.start === 'koin') this.addEarned(plan.profit, 'loop');
    // say what the numbers are in: KOIN, or the start token with its rough KOIN value
    let unit = 'KOIN';
    if (l.start !== 'koin') {
      const sym = l.end && l.end !== l.start ? `${symOf(l.start)}→${symOf(l.end)} (1:1)` : symOf(l.start);
      let worth = '';
      try { const book = await priceBook(); const pk = book.get(ADDR.KOIN), pt = book.get(l.start); if (pk && pt) worth = `, ≈ ${(info.profit * pt / pk).toFixed(6)} KOIN`; } catch (e) {}
      unit = sym + worth;
      info.profitKoinValue = worth ? +(info.profit * (await priceBook()).get(l.start) / (await priceBook()).get(ADDR.KOIN)).toFixed(8) : undefined;
    }
    this.log(`LOOP ${pathIds.map(symOf).join('>')} [${info.venues.join('+')}]: ${amt(info.amountIn)} -> ${amt(info.amountOut)} (+${amt(info.profit)} ${unit})`, info.tx ? { tx: info.tx } : undefined);
    this.record({ kind: 'loop', ...info, round });
    if (round + 1 < (c.maxRounds ?? 10)) return this.loopCheck(round + 1);
  }

  // Split a loop into one swap per venue run: consecutive KoinDX hops go through the router in one call,
  // each of our pools is its own swap. Every segment but the last passes on only its guaranteed minimum,
  // so the next swap never asks for more than we are sure to have. All in one transaction: if any part
  // returns less than its minimum, the whole thing reverts and nothing is traded.
  planSegments(hops, amountIn) {
    // Between two swaps of one loop (KoinDX -> our pool) the next swap may only spend what the first one
    // guarantees. Reading the exact reserves from our own node every block, that guarantee can be the exact
    // amount: if another trade moves a pool first, the whole transaction simply cancels (nothing traded).
    // With only API prices (public node) keep a 0.3% cushion. The old fixed 0.3% cost more than most loops paid.
    const c = this.cfg.loops;
    const pct = this.fastLoops() ? (c.segmentSlippageFastPct ?? 0) : (c.segmentSlippagePct ?? 0.3);
    const slip = BigInt(Math.round(pct * 100));
    const segs = [];
    for (const h of hops) {
      const venue = h.venue === 'own' ? 'own' : 'koindx';
      const last = segs[segs.length - 1];
      if (venue === 'koindx' && last && last.venue === 'koindx' && !last.hops.some(x => x.pool === h.pool)) { last.hops.push(h); last.tokens.push(h.to); }
      else segs.push({ venue, pool: h.pool, hops: [h], tokens: [h.from, h.to] });
    }
    let x = amountIn;
    const st = new Map(); // one pool can appear twice in a loop (in, then back out): carry its reserves across swaps
    segs.forEach((sg, i) => {
      sg.amountIn = x;
      sg.expected = LoopCore.simulate(sg.hops, x, st);
      sg.minOut = i === segs.length - 1 ? sg.expected : sg.expected * (10000n - slip) / 10000n;
      x = sg.minOut;
    });
    if (segs.length === 1) return { segs, amountIn, amountOut: segs[0].expected, profit: segs[0].expected - amountIn };
    const out = segs[segs.length - 1].expected;
    return { segs, amountIn, amountOut: out, profit: out - amountIn };
  }

  async lowBalanceCheck() {
    const w = await this.wallet();
    const low = fromK(this.cfg.lowBalanceKoin);
    const lowMana = w.mana < fromK(this.cfg.lowManaKoin ?? 50);
    if (lowMana && w.koin >= low && Date.now() - (this.manaWarned || 0) > 6 * 3600e3) {
      this.manaWarned = Date.now();
      // mana refills by itself over ~5 days; adding KOIN adds mana right away, so treat it like a top-up
      await this.notifier.send('alert', 'mana', `Bot is low on mana: ${toK(w.mana).toFixed(0)} left`,
        `The bot has **${toK(w.koin).toFixed(2)} KOIN** but only **${toK(w.mana).toFixed(2)}** of it is spendable mana right now, so it can't make big trades. Mana recharges on its own over about 5 days, or send KOIN to \`${this.address}\` to add mana immediately.`, 24 * 3600e3);
    }
    if (w.koin < low && Date.now() - this.lowWarned > 6 * 3600e3) {
      this.lowWarned = Date.now();
      this.log(`LOW BALANCE: ${toK(w.koin).toFixed(2)} KOIN (warn below ${this.cfg.lowBalanceKoin}). Top up the bot address ${this.address}.`);
      this.record({ kind: 'topup-needed', koin: toK(w.koin) });
      await this.notifier.send('alert', 'low', `Bot needs KOIN: ${toK(w.koin).toFixed(0)} left`,
        // public GitHub issue: the balance is on chain anyway, but not your alert or refill levels (Carl 2026-12-04)
        `The bot has **${toK(w.koin).toFixed(2)} KOIN**, below your alert level. Top it up by sending KOIN to \`${this.address}\`.`, 24 * 3600e3);
    }
  }

  summary() {
    const s = this.stats;
    return {
      since: s.startedAt, buys: s.buys, koinSpent: toK(s.koinSpent), vhpGot: toK(s.vhpGot), extraVhpVsBurn: toK(s.vhpGot - s.koinSpent),
      loops: s.loops, loopProfitKoin: toK(s.loopProfit), skipped: s.skipped, skippedWhy: { ...(s.skipWhy || {}) }, errors: s.errors, refills: s.refills || 0, refilledKoin: toK(s.refilledKoin || 0n),
      ...(this.live ? {} : { paperKoin: toK(this.paper.koin), paperVhpSent: toK(this.paper.sentVhp) }),
    };
  }

  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      if (await this.isPaused()) return;
      const h = await this.chain.head();
      if (h.height === this.lastHeight) return;
      this.lastHeight = h.height;
      // any VHP in the bot goes to the producer (also retries a send that failed earlier)
      try { await this.sweepVhp(); } catch (e) { this.logEvery('sweep', 120e3, 'VHP send to producer will retry: ' + e.message); }
      // VHP buy and loops compete for the same KOIN. Loops give their KOIN back (and can run again), a buy turns it
      // into VHP for good, so: while the best KOIN loop pays loops.loopsFirstMinKoin+, loops go first and the buy
      // waits a few seconds for them to dry up. Below that, extra VHP vs burning and extra KOIN count 1:1.
      const vp = (this.manaShortUntil || 0) > Date.now() ? null : await this.vhpPlan();
      let loopFirst = null;
      if (vp && this.cfg.loops.enabled && this.cfg.compareVhpAndLoops !== false) {
        // a failed loop check must not hold back the VHP buy: no loop found counts as no loop
        let lf = null;
        try { lf = await this.loopFind(0, true); } catch (e) { this.logEvery('loopcompare', 300e3, 'loop check failed, VHP buy goes ahead: ' + (e && e.message ? e.message : e)); }
        const lg = lf && lf.best && lf.best.l.start === 'koin' ? lf.best.plan.profit : 0n;
        const firstMin = fromK(this.cfg.loops.loopsFirstMinKoin ?? 1);
        if (lg > 0n && (lg >= firstMin || lg > vp.gain)) {
          loopFirst = lf;
          if (this.lastChoice !== 'loop') this.log(lg >= firstMin
            ? `loop first: +${toK(lg).toFixed(4)} KOIN loop is still paying (${toK(firstMin)}+ KOIN), so the VHP buy (+${toK(vp.gain).toFixed(4)} VHP) waits for loops to dry up`
            : `loop first: +${toK(lg).toFixed(4)} KOIN beats a VHP buy's +${toK(vp.gain).toFixed(4)} VHP (counted 1:1); the buy is re-checked next block`);
          if (this.lastChoice !== 'loop') this.record({ kind: 'choice', took: 'loop', loopGainKoin: toK(lg), vhpGain: toK(vp.gain) });
          this.lastChoice = 'loop';
        } else if (lg > 0n) {
          if (this.lastChoice !== 'vhp') this.log(`VHP buy first: +${toK(vp.gain).toFixed(4)} VHP beats the best loop's +${toK(lg).toFixed(4)} KOIN (counted 1:1)`);
          if (this.lastChoice !== 'vhp') this.record({ kind: 'choice', took: 'vhp', loopGainKoin: toK(lg), vhpGain: toK(vp.gain) });
          this.lastChoice = 'vhp';
        } else this.lastChoice = null;
      } else this.lastChoice = null;
      if (vp && !loopFirst) await this.vhpBuy(vp);
      // a quiet bot is a working bot: say what it's watching every 5 minutes
      this.logEvery('watching', 300e3, `watching: block ${h.height} via ${this.chain.node || '?'} | VHP edge ${this.lastEdge == null ? '?' : this.lastEdge.toFixed(2) + '%'} (buys at ${this.cfg.vhp.minEdgePct}%+${(this.lastStop ?? +(this.cfg.vhp.stopEdgePct || 0)) > 0 ? `, down to ${this.lastStop ?? this.cfg.vhp.stopEdgePct}%` : this.lastStop != null && this.cfg.vhp.stopEdgePct > 0 ? ', down to 1:1 (flush)' : ''}) | loops worth taking: ${this.lastLoopCount ?? '…'} (best +${this.lastLoopBest == null ? '?' : this.lastLoopBest.toFixed(4)} KOIN, min ${this.cfg.loops.minProfitKoin}${this.fastLoops() ? ', every block' : ''})${this.loopStarts().some(x => x !== 'koin') ? ` | other-token loops watched ${this.lastWatchedOther ?? '…'}, paying ${this.lastOtherCount ?? '…'}${this.lastWatchedOther > 0 && this.lastOtherPriced === 0 ? ' (none priced: the bot holds none of their start tokens, mana is low, or they are parked after a refusal)' : ''}` : ''}${this.lastMissed && this.lastMissed.more >= fromK(this.cfg.loops.minProfitKoin) ? ` | missed for lack of KOIN: +${toK(this.lastMissed.more).toFixed(2)} KOIN (needs ${Math.ceil(toK(this.lastMissed.need))} more)` : ''}${this.live ? '' : ' | paper mode'}`);
      await this.loopCheck(0, loopFirst);
      this.noteScan();
    } catch (e) {
      this.stats.errors++;
      this.watchWin().errors++;
      this.logEvery('err:' + String(e && e.message ? e.message : e).slice(0, 60), 300e3, 'error: ' + (e && e.message ? e.message : e));
    } finally { this.busy = false; }
  }

  async run() {
    this.log(`started. address=${this.address} producer=${this.cfg.producerAddress} reserve=${this.cfg.reserveKoin} KOIN minEdge=${this.cfg.vhp.minEdgePct}%`);
    const stopAt = +(this.cfg.vhp.stopEdgePct || 0);
    const richAt = this.cfg.vhp.richStopEdgePct;
    if (richAt != null && richAt !== '' && +richAt >= this.cfg.vhp.minEdgePct) this.log(`WARNING: vhp.richStopEdgePct (${richAt}%) is not below vhp.minEdgePct (${this.cfg.vhp.minEdgePct}%): while the bot is flush it only buys above ${richAt}%. Set it lower than minEdgePct.`);
    if (stopAt > 0 && stopAt >= this.cfg.vhp.minEdgePct) this.log(`WARNING: vhp.stopEdgePct (${stopAt}%) is not below vhp.minEdgePct (${this.cfg.vhp.minEdgePct}%): VHP buys only happen above ${stopAt}%. Set stopEdgePct lower than minEdgePct.`);
    if (this.live) {
      this.guardOn = await this.chain.guardActive(this.address);
      this.log(this.guardOn ? 'Bot Guard is ON: only the exact amounts the bot approves per trade can leave this address.'
        : 'Bot Guard is OFF: trading listed tokens only. Run install-guard.bat to turn it on.');
      await this.lowBalanceCheck();
    }
    this.watchWin();
    setInterval(() => this.tick(), this.cfg.pollMs);
    setInterval(() => { this.log('summary', this.summary()); this.writeSummary(); }, 3600e3);
    if (this.live) setInterval(() => this.lowBalanceCheck().catch(() => {}), 600e3);
    setInterval(() => this.dailyCheck().catch(e => this.log('daily summary failed: ' + e.message)), 60e3);
    if (this.live) setInterval(async () => {
      if (await this.isPaused()) return;
      try { await this.feeCheck(usdOfWith(await priceBook())); } catch (e) { this.log('fee check failed: ' + e.message); }
      try { await this.aggCheck(); } catch (e) { this.log('aggregator fee check failed: ' + e.message); }
      try { await this.reinvestCheck(); } catch (e) { this.log('reinvest check failed: ' + e.message); }
    }, 5 * 60e3);
    // the pool upgrade watch runs even while the bot is paused (it only reads)
    this.upgradeOkAt = Date.now();
    const uw = () => this.upgradeTick();
    setTimeout(uw, 20e3);
    setInterval(uw, Math.max(1, Number((this.cfg.upgradeWatch || {}).everyMin ?? 5)) * 60e3);
    const beat = () => this.heartbeat().catch(e => this.log('heartbeat failed: ' + e.message));
    setTimeout(beat, 15e3);
    setInterval(beat, (this.cfg.heartbeatMin ?? 30) * 60e3);
    const stop = () => { this.writeSummary(); process.exit(0); };
    process.on('SIGTERM', stop);
    process.on('SIGINT', stop);
    this.tick();
  }

  // ---- #1 auto-claim and compound the owner's 10% ----
  // Needs set_fee_settings(fee_to = bot, collector = bot) on the pool contract (done once from the owner panel).
  // your pools: the pairs in config plus every pool the owner has created since (found on chain every 10 min)
  async ownPairs() {
    const op = this.cfg.ownPools || {};
    const base = op.pairs || [];
    if (!op.contract || op.discover === false || !this.chain.discoverOwnPairs) return base;
    if (!this._ownPairs || Date.now() - this._ownPairsAt > 600e3) {
      try {
        // where the forward read of the owner's history got to, and the pools found so far (kept across restarts)
        const sf = path.join(this.dataDir, 'own-pools.json');
        // (a damaged or old file is simply ignored: the finder checks it and starts over)
        if (!this._disc) { let f = null; try { f = JSON.parse(fs.readFileSync(sf, 'utf8')); } catch (e) {} this._disc = f && typeof f === 'object' && !Array.isArray(f) ? f : {}; }
        if (this._disc.contract !== op.contract || !this._disc.state || typeof this._disc.state !== 'object' || Array.isArray(this._disc.state)) this._disc = { contract: op.contract, state: {} };
        const found = await this.chain.discoverOwnPairs(op.contract, undefined, this._disc.state);
        try { fs.writeFileSync(sf, JSON.stringify(this._disc)); } catch (e) {}
        const key = ([a, b]) => [a === 'koin' ? ADDR.KOIN : a, b === 'koin' ? ADDR.KOIN : b].sort().join('/');
        const all = [...base]; const seen = new Set(base.map(key));
        for (const p of found) if (!seen.has(key(p))) { seen.add(key(p)); all.push(p); }
        // only announce pools that are new since the last check (not every 10 minutes)
        const before = new Set((this._ownPairs || []).map(key));
        const added = all.filter(p => !before.has(key(p)));
        if (added.length && this._ownPairs) this.log(`found ${added.length} new pool(s) of yours: ${added.map(p => p.map(t => t.slice(0, 6)).join('/')).join(', ')}`);
        this._ownPairs = all; this._ownPairsAt = Date.now();
      } catch (e) { if (!this._ownPairs) { this._ownPairs = base; this._ownPairsAt = Date.now() - 540e3; } }
    }
    return this._ownPairs;
  }

  async feeCheck(usdOf) {
    const f = this.cfg.fees || {};
    const op = this.cfg.ownPools || {};
    if (!this.live || f.enabled === false || !op.contract) return null;
    if (await this.isPaused()) return null;
    if (Date.now() - (this.lastFeeCheck || 0) < (f.checkEveryMin ?? 60) * 60e3) return null;
    this.lastFeeCheck = Date.now();
    const fw = await this.wallet();
    if (this.vhpManaReserve(fw) > 0n && this.manaHeld(fw, 'Fee claims')) { this.lastFeeCheck = 0; return null; }
    const settings = await this.chain.feeSettings(op.contract);
    if (settings.collector !== this.address || settings.fee_to !== this.address) {
      this.logEvery('fees-setup', 24 * 3600e3, 'Auto-claim is off: in the owner panel, set the fee collector and fee destination to the bot address.');
      return null;
    }
    // AB-050: a pool whose claim the chain refused on its own (e.g. a token froze the pool contract) is parked for a
    // day, so it cannot block the claims of every other pool
    const pk = p => p.tokenA + '/' + p.tokenB;
    this.feeParked = this.feeParked || {};
    const ownPairs = await this.ownPairs();
    const readFees = async () => (await this.chain.ownFees(op.contract, ownPairs)).filter(p => (p.feesA > 0n || p.feesB > 0n) && !(this.feeParked[pk(p)] > Date.now()));
    let pools = await readFees();
    if (!pools.length) return null;
    let usd = pools.reduce((a, p) => a + usdOf(p.tokenA, p.feesA) + usdOf(p.tokenB, p.feesB), 0);
    // the weekly claim counts from the last claim, or from the first time the bot saw auto-claim on
    // (not from 1970, which made the very first check claim a few cents)
    if (!this.lastClaim) {
      const fp = path.join(this.dataDir, 'fees.json');
      try { this.lastClaim = JSON.parse(fs.readFileSync(fp, 'utf8')).lastClaim; } catch (e) {}
      if (!this.lastClaim) { this.lastClaim = Date.now(); try { fs.writeFileSync(fp, JSON.stringify({ lastClaim: this.lastClaim })); } catch (e) {} }
    }
    const weekly = Date.now() - this.lastClaim > 7 * 864e5;
    if (usd < (f.claimUsd ?? 1) && !weekly) return null;
    const ops = [];
    for (const p of pools) ops.push(await this.chain.claimOp(op.contract, p.tokenA, p.tokenB, this.address));
    let tx;
    try { tx = await this.sign(ops, BIG_TX_MANA); }
    catch (e) {
      if (pools.length < 2 || /^paused/.test(e.message)) throw e;
      // one batch refused: claim pool by pool. Fees are read again first, so nothing is booked twice if the
      // batch did go through after all.
      this.log(`fee claim batch refused (${String(e.message).slice(0, 120)}); claiming pool by pool`);
      const done = [], ids = [], refused = [];
      for (const p of await readFees()) {
        // the split sends extra transactions: stop when the mana kept back for VHP would be touched
        if (done.length + refused.length && this.vhpManaReserve(await this.wallet()) > 0n && this.manaHeld(await this.wallet(), 'Fee claims')) break;
        try {
          const t = await this.sign([await this.chain.claimOp(op.contract, p.tokenA, p.tokenB, this.address)], BIG_TX_MANA);
          done.push(p); ids.push(t.id);
        } catch (e1) {
          if (/^paused/.test(e1.message)) break;
          refused.push(p);
          this.log(`fee claim refused for pool ${p.tokenA.slice(0, 6)}/${p.tokenB.slice(0, 6)} (${String(e1.message).slice(0, 120)})`);
        }
      }
      // a pool is parked only when another pool's claim went through in the same split: then the node works and
      // the refusal is that pool's own (a node or network problem refuses every claim, and parks nothing)
      if (done.length) {
        for (const p of refused) {
          this.feeParked[pk(p)] = Date.now() + 24 * 3600e3;
          this.log(`pool ${p.tokenA.slice(0, 6)}/${p.tokenB.slice(0, 6)}: fee claim skipped for 24 hours`);
          // the error text is not emailed: a token can choose its own revert text, and alerts may be published
          await this.notifier.send('alert', 'fee-claim-parked:' + pk(p), 'Owner fees of one pool could not be claimed',
            `The chain refused the owner-fee claim of pool ${p.tokenA} / ${p.tokenB}, while the other pools' claims went through. Often a token in that pool has frozen or blocked transfers (the bot log has the error). The bot skips that pool for 24 hours and keeps claiming the others.`, 24 * 3600e3).catch(() => {});
        }
      }
      if (!done.length) throw e;
      pools = done;
      usd = pools.reduce((a, p) => a + usdOf(p.tokenA, p.feesA) + usdOf(p.tokenB, p.feesB), 0);
      tx = { id: ids[0], txs: ids };
    }
    this.lastClaim = Date.now();
    try { fs.writeFileSync(path.join(this.dataDir, 'fees.json'), JSON.stringify({ lastClaim: this.lastClaim })); } catch (e) {}
    this.record({ kind: 'fee-claim', usd: +usd.toFixed(2), pools: pools.length, tx: tx.id, ...(tx.txs && tx.txs.length > 1 ? { txs: tx.txs } : {}) });
    for (const p of pools) {
      this.addEarned((p.tokenA === ADDR.KOIN ? p.feesA : 0n) + (p.tokenB === ADDR.KOIN ? p.feesB : 0n), 'fees');
      // the other fee tokens are remembered per token: only these amounts are ever reinvested
      if (p.tokenA !== ADDR.KOIN) this.addClaimed(p.tokenA, p.feesA);
      if (p.tokenB !== ADDR.KOIN) this.addClaimed(p.tokenB, p.feesB);
    }
    this.log(`CLAIMED owner fees from ${pools.length} pools (~$${usd.toFixed(2)})`, { tx: tx.id });
    if (f.compound !== false) await this.compound(op, pools).catch(e => this.log('compound skipped: ' + e.message));
    return { usd, pools: pools.length };
  }

  // ---- Upgrade watch (AB-005; AB-047: also Baskets, every code change, never off for lack of config) ----
  // Every few minutes (also while paused, and in paper mode: it only reads) the bot checks the pool contract and the
  // Baskets contract for anything that could change their code: a new or closed upgrade announcement (get_upgrade),
  // an upgrade event in the contract's history (catches an announce and cancel that both happen between two checks),
  // an upload in its history, and a new code hash or permission flags. Each change emails the owner once; a change
  // back to code seen before is a new change and emails again (AB-047: keyed by old -> new and the time it was seen).
  // The very first check of each contract emails "upgrade watch is on" with its current hash, so the owner sees it works.
  upgradeFile(t) { return path.join(this.dataDir, t && t.kind === 'baskets' ? 'upgrade-watch-baskets.json' : 'upgrade-watch.json'); }
  // what is watched: the pool (config, else the live pool) and the live Baskets contract. Read-only, so a default
  // address can't move money; the watch is never silently off because config.json lacks an address (AB-047)
  upgradeTargets() {
    return [{ kind: 'pool', name: 'pool', Name: 'Pool', contract: (this.cfg.ownPools || {}).contract || LIVE_POOL },
      { kind: 'baskets', name: 'Baskets', Name: 'Baskets', contract: LIVE_BASKETS }];
  }
  // one timed run: never two at once; a watch that can't check (or can't email) for an hour says so by email
  async upgradeTick() {
    if (this.upgradeBusy) return;
    this.upgradeBusy = true;
    if (this.upgradeOkAt == null) this.upgradeOkAt = Date.now();
    try {
      const errs = [];
      for (const t of this.upgradeTargets()) { try { await this.upgradeWatch(t); } catch (e) { errs.push(`${t.Name}: ${e.message}`); } }
      if (errs.length) throw new Error(errs.join('\n'));
      this.upgradeOkAt = Date.now();
    } catch (e) {
      this.logEvery('upgrade-watch', 3600e3, 'upgrade watch check failed (will retry): ' + e.message);
      if (Date.now() - this.upgradeOkAt > 3600e3) { const which = /^Pool:/m.test(e.message) || !/Baskets:/.test(e.message) ? 'Pool' : 'Baskets'; await this.notifier.send('alert', 'upgrade-watch-broken', which + ' upgrade watch is NOT working', `The bot could not check the ${which === 'Pool' ? 'pool' : 'Baskets'} contract for upgrades, or could not email you about one, for over an hour. The error itself is only in the bot window and bot.log (never in this email: alert emails can become public, and a node error can carry the node's address or key). Check the bot window and its internet connection.`, 6 * 3600e3).catch(() => {}); }
    } finally { this.upgradeBusy = false; }
  }
  async upgradeWatch(t = this.upgradeTargets()[0]) {
    const c = this.cfg.upgradeWatch || {};
    const { contract, name: n, Name: N } = t;
    if (c.enabled === false || !this.chain.upgradeState) return;
    if (t.kind === 'pool' && !(this.cfg.ownPools || {}).contract) this.logEvery('upgrade-nocontract', 24 * 3600e3, `ownPools.contract is empty in config.json: the upgrade watch checks the live pool ${contract}`);
    let s = null; try { s = JSON.parse(fs.readFileSync(this.upgradeFile(t), 'utf8')); } catch (e) {}
    if (!s || typeof s !== 'object' || s.contract !== contract) s = { contract };
    const when = ms => { const n = Number(ms); return n > 0 ? new Date(n).toLocaleString('en-US', { timeZone: c.timeZone || 'America/New_York', dateStyle: 'medium', timeStyle: 'short' }) + ` (${new Date(n).toISOString()})` : '-'; };
    const st = await this.chain.upgradeState(contract, undefined, t.kind);
    const alerts = [];
    const panel = 'https://afewpools.com/#pools';
    if (!s.started) {
      alerts.push({ key: 'start', title: `${N} upgrade watch is ON`,
        body: `The bot now checks ${n} contract \`${contract}\` every ${c.everyMin ?? 5} minutes and emails you about any upgrade announcement, cancellation, or code change.\n\n` +
          `Code hash now: \`${st.hash || 'unknown'}\`\nPermissions: ${st.flags || 'unknown'}\n` +
          (st.announcedAt !== '0' ? `\n**An upgrade is announced right now** (at ${when(st.announcedAt)}; upload allowed ${when(st.allowedFrom)} to ${when(st.allowedUntil)}). If that wasn't you, cancel it in the Owner panel: ${panel}` : 'No upgrade is announced.') });
    } else {
      if (st.announcedAt !== s.announcedAt) {
        if (st.announcedAt !== '0') alerts.push({ key: 'ann:' + st.announcedAt, title: `ALERT: ${n} upgrade ANNOUNCED`,
          body: `An upgrade of ${n} contract \`${contract}\` was announced at ${when(st.announcedAt)}. New code can be uploaded from ${when(st.allowedFrom)} until ${when(st.allowedUntil)}.\n\n**If you did not do this, cancel it now** in the Owner panel (${panel}) and keep the contract key offline.` });
        else alerts.push({ key: 'cancel:' + s.announcedAt, title: t.kind === 'baskets' ? 'Baskets upgrade window closed' : 'Pool upgrade announcement cancelled',
          body: t.kind === 'baskets' ? `The upgrade window of Baskets contract \`${contract}\` (announced ${when(s.announcedAt)}) is now closed: cancelled, used by an upload, or the owner role moved. Any upload shows as a code change.`
            : `The upgrade announcement of pool contract \`${contract}\` (made ${when(s.announcedAt)}) is now cancelled.` });
      }
      // keyed by old -> new and the time: a change back to code seen before (A -> B -> A -> B) emails every time (AB-047)
      if (st.hash && s.hash && st.hash !== s.hash) alerts.push({ key: `hash:${s.hash}>${st.hash}@${Date.now()}`, title: `ALERT: ${n} contract CODE CHANGED`,
        body: `The code of ${n} contract \`${contract}\` changed.\n\nOld hash: \`${s.hash}\`\nNew hash: \`${st.hash}\`\nPermissions: ${st.flags}\n\n**If you did not upload this, stop using the ${n} and check it now.**` });
      else if (st.flags && s.flags && st.flags !== s.flags) alerts.push({ key: `flags:${s.flags}>${st.flags}@${Date.now()}`, title: `ALERT: ${n} contract permissions changed`,
        body: `The permission flags of ${n} contract \`${contract}\` changed.\n\nBefore: ${s.flags}\nNow: ${st.flags}` });
    }
    // events in the contract's history since the last check
    const h = await this.chain.upgradeEvents(contract, s.seq ?? null);
    s.seen = Array.isArray(s.seen) ? s.seen.slice(-50) : [];
    for (const e of h.events) {
      const key = `ev:${e.tx}:${e.name}`;
      if (s.seen.includes(key)) continue;
      s.seen.push(key);
      const a = e.args || {};
      if (e.name === 'upload_contract') alerts.push({ key, title: `ALERT: new code UPLOADED to the ${n} contract`, body: `Transaction ${e.tx} uploaded new code to ${n} contract \`${contract}\`.\n\n**If you did not do this, stop using the ${n} and check it now.**` });
      else if (e.name === 'pool.upgrade_delay_event') alerts.push({ key, title: 'Pool upgrade delay switched ON', body: `The 48-hour upgrade delay of pool contract \`${contract}\` is now on (transaction ${e.tx}).` });
      // Baskets: an upgrade event with announced_at 0 closes the window (cancel, an upload used it up, or a handover)
      else if (a.cancelled || (e.name === 'baskets.upgrade_event' && !Number(a.announced_at || 0))) {
        // the same cancel seen in get_upgrade this check already has its email (one cancel = one email). The
        // contract's cancel event carries no announced_at (always 0), so it is keyed by its transaction.
        if (alerts.some(x => String(x.key).startsWith('cancel:'))) continue;
        alerts.push({ key, title: t.kind === 'baskets' ? 'Baskets upgrade window closed (on chain)' : 'Pool upgrade announcement cancelled (on chain)', body: t.kind === 'baskets' ? `Transaction ${e.tx} closed the upgrade window of Baskets contract \`${contract}\`.` : `Transaction ${e.tx} cancelled the upgrade announcement of pool contract \`${contract}\`.` });
      } else alerts.push({ key: a.announced_at ? 'ann:' + String(a.announced_at) : key, title: `ALERT: ${n} upgrade ANNOUNCED (on chain)`, body: `Transaction ${e.tx} announced an upgrade of ${n} contract \`${contract}\` at ${when(a.announced_at)}; upload allowed ${when(a.allowed_from || a.announced_at)} to ${when(a.allowed_until)}.\n\n**If you did not do this, cancel it now** in the Owner panel (${panel}).` });
    }
    // every alert waits in `pending` (saved) until its email is really sent, so a GitHub hiccup never loses one;
    // the same announcement seen both ways (state and event) has one key, so it is one email
    s.pending = Array.isArray(s.pending) ? s.pending : [];
    for (const al of alerts) {
      if (s.pending.some(p => p.key === al.key) || s.seen.includes('sent:' + al.key)) continue;
      s.pending.push(al);
      this.log(`UPGRADE WATCH: ${al.title}`);
      this.record({ kind: 'upgrade-watch', title: al.title, contract });
    }
    Object.assign(s, { started: true, announcedAt: st.announcedAt, hash: st.hash || s.hash || '', flags: st.flags || s.flags || '', seq: h.next ?? s.seq ?? null, checkedAt: Date.now() });
    const save = () => fs.writeFileSync(this.upgradeFile(t), JSON.stringify(s)); // a failed save is an error (never a silent resend loop)
    save();
    const left = [];
    for (const al of s.pending) {
      let ok = false;
      try { ok = await this.notifier.send('alert', 'upgrade:' + al.key, al.title, al.body, 0); } catch (e) { this.log('upgrade alert email failed: ' + e.message); }
      if (ok) s.seen.push('sent:' + al.key); else left.push(al);
    }
    s.pending = left; s.seen = s.seen.slice(-100);
    save();
    if (left.length) throw new Error(`${left.length} upgrade alert email(s) not sent yet; retrying every check`);
    if (!st.hash) throw new Error(`could not read the ${n} contract code hash from any node`);
    return alerts.length;
  }

  // ---- Aggregator fees ----
  // Swaps on the website that don't use A Few Pools send 0.1% of what the trader pays to this bot, inside the
  // trader's own transaction (a plain transfer, so it can't make their swap fail). KOIN counts as earned right
  // away. Any other token is owed: converted to KOIN by the best route (up to 3 hops, KoinDX and our pools) once
  // its waiting fees are worth at least aggFees.minConvertKoin (default 1, Carl 2026-12-04), all such tokens in one
  // transaction; if the chain refuses, it tries again later. A small pile keeps waiting for more fees (it is only let
  // go to make room in a full list, or after aggFees.dropAfterHours if the owner sets it). Fees in a token the owner
  // keeps (aggFees.keepTokens, default UP: a loop token) are never sold: they wait in `kept` and go into your pools
  // once one of them holds that token. Only the fee amounts are ever converted, never the bot's own tokens (e.g. its UP).
  aggFile() { return path.join(this.dataDir, 'agg-fees.json'); }
  get agg() {
    if (!this._agg) { try { this._agg = JSON.parse(fs.readFileSync(this.aggFile(), 'utf8')); } catch (e) { this._agg = {}; } }
    const a = this._agg; a.seq = a.seq ?? 0; a.owed = a.owed || {}; a.parked = a.parked || {}; a.koin = a.koin || '0'; a.converted = a.converted || {};
    a.small = a.small || {}; // token -> when its waiting amount was first seen worth less than the conversion minimum
    a.unpriced = a.unpriced || {}; // token -> since when it has had no price (no route, or none left in the wallet)
    a.kept = a.kept || {}; // token -> fees in a kept token (aggFees.keepTokens): never sold
    return a;
  }
  saveAgg() { try { fs.writeFileSync(this.aggFile(), JSON.stringify(this._agg)); } catch (e) {} }
  // A token the bot trusts enough to hold and convert: KOIN, VHP, a token on KoinDX's list, or one the owner
  // put in loops.allowTokens. Anything else is never booked and never converted (its code would run inside a
  // transaction the bot signs).
  aggTrusted(id, listed) {
    return id === ADDR.KOIN || id === ADDR.VHP || listed.has(id) || (this.cfg.loops.allowTokens || []).includes(id);
  }
  // tokens whose fees are kept as they are, never sold. UP is ALWAYS kept (owner rule: never sell UP, AB-048), whatever
  // keepTokens says; a known symbol (UP, vETH, RLE...) is read as its address; anything else is ignored with a log line
  aggKeep() {
    const k = (this.cfg.aggFees || {}).keepTokens, out = new Set([ADDR_UP]);
    for (const x of Array.isArray(k) ? k : []) {
      const s = String(x || '').trim();
      const id = /^1[1-9A-HJ-NP-Za-km-z]{25,34}$/.test(s) ? s : Object.keys(SYMS).find(a => /^1/.test(a) && SYMS[a].toLowerCase() === s.toLowerCase());
      if (id) out.add(id);
      else this.logEvery('keep-bad', 24 * 3600e3, 'aggFees.keepTokens has an entry that is not a token address or a known symbol, so it is ignored (UP is always kept)');
    }
    return out;
  }
  // Piles let go under the old rule (worth under the minimum for a day) are booked again ONCE so they are sold when
  // worth the minimum. Only amounts the ledger says were such fees, each capped at what the wallet holds now. A token
  // already rebooked (an `agg-rebook` ledger line) is never booked again, even if agg-fees.json is lost; a pile that
  // doesn't fit in a full list is tried again next check, and only when every pile is in is the rebook marked done.
  async aggRebook(keep, poolTokens) {
    const a = this.agg; if (a.rebooked) return;
    const back = new Map(), done = new Set();
    let lines = []; try { lines = fs.readFileSync(path.join(this.dataDir, 'ledger.jsonl'), 'utf8').split('\n'); } catch (e) {}
    for (const l of lines) {
      let r; try { r = l && JSON.parse(l); } catch (e) { continue; }
      if (!r || typeof r.token !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{25,40}$/.test(r.token)) continue;
      if (r.kind === 'agg-rebook') { done.add(r.token); continue; }
      if (r.kind !== 'agg-drop' || typeof r.why !== 'string' || !/ for a day$/.test(r.why) || !/^\d{1,40}$/.test(String(r.amount || ''))) continue;
      if (r.token === ADDR.KOIN || r.token === ADDR.VHP || keep.has(r.token) || poolTokens.has(r.token) || (this.cfg.loops.allowTokens || []).includes(r.token)) continue;
      back.set(r.token, (back.get(r.token) || 0n) + BigInt(r.amount));
    }
    let all = true;
    for (const [token, sum] of back) {
      if (done.has(token)) continue;
      // only with room in the list: rebooking never pushes out another pile
      if (!a.owed[token] && Object.keys(a.owed).length >= AGG_MAX_TOKENS) { all = false; continue; }
      const free = await this.chain.balance(token, this.address) - BigInt(a.owed[token] || 0); // not counted twice
      const v = sum < free ? sum : free;
      if (v <= 0n) { this.record({ kind: 'agg-rebook', token, amount: '0' }); continue; }
      if (!this.aggOwe(token, v)) { all = false; continue; }
      this.saveAgg(); // owed saved before the ledger line: a crash in between can't book it twice (it is in owed already)
      this.record({ kind: 'agg-rebook', token, amount: v.toString() });
    }
    if (all) { a.rebooked = true; this.saveAgg(); }
  }
  // smallest KOIN value of one token's waiting fees worth converting (a conversion costs mana; dust never is)
  aggFloor() { const c = this.cfg.aggFees || {}; const k = Number(c.minConvertKoin ?? AGG_MIN_CONVERT_KOIN); return fromK(Number.isFinite(k) && k >= 0 ? k : AGG_MIN_CONVERT_KOIN); }
  // The one fee in a transaction someone else paid for, or null. It counts only when ALL of these hold:
  //  - the transaction calls the KoinDX router or our pool (that is what the website builds);
  //  - it has a token.transfer OPERATION of a trusted token whose arguments decode with the token ABI AND
  //    re-encode to exactly the same bytes (no unknown fields, no over-long numbers, no repeated fields), from the
  //    payer to the bot;
  //  - that token's OWN token.transfer_event (source = the token, so no other contract can fake it) says the same
  //    from, to and amount: the amount booked is what the token itself reports it moved.
  // At most one fee per token per transaction, and at most AGG_FEES_PER_TX tokens (the website sends one transfer per
  // fee token: a rebalance or dust sweep can pay in a few, e.g. UP before the swaps and KOIN after them).
  async aggFeesOf(t, me, swapIds, listed) {
    if (!t || !t.receipt || !t.transaction || t.receipt.reverted) return [];
    const payer = t.transaction.header && t.transaction.header.payer;
    if (!payer || payer === me || t.receipt.payer !== payer) return [];
    const ops = (t.transaction.operations || []).map(o => o.call_contract).filter(Boolean);
    if (!ops.some(c => swapIds.has(c.contract_id))) return [];
    const events = (t.receipt.events || []).filter(e => e && e.name === 'token.transfer_event');
    const out = [], seen = new Set();
    for (const c of ops) {
      if (out.length >= AGG_FEES_PER_TX) break;
      if (Number(c.entry_point) !== TRANSFER_EP) continue;
      const token = c.contract_id;
      if (seen.has(token) || !this.aggTrusted(token, listed)) continue;
      const arg = await strictToken(c.args, 'transfer_arguments');
      if (!arg || arg.from !== payer || arg.to !== me) continue;
      const value = BigInt(arg.value || 0); if (value <= 0n) continue;
      for (const e of events) {
        if (e.source !== token) continue;
        const ev = await strictToken(e.data, 'transfer_event');
        if (ev && ev.from === payer && ev.to === me && BigInt(ev.value || 0) === value) { out.push({ token, value, tx: t.transaction.id }); seen.add(token); break; }
      }
    }
    return out;
  }
  async aggFeeOf(t, me, swapIds, listed) { return (await this.aggFeesOf(t, me, swapIds, listed))[0] || null; }
  // a non-KOIN fee waits in `owed` until it is converted. When the list is full, the oldest entry already found to
  // be worth less than the conversion minimum makes room, or else the one longest without any price, so dust or
  // unpriceable tokens can never lock out a real fee.
  aggOwe(token, value) {
    const a = this.agg;
    if (!a.owed[token] && Object.keys(a.owed).length >= AGG_MAX_TOKENS) {
      const oldest = m => Object.keys(a.owed).filter(x => m[x]).sort((x, y) => m[x] - m[y])[0];
      const small = oldest(a.small) || oldest(a.unpriced);
      if (!small) { this.logEvery('agg-cap', 3600e3, `aggregator fee: ${AGG_MAX_TOKENS} different tokens already waiting; ${token} not booked`); return false; }
      // AB-059: a pile pushed out to make room is remembered, so dust in many tokens can't make a real pile vanish:
      // it comes back when the list has room again (aggEvictedBack), never more than the wallet holds
      const amt = a.owed[small];
      this.aggDrop(small, 'made room for a new fee token');
      a.evicted = a.evicted || {};
      a.evicted[small] = (BigInt(a.evicted[small] || 0) + BigInt(amt || 0)).toString();
      const ks = Object.keys(a.evicted); if (ks.length > 200) delete a.evicted[ks[0]];
    }
    a.owed[token] = (BigInt(a.owed[token] || 0) + value).toString();
    return true;
  }
  // AB-059: piles pushed out earlier come back while the list has room: only tokens that are still converted (not
  // KOIN, VHP, kept, pool or loop tokens), and never more than the wallet holds beyond what is already booked
  async aggEvictedBack(keep = this.aggKeep(), poolTokens = new Set()) {
    const a = this.agg;
    for (const token of Object.keys(a.evicted || {})) {
      const skip = token === ADDR.KOIN || token === ADDR.VHP || keep.has(token) || poolTokens.has(token) || (this.cfg.loops.allowTokens || []).includes(token);
      if (skip) { delete a.evicted[token]; this.saveAgg(); continue; }
      if (!a.owed[token] && Object.keys(a.owed).length >= AGG_MAX_TOKENS) break;
      let bal; try { bal = await this.chain.balance(token, this.address); } catch (e) { continue; }
      const free = bal - BigInt(a.owed[token] || 0) - BigInt(a.kept[token] || 0) - this.claimedOf(token);
      const sum = BigInt(a.evicted[token]); delete a.evicted[token];
      const v = sum < free ? sum : free;
      if (v > 0n) a.owed[token] = (BigInt(a.owed[token] || 0) + v).toString();
      this.saveAgg(); // saved before the ledger line (a crash in between can't book it twice)
      if (v > 0n) this.record({ kind: 'agg-evicted-back', token, amount: v.toString() });
    }
  }
  aggDrop(token, why) {
    const a = this.agg;
    this.record({ kind: 'agg-drop', token, amount: a.owed[token], why });
    this.log(`aggregator fee: stopped tracking ${symOf(token)} (${why}); those tokens stay in the wallet`);
    delete a.owed[token]; delete a.small[token]; delete a.unpriced[token]; delete a.parked[token];
  }
  // find fee payments in the bot's history (irreversible blocks only, so a fork can't book a fee twice or one that
  // vanished). One ledger line per token per page of history, however many fees: the ledger can't be flooded.
  async aggScan() {
    const a = this.agg, me = this.address, swapIds = new Set([ADDR.PERIPHERY, (this.cfg.ownPools || {}).contract].filter(Boolean));
    const listed = await this.aggListed();
    // tokens that one of your pools holds (besides KOIN): their fees go into the pools as they are, not into KOIN
    const poolTokens = await this.ownPoolTokens();
    // fees booked for conversion before this rule (or before that pool existed) move to the reinvest pile
    // (taken out of `owed` and saved FIRST: a restart in between can only leave those tokens unbooked in the wallet,
    // never count them twice, so trading stock can never be mistaken for fees)
    const moved = [], keep = this.aggKeep();
    for (const token of Object.keys(a.kept)) if (poolTokens.has(token)) { moved.push([token, a.kept[token]]); delete a.kept[token]; }
    for (const token of Object.keys(a.owed)) if (!poolTokens.has(token) && keep.has(token)) {
      a.kept[token] = (BigInt(a.kept[token] || 0) + BigInt(a.owed[token])).toString();
      this.record({ kind: 'agg-kept', token, amount: a.owed[token] });
      delete a.owed[token]; delete a.small[token]; delete a.unpriced[token]; delete a.parked[token];
    }
    for (const token of Object.keys(a.owed)) if (poolTokens.has(token)) {
      moved.push([token, a.owed[token]]);
      delete a.owed[token]; delete a.small[token]; delete a.unpriced[token]; delete a.parked[token];
    }
    this.saveAgg();
    if (moved.length) {
      for (const [token, amount] of moved) { this.addClaimed(token, BigInt(amount)); this.record({ kind: 'agg-to-pools', token, amount }); }
    }
    for (let page = 0; page < 20; page++) {
      const vals = await this.chain.accountHistory(me, a.seq, 500);
      const got = new Map();
      for (const v of vals) {
        a.seq = Number(v.seq_num) + 1;
        for (const fee of await this.aggFeesOf(v.trx, me, swapIds, listed)) {
          const g = got.get(fee.token) || { amount: 0n, n: 0, txs: [] };
          g.amount += fee.value; g.n++; if (g.txs.length < 5) g.txs.push(fee.tx);
          got.set(fee.token, g);
        }
      }
      for (const [token, g] of got) {
        const toPool = token !== ADDR.KOIN && token !== ADDR.VHP && poolTokens.has(token);
        const kept = token !== ADDR.KOIN && token !== ADDR.VHP && !toPool && keep.has(token);
        if (kept) a.kept[token] = (BigInt(a.kept[token] || 0) + g.amount).toString();
        else if (token !== ADDR.KOIN && token !== ADDR.VHP && !toPool && !this.aggOwe(token, g.amount)) continue;
        this.record({ kind: 'agg-fee', token, amount: g.amount.toString(), fees: g.n, tx: g.txs[0], ...(g.n > 1 ? { txs: g.txs } : {}), ...(toPool ? { to: 'pools' } : kept ? { to: 'kept' } : {}) });
        if (token === ADDR.KOIN) { a.koin = (BigInt(a.koin) + g.amount).toString(); this.addEarned(g.amount, 'aggregator fee'); }
        // a token one of your pools holds waits with the claimed owner fees and is reinvested with them
        if (toPool) this.addClaimed(token, g.amount);
        // VHP goes to the producer with the next sweep, like all VHP
      }
      this.saveAgg();
      if (vals.length < 500) break;
    }
    await this.aggRebook(keep, poolTokens);
    await this.aggEvictedBack(keep, poolTokens);
  }
  // every token (other than KOIN) that one of your pools holds
  async ownPoolTokens() {
    const out = new Set();
    for (const pr of await this.ownPairs()) for (const t of pr || []) { const id = t === 'koin' ? ADDR.KOIN : t === 'vhp' ? ADDR.VHP : t; if (id !== ADDR.KOIN && id !== ADDR.VHP) out.add(id); }
    return out;
  }
  // the KoinDX token list and pair list, read once per aggregator check (not once per token)
  async aggListed() { if (!this._aggRun || !this._aggRun.listed) { this._aggRun = this._aggRun || {}; this._aggRun.listed = await (this._fetchListed || fetchListed)(); } return this._aggRun.listed; }
  async aggPairs() { if (!this._aggRun || !this._aggRun.pairs) { this._aggRun = this._aggRun || {}; this._aggRun.pairs = await (this._fetchPairs || fetchPairs)(); } return this._aggRun.pairs; }
  // Converts every owed fee token worth at least the minimum to KOIN, all together in ONE transaction (so the
  // cost is one transaction's mana however many tokens are waiting). If the chain refuses the batch, each token
  // is tried on its own so one bad token can't hold up the rest; a refused token waits 30 minutes.
  async aggConvert() {
    const a = this.agg, c = this.cfg.aggFees || {};
    const listed = await this.aggListed();
    // entries booked before this check existed (or no longer listed) are dropped, never converted
    const keep = this.aggKeep();
    for (const token of Object.keys(a.owed)) if (!this.aggTrusted(token, listed)) { this.record({ kind: 'agg-drop', token, amount: a.owed[token] }); this.log(`aggregator fee: dropped ${token} (not a trusted token)`); delete a.owed[token]; }
    this.saveAgg();
    if (!Object.keys(a.owed).length) return;
    // value every waiting token first (reads only): below the minimum it waits for more fees, and after a day
    // below it, it stops being tracked, so dust never makes the bot sign anything and never fills the list
    const dropH = Number(c.dropAfterHours ?? 0); // unset or 0: a small pile keeps waiting (Carl 2026-12-04)
    const floor = this.aggFloor(), dropMs = Number.isFinite(dropH) && dropH > 0 ? dropH * 3600e3 : Infinity;
    const items = [];
    for (const [token, owedS] of Object.entries(a.owed)) {
      const owed = BigInt(owedS); if (owed <= 0n) { delete a.owed[token]; delete a.small[token]; delete a.unpriced[token]; continue; }
      if ((a.parked[token] || 0) > Date.now()) continue;
      if (keep.has(token)) continue; // a kept token is never sold (moved to `kept` by the next scan)
      const have = await this.chain.balance(token, this.address);
      const amt = owed < have ? owed : have;
      const route = amt > 0n ? await this.aggRoute(token, amt) : null;
      // no price right now (API down, no route, or the wallet no longer holds it): value unknown, so it just waits;
      // only an amount actually priced under the minimum counts toward the one-day drop
      if (!route) {
        a.unpriced[token] = a.unpriced[token] || Date.now();
        if (Date.now() - a.unpriced[token] >= AGG_UNPRICED_DAYS * 864e5) { this.aggDrop(token, `no price for ${AGG_UNPRICED_DAYS} days`); continue; }
        this.logEvery('agg-noroute:' + token, 3600e3, `aggregator fee: no route to KOIN for ${symOf(token)} right now; it waits`); continue;
      }
      delete a.unpriced[token];
      const out = route.plan.amountOut;
      if (out < floor) {
        a.small[token] = a.small[token] || Date.now();
        if (Date.now() - a.small[token] >= dropMs) { this.aggDrop(token, `worth under ${toK(floor)} KOIN for ${Math.round(dropMs / 3600e3)} hours`); continue; }
        this.logEvery('agg-small:' + token, 3600e3, `aggregator fee: ${symOf(token)} waits until it is worth ${toK(floor)} KOIN (now ~${toK(out).toFixed(6)})`);
        continue;
      }
      delete a.small[token];
      const minOut = out * BigInt(10000 - Math.round((c.slippagePct ?? 1) * 100)) / 10000n;
      if (minOut <= 0n) continue;
      route.plan.segs[route.plan.segs.length - 1].minOut = minOut;
      items.push({ token, amt, owed, minOut, ...route });
    }
    this.saveAgg();
    if (!items.length) return;
    // converting means calling that token's code from a transaction the bot signs: only with the Bot Guard on
    if (!this.guardOn) { this.logEvery('agg-guard', 3600e3, 'aggregator fee tokens wait: the Bot Guard is off'); return; }
    const w = await this.wallet(); if (this.manaHeld(w, 'Fee conversion')) return;
    const opsFor = async it => {
      const ops = [];
      for (const sg of it.plan.segs) {
        const spender = sg.venue === 'own' ? ownParts(sg.pool).c : ADDR.PERIPHERY;
        ops.push(await this.spendOp(sg.tokens[0], spender, sg.venue === 'own' ? spender : sg.hops[0].pool, sg.amountIn));
        ops.push(sg.venue === 'own' ? await this.chain.ownSwapOp(spender, this.address, sg.tokens[0], sg.tokens[1], sg.amountIn, sg.minOut)
          : await this.chain.swapOp(this.address, sg.amountIn, sg.minOut, sg.tokens));
      }
      return ops;
    };
    const done = (list, tx) => {
      for (const it of list) {
        const left = it.owed - it.amt; if (left > 0n) a.owed[it.token] = left.toString(); else delete a.owed[it.token];
        a.koin = (BigInt(a.koin) + it.plan.amountOut).toString();
        a.converted[it.token] = (BigInt(a.converted[it.token] || 0) + it.amt).toString();
        this.addEarned(it.minOut, 'aggregator fee');
        this.record({ kind: 'agg-convert', token: it.token, amount: it.amt.toString(), koin: toK(it.plan.amountOut), path: [it.hops[0].from, ...it.hops.map(h => h.to)], tx: tx.id });
      }
      this.saveAgg();
      this.log(`aggregator fees converted: ${list.length} token(s) -> ~${toK(list.reduce((s2, it) => s2 + it.plan.amountOut, 0n)).toFixed(6)} KOIN`, { tx: tx.id });
    };
    const trySend = async list => {
      const ops = []; for (const it of list) ops.push(...await opsFor(it));
      try { return await this.sign(ops, BIG_TX_MANA); }
      catch (e) { const msg = String(e && e.message ? e.message : e); if (TRANSPORT.test(msg)) throw e; return { refused: msg }; }
    };
    const tx = await trySend(items);
    if (!tx.refused) return done(items, tx);
    if (items.length === 1) {
      a.parked[items[0].token] = Date.now() + 30 * 60e3; this.saveAgg();
      return this.log(`aggregator fee conversion refused (nothing moved), retry in 30 min: ${items[0].token} ${tx.refused.slice(0, 200)}`);
    }
    for (const it of items) {
      const t1 = await trySend([it]);
      if (!t1.refused) done([it], t1);
      else { a.parked[it.token] = Date.now() + 30 * 60e3; this.saveAgg(); this.log(`aggregator fee conversion refused (nothing moved), retry in 30 min: ${it.token} ${t1.refused.slice(0, 200)}`); }
    }
  }
  // best route from `token` to KOIN on live reserves: candidate paths from the API numbers, the top few re-priced
  async aggRoute(token, amt) {
    const listed = await this.aggListed();
    if (!this.aggTrusted(token, listed)) return null;
    const pools = [...await this.aggPairs(), ...(this.cfg.ownPools && this.cfg.ownPools.contract ? await this.chain.ownPools(this.cfg.ownPools.contract, await this.ownPairs()) : [])]
      .filter(p => p.r0 > 0 && p.r1 > 0 && (p.usd ?? 0) >= 5);
    const known = id => id === 'koin' || listed.has(id) || (this.cfg.loops.allowTokens || []).includes(id);
    const adj = new Map();
    for (const p of pools) for (const [x, y, rate] of [[p.t0, p.t1, p.r1 / p.r0], [p.t1, p.t0, p.r0 / p.r1]]) { if (!adj.has(x)) adj.set(x, []); adj.get(x).push({ p, from: x, to: y, rate }); }
    const paths = [];
    const walk = (at, path, seen, rate) => {
      if (path.length >= 3) return;
      for (const e of adj.get(at) || []) {
        if (seen.has(e.to)) continue;
        const r = rate * e.rate * (1 - (e.p.feeBps ?? 25) / 10000);
        if (e.to === 'koin') { paths.push({ edges: [...path, e], r }); continue; }
        if (!(this.unlistedAllowed() || known(e.to))) continue; // middle tokens: listed only unless the Bot Guard is on
        walk(e.to, [...path, e], new Set([...seen, e.to]), r);
      }
    };
    walk(token, [], new Set([token]), 1);
    if (!paths.length) return null;
    paths.sort((x, y) => y.r - x.r);
    let best = null;
    for (const pth of paths.slice(0, 5)) {
      const hops = [];
      for (const e of pth.edges) {
        const r = await this.chain.reserves(e.p.id);
        const fwd = (await this.chain.token0(e.p.id)) === (e.from === 'koin' ? ADDR.KOIN : e.from === 'vhp' ? ADDR.VHP : e.from);
        hops.push({ rin: fwd ? r.a : r.b, rout: fwd ? r.b : r.a, fwd, pool: e.p.id, venue: e.p.venue, feeBps: e.p.feeBps ?? 25, from: e.from, to: e.to });
      }
      const plan = this.planSegments(hops, amt);
      if (plan && plan.amountOut > 0n && (!best || plan.amountOut > best.plan.amountOut)) best = { plan, hops };
    }
    return best;
  }
  async aggCheck() {
    const c = this.cfg.aggFees || {};
    if (!this.live || c.enabled === false || !this.chain.accountHistory) return;
    if (await this.isPaused()) return;
    if (Date.now() - (this.lastAgg || 0) < (c.checkEveryMin ?? 10) * 60e3) return;
    this.lastAgg = Date.now();
    this._aggRun = {}; // fresh token list and pair list for this check, read at most once each
    try { await this.aggScan(); await this.aggConvert(); } finally { this._aggRun = null; }
  }

  // KOIN the bot has EARNED (KOIN fees claimed + loop profits) and not yet put into the pools.
  // Only this KOIN is ever added as liquidity: the KOIN you deposit for the bot is never used for that.
  earnedFile() { return path.join(this.dataDir, 'earned.json'); }
  get earned() {
    if (this._earned === undefined) { try { this._earned = BigInt(JSON.parse(fs.readFileSync(this.earnedFile(), 'utf8')).koin); } catch (e) { this._earned = 0n; } }
    return this._earned;
  }
  set earned(v) { this._earned = v < 0n ? 0n : v; try { fs.writeFileSync(this.earnedFile(), JSON.stringify({ koin: this._earned.toString(), at: new Date().toISOString() })); } catch (e) {} }
  addEarned(v, why) { if (v > 0n) { this.earned = this.earned + v; this.record({ kind: 'earned', koin: toK(v), why, total: toK(this.earned) }); } }

  // Fee tokens (not KOIN) claimed from the pools and not yet reinvested, per token. Only these are ever put back
  // into the pools, never the rest of the bot's balance of that token.
  claimedFile() { return path.join(this.dataDir, 'claimed.json'); }
  get claimed() {
    if (!this._claimed) { try { this._claimed = JSON.parse(fs.readFileSync(this.claimedFile(), 'utf8')); } catch (e) { this._claimed = {}; } }
    return this._claimed;
  }
  claimedOf(token) { return BigInt(this.claimed[token] || 0); }
  setClaimed(token, v) { const c = this.claimed; if (v > 0n) c[token] = v.toString(); else delete c[token]; try { fs.writeFileSync(this.claimedFile(), JSON.stringify(c)); } catch (e) {} }
  addClaimed(token, v) { if (v > 0n) this.setClaimed(token, this.claimedOf(token) + v); }

  // Puts the waiting fee tokens (claimed owner fees and website swap fees in your pools' tokens) into your pools
  // on its own schedule (fees.reinvestEveryMin, default 60), not only right after an owner-fee claim. One add is
  // sent only when it is worth at least fees.reinvestMinKoin (default 20 KOIN), so dust never costs mana.
  async reinvestCheck() {
    const f = this.cfg.fees || {}, op = this.cfg.ownPools || {};
    if (!this.live || f.enabled === false || f.compound === false || !op.contract) return null;
    if (await this.isPaused()) return null;
    const every = Number(f.reinvestEveryMin ?? 60);
    if (Date.now() - (this.lastReinvest || 0) < (Number.isFinite(every) && every >= 5 ? every : 60) * 60e3) return null;
    this.lastReinvest = Date.now();
    if (!Object.keys(this.claimed).length) return null;
    if (this.manaHeld(await this.wallet(), 'Fee reinvesting')) { this.lastReinvest = 0; return null; }
    const min = Number(f.reinvestMinKoin ?? REINVEST_MIN_KOIN);
    const pools = await this.chain.ownFees(op.contract, await this.ownPairs());
    return this.compound(op, pools, fromK(Number.isFinite(min) && min >= 0 ? min : REINVEST_MIN_KOIN));
  }

  // Reinvest the claimed fees as liquidity. The LP shares go to fees.liquidityWallet if set (a wallet of yours,
  // so you can remove them any time from the pools page), otherwise they stay with the bot.
  // Rules: never sell KOIN for this (KOIN is only ever sold into VHP above the burn rate), and only EARNED KOIN
  // (fees + loop profits) goes into the KOIN pools, as much as is earned, no other cap.
  // - vETH/vUSDT, vETH/vUSDC: both sides come from fees.
  // - KOIN pools: the fee token is matched with earned KOIN. Unmatched leftovers wait for the next claim.
  // minKoin: skip an add worth less than this (in KOIN, valued with your own KOIN pools; unvalued = skipped)
  async compound(op, pools, minKoin = 0n) {
    if (await this.isPaused()) return;
    // KOIN value of an amount of a token, from your own KOIN/token pool (null when there is none)
    const koinOf = (t, v) => {
      if (t === ADDR.KOIN) return v;
      const kp = pools.find(q => (q.tokenA === ADDR.KOIN && q.tokenB === t) || (q.tokenB === ADDR.KOIN && q.tokenA === t));
      if (!kp || kp.reserveA === 0n || kp.reserveB === 0n) return null;
      return kp.tokenA === ADDR.KOIN ? v * kp.reserveA / kp.reserveB : v * kp.reserveB / kp.reserveA;
    };
    const f = this.cfg.fees || {};
    const sharesTo = f.liquidityWallet || undefined;
    for (const p of pools) {
      if (p.totalShares === 0n || p.reserveA === 0n || p.reserveB === 0n) continue;
      const koinSide = p.tokenA === ADDR.KOIN ? 'a' : p.tokenB === ADDR.KOIN ? 'b' : null;
      let a, b;
      if (!koinSide) {
        const [balA, balB] = await Promise.all([this.chain.balance(p.tokenA, this.address), this.chain.balance(p.tokenB, this.address)]);
        const ha = balA < this.claimedOf(p.tokenA) ? balA : this.claimedOf(p.tokenA);
        const hb = balB < this.claimedOf(p.tokenB) ? balB : this.claimedOf(p.tokenB);
        a = ha; b = p.reserveA > 0n ? ha * p.reserveB / p.reserveA : 0n;
        if (b > hb) { b = hb; a = hb * p.reserveA / p.reserveB; }
      } else {
        const other = koinSide === 'a' ? p.tokenB : p.tokenA;
        const bal = await this.chain.balance(other, this.address);
        const held = bal < this.claimedOf(other) ? bal : this.claimedOf(other);
        const rK = koinSide === 'a' ? p.reserveA : p.reserveB, rX = koinSide === 'a' ? p.reserveB : p.reserveA;
        let x = held, k = x * rK / rX;
        const spendable = this.loopSpendable(await this.wallet());
        const capK = this.earned < spendable ? this.earned : spendable;
        if (k > capK) { k = capK; x = k * rX / rK; }
        if (k <= 0n || x <= 0n) continue;
        if (koinSide === 'a') { a = k; b = x; } else { a = x; b = k; }
      }
      if (!a || !b || a <= 0n || b <= 0n) continue;
      const pk = p.tokenA + '/' + p.tokenB;
      if (minKoin > 0n && (this._reinvestParked || {})[pk] > Date.now()) continue; // refused recently: wait
      if (minKoin > 0n) {
        const va = koinOf(p.tokenA, a), vb = koinOf(p.tokenB, b);
        if (va == null || vb == null || va + vb < minKoin) continue;
      }
      const sa = a * p.totalShares / p.reserveA, sb = b * p.totalShares / p.reserveB;
      const minShares = (sa < sb ? sa : sb) * 995n / 1000n;
      if (minShares <= 0n) continue;
      let tx;
      try {
        tx = await this.sign([
          await this.spendOp(p.tokenA, op.contract, op.contract, a),
          await this.spendOp(p.tokenB, op.contract, op.contract, b),
          await this.chain.addLiquidityOp(op.contract, this.address, p.tokenA, p.tokenB, a, b, minShares, sharesTo),
        ], BIG_TX_MANA);
      } catch (e) {
        // on the schedule, a refused add waits 6 hours before that pool is tried again (no hourly mana burn)
        if (minKoin > 0n) { this._reinvestParked = this._reinvestParked || {}; this._reinvestParked[pk] = Date.now() + 6 * 3600e3; }
        throw e;
      }
      // only now that the chain accepted it: lower what is left to reinvest (a refused deposit keeps it all)
      for (const [t, v] of [[p.tokenA, a], [p.tokenB, b]]) {
        if (t === ADDR.KOIN) this.earned = this.earned - v;
        else this.setClaimed(t, this.claimedOf(t) - v);
      }
      this.record({ kind: 'compound', tokenA: p.tokenA, tokenB: p.tokenB, a: toK(a), b: toK(b), sharesTo, tx: tx.id });
      this.log(`REINVESTED fees into ${p.tokenA.slice(0, 6)}/${p.tokenB.slice(0, 6)} (shares to ${(sharesTo || 'the bot').slice(0, 8)}…)`, { tx: tx.id });
    }
  }

  // "I'm alive" numbers for the 30-minute status: how many price checks finished since the last report and when the
  // last one finished, so the bot page can tell "quiet" from "not checking at all". The trade levels and the gaps the
  // bot sees are never in the status (Carl 2026-12-04: the status is public; don't give away the thresholds).
  // The window starts when the bot starts (run()) and again at each report, so a bot stuck inside one check still
  // reports its minutes with 0 checks.
  watchWin() { return this.watch || (this.watch = { since: Date.now(), scans: 0, lastScanAt: null, errors: 0 }); }
  noteScan() { const w = this.watchWin(); w.scans++; w.lastScanAt = Date.now(); }
  watchReport() {
    const w = this.watchWin(); this.watch = null; this.watchWin(); // each report covers the time since the previous one
    return {
      minutes: Math.round((Date.now() - w.since) / 60e3), scans: w.scans, errors: w.errors,
      lastScanAt: w.lastScanAt ? new Date(w.lastScanAt).toISOString() : null,
    };
  }

  // Every 30 min: publish a small status (balances, today's results, node health) for the dashboard,
  // and so the alert job can email you if the bot goes quiet.
  async heartbeat() {
    let w = null, head = null;
    try { w = await this.wallet(); } catch (e) {}
    try { head = await this.chain.head(); } catch (e) {}
    const status = {
      at: new Date().toISOString(), mode: this.cfg.mode, address: this.address, producer: this.cfg.producerAddress,
      paused: !!(this.cfg.paused || fs.existsSync(this.stopFile) || (this.remotePause && this.remotePause.paused)),
      koin: w ? toK(w.koin) : null, vhp: w ? toK(w.vhp) : null, mana: w ? toK(w.mana) : null,
      // never publish node addresses (a remote node URL could hold a key); just say what kind of node it is
      node: head ? { height: head.height, lagSec: Math.round((Date.now() - head.time) / 1000), kind: nodeKind(head.node) } : null,
      today: this.todayTotals(), periods: this.periodTotals(), totals: this.summary(),
      version: this.installedVersion(), watch: this.watchReport(),
    };
    this.lastStatus = status;
    try { fs.writeFileSync(path.join(this.dataDir, 'status.json'), JSON.stringify(status, null, 2)); } catch (e) {}
    await this.notifier.send('heartbeat', 'hb', 'heartbeat', JSON.stringify(status), 0, { quiet: true });
  }

  // Which code this bot runs: the commit update-bot.bat last installed (data/installed.json), so the dashboard can
  // answer "is the bot up to date?". Only the commit id and install time are published (both public anyway).
  // null when the bot was installed some other way (e.g. a ZIP before update-bot.bat existed).
  installedVersion() {
    try {
      const v = JSON.parse(fs.readFileSync(path.join(this.dataDir, 'installed.json'), 'utf8'));
      if (!v || typeof v.commit !== 'string' || !/^[0-9a-f]{40}$/.test(v.commit)) return null;
      const at = typeof v.at === 'string' && !isNaN(Date.parse(v.at)) ? new Date(v.at).toISOString() : null;
      return { commit: v.commit, at };
    } catch (e) { return null; }
  }

  // Results over the last 24 h, 7 days, 30 days and since the first trade, from the ledger (this mode only).
  // Loop profits are kept per start token: KOIN loops in KOIN, UP loops in UP (never added together).
  periodTotals() {
    let rows = [];
    try { rows = fs.readFileSync(path.join(this.dataDir, 'ledger.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch (e) { return null; } }).filter(r => r && r.mode === this.cfg.mode); } catch (e) {}
    const now = Date.now();
    const one = days => {
      const since = days ? now - days * 864e5 : 0;
      const o = { buys: 0, koinOnVhp: 0, vhpGot: 0, extraVhp: 0, loops: 0, loopProfitKoin: 0, other: {} };
      for (const r of rows) {
        const t = new Date(r.t).getTime();
        if (!(t >= since)) continue;
        if (r.kind === 'vhp-buy') { o.buys++; o.koinOnVhp += +r.koinIn || 0; o.vhpGot += +r.vhpOut || 0; o.extraVhp += +r.extraVhp || 0; }
        else if (r.kind === 'loop') {
          const start = Array.isArray(r.path) ? r.path[0] : 'koin';
          if (start === 'koin') { o.loops++; o.loopProfitKoin += +r.profit || 0; }
          else { const x = o.other[start] = o.other[start] || { loops: 0, profit: 0 }; x.loops++; x.profit += +r.profit || 0; }
        }
      }
      return o;
    };
    const first = rows.find(r => r.kind === 'vhp-buy' || r.kind === 'loop');
    return { d1: one(1), d7: one(7), d30: one(30), all: one(0), since: first ? first.t : null };
  }

  todayTotals() {
    const d = this.periodTotals().d1;
    return { buys: d.buys, koinOnVhp: d.koinOnVhp, extraVhp: d.extraVhp, vhpSent: d.vhpGot, loops: d.loops, loopProfit: d.loopProfitKoin };
  }

  async dailyCheck() {
    const d = this.cfg.daily || {};
    if (d.enabled === false) return;
    const day = this.notifier.dailyDue(d.hour ?? 8, d.tz || 'America/New_York');
    if (!day) return;
    let balances;
    try { const w = await this.wallet(); balances = { koin: toK(w.koin), vhp: toK(w.vhp) }; } catch (e) {}
    const body = dailyReport(path.join(this.dataDir, 'ledger.jsonl'), this.summary(), { mode: this.cfg.mode, balances });
    await this.notifier.send('summary', 'daily-' + day, `Bot daily summary ${day}`, body);
    if (day.endsWith('-01')) {
      const d = new Date(day + 'T12:00:00Z'); d.setUTCMonth(d.getUTCMonth() - 1);
      const month = d.toISOString().slice(0, 7);
      const rep = monthlyReport(path.join(this.dataDir, 'ledger.jsonl'), path.join(this.dataDir, 'reports'), month);
      await this.notifier.send('summary', 'month-' + month, `Bot proof report ${month}`, rep.md);
    }
  }

  writeSummary() {
    try { fs.writeFileSync(path.join(this.dataDir, 'summary.json'), JSON.stringify(this.summary(), null, 2)); } catch (e) {}
    if (!this.live) this.savePaperState();
  }

  // Paper runs are chained (6-hour runs on GitHub). Carry the pretend balances and the moved pools over,
  // so a new run doesn't "buy" the same gap again that an earlier run already took.
  savePaperState() {
    const big = o => JSON.parse(JSON.stringify(o, (k, v) => typeof v === 'bigint' ? 'n' + v.toString() : v));
    try { fs.writeFileSync(path.join(this.dataDir, 'paper-state.json'), JSON.stringify(big({ paper: this.paper, shadow: [...this.shadow], stats: this.stats, at: new Date().toISOString() }))); } catch (e) {}
  }
  loadPaperState() {
    const file = path.join(this.dataDir, 'paper-state.json');
    if (!fs.existsSync(file)) return;
    try {
      const un = JSON.parse(fs.readFileSync(file, 'utf8'), (k, v) => typeof v === 'string' && /^n-?\d+$/.test(v) ? BigInt(v.slice(1)) : v);
      this.paper = un.paper; this.shadow = new Map(un.shadow); Object.assign(this.stats || (this.stats = {}), un.stats);
      this.carried = un.at;
    } catch (e) {}
  }
}

function readKey(cfg) {
  const f = path.resolve(__dirname, '..', cfg.keyFile || 'bot.key');
  if (process.env.BOT_WIF) return process.env.BOT_WIF;
  if (!fs.existsSync(f)) throw new Error(`Live mode needs the bot key in ${f} (run "npm run keygen").`);
  return fs.readFileSync(f, 'utf8');
}

// USD price of each token from KoinDX: its deepest pair's reserveUSD / 2 / its reserve. Cached 10 min.

// protobuf fields of an event's data (base64), and base58 for address bytes
const TRANSFER_EP = 0x27f576ca; // token.transfer
const AGG_FEES_PER_TX = 6;       // most fee transfers (different tokens) booked from one transaction
const AGG_MAX_TOKENS = 20;        // most different fee tokens waiting at once
const AGG_UNPRICED_DAYS = 7;    // a fee token with no price at all for this long stops being tracked
const REINVEST_MIN_KOIN = 20; // default fees.reinvestMinKoin: one liquidity add must be worth this much (mana)
const PEG_BAND_PCT = 10; // default loops.pegBandPct
const AGG_MIN_CONVERT_KOIN = 1; // default aggFees.minConvertKoin (Carl 2026-12-04; was 20). All ready piles go in one
                                // transaction, and mana is not spent: it recharges
const ADDR_UP = '17t977jJZ7DYKPQsjqtStbpvmde1DditXW'; // UP: a loop token; its fees are kept, never sold
// token arguments and events, read with the token ABI (koilib) and accepted only when they re-encode to the very
// same bytes. A hand-rolled reader once disagreed with the token's own reader (unknown fields, 65-bit numbers), so
// the bot booked amounts the token never moved.
// (addresses are read as raw bytes and shown in base58 by the bot itself, so the check never depends on koilib's
// address validation)
const U64 = { type: 'uint64', options: { jstype: 'JS_STRING' } };
const tokenSer = new Serializer({ nested: { afp: { nested: {
  transfer_arguments: { fields: { from: { type: 'bytes', id: 1 }, to: { type: 'bytes', id: 2 }, value: { ...U64, id: 3 }, memo: { type: 'string', id: 4 } } },
  transfer_event: { fields: { from: { type: 'bytes', id: 1 }, to: { type: 'bytes', id: 2 }, value: { ...U64, id: 3 }, memo: { type: 'string', id: 4 } } },
} } } }, { bytesConversion: false });
async function strictToken(b64, type) {
  try {
    const bytes = Buffer.from(String(b64 || '').replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    if (!bytes.length) return null;
    const d = await tokenSer.deserialize(bytes, 'afp.' + type);
    if (d.memo === '') delete d.memo; // koilib writes empty fields out; the token never does
    if (!Buffer.from(await tokenSer.serialize(d, 'afp.' + type)).equals(bytes)) return null;
    if (!d.from || !d.to || !d.from.length || !d.to.length) return null;
    return { from: utils.encodeBase58(new Uint8Array(d.from)), to: utils.encodeBase58(new Uint8Array(d.to)), value: String(d.value || '0') };
  } catch (e) { return null; }
}
const nodeKind = u => { try { const h = new URL(u).hostname; return /^(localhost|127\.|\[?::1\]?$|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h) ? 'local node' : 'public node'; } catch (e) { return 'node'; } };
let priceCache = { at: 0, map: new Map() };
async function priceBook() {
  if (Date.now() - priceCache.at < 600e3) return priceCache.map;
  const best = new Map();
  for (const p of await fetchPairs()) {
    for (const [id, r] of [[p.t0, p.r0], [p.t1, p.r1]]) {
      if (!(r > 0) || !(p.usd > 0)) continue;
      const cur = best.get(id);
      if (!cur || p.usd > cur.usd) best.set(id, { usd: p.usd, price: p.usd / 2 / r });
    }
  }
  const map = new Map([...best].map(([id, v]) => [id === 'koin' ? ADDR.KOIN : id === 'vhp' ? ADDR.VHP : id, v.price]));
  priceCache = { at: Date.now(), map };
  return map;
}
const usdOfWith = book => (tokenAddr, raw) => (book.get(tokenAddr) || 0) * Number(raw) / 1e8;

async function getJson(url, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url);
      if (!r.ok) throw new Error(`${r.status} ${url}`);
      return await r.json();
    } catch (e) { last = e; await new Promise(res => setTimeout(res, 500 * 3 ** i)); }
  }
  throw last;
}
async function fetchPairs() {
  const out = [];
  for (let page = 1; page < 12; page++) {
    const j = await getJson(`https://api.koindx.com/v2/pairs?pageSize=100&page=${page}`);
    if (!j.result || !j.result.length) break;
    for (const p of j.result) { learnSym(p.token0 && p.token0.id, p.token0 && p.token0.symbol); learnSym(p.token1 && p.token1.id, p.token1 && p.token1.symbol); }
    out.push(...j.result.map(p => ({ id: p.id, t0: p.token0.id, t1: p.token1.id, d0: +p.token0.decimals || 8, d1: +p.token1.decimals || 8, r0: +p.reserve0, r1: +p.reserve1, usd: +p.reserveUSD || 0 })));
    if (j.result.length < 100) break;
  }
  return out;
}
let listedCache = { at: 0, set: new Set(['koin', 'vhp']) };
async function fetchListed() {
  if (Date.now() - listedCache.at < 3600e3) return listedCache.set;
  try { listedCache = { at: Date.now(), set: new Set(((await getJson('https://tokens.koindx.com/mainnet.json')).tokens || []).map(t => { learnSym(t.address, t.symbol); return t.address; })) }; } catch (e) {}
  return listedCache.set;
}

module.exports = { KNOWN_CODE, Bot, priceBook, usdOfWith, symOf, learnSym, amt, consoleLine, useColor };
