'use strict';
// AB-059 (audit round 3), site part: copycat look-alikes, test hooks, holders page escaping, Terms CSP.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
const S = require(path.join(ROOT, 'js', 'token-safety.js'));

test('AB-059: Latin small-capital, Cherokee and Armenian look-alikes of a trusted symbol are copycats', () => {
  const trusted = [{ sym: 'KOIN', id: '19GYjDBVXU7keLbYvMLazsGQn3GTWHjHkK' }, { sym: 'vUSDT', id: '12VoHz41a4HtfiyhTWbg9RXqGMRbYk6pXh' }];
  for (const sym of ['ᴋᴏɪɴ', 'ᏦOIN', 'KօIN', 'vՍSDT', 'ᴠᴜꜱᴅᴛ', 'ꮶᴏɪɴ', 'KỌỊN', 'ＫＯＩＮ', 'КОIN']) {
    assert.ok(S.blockReason({ sym, id: '1Fake' + sym.length }, trusted), sym + ' is caught');
  }
  assert.strictEqual(S.blockReason({ sym: 'KOINDX', id: '1Other' }, trusted), null, 'a different name is not a copycat');
});

test('AB-059: test hooks open only on AFP_TEST === true', () => {
  const src = read('js/pools-insights.js');
  assert.ok(!/if \(window\.AFP_TEST\)/.test(src));
  assert.match(src, /window\.AFP_TEST === true\) window\.AFPLookupTest/);
});

test('AB-059: the holders table escapes data-branch values', () => {
  const src = read('js/holders.js');
  assert.match(src, /<tr><td>\$\{esc\(r\.rank\)\}<\/td>/);
  assert.match(src, /\$\{esc\(amt\(Number\(r\.amt\) \|\| 0\)\)\}/);
  assert.match(src, /\(Number\(DATA\.holderCount\) \|\| 0\)\.toLocaleString\(\)/);
});

test('AB-059: terms.html does not allow unsafe-eval', () => {
  assert.ok(!/unsafe-eval/.test(read('terms.html')));
});
