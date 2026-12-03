import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { temp } from './helpers.mjs';
import { keepClaudeUsage, observeClaudeLog, personalDirectory, readAccounts, recordAccount, refreshUsage, usageSnapshot, usageTab } from '../lib/usage.mjs';
import { noteReading, overAt, pick, readingOf, usable } from '../lib/claude-accounts.mjs';
import { switchOn } from '../lib/claude-switch.mjs';
import { finishLogin, newLogin } from '../lib/logins.mjs';

// The owner's own Claude sign-in changes to another account (claude /login): the windows read
// for the account before are that account's, never the new one's. Every account here is made up.
function environment(t, values) {
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]])); Object.assign(process.env, values);
  t.after(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
}
function setup(t) {
  const folder = temp(t), config = path.join(folder, 'claude'), bin = path.join(folder, 'bin'); fs.mkdirSync(config, { recursive: true }); fs.mkdirSync(bin);
  // The Usage tab's check asks Codex too: a stand-in that is not signed in answers at once.
  fs.writeFileSync(path.join(bin, 'codex'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  environment(t, { XDG_CONFIG_HOME: path.join(folder, 'personal'), HOME: path.join(folder, 'home'), CLAUDE_CONFIG_DIR: config, PATH: `${bin}${path.delimiter}${process.env.PATH}` });
  fs.mkdirSync(personalDirectory(), { recursive: true });
  const signIn = (dir, email, plan = 'Max 20x') => fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: email, planDisplayName: plan } }));
  const sec = Math.floor(Date.now() / 1000), soon = sec + 3 * 3600, later = sec + 5 * 86400;
  // A run on the account signed in now reports its two windows, as Claude Code's log says them.
  const run = (five, week) => { const log = path.join(folder, `run-${Math.random().toString(16).slice(2)}.jsonl`); fs.writeFileSync(log, `${JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { unifiedWindows: { five_hour: { utilization: five / 100, resetsAt: soon }, seven_day: { utilization: week / 100, resetsAt: later } } } })}\n`); observeClaudeLog(log)(); };
  const tab = () => usageTab({ vendors: [{ vendor: 'claude', available: true, signedIn: true }], now: Date.now() })[0];
  return { folder, config, signIn, run, tab, soon, later };
}

test('after claude /login to another account, the account before\'s windows are neither shown, recorded nor acted on as the new account\'s', async t => {
  const f = setup(t);
  // Account a@ is at 99% of its week.
  f.signIn(f.config, 'a@example.invalid'); f.run(50, 99);
  assert.equal(f.tab().active.account, 'a@example.invalid'); assert.equal(f.tab().usage.weekly.usedPercent, 99);
  assert.equal(usageSnapshot().claude.weekly.usedPercent, 99);
  assert.ok(overAt('default'), 'a@ itself is at its limit');
  // claude /login: the owner's own sign-in is b@ now, which has used little.
  f.signIn(f.config, 'b@example.invalid', 'Pro');
  const row = f.tab();
  assert.equal(row.active.account, 'b@example.invalid');
  assert.equal(row.usage, null, 'b@ has no reading yet: a@\'s 99% is not its');
  assert.equal(row.accounts.find(item => item.login === 'default').usage, null);
  assert.equal(usageSnapshot().claude, null);
  // The tab's check records no one else's reading under b@.
  await refreshUsage({ force: true });
  const rows = Object.fromEntries(readAccounts().map(item => [item.account, item.usage?.weekly?.usedPercent ?? null]));
  assert.deepEqual(rows, { 'a@example.invalid': 99, 'b@example.invalid': null });
  // Switching reads b@ as free: a turn on the owner's own sign-in is not moved to another account.
  assert.equal(readingOf('default').weekly, null); assert.equal(overAt('default'), null); assert.equal(usable('default'), true);
  const slot = newLogin('claude'); f.signIn(slot.dir, 'c@example.invalid', 'Pro'); finishLogin('claude', slot.id);
  assert.equal(switchOn(), true);
  assert.equal(usable('default', { signIn: false }), true, 'the check the runner makes before a turn');
  assert.equal(pick(), 'default');
  // b@'s own first run is its reading, and shows as b@'s.
  f.run(1, 3);
  assert.equal(f.tab().usage.weekly.usedPercent, 3); assert.equal(usageSnapshot().claude.weekly.usedPercent, 3);
  assert.equal(JSON.parse(fs.readFileSync(path.join(personalDirectory(), 'usage.json'), 'utf8')).claude.account, 'b@example.invalid');
  // Signed in as a@ again: its own reading, kept with it, is back.
  f.signIn(f.config, 'a@example.invalid');
  assert.equal(f.tab().usage.weekly.usedPercent, 99, 'a@\'s record in accounts.json');
  assert.ok(overAt('default'));
});

