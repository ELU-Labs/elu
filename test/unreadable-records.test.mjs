import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { temp } from './helpers.mjs';
import { atomic } from '../lib/util.mjs';
import { taskDir } from '../lib/state.mjs';
import { notePulls, pullsFile, readPulls } from '../lib/pull-reviews.mjs';
import { markStarted, planFile, sessionTasks } from '../lib/plan.mjs';
import { keepGoingFile, keepsGoing, readKeepGoing, setKeepGoing } from '../lib/keep-going.mjs';
import { markSeen, readStore, storeFile } from '../lib/artifacts.mjs';
import { peerPolicy, peerSettings, savePeerPolicy, savePeerSettings } from '../lib/peer/settings.mjs';
import { peerFile } from '../lib/peer/paths.mjs';

// A record file that is there but cannot be read (cut short by a crash or a power cut, edited
// by hand, or written by a newer ELU) is never written over by the next change: it is set
// aside beside it, kept as it was, and only a file that is not there reads as empty.

function environment(t, values) {
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]])); Object.assign(process.env, values);
  t.after(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
}
const half = file => { const text = fs.readFileSync(file, 'utf8'); fs.writeFileSync(file, text.slice(0, Math.floor(text.length / 2))); return text.slice(0, Math.floor(text.length / 2)); };
const setAside = file => fs.readdirSync(path.dirname(file)).filter(name => name.startsWith(`${path.basename(file)}.`) && name.endsWith('.corrupt')).map(name => fs.readFileSync(path.join(path.dirname(file), name), 'utf8'));
// A session's folder, which its records go in.
const session = t => { const repo = { state: temp(t) }; fs.mkdirSync(taskDir(repo, '1'), { recursive: true }); return repo; };
const pull = number => ({ url: `https://github.com/acme/shop/pull/${number}`, owner: 'acme', repo: 'shop', number });

test('pulls.json: the next pull request found never writes over a cut short record, nor over one of a newer ELU', t => {
  const repo = session(t), file = pullsFile(repo, '1');
  notePulls(repo, '1', [pull(1), pull(2), pull(3)]);
  const cut = half(file);
  assert.equal(Object.keys(readPulls(repo, '1').pulls).length, 0, 'what cannot be read reads as none');
  notePulls(repo, '1', [pull(4)]);
  assert.deepEqual(setAside(file), [cut], 'the cut short record is kept beside it, as it was');
  assert.deepEqual(Object.keys(readPulls(repo, '1').pulls), [pull(4).url]);
  // A record of a version this ELU does not know is set aside too, never turned into its own.
  const newer = { version: 2, pulls: { [pull(9).url]: { url: pull(9).url } } };
  atomic(file, newer);
  notePulls(repo, '1', [pull(5)]);
  assert.deepEqual(setAside(file).filter(text => text !== cut).map(text => JSON.parse(text)), [newer]);
  assert.deepEqual(Object.keys(readPulls(repo, '1').pulls), [pull(5).url]);
});

test('pulls.json: a record that cannot be opened now is not written at all, and reads as before once it can', t => {
  if (process.getuid?.() === 0) return t.skip('root reads every file');
  const repo = session(t), file = pullsFile(repo, '1');
  notePulls(repo, '1', [pull(1), pull(2)]);
  const before = fs.readFileSync(file, 'utf8');
  fs.chmodSync(file, 0o000); t.after(() => { try { fs.chmodSync(file, 0o600); } catch { /* Removed with its folder. */ } });
  assert.throws(() => notePulls(repo, '1', [pull(3)]), /EACCES|permission/i);
  fs.chmodSync(file, 0o600);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.deepEqual(setAside(file), []);
});

test('plan.json: an approved edit that starts never leaves a cut short Task list empty in its place', t => {
  const repo = { state: temp(t) }, file = planFile(repo, '1');
  const row = (id, title) => ({ id, title, state: 'approved', objectives: ['It works'], subtasks: [], met: [], edit: { intent: 'edit', started: false } });
  atomic(file, { version: 1, tasks: [row('t1', 'Task 1'), row('t2', 'Task 2')] });
  assert.equal(sessionTasks(repo, '1').length, 2);
  const cut = half(file);
  markStarted(repo, '1');
  assert.deepEqual(setAside(file), [cut]);
  // Zero bytes, as a power cut can leave one, is set aside the same way.
  atomic(file, { version: 1, tasks: [row('t1', 'Task 1')] }); fs.truncateSync(file, 0);
  markStarted(repo, '1');
  assert.equal(setAside(file).filter(text => text === '').length, 1);
});

