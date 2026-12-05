// Owner panel "Send prepared upgrade": checks a transaction file made by contracts/pool/deploy.js (upgrade or reupload)
// BEFORE the owner wallet signs it. The file holds one upload of new pool code, paid by the owner wallet (AB-023: the
// pool's own address never pays mana) and already signed by the contract key. The page refuses anything else: another
// contract, another payer, a second operation, a permission flag off, or code whose fingerprint differs from the one
// the file names (the owner compares that fingerprint with the one Claude gives in chat).
(function (root) {
  const fromB64url = s => {
    const b = String(s || '').replace(/-/g, '+').replace(/_/g, '/');
    const bin = atob(b + '='.repeat((4 - (b.length % 4)) % 4));
    const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    return u;
  };
  const hex = buf => Array.from(new Uint8Array(buf), x => x.toString(16).padStart(2, '0')).join('');
  async function sha256Hex(bytes) { return hex(await (root.crypto || globalThis.crypto).subtle.digest('SHA-256', bytes)); }

  // text: the file's content. want: { owner, contract, nonce, chainId, wasmSha256 (the build accepted), rebuildId (async tx -> id rebuilt from the header
  // fields AND the operations themselves: the header's operation fingerprint must not be able to name other operations) }.
  // Returns { ok, errors, tx, sha, rows } (rows: what to show the owner before Kondor opens).
  async function checkPrepared(text, want) {
    const errors = [], no = m => errors.push(m);
    let f = null; try { f = JSON.parse(text); } catch (e) {}
    const tx = f && f.transaction;
    if (!tx || !tx.header || !Array.isArray(tx.operations) || !tx.id) return { ok: false, errors: ['This is not a prepared upgrade file from deploy.js.'] };
    const kinds = want.kinds || ['upgrade', 'reupload'];
    if (!kinds.includes(f.what)) no('This file is not ' + (want.kinds ? 'the right kind of file' : 'an upgrade') + ' (it says "' + String(f.what).slice(0, 20) + '").');
    const what = want.name || 'pool';
    if (f.contract !== want.contract) no('This file is for another contract, not the ' + what + ' contract.');
    if (tx.header.payer !== want.owner) no('This file is paid by another wallet, not the connected owner wallet.');
    if (tx.header.payee && tx.header.payee !== want.owner) no('This file uses another wallet\'s transaction count.');
    if (want.chainId && tx.header.chain_id !== want.chainId) no('This file is for another network.');
    if (want.nonce && tx.header.nonce !== want.nonce) no('This file is out of date (the owner wallet sent something since it was made). Run the deploy.js command again for a fresh file.');
    if (!tx.header.chain_id || !tx.header.rc_limit || !tx.header.nonce) no('The file\'s header is incomplete.');
    else if (typeof want.rebuildId !== 'function') no('This page can not check the file.');
    else { try { if ((await want.rebuildId(tx)) !== tx.id) no('The transaction id does not match the operations in the file.'); } catch (e) { no('The file\'s transaction can not be read.'); } }
    if (!Array.isArray(tx.signatures) || tx.signatures.length !== 1) no('The file must carry exactly one signature (the contract key\'s).');
    let sha = '';
    const op0 = tx.operations.length === 1 && tx.operations[0];
    const u = op0 && op0.upload_contract;
    if (!u || Object.keys(op0).length !== 1) no('The file must hold exactly one code upload and nothing else.');
    else {
      // AB-053: the upload's ABI (what explorers and wallets show for the contract) must be exactly the page's copy of
      // the build's ABI, as deploy.js writes it (JSON.stringify of build/*-abi.json), and the upload has no other fields
      const extra = Object.keys(u).filter(k => !['contract_id', 'bytecode', 'abi', 'authorizes_call_contract', 'authorizes_transaction_application', 'authorizes_upload_contract'].includes(k));
      if (extra.length) no('The upload carries fields this page does not expect (' + extra.slice(0, 3).join(', ').slice(0, 60) + ').');
      if (typeof want.abi !== 'string' || !want.abi) no('This page can not check the upload\'s ABI.');
      else if (u.abi !== want.abi) no('The upload\'s ABI (the method list explorers and wallets show) is not the ' + what + ' build\'s ABI.');
      if (u.contract_id !== want.contract) no('The upload is for another contract.');
      if (!(u.authorizes_call_contract && u.authorizes_upload_contract && u.authorizes_transaction_application)) no('The upload does not switch all three permission flags on.');
      try { sha = await sha256Hex(fromB64url(u.bytecode)); } catch (e) { no('The code in the file can not be read.'); }
      if (sha && sha !== f.wasm_sha256) no('The code does not match the fingerprint the file names.');
      // the page also names the one build it accepts (the pool build in the repo, js/pools.js POOL_WASM_SHA256)
      if (sha && want.wasmSha256 && sha !== want.wasmSha256) no('This is not the ' + what + ' code build this page expects (fingerprint ' + sha.slice(0, 16) + '…, expected ' + want.wasmSha256.slice(0, 16) + '…).');
    }
    const rows = [
      ['Contract', String(f.contract || '')],
      ['Paid by (owner wallet)', String(tx.header.payer || '')],
      ['Code fingerprint', sha || '?'],
      ['Permission flags', u ? [u.authorizes_call_contract && 'call', u.authorizes_upload_contract && 'upload', u.authorizes_transaction_application && 'transaction'].filter(Boolean).join(', ') + ' on' : '?'],
      ['Most mana it may use', (Number(tx.header.rc_limit || 0) / 1e8).toFixed(2) + ' KOIN'],
      ['Transaction id', String(tx.id).slice(0, 18) + '…'],
    ];
    return { ok: errors.length === 0, errors, tx, sha, rows, file: f };
  }
  // After Kondor signed: Kondor may hand back the transaction with its own mana limit (a new header, so a new id) and
  // only its own signature. That is fine as long as NOTHING else changed: same operations, chain, nonce, payer. Then
  // the contract key signs the final id afterwards (deploy.js send). Returns { ok, errors, direct } where direct means
  // Kondor changed nothing and the contract key's signature is still there, so the page can send it as it is.
  // want: { rebuildTx (async tx -> the transaction rebuilt offline from its header fields and operations), maxRc (the owner's mana, raw) }
  // A short description of the operations, so a refusal says what Kondor changed (keys, sizes; no full bytecode).
  const describe = ops => (Array.isArray(ops) ? ops : []).map(o => Object.keys(o || {}).slice(0, 5).map(k => k + '{' + (o[k] && typeof o[k] === 'object' ? Object.entries(o[k]).slice(0, 10) : []).map(([f, v]) => f + (typeof v === 'string' && v.length > 60 ? ':' + v.length + 'ch' : ':' + String(v).slice(0, 12))).join(',') + '}').join('+')).join(' | ');
  async function checkSigned(signed, original, want) {
    const errors = [], no = m => errors.push(m);
    if (!signed || !signed.header || !Array.isArray(signed.operations) || !signed.id) return { ok: false, errors: ['Kondor did not return a transaction.'] };
    const h = signed.header, o = original.header;
    if (h.chain_id !== o.chain_id) no('Kondor changed the network.');
    if (h.payer !== o.payer) no('Kondor changed who pays.');
    if ((h.payee || '') !== (o.payee || '')) no('Kondor changed the transaction count owner.');
    if (h.nonce !== o.nonce) no('Kondor changed the transaction count (nonce).');
    const rc = Number(h.rc_limit || 0);
    if (!(rc > 0)) no('Kondor removed the mana limit.');
    else if (want.maxRc && rc > Number(want.maxRc)) no('Kondor set a mana limit above what the owner wallet has.');
    // Kondor may hand back the operations written differently (key order, base64 padding, default fields left out). What
    // counts is what the signed id commits to: the id rebuilt from Kondor's header fields and the ORIGINAL operations must
    // be the signed id, so the owner's signature covers exactly the checked operations, encoded.
    let idOk = false, rebuilt = null;
    try { rebuilt = await want.rebuildTx({ header: h, operations: original.operations }); idOk = rebuilt.id === signed.id; } catch (e) {}
    if (idOk && h.operation_merkle_root && h.operation_merkle_root !== rebuilt.header.operation_merkle_root) { idOk = false; no('Kondor\'s header names other operations.'); }
    if (!idOk) no(JSON.stringify(signed.operations) !== JSON.stringify(original.operations)
      ? 'Kondor changed the operations. (Kondor: ' + describe(signed.operations).slice(0, 400) + ' ; file: ' + describe(original.operations).slice(0, 400) + ')'
      : 'The signed transaction id does not match its contents.');
    if (!Array.isArray(signed.signatures) || !signed.signatures.length) no('Kondor returned no signature.');
    const direct = errors.length === 0 && signed.id === original.id && signed.signatures.length === 2 && signed.signatures[0] === original.signatures[0];
    // the transaction to send or save: the header and id rebuilt here (never Kondor's own objects), the file's
    // operations, and Kondor's signatures
    const tx = errors.length ? null : { id: rebuilt.id, header: rebuilt.header, operations: JSON.parse(JSON.stringify(original.operations)), signatures: [...signed.signatures] };
    return { ok: errors.length === 0, errors, direct, tx };
  }
  // Owner page "Send prepared Baskets setup": a file made by contracts/baskets/deploy.js (deploy). It must hold exactly
  // two operations, rebuilt here from scratch and compared as text: the upload of the code in the file (its fingerprint
  // shown to the owner) with the call and upload flags on, and initialize with the connected owner, the official vUSDT,
  // the site's fee wallet and Carl's settings. The code must be the build the page names (initialize runs inside the
  // owner-signed transaction). want: { owner, feeTo, payToken, settings, wasmSha256, nonce, chainId, rebuildId,
  // expectedOps (async (contract, bytecodeB64) -> the two operations as the page builds them) }.
  async function checkPreparedBaskets(text, want) {
    const errors = [], no = m => errors.push(m);
    let f = null; try { f = JSON.parse(text); } catch (e) {}
    const tx = f && f.transaction;
    if (!tx || !tx.header || !Array.isArray(tx.operations) || !tx.id || f.what !== 'baskets-deploy') return { ok: false, errors: ['This is not a Baskets setup file from contracts/baskets/deploy.js.'] };
    const s = want.settings || {};
    if (!/^1[1-9A-HJ-NP-Za-km-z]{25,34}$/.test(f.contract || '') || f.contract === want.owner) no('The file does not name a separate contract address.');
    if (f.owner !== want.owner || tx.header.payer !== want.owner) no('This file is for another owner, or paid by another wallet, not the connected owner wallet.');
    if (tx.header.payee && tx.header.payee !== want.owner) no('This file uses another wallet\'s transaction count.');
    if (f.fee_to !== want.feeTo) no('Payments would go to ' + String(f.fee_to).slice(0, 40) + ', not the site\'s fee wallet.');
    if (f.pay_token !== want.payToken) no('The pay token is not the official vUSDT.');
    if (f.price_per_week !== s.price_per_week || f.max_active !== s.max_active || f.request_fee !== s.request_fee) no('The price, the number at once or the request fee is not what you chose.');
    if (want.chainId && tx.header.chain_id !== want.chainId) no('This file is for another network.');
    if (want.nonce && tx.header.nonce !== want.nonce) no('This file is out of date (the owner wallet sent something since it was made). Run the deploy.js command again for a fresh file.');
    if (!tx.header.chain_id || !tx.header.rc_limit || !tx.header.nonce) no('The file\'s header is incomplete.');
    if (!Array.isArray(tx.signatures) || tx.signatures.length !== 1) no('The file must carry exactly one signature (the contract key\'s).');
    let sha = '';
    const u = tx.operations.length === 2 && tx.operations[0].upload_contract;
    if (!u) no('The file must hold exactly the code upload and the initialize call, nothing else.');
    else {
      try { sha = await sha256Hex(fromB64url(u.bytecode)); } catch (e) { no('The code in the file can not be read.'); }
      if (sha && sha !== f.wasm_sha256) no('The code does not match the fingerprint the file names.');
      if (!want.wasmSha256 || sha !== want.wasmSha256) no('The code is not the Baskets contract this page was built for.');
      let same = false;
      try { same = JSON.stringify(await want.expectedOps(f.contract, u.bytecode)) === JSON.stringify(tx.operations); } catch (e) {}
      if (!same) no('The operations are not exactly the upload (call and upload flags on) and initialize with your wallet, vUSDT, the fee wallet and your settings.');
    }
    if (!errors.length) {
      if (typeof want.rebuildId !== 'function') no('This page can not check the file.');
      else { try { if ((await want.rebuildId(tx)) !== tx.id) no('The transaction id does not match the operations in the file.'); } catch (e) { no('The file\'s transaction can not be read.'); } }
    }
    const n = v => (Number(v || 0) / 1e8).toString();
    const rows = [
      ['New Baskets contract', String(f.contract || '')],
      ['Paid by (owner wallet)', String(tx.header.payer || '')],
      ['Code fingerprint', sha || '?'],
      ['Payments go to', String(f.fee_to || '')],
      ['Price', n(f.price_per_week) + ' vUSDT a week, request fee ' + n(f.request_fee) + ' vUSDT, up to ' + Number(f.max_active || 0) + ' at once'],
      ['Most mana it may use', (Number(tx.header.rc_limit || 0) / 1e8).toFixed(2) + ' KOIN'],
      ['Transaction id', String(tx.id).slice(0, 18) + '…'],
    ];
    return { ok: errors.length === 0, errors, tx, sha, rows, file: f };
  }
  // The two operations of the Baskets set-up, written exactly as contracts/baskets/deploy.js makes them with koilib
  // (deploy() needs a signer, so the upload is written out here; the test compares both). init: initialize's arguments.
  async function basketsSetupOps(Contract, abi, contract, bytecodeB64, init) {
    const c = new Contract({ id: contract, abi: JSON.parse(JSON.stringify(abi)) });
    return JSON.parse(JSON.stringify([
      { upload_contract: { contract_id: contract, bytecode: String(bytecodeB64), abi: JSON.stringify(abi), authorizes_call_contract: true, authorizes_upload_contract: true } },
      (await c.functions.initialize(init, { onlyOperation: true })).operation,
    ]));
  }
  // Owner page "Send prepared Roadmap votes setup": a file made by contracts/votes/deploy.js (deploy). It must hold exactly
  // two operations, rebuilt here from scratch and compared as text: the upload of a NEW contract (its own address, never
  // the owner's) with all three permission flags on, and initialize with the connected owner wallet. Paid by that
  // wallet. Only the exact build the page names, with the page's own ABI. want: { owner, wasmSha256, nonce, chainId,
  // rebuildId, expectedOps (async (contract, bytecodeB64) -> the two operations as the page builds them) }.
  async function checkPreparedVotes(text, want) {
    const errors = [], no = m => errors.push(m);
    let f = null; try { f = JSON.parse(text); } catch (e) {}
    const tx = f && f.transaction;
    if (!tx || !tx.header || !Array.isArray(tx.operations) || !tx.id || f.what !== 'votes-deploy') return { ok: false, errors: ['This is not a Roadmap votes setup file from contracts/votes/deploy.js.'] };
    if (!/^1[1-9A-HJ-NP-Za-km-z]{25,34}$/.test(f.contract || '') || f.contract === want.owner) no('The file does not name a separate contract address.');
    if (f.owner !== want.owner || tx.header.payer !== want.owner) no('This file is for another owner, or paid by another wallet, not the connected owner wallet.');
    if (tx.header.payee && tx.header.payee !== want.owner) no('This file uses another wallet\'s transaction count.');
    if (want.chainId && tx.header.chain_id !== want.chainId) no('This file is for another network.');
    if (want.nonce && tx.header.nonce !== want.nonce) no('This file is out of date (the owner wallet sent something since it was made). Run the deploy.js command again for a fresh file.');
    if (!tx.header.chain_id || !tx.header.rc_limit || !tx.header.nonce) no('The file\'s header is incomplete.');
    if (!Array.isArray(tx.signatures) || tx.signatures.length !== 1) no('The file must carry exactly one signature (the contract key\'s).');
    let sha = '';
    const u = tx.operations.length === 2 && tx.operations[0].upload_contract;
    if (!u) no('The file must hold exactly the code upload and the initialize call, nothing else.');
    else {
      if (!(u.authorizes_call_contract && u.authorizes_upload_contract && u.authorizes_transaction_application)) no('The upload does not switch all three permission flags on.');
      try { sha = await sha256Hex(fromB64url(u.bytecode)); } catch (e) { no('The code in the file can not be read.'); }
      if (sha && sha !== f.wasm_sha256) no('The code does not match the fingerprint the file names.');
      if (!want.wasmSha256 || sha !== want.wasmSha256) no('The code is not the Roadmap votes contract this page was built for.');
      let same = false;
      try { same = JSON.stringify(await want.expectedOps(f.contract, u.bytecode)) === JSON.stringify(tx.operations); } catch (e) {}
      if (!same) no('The operations are not exactly the upload (three flags on) and initialize with your wallet as owner.');
    }
    if (!errors.length) {
      if (typeof want.rebuildId !== 'function') no('This page can not check the file.');
      else { try { if ((await want.rebuildId(tx)) !== tx.id) no('The transaction id does not match the operations in the file.'); } catch (e) { no('The file\'s transaction can not be read.'); } }
    }
    const rows = [
      ['New Roadmap votes contract', String(f.contract || '')],
      ['Paid by (owner wallet)', String(tx.header.payer || '')],
      ['Owner of the contract', String(f.owner || '')],
      ['Code fingerprint', sha || '?'],
      ['Most mana it may use', (Number(tx.header.rc_limit || 0) / 1e8).toFixed(2) + ' KOIN'],
      ['Transaction id', String(tx.id).slice(0, 18) + '…'],
    ];
    return { ok: errors.length === 0, errors, tx, sha, rows, file: f };
  }
  // The two operations of the Roadmap votes set-up, written exactly as contracts/votes/deploy.js makes them with koilib
  // (deploy() needs a signer, so the upload is written out here; the test compares both).
  async function votesSetupOps(Contract, abi, contract, bytecodeB64, owner) {
    const c = new Contract({ id: contract, abi: JSON.parse(JSON.stringify(abi)) });
    return JSON.parse(JSON.stringify([
      { upload_contract: { contract_id: contract, bytecode: String(bytecodeB64), abi: JSON.stringify(abi), authorizes_call_contract: true, authorizes_transaction_application: true, authorizes_upload_contract: true } },
      (await c.functions.initialize({ owner }, { onlyOperation: true })).operation,
    ]));
  }
  const api = { checkPrepared, checkSigned, checkPreparedBaskets, basketsSetupOps, checkPreparedVotes, votesSetupOps };
  if (typeof module === 'object' && module.exports) module.exports = api; else root.AFPPrepared = api;
})(typeof window !== 'undefined' ? window : globalThis);
