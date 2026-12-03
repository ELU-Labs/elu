import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { project, fakeClis, config, approveProjectFiles } from './helpers.mjs';
import { repository } from '../lib/git.mjs';
import { registerProject } from '../lib/projects.mjs';
import { pendingRequests } from '../lib/workspace.mjs';
import { Conductor, enqueue } from '../lib/conductor.mjs';
import { ADAPTERS } from '../lib/adapters/index.mjs';
import { atomic, personalDirectory } from '../lib/util.mjs';
import { readTask } from '../lib/state.mjs';

// A turn that reads messages only between turns ends once one has waited for it (Conductor
// yieldTurn). One that had already given its answer, and whose vendor had not exited yet, was
// cut short of nothing: up to 0.1.65 its chat and its request still said "ELU ended this turn".
after(() => { setTimeout(() => process.exit(0), 5000).unref(); });
async function until(check, message, timeout = 30000) {
  const started = Date.now();
  while (!check()) { if (Date.now() - started > timeout) throw new Error(`Timed out waiting for ${message}`); await new Promise(resolve => setTimeout(resolve, 20)); }
}
const request = (root, id) => pendingRequests(root).find(row => row.id === id);

test('a turn that reads messages only between turns and had given its answer before ELU ended it for a waiting message finished: nothing says ELU ended it', { timeout: 90000 }, async t => {
  const p = project(t), fake = fakeClis(p.parent, { mode: 'answer' });
  const previous = { PATH: process.env.PATH, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  Object.assign(process.env, fake.env);
  t.after(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  const repo = repository(p.root); registerProject(repo);
  config(p.root, value => { value.roles.lead.vendor = 'agy'; return value; }); approveProjectFiles(p.root);
  // Antigravity with no relay reads no message while it works. It prints its answer after 1.5 s,
  // then stays 20 s more before it exits, as a vendor that waits on something it left running.
  const bin = path.join(fake.dir, 'agy'), real = path.join(fake.dir, 'agy-real'), fakeFile = path.join(fake.dir, 'fake.json');
  fs.renameSync(bin, real);
  fs.writeFileSync(bin, `#!/bin/sh\n"${real}" "$@"\ncode=$?\ncase " $* " in *" --json-schema "*) sleep 20;; esac\nexit $code\n`, { mode: 0o755 });
  fs.writeFileSync(fakeFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(fakeFile, 'utf8')), agy: { pace: 1500 } }));
  atomic(path.join(personalDirectory(), 'conformance', 'agy.json'), { v: 1, bin, version: '1.5.4', steps: Object.fromEntries(ADAPTERS.agy.conformance.map(step => [step.id, step.id === 'relay' ? 'fail' : 'pass'])), relay: false, at: new Date().toISOString() });
  const conductor = new Conductor({ tickMs: 20, stallMs: 120000, heldMs: 5000 }).start(); t.after(() => conductor.stop());
  const first = enqueue(p.root, 'Reply with the summary "slow".');
  await until(() => request(p.root, first.id)?.state === 'running' && request(p.root, first.id).taskId, 'the first turn', 20000);
  const id = request(p.root, first.id).taskId;
  await until(() => readTask(repo, id).activeDeaf === true, 'the turn says it reads no message while it works');
  const NOTE = 'ELU: a job of this session ended. (ELU sent this, not the owner.)\nJob soak-wait ended with exit code 0 after 2m.';
  const next = enqueue(p.root, NOTE, { continuationTaskId: id, byElu: true });
  await until(() => request(p.root, first.id)?.state === 'done', 'the first turn to end', 40000);
  const ended = request(p.root, first.id), task = readTask(repo, id);
  // ELU ended the process for the note, after the answer was in.
  assert.ok(Date.parse(ended.finishedAt) - Date.parse(ended.startedAt) < 20000, 'ended before its vendor exited');
  assert.equal(task.result?.summary, 'slow', 'its answer is kept'); assert.equal(task.error ?? null, null);
  assert.ok(task.runs.some(run => run.role === 'lead' && run.code === 0), 'a lead run that answered');
  assert.equal(ended.reason, 'Finished.');
  assert.deepEqual(task.messages.filter(row => row.from === 'ELU' && row.line && /^ELU ended this turn:/.test(row.text)).map(row => row.text), [], 'the chat says nothing of it');
  // The note starts the next turn, as any waiting message does.
  await until(() => request(p.root, next.id)?.state === 'done', 'the note to run', 60000);
  assert.equal(String(request(p.root, next.id).taskId), String(id));
});
