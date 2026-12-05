// AB-023: the owner panel's "Send prepared upgrade" only lets the owner sign a deploy.js upgrade file that uploads code
// to THIS pool, paid by the connected owner wallet, with all three permission flags on and the fingerprint it names.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { checkPrepared } = require('../../js/prepared-upload.js');

// the site's own koilib bundle (a browser script: it sets Transaction, Contract, Signer as globals)
globalThis.window = globalThis; globalThis.self = globalThis;
require('../../vendor/koilib-9.4.1.min.js');
const { Transaction, Contract, Signer } = globalThis;

const key = Signer.fromSeed('afp-test-contract-key'), owner = Signer.fromSeed('afp-test-owner'), other = Signer.fromSeed('afp-test-other');
const POOL = key.address, OWNER = owner.address, OTHER = other.address;
const code = crypto.randomBytes(500), sha = crypto.createHash('sha256').update(code).digest('hex');
const CHAIN = 'EiBZK_GGVP0H_fXVAM3j6EAuz3-B-l3ejxRSewi7qIBfSA==';
const NONCE = 'KAc=';
const rebuildTx = async t => { const h = t.header; return JSON.parse(JSON.stringify(await Transaction.prepareTransaction({ header: { chain_id: h.chain_id, rc_limit: h.rc_limit, nonce: h.nonce, payer: h.payer, ...(h.payee ? { payee: h.payee } : {}) }, operations: JSON.parse(JSON.stringify(t.operations)) }))); };
const rebuildId = async t => { const h = t.header; return (await Transaction.prepareTransaction({ header: { chain_id: h.chain_id, rc_limit: h.rc_limit, nonce: h.nonce, payer: h.payer, ...(h.payee ? { payee: h.payee } : {}) }, operations: JSON.parse(JSON.stringify(t.operations)) })).id; };
const prep = async (ops, header = {}) => {
  const tx = await Transaction.prepareTransaction({ header: { chain_id: CHAIN, rc_limit: '6000000000', nonce: NONCE, payer: OWNER, ...header }, operations: ops });
  await key.signTransaction(tx);
  return JSON.parse(JSON.stringify(tx));
};
// built the way deploy.js builds it (koilib's own operation and header format)
const uploadOp = async (flags = {}) => (await new Contract({ id: POOL, abi: { methods: {} }, signer: key, bytecode: code }).deploy({ abi: '{}', authorizesCallContract: true, authorizesTransactionApplication: true, authorizesUploadContract: true, ...flags, onlyOperation: true })).operation;
let GOOD;
async function file(edit = async () => {}) {
  if (!GOOD) GOOD = await prep([await uploadOp()]);
  const f = { what: 'upgrade', contract: POOL, owner: OWNER, wasm_sha256: sha, transaction: JSON.parse(JSON.stringify(GOOD)) };
  await edit(f, f.transaction, f.transaction.operations[0].upload_contract);
  return JSON.stringify(f);
}
// for an edit that changes the operations or the header: build and sign the transaction again so its id is consistent
const resign = async (f, ops, header) => { f.transaction = await prep(ops, header); };
const want = { owner: OWNER, contract: POOL, nonce: NONCE, chainId: CHAIN, rebuildId, abi: '{}' }; // abi: the ABI text the fixture upload carries (AB-053)

test('a good upgrade file passes and shows the fingerprint', async () => {
  const r = await checkPrepared(await file(), want);
  assert.deepStrictEqual(r.errors, []);
  assert.ok(r.ok);
  assert.ok(r.rows.some(([l, v]) => l === 'Code fingerprint' && v === sha));
});

