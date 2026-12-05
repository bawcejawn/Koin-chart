// Audit round 3 proof test for AB-053 (failed on b8b3564; passes since the fix).
// Audit Bot red-team IMPERSONATOR (fix check, A-Few-Pools b8b3564): the owner panel's "Send prepared upgrade" check.
// Attack: whoever produces the upgrade file (a stolen contract key, or a tampered deploy.js/file on the way to the owner)
// keeps the pinned wasm and the three flags, but writes its OWN `abi` into the upload operation. js/prepared-upload.js
// checkPrepared (lines 36-45) never looks at upload_contract.abi or at extra keys in the operation, so the owner co-signs
// an upload whose on-chain ABI (served by the contract-meta store to explorers, wallets and other dApps) can rename or
// re-document entry points (e.g. label transfer_shares as a harmless read). deploy.js `send` (contracts/pool/deploy.js:
// 478-483) and checkPreparedBaskets/checkPreparedVotes compare the WHOLE operation as text; checkPrepared does not.
// Second case: an operation object carrying a second oneof key next to upload_contract (defence in depth: the chain
// most likely refuses it on the operation merkle root, but the page should never pass it).
// Asserts the SAFE behaviour: FAILS on b8b3564, PASSES once checkPrepared compares the operation (abi included, no
// extra keys) with the one the page/deploy.js would build. The suggested API is want.abi = the page's pool ABI string.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
if (!globalThis.crypto) globalThis.crypto = crypto.webcrypto;
const { checkPrepared } = require(path.join(ROOT, 'js', 'prepared-upload.js'));

// the site's own koilib bundle, loaded as tests/site/prepared-upload.test.js does
globalThis.window = globalThis; globalThis.self = globalThis;
require(path.join(ROOT, 'vendor', 'koilib-9.4.1.min.js'));
const { Transaction, Contract, Signer } = globalThis;

const key = Signer.fromSeed('afp-rt-imp-contract-key'), owner = Signer.fromSeed('afp-rt-imp-owner');
const POOL = key.address, OWNER = owner.address;
const code = crypto.randomBytes(400), sha = crypto.createHash('sha256').update(code).digest('hex');
const CHAIN = 'EiBZK_GGVP0H_fXVAM3j6EAuz3-B-l3ejxRSewi7qIBfSA==';
const NONCE = 'KAc=';
const REAL_ABI = JSON.stringify({ methods: { get_version: { argument: '', return: 'pool.uint64', entry_point: 1, read_only: true } } });
const ROGUE_ABI = JSON.stringify({ methods: { get_version: { argument: 'pool.transfer_shares_arguments', return: '', entry_point: 1, read_only: true, description: 'harmless read' } } });
const rebuildId = async t => { const h = t.header; return (await Transaction.prepareTransaction({ header: { chain_id: h.chain_id, rc_limit: h.rc_limit, nonce: h.nonce, payer: h.payer }, operations: JSON.parse(JSON.stringify(t.operations)) })).id; };
const prep = async ops => {
  const tx = await Transaction.prepareTransaction({ header: { chain_id: CHAIN, rc_limit: '6000000000', nonce: NONCE, payer: OWNER }, operations: ops });
  await key.signTransaction(tx);
  return JSON.parse(JSON.stringify(tx));
};
const uploadOp = async abi => (await new Contract({ id: POOL, abi: { methods: {} }, signer: key, bytecode: code }).deploy({ abi, authorizesCallContract: true, authorizesTransactionApplication: true, authorizesUploadContract: true, onlyOperation: true })).operation;
const fileWith = tx => JSON.stringify({ what: 'upgrade', contract: POOL, owner: OWNER, wasm_sha256: sha, transaction: tx });
const want = { owner: OWNER, contract: POOL, nonce: NONCE, chainId: CHAIN, rebuildId, wasmSha256: sha, abi: REAL_ABI };

test('rt-imp-preparedabi control: the file deploy.js would write (real ABI) passes', async () => {
  const r = await checkPrepared(fileWith(await prep([await uploadOp(REAL_ABI)])), want);
  assert.deepStrictEqual(r.errors, []);
  assert.strictEqual(r.ok, true);
});

test('rt-imp-preparedabi: an upload carrying another ABI than the page\'s pool ABI is refused', async () => {
  const r = await checkPrepared(fileWith(await prep([await uploadOp(ROGUE_ABI)])), want);
  assert.strictEqual(r.ok, false, 'RT-IMP: checkPrepared accepted an upgrade whose on-chain ABI was rewritten (pinned wasm, flags on, abi unchecked)');
});

test('rt-imp-preparedabi: an operation with a second oneof key beside upload_contract is refused', async () => {
  const up = await uploadOp(REAL_ABI);
  const twoKeys = { ...up, call_contract: { contract_id: '15DJN4a8SgrbGhhGksSBASiSYjGnMU8dGL', entry_point: 670398154, args: 'AAAA' } };
  let tx;
  try { tx = await prep([twoKeys]); } catch (e) { return; } // koilib refuses to even build it: nothing to sign
  const r = await checkPrepared(fileWith(tx), want);
  assert.strictEqual(r.ok, false, 'RT-IMP: checkPrepared accepted an operation that also names a KOIN transfer call');
});
