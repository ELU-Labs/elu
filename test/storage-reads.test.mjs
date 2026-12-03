import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { project, temp } from './helpers.mjs';
import { newHome, registeredProject, liveTask, withHome } from './peer-helpers.mjs';
import { repository } from '../lib/git.mjs';
import { defaultConfig } from '../lib/config.mjs';
import { createConversation } from '../lib/runner.mjs';
import { readTask, removedFile, saveTask, topTaskId } from '../lib/state.mjs';
import { atomic } from '../lib/util.mjs';
import { projectFolder } from '../lib/workspace.mjs';
import { projectSnapshot, registerProject } from '../lib/projects.mjs';
import { act, actionsFile, lastActions, oldActionsFile, readActions } from '../lib/orchestrator-actions.mjs';
import { share } from '../lib/peer/shares.mjs';
import { statusRows } from '../lib/peer/status.mjs';

// Files ELU reads again and again: the overseeing bot's action log, the records of a project's
// sessions, and the list of deleted sessions. Each is read once, then only what changed.
function environment(t, values) {
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]])); Object.assign(process.env, values);
  t.after(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
}
// The bytes read from the files wanted names, and the git commands run, until stop() is called.
function counting(t, wanted) {
  const seen = { bytes: 0, reads: 0, git: 0 }, fds = new Map(), was = { readFileSync: fs.readFileSync, openSync: fs.openSync, readSync: fs.readSync, closeSync: fs.closeSync, spawnSync: childProcess.spawnSync };
  fs.readFileSync = function (file, ...rest) { const out = was.readFileSync.call(this, file, ...rest); if (typeof file === 'string' && wanted(file)) { seen.reads++; seen.bytes += out.length; } return out; };
  fs.openSync = function (file, ...rest) { const fd = was.openSync.call(this, file, ...rest); if (typeof file === 'string' && wanted(file)) { seen.reads++; fds.set(fd, file); } return fd; };
  fs.readSync = function (fd, ...rest) { const n = was.readSync.call(this, fd, ...rest); if (fds.has(fd)) seen.bytes += n; return n; };
  fs.closeSync = function (fd) { fds.delete(fd); return was.closeSync.call(this, fd); };
  childProcess.spawnSync = function (bin, ...rest) { if (bin === 'git') seen.git++; return was.spawnSync.call(this, bin, ...rest); };
  syncBuiltinESMExports();
  const stop = () => { Object.assign(fs, { readFileSync: was.readFileSync, openSync: was.openSync, readSync: was.readSync, closeSync: was.closeSync }); childProcess.spawnSync = was.spawnSync; syncBuiltinESMExports(); return seen; };
  t.after(stop);
  return stop;
}

// ---------------------------------------------------------------------------------------
// The action log of the bot that oversees the sessions (lib/orchestrator-actions.mjs).
const T0 = Date.now(), HOUR = 3600000, DAY = 24 * HOUR;
const BOT = Object.freeze({ name: 'orchestrator', oversees: true, mcp: ['elu'] });
function world(t) {
  environment(t, { XDG_CONFIG_HOME: temp(t) });
  const root = path.join(temp(t), 'web'); fs.mkdirSync(root);
  const repo = projectFolder(root); registerProject(repo);
  saveTask(repo, { id: '1', kind: 'conversation', base: null, branch: null, worktree: repo.root, goal: 'Oversee the sessions', botChat: 'orchestrator', state: 'answered', createdAt: new Date(T0 - HOUR).toISOString(), runs: [], messages: [], reviews: [], responses: [], sessions: {}, permissions: 'auto' });
  const ctx = () => ({ repo, task: readTask(repo, '1'), bot: BOT, mode: 'auto', run: 'run-1', now: T0, enqueue: () => { throw new Error('nothing is queued here'); }, askOwner: () => 'allow', servers: () => ({}), reached: () => new Map() });
  const line = (n, action, at, extra = {}) => JSON.stringify({ id: `a${n}`, at: new Date(at).toISOString(), bot: 'orchestrator', from: { root: repo.root, session: '1', run: 'run-0' }, action, target: { root: repo.root }, summary: `Looked at the sessions of web, one line of many ${'.'.repeat(280)}`, level: 'full', decision: 'allow', by: 'level', undo: null, undoneAt: null, ...extra });
  return { root, repo, line, act: (name, input = {}) => act(name, input, ctx()) };
}
const writeLog = lines => { fs.mkdirSync(path.dirname(actionsFile()), { recursive: true }); fs.writeFileSync(actionsFile(), `${lines.join('\n')}\n`, { mode: 0o600 }); };
const parsed = text => text.trimEnd().split('\n').map(line => JSON.parse(line));