const bad = {
  'not JSON': async () => 'nope',
  'a deploy file': () => file(f => { f.what = 'deploy'; }),
  'another contract': () => file(f => { f.contract = OTHER; }),
  'upload to another contract': () => file(async f => resign(f, [{ upload_contract: { ...(await uploadOp()).upload_contract, contract_id: OTHER } }])),
  'another payer (the pool itself)': () => file(async f => resign(f, [await uploadOp()], { payer: POOL })),
  'another payee': () => file(async f => resign(f, [await uploadOp()], { payee: OTHER })),
  'stale nonce': () => file(async f => resign(f, [await uploadOp()], { nonce: 'KAY=' })),
  'another network': () => file(async f => resign(f, [await uploadOp()], { chain_id: 'EiAAAA==' })),
  'a second operation': async () => { return file(async f => resign(f, [await uploadOp(), { call_contract: { contract_id: POOL, entry_point: 1, args: '' } }])); },
  'a call instead of an upload': () => file(async f => resign(f, [{ call_contract: { contract_id: POOL, entry_point: 1, args: '' } }])),
  'call flag off': () => file(async f => resign(f, [await uploadOp({ authorizesCallContract: false })])),
  'upload flag off': () => file(async f => resign(f, [await uploadOp({ authorizesUploadContract: false })])),
  'transaction-application flag off': () => file(async f => resign(f, [await uploadOp({ authorizesTransactionApplication: false })])),
  'code differs from the named fingerprint': () => file(f => { f.wasm_sha256 = 'ab'.repeat(32); }),
  'no contract-key signature': () => file((f, t) => { t.signatures = []; }),
  'already two signatures': () => file((f, t) => { t.signatures.push(t.signatures[0]); }),
  // the attack: a header (and so an id and a signature) made for OTHER operations, shown next to a harmless upload
  'a header made for different operations': () => file(async (f, t) => {
    const hidden = await prep([{ call_contract: { contract_id: '15DJN4a8SgrbGhhGksSBASiSYjGnMU8dGL', entry_point: 670398154, args: 'AAAA' } }]);
    t.header = hidden.header; t.id = hidden.id; t.signatures = hidden.signatures;
  }),
  'an id that does not match the header': () => file((f, t) => { t.id = '0x1220' + 'cd'.repeat(32); }),
};
for (const [name, mk] of Object.entries(bad)) {
  test('refused: ' + name, async () => {
    const r = await checkPrepared(await mk(), want);
    assert.strictEqual(r.ok, false);
    assert.ok(r.errors.length > 0);
  });
}

