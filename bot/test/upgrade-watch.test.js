// AB-005: the bot emails the owner on every pool upgrade announcement, cancellation, delay switch, code or
// permission change, exactly once each, and says so on its first check.
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { Bot } = require('../src/bot');

const POOL = '17JXKTCKbhAemkUnU7414frEXBj2X6DebR';
const HASH = 'cbe97467aa', FLAGS = 'call_contract=true transaction_application=false upload_contract=true';
function makeBot(dir = fs.mkdtempSync(path.join(os.tmpdir(), 'upw-'))) {
  const mails = [];
  const chain = {
    state: { announcedAt: '0', allowedFrom: '0', allowedUntil: '0', hash: HASH, flags: FLAGS },
    history: [], end: 100,
    async upgradeState() { return { ...this.state }; },
    async upgradeEvents(c, seq) { if (seq == null) return { events: [], next: this.end }; const ev = this.history.filter(e => e.seq >= seq); return { events: ev, next: Math.max(seq, ...ev.map(e => e.seq + 1)) }; },
  };
  const notifier = { async send(kind, key, title, body, every) { mails.push({ kind, key, title, body, every }); return true; }, dailyDue() { return null; } };
  const bot = new Bot({ mode: 'paper', rpc: [], producerAddress: '1DAHmrQJMAbn4FmMMrew78wPUizjVdbBrd', reserveKoin: 100, lowBalanceKoin: 150, pollMs: 3000, vhp: { enabled: false }, loops: { enabled: false }, paper: { startKoin: 1000 }, ownPools: { contract: POOL, pairs: [] } },
    { chain, dataDir: dir, notifier });
  return { bot, chain, mails, dir };
}

test('first check: one "watch is ON" email with the current code hash; then quiet while nothing changes', async () => {
  const { bot, mails } = makeBot();
  await bot.upgradeWatch();
  assert.deepStrictEqual(mails.map(m => m.title), ['Pool upgrade watch is ON']);
  assert.match(mails[0].body, /cbe97467aa/);
  await bot.upgradeWatch(); await bot.upgradeWatch();
  assert.strictEqual(mails.length, 1);
});

test('an announcement in the contract history triggers exactly one alert (even if it was cancelled before the next check)', async () => {
  const { bot, chain, mails } = makeBot();
  await bot.upgradeWatch();
  chain.history.push({ name: 'pool.upgrade_event', tx: '0xann', seq: 100, args: { announced_at: '1764720000000', allowed_from: '1764720000000', allowed_until: '1764806400000', cancelled: false } });
  chain.history.push({ name: 'pool.upgrade_event', tx: '0xcan', seq: 101, args: { cancelled: true } });
  await bot.upgradeWatch();
  await bot.upgradeWatch();
  const titles = mails.slice(1).map(m => m.title);
  assert.deepStrictEqual(titles, ['ALERT: pool upgrade ANNOUNCED (on chain)', 'Pool upgrade announcement cancelled (on chain)']);
  assert.strictEqual(mails[1].kind, 'alert');
  assert.strictEqual(mails[1].every, 0, 'never rate-limited away');
});

test('an announcement seen in the state and in history at once is one email; a code change and a flag change each alert once', async () => {
  const { bot, chain, mails } = makeBot();
  await bot.upgradeWatch();
  chain.state = { ...chain.state, announcedAt: '1764720000000', allowedFrom: '1764720000000', allowedUntil: '1764806400000' };
  chain.history.push({ name: 'pool.upgrade_event', tx: '0xann', seq: 100, args: { announced_at: '1764720000000', cancelled: false } });
  await bot.upgradeWatch();
  assert.deepStrictEqual(mails.slice(1).map(m => m.title), ['ALERT: pool upgrade ANNOUNCED']);
  assert.match(mails[1].body, /cancel it now/);
  chain.state = { ...chain.state, hash: 'ffff' };
  await bot.upgradeWatch(); await bot.upgradeWatch();
  chain.state = { ...chain.state, flags: 'call_contract=true transaction_application=true upload_contract=true' };
  await bot.upgradeWatch();
  assert.deepStrictEqual(mails.slice(2).map(m => m.title), ['ALERT: pool contract CODE CHANGED', 'ALERT: pool contract permissions changed']);
});

