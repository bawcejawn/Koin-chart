// Pool v4 on the pools page: "Move these shares to another wallet" (transfer_shares) only for this wallet's own
// shares, reviewed first, never to this wallet or the pool contract, and shown only once the contract answers
// get_version >= 4. "Send prepared upgrade" only accepts the v4 build in the repo.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..', '..');
const js = fs.readFileSync(path.join(root, 'js', 'pools.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const fnOf = name => js.slice(js.indexOf(`function ${name}(`), js.indexOf('\n  }\n', js.indexOf(`function ${name}(`)));

test('the page ABI has the v4 functions', () => {
  const abi = JSON.parse(fs.readFileSync(path.join(root, 'contracts', 'pool', 'build', 'pool-abi.json'), 'utf8'));
  assert.strictEqual(abi.methods.transfer_shares.argument, 'pool.transfer_shares_arguments');
  assert.strictEqual(abi.methods.transfer_shares.read_only, false);
  assert.strictEqual(abi.methods.get_version.read_only, true);
  assert.ok(abi.events['pool.shares_transfer_event']);
});

test('move shares: this wallet only, the chosen part, reviewed before anything is sent', () => {
  const f = fnOf('doMoveShares');
  assert.match(f, /if \(!V4\) throw/);
  assert.match(f, /const mv = moveTarget\(\); if \(!mv\.ok\) throw/);
  assert.match(f, /op\(pool, 'transfer_shares', \{ from: W\.address, to: mv\.to, token_a: T\[s\.p\.A\]\.id, token_b: T\[s\.p\.B\]\.id, shares: s\.shares\.toString\(\) \}\)/);
  assert.ok(f.indexOf('await review(') > 0 && f.indexOf('await review(') < f.indexOf("'transfer_shares'"));
  assert.match(f, /\['To wallet', mv\.to\]/, 'the review shows the full address');
});

test('move target: a checksummed Koinos address, never this wallet or the pool contract', () => {
  const f = fnOf('moveTarget');
  assert.match(f, /isAddr\(to\)/);
  assert.match(f, /utils\.isChecksumAddress\(to\)/);
  assert.match(f, /if \(to === W\.address\) return \{ ok: false/);
  assert.match(f, /if \(to === CONTRACT\) return \{ ok: false/);
});

test('the Move shares box is hidden until the contract says it runs v4', () => {
  assert.match(html, /<details id="rMoveBox"[^>]* hidden>/);
  for (const id of ['rMoveTo', 'rMove']) assert.match(html, new RegExp(`id="${id}"`));
  assert.match(js, /\$\('rMoveBox'\)\.hidden = !V4;/);
  assert.match(fnOf('loadVersion'), /V4 = Number\(\(await pool\.functions\.get_version\(\)\)\.result\?\.value \|\| 0\) >= 4/);
  assert.match(js, /\$\('rMove'\)\.onclick = guarded\(doMoveShares\)/);
});

test('"Send prepared upgrade" pins the pool build in the repo', () => {
  const built = crypto.createHash('sha256').update(fs.readFileSync(path.join(root, 'contracts', 'pool', 'build', 'release', 'pool.wasm'))).digest('hex');
  assert.match(js, new RegExp(`const POOL_WASM_SHA256 = '${built}';`));
  // (audit round 3: one send flow for the pool and the Baskets contract; the pool target names the pool build)
  assert.match(js, /AFPPrepared\.checkPrepared\(await fileObj\.text\(\), \{[^}]*wasmSha256: tgt\.wasm, abi: tgt\.abi \}\)/); // AB-053: and the build's ABI
  assert.match(js, /const POOL_TARGET = \(\) => \(\{ contract: CONTRACT, kinds: \['upgrade', 'reupload'\], wasm: POOL_WASM_SHA256,/);
  assert.match(js, /async function doSendPrepared\(fileObj, tgt = POOL_TARGET\(\)\)/);
});

test('Your positions and Who provides liquidity read moved shares too', () => {
  const ins = fs.readFileSync(path.join(root, 'js', 'pools-insights.js'), 'utf8');
  assert.strictEqual((ins.match(/'pool\.shares_transfer_event'/g) || []).length, 2);
  assert.match(ins, /if \(f && !f\.moved && \(f\.a > 0n \|\| f\.b > 0n\)\)/);
});
