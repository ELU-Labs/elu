import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { project, fakeClis, autoApprove } from './helpers.mjs';
import { ProjectController, registerProject } from '../lib/projects.mjs';
import { Conductor, enqueue } from '../lib/conductor.mjs';
import { pendingRequests, projectFolder } from '../lib/workspace.mjs';
import { readTask, saveTask } from '../lib/state.mjs';
import { personalDirectory } from '../lib/util.mjs';
import * as runner from '../lib/runner.mjs';

// What a running turn costs while nothing changes. Up to 0.1.65 each turn read the folder of
// approvals and the project's request file four times a second, and the conductor read the
// whole session record, and reloaded the project's config, at every tick for each message
// that waited on a turn that does not answer it beside (2026-12: a 1.5 MB record, twice a second).
function environment(t, values) {
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]])); Object.assign(process.env, values);
  t.after(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
}
function setup(t, fake = { mode: 'normal' }) {
  const p = project(t), clis = fakeClis(p.parent, fake);
  environment(t, { ...clis.env, HOME: p.parent, ELU_NO_UPDATE_CHECK: '1', GIT_AUTHOR_NAME: 'Test Owner', GIT_AUTHOR_EMAIL: 'owner@example.invalid', GIT_COMMITTER_NAME: 'Test Owner', GIT_COMMITTER_EMAIL: 'owner@example.invalid' });
  const controller = autoApprove(new ProjectController(projectFolder(p.root))); registerProject(controller.repo);
  return { ...p, controller, repo: controller.repo };
}
// Counts the reads of files and folders that match, from now until the test ends.
function counted(t, match) {
  const reads = [], file = fs.readFileSync, folder = fs.readdirSync;
  fs.readFileSync = function (name, ...rest) { if (match(String(name))) reads.push(String(name)); return file.call(this, name, ...rest); };
  fs.readdirSync = function (name, ...rest) { if (match(String(name))) reads.push(String(name)); return folder.call(this, name, ...rest); };
  t.after(() => { fs.readFileSync = file; fs.readdirSync = folder; });
  return { since: () => { const from = reads.length; return () => reads.slice(from); } };
}
const until = async (check, what, timeout = 30000) => { const started = Date.now(); while (!check()) { if (Date.now() - started > timeout) throw new Error(`Timed out waiting for ${what}`); await new Promise(resolve => setTimeout(resolve, 20)); } };

test('a turn that runs one long silent command reads the approvals and the request file only when they change, not four times a second', { timeout: 60000 }, async t => {
  const f = setup(t, { mode: 'command', commandMs: 6000 });
  const approvals = path.join(personalDirectory(), 'approvals'); fs.mkdirSync(approvals, { recursive: true, mode: 0o700 });
  // A message for another session, so the project's request file is there to read.
  enqueue(f.root, 'For another session', { continuationTaskId: '999', typed: true });
  const requests = pendingRequests(f.root).length;
  const watch = counted(t, name => name === approvals || /[\\/]requests[\\/][0-9a-f]+(\.beside)?\.json$/.test(name));
  // Approve for me: the turn's questions go through ELU's approvals (a turn of a read-only session asks none).
  const run = f.controller.ask('Run the long check', null, { permissions: 'auto' });
  await until(() => { try { const task = readTask(f.repo, '1'); return task.state === 'running' && task.activeInbox === true; } catch { return false; } }, 'the turn to take messages');
  await new Promise(resolve => setTimeout(resolve, 500));
  const window = watch.since();
  await new Promise(resolve => setTimeout(resolve, 3000));
  const seen = window(), folder = seen.filter(name => name === approvals).length, file = seen.length - folder;
  t.diagnostic(`in 3 s: the approvals folder read ${folder} times, the request file ${file}`);
  assert.equal(readTask(f.repo, '1').state, 'running', 'the command still runs');
  // Up to 0.1.65: 12 of each in 3 s. Now the folder about once a second, and the file every 2 s.
  assert.ok(folder <= 5, `the approvals folder was read ${folder} times in 3 s`);
  assert.ok(file <= 3, `the request file was read ${file} times in 3 s`);
  const task = await run.finished;
  assert.equal(task.error ?? null, null);
  assert.equal(pendingRequests(f.root).length, requests);
});

test('a message that waits on a running turn which does not answer it beside is read once, not at every tick: the record again only when it changed, the config never', async t => {
  const f = setup(t);
  const own = runner.createConversation(f.repo, f.controller.draftConfig, 'Tidy the coupon module', { permissions: 'auto' });
  const log = path.join(f.parent, 'turn.log'); fs.writeFileSync(log, 'started\n');
  // The lead's turn takes messages while it works (activeInbox): a question to a bot waits for it to end.
  saveTask(f.repo, { ...readTask(f.repo, own.id), state: 'running', activeRole: 'lead', activeLog: log, activeInbox: true });
  const asked = enqueue(f.root, '@reviewer is normalize safe?', { continuationTaskId: String(own.id), typed: true, bot: 'reviewer' });
  const conductor = new Conductor({ tickMs: 20 });
  const record = path.join(f.repo.state, 'tasks', String(own.id), 'task.json');
  const watch = counted(t, name => name === record), reload = ProjectController.prototype.reloadConfig; let reloads = 0;
  ProjectController.prototype.reloadConfig = function (...rest) { reloads++; return reload.apply(this, rest); }; t.after(() => { ProjectController.prototype.reloadConfig = reload; });
  const tick = () => conductor.answerBeside(f.repo, pendingRequests(f.root).find(row => row.id === asked.id));
  tick();
  const reads = watch.since(), before = reloads;
  for (let n = 0; n < 20; n++) tick();
  t.diagnostic(`twenty ticks: ${reads().length} reads of the record, ${reloads - before} reloads of the config`);
  assert.deepEqual([reads().length, reloads - before], [0, 0], 'twenty ticks read nothing');
  // The record changed: it is read once more, and the message still waits for the turn.
  saveTask(f.repo, { ...readTask(f.repo, own.id), activeSince: new Date().toISOString() });
  const again = watch.since();
  for (let n = 0; n < 20; n++) tick();
  assert.equal(again().length, 1);
  assert.equal(pendingRequests(f.root).find(row => row.id === asked.id).aside, undefined, 'not answered beside the turn');
  assert.equal(conductor.runs.size, 0);
});