test('the delay switch is reported; a restart does not repeat old alerts; another contract starts a new watch', async () => {
  const first = makeBot();
  await first.bot.upgradeWatch();
  first.chain.history.push({ name: 'pool.upgrade_delay_event', tx: '0xdelay', seq: 100, args: { value: true } });
  await first.bot.upgradeWatch();
  assert.strictEqual(first.mails[1].title, 'Pool upgrade delay switched ON');
  const again = makeBot(first.dir);
  again.chain.history = first.chain.history;
  await again.bot.upgradeWatch();
  assert.strictEqual(again.mails.length, 0, 'restart: nothing repeated');
  again.bot.cfg.ownPools.contract = '1OtherPoolxxxxxxxxxxxxxxxxxxxxxxxx';
  await again.bot.upgradeWatch();
  assert.deepStrictEqual(again.mails.map(m => m.title), ['Pool upgrade watch is ON']);
});

// (without a pool contract in config it now watches the live pool: AB-047, test below)
test('upgradeWatch can be switched off on purpose (upgradeWatch.enabled false)', async () => {
  const { bot, mails } = makeBot();
  bot.cfg.upgradeWatch = { enabled: false };
  await bot.upgradeWatch(); await bot.upgradeTick();
  assert.strictEqual(mails.length, 0);
});

test('a code upload to the pool contract (seen in its history) alerts once', async () => {
  const { bot, chain, mails } = makeBot();
  await bot.upgradeWatch();
  chain.history.push({ name: 'upload_contract', tx: '0xup', seq: 100, args: {} });
  await bot.upgradeWatch(); await bot.upgradeWatch();
  assert.deepStrictEqual(mails.slice(1).map(m => m.title), ['ALERT: new code UPLOADED to the pool contract']);
});

test('an alert email that fails to send is kept and sent again at the next check (never lost)', async () => {
  const { bot, chain, mails } = makeBot();
  let up = false;
  bot.notifier.send = async (kind, key, title) => { mails.push({ title, ok: up }); return up; };
  await assert.rejects(bot.upgradeWatch(), /not sent yet/);            // GitHub down: "watch is ON" not sent
  chain.history.push({ name: 'upload_contract', tx: '0xup', seq: 100, args: {} });
  await assert.rejects(bot.upgradeWatch(), /not sent yet/);
  up = true;
  await bot.upgradeWatch();
  const sent = mails.filter(m => m.ok).map(m => m.title);
  assert.deepStrictEqual(sent, ['Pool upgrade watch is ON', 'ALERT: new code UPLOADED to the pool contract']);
  await bot.upgradeWatch();
  assert.strictEqual(mails.filter(m => m.ok).length, 2, 'nothing sent twice');
});

test('two different uploads in one check are two emails; the same announcement from state and history is one', async () => {
  const { bot, chain, mails } = makeBot();
  await bot.upgradeWatch();
  chain.history.push({ name: 'upload_contract', tx: '0xu1', seq: 100, args: {} }, { name: 'upload_contract', tx: '0xu2', seq: 101, args: {} });
  await bot.upgradeWatch();
  assert.strictEqual(mails.filter(m => /UPLOADED/.test(m.title)).length, 2);
});

test('no history answer on the first check does not replay old uploads later as new alerts', async () => {
  const { bot, chain, mails } = makeBot();
  chain.upgradeEvents = async (c, seq) => (seq == null ? { events: [], next: null } : { events: [{ name: 'upload_contract', tx: '0xold', seq: 1, args: {} }], next: 2 });
  await bot.upgradeWatch();
  chain.upgradeEvents = async (c, seq) => (seq == null ? { events: [], next: 129 } : { events: [], next: seq });
  await bot.upgradeWatch();
  assert.ok(!mails.some(m => /UPLOADED/.test(m.title)));
});

test('an unknown code hash counts as a failed check; an hour of failed checks emails "NOT working" (rate-limited)', async () => {
  const { bot, chain, mails } = makeBot();
  chain.state = { ...chain.state, hash: '', flags: '' };
  await assert.rejects(bot.upgradeWatch(), /code hash/);
  bot.upgradeOkAt = Date.now() - 2 * 3600e3;
  await bot.upgradeTick();
  assert.ok(mails.some(m => m.title === 'Pool upgrade watch is NOT working' && m.every === 6 * 3600e3));
});

// AB-047: the watch is never off because config.json lacks the pool address: it checks the live pool and says so
test('no pool contract in config: the watch checks the live pool anyway and says so in the log', async () => {
  const { bot, chain, mails, dir } = makeBot();
  bot.cfg.ownPools = {};
  const asked = []; const st = chain.upgradeState; chain.upgradeState = async (c, u, kind) => { asked.push([c, kind]); return st.call(chain); };
  await bot.upgradeWatch();
  assert.deepStrictEqual(asked, [[POOL, 'pool']]);
  assert.deepStrictEqual(mails.map(m => m.title), ['Pool upgrade watch is ON']);
  assert.match(fs.readFileSync(path.join(dir, 'bot.log'), 'utf8'), /ownPools\.contract is empty.*checks the live pool/);
});