test('keep-going.json: a switch the owner turned off and that cannot be read stays off, and a change keeps it off', t => {
  const repo = { state: temp(t) }, file = keepGoingFile(repo, '1'), task = { id: '1', permissions: 'full' };
  setKeepGoing(repo, '1', false);
  assert.equal(keepsGoing(task, readKeepGoing(repo, '1')), false);
  const cut = half(file);
  assert.equal(keepsGoing(task, readKeepGoing(repo, '1')), false, 'what cannot be read is not taken as on');
  fs.truncateSync(file, 0);
  assert.equal(keepsGoing(task, readKeepGoing(repo, '1')), false);
  // A missing file is the default, on in Full access, as before.
  assert.equal(keepsGoing(task, readKeepGoing({ state: temp(t) }, '1')), true);
  fs.writeFileSync(file, cut);
  setKeepGoing(repo, '1', true);
  assert.deepEqual(setAside(file), [cut]);
  assert.equal(keepsGoing(task, readKeepGoing(repo, '1')), true, 'the owner turns it on again himself');
});

test('artifacts.json: opening the tab never writes over a store that cannot be read', t => {
  const repo = { state: temp(t) }, file = storeFile(repo, '1');
  atomic(file, { version: 1, items: { key: { updates: [{ at: '2026-12-01T00:00:00.000Z', data: { blocks: [] } }], script: 'echo {}' } }, seenAt: null });
  assert.equal(Object.keys(readStore(repo, '1').items).length, 1);
  const cut = half(file);
  assert.ok(markSeen(repo, '1'));
  assert.deepEqual(setAside(file), [cut]);
  assert.equal(typeof readStore(repo, '1').seenAt, 'string');
});

test('peers.json and settings.json: a teammate setting or a peer setting saved never writes over a file that cannot be read', t => {
  environment(t, { XDG_CONFIG_HOME: temp(t) });
  const [a, b, c] = ['a', 'b', 'c'].map(letter => letter.repeat(64));
  savePeerPolicy(a, { holdReplies: true }); savePeerPolicy(b, { trusted: true, muted: true });
  assert.equal(peerPolicy(a).holdReplies, true);
  const peers = peerFile('peers.json'), cutPeers = half(peers);
  savePeerPolicy(c, { muted: true });
  assert.deepEqual(setAside(peers), [cutPeers]);
  assert.equal(peerPolicy(c).muted, true);
  savePeerSettings({ relays: ['wss://relay.example'], box: 'mybox', caps: { runUsd: 0.1 } });
  const settings = peerFile('settings.json'), cutSettings = half(settings);
  savePeerSettings({ peerSlots: 2 });
  assert.deepEqual(setAside(settings), [cutSettings]);
  assert.equal(peerSettings().peerSlots, 2);
});

test('peers.json: teammate settings saved at the same moment by two processes each keep the other\'s', async t => {
  const home = temp(t);
  environment(t, { XDG_CONFIG_HOME: home });
  const { spawn } = await import('node:child_process');
  const lib = new URL('../lib/peer/settings.mjs', import.meta.url).href;
  // Each process saves its teammates' settings one after another, as fast as it can, both
  // starting at the same moment.
  const run = (mine, at) => new Promise((resolve, reject) => {
    const script = `import { savePeerPolicy } from ${JSON.stringify(lib)}; while (Date.now() < ${at}); for (const key of ${JSON.stringify(mine)}) savePeerPolicy(key, { trusted: true });`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, XDG_CONFIG_HOME: home }, stdio: ['ignore', 'ignore', 'pipe'] });
    let said = ''; child.stderr.on('data', chunk => { said += chunk; });
    child.on('exit', code => code === 0 ? resolve() : reject(new Error(said)));
  });
  const keys = Array.from({ length: 60 }, (_, index) => (index + 1).toString(16).padStart(2, '0').repeat(32));
  for (let round = 0; round < 3; round++) {
    fs.rmSync(peerFile('peers.json'), { force: true });
    const at = Date.now() + 1500;
    await Promise.all([run(keys.filter((_, index) => index % 2 === 0), at), run(keys.filter((_, index) => index % 2 === 1), at)]);
    assert.deepEqual(keys.filter(key => !peerPolicy(key).trusted), [], `round ${round + 1}: every teammate's setting is kept`);
  }
});
