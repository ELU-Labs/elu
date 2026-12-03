import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { temp, project, fakeClis, git } from './helpers.mjs';
import { ProjectController, registerProject } from '../lib/projects.mjs';
import { projectFolder, pendingRequests } from '../lib/workspace.mjs';
import { lock, readTask, tasks, taskDir } from '../lib/state.mjs';
import { Conductor } from '../lib/conductor.mjs';
import { closeSession } from '../lib/kanban.mjs';
import { deleteSession } from '../lib/session-delete.mjs';
import { reviewPullsAsked, pullSweepsDone } from '../lib/runner.mjs';

// What a full disk, a late write after a delete, a renamed project folder and two processes
// at one ended lock did to a project's records, and what each does now.

function environment(t, values) {
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]])); Object.assign(process.env, values);
  t.after(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
}
const owner = { GIT_AUTHOR_NAME: 'Test Owner', GIT_AUTHOR_EMAIL: 'owner@example.invalid', GIT_COMMITTER_NAME: 'Test Owner', GIT_COMMITTER_EMAIL: 'owner@example.invalid' };
function setup(t, options = {}) {
  const p = project(t), fake = fakeClis(p.parent, { mode: 'answer', ...options });
  environment(t, { ...fake.env, ...owner, HOME: p.parent });
  const controller = new ProjectController(projectFolder(p.root)); controller.draftConfig.checks = [];
  return { ...p, fake, controller, repo: controller.repo };
}
const lines = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length : 0;
async function until(check, message, timeout = 20000) {
  for (const end = Date.now() + timeout; !check();) { if (Date.now() > end) throw new Error(`Timed out waiting for ${message}`); await new Promise(resolve => setTimeout(resolve, 20)); }
}
// A disk that is full under one folder while full is true: every write there fails as a full
// disk fails it, after the file is made, as writeFileSync leaves it.
function fullDisk(t, under) {
  const box = { full: false }, saved = { writeFileSync: fs.writeFileSync, appendFileSync: fs.appendFileSync };
  const failing = name => function (file, ...rest) {
    if (box.full && typeof file === 'string' && file.startsWith(`${under}${path.sep}`)) { const error = new Error(`ENOSPC: no space left on device, write`); error.code = 'ENOSPC'; throw error; }
    return saved[name].call(fs, file, ...rest);
  };
  fs.writeFileSync = failing('writeFileSync'); fs.appendFileSync = failing('appendFileSync');
  t.after(() => Object.assign(fs, saved));
  return box;
}

test('a turn whose saves a full disk refused lets its session go: the next message runs, and a stop settles what it left running', { timeout: 120000 }, async t => {
  const hold = path.join(temp(t), 'hold'), f = setup(t, { hold }), inputs = path.join(f.parent, 'inputs.jsonl');
  registerProject(f.repo);
  const first = await f.controller.ask('What does normalize do?').finished;
  assert.equal(first.state, 'answered', JSON.stringify(first.error));
  const disk = fullDisk(t, f.repo.state), file = path.join(f.repo.state, `task-${first.id}.lock`), before = lines(inputs);
  fs.writeFileSync(hold, '');
  const run = f.controller.ask('And what does it return?', first.id);
  await until(() => lines(inputs) > before && fs.existsSync(file), 'the turn to reach its model');
  disk.full = true; fs.rmSync(hold);
  const failed = await run.finished.then(() => null, error => error);
  disk.full = false;
  assert.ok(failed instanceof Error, 'the turn failed on the full disk');
  assert.equal(fs.existsSync(file), false, 'the turn let the session go');
  // Its last save was refused, so its record still says it runs, under this process: the owner's
  // stop, with no run of the conductor's for it, settles it.
  assert.equal(readTask(f.repo, first.id).state, 'running');
  new Conductor().settleLeft(f.repo.root, first.id);
  const stopped = readTask(f.repo, first.id);
  assert.equal(stopped.state, 'stopped'); assert.match(stopped.error.message, /Retry to continue/);
  assert.equal(fs.existsSync(file), false);
  // With room again, the next message runs at once, in the same session.
  const again = await f.controller.ask('And what does it return?', first.id).finished;
  assert.equal(again.state, 'answered', JSON.stringify(again.error)); assert.equal(again.id, first.id);
  // A stop never touches a session whose turn holds it.
  const held = lock(f.repo, `task-${first.id}`);
  try {
    const record = readTask(f.repo, first.id); record.state = 'running'; fs.writeFileSync(path.join(taskDir(f.repo, first.id), 'task.json'), JSON.stringify(record));
    new Conductor().settleLeft(f.repo.root, first.id);
    assert.equal(readTask(f.repo, first.id).state, 'running');
  } finally { held(); }
});