test('a call of the bot reads only the lines added to its action log since the last look, not the whole log two to four times', async t => {
  const w = world(t);
  writeLog(Array.from({ length: 4000 }, (_, n) => w.line(n + 1, 'session_read', T0 - HOUR)));
  const size = fs.statSync(actionsFile()).size; assert.ok(size > 1.5e6, `${size} bytes`);
  assert.equal(readActions().length, 4000);
  const stop = counting(t, file => file === actionsFile());
  const list = await w.act('sessions_list'), card = await w.act('card_add', { text: 'Fix the flaky login test' });
  const seen = stop();
  assert.deepEqual([list.id, list.decision, card.id, card.decision], ['a4001', 'allow', 'a4002', 'allow']);
  assert.ok(seen.bytes < 64 * 1024, `read ${seen.bytes} bytes of a ${size}-byte log for two calls`);
  // What it read is what the file holds.
  assert.deepEqual(readActions().map(row => row.id), parsed(fs.readFileSync(actionsFile(), 'utf8')).map(row => row.id));
  assert.deepEqual(lastActions(1).map(row => [row.id, row.action]), [['a4002', 'card_add']]);
});

test('a log written anew in the same file is read anew, and a last line with no line end still counts', t => {
  const w = world(t);
  writeLog([w.line(1, 'session_read', T0), w.line(2, 'card_add', T0)]);
  assert.deepEqual(readActions().map(row => row.id), ['a1', 'a2']);
  const inode = fs.statSync(actionsFile()).ino;
  fs.writeFileSync(actionsFile(), `${[w.line(7, 'session_message', T0), w.line(8, 'card_add', T0), w.line(9, 'session_read', T0)].join('\n')}\n`);
  assert.equal(fs.statSync(actionsFile()).ino, inode);
  assert.deepEqual(readActions().map(row => [row.id, row.action]), [['a7', 'session_message'], ['a8', 'card_add'], ['a9', 'session_read']]);
  fs.writeFileSync(actionsFile(), w.line(3, 'card_add', T0));
  assert.deepEqual(readActions().map(row => row.id), ['a3']);
  fs.appendFileSync(actionsFile(), `\n${w.line(4, 'session_read', T0)}\n${JSON.stringify({ undid: 'a3', at: new Date(T0).toISOString(), how: 'removed' })}\n`);
  assert.deepEqual(readActions().map(row => [row.id, row.undone]), [['a3', 'removed'], ['a4', null]]);
});

test('once the log is over a megabyte, what the bot only looked at more than a day ago moves to actions-old.jsonl; what it did, every undo and the newest day stay', async t => {
  const w = world(t), old = T0 - 3 * DAY;
  const reads = Array.from({ length: 3000 }, (_, n) => w.line(n + 1, 'session_read', old));
  const card = w.line(3001, 'card_add', old, { action: 'card_add', undo: { kind: 'card', root: w.repo.root, card: 'c1' } }), undone = JSON.stringify({ undid: 'a3001', at: new Date(old + HOUR).toISOString(), how: 'removed' });
  const recent = Array.from({ length: 10 }, (_, n) => w.line(3002 + n, 'sessions_list', T0 - HOUR)), late = w.line(3012, 'session_read', old);
  writeLog([...reads, card, undone, ...recent, late]);
  assert.ok(fs.statSync(actionsFile()).size > 1 << 20);
  const before = readActions({ reads: false });
  assert.deepEqual(before.map(row => [row.id, row.undone]), [['a3001', 'removed']]);
  const out = await w.act('sessions_list');
  assert.equal(out.id, 'a3013');
  const live = fs.readFileSync(actionsFile(), 'utf8').trimEnd().split('\n'), moved = fs.readFileSync(oldActionsFile(), 'utf8').trimEnd().split('\n');
  assert.deepEqual(moved, [...reads, late], 'moved whole and as written');
  assert.deepEqual(live.slice(0, -1), [card, undone, ...recent]);
  assert.equal(JSON.parse(live.at(-1)).id, 'a3013');
  assert.equal(fs.statSync(actionsFile()).mode & 0o777, 0o600); assert.equal(fs.statSync(oldActionsFile()).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(path.dirname(actionsFile())).filter(name => name.endsWith('.tmp')), []);
  assert.deepEqual(readActions({ reads: false }), before, 'what it did, and its undo, read the same');
  assert.equal((await w.act('sessions_list')).id, 'a3014', 'the next id follows the highest');
  assert.equal(fs.readFileSync(oldActionsFile(), 'utf8').trimEnd().split('\n').length, 3001, 'nothing more to move');
});

