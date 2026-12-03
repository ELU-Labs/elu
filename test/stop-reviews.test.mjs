import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { project, fakeClis, autoApprove } from './helpers.mjs';
import { saveBot } from '../lib/bots.mjs';
import { ProjectController, registerProject } from '../lib/projects.mjs';
import { Conductor, enqueue, sendCommand } from '../lib/conductor.mjs';
import { pendingRequests, projectFolder, removeRequest } from '../lib/workspace.mjs';
import { readTask, saveTask } from '../lib/state.mjs';
import { REVIEWS_HEAD } from '../lib/elu-sent.mjs';
import { readPulls } from '../lib/pull-reviews.mjs';
import * as runner from '../lib/runner.mjs';

// The owner's /stop holds: up to 0.1.65 the stopped lead turn's end started its bots' review of
// the pull request it had pushed to, and what they found (or that GitHub could not be read)
// was queued as ELU's note, which started a new lead turn on the session he had stopped,
// minutes later. A review already running when he stopped ran on and did the same.
function environment(t, values) {
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]])); Object.assign(process.env, values);
  t.after(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
}
const CRITIC = { name: 'critic', vendor: 'codex', model: 'big-model', effort: 'xhigh', instructions: 'Look for edge cases.' };
const rows = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
const URL = 'https://github.com/acme/shop/pull/7';
const PR_DIFF = 'diff --git a/src/pr-seven.mjs b/src/pr-seven.mjs\nnew file mode 100644\nindex 0000000..1111111\n--- /dev/null\n+++ b/src/pr-seven.mjs\n@@ -0,0 +1,2 @@\n+export const fromPullRequest = 7;\n+export const helper = true;\n';
function setup(t) {
  const p = project(t), fake = fakeClis(p.parent, { mode: 'normal' });
  environment(t, { ...fake.env, HOME: p.parent, GIT_AUTHOR_NAME: 'Test Owner', GIT_AUTHOR_EMAIL: 'owner@example.invalid', GIT_COMMITTER_NAME: 'Test Owner', GIT_COMMITTER_EMAIL: 'owner@example.invalid' });
  const controller = autoApprove(new ProjectController(projectFolder(p.root)));
  saveBot(CRITIC);
  const inputs = vendor => rows(path.join(p.parent, 'inputs.jsonl')).filter(row => row.vendor === vendor);
  return { ...p, fake, controller, repo: controller.repo, inputs, mode: (next, more = {}) => fakeClis(p.parent, { mode: next, ...more }) };
}
// gh as the lead and the bots' reviews call it: PR #7, at the head gh.json names. hold: while
// that file is there, gh pr diff waits, as a slow GitHub does.
function fakeGh(f) {
  const state = path.join(f.parent, 'gh.json'), calls = path.join(f.parent, 'gh-calls.jsonl');
  const set = value => fs.writeFileSync(state, JSON.stringify({ ...(fs.existsSync(state) ? JSON.parse(fs.readFileSync(state, 'utf8')) : {}), ...value }));
  set({ url: URL, head: 'a'.repeat(40), diff: PR_DIFF, state: 'OPEN' });
  fs.writeFileSync(path.join(f.fake.dir, 'gh'), `#!${process.execPath}
import fs from 'node:fs';
const args = process.argv.slice(2), s = JSON.parse(fs.readFileSync(${JSON.stringify(state)}, 'utf8'));
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ args, at: new Date().toISOString() }) + '\\n');
const nap = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
if (args[0] === 'pr' && args[1] === 'create') { console.log(s.url); process.exit(0); }
if (args[0] === 'pr' && args[1] === 'view') { if (s.viewFails) { console.error(s.viewFails); process.exit(1); } console.log(JSON.stringify({ number: 7, title: 'Coupons', state: s.state, url: s.url, headRefOid: s.head, headRefName: 'feat/coupons', baseRefName: 'main', baseRefOid: 'b'.repeat(40) })); process.exit(0); }
if (args[0] === 'api') process.exit(1);
if (args[0] === 'pr' && args[1] === 'diff') { while (s.hold && fs.existsSync(s.hold)) nap(50); process.stdout.write(s.diff); process.exit(0); }
process.exit(1);
`, { mode: 0o755 });
  return { set, calls: () => rows(calls) };
}
const until = async (check, what, timeout = 30000) => { const started = Date.now(); while (!check()) { if (Date.now() - started > timeout) throw new Error(`Timed out waiting for ${what}`); await new Promise(resolve => setTimeout(resolve, 20)); } };
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
// Turn 1, with no conductor: the lead opens PR #7 with gh pr create, and @critic reviews it at aaaa.
async function watchedPull(t) {
  const f = setup(t), gh = fakeGh(f);
  f.mode('normal', { intent: 'answer', commands: [`${path.join(f.fake.dir, 'gh')} pr create --title Coupons --body Done`] });
  const own = runner.createConversation(f.repo, f.controller.draftConfig, 'Open the coupons pull request', { permissions: 'auto', bots: ['critic'] });
  saveTask(f.repo, { ...readTask(f.repo, own.id), state: 'answered' });
  const first = await f.controller.ask('Open it.', own.id).finished;
  assert.equal(first.state, 'answered', JSON.stringify(first.error));
  await runner.pullSweepsDone();
  assert.equal(readPulls(f.repo, own.id).pulls[URL].reviews.critic.head, 'a'.repeat(40));
  for (const row of pendingRequests(f.root)) removeRequest(f.root, row.id);
  registerProject(f.controller.repo);
  return { f, gh, own };
}
// Turn 2 through the conductor, on a slow lead. While it works the lead pushes (GitHub's head
// of #7 moves to cccc); during: what else happens before the owner stops it.
async function stoppedTurn(t, f, gh, own, during = async () => {}) {
  f.mode('slow');
  const conductor = new Conductor({ tickMs: 20 }).start(); t.after(() => conductor.stop());
  const sent = enqueue(f.root, 'Push the fix to the pull request.', { continuationTaskId: String(own.id), priority: 0, typed: true });
  await until(() => readTask(f.repo, own.id).state === 'running' && readTask(f.repo, own.id).activeRole === 'lead', 'turn 2 to run');
  await pause(300);
  gh.set({ head: 'c'.repeat(40) });
  await during();
  const stopAt = Date.now();
  sendCommand({ type: 'stop', root: f.root, taskId: String(own.id) });
  await until(() => readTask(f.repo, own.id).state !== 'running', 'the stop to end the turn');
  await until(() => { const row = pendingRequests(f.root).find(value => value.id === sent.id); return !row || row.state === 'done'; }, 'the stopped request to finish');
  return { stopAt, leadRuns: readTask(f.repo, own.id).runs.filter(run => run.role === 'lead').length };
}
const reviewNotes = (f, own) => pendingRequests(f.root).filter(row => String(row.continuationTaskId) === String(own.id) && row.goal.startsWith(REVIEWS_HEAD));
// Nothing after his stop: no look at GitHub, no note, no turn; the lead's next turn reviews the new head.
async function heldStop(f, gh, own, { stopAt, leadRuns }, claudeBefore) {
  f.mode('normal', { intent: 'answer', commands: [] });
  await pause(2500);
  await runner.pullSweepsDone();
  const after = readTask(f.repo, own.id);
  assert.equal(after.state, 'stopped'); assert.equal(after.error?.message, 'Stopped by the owner.');
  assert.deepEqual(reviewNotes(f, own).map(row => row.state), [], 'no note of the bots for the stopped session');
  assert.equal(f.inputs('claude').length, claudeBefore, 'no turn of the lead started by itself');
  assert.equal(after.runs.filter(run => run.role === 'lead').length, leadRuns);
  assert.equal(readPulls(f.repo, own.id).pulls[URL].reviews.critic.head, 'a'.repeat(40), 'the new head is left for the next turn');
  assert.deepEqual(gh.calls().filter(call => call.args[0] === 'pr' && Date.parse(call.at) > stopAt + 1000).map(call => call.args[1]), [], 'no look at GitHub after the stop');
  assert.equal(runner.pullSweepsRunning(), 0);
}