test('a session deleted while its pull requests are reviewed stays deleted, and no folder without a record stops the project', { timeout: 120000 }, async t => {
  const f = setup(t);
  // GitHub cannot be reached: each look at a pull request fails after a second.
  fs.writeFileSync(path.join(f.fake.dir, 'gh'), '#!/bin/sh\nsleep 1\necho "error connecting to api.github.com" >&2\nexit 1\n', { mode: 0o755 });
  const first = await f.controller.ask('What does normalize do?').finished;
  assert.equal(first.state, 'answered', JSON.stringify(first.error));
  closeSession(f.repo, first.id);
  await reviewPullsAsked(f.repo, first.id, { pulls: [{ url: 'https://github.com/acme/shop/pull/7', owner: 'acme', repo: 'shop', number: 7 }], bots: ['reviewer'] });
  assert.equal(deleteSession(f.repo, first.id).id, first.id);
  await pullSweepsDone();
  assert.equal(fs.existsSync(taskDir(f.repo, first.id)), false, 'the review that ended after the delete did not make its folder again');
  assert.deepEqual(pendingRequests(f.repo.root).filter(row => row.continuationTaskId === first.id).map(row => row.id), [], 'and started no turn of it');
  // A folder with no record in it, however it came, is left out of the list, not the project with it.
  fs.mkdirSync(taskDir(f.repo, '9')); fs.writeFileSync(path.join(taskDir(f.repo, '9'), 'pulls.json'), '{}');
  assert.deepEqual(tasks(f.repo).map(row => row.id), []);
  const next = await f.controller.ask('Is there a test for it?').finished;
  assert.equal(next.state, 'answered', JSON.stringify(next.error));
  assert.ok(!['9', first.id].includes(next.id), `a new number: ${next.id}`);
  assert.deepEqual(f.controller.snapshot().tasks.map(row => row.id), [next.id]);
});

test('a project folder that was renamed keeps its sessions, at its new place; a linked worktree and a tampered record change nothing', { timeout: 120000 }, async t => {
  const f = setup(t);
  const first = await f.controller.ask('What does normalize do?').finished;
  assert.equal(first.state, 'answered', JSON.stringify(first.error));
  // An editing session's record as ELU writes one, its workspace beside the project folder.
  const head = git(f.root, ['rev-parse', 'HEAD']), edit = { ...readTask(f.repo, first.id), id: '2', kind: 'task', base: head, branch: 'feat/task-2', worktree: path.join(path.dirname(f.root), `${path.basename(f.root)}.elu-code`, '2'), state: 'ready' };
  fs.mkdirSync(taskDir(f.repo, '2')); fs.writeFileSync(path.join(taskDir(f.repo, '2'), 'task.json'), JSON.stringify(edit));
  const records = () => ['1', '2'].map(id => fs.readFileSync(path.join(taskDir(f.repo, id), 'task.json'), 'utf8'));
  assert.equal(tasks(f.repo).length, 2);
  // A linked worktree of the repository shares its records and reads them as they are.
  const linked = path.join(f.parent, 'linked'); git(f.root, ['worktree', 'add', '-q', '-b', 'side', linked]);
  const kept = records();
  assert.deepEqual(tasks(projectFolder(linked)).map(row => row.id), []);
  assert.deepEqual(records(), kept);
  const moved = path.join(f.parent, 'renamed app'); fs.renameSync(f.root, moved);
  const repo = projectFolder(moved), byId = Object.fromEntries(tasks(repo).map(row => [row.id, row]));
  assert.deepEqual(Object.keys(byId), ['1', '2']);
  assert.equal(byId[1].worktree, repo.root);
  assert.equal(byId[2].worktree, path.join(path.dirname(repo.root), 'renamed app.elu-code', '2')); assert.equal(byId[2].branch, 'feat/task-2');
  // The window opens on it, and the conversation goes on there, saved at its new place.
  const controller = new ProjectController(repo); controller.draftConfig.checks = [];
  assert.deepEqual(controller.snapshot().tasks.map(row => row.id), ['1', '2']);
  const again = await controller.ask('And what does it return?', first.id).finished;
  assert.equal(again.state, 'answered', JSON.stringify(again.error));
  assert.equal(JSON.parse(fs.readFileSync(path.join(taskDir(repo, first.id), 'task.json'), 'utf8')).worktree, repo.root);
  // A record that names a place no ELU record has is still refused, and left out.
  fs.writeFileSync(path.join(taskDir(repo, '2'), 'task.json'), JSON.stringify({ ...edit, worktree: path.join(f.parent, 'elsewhere') }));
  assert.throws(() => readTask(repo, '2'), /Invalid task record/);
  assert.deepEqual(tasks(repo).map(row => row.id), ['1']);
});