// ---------------------------------------------------------------------------------------
// A new session takes the number after the highest without reading the other sessions' records.
test('a new session is numbered from the folders of the sessions, without reading their records', t => {
  environment(t, { XDG_CONFIG_HOME: temp(t) });
  const p = project(t), repo = repository(p.root);
  for (let n = 0; n < 3; n++) createConversation(repo, defaultConfig(), `Question ${n + 1}`);
  assert.equal(topTaskId(repo), 3);
  const others = ['1', '2', '3'].map(id => path.join(repo.state, 'tasks', id, 'task.json')), stop = counting(t, file => others.includes(file));
  const made = createConversation(repo, defaultConfig(), 'Question 4');
  assert.equal(made.id, '4');
  assert.equal(stop().reads, 0, 'no other record was read');
  fs.mkdirSync(path.join(repo.state, 'tasks', '9'));
  assert.equal(createConversation(repo, defaultConfig(), 'Question 5').id, '10', 'a folder alone holds its number');
});

// ---------------------------------------------------------------------------------------
// Status rows for teammates (lib/peer/status.mjs), made every 10 s by the peer daemon.
test('status rows read a session record again only once it changed, and list a ready session\'s files again only once its record changed', t => {
  withHome(newHome(t), () => {
    const project = registeredProject(t, { origin: 'https://github.com/elu-labs/sample.git' }); share(project.root, { handle: 'app', teams: [] });
    const one = liveTask(project.root), two = liveTask(project.root, { id: '2', goal: 'Round refunds', files: { 'README.md': 'x\n' } });
    for (let n = 3; n <= 6; n++) saveTask(one.repo, { id: String(n), kind: 'conversation', base: null, branch: null, worktree: project.root, goal: `Chat ${n}`, state: 'answered', createdAt: new Date().toISOString(), runs: [], messages: [], reviews: [], responses: [], sessions: {} });
    const records = file => file.startsWith(path.join(one.repo.state, 'tasks')) && file.endsWith('task.json');
    const first = statusRows();
    assert.deepEqual(first.map(row => [row.taskId, row.now, row.files]), [['1', 'ready · lead', ['src/coupon.mjs']], ['2', 'ready · lead', ['README.md']]]);
    let stop = counting(t, records);
    assert.deepEqual(statusRows(), first);
    let seen = stop();
    assert.deepEqual([seen.reads, seen.git], [0, 0], 'nothing changed: no record read, no git run');
    // One session changes: only its record is read, and only its files are listed again.
    saveTask(two.repo, { ...readTask(two.repo, '2'), state: 'needs_input' });
    stop = counting(t, records);
    assert.deepEqual(statusRows().map(row => [row.taskId, row.now]), [['1', 'ready · lead'], ['2', 'needs_input · lead']]);
    seen = stop();
    assert.equal(seen.reads, 1); assert.ok(seen.git > 0);
    // A session at work has its files listed at every look.
    saveTask(one.repo, { ...readTask(one.repo, '1'), state: 'running' });
    statusRows(); stop = counting(t, records); statusRows(); seen = stop();
    assert.equal(seen.reads, 0); assert.ok(seen.git > 0);
  });
});

// ---------------------------------------------------------------------------------------
// What deleted sessions spent (lib/session-delete.mjs), in every snapshot of the project.
test('the list of deleted sessions is parsed once while it is unchanged, and again once it changes', t => {
  environment(t, { XDG_CONFIG_HOME: temp(t) });
  const root = path.join(temp(t), 'web'); fs.mkdirSync(root);
  const repo = projectFolder(root); registerProject(repo);
  const run = cost => ({ at: new Date(T0).toISOString(), role: 'lead', vendor: 'claude', model: 'claude-opus-5-5', ownCost: true, costUsd: cost, tokens: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0 }, started: true });
  atomic(removedFile(repo), { version: 1, upTo: 4, sessions: [{ id: '3', title: 'Old', createdAt: new Date(T0).toISOString(), removedAt: new Date(T0).toISOString(), runs: [run(0.5), run(0.25)], stops: [] }] });
  const stop = counting(t, file => file === removedFile(repo));
  const first = projectSnapshot(repo).removed, again = projectSnapshot(repo).removed;
  assert.equal(stop().reads, 1);
  assert.deepEqual(first.map(row => [row.id, row.title, row.removed, row.runs.length]), [['3', 'Old', true, 2]]);
  assert.equal(again, first);
  atomic(removedFile(repo), { version: 1, upTo: 5, sessions: [{ id: '3', title: 'Old', runs: [run(0.5)], stops: [] }, { id: '5', title: 'Newer', runs: [run(1)], stops: [] }] });
  assert.deepEqual(projectSnapshot(repo).removed.map(row => [row.id, row.runs.length]), [['3', 1], ['5', 1]]);
  fs.rmSync(removedFile(repo));
  assert.deepEqual(projectSnapshot(repo).removed, []);
});
