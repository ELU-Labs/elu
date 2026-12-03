import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { temp } from './helpers.mjs';
import { lock, readTask, saveTask, waitLock, waitLockAsync } from '../lib/state.mjs';
import { projectFolder } from '../lib/workspace.mjs';
import { registerProject } from '../lib/projects.mjs';
import { forgetOverview } from '../lib/session-overview.mjs';
import { setLevel } from '../lib/orchestrator-settings.mjs';
import { act, readActions } from '../lib/orchestrator-actions.mjs';

// A lock held across an await (the bot's action log, while a session on another computer
// answers) is waited for without blocking the process: the window draws and the relay answers
// meanwhile, and a second action of the same process waits its turn instead of being refused.

function environment(t, values) {
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]])); Object.assign(process.env, values);
  t.after(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
}
// The longest the event loop went without running a timer while fn ran.
async function longestGap(fn) {
  let last = Date.now(), most = 0;
  const timer = setInterval(() => { const now = Date.now(); most = Math.max(most, now - last); last = now; }, 2);
  try { const value = await fn(); return { value, gap: Math.max(most, Date.now() - last) }; } finally { clearInterval(timer); }
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const T0 = Date.now(), HOUR = 3600000, DEVBOX = 'b'.repeat(64);
const BOT = Object.freeze({ name: 'orchestrator', oversees: true, mcp: ['elu'] });
const session = (number, title) => ({ id: `${String(number).padStart(8, 'a')}-aaaa-4aaa-8aaa-aaaaaaaaaaaa`, ref: `c0ffee00c0ffee00:${number}`, project: 'c0ffee00c0ffee00', title, state: 'answered', at: new Date(T0 - HOUR).toISOString(), question: null, error: null, plan: null, approvals: [], by: 'you' });
const LISTED = [{ key: DEVBOX, listedAt: new Date(T0 - 60000).toISOString(), projects: [{ id: 'c0ffee00c0ffee00', name: 'shop' }], sessions: [session(27, 'Speedup'), session(28, 'Search')] }];

test('two actions of the bot on sessions on another computer at the same moment: both are done, one after the other, and the process never stops', async t => {
  environment(t, { XDG_CONFIG_HOME: temp(t) }); forgetOverview();
  const root = path.join(temp(t), 'web'); fs.mkdirSync(root);
  const repo = projectFolder(root); registerProject(repo); setLevel('act');
  saveTask(repo, { id: '1', kind: 'conversation', base: null, branch: null, worktree: repo.root, goal: 'Oversee the sessions', botChat: 'orchestrator', state: 'answered', createdAt: new Date(T0 - HOUR).toISOString(), runs: [], messages: [], reviews: [], responses: [], sessions: {}, permissions: 'auto' });
  // The other computer takes a second and a half to answer each one.
  const sent = [];
  const call = (number, text) => act('session_message', { computer: 'devbox', session: String(number), text }, { repo, task: readTask(repo, '1'), bot: BOT, mode: 'auto', run: 'run-1', now: T0,
    enqueue: () => { throw new Error('nothing is queued here'); }, startConductor: () => {}, askOwner: () => 'allow', servers: () => ({}), reached: () => new Map(),
    computers: () => [{ key: DEVBOX, name: 'devbox', online: true }], machines: () => LISTED, views: () => [], viewWaitMs: 50,
    peerCommand: async command => { sent.push({ ref: command.ref, at: Date.now() }); await sleep(1500); return { id: 'x', overseer: 'orchestrator' }; } });
  const started = Date.now();
  const { value: [first, second], gap } = await longestGap(() => Promise.all([call(27, 'First.'), sleep(200).then(() => call(28, 'Second.'))]));
  assert.equal(first.decision, 'allow', first.text); assert.equal(second.decision, 'allow', second.text);
  assert.deepEqual(sent.map(row => row.ref), ['c0ffee00c0ffee00:27', 'c0ffee00c0ffee00:28']);
  // One at a time: the second went out once the first had its answer.
  assert.ok(sent[1].at - sent[0].at >= 1300, `the second waited for the first: ${sent[1].at - sent[0].at} ms`);
  assert.ok(gap < 250, `the process kept running while they waited: longest gap ${gap} ms`);
  assert.ok(Date.now() - started < 6000);
  assert.equal(readActions({ reads: false }).filter(row => row.decision === 'allow').length, 2);
});

test('a lock another process holds is waited for without blocking this one, and a lock this process holds is never waited for blocking', async t => {
  const state = temp(t), repo = { state };
  const lib = new URL('../lib/state.mjs', import.meta.url).href;
  const holder = spawn(process.execPath, ['--input-type=module', '-e', `import { lock } from ${JSON.stringify(lib)}; const release = lock({ state: ${JSON.stringify(state)} }, 'shared'); console.log('held'); setTimeout(() => { release(); process.exit(0); }, 900);`], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => holder.kill('SIGKILL'));
  let said = ''; holder.stdout.on('data', chunk => { said += chunk; });
  for (const until = Date.now() + 10000; !said.includes('held');) { assert.ok(Date.now() < until && holder.exitCode === null, 'the other process takes the lock'); await sleep(20); }
  const { value: release, gap } = await longestGap(() => waitLockAsync(repo, 'shared', 5000));
  assert.ok(gap < 250, `nothing stopped while it waited: longest gap ${gap} ms`);
  assert.equal(JSON.parse(fs.readFileSync(path.join(state, 'shared.lock'), 'utf8')).pid, process.pid);
  // Held here across an await, a blocking wait for it in this process fails at once: it could
  // only freeze the process, since nothing lets the lock go while the thread waits.
  const begun = Date.now();
  assert.throws(() => waitLock(repo, 'shared', 300), /holds this lock/);
  assert.ok(Date.now() - begun < 200, `it failed at once: ${Date.now() - begun} ms`);
  // A second holder in this process waits its turn, and gets the lock once the first lets it go.
  let second = null; const waiting = waitLockAsync(repo, 'shared', 100).then(got => { second = got; });
  await sleep(300);
  assert.equal(second, null, 'it waits while the first holds it');
  release(); await waiting;
  assert.equal(typeof second, 'function'); second();
  assert.deepEqual(fs.readdirSync(state), []);
  // Another process that holds it past the time given: refused as held, as waitLock refuses.
  const keeper = spawn(process.execPath, ['--input-type=module', '-e', `import { lock } from ${JSON.stringify(lib)}; lock({ state: ${JSON.stringify(state)} }, 'shared'); console.log('held'); setInterval(() => {}, 1000);`], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => keeper.kill('SIGKILL'));
  said = ''; keeper.stdout.on('data', chunk => { said += chunk; });
  for (const until = Date.now() + 10000; !said.includes('held');) { assert.ok(Date.now() < until && keeper.exitCode === null, 'the other process takes the lock'); await sleep(20); }
  await assert.rejects(waitLockAsync(repo, 'shared', 300), /holds this lock/);
  // The next in this process is not held up by the one that gave up.
  keeper.kill('SIGKILL'); await new Promise(resolve => keeper.once('exit', resolve));
  (await waitLockAsync(repo, 'shared', 2000))();
  assert.equal(typeof lock(repo, 'shared'), 'function');
});
