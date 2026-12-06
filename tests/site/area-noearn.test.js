// Audit round 3 proof test for AB-055 (failed on b8b3564; passes since the fix).
// Area I (fixcheck 2026-12-05): owner rule "never say earn" (and no yield / passive income / guaranteed return
// wording) on public pages and in the Spanish translation. Static read only.
// Known failures at b8b3564: index.html:260 "keeps earning", learn.html:71 "earn KOIN rewards",
// learn.html:80 "What you earn:", press.html:98 "fees it has earned", js/koincity.js:180 "stop earning them",
// js/i18n-es.js:268 "sigue ganando", js/i18n-es.js:382 "ganar recompensas".
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');

// visible text only: drop <script>, <style>, comments and tags (the CSP meta and attributes are not words users read)
const visible = html => html
  .replace(/<script[\s\S]*?<\/script>/gi, ' ')
  .replace(/<style[\s\S]*?<\/style>/gi, ' ')
  .replace(/<!--[\s\S]*?-->/g, ' ')
  .replace(/<[^>]+>/g, ' ');
// meta descriptions are shown by search engines and link previews, so they count too
const metaText = html => [...html.matchAll(/<meta[^>]+content="([^"]*)"/gi)].map(m => m[1]).join(' ');

const BAD_EN = /\b(earn|earns|earned|earning|earnings|yield|yields|passive income|APY|APR|guaranteed (return|profit|income)|risk-free)\b/i;

test('public pages never use "earn" / yield / passive income wording', () => {
  const pages = fs.readdirSync(ROOT).filter(f => f.endsWith('.html') && f !== 'terms.html'); // terms.html: tests/site/terms-1-6.test.js
  const hits = [];
  for (const f of pages) {
    const h = read(f);
    const text = visible(h) + ' ' + metaText(h);
    const m = text.match(new RegExp(BAD_EN.source, 'gi'));
    if (m) hits.push(`${f}: ${[...new Set(m)].join(', ')}`);
  }
  assert.deepStrictEqual(hits, [], 'owner rule: never "earn"');
});

test('user-facing strings in js/koincity.js do not say "earn"', () => {
  const strs = [...read('js/koincity.js').matchAll(/'((?:[^'\\]|\\.)*)'/g)].map(m => m[1]);
  assert.deepStrictEqual(strs.filter(s => BAD_EN.test(s)), []);
});

test('Spanish translation has no ganar / rendimiento / ingresos pasivos wording', () => {
  const es = read('js/i18n-es.js');
  const BAD_ES = /\b(ganar|gana|ganan|ganando|rendimiento|rendimientos|ingresos? pasivos?|garantizad[oa]s?|sin riesgo)\b/gi;
  const m = es.match(BAD_ES) || [];
  assert.deepStrictEqual([...new Set(m.map(x => x.toLowerCase()))], []);
});

test('AB-055: owner panel strings (js/pools.js, js/owner-income.js) do not say "earn"', () => {
  for (const f of ['js/pools.js', 'js/owner-income.js']) {
    const strs = [...read(f).matchAll(/'((?:[^'\\]|\\.)*)'|`((?:[^`\\]|\\.)*)`/g)].map(m => m[1] || m[2] || '');
    assert.deepStrictEqual(strs.filter(s => BAD_EN.test(s)), [], f);
  }
});