test('the owner panel checks the file, then makes sure Kondor changed nothing but adding a signature', () => {
  const js = fs.readFileSync(path.join(__dirname, '..', '..', 'js', 'pools.js'), 'utf8');
  const fn = js.slice(js.indexOf('async function doSendPrepared'), js.indexOf('function renderFees'));
  assert.match(fn, /W\.address !== OWNER/);
  // (audit round 3: the same flow serves the pool and the Baskets contract through a target; both targets read the
  // contract's own upload window before the owner signs)
  assert.match(fn, /checkPrepared\(.*owner: W\.address, contract: tgt\.contract, kinds: tgt\.kinds, name: tgt\.name, nonce, chainId, rebuildId/);
  assert.match(fn, /await tgt\.window\(\)/);
  assert.match(fn, /\(await tgt\.owner\(\)\) !== W\.address/);
  const targets = js.slice(js.indexOf('const POOL_TARGET'), js.indexOf('async function doSendPrepared'));
  assert.strictEqual((targets.match(/get_upgrade\(\)/g) || []).length, 2, 'pool and Baskets targets both read the window');
  assert.match(targets, /kinds: \['baskets-upgrade'\], wasm: BASKETS_WASM_SHA256/);
  assert.match(fn, /if \(!r\.ok\) throw/);
  assert.match(fn, /await review\(/);
  assert.match(fn, /TermsGate/);
  // what Kondor returns goes through checkSigned (tested below): same operations, network, nonce, payer; the id is
  // rebuilt from its contents; only an unchanged transaction with the contract signature kept is sent directly
  assert.match(fn, /checkSigned\(signed, r\.tx, \{ rebuildTx, maxRc \}\)/);
  assert.match(js, /const rebuildTx = async t => .*prepareTransaction\(\{ header: \{ chain_id: h\.chain_id, rc_limit: h\.rc_limit, nonce: h\.nonce, payer: h\.payer/);
  // checked before it is sent: the send comes after the check
  assert.ok(fn.indexOf('provider.sendTransaction(c.tx') > 0 && fn.indexOf('checkSigned(') < fn.indexOf('provider.sendTransaction(c.tx'));
  assert.ok(!/sendTransaction\(signed/.test(fn) && /transaction: c\.tx \}/.test(fn), 'only the checked transaction (the file\'s operations) is sent or saved');
  const html = fs.readFileSync(path.join(__dirname, '..', '..', 'index.html'), 'utf8');
  assert.ok(html.indexOf('js/prepared-upload.js?v=') > 0 && html.indexOf('js/prepared-upload.js?v=') < html.indexOf('js/pools.js?v='));
});

// After Kondor signs: it may re-set the mana limit (new header, new id) and return only its own signature. That is
// accepted (the contract key then signs the final id in deploy.js send); anything else changing is refused.
const { checkSigned } = require('../../js/prepared-upload.js');
const kondorLike = async (orig, header = {}, keepContractSig = false) => {
  const t = await Transaction.prepareTransaction({ header: { ...orig.header, ...header }, operations: JSON.parse(JSON.stringify(orig.operations)) });
  t.signatures = keepContractSig && t.id === orig.id ? [...orig.signatures] : [];
  await owner.signTransaction(t);
  return JSON.parse(JSON.stringify(t));
};
test('signed: Kondor adding only its signature can be sent as it is', async () => {
  const orig = JSON.parse(await file()).transaction;
  const c = await checkSigned(await kondorLike(orig, {}, true), orig, { rebuildTx, maxRc: '9000000000' });
  assert.deepStrictEqual(c.errors, []); assert.strictEqual(c.direct, true);
});
test('signed: Kondor re-setting the mana limit is accepted but not sent directly (contract key signs again)', async () => {
  const orig = JSON.parse(await file()).transaction;
  const s = await kondorLike(orig, { rc_limit: '5000000000' });
  assert.notStrictEqual(s.id, orig.id);
  const c = await checkSigned(s, orig, { rebuildTx, maxRc: '9000000000' });
  assert.deepStrictEqual(c.errors, []); assert.strictEqual(c.ok, true); assert.strictEqual(c.direct, false);
});
test('signed: Kondor dropping the contract signature (same id) is not sent directly', async () => {
  const orig = JSON.parse(await file()).transaction;
  const c = await checkSigned(await kondorLike(orig), orig, { rebuildTx, maxRc: '9000000000' });
  assert.strictEqual(c.ok, true); assert.strictEqual(c.direct, false);
});
const badSigned = {
  'other operations': async orig => { const t = await Transaction.prepareTransaction({ header: { ...orig.header }, operations: [{ call_contract: { contract_id: POOL, entry_point: 1, args: '' } }] }); await owner.signTransaction(t); return JSON.parse(JSON.stringify(t)); },
  'another payer': orig => kondorLike(orig, { payer: OTHER }),
  'another nonce': orig => kondorLike(orig, { nonce: 'KAY=' }),
  'another network': orig => kondorLike(orig, { chain_id: 'EiAAAA==' }),
  'a payee added': orig => kondorLike(orig, { payee: OTHER }),
  'mana limit above the owner\'s mana': orig => kondorLike(orig, { rc_limit: '99000000000' }),
  'an id that does not match': async orig => ({ ...(await kondorLike(orig)), id: orig.id.slice(0, -2) + '00' }),
  'no signature': async orig => ({ ...(await kondorLike(orig)), signatures: [] }),
};
for (const [name, make] of Object.entries(badSigned)) {
  test(`signed: refused when Kondor returns ${name}`, async () => {
    const orig = JSON.parse(await file()).transaction;
    const c = await checkSigned(await make(orig), orig, { rebuildTx, maxRc: '9000000000' });
    assert.strictEqual(c.ok, false, name);
  });
}
test('pools.js: a re-made transaction is saved for deploy.js send, never sent with a stale contract signature', () => {
  const js = fs.readFileSync(path.join(__dirname, '..', '..', 'js', 'pools.js'), 'utf8');
  const f = js.slice(js.indexOf('async function doSendPrepared('), js.indexOf('\n  }\n', js.indexOf('async function doSendPrepared(')));
  assert.match(f, /const c = await window\.AFPPrepared\.checkSigned\(signed, r\.tx, \{ rebuildTx, maxRc \}\)/);
  assert.match(f, /if \(!c\.ok\) throw/);
  // the mana check is never skipped: an unreadable mana stops before Kondor opens
  assert.ok(/if \(!\(Number\(maxRc\) > 0\)\) throw/.test(f) && f.indexOf('Number(maxRc) > 0') < f.indexOf('signTransaction(tx'));
  assert.ok(f.indexOf('if (!c.direct) {') > 0 && f.indexOf('if (!c.direct) {') < f.indexOf('provider.sendTransaction(c.tx'));
  assert.match(f, /a\.download = name/);
});

// Seen on mainnet (3 Dec 2026): after the mana-limit fix, Kondor still came back with "changed operations". Kondor
// re-writes the operations (key order, base64 form, default fields): that is accepted when the signed id commits to the
// file's operations, encoded; the file's operations are what is saved or sent.
const rewrite = ops => ops.map(o => { const u = o.upload_contract; const b = Buffer.from(u.bytecode, 'base64url').toString('base64');
  return { upload_contract: { authorizes_upload_contract: u.authorizes_upload_contract, authorizes_transaction_application: u.authorizes_transaction_application, authorizes_call_contract: u.authorizes_call_contract, abi: u.abi, bytecode: b.replace(/\+/g, '-').replace(/\//g, '_'), contract_id: u.contract_id } }; });
test('signed: Kondor re-writing the operations (same encoding) is accepted, and the file operations are kept', async () => {
  const orig = JSON.parse(await file()).transaction;
  const s = await kondorLike(orig, { rc_limit: '5000000000' });
  s.operations = rewrite(s.operations);
  assert.notStrictEqual(JSON.stringify(s.operations), JSON.stringify(orig.operations));
  const c = await checkSigned(s, orig, { rebuildTx, maxRc: '9000000000' });
  assert.deepStrictEqual(c.errors, []); assert.strictEqual(c.ok, true); assert.strictEqual(c.direct, false);
  assert.strictEqual(JSON.stringify(c.tx.operations), JSON.stringify(orig.operations));
  assert.strictEqual(c.tx.id, s.id); assert.deepStrictEqual(c.tx.signatures, s.signatures);
});
test('signed: Kondor dropping the abi or a flag is refused and says what differs', async () => {
  const orig = JSON.parse(await file()).transaction;
  for (const edit of [u => { delete u.abi; }, u => { u.authorizes_upload_contract = false; }, u => { u.bytecode = u.bytecode.slice(0, -8); }]) {
    const ops = JSON.parse(JSON.stringify(orig.operations)); edit(ops[0].upload_contract);
    const t = await Transaction.prepareTransaction({ header: { ...orig.header }, operations: ops }); t.signatures = []; await owner.signTransaction(t);
    const c = await checkSigned(JSON.parse(JSON.stringify(t)), orig, { rebuildTx, maxRc: '9000000000' });
    assert.strictEqual(c.ok, false); assert.strictEqual(c.tx, null);
    assert.match(c.errors.join(' '), /Kondor changed the operations\. \(Kondor: upload_contract\{/);
  }
});

test('signed: what is sent or saved is the rebuilt header, the file operations and the signatures (direct path too)', async () => {
  const orig = JSON.parse(await file()).transaction;
  const s = await kondorLike(orig, {}, true);
  s.extra = 'x'; s.header.extra = 'y';
  const c = await checkSigned(s, orig, { rebuildTx, maxRc: '9000000000' });
  assert.strictEqual(c.direct, true);
  assert.deepStrictEqual(Object.keys(c.tx).sort(), ['header', 'id', 'operations', 'signatures']);
  assert.deepStrictEqual(c.tx.header, orig.header); assert.strictEqual(c.tx.id, orig.id);
  assert.strictEqual(JSON.stringify(c.tx.operations), JSON.stringify(orig.operations));
  assert.deepStrictEqual(c.tx.signatures, s.signatures); assert.strictEqual(c.tx.signatures.length, 2);
});
test('signed: a header whose operation fingerprint names other operations is refused even if the id matches', async () => {
  const orig = JSON.parse(await file()).transaction;
  const s = await kondorLike(orig, { rc_limit: '5000000000' });
  s.header.operation_merkle_root = 'EiA' + 'A'.repeat(43);
  const c = await checkSigned(s, orig, { rebuildTx, maxRc: '9000000000' });
  assert.strictEqual(c.ok, false); assert.match(c.errors.join(' '), /names other operations/);
});

test('with a pinned build, any other code is refused even when the file names its fingerprint', async () => {
  const ok = await checkPrepared(await file(), { ...want, wasmSha256: sha });
  assert.deepStrictEqual(ok.errors, []);
  const r = await checkPrepared(await file(), { ...want, wasmSha256: 'ab'.repeat(32) });
  assert.ok(!r.ok);
  assert.ok(r.errors.some(e => /not the pool code build this page expects/.test(e)), r.errors.join(' | '));
});

// AB-041 Baskets upgrade: the kind of file decides which Owner-page button can send it (defence in depth beside the contract and code pins)
test('a Baskets upgrade file is refused by the pool button, and a pool file by the Baskets button', async () => {
  const bk = await file(f => { f.what = 'baskets-upgrade'; });
  const viaPool = await checkPrepared(bk, want);
  assert.strictEqual(viaPool.ok, false);
  assert.ok(viaPool.errors.some(e => /not an upgrade/.test(e)), viaPool.errors.join(' | '));
  const viaBk = await checkPrepared(bk, { ...want, kinds: ['baskets-upgrade'], name: 'Baskets' });
  assert.deepStrictEqual(viaBk.errors, []);
  for (const kind of ['upgrade', 'reupload']) {
    const r = await checkPrepared(await file(f => { f.what = kind; }), { ...want, kinds: ['baskets-upgrade'], name: 'Baskets' });
    assert.strictEqual(r.ok, false, kind);
    assert.ok(r.errors.some(e => /not the right kind of file/.test(e)), r.errors.join(' | '));
  }
  const other = await checkPrepared(await file(f => { f.what = 'baskets-upgrade'; f.contract = OTHER; }), { ...want, kinds: ['baskets-upgrade'], name: 'Baskets' });
  assert.ok(other.errors.some(e => /not the Baskets contract/.test(e)), other.errors.join(' | '));
});

test('AB-053: a file whose upload has another ABI, or extra fields, is refused; a page without the ABI refuses too', async () => {
  const other = await checkPrepared(await file(), { ...want, abi: '{"methods":{}}' });
  assert.ok(!other.ok && other.errors.some(e => /ABI/.test(e)));
  const none = await checkPrepared(await file(), { ...want, abi: undefined });
  assert.ok(!none.ok && none.errors.some(e => /ABI/.test(e)));
});

test('AB-053: the owner page passes its own copy of the pool and Baskets ABI to the check', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'js', 'pools.js'), 'utf8');
  assert.match(src, /POOL_TARGET = \(\) => \(\{[^\n]*abi: JSON\.stringify\(window\.POOL_ABI\)/);
  assert.match(src, /BASKETS_TARGET = \(\) => \(\{[^\n]*abi: JSON\.stringify\(window\.BASKETS_ABI\)/);
  assert.match(src, /wasmSha256: tgt\.wasm, abi: tgt\.abi \}/);
  // deploy.js writes JSON.stringify(build ABI): the page copies are generated from the same files
  const pool = require(path.join(__dirname, '..', '..', 'contracts', 'pool', 'build', 'pool-abi.json'));
  const pageText = fs.readFileSync(path.join(__dirname, '..', '..', 'js', 'poolabi.js'), 'utf8');
  assert.ok(pageText.includes(JSON.stringify(pool)), 'js/poolabi.js holds exactly JSON.stringify(pool-abi.json)');
  const bk = require(path.join(__dirname, '..', '..', 'contracts', 'baskets', 'build', 'baskets-abi.json'));
  assert.ok(fs.readFileSync(path.join(__dirname, '..', '..', 'js', 'basketsabi.js'), 'utf8').includes(JSON.stringify(bk)), 'js/basketsabi.js holds exactly JSON.stringify(baskets-abi.json)');
});