const lib = new URL('../lib/state.mjs', import.meta.url).href;
const ended = () => Number(spawnSync(process.execPath, ['-e', 'console.log(process.pid)'], { encoding: 'utf8' }).stdout.trim());
// A process that takes the lock and keeps it until it is killed. Started and waited for in one
// synchronous call, so it can run between two steps of this process's own lock().
function holdElsewhere(t, state, name) {
  const dir = temp(t), held = path.join(dir, 'held'), pid = path.join(dir, 'pid');
  const script = `import fs from 'node:fs'; import { lock } from ${JSON.stringify(lib)}; try { lock({ state: ${JSON.stringify(state)} }, ${JSON.stringify(name)}); fs.writeFileSync(${JSON.stringify(held)}, 'held'); } catch (error) { fs.writeFileSync(${JSON.stringify(held)}, error.message); } setInterval(() => {}, 1000);`;
  spawnSync('sh', ['-c', `"$0" --input-type=module -e "$1" >/dev/null 2>&1 & echo $! > "$2"; while [ ! -s "$3" ]; do sleep 0.02; done`, process.execPath, script, pid, held], { stdio: 'ignore', timeout: 20000 });
  const child = Number(fs.readFileSync(pid, 'utf8').trim());
  t.after(() => { try { process.kill(child, 'SIGKILL'); } catch { /* Ended. */ } });
  return { pid: child, said: fs.readFileSync(held, 'utf8') };
}

test('two processes that find the same ended holder never both get the lock, and a release never removes a lock that is not its own', t => {
  const state = temp(t), file = path.join(state, 'x.lock'), gone = ended();
  const stale = JSON.stringify({ pid: gone, identity: 'a process that ended' });
  fs.writeFileSync(file, stale);
  // This process reads the ended holder; before it goes on, another process takes the lock over.
  const read = fs.readFileSync; let other = null;
  fs.readFileSync = function (name, ...rest) {
    const value = read.call(fs, name, ...rest);
    if (!other && name === file) { fs.readFileSync = read; other = holdElsewhere(t, state, 'x'); }
    return value;
  };
  try { assert.throws(() => lock({ state }, 'x'), /holds this lock/); } finally { fs.readFileSync = read; }
  assert.equal(other?.said, 'held', 'the other process took it over');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).pid, other.pid, 'and still holds it');
  process.kill(other.pid, 'SIGKILL');
  // A release of a lock that is no longer this one's leaves it alone, and one that is gone is no error.
  let release = null;
  for (const end = Date.now() + 10000; !release; spawnSync('sleep', ['0.02'])) { try { release = lock({ state }, 'x'); } catch (error) { if (Date.now() > end) throw error; } }
  fs.writeFileSync(file, JSON.stringify({ pid: process.ppid, identity: 'another holder' }));
  release(); assert.equal(fs.existsSync(file), true);
  fs.rmSync(file); assert.doesNotThrow(() => release());
  assert.deepEqual(fs.readdirSync(state), []);
});

test('a lock that names only its holder number is held while that process runs, and taken over once it has ended', t => {
  const state = temp(t), file = path.join(state, 'y.lock');
  // What a lock holds when ps could not start as it was written: its number alone.
  fs.writeFileSync(file, JSON.stringify({ pid: process.ppid, identity: null }));
  assert.throws(() => lock({ state }, 'y'), /holds this lock/);
  fs.writeFileSync(file, JSON.stringify({ pid: ended(), identity: null }));
  const release = lock({ state }, 'y');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).pid, process.pid);
  release(); assert.deepEqual(fs.readdirSync(state), []);
});