test('a reading the relay took for the owner\'s own sign-in is that account\'s only, and one kept before readings named their account is no one\'s once another account was seen', t => {
  const f = setup(t);
  f.signIn(f.config, 'a@example.invalid');
  noteReading('default', { fiveHour: { usedPercent: 40, resetsAt: f.soon }, weekly: { usedPercent: 99, resetsAt: f.later } });
  assert.equal(readingOf('default').weekly.usedPercent, 99); assert.ok(overAt('default'));
  f.signIn(f.config, 'b@example.invalid', 'Pro');
  assert.equal(readingOf('default').weekly, null, 'the relay\'s reading of a@ is not b@\'s'); assert.equal(overAt('default'), null);
  // usage.json and accounts.json as 0.1.65 left them after a@'s reading: the two windows, with
  // no account named, and a@ recorded with them.
  const old = { observedAt: new Date().toISOString(), fiveHour: { usedPercent: 50, resetsAt: f.soon }, weekly: { usedPercent: 99, resetsAt: f.later } };
  fs.writeFileSync(path.join(personalDirectory(), 'usage.json'), JSON.stringify({ version: 1, claude: old, codex: null })); recordAccount('claude', 'a@example.invalid', 'Max 20x', old);
  assert.equal(usageSnapshot().claude, null); assert.equal(f.tab().usage, null);
  // The next reading names the account and counts again.
  keepClaudeUsage('default', { observedAt: new Date().toISOString(), fiveHour: { usedPercent: 2, resetsAt: f.soon }, weekly: { usedPercent: 4, resetsAt: f.later } });
  assert.equal(usageSnapshot().claude.weekly.usedPercent, 4); assert.equal(f.tab().usage.weekly.usedPercent, 4);
});

// After an update from 0.1.65, whose usage.json names no account: a person with one Claude
// account still sees its usage, and the reading counts for no one once another account has been
// seen here, signed in with claude /login or added in ELU.
test('a reading kept before readings named their account is the sign-in\'s while it is the only Claude account seen here', t => {
  const f = setup(t), file = path.join(personalDirectory(), 'usage.json');
  const old = { observedAt: new Date().toISOString(), fiveHour: { usedPercent: 50, resetsAt: f.soon }, weekly: { usedPercent: 99, resetsAt: f.later } };
  f.signIn(f.config, 'a@example.invalid');
  // As 0.1.65 left them: the two windows with no account named, and a@ recorded with them.
  fs.writeFileSync(file, JSON.stringify({ version: 1, claude: old, codex: null })); recordAccount('claude', 'a@example.invalid', 'Max 20x', old);
  assert.equal(usageSnapshot().claude.weekly.usedPercent, 99); assert.equal(f.tab().usage.weekly.usedPercent, 99);
  assert.equal(readingOf('default').weekly.usedPercent, 99); assert.ok(overAt('default'));
  // An account added here is another seen: whose the reading was cannot be told.
  const slot = newLogin('claude'); f.signIn(slot.dir, 'c@example.invalid', 'Pro'); finishLogin('claude', slot.id);
  assert.equal(usageSnapshot().claude, null); assert.equal(f.tab().accounts.find(item => item.login === 'default').usage.weekly.usedPercent, 99, 'a@\'s own record still shows');
});

test('a reading kept before readings named their account is no one\'s after claude /login to another account, and with no record at all it is the one sign-in\'s', t => {
  const f = setup(t), file = path.join(personalDirectory(), 'usage.json');
  const old = { observedAt: new Date().toISOString(), fiveHour: { usedPercent: 50, resetsAt: f.soon }, weekly: { usedPercent: 99, resetsAt: f.later } };
  // No account recorded yet: the one signed in now is the only one seen.
  f.signIn(f.config, 'a@example.invalid'); fs.writeFileSync(file, JSON.stringify({ version: 1, claude: old, codex: null }));
  assert.equal(usageSnapshot().claude.weekly.usedPercent, 99);
  // a@ was recorded with it, and claude /login is now b@'s: a@'s 99% is not b@'s.
  recordAccount('claude', 'a@example.invalid', 'Max 20x', old); f.signIn(f.config, 'b@example.invalid', 'Pro');
  assert.equal(usageSnapshot().claude, null); assert.equal(f.tab().usage, null); assert.equal(readingOf('default').weekly, null); assert.equal(overAt('default'), null);
});
