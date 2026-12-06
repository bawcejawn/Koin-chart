// AB-059 (audit round 3, BOT-N6): the "upgrade watch is NOT working" email never carries the raw error text.
// Alert emails can become public, and a node error can contain the node URL with a key in it; heartbeat() never
// publishes the node URL either. The error stays in the bot window and bot.log.
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { Bot } = require('../src/bot');

const POOL = '17JXKTCKbhAemkUnU7414frEXBj2X6DebR';

test('the "upgrade watch NOT working" email does not publish the node URL or its key', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'area-alertleak-'));
  const mails = [];
  const chain = {
    async upgradeState() { throw new Error('request to https://user:S3CRETKEY@rpc.example-node.io/v1/S3CRETKEY failed, reason: socket hang up'); },
    async upgradeEvents() { return { events: [], next: null }; },
  };
  const notifier = { async send(kind, key, title, body) { mails.push({ kind, key, title, body }); return true; }, dailyDue() { return null; } };
  const bot = new Bot({ mode: 'paper', rpc: [], producerAddress: '1DAHmrQJMAbn4FmMMrew78wPUizjVdbBrd', reserveKoin: 100, lowBalanceKoin: 150, pollMs: 3000, remotePause: false,
    vhp: { enabled: false }, loops: { enabled: false }, paper: { startKoin: 1000 }, ownPools: { contract: POOL, pairs: [] } }, { chain, dataDir: dir, notifier });
  bot.upgradeOkAt = Date.now() - 2 * 3600e3; // could not check for 2 hours
  await bot.upgradeTick();
  const broken = mails.find(m => /NOT working/.test(m.title));
  assert.ok(broken, 'control: the NOT-working email is sent after an hour of failures');
  assert.ok(!/S3CRETKEY/.test(broken.body) && !/rpc\.example-node\.io/.test(broken.body), 'area-alertleak: the public alert email contains the node URL / key: ' + broken.body);
});
