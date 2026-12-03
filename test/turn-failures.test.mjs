import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { project, fakeClis, git } from './helpers.mjs';
import { repository, branchFree, checkedOutAt, placeBranch, prepareGit } from '../lib/git.mjs';
import { defaultConfig } from '../lib/config.mjs';
import { errorSaid } from '../lib/util.mjs';
import { ProjectController, registerProject } from '../lib/projects.mjs';
import { projectFolder, pendingRequests, updateRequest } from '../lib/workspace.mjs';
import { readTask, saveTask, taskDir } from '../lib/state.mjs';
import { createConversation, runConversation, runPlan } from '../lib/runner.mjs';
import { Conductor, enqueue, ownerStop, strandedConductor } from '../lib/conductor.mjs';
import { destination, NO_ORIGIN } from '../lib/publish.mjs';
import { stopLine } from '../lib/stop-line.mjs';

// Why a turn or a step could not go on, as the owner reads it: a branch another folder has
// checked out, a program's refusal with its own words, a project with no origin remote, a
// vendor a signal ended, and a turn whose conductor died. Each runs on the stand-in vendors
// (test/fakes) in a project and a personal folder of the test's own.
function environment(t, values) {
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]])); Object.assign(process.env, values);
  t.after(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
}
function fixture(t, mode = 'answer') {
  const p = project(t), fake = fakeClis(p.parent, { mode });
  environment(t, { ...fake.env, ELU_NO_UPDATE_CHECK: '1' });
  const repo = repository(p.root); registerProject(repo);
  return { ...p, ...fake, repo };
}

test('a session cannot be placed on a branch another folder has checked out, and is told where it is', t => {
  const p = fixture(t);
  assert.equal(checkedOutAt(p.root, 'main'), p.root);
  assert.throws(() => placeBranch(p.root, 'main'), { message: 'Branch main is already checked out in the project folder, so a session cannot check it out too. Choose another branch.' });
  git(p.root, ['branch', 'free']); git(p.root, ['branch', 'taken']);
  const other = path.join(p.parent, 'other'); git(p.root, ['worktree', 'add', other, 'taken']);
  assert.equal(placeBranch(p.root, 'free'), git(p.root, ['rev-parse', 'free']));
  assert.equal(checkedOutAt(p.root, 'free'), null);
  assert.throws(() => placeBranch(p.root, 'taken'), new RegExp(`checked out in ${other.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}, so a session`));
  assert.throws(() => placeBranch(p.root, 'missing'), /Branch not found: missing/);
  // The window looks only at where it is checked out: a branch made later is refused when the work starts.
  assert.equal(branchFree(p.root, 'missing'), undefined); assert.throws(() => branchFree(p.root, 'main'), /already checked out in the project folder/);
});

test('the edit of a session placed on a checked-out branch is refused before git is asked, with what to do', async t => {
  const p = fixture(t);
  await assert.rejects(runPlan(p.repo, 'Change normalize so it trims spaces', { automatic: true, config: defaultConfig(), permissions: 'ask', place: { kind: 'branch', branch: 'main' } }),
    { message: 'Branch main is already checked out in the project folder, so a session cannot check it out too. Check out another branch there, then type continue, or start a new session with /new.' });
  // Kept as a session's error, the stop line offers what the refusal says, not a plain retry.
  const line = stopLine({ id: '1', kind: 'conversation', state: 'blocked', runs: [], messages: [], error: { message: 'Branch main is already checked out in the project folder, so a session cannot check it out too. Check out another branch there, then type continue, or start a new session with /new.' } });
  assert.equal(line.action, 'Check out another branch there, then type continue, or start a new session with /new.');
});

test("a program's refusal keeps what it said: git's own reason follows 'git could not finish.'", t => {
  const p = fixture(t);
  let error = null; try { prepareGit(p.repo, p.root, ['worktree', 'add', path.join(p.parent, 'again'), 'main']); } catch (caught) { error = caught; }
  assert.equal(error?.message, 'git could not finish.');
  assert.match(errorSaid(error), /^git could not finish\. fatal: 'main' is already (?:used by worktree|checked out) at '[^']+'$/);
  assert.doesNotMatch(errorSaid({ message: 'git could not finish.', details: { reason: "fatal: unable to access 'https://someone:hunter2@example.invalid/x.git/'\nnext line" } }), /hunter2|someone|\n/);
  assert.equal(errorSaid({ message: 'The task changed after its commit.', details: { reason: 'anything' } }), 'The task changed after its commit.');
  assert.equal(errorSaid(new Error('plain')), 'plain');
});