// AB-047: Baskets is watched too, in its own state file, with its own emails
test('every timed check watches the pool and the Baskets contract', async () => {
  const { bot, chain, mails, dir } = makeBot();
  const BASKETS = '175Wqv9SybhhC4j27wRYqFGRHmQ3k153Ch';
  const states = { [POOL]: { ...chain.state }, [BASKETS]: { ...chain.state, hash: 'baba' } }, asked = [];
  chain.upgradeState = async (c, u, kind) => { asked.push([c, kind]); return { ...states[c] }; };
  await bot.upgradeTick();
  assert.deepStrictEqual(asked, [[POOL, 'pool'], [BASKETS, 'baskets']]);
  assert.deepStrictEqual(mails.map(m => m.title), ['Pool upgrade watch is ON', 'Baskets upgrade watch is ON']);
  assert.match(mails[1].body, /175Wqv9SybhhC4j27wRYqFGRHmQ3k153Ch/);
  assert.ok(fs.existsSync(path.join(dir, 'upgrade-watch.json')) && fs.existsSync(path.join(dir, 'upgrade-watch-baskets.json')));
  // a Baskets announcement, then the upload uses the window up (announced_at back to 0) and changes the code
  states[BASKETS] = { ...states[BASKETS], announcedAt: '1764720000000', allowedFrom: '1764720000000', allowedUntil: '1764806400000' };
  await bot.upgradeTick();
  states[BASKETS] = { ...states[BASKETS], announcedAt: '0', allowedFrom: '0', allowedUntil: '0', hash: 'cdcd' };
  await bot.upgradeTick(); await bot.upgradeTick();
  assert.deepStrictEqual(mails.slice(2).map(m => m.title), ['ALERT: Baskets upgrade ANNOUNCED', 'Baskets upgrade window closed', 'ALERT: Baskets contract CODE CHANGED']);
  assert.match(mails[4].body, /Old hash: `baba`[\s\S]*New hash: `cdcd`/);
  // the pool stayed quiet
  assert.ok(!mails.slice(2).some(m => /pool/i.test(m.title)));
});

test('a Baskets upgrade event with announced_at 0 (cancel, upload or handover) is a "window closed" email, not an announcement', async () => {
  const { bot, chain, mails } = makeBot();
  const t = bot.upgradeTargets()[1];
  assert.strictEqual(t.kind, 'baskets');
  await bot.upgradeWatch(t);
  chain.history.push({ name: 'baskets.upgrade_event', tx: '0xann', seq: 100, args: { announced_at: '1764720000000', allowed_until: '1764806400000' } });
  chain.history.push({ name: 'baskets.upgrade_event', tx: '0xclose', seq: 101, args: { announced_at: '0', allowed_until: '0' } });
  await bot.upgradeWatch(t); await bot.upgradeWatch(t);
  assert.deepStrictEqual(mails.slice(1).map(m => m.title), ['ALERT: Baskets upgrade ANNOUNCED (on chain)', 'Baskets upgrade window closed (on chain)']);
});

test('the watched live addresses are the site\'s own (js/pools-config.js)', () => {
  const cfg = fs.readFileSync(path.join(__dirname, '..', '..', 'js', 'pools-config.js'), 'utf8');
  const { Bot: B } = require('../src/bot');
  const b = Object.create(B.prototype); b.cfg = {};
  const [p, k] = b.upgradeTargets();
  assert.match(cfg, new RegExp(`contract: '${p.contract}'`));
  assert.match(cfg, new RegExp(`baskets: '${k.contract}'`));
});

