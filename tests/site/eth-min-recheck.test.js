'use strict';
// AB-058 (audit round 3): the Ethereum tab never signs a lower minimum than the one on screen without asking again,
// and the quote + simulation at send time go through the wallet's own node. Harness copied from
// site.rt-web-eth-chain-switch.test.js (audit 89c4f22).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..', '..');
const src = f => fs.readFileSync(path.join(ROOT, 'js', f), 'utf8');
const WORD = '0x' + (10n ** 18n).toString(16).padStart(64, '0');
const UR = '0x66a9893cc07d91d95644aedd05d03f95e1dba8af';

async function runSwap(walletWord, between = () => {}) {
  const els = {};
  const el = id => els[id] || (els[id] = {
    id, value: '', innerHTML: '', textContent: '', hidden: false, disabled: false, readOnly: true, onclick: null, onchange: null,
    setAttribute() {}, addEventListener() {}, scrollIntoView() {}, classList: { toggle() {} }, closest() { return null; },
  });
  const ready = [], handlers = {}, sent = [];
  let chain = '0x1';
  const ethereum = {
    request: async ({ method, params }) => {
      if (method === 'eth_chainId') return chain;
      if (method === 'wallet_switchEthereumChain') { chain = params[0].chainId; return null; }
      if (method === 'eth_requestAccounts') return ['0x1111111111111111111111111111111111111111'];
      if (method === 'eth_getBalance') return '0x' + (10n ** 20n).toString(16);
      if (method === 'eth_call') return walletWord;
      if (method === 'eth_sendTransaction') {
        sent.push({ to: String(params[0].to).toLowerCase(), chain });
        // while the user confirms the Permit2 approval, the wallet ends up on another network (Polygon)
        return '0x' + String(sent.length).padStart(64, '0');
      }
      throw new Error('unexpected ' + method);
    },
    on: (ev, fn) => { handlers[ev] = fn; },
  };
  const ctx = {
    console, URLSearchParams, setTimeout, clearTimeout,
    CustomEvent: class { constructor(t, o) { this.type = t; this.detail = o && o.detail; } },
    location: { search: '?eth=1&efrom=USDC&eto=vKOIN&eamt=1', hostname: 'afewpools.com' },
    document: { activeElement: null, getElementById: el, querySelectorAll: () => [], addEventListener: (t, f) => { if (t === 'DOMContentLoaded') ready.push(f); } },
    addEventListener() {}, dispatchEvent() {},
    // the public Ethereum node (quotes, allowances, simulation, receipts): always mainnet, always fine
    fetch: async (url, opt) => {
      const { method } = JSON.parse(opt.body);
      const result = method === 'eth_getTransactionReceipt' ? { status: '0x1' } : WORD;
      return { json: async () => ({ jsonrpc: '2.0', id: 1, result }) };
    },
    ethereum,
    TermsGate: { connect: async () => true, beforeSend: async () => true },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(src('pools-config.js'), ctx, { filename: 'pools-config.js' });
  vm.runInContext(src('eth-abi.js'), ctx, { filename: 'eth-abi.js' });
  vm.runInContext(src('eth-swap.js'), ctx, { filename: 'eth-swap.js' });
  el('swapE'); el('slip').value = '0.5';
  for (const f of ready) f();
  el('eIn').value = '1';
  await el('eGo').onclick(); // first press: connect (Terms agreed in the mock)
  between(el);
  await el('eGo').onclick(); // second press: approvals + swap
  return { sent: sent.filter(s => s.to === UR), steps: el('eSteps').innerHTML };
}

const HALF = '0x' + (5n * 10n ** 17n).toString(16).padStart(64, '0');
test('AB-058: the price at send time (read through the wallet) is lower than shown: nothing is sent, the user is asked again', async () => {
  const r = await runSwap(HALF);
  assert.strictEqual(r.sent.length, 0, 'no swap was sent');
  assert.match(r.steps, /price moved/);
});
test('AB-058 control: the same price at send time: the swap is sent', async () => {
  const r = await runSwap(WORD);
  assert.strictEqual(r.sent.length, 1);
});

test('AB-058: the amount changed after the quote was shown (no new quote on screen): nothing is sent', async () => {
  const r = await runSwap(WORD, el => { el('eIn').value = '2'; });
  assert.strictEqual(r.sent.length, 0);
  assert.match(r.steps, /not up to date/);
});