test('publishing a project with no origin remote says so and how to add one', t => {
  const p = fixture(t);
  assert.throws(() => destination(p.repo, { branch: 'feat/task-1' }), error => error.message === NO_ORIGIN);
  git(p.root, ['remote', 'add', 'origin', '/somewhere/else.git']);
  assert.throws(() => destination(p.repo, { branch: 'feat/task-1' }), /explicit GitHub origin only/);
});

test('a vendor a signal ended is said to have been ended by it, not by a line it printed before, and its run keeps the signal', async t => {
  const p = fixture(t, 'killed');
  const controller = new ProjectController(projectFolder(p.root));
  const task = createConversation(controller.repo, controller.draftConfig, 'Slow walk through number two');
  await assert.rejects(runConversation(controller.repo, readTask(controller.repo, task.id), 'Slow walk through number two', { owner: true }), { message: 'The model could not finish: its program was ended by SIGKILL, perhaps for lack of memory.' });
  const saved = readTask(controller.repo, task.id);
  assert.equal(saved.runs.at(-1).signal, 'SIGKILL'); assert.equal(saved.runs.at(-1).code, null);
  assert.equal(saved.error.cause, 'signal'); assert.doesNotMatch(saved.error.message, /harmless/);
  assert.equal(stopLine(saved).text, 'The model could not finish: its program was ended by SIGKILL, perhaps for lack of memory. Type continue to try again.');
});

// A Claude Code log of a turn that took two steps and finished its reply.
const finishedLog = session => [
  { type: 'system', subtype: 'init', session_id: session, model: 'claude-opus-4-1' },
  { type: 'assistant', session_id: session, message: { content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: 'src/coupon.mjs' } }] } },
  { type: 'user', session_id: session, message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'export const normalize = (value) => value;' }] } },
  { type: 'assistant', session_id: session, message: { content: [{ type: 'text', text: 'Normalize returns its value as it is.' }] } },
  { type: 'result', is_error: false, session_id: session, total_cost_usd: 0.01, structured_output: { outcome: 'done', summary: 'Updated coupon normalization.' } },
].map(row => JSON.stringify(row)).join('\n') + '\n';