test('chain.upgradeEvents reads uploads and the pool\'s own upgrade events from the contract history (not other contracts\')', async () => {
  const { makeChain } = require('../src/chain');
  const chain = makeChain(['http://127.0.0.1:1']);
  const vals = [
    { seq_num: '7', trx: { transaction: { id: '0xup', operations: [{ upload_contract: { contract_id: POOL } }] }, receipt: { events: [] } } },
    { seq_num: '8', trx: { transaction: { id: '0xann', operations: [] }, receipt: { events: [{ source: POOL, name: 'pool.upgrade_event', data: 'CAEQAhgDIAA=' }, { source: '1Fake', name: 'pool.upgrade_event', data: '' }] } } },
    { seq_num: '9', trx: { transaction: { id: '0xother', operations: [{ upload_contract: { contract_id: '1Fake' } }] }, receipt: { events: [] } } },
  ];
  chain._uhist = { async call(m, p) { return p.ascending === false ? { values: [] } : { values: vals.filter(v => +v.seq_num >= +p.seq_num) }; } };
  assert.deepStrictEqual(await chain.upgradeEvents(POOL, null), { events: [], next: null }, 'empty history: unknown, not 0');
  const r = await chain.upgradeEvents(POOL, 0);
  assert.deepStrictEqual(r.events.map(e => [e.name, e.tx]), [['upload_contract', '0xup'], ['pool.upgrade_event', '0xann']]);
  assert.strictEqual(r.events[1].args.announced_at, '1');
  assert.strictEqual(r.next, 10);
});

test('one cancellation seen in the state and in history at once is one email', async () => {
  const { bot, chain, mails } = makeBot();
  await bot.upgradeWatch();
  chain.state = { ...chain.state, announcedAt: '1764720000000', allowedFrom: '1764720000000', allowedUntil: '1764806400000' };
  await bot.upgradeWatch();
  chain.state = { ...chain.state, announcedAt: '0', allowedFrom: '0', allowedUntil: '0' };
  chain.history.push({ name: 'pool.upgrade_event', tx: '0xcan', seq: 100, args: { cancelled: true } });
  await bot.upgradeWatch(); await bot.upgradeWatch();
  assert.deepStrictEqual(mails.slice(1).map(m => m.title), ['ALERT: pool upgrade ANNOUNCED', 'Pool upgrade announcement cancelled']);
});

// AB-047: the Baskets contract's own upgrade events are read from its history and decoded with the Baskets ABI
test('chain.upgradeEvents reads baskets.upgrade_event (Baskets ABI) and Baskets uploads', async () => {
  const { makeChain } = require('../src/chain');
  const chain = makeChain(['http://127.0.0.1:1']);
  const BK = '175Wqv9SybhhC4j27wRYqFGRHmQ3k153Ch';
  const vals = [
    { seq_num: '3', trx: { transaction: { id: '0xbann', operations: [] }, receipt: { events: [{ source: BK, name: 'baskets.upgrade_event', data: 'CAEQAg==' }, { source: BK, name: 'baskets.sponsor_event', data: '' }] } } },
    { seq_num: '4', trx: { transaction: { id: '0xbup', operations: [{ upload_contract: { contract_id: BK } }] }, receipt: { events: [] } } },
  ];
  chain._uhist = { async call(m, p) { return { values: vals.filter(v => +v.seq_num >= +p.seq_num) }; } };
  const r = await chain.upgradeEvents(BK, 0);
  assert.deepStrictEqual(r.events.map(e => [e.name, e.tx]), [['baskets.upgrade_event', '0xbann'], ['upload_contract', '0xbup']]);
  assert.strictEqual(r.events[0].args.announced_at, '1');
  assert.strictEqual(r.events[0].args.allowed_until, '2');
});

test('the bot\'s copy of the Baskets ABI is the contract\'s own build (bot/src/baskets-abi.json)', () => {
  const a = fs.readFileSync(path.join(__dirname, '..', 'src', 'baskets-abi.json'), 'utf8');
  const b = fs.readFileSync(path.join(__dirname, '..', '..', 'contracts', 'baskets', 'build', 'baskets-abi.json'), 'utf8');
  assert.strictEqual(a, b);
});

test('a failing Baskets check still lets the pool be checked, counts as a failed check, and after an hour emails "NOT working"', async () => {
  const { bot, chain, mails } = makeBot();
  const BK = '175Wqv9SybhhC4j27wRYqFGRHmQ3k153Ch', asked = [];
  const st = chain.upgradeState;
  chain.upgradeState = async (c, u, kind) => { asked.push(c); if (c === BK) throw new Error('node down'); return st.call(chain); };
  bot.upgradeOkAt = Date.now() - 2 * 3600e3;
  await bot.upgradeTick();
  assert.deepStrictEqual(asked, [POOL, BK]);
  assert.ok(mails.some(m => m.title === 'Pool upgrade watch is ON'), 'the pool was still checked');
  const broken = mails.find(m => /NOT working/.test(m.title));
  assert.ok(broken && broken.title === 'Baskets upgrade watch is NOT working' && /Baskets contract/.test(broken.body) && !/node down/.test(broken.body), JSON.stringify(mails.map(m => m.title)));
  assert.ok(Date.now() - bot.upgradeOkAt > 3600e3, 'not counted as a good check');
});
