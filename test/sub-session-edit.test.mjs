import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { project, fakeClis } from './helpers.mjs';
import { ProjectController, conversationEntries } from '../lib/projects.mjs';
import { projectFolder } from '../lib/workspace.mjs';
import { readTask, saveTask } from '../lib/state.mjs';
import { approveTask, currentTask } from '../lib/plan.mjs';
import { DECISIONS_HEADING, updateTask } from '../lib/owner-decisions.mjs';
import { sessionsCli, subParent } from '../lib/session-commands.mjs';

// A sub session whose approved Task starts editing stays a sub session of the session that
// started it, and keeps the owner's standing decisions for it and its stopped runs: the edit's
// record is the chat's record, with the edit's fields added.

function environment(t, values) {
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]])); Object.assign(process.env, values);
  t.after(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
}
const inputs = f => fs.readFileSync(path.join(f.parent, 'inputs.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);

test('a sub session that starts its approved edit stays under its session, with the owner\'s decisions for it and its stopped runs', async t => {
  const p = project(t), fake = fakeClis(p.parent, { mode: 'normal' });
  environment(t, { ...fake.env, GIT_AUTHOR_NAME: 'Test Owner', GIT_AUTHOR_EMAIL: 'owner@example.invalid', GIT_COMMITTER_NAME: 'Test Owner', GIT_COMMITTER_EMAIL: 'owner@example.invalid' });
  const controller = new ProjectController(projectFolder(p.root)), repo = controller.repo;
  const lead = await controller.ask('Uppercase coupon codes', null, { permissions: 'ask' }).finished;
  const sub = await controller.ask('Uppercase coupon codes', null, { permissions: 'ask', parent: String(lead.id) }).finished;
  assert.equal(sub.kind, 'conversation'); assert.equal(sub.parent, String(lead.id));
  assert.equal(currentTask(repo, sub.id)?.state, 'proposed');
  // The bot that oversees the sessions gives it a standing decision, and a run of it was stopped.
  updateTask(repo, sub.id, { add: ['Postgres 16.'] }, { by: 'orchestrator' });
  const stop = { role: 'lead', vendor: 'claude', logFile: path.join(p.parent, 'stopped.log'), session: 'stopped-session', startedAt: '2026-12-01T10:00:00.000Z', at: '2026-12-01T10:01:00.000Z', counted: true };
  const chat = readTask(repo, sub.id); chat.stops = [stop]; saveTask(repo, chat);
  const before = readTask(repo, sub.id);
  assert.deepEqual(before.ownerDecisions, ['Postgres 16.']); assert.equal(before.decisionChanges.length, 1);
  // Approved, the edit runs.
  approveTask(repo, sub.id);
  const done = await controller.ask('Approved the Task: Uppercase coupons', sub.id, { approved: true }).finished;
  assert.notEqual(done.kind, 'conversation');
  const after = readTask(repo, sub.id);
  assert.equal(after.parent, String(lead.id), 'still a sub session of the session that started it');
  assert.equal(subParent(after), String(lead.id));
  assert.deepEqual(after.ownerDecisions, ['Postgres 16.']);
  assert.deepEqual(after.decisionChanges, before.decisionChanges);
  assert.ok(after.stops?.some(row => row.logFile === stop.logFile && row.at === stop.at), 'its stopped run still counts');
  // Its chat still shows the change, as his, by the bot.
  assert.ok(conversationEntries(repo, after, { all: true }).some(entry => String(entry.text ?? '').includes('Updated the task: added "Postgres 16."')), 'the chat keeps the line');
  // elu sessions lists it indented under the session that started it.
  const { lines } = await sessionsCli([], { repo });
  const top = lines.findIndex(line => new RegExp(`^ *${lead.id}  `).test(line)), under = lines.findIndex(line => new RegExp(`^ {4,}${sub.id}  `).test(line));
  assert.ok(top > 0 && under === top + 1, lines.join('\n'));
  assert.match(lines[under], new RegExp(`sub session of ${lead.id}`));
  // The editing turn was told the owner's decisions.
  const work = inputs({ parent: p.parent }).find(row => row.input.includes('this turn does its work'))?.input ?? '';
  assert.match(work, /this turn does its work/);
  assert.ok(work.includes(DECISIONS_HEADING), 'the edit turn has the decisions block');
  assert.ok(work.includes('Postgres 16.'));
});