test("a lead turn the owner stopped after it pushed to a pull request starts no review, so no note of the bots wakes the session; his next turn reviews the new head", { timeout: 120000 }, async t => {
  const { f, gh, own } = await watchedPull(t);
  const stop = await stoppedTurn(t, f, gh, own);
  const claudeBefore = f.inputs('claude').length;
  assert.equal(gh.calls().filter(call => call.args[0] === 'pr' && Date.parse(call.at) >= stop.stopAt).length, 0, 'no look at GitHub for the stopped turn');
  await heldStop(f, gh, own, stop, claudeBefore);
  // He writes to it again: that turn's end reviews the head the stopped turn pushed.
  enqueue(f.root, 'Go on.', { continuationTaskId: String(own.id), priority: 0, typed: true });
  await until(() => readPulls(f.repo, own.id).pulls[URL].reviews.critic?.head === 'c'.repeat(40), 'the next turn to have the new head reviewed', 60000);
});

test('a review the bots were running when the owner stopped the session ends with his stop, and wakes nothing', { timeout: 120000 }, async t => {
  const { f, gh, own } = await watchedPull(t);
  const hold = path.join(f.parent, 'hold-diff');
  // The lead asked @critic for a review of the new head while it worked: GitHub is slow to give the diff.
  const stop = await stoppedTurn(t, f, gh, own, async () => {
    fs.writeFileSync(hold, ''); gh.set({ hold });
    await runner.reviewPullsAsked(f.repo, own.id, { pulls: [readPulls(f.repo, own.id).pulls[URL]], bots: ['critic'] });
    await until(() => gh.calls().some(call => call.args[1] === 'diff'), 'the asked review to wait on the diff');
  });
  const claudeBefore = f.inputs('claude').length;
  await until(() => runner.pullSweepsRunning() === 0, 'his stop to end the review', 10000);
  fs.rmSync(hold, { force: true });
  await heldStop(f, gh, own, stop, claudeBefore);
});
