// Safety card for tokens that are not on the official A Few Pools list (idea #29), and the copycat / scam block.
// Pure function, no network: the swap box passes what it already knows (lists, pools it found).
// Browser: window.AFPSafety. Node (tests): module.exports.
(function (root) {
  const THIN_USD = 100;    // deepest pool below this: a few dollars can move the price a lot
  const usd = x => (x >= 1000 ? '$' + Math.round(x).toLocaleString('en-US') : '$' + (x >= 1 ? x.toFixed(0) : x.toFixed(2)));
  // Known scam or honeypot token addresses on Koinos: never offered, never routed, never swapped (pay, get or middle).
  // Add an address here with a short reason, in a pull request Carl merges. Empty until one is confirmed.
  const BLOCKED = Object.freeze({});
  // Token code we have checked: the exact code (sha256 of the uploaded wasm, as the chain reports it) that UP (official)
  // and 17 other KoinDX-listed tokens run, very likely KoinCity's launch template. Its transfer is UP's transfer, so it
  // has no hidden "can't sell" rule. An unlisted token running exactly this code may be a middle step of a route; its
  // creator can still mint or replace the code, so the swap box re-reads the code right before every swap.
  // Checked 2026-12-04 (project files token-vetting/unlisted-check-2026-12-04.md). Carl chose site routing only.
  const KNOWN_CODE = Object.freeze(['ad3776a10baeca82b244292daef4217fc09071e1faa920838f1d979c9ea223dc']);
  // the chain's hash: hex, optionally 0x and the multihash prefix 1220 (sha2-256, 32 bytes)
  const codeHex = h => String(h || '').toLowerCase().replace(/^0x/, '').replace(/^1220(?=[0-9a-f]{64}$)/, '');
  const knownCode = h => { const x = codeHex(h); return /^[0-9a-f]{64}$/.test(x) && KNOWN_CODE.includes(x); };
  // a symbol as people read it: case, spaces, dots and dashes ignored, and the look-alikes 0/O and 1/l/I made the same
  // Cyrillic and Greek capitals and small letters that look like Latin ones ("КОIN" with a Cyrillic К and О) are read as
  // the Latin letter first, and full-width letters are folded by NFKC, so those copies are caught too
  const CONF = { 'а': 'a', 'в': 'b', 'е': 'e', 'к': 'k', 'м': 'm', 'н': 'h', 'о': 'o', 'р': 'p', 'с': 'c', 'т': 't', 'у': 'y', 'х': 'x', 'і': 'i', 'ј': 'j', 'ѕ': 's',
    'α': 'a', 'β': 'b', 'ε': 'e', 'ζ': 'z', 'η': 'h', 'ι': 'i', 'κ': 'k', 'μ': 'm', 'ν': 'n', 'ο': 'o', 'ρ': 'p', 'τ': 't', 'υ': 'y', 'χ': 'x', 'ı': 'i',
    // AB-059: Latin small capitals, Cherokee capitals (read before lower-casing) and Armenian letters that look Latin
    'ᴀ': 'a', 'ʙ': 'b', 'ᴄ': 'c', 'ᴅ': 'd', 'ᴇ': 'e', 'ꜰ': 'f', 'ɢ': 'g', 'ʜ': 'h', 'ɪ': 'i', 'ᴊ': 'j', 'ᴋ': 'k', 'ʟ': 'l', 'ᴍ': 'm', 'ɴ': 'n', 'ᴏ': 'o', 'ᴘ': 'p', 'ʀ': 'r', 'ꜱ': 's', 'ᴛ': 't', 'ᴜ': 'u', 'ᴠ': 'v', 'ᴡ': 'w', 'ʏ': 'y', 'ᴢ': 'z',
    'Ꭺ': 'a', 'Ᏼ': 'b', 'Ꮯ': 'c', 'Ꭰ': 'd', 'Ꭼ': 'e', 'Ꮐ': 'g', 'Ꮋ': 'h', 'Ꭵ': 'i', 'Ꭻ': 'j', 'Ꮶ': 'k', 'Ꮮ': 'l', 'Ꮇ': 'm', 'Ꮲ': 'p', 'Ꮪ': 's', 'Ꭲ': 't', 'Ꮩ': 'v', 'Ꮃ': 'w', 'Ꮓ': 'z', 'Ꭴ': 'u', 'Ꮢ': 'r',
    'օ': 'o', 'Օ': 'o', 'ս': 'u', 'Ս': 'u', 'ո': 'n', 'հ': 'h', 'ց': 'g', 'զ': 'q', 'Լ': 'l',
    'Ⴝ': 's', // Georgian
    // Cherokee small letters (what the capitals above become after lower-casing)
    'ꭺ': 'a', 'ᏼ': 'b', 'ꮯ': 'c', 'ꭰ': 'd', 'ꭼ': 'e', 'ꮐ': 'g', 'ꮋ': 'h', 'ꭵ': 'i', 'ꭻ': 'j', 'ꮶ': 'k', 'ꮮ': 'l', 'ꮇ': 'm', 'ꮲ': 'p', 'ꮪ': 's', 'ꭲ': 't', 'ꮩ': 'v', 'ꮃ': 'w', 'ꮓ': 'z', 'ꭴ': 'u', 'ꮢ': 'r' };
  // NFKD + dropping accent marks: 'ỌỊ' reads as 'OI' (not stripped to nothing)
  const look = s => String(s || '').normalize('NFKD').replace(/\p{M}/gu, '').replace(/./gu, c => CONF[c] || c).toLowerCase().replace(/./gu, c => CONF[c] || c)
    .replace(/[^a-z0-9]/g, '').replace(/0/g, 'o').replace(/[1l]/g, 'i');
  // Why a token must never be traded, or null. t = {sym, id, official, listed}; trusted = [{sym, id}] the official
  // tokens and KoinDX's token list. A token on neither list that reads like a trusted token's symbol (a fake "KOIN",
  // "vUSDT", "V H P") is a copycat: real projects don't reuse another token's name, scams do.
  function blockReason(t, trusted) {
    if (!t) return null;
    const id = String(t.id || '');
    if (Object.prototype.hasOwnProperty.call(BLOCKED, id)) return `Blocked: ${BLOCKED[id]}`;
    if (t.official || t.listed) return null;
    const k = look(t.sym); if (!k) return null;
    const real = (trusted || []).find(x => x && String(x.id) !== id && look(x.sym) === k);
    return real ? `Blocked: this is not the real ${String(real.sym)}. It copies the name of a listed token (the real one is ${String(real.id)}).` : null;
  }
  // t = {sym, id, official, listed, blocked}; pools = [{usd}] pools that hold this token. Returns null for official tokens.
  function card(t, pools) {
    if (t && t.blocked) return { sym: String(t.sym || ''), id: String(t.id || ''), level: 'blocked', lines: [{ bad: true, text: String(t.blocked) }, { bad: true, text: 'A Few Pools will not swap it, route through it or sell it.' }] };
    if (!t || t.official) return null;
    const depths = (pools || []).map(p => +p.usd || 0).filter(x => x > 0).sort((a, b) => b - a);
    const deepest = depths[0] || 0;
    const lines = [];
    lines.push({ bad: true, text: 'Not on the official A Few Pools token list (Tokens page).' });
    lines.push(t.listed ? { bad: false, text: "On KoinDX's token list." } : { bad: true, text: "Not on KoinDX's token list either. Anyone can make a token with any name, and its own code runs during your swap." });
    if (!t.listed && t.sameCode) lines.push({ bad: false, text: 'Runs exactly the same token code as UP (checked on chain), so selling works the same way. Its maker can still create more of it.' });
    lines.push(depths.length
      ? { bad: deepest < THIN_USD, text: `${depths.length} pool${depths.length > 1 ? 's' : ''}; the deepest holds about ${usd(deepest)}${deepest < THIN_USD ? ': very thin, small trades move the price a lot' : ''}.` }
      : { bad: true, text: 'No pool with more than a few dollars in it (or none with a known value).' });
    const level = !t.listed && deepest < THIN_USD ? 'danger' : 'caution';
    return { sym: String(t.sym || ''), id: String(t.id || ''), level, lines };
  }
  const api = { card, blockReason, look, BLOCKED, THIN_USD, KNOWN_CODE, knownCode, codeHex };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.AFPSafety = api;
})(typeof window !== 'undefined' ? window : globalThis);
