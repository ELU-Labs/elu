import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { project, fakeClis } from './helpers.mjs';
import { Conductor, enqueue } from '../lib/conductor.mjs';
import { conversationEntries, registerProject } from '../lib/projects.mjs';
import { pendingRequests } from '../lib/workspace.mjs';
import { repository } from '../lib/git.mjs';
import { readTask } from '../lib/state.mjs';

// The chat read each lead run's reply from the last 64,000 bytes of its log, and only the newest
// run fell back to the session's own reply. An older turn whose reply began further back than
// that (one result line longer than it, or a Codex turn's rows written after its reply) showed
// no answer at all, in the chat and in every other reader of the conversation.
function setup(t) {
  const p = project(t), fake = fakeClis(p.parent, { mode: 'answer' });
  const previous = { PATH: process.env.PATH, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, XDG_DATA_HOME: process.env.XDG_DATA_HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, HOME: process.env.HOME };
  Object.assign(process.env, fake.env, { HOME: p.parent });
  t.after(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  const repo = repository(p.root); registerProject(repo);
  const conductor = new Conductor({ tickMs: 20 }).start(); t.after(() => conductor.stop());
  return { ...p, repo };
}
async function until(check, message, timeout = 30000) {
  const started = Date.now();
  while (!check()) { if (Date.now() - started > timeout) throw new Error(`Timed out waiting for ${message}`); await new Promise(resolve => setTimeout(resolve, 20)); }
}
const done = (root, id) => pendingRequests(root).find(row => row.id === id)?.state === 'done';
const line = value => `${JSON.stringify(value)}\n`;
// A reply as long as the owner's: 700 lines of about 92 characters, about 66 KB.
const LONG = `OLDREPLY-BEGIN\n${Array.from({ length: 700 }, (_, at) => `${String(at).padStart(3, '0')} the first answer goes on and on about the coupon code and what it does here`).join('\n')}\nOLDREPLY-END`;

test('an older turn\'s reply shows however far back in its log it starts', async t => {
  const p = setup(t);
  const first = enqueue(p.root, 'First question about the coupons', {});
  await until(() => done(p.root, first.id), 'the first turn');
  const id = pendingRequests(p.root).find(row => row.id === first.id).taskId;
  const second = enqueue(p.root, 'Second question', { continuationTaskId: String(id) });
  await until(() => done(p.root, second.id), 'the second turn');
  const task = readTask(p.repo, id), [older, newer] = task.runs.filter(run => run.role === 'lead');
  assert.ok(older && newer && older.logFile !== newer.logFile, 'two lead runs, each with its own log');
  const replies = () => conversationEntries(p.repo, readTask(p.repo, id), { all: true }).filter(entry => entry.lead).map(entry => entry.text);
  // Claude Code: the result line repeats the reply in result and structured_output, so one turn's line is over 64 KB.
  const result = { type: 'result', subtype: 'success', result: JSON.stringify({ outcome: 'done', summary: LONG }), structured_output: { outcome: 'done', summary: LONG } };
  fs.writeFileSync(older.logFile, line({ type: 'system', subtype: 'init', model: 'claude-opus-4-1' }) + line(result));
  assert.ok(fs.statSync(older.logFile).size > 64000);
  assert.ok(replies().includes(LONG), 'a result line longer than the end that was read');
  assert.equal(replies().length, 2, 'and the newer reply is still there once');
  // Codex: the reply, then more than 64 KB of rows written after it.
  const lifecycle = Array.from({ length: 900 }, (_, at) => line({ type: 'command_lifecycle', command_uuid: `c-${at}`, state: 'completed', at: new Date().toISOString() })).join('');
  fs.writeFileSync(older.logFile, line({ type: 'thread.started', thread_id: 't' }) + line({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify({ outcome: 'done', summary: 'CODEX-REPLY' }) } }) + line({ type: 'turn.completed' }) + lifecycle);
  assert.ok(fs.statSync(older.logFile).size > 64000);
  assert.ok(replies().includes('CODEX-REPLY'), 'rows after the reply');
  // More than a megabyte after it: the whole log is read.
  fs.appendFileSync(older.logFile, lifecycle.repeat(20));
  assert.ok(fs.statSync(older.logFile).size > 1024000);
  assert.ok(replies().includes('CODEX-REPLY'), 'over a megabyte of rows after the reply');
  // A run that said nothing still shows none, and the rest stay.
  fs.writeFileSync(older.logFile, lifecycle.repeat(2));
  assert.deepEqual(replies().filter(text => text === 'CODEX-REPLY' || text === LONG), []);
  assert.equal(replies().length, 1);
});
