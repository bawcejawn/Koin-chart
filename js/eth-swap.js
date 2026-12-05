// Ethereum swaps from the pools page: ETH, USDT and USDC <-> vKOIN, with MetaMask, through Uniswap.
// Built to be boring and safe:
//  - Only four tokens (whitelisted addresses) and only Uniswap's official contracts (addresses pinned below,
//    from Uniswap's deployment docs). No token or contract address ever comes from user input or a website.
//  - Transactions use Uniswap's Universal Router 2.0 format, built by a small encoder (js/eth-abi.js) that is tested
//    byte-for-byte against Uniswap's official SDKs; quoted with Uniswap's own on-chain quoters; and SIMULATED before
//    MetaMask asks you to sign. If the simulation fails, nothing is sent. No third-party wallet library is loaded.
//  - Approvals are for the exact amount of this swap (never "unlimited"), and the Permit2 approval expires in 30 minutes.
//  - Every swap has a minimum you receive (your slippage limit) and a 20-minute deadline; otherwise it cancels.
//  - The 0.1% aggregator fee goes to the operator's fee address inside the same transaction, in the token you pay
//    (ETH, USDT, USDC or vKOIN) as a plain transfer (AB-026: it is never swapped, so it can never make the swap fail).
(() => {
  const $ = id => document.getElementById(id);
  const CFG = window.POOLS_CONFIG || {};
  const RPC = 'https://ethereum-rpc.publicnode.com';
  const AB = window.EthAbi; // our small ABI encoder (js/eth-abi.js): no third-party wallet library on this page
  const C = {
    UR: '0x66a9893cc07d91d95644aedd05d03f95e1dba8af', // Universal Router 2.0 (Uniswap docs)
    PERMIT2: '0x000000000022D473030F116dDEE9F6B43aC78BA3',
    QV3: '0x61fFE014bA17989E743c5F6cB21bF9697530B21e', // QuoterV2 (v3)
    QV4: ['0x99bd42B2B22e531f283b7F8a86dFf631EB16A9D1', '0x52f0e24d1c21c8a0cb1e5a5dd6198556bd9e1203'], // v4 Quoter (current, previous)
    WETH: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2',
  };
  const ZERO = '0x0000000000000000000000000000000000000000';
  const MSG_SENDER = '0x0000000000000000000000000000000000000001', ADDRESS_THIS = '0x0000000000000000000000000000000000000002';
  const BAL = 1n << 255n; // "the router's whole balance" (Universal Router and v4 both use this value)
  const T = {
    ETH: { sym: 'ETH', addr: ZERO, dec: 18 },
    USDT: { sym: 'USDT', addr: '0xdAC17F958D2ee523a2206206994597C13D831ec7', dec: 6 },
    USDC: { sym: 'USDC', addr: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', dec: 6 },
    vKOIN: { sym: 'vKOIN', addr: '0xa50ad3a559A10f384a5bB2e27516f63E0B937b1A', dec: 8 },
  };
  const v3Addr = s => (s === 'ETH' ? C.WETH : T[s].addr);
  // Uniswap v4 vKOIN pools (1% fee, tick spacing 200, no hooks). Keys checked against the pool ids on-chain.
  const V4 = {
    USDT: { currency0: T.vKOIN.addr, currency1: T.USDT.addr, fee: 10000, tickSpacing: 200, hooks: ZERO },
    USDC: { currency0: T.USDC.addr, currency1: T.vKOIN.addr, fee: 10000, tickSpacing: 200, hooks: ZERO },
    ETH: { currency0: ZERO, currency1: T.vKOIN.addr, fee: 10000, tickSpacing: 200, hooks: ZERO },
  };
  // v3 fees: the deep stable/ETH pools and vKOIN/WETH 1%
  const V3FEE = { 'ETH-USDT': 500, 'ETH-USDC': 500, 'USDC-USDT': 100, 'ETH-vKOIN': 10000 };
  const v3fee = (a, b) => V3FEE[`${a}-${b}`] || V3FEE[`${b}-${a}`];

  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  // Ethereum JSON-RPC (read only) through a public node
  let rpcId = 0;
  async function rpc(method, params) {
    const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }) });
    const j = await r.json();
    if (j.error) { const e = new Error(j.error.message || 'call failed'); e.data = j.error.data; throw e; }
    return j.result;
  }
  const hex = v => '0x' + BigInt(v).toString(16);
  // AB-058: while a swap is being sent (the wallet was just checked to be on Ethereum mainnet), the fresh quote and
  // the simulation go through the wallet's own node, not the public one; a refusal there is a refusal (no fall-back)
  let VIA_WALLET = false;
  const ethCall = (to, data, from, value) => {
    const p = [Object.assign({ to, data }, from ? { from } : {}, value ? { value: hex(value) } : {}), 'latest'];
    return VIA_WALLET && window.ethereum ? window.ethereum.request({ method: 'eth_call', params: p }).catch(e => { const x = new Error(e && e.message || 'call failed'); const d = e && e.data; x.data = typeof d === 'string' ? d : d && typeof d.data === 'string' ? d.data : undefined; throw x; }) : rpc('eth_call', p);
  };
  const fmt = (raw, dec, max = 6) => { const x = Number(raw) / 10 ** dec; return x.toLocaleString(undefined, { maximumFractionDigits: x >= 1000 ? 2 : max }); };
  // exact text for an input box (never "5e-7", never rounded past the raw amount)
  const rawStr = (x, dec = 8) => { x = BigInt(x || 0); const neg = x < 0n; if (neg) x = -x; const d = 10n ** BigInt(dec), i = x / d, f = (x % d).toString().padStart(Number(dec), '0').replace(/0+$/, ''); return (neg ? '-' : '') + i + (f ? '.' + f : ''); };
  const toRaw = (s, dec) => { const [i, f = ''] = String(s).trim().split('.'); if (!/^\d*$/.test(i) || !/^\d*$/.test(f)) return 0n; return BigInt(i || '0') * 10n ** BigInt(dec) + BigInt((f + '0'.repeat(dec)).slice(0, dec) || '0'); };

  // ---------- routes: one or two legs, one side is always vKOIN ----------
  // leg: {v:3, path:[sym, sym, ...]} or {v:4, other: 'USDT'|'USDC'|'ETH', toV: bool (other -> vKOIN)}
  function routes(from, to) {
    const out = [];
    const X = from === 'vKOIN' ? to : from, buy = to === 'vKOIN';
    const viaV3 = m => ({ v: 3, path: buy ? [X, m] : [m, X] });
    const v4 = o => ({ v: 4, other: o, toV: buy });
    const v3vk = buy ? { v: 3, path: [X === 'ETH' ? 'ETH' : X, ...(X === 'ETH' ? [] : ['ETH']), 'vKOIN'] } : { v: 3, path: ['vKOIN', ...(X === 'ETH' ? [] : ['ETH']), X] };
    out.push([v3vk]);                                         // through the v3 vKOIN/WETH pool (one or two v3 hops)
    if (X !== 'ETH') out.push([v4(X)]);                      // straight through the v4 vKOIN/USDT or vKOIN/USDC pool (the v4 ETH pool is empty)
    for (const m of ['USDT', 'USDC']) if (m !== X) {          // swap X <-> USDT/USDC on a deep v3 pool, then the v4 vKOIN pool
      out.push(buy ? [viaV3(m), v4(m)] : [v4(m), viaV3(m)]);
    }
    return out;
  }
  const legIn = l => (l.v === 3 ? l.path[0] : l.toV ? l.other : 'vKOIN');
  const legOut = l => (l.v === 3 ? l.path[l.path.length - 1] : l.toV ? 'vKOIN' : l.other);
  const v3path = syms => AB.packedPath(syms.map(v3Addr), syms.slice(1).map((s, i) => v3fee(syms[i], s)));
  const v4key = l => V4[l.other];
  const zeroForOne = l => { const k = v4key(l); const inAddr = l.toV ? (l.other === 'ETH' ? ZERO : T[l.other].addr) : T.vKOIN.addr; return inAddr.toLowerCase() === k.currency0.toLowerCase(); };

  // ---------- quotes (Uniswap's on-chain quoters, read only) ----------
  const SEL = { execute: '0x3593564c', qIn: '0xcdca1753', qIn4: '0xaa9d21cb', approve: '0x095ea7b3', allowance: '0xdd62ed3e', balanceOf: '0x70a08231', p2allow: '0x927da105', p2approve: '0x87517c45' };
  const KEY_T = '(address,address,uint24,int24,address)';
  const keyVals = k => [k.currency0, k.currency1, k.fee, k.tickSpacing, k.hooks];
  async function quoteLeg(l, amt) {
    if (amt <= 0n) return 0n;
    if (l.v === 3) return AB.readWord(await ethCall(C.QV3, AB.call(SEL.qIn, ['bytes', 'uint256'], [v3path(l.path), amt])), 0);
    let last;
    for (const a of C.QV4) {
      try { return AB.readWord(await ethCall(a, AB.call(SEL.qIn4, [`(${KEY_T},bool,uint128,bytes)`], [[keyVals(v4key(l)), zeroForOne(l), amt, '0x']])), 0); }
      catch (e) { last = e; }
    }
    throw last;
  }
  async function quoteRoute(r, amt) { let x = amt; for (const l of r) x = await quoteLeg(l, x); return x; }
  const FEE_BPS = 10n;
  async function bestQuote(from, to, amt) {
    const feeTo = CFG.ethFeeTo || '';
    const fee = amt * FEE_BPS / 10000n, main = amt - fee;
    const res = await Promise.all(routes(from, to).map(async r => { try { return { r, out: await quoteRoute(r, main) }; } catch (e) { return null; } }));
    const ok = res.filter(x => x && x.out > 0n).sort((a, b) => (b.out > a.out ? 1 : -1));
    if (!ok.length) return null;
    return { from, to, amt, fee, main, feeTo, best: ok[0].r, out: ok[0].out };
  }

  // ---------- the transaction (Universal Router 2.0) ----------
  // Universal Router commands and v4 actions (the numbers are Uniswap's own command and action codes)
  const CMD = { V3_SWAP_EXACT_IN: 0x00, PERMIT2_TRANSFER_FROM: 0x02, TRANSFER: 0x05, WRAP_ETH: 0x0b, UNWRAP_WETH: 0x0c, V4_SWAP: 0x10 };
  const ACT = { SWAP_EXACT_IN_SINGLE: 0x06, SETTLE: 0x0b, SETTLE_ALL: 0x0c, TAKE: 0x0e, TAKE_ALL: 0x0f };
  const IN_T = {
    [CMD.V3_SWAP_EXACT_IN]: ['address', 'uint256', 'uint256', 'bytes', 'bool'], [CMD.TRANSFER]: ['address', 'address', 'uint256'], [CMD.PERMIT2_TRANSFER_FROM]: ['address', 'address', 'uint160'],
    [CMD.WRAP_ETH]: ['address', 'uint256'], [CMD.UNWRAP_WETH]: ['address', 'uint256'],
  };
  const ACT_T = {
    [ACT.SWAP_EXACT_IN_SINGLE]: [`(${KEY_T},bool,uint128,uint128,bytes)`], [ACT.SETTLE]: ['address', 'uint256', 'bool'],
    [ACT.SETTLE_ALL]: ['address', 'uint256'], [ACT.TAKE]: ['address', 'address', 'uint256'], [ACT.TAKE_ALL]: ['address', 'uint256'],
  };
  const b1 = n => n.toString(16).padStart(2, '0');
  function planner() {
    const p = { commands: '0x', inputs: [] };
    p.add = (cmd, vals) => { p.commands += b1(cmd); p.inputs.push(AB.encode(IN_T[cmd], vals)); return p; };
    p.addV4 = v4 => { p.commands += b1(CMD.V4_SWAP); p.inputs.push(AB.encode(['bytes', 'bytes[]'], [v4.actions, v4.params])); return p; };
    return p;
  }
  function v4plan() {
    const v = { actions: '0x', params: [] };
    v.add = (act, vals) => { v.actions += b1(act); v.params.push(AB.encode(ACT_T[act], vals)); return v; };
    return v;
  }
  function buildPlan(q, minOut, feeTo) {
    const p = planner();
    const ethIn = q.from === 'ETH', ethOut = q.to === 'ETH';
    // 1) the 0.1% fee, as a plain transfer of what you pay to the fee address (no swap, so no price can fail it)
    if (q.fee > 0n) {
      if (ethIn) p.add(CMD.TRANSFER, [ZERO, feeTo, q.fee]);
      else p.add(CMD.PERMIT2_TRANSFER_FROM, [T[q.from].addr, feeTo, q.fee]);
    }
    // 2) the swap, leg by leg; money between legs stays in the router
    const legs = q.best;
    let inRouter = false; // is the next leg's input already in the router?
    if (ethIn && legs[0].v === 3) { p.add(CMD.WRAP_ETH, [ADDRESS_THIS, q.main]); inRouter = true; }
    legs.forEach((l, i) => {
      const last = i === legs.length - 1;
      const min = last ? minOut : 0n;
      if (l.v === 3) {
        const toRouter = !last || ethOut;
        p.add(CMD.V3_SWAP_EXACT_IN, [toRouter ? ADDRESS_THIS : MSG_SENDER, i === 0 ? q.main : BAL, last && !ethOut ? min : 0n, v3path(l.path), !inRouter]);
        if (last && ethOut) p.add(CMD.UNWRAP_WETH, [MSG_SENDER, min]);
        inRouter = true;
      } else {
        const v4 = v4plan(), key = v4key(l), zfo = zeroForOne(l);
        const cin = zfo ? key.currency0 : key.currency1, cout = zfo ? key.currency1 : key.currency0;
        if (i === 0 && !inRouter && cin !== ZERO) {
          // first leg, paid by you (through Permit2)
          v4.add(ACT.SWAP_EXACT_IN_SINGLE, [[keyVals(key), zfo, q.main, min, '0x']]);
          v4.add(ACT.SETTLE_ALL, [cin, q.main]);
        } else {
          // paid from what the router holds (the previous leg's output)
          v4.add(ACT.SETTLE, [cin, i === 0 ? q.main : BAL, false]);
          v4.add(ACT.SWAP_EXACT_IN_SINGLE, [[keyVals(key), zfo, 0n, min, '0x']]);
        }
        if (last) v4.add(ACT.TAKE_ALL, [cout, min]);
        else v4.add(ACT.TAKE, [cout, ADDRESS_THIS, 0n]);
        p.addV4(v4);
        inRouter = true;
      }
    });
    return p;
  }

  // ---------- wallet (MetaMask or any injected Ethereum wallet) ----------
  let ACC = null, CONNECTED = false; const BALS = {}; // CONNECTED: the user connected (and passed the Terms) in this visit
  const eth = (method, params = []) => window.ethereum.request({ method, params });
  async function connect() {
    if (!window.ethereum) throw new Error('No Ethereum wallet found. Install MetaMask, then reload this page.');
    // fails closed: no Terms gate (script missing) means no connection
    if (!(window.TermsGate && await window.TermsGate.connect())) return null;
    const accs = await eth('eth_requestAccounts');
    if (!accs || !accs[0]) throw new Error('MetaMask did not share an account.');
    await mainnet();
    ACC = accs[0]; CONNECTED = true;
    window.dispatchEvent(new CustomEvent('afp:eth', { detail: { address: ACC } }));
    return ACC;
  }
  async function mainnet() {
    const id = await eth('eth_chainId');
    if (id !== '0x1') {
      try { await eth('wallet_switchEthereumChain', [{ chainId: '0x1' }]); }
      catch (e) { throw new Error('Switch MetaMask to Ethereum Mainnet to swap here.'); }
    }
  }
  // balances: read through MetaMask's own node first (it's connected anyway), then the public node
  async function readEth(method, params) {
    if (window.ethereum) { try { return await window.ethereum.request({ method, params }); } catch (e) {} }
    return rpc(method, params);
  }
  async function balanceOf(sym) {
    if (!ACC) return null;
    if (sym === 'ETH') return BigInt(await readEth('eth_getBalance', [ACC, 'latest']));
    return AB.readWord(await readEth('eth_call', [{ to: T[sym].addr, data: AB.call(SEL.balanceOf, ['address'], [ACC]) }, 'latest']), 0);
  }
  // send through MetaMask (it shows the transaction and asks you to confirm), then wait for Ethereum to include it
  async function sendTx(to, data, value = 0n) {
    // AB-030: right before EVERY transaction, the wallet must still be on Ethereum mainnet (it can switch network
    // while the user confirms an earlier step). Never switch for them here: stop and say so.
    if ((await eth('eth_chainId')) !== '0x1') throw new Error('MetaMask is no longer on Ethereum Mainnet. Nothing more was sent. Switch back to Ethereum Mainnet and press the button again.');
    const hash = await eth('eth_sendTransaction', [{ from: ACC, to, data, value: hex(value), chainId: '0x1' }]);
    for (let i = 0; i < 180; i++) {
      const rc = await rpc('eth_getTransactionReceipt', [hash]).catch(() => null);
      if (rc) return { hash, ok: rc.status === '0x1' };
      await new Promise(r => setTimeout(r, 4000));
    }
    return { hash, ok: null };
  }

  // ---------- UI ----------
  let FROM = 'ETH', TO = 'vKOIN', Q = null, seq = 0, timer = null;
  let SHOWN = null; // the quote on screen: { from, to, amt, min } (AB-058: the swap never signs a lower minimum without asking)
  const slipBps = () => BigInt(Math.round(Math.min(20, Math.max(0.1, +($('slip') && $('slip').value) || 0.5)) * 100));
  const opts = (list, sel) => list.map(s => `<option ${s === sel ? 'selected' : ''}>${s}</option>`).join('');
  // Swaps here are always vKOIN <-> ETH, USDT or USDC, so "You get" only lists what works with "You pay"
  let OTHER = 'ETH';
  const toList = () => (FROM === 'vKOIN' ? ['ETH', 'USDT', 'USDC'] : ['vKOIN']);
  function paint() {
    if (!toList().includes(TO)) TO = FROM === 'vKOIN' ? OTHER : 'vKOIN';
    if (FROM !== 'vKOIN') OTHER = FROM; else if (TO !== 'vKOIN') OTHER = TO;
    $('eFrom').innerHTML = opts(Object.keys(T), FROM); $('eTo').innerHTML = opts(toList(), TO);
  }
  async function render() {
    const my = ++seq;
    const amt = toRaw($('eIn').value, T[FROM].dec);
    if (EDIT !== 'out') $('eOut').value = ''; Q = null;
    if (!CFG.ethFeeTo) { $('eGo').disabled = true; $('eGo').textContent = 'Opening soon'; $('eInfo').innerHTML = '<span>Status</span><b>Ethereum swaps open once the fee address is set</b>'; }
    if (amt <= 0n) { $('eInfo').innerHTML = ''; if (CFG.ethFeeTo) { $('eGo').disabled = !!ACC; $('eGo').textContent = ACC ? 'Enter an amount' : 'Connect MetaMask'; } return; }
    $('eInfo').innerHTML = '<span>Route</span><b>Finding the best Uniswap price…</b>';
    try {
      const q = await bestQuote(FROM, TO, amt);
      if (my !== seq) return;
      if (!q) { SHOWN = null; $('eInfo').innerHTML = '<span>Route</span><b class="warn">No route right now</b>'; return; }
      Q = q;
      const min = q.out * (10000n - slipBps()) / 10000n;
      SHOWN = { from: FROM, to: TO, amt, slip: slipBps(), min };
      if (EDIT !== 'out' || document.activeElement !== $('eOut')) $('eOut').value = rawStr(q.out, T[TO].dec);
      const legs = q.best.map(l => (l.v === 3 ? `${l.path.join(' → ')} <span class="mute">(Uniswap v3)</span>` : `${legIn(l)} → ${legOut(l)} <span class="mute">(Uniswap v4, 1%)</span>`)).join(', then ');
      $('eInfo').innerHTML = `<span>Route</span><b style="white-space:normal;text-align:right">${legs}</b>
        <span>Aggregator fee</span><b>0.1% · ${fmt(q.fee, T[FROM].dec)} ${FROM}</b>
        <span>Minimum you get</span><b>${fmt(min, T[TO].dec, 8)} ${TO}</b>
        <span>Network cost</span><b>paid in ETH, shown by MetaMask</b>
        <span>Tokens</span><b><span class="okTag">✓ official addresses</span> <a href="tokens.html" target="_blank">check</a></b>`;
      if (CFG.ethFeeTo) {
        // know before pressing: an empty or short wallet says so on the button (ETH also needs some left for network cost)
        const have = ACC ? BALS[FROM] : null, gas = FROM === 'ETH' ? 2n * 10n ** 15n : 0n;
        const tooLow = have != null && amt + gas > have;
        $('eGo').disabled = tooLow;
        $('eGo').textContent = !ACC ? 'Connect MetaMask' : tooLow ? (FROM === 'ETH' && amt <= have ? 'Leave some ETH for network cost' : `Not enough ${FROM}`) : `Swap ${FROM} → ${TO}`;
      }
    } catch (e) { if (my === seq) SHOWN = null; if (my === seq) $('eInfo').innerHTML = `<span>Route</span><b class="warn">${esc(e.shortMessage || e.message || e)}</b>`; }
  }
  const schedule = () => { EDIT = 'in'; clearTimeout(timer); timer = setTimeout(render, 450); };
  // typed "You get": work out what to pay (Uniswap quotes, fee included), then quote that normally. The swap is
  // still exact-input with a minimum out, so you never get less than the minimum shown.
  let EDIT = 'in', oseq = 0;
  async function solveIn() {
    const my = ++oseq, want = toRaw($('eOut').value, T[TO].dec);
    if (want <= 0n) { $('eIn').value = ''; EDIT = 'in'; return render(); }
    $('eInfo').innerHTML = '<span>Route</span><b>Working out how much to pay…</b>';
    try {
      const probe = 10n ** BigInt(T[FROM].dec - (FROM === 'ETH' ? 3 : FROM === 'vKOIN' ? -2 : 0)); // ~0.001 ETH, 100 vKOIN, 1 USD
      let q = await bestQuote(FROM, TO, probe); if (my !== oseq) return;
      if (!q || q.out <= 0n) { $('eInfo').innerHTML = '<span>Route</span><b class="warn">No route right now</b>'; return; }
      let x = want * probe / q.out;
      for (let i = 0; i < 4; i++) {
        q = await bestQuote(FROM, TO, x); if (my !== oseq) return;
        if (!q || q.out <= 0n) break;
        if (q.out >= want && q.out - want <= want / 2000n) break; // within 0.05% above the target
        x = x * want / q.out + (q.out < want ? x / 5000n + 1n : 0n);
      }
      if (my !== oseq) return;
      $('eIn').value = rawStr(x, T[FROM].dec);
      await render(); bal();
    } catch (e) { if (my === oseq) $('eInfo').innerHTML = `<span>Route</span><b class="warn">${esc(e.shortMessage || e.message || e)}</b>`; }
  }

  async function bal() {
    if (!ACC) { $('eBal').textContent = ''; if ($('eWallet')) $('eWallet').hidden = true; return; }
    try { const b = await balanceOf(FROM); BALS[FROM] = b; $('eBal').textContent = `Balance: ${fmt(b, T[FROM].dec)} ${FROM} · ${ACC.slice(0, 6)}…${ACC.slice(-4)}`; }
    catch (e) { $('eBal').textContent = `Couldn't read your ${FROM} balance just now · ${ACC.slice(0, 6)}…${ACC.slice(-4)}`; }
    // all four, so you can see your whole Ethereum wallet at a glance
    const box = $('eWallet'); if (!box) return;
    const syms = ['ETH', 'vKOIN', 'USDT', 'USDC'];
    const vals = await Promise.all(syms.map(async x => { try { return await balanceOf(x); } catch (e) { return null; } }));
    const shown = syms.map((x, i) => [x, vals[i]]).filter(([, v]) => v == null || v > 0n);
    box.innerHTML = '<span class="mute">Your Ethereum wallet:</span> ' + (shown.length ? shown.map(([x, v]) => `<b>${v == null ? '?' : fmt(v, T[x].dec, 4)}</b> ${x}`).join(' · ') : 'no ETH, vKOIN, USDT or USDC yet');
    box.hidden = false;
  }

  async function swap() {
    if (!ACC || !CONNECTED) {
      if (!(await connect())) return;
      await bal(); await render();
      $('eSteps').innerHTML = '<span class="okTag">MetaMask connected.</span> Check the details, then press Swap.';
      return;
    }
    // the Terms were agreed when connecting; this only asks if they somehow weren't (fails closed if the gate is missing)
    if (!(window.TermsGate && await window.TermsGate.beforeSend())) throw new Error('You need to agree to the Terms of Use before sending a transaction.');
    if (!/^0x[0-9a-fA-F]{40}$/.test(CFG.ethFeeTo || '')) throw new Error('Ethereum swaps are not open yet.');
    await mainnet();
    const amt = toRaw($('eIn').value, T[FROM].dec);
    const seen = SHOWN;
    if (!seen || seen.from !== FROM || seen.to !== TO || seen.amt !== amt || seen.slip !== slipBps()) { await render(); throw new Error('The quote on screen was not up to date. Check the new "Minimum you get", then press Swap again. Nothing was sent.'); }
    try { await swapNow(amt, seen); } finally { VIA_WALLET = false; }
  }
  // reads through the wallet's node only for the fresh quote and the simulation, right after checking its network
  const viaWallet = async f => { if ((await eth('eth_chainId')) !== '0x1') throw new Error('MetaMask is no longer on Ethereum Mainnet. Nothing more was sent. Switch back to Ethereum Mainnet and press the button again.'); VIA_WALLET = true; try { return await f(); } finally { VIA_WALLET = false; } };
  async function swapNow(amt, seen) {
    const q = await viaWallet(() => bestQuote(FROM, TO, amt)); // fresh quote at the moment you press Swap, through the wallet's node
    if (!q) throw new Error('No route right now.');
    const have = await balanceOf(FROM);
    if (have < amt) throw new Error(`Not enough ${FROM}: you have ${fmt(have, T[FROM].dec)}.`);
    const min = q.out * (10000n - slipBps()) / 10000n;
    // AB-058: never sign a lower minimum than the one shown without asking again
    if (min < seen.min) { await render(); throw new Error(`The price moved: you would now get at least ${fmt(min, T[TO].dec, 8)} ${TO} instead of ${fmt(seen.min, T[TO].dec, 8)}. Check the new minimum, then press Swap again. Nothing was sent.`); }
    const step = t => { $('eSteps').innerHTML = t; };
    const ethIn = FROM === 'ETH';
    const failed = (r, what) => { if (r.ok === false) throw new Error(`${what} did not go through. Nothing was swapped.`); };
    // approvals: exact amount to Permit2, then Permit2 -> Universal Router for this amount, expiring in 30 min
    if (!ethIn) {
      const tok = T[FROM].addr;
      const a = AB.readWord(await ethCall(tok, AB.call(SEL.allowance, ['address', 'address'], [ACC, C.PERMIT2])), 0);
      if (a < amt) {
        if (FROM === 'USDT' && a > 0n) { step('Step 1 of 3: USDT needs its old approval reset to 0 first. Confirm in MetaMask…'); failed(await sendTx(tok, AB.call(SEL.approve, ['address', 'uint256'], [C.PERMIT2, 0n])), 'Resetting the approval'); }
        step(`Step 1 of 3: approve exactly ${fmt(amt, T[FROM].dec)} ${FROM} for Uniswap's Permit2 contract. Confirm in MetaMask…`);
        failed(await sendTx(tok, AB.call(SEL.approve, ['address', 'uint256'], [C.PERMIT2, amt])), 'The approval');
      }
      const cur = await ethCall(C.PERMIT2, AB.call(SEL.p2allow, ['address', 'address', 'address'], [ACC, tok, C.UR]));
      const curAmt = AB.readWord(cur, 0), curExp = Number(AB.readWord(cur, 1)), now = Math.floor(Date.now() / 1000);
      if (curAmt < amt || curExp < now + 120) {
        step(`Step 2 of 3: let Uniswap's router use exactly ${fmt(amt, T[FROM].dec)} ${FROM} for the next 30 minutes. Confirm in MetaMask…`);
        failed(await sendTx(C.PERMIT2, AB.call(SEL.p2approve, ['address', 'address', 'uint160', 'uint48'], [tok, C.UR, amt, now + 1800])), 'The Permit2 approval');
      }
    }
    const plan = buildPlan(q, min, CFG.ethFeeTo);
    const deadline = Math.floor(Date.now() / 1000) + 1200;
    const value = ethIn ? amt : 0n;
    const data = AB.call(SEL.execute, ['bytes', 'bytes[]', 'uint256'], [plan.commands, plan.inputs, deadline]);
    // simulate first: if it would fail, stop here (nothing sent, nothing spent)
    step('Checking the swap with a simulation…');
    try { await viaWallet(() => ethCall(C.UR, data, ACC, value)); }
    catch (e) { step(''); throw new Error('The swap would fail right now (' + (AB.reason(e.data) || 'reverted') + '). Nothing was sent. Try again, or raise the slippage limit.'); }
    step(`${ethIn ? '' : 'Step 3 of 3: '}swap ${fmt(amt, T[FROM].dec)} ${FROM} for at least ${fmt(min, T[TO].dec, 8)} ${TO}. Confirm in MetaMask…`);
    const r = await sendTx(C.UR, data, value);
    const link = /^0x[0-9a-fA-F]{64}$/.test(String(r.hash)) ? `<a href="https://etherscan.io/tx/${r.hash}" target="_blank" rel="noopener">View on Etherscan</a>` : esc(String(r.hash).slice(0, 80)); // AB-059: the wallet's answer is not trusted as HTML
    step(r.ok === true ? `Done: swapped ${fmt(amt, T[FROM].dec)} ${FROM} → ${TO}. ${link}` : r.ok === false ? `The swap did not go through (the price moved past your limit). Nothing was traded except network cost. ${link}` : `Sent; still waiting for Ethereum to confirm. ${link}`);
    if (r.ok && window.AFP && AFP.toast) AFP.toast('Ethereum swap confirmed', 'ok');
    $('eIn').value = ''; await bal(); render();
  }

  // ---------- page wiring ----------
  document.addEventListener('DOMContentLoaded', () => {
    if (!$('swapE')) return;
    // Hidden from the public until MetaMask's site check clears this domain (it showed a phishing warning on
    // the old github.io address). Open with ?eth=1 to test. Set POOLS_CONFIG.ethPublic = true to show it to everyone.
    const q0 = new URLSearchParams(location.search);
    if (!CFG.ethPublic && q0.get('eth') !== '1') { const t = $('netTabs'); if (t) t.hidden = true; return; }
    paint();
    const tabs = document.querySelectorAll('#netTabs button');
    const show = n => { for (const b of tabs) b.classList.toggle('on', b.dataset.n === n); $('swapK').hidden = n !== 'k'; $('swapE').hidden = n !== 'e'; if (n === 'e') { render(); bal(); } window.dispatchEvent(new CustomEvent('afp:net-shown', { detail: n === 'e' ? 'ethereum' : 'koinos' })); };
    for (const b of tabs) b.onclick = () => show(b.dataset.n);
    const fix = () => paint();
    $('eFrom').onchange = () => { FROM = $('eFrom').value; fix('from'); bal(); schedule(); };
    $('eTo').onchange = () => { TO = $('eTo').value; fix('to'); schedule(); };
    $('eFlip').onclick = () => { [FROM, TO] = [TO, FROM]; paint(); $('eIn').value = ''; bal(); render(); };
    $('eIn').addEventListener('input', schedule);
    $('eOut').readOnly = false; $('eOut').setAttribute('inputmode', 'decimal');
    $('eOut').addEventListener('input', () => { EDIT = 'out'; clearTimeout(timer); timer = setTimeout(solveIn, 600); });
    $('eMax').onclick = async () => { const b = await balanceOf(FROM); if (b == null) return; let x = b; if (FROM === 'ETH') x = x > 3n * 10n ** 15n ? x - 3n * 10n ** 15n : 0n; $('eIn').value = rawStr(x, T[FROM].dec); render(); };
    const run = async () => {
      $('eGo').disabled = true;
      try { await swap(); }
      catch (e) {
        const msg = String(e.shortMessage || e.message || e);
        $('eSteps').innerHTML = `<span class="warn">${esc(msg)}</span>`;
        if (window.AFP && AFP.toast) AFP.toast(msg, 'err', 9000); // also as a pop-up, so it can't be missed
        const s = $('eSteps'); if (s && s.scrollIntoView) s.scrollIntoView({ behavior: 'smooth', block: 'center' });
      } finally { $('eGo').disabled = false; render(); }
    };
    $('eGo').onclick = run;
    if (window.ethereum && window.ethereum.on) window.ethereum.on('chainChanged', id => { if (CONNECTED && id !== '0x1' && $('eSteps')) $('eSteps').textContent = 'MetaMask moved off Ethereum Mainnet: no transaction will be sent until it is back.'; });
    if (window.ethereum && window.ethereum.on) { window.ethereum.on('accountsChanged', a => { if (!CONNECTED) return; /* MetaMask switching accounts is not a connection: only connect() connects */ ACC = a && a[0] ? a[0] : null; window.dispatchEvent(new CustomEvent('afp:eth', { detail: { address: ACC } })); bal(); render(); }); }
    // The menu bar's "MetaMask" choice: open the Ethereum tab and connect.
    window.addEventListener('afp:metamask', async () => {
      show('e'); const box = $('swapE'); if (box && box.scrollIntoView) box.scrollIntoView({ behavior: 'smooth', block: 'center' });
      try { if (!ACC) { await connect(); bal(); render(); } } catch (e) { $('eSteps').innerHTML = `<span class="warn">${esc(e.shortMessage || e.message || e)}</span>`; }
    });
    // "Disconnect MetaMask" in the menu: this page forgets the account (MetaMask itself keeps its own site list)
    window.addEventListener('afp:eth-disconnect', () => { ACC = null; CONNECTED = false; for (const k in BALS) delete BALS[k]; window.dispatchEvent(new CustomEvent('afp:eth', { detail: { address: null } })); bal(); render(); $('eSteps').innerHTML = ''; });
    window.addEventListener('afp:net', e => show(e.detail === 'ethereum' ? 'e' : 'k'));
    window.dispatchEvent(new CustomEvent('afp:eth-ready'));
    // prefill from the Best route page: ?net=ethereum&efrom=ETH&eto=vKOIN&eamt=0.3
    const ef = q0.get('efrom'), et = q0.get('eto'), ea = q0.get('eamt');
    if (Object.hasOwn(T, ef || '') && Object.hasOwn(T, et || '') && ef !== et && (ef === 'vKOIN' || et === 'vKOIN')) { FROM = ef; TO = et; paint(); if (+ea > 0 && /^\d*\.?\d*$/.test(ea)) $('eIn').value = ea; }
    if (q0.get('net') === 'ethereum' || q0.get('eth') === '1') { show('e'); if (+ea > 0) schedule(); }
  });
  window.EthSwap = { routes, bestQuote, quoteLeg, buildPlan, C, T, SEL };
})();