test("a turn whose conductor died keeps its steps and the reply it finished, and the session's next turn is given them", async t => {
  const p = fixture(t, 'answer');
  const controller = new ProjectController(projectFolder(p.root));
  const task = createConversation(controller.repo, controller.draftConfig, 'Walk me through the tests slowly');
  const dead = Number(spawnSync(process.execPath, ['-e', 'console.log(process.pid)'], { encoding: 'utf8' }).stdout.trim());
  const log = path.join(taskDir(controller.repo, task.id), 'lead-11111111-2222-4333-8444-555555555555.log'); fs.writeFileSync(log, finishedLog('11111111-2222-4333-8444-555555555555'));
  const since = new Date(Date.now() - 60000).toISOString();
  saveTask(controller.repo, { ...readTask(controller.repo, task.id), state: 'running', activeRole: 'lead', activeLog: log, activeSince: since, activeVendor: 'claude', owner: { pid: dead, identity: 'not this process' } });
  new Conductor().recover();
  const saved = readTask(controller.repo, task.id);
  assert.equal(saved.state, 'stopped'); assert.equal(saved.activeLog, null); assert.match(saved.error.message, /Retry to continue/);
  assert.equal(saved.stops.length, 1);
  const [stop] = saved.stops;
  assert.deepEqual([stop.role, stop.vendor, stop.logFile, stop.startedAt, stop.started], ['lead', 'claude', log, since, undefined]);
  assert.deepEqual(saved.interrupted, { lead: { vendor: 'claude', log } });
  // continue: the next turn is told what the cut-off turn said and did, its finished reply among it.
  await runConversation(controller.repo, saved, 'continue', { owner: true });
  const inputs = fs.readFileSync(path.join(p.parent, 'inputs.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).filter(row => row.vendor === 'claude' && row.args.includes('-p'));
  assert.match(JSON.stringify(inputs.at(-1)), /stopped before it replied/);
  assert.match(JSON.stringify(inputs.at(-1)), /Normalize returns its value as it is/);
  assert.equal(readTask(controller.repo, task.id).interrupted, undefined);
});

// The runner saves a run as it ends, while its turn goes on: a conductor that dies then leaves
// the turn working with that run's log. Up to 0.1.66 the next one kept the log as a stopped
// turn too, so one run was in task.runs and in task.stops: the chat showed its steps twice, and
// the computer that followed the session was sent it again on every look.
test('a turn whose conductor died after its run had ended keeps that run once, and the next turn is still given what it said', t => {
  const p = fixture(t);
  const controller = new ProjectController(projectFolder(p.root));
  const task = createConversation(controller.repo, controller.draftConfig, 'Walk me through the tests slowly');
  const dead = Number(spawnSync(process.execPath, ['-e', 'console.log(process.pid)'], { encoding: 'utf8' }).stdout.trim());
  const log = path.join(taskDir(controller.repo, task.id), 'lead-11111111-2222-4333-8444-555555555555.log'); fs.writeFileSync(log, finishedLog('11111111-2222-4333-8444-555555555555'));
  const since = new Date(Date.now() - 60000).toISOString(), ended = new Date(Date.now() - 30000).toISOString();
  const run = { role: 'lead', vendor: 'claude', logFile: log, code: 0, session: '11111111-2222-4333-8444-555555555555', startedAt: since, at: ended, costUsd: 0.01 };
  saveTask(controller.repo, { ...readTask(controller.repo, task.id), state: 'running', runs: [run], activeRole: 'lead', activeLog: log, activeSince: since, activeVendor: 'claude', owner: { pid: dead, identity: 'not this process' } });
  new Conductor().recover();
  const saved = readTask(controller.repo, task.id);
  assert.equal(saved.state, 'stopped'); assert.equal(saved.activeLog, null); assert.match(saved.error.message, /Retry to continue/);
  assert.deepEqual(saved.runs.map(row => [row.logFile, row.at]), [[log, ended]], 'the run as it ended');
  assert.equal(saved.stops, undefined, 'and not a stopped turn as well');
  assert.deepEqual(saved.interrupted, { lead: { vendor: 'claude', log } }, 'the next turn is given what it said, as after any turn cut off');
});

test('a turn left with no log of its own is stopped as before, with nothing kept', t => {
  const p = fixture(t);
  const controller = new ProjectController(projectFolder(p.root));
  const task = createConversation(controller.repo, controller.draftConfig, 'Say hello');
  const dead = Number(spawnSync(process.execPath, ['-e', 'console.log(process.pid)'], { encoding: 'utf8' }).stdout.trim());
  saveTask(controller.repo, { ...readTask(controller.repo, task.id), state: 'running', activeRole: 'lead', activeLog: path.join(p.parent, 'elsewhere.log'), owner: { pid: dead, identity: 'not this process' } });
  new Conductor().recover();
  const saved = readTask(controller.repo, task.id);
  assert.equal(saved.state, 'stopped'); assert.equal(saved.stops, undefined); assert.equal(saved.interrupted, undefined);
});

test('an open window starts a conductor for a turn left running by one that died, and not after the owner stopped it', t => {
  const p = fixture(t);
  let started = 0; const start = () => { started++; return true; };
  assert.equal(strandedConductor({ start }), false, 'nothing left running');
  const row = enqueue(p.root, 'Walk me through the tests slowly');
  assert.equal(strandedConductor({ start }), false, 'a queued message is the conductor’s to start');
  updateRequest(p.root, row.id, { state: 'running', taskId: '1' });
  assert.equal(pendingRequests(p.root).find(item => item.id === row.id).state, 'running');
  assert.equal(strandedConductor({ start }), true); assert.equal(started, 1);
  ownerStop();
  assert.equal(strandedConductor({ start }), false); assert.equal(started, 1);
});
