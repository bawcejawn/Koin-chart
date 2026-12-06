// Owner panel: "Income". What the owner earned each day, read straight from the chain, shown only inside the owner box
// (index.html #ownerBox, which only the owner's wallet sees, and only on the Owner view). Three kinds of income:
//   1. Aggregator fees: the 0.1% the site sends to the bot wallet (POOLS_CONFIG.feeTo) in other people's swaps.
//   2. Pool owner cut: the owner's share of each pool fee, from the pool contract's own swap events (owner_fee).
//   3. Bot loops: what the bot's loops made (BotTrades.kind === 'Loop').
// Plus, for each pool fee change (pool_fees_event), the same number of days before and after it side by side.
// Read-only: nothing here signs or sends. Nothing is saved in the browser and nothing is sent anywhere but the node.
// Runs in the browser (window.OwnerIncome) and in Node (globalThis.OwnerIncome, for tests).
(function (g) {
  const DAY = 86400;

  function bytes(s) {
    const t = String(s || '').replace(/-/g, '+').replace(/_/g, '/');
    if (typeof atob === 'function') return Uint8Array.from(atob(t), c => c.charCodeAt(0));
    return Uint8Array.from(Buffer.from(t, 'base64'));
  }
  function pb(buf) {
    const o = {}; let i = 0;
    const vr = () => { let r = 0n, s = 0n, b; do { b = buf[i++]; r |= BigInt(b & 127) << s; s += 7n; } while (b & 128); return r; };
    while (i < buf.length) { const k = Number(vr()), f = k >> 3, t = k & 7; if (t === 0) o[f] = vr(); else if (t === 2) { const l = Number(vr()); o[f] = buf.slice(i, i + l); i += l; } else break; }
    return o;
  }
  const seqOf = v => (Number.isSafeInteger(+v.seq_num) ? +v.seq_num : 0); // the node leaves seq_num out for entry 0
  const add = (m, k, v) => { if (!v) return m; m[k] = (m[k] || 0n) + v; if (m[k] === 0n) delete m[k]; return m; };

  // The pool contract's history -> its swaps (owner_fee is in the token that went in) and its pool fee changes.
  function fromPoolHistory(vals, contract, b58) {
    const swaps = [], changes = [];
    for (const v of vals || []) {
      const t = v && v.trx; if (!t || !t.receipt) continue;
      const id = t.transaction && t.transaction.id;
      for (const e of t.receipt.events || []) {
        if (e.source !== contract) continue;
        let d; try { d = pb(bytes(e.data)); } catch (x) { continue; }
        if (e.name === 'pool.swap_event' && d[2] && d[3]) {
          swaps.push({ id, seq: seqOf(v), a: b58(d[2]), b: b58(d[3]), amt: BigInt(d[4] || 0n), fee: BigInt(d[6] || 0n), cut: BigInt(d[7] || 0n) });
        } else if (e.name === 'pool.pool_fees_event' && d[1] && d[2]) {
          changes.push({ id, seq: seqOf(v), a: b58(d[1]), b: b58(d[2]), oldFee: Number(d[3] || 0n), newFee: Number(d[4] || 0n), oldCut: Number(d[5] || 0n), newCut: Number(d[6] || 0n) });
        }
      }
    }
    return { swaps, changes };
  }

  // The bot wallet's history -> aggregator fees: tokens sent TO the bot inside someone else's swap transaction (paid by
  // another wallet and holding a swap event). The bot's own trades, refills (plain transfers with no swap) and pool
  // claims the bot signs are left out.
  function aggFees(vals, b58, bot) {
    const out = [];
    for (const v of vals || []) {
      const t = v && v.trx; if (!t || !t.receipt || !t.transaction) continue;
      const payer = (t.transaction.header && t.transaction.header.payer) || t.receipt.payer || '';
      if (!payer || payer === bot) continue;
      const evs = t.receipt.events || [];
      if (!evs.some(e => /(^|\.)swap_event$/.test(e.name || ''))) continue;
      const got = {};
      for (const e of evs) {
        if (e.name !== 'token.transfer_event') continue;
        let d; try { d = pb(bytes(e.data)); } catch (x) { continue; }
        const from = d[1] ? b58(d[1]) : '', to = d[2] ? b58(d[2]) : '';
        if (to === bot && from !== bot) add(got, e.source, BigInt(d[3] || 0n));
      }
      if (Object.keys(got).length) out.push({ id: t.transaction.id, seq: seqOf(v), net: got });
    }
    return out;
  }

  // The bot's loops (every token ends at least where it started; vUSDT and vUSDC count as one) and what each made.
  // Only transactions the bot itself paid for: someone else's swap that paid the bot a fee is not a loop.
  function loops(vals, b58, BT) {
    const own = (vals || []).filter(v => { const t = v && v.trx; return t && t.transaction && ((t.transaction.header && t.transaction.header.payer) || (t.receipt && t.receipt.payer)) === BT.BOT; });
    return BT.fromHistory(own, b58).filter(x => BT.kind(x.net) === 'Loop').map(x => ({ id: x.id, seq: x.seq, net: x.net }));
  }

  // calendar day of a unix time, in the browser's own time zone (tzMin = minutes east of UTC; tests pass 0)
  const dayKey = (t, tzMin) => new Date((t + tzMin * 60) * 1000).toISOString().slice(0, 10);
  const localTz = t => -new Date(t * 1000).getTimezoneOffset();

  // One row per day, newest first, `days` days ending today (empty days included):
  // [{ day: 'YYYY-MM-DD', agg: {token: raw}, cut: {token: raw}, loop: {token: raw}, n: {agg, cut, loop} }]
  function perDay({ agg = [], swaps = [], loop = [] }, days, now, tz = localTz) {
    const rows = [], at = {};
    for (let i = 0; i < days; i++) {
      const key = dayKey(now - i * DAY, typeof tz === 'function' ? tz(now - i * DAY) : tz);
      if (at[key]) continue; // a daylight-saving day can repeat a key
      at[key] = { day: key, agg: {}, cut: {}, loop: {}, n: { agg: 0, cut: 0, loop: 0 } };
      rows.push(at[key]);
    }
    const put = (t, kind, fn) => {
      if (!t) return;
      const r = at[dayKey(t, typeof tz === 'function' ? tz(t) : tz)]; if (!r) return;
      r.n[kind]++; fn(r[kind]);
    };
    for (const x of agg) put(x.t, 'agg', m => { for (const [k, v] of Object.entries(x.net)) add(m, k, v); });
    for (const x of swaps) if (x.cut > 0n) put(x.t, 'cut', m => add(m, x.a, x.cut));
    for (const x of loop) put(x.t, 'loop', m => { for (const [k, v] of Object.entries(x.net)) add(m, k, v); });
    return rows;
  }

  // For each pool fee change: the same stretch of time before and after it (up to `span` seconds, never past now,
  // the pool's previous change (one that lasted at least a day) or its next one), so the two sides can be compared fairly.
  // -> [{ change, secs, before: {n, vol, fee, cut}, after: {n, vol, fee, cut} }], newest change first.
  // vol / fee / cut are {token: raw}; vol counts what went IN to the pool.
  function beforeAfter(changes, swaps, now, span = 7 * DAY) {
    const same = (x, c) => (x.a === c.a && x.b === c.b) || (x.a === c.b && x.b === c.a);
    const list = changes.filter(c => c.t).sort((x, y) => x.t - y.t);
    return list.map((c, i) => {
      // a setting that lasted less than a day (a quick test or a fix) doesn't cut the "before" side short
      const prev = list.slice(0, i).reverse().find(o => same(o, c) && c.t - o.t >= DAY), next = list.slice(i + 1).find(o => same(o, c));
      const secs = Math.max(0, Math.min(span, (next ? next.t : now) - c.t, prev ? c.t - prev.t : span));
      const side = (from, to) => {
        const s = { n: 0, vol: {}, fee: {}, cut: {} };
        for (const x of swaps) {
          if (!x.t || x.t < from || x.t >= to || !same(x, c)) continue;
          // a swap in the very block of the change belongs after it only if it came later in history
          if (x.t === c.t && from === c.t && x.seq < c.seq) continue;
          s.n++; add(s.vol, x.a, x.amt); add(s.fee, x.a, x.fee); add(s.cut, x.a, x.cut);
        }
        return s;
      };
      return { change: c, secs, before: side(c.t - secs, c.t), after: side(c.t, c.t + secs) };
    }).reverse();
  }

  // Read an account's history newest first in pages of `size`, until an entry is older than `since` (unix seconds)
  // or `maxPages` pages were read. Returns { vals, complete } (complete = reached `since` or the very first entry).
  async function historySince(call, address, since, BT, size = 100, maxPages = 20) {
    const vals = []; let seq = null;
    for (let p = 0; p < maxPages; p++) {
      const q = { address, limit: size, ascending: false, irreversible: false };
      if (seq != null) q.seq_num = String(seq);
      const r = await call('account_history.get_account_history', q);
      const page = (r && r.values) || [];
      vals.push(...page);
      if (page.length < size) return { vals, complete: true };
      const oldest = page.reduce((m, v) => (seqOf(v) < seqOf(m) ? v : m), page[0]);
      if (oldest.trx && oldest.trx.transaction) {
        const [x] = await BT.stamp(call, [{ id: oldest.trx.transaction.id }]);
        if (x.t && x.t < since) return { vals, complete: true };
      }
      seq = seqOf(oldest) - 1; if (seq < 0) return { vals, complete: true };
    }
    return { vals, complete: false };
  }

  g.OwnerIncome = { DAY, fromPoolHistory, aggFees, loops, perDay, beforeAfter, historySince, dayKey };

  // ---------------- the owner panel (browser only) ----------------
  if (typeof document === 'undefined') return;
  const $ = id => document.getElementById(id);
  let busy = false;

  function fmtTokens(m, A) {
    const parts = Object.entries(m || {}).map(([id, raw]) => {
      const t = tokenOf(id, A), n = Number(raw) / 10 ** t.dec, a = Math.abs(n);
      const txt = a > 0 && a < 1e-6 ? '<0.000001' : a.toLocaleString('en-US', { maximumFractionDigits: a < 1 ? 6 : a < 100 ? 4 : 2 });
      return `${n < 0 ? '-' : ''}${txt} ${A.esc(t.sym)}`;
    });
    return parts.length ? parts.join(', ') : '—';
  }
  function tokenOf(id, A) {
    const t = Object.values(A.T || {}).find(x => x.id === id);
    if (t) return { sym: t.sym, dec: t.dec, priced: true };
    return { sym: (g.BotTrades && g.BotTrades.SYM[id]) || String(id).slice(0, 6) + '…', dec: 8, priced: false };
  }
  // USD value of a {token: raw} map at today's Koinos prices; `missing` is set when some token has no price
  function usdOf(m, A) {
    let sum = 0, missing = false;
    for (const [id, raw] of Object.entries(m || {})) {
      const t = tokenOf(id, A); let px = 0;
      try { px = t.priced ? A.pxOf(t.sym) : 0; } catch (e) { px = 0; }
      if (px > 0) sum += Number(raw) / 10 ** t.dec * px; else missing = true;
    }
    return { sum, missing };
  }
  const money = (u, A) => (!u.sum ? (u.missing ? '' : '$0') : Math.abs(u.sum) < 0.01 ? '<$0.01' : (u.sum < 0 ? '-' : '') + A.usd(Math.abs(u.sum))) + (u.missing ? '*' : '');
  // the $ value in the table; the token amounts show when you hover or long-press it, and in full under the table
  const cell = (m, A) => `<td title="${A.esc(fmtTokens(m, A))}">${A.esc(money(usdOf(m, A), A))}</td>`;
  const shortDay = key => new Date(key + 'T12:00:00Z').toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const date = t => new Date(t * 1000).toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const pct = bps => (bps / 100).toLocaleString('en-US', { maximumFractionDigits: 2 }) + '%';

  // The bot-trade reader (js/bottrades.js) is loaded only when the owner presses "Show income": the pools page
  // itself doesn't load it (Carl, 2026-12-03: no bot-trade marks on the price charts).
  const BT_SRC = 'js/bottrades.js?v=202612050531';
  function loadBotTrades() {
    if (window.BotTrades) return Promise.resolve(window.BotTrades);
    return new Promise((ok, no) => {
      const s = document.createElement('script');
      s.src = BT_SRC; s.onload = () => (window.BotTrades ? ok(window.BotTrades) : no(new Error('no BotTrades')));
      s.onerror = () => no(new Error('could not load the bot-trade reader'));
      document.head.appendChild(s);
    });
  }

  async function show() {
    const A = window.AFP, CFG = window.POOLS_CONFIG || {};
    if (busy || !A || typeof utils === 'undefined') return;
    // only for the owner's wallet: the box itself is hidden for everyone else
    if (!$('ownerBox') || $('ownerBox').hidden) return;
    busy = true; $('incGo').disabled = true;
    let BT;
    try { BT = await loadBotTrades(); } catch (e) { $('incNow').textContent = 'Could not load the page part that reads the bot. Reload the page and try again.'; busy = false; $('incGo').disabled = false; return; }
    const now = Math.floor(Date.now() / 1000), days = Math.max(1, Math.min(60, +$('incDays').value || 7));
    const since = now - days * DAY, call = (m, q) => A.provider.call(m, q), b58 = u8 => utils.encodeBase58(u8);
    const bot = CFG.feeTo, pool = A.CONTRACT;
    try {
      $('incNow').textContent = 'Reading the pool contract and the bot wallet from the chain…';
      // the pool's whole history is small; read it all (up to 10 000 entries) so every fee change can be compared
      const [ph, bh] = await Promise.all([historySince(call, pool, 0, BT, 500, 20), historySince(call, bot, since, BT, 100, 20)]);
      const { swaps, changes } = fromPoolHistory(ph.vals, pool, b58);
      const agg = aggFees(bh.vals, b58, bot), loop = loops(bh.vals, b58, BT);
      $('incNow').textContent = 'Finding the time of each transaction…';
      await BT.stamp(call, [...swaps, ...changes, ...agg, ...loop]);
      const rows = perDay({ agg, swaps, loop }, days, now);
      const tot = { agg: {}, cut: {}, loop: {} };
      for (const r of rows) for (const k of Object.keys(tot)) for (const [id, v] of Object.entries(r[k])) add(tot[k], id, v);
      const all = m => { const o = {}; for (const k of Object.keys(tot)) for (const [id, v] of Object.entries(m[k])) add(o, id, v); return o; };
      $('incBody').innerHTML = rows.map(r => `<tr><td>${shortDay(r.day)}</td>${cell(r.agg, A)}${cell(r.cut, A)}${cell(r.loop, A)}${cell(all(r), A)}</tr>`).join('')
        + `<tr><th>Total</th>${cell(tot.agg, A)}${cell(tot.cut, A)}${cell(tot.loop, A)}${cell(all(tot), A)}</tr>`;
      $('incTokens').innerHTML = [['Aggregator fees', tot.agg], ['Owner cut', tot.cut], ['Bot loops', tot.loop]]
        .map(([lab, m]) => `<div><b>${lab}:</b> ${fmtTokens(m, A)}</div>`).join('');
      const short = !bh.complete ? ` The bot wallet has a lot of history: only back to ${date(Math.min(...[...agg, ...loop].map(x => x.t).filter(Boolean), now))} was read, so older days may show less.` : '';
      $('incNow').textContent = `Fees = aggregator fees. Days run midnight to midnight on this device's clock. $ = today's Koinos prices (point at or hold a $ to see the tokens); * = also holds tokens with no price here, listed under the table. Ethereum swap fees (paid in ETH) are not included. The owner cut is counted at each swap, claimed or not.${short}`;

      const ba = beforeAfter(changes, swaps, now);
      const name = c => `${A.esc(tokenOf(c.a, A).sym)}/${A.esc(tokenOf(c.b, A).sym)}`;
      const perDayOf = (m, secs) => { const o = {}; const f = DAY / Math.max(secs, 1); for (const [k, v] of Object.entries(m)) { const x = BigInt(Math.round(Number(v) * f)); if (x) o[k] = x; } return o; };
      $('incFeeBody').innerHTML = ba.length ? ba.map(x => {
        const c = x.change, d = x.secs / DAY;
        const head = `<tr><td colspan="4"><b>${name(c)}</b> on ${date(c.t)}: fee ${pct(c.oldFee)} → ${pct(c.newFee)}, owner cut ${pct(c.oldCut)} → ${pct(c.newCut)} of the fee</td></tr>`;
        if (x.secs < DAY) return head + '<tr><td colspan="4" class="hint">Less than a day on one side of this change: too early to compare.</td></tr>';
        const row = (lab, s) => `<tr><td>${lab}: ${(s.n / d).toLocaleString('en-US', { maximumFractionDigits: 1 })} swaps a day</td>${cell(perDayOf(s.vol, x.secs), A)}${cell(perDayOf(s.fee, x.secs), A)}${cell(perDayOf(s.cut, x.secs), A)}</tr>`;
        return head + `<tr><td colspan="4" class="hint">Per day, ${d.toLocaleString('en-US', { maximumFractionDigits: 1 })} days on each side</td></tr>` + row('Before', x.before) + row('After', x.after);
      }).join('') : '<tr><td class="hint">No pool fee changes yet.</td></tr>';
      $('incFeeHead').hidden = !ba.length;
    } catch (e) {
      $('incNow').textContent = 'Could not read the chain right now. Try again in a minute.';
    } finally { busy = false; $('incGo').disabled = false; }
  }

  function wire() { const b = $('incGo'); if (b) b.addEventListener('click', show); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wire); else wire();
})(typeof window !== 'undefined' ? window : globalThis);
