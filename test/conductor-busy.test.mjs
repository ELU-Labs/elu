import test from 'node:test';
import assert from 'node:assert/strict';
import { project, fakeClis } from './helpers.mjs';
import { repository } from '../lib/git.mjs';
import { registerProject } from '../lib/projects.mjs';
import { lock, readTask } from '../lib/state.mjs';
import { pendingRequests } from '../lib/workspace.mjs';
import { sessionTasks } from '../lib/plan.mjs';
import { Conductor, enqueue } from '../lib/conductor.mjs';

// A message whose turn finds its session's lock held a moment (a window's check or publish on
// that session, a setting saved) was marked blocked with the lock's line, or done with nothing in
// the chat when its text was there already, and a yes approved the waiting Task but never started
// its work. It waits as "This session is busy." and goes when the session is free.
function setup(t, mode) {
  const p = project(t), fake = fakeClis(p.parent, { mode });
  const previous = { PATH: process.env.PATH, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  Object.assign(process.env, fake.env);
  t.after(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  const repo = repository(p.root); registerProject(repo);
  const conductor = new Conductor({ tickMs: 20 }).start(); t.after(() => conductor.stop());
  return { ...p, repo };
}
async function until(check, message, timeout = 30000) {
  const started = Date.now();
  while (!check()) { if (Date.now() - started > timeout) throw new Error(`Timed out waiting for ${message}`); await new Promise(resolve => setTimeout(resolve, 20)); }
}
const request = (root, id) => pendingRequests(root).find(row => row.id === id);
// Sends text to the session while its lock is held, sees it wait as busy, then frees the session.
async function whileHeld(p, id, text) {
  const release = lock(p.repo, `task-${id}`);
  let sent;
  try {
    sent = enqueue(p.root, text, { continuationTaskId: id });
    await until(() => request(p.root, sent.id)?.reason === 'This session is busy.' || ['done', 'blocked'].includes(request(p.root, sent.id)?.state), 'the message to find the session busy');
    const row = request(p.root, sent.id);
    assert.deepEqual([row.state, row.reason], ['queued', 'This session is busy.'], JSON.stringify(row));
  } finally { release(); }
  await until(() => ['done', 'blocked'].includes(request(p.root, sent.id)?.state), 'the message to run', 60000);
  return request(p.root, sent.id);
}

test('a message sent while its session is held a moment waits as busy and runs once it is free: new text, and text the chat has already', { timeout: 120000 }, async t => {
  const p = setup(t, 'answer');
  const first = enqueue(p.root, 'What does the README say about coupons');
  await until(() => request(p.root, first.id)?.state === 'done', 'the first answer');
  const id = request(p.root, first.id).taskId;
  const fresh = await whileHeld(p, id, 'Please check the README too');
  assert.deepEqual([fresh.state, fresh.reason], ['done', 'Finished.']);
  // The session's first message again: it was dropped with nothing in the chat.
  const again = await whileHeld(p, id, 'What does the README say about coupons');
  assert.deepEqual([again.state, again.reason], ['done', 'Finished.']);
  const task = readTask(p.repo, id);
  assert.deepEqual(task.messages.filter(row => !row.from).map(row => row.text), ['What does the README say about coupons', 'Please check the README too', 'What does the README say about coupons']);
  assert.equal(task.runs.filter(row => row.role === 'lead').length, 3, 'each message had its turn');
});

test('a yes that finds its session held approves the waiting Task and its work starts once the session is free', { timeout: 120000 }, async t => {
  const p = setup(t, 'normal');
  const first = enqueue(p.root, 'Make coupon codes uppercase', { permissions: 'ask' });
  await until(() => request(p.root, first.id)?.state === 'done', 'the Task to be proposed', 60000);
  const id = request(p.root, first.id).taskId;
  assert.equal(sessionTasks(p.repo, id).at(-1)?.state, 'proposed');
  const yes = await whileHeld(p, id, 'yes');
  assert.equal(yes.state, 'done', JSON.stringify(yes));
  assert.ok(['approved', 'done'].includes(sessionTasks(p.repo, id).at(-1).state), sessionTasks(p.repo, id).at(-1).state);
  assert.notEqual(readTask(p.repo, id).kind, 'conversation', 'its work started: the edit ran');
});
