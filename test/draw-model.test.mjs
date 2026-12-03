import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { project, git } from './helpers.mjs';
import { repository } from '../lib/git.mjs';
import { conversationEntries, oneLook, projectSnapshot, viewTask } from '../lib/projects.mjs';
import { readTask, saveTask, taskDir, taskPlace } from '../lib/state.mjs';
import { lastActivity } from '../lib/kanban.mjs';
import { personalDirectory } from '../lib/usage.mjs';
import { jobsDir, sessionJobsNow, stopsFile } from '../lib/jobs.mjs';
import { pullsFile } from '../lib/pull-reviews.mjs';
import { keepGoingFile } from '../lib/keep-going.mjs';
import { saveAside } from '../lib/message-aside.mjs';
import { recordShell } from '../lib/shell.mjs';
import { recordReply } from '../lib/waiting-replies.mjs';
import { KEEP_GOING_TEXT } from '../lib/elu-sent.mjs';
import { CAP_CARRY_TEXT } from '../lib/turn-limits.mjs';

// The window drew a long session by reading it again on every tick: the project's snapshot two
// or three times a draw, and the session's whole chat (thousands of messages, hundreds of run
// logs, the files beside the record) once more. A draw now reads each project once, and the
// chat of a record the views share only once something it is made from changed. What it shows
// is what it showed: the chat read from a copy nobody shares, which is read whole every time.

function start(t) {
  const p = project(t), values = { XDG_CONFIG_HOME: path.join(p.parent, 'personal'), XDG_DATA_HOME: path.join(p.parent, 'data') };
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  Object.assign(process.env, values);
  t.after(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  return { ...p, repo: repository(p.root) };
}
// A session as one that ran for weeks leaves it: every kind of message the chat shows, two of
// them at the same time, one with no time, runs of the model with their logs and of its bots,
// and the files kept beside the record.
function longSession(repo, id, { messages = 4000, runs = 3000 } = {}) {
  const base = git(repo.root, ['rev-parse', 'HEAD']), place = taskPlace(repo, id), dir = taskDir(repo, id), from = Date.now() - 30 * 86400000;
  const at = n => new Date(from + n * 60000).toISOString();
  fs.mkdirSync(dir, { recursive: true });
  const rows = [];
  for (let n = 0; n < messages; n++) {
    const kind = n % 12;
    rows.push(kind === 0 ? { at: at(n), text: `Look at part ${n} of the report.` }
      : kind === 1 ? { at: at(n), text: `@scout check part ${n}`, to: '@scout' }
      : kind === 2 ? { at: at(n), text: `Part ${n} reads fine.`, bot: 'scout', model: 'claude-opus-5-5', effort: 'high' }
      : kind === 3 ? { at: at(n), text: `Working on part ${n}.`, whileWorking: true, lead: true, from: 'Opus 5.5', model: 'claude-opus-5-5' }
      : kind === 4 ? { at: at(n), text: n % 24 === 4 ? KEEP_GOING_TEXT : CAP_CARRY_TEXT }
      : kind === 5 ? { at: at(n), text: 'Moved to another account.', line: true, from: 'ELU', move: { to: 'one', from: 'two', why: 'weekly' } }
      : kind === 6 ? { at: at(n), text: `Update ${n}: tests pass.`, update: true, from: '@ana' }
      : kind === 7 ? { at: at(n), text: `Also part ${n}.`, during: true, sentAt: at(n), answeredAt: at(n + 1) }
      : kind === 8 ? { at: at(n), text: `Ana asked: part ${n}`, from: 'ana', peer: 'p'.repeat(64), words: `Can you look at part ${n}?` }
      : kind === 9 ? { at: at(n - 1), text: `Same minute as the one before: ${n}.` }
      : kind === 10 ? { at: at(n), text: `Standup ${n}`, standup: true, line: true, from: '@ana asks' }
      : n === 11 ? { text: 'A row from before rows had a time.' } : { at: at(n), text: `Part ${n} is done.`, bot: 'scout', failed: true });
  }
  const list = [];
  for (let n = 0; n < runs; n++) {
    const lead = n % 7 === 0, logFile = path.join(dir, `${lead ? 'lead' : 'bot-scout'}-${n}.log`), ran = at(Math.floor(n * messages / runs));
    if (lead) fs.writeFileSync(logFile, `${JSON.stringify({ type: 'system', subtype: 'init', model: 'claude-opus-5-5' })}\n${JSON.stringify({ type: 'result', structured_output: { summary: `Reply of run ${n}.` } })}\n`);
    list.push({ role: lead ? 'lead' : 'bot:scout', vendor: 'claude', logFile, code: 0, session: `s-${n}`, startedAt: ran, at: ran, ...(lead ? { model: 'claude-opus-5-5' } : {}), ...(n % 50 === 1 ? { standup: true } : {}) });
  }
  saveTask(repo, { id, goal: 'Tidy the report module', state: 'answered', worktree: place.worktree, branch: place.branch, base, createdAt: at(-1), runs: list, reviews: [], messages: rows, sessions: {}, activeRole: null, activeLog: null,
    reply: { outcome: 'done', summary: 'The report module is tidy.' }, loop: [{ at: at(10), text: 'Fixed 2', loop: true }], agentChanges: [{ at: at(20), text: 'Moved to Opus 5.5.' }], decisionChanges: [{ at: at(30), text: 'Keep the old name.', by: 'orchestrator' }] });
  fs.writeFileSync(pullsFile(repo, id), JSON.stringify({ version: 1, pulls: {}, rows: Array.from({ length: 60 }, (_, n) => n % 2 ? { at: at(n * 50), text: `PR #${n} looks right.`, bot: 'scout', pull: { number: n } } : { at: at(n * 50), text: `ELU asked for a review of PR #${n}.` }), runs: [], midTurn: null }));
  for (let n = 0; n < 30; n++) saveAside(repo, id, { request: `aside-${n}`, message: `Quick question ${n}?`, bot: null, askedAt: at(n * 100), at: at(n * 100 + 1), runs: [], text: `Answer ${n}.`, who: 'Opus 5.5', kind: 'question', shown: true, ...(n < 25 ? { folded: true } : {}) });
  for (let n = 0; n < 20; n++) recordShell(repo, id, { at: at(n * 150), command: `echo ${n}`, cwd: repo.root, output: `${n}`, code: 0 });
  for (let n = 0; n < 10; n++) recordReply(repo, id, { text: `Not now ${n}.`, who: 'ana on @box', about: `part ${n}` });
  fs.mkdirSync(jobsDir(repo, id), { recursive: true });
  fs.writeFileSync(stopsFile(jobsDir(repo, id)), JSON.stringify([{ at: at(messages - 5), by: 'stop', names: ['night-run'] }]));
  fs.writeFileSync(keepGoingFile(repo, id), JSON.stringify({ stopped: { at: at(messages + 10) } }));
  return { at };
}
// The chat as it is read from a copy of the record nobody shares: read whole, every time.
const whole = (repo, task, options) => conversationEntries(repo, JSON.parse(JSON.stringify(task)), options);
const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const timed = read => { const started = performance.now(); read(); return performance.now() - started; };

test('a long session\'s chat is read once while nothing it is made from changes, and reads as it does when read whole', { timeout: 120000 }, t => {
  const p = start(t), id = '7', { at } = longSession(p.repo, id), view = () => viewTask(p.repo, id);
  const same = said => {
    const kept = conversationEntries(p.repo, view(), { all: true }), read = whole(p.repo, view(), { all: true });
    assert.deepEqual(kept, read, said);
    assert.deepEqual(conversationEntries(p.repo, view()), read.slice(-80), `${said}: the newest 80`);
    return kept;
  };
  const first = same('as it is first read');
  assert.ok(first.length > 4000 && first.some(entry => entry.beside) && first.some(entry => entry.shell) && first.some(entry => entry.reply) && first.some(entry => entry.review) && first.some(entry => entry.lead && /^Reply of run/.test(entry.text)), 'every kind of entry is there');
  // Read again with nothing changed: the same entries, frozen, since every draw shares them;
  // the list itself is the caller's own.
  const again = same('read again');
  assert.equal(again[0], first[0]); assert.ok(Object.isFrozen(again.at(-1))); assert.notEqual(again, first);
  again.push({ text: 'the caller\'s own' }); assert.equal(conversationEntries(p.repo, view(), { all: true }).length, first.length);
  // Each thing the chat is made from, changed: the chat follows it.
  recordShell(p.repo, id, { at: at(5000), command: 'make', cwd: p.repo.root, output: 'done', code: 0 }); same('after a command of the owner\'s');
  recordReply(p.repo, id, { text: 'Later.', who: 'ana on @box', about: 'part 1' }); same('after an answer to another computer');
  const pulls = JSON.parse(fs.readFileSync(pullsFile(p.repo, id), 'utf8')); pulls.rows.push({ at: at(5001), text: 'PR #99 looks right.', bot: 'scout' }); fs.writeFileSync(pullsFile(p.repo, id), JSON.stringify(pulls)); same('after a review');
  saveAside(p.repo, id, { request: 'aside-new', message: 'One more?', bot: null, askedAt: at(5002), at: at(5003), runs: [], text: 'Yes.', who: 'Opus 5.5', kind: 'question', shown: true }); same('after a new answer beside the turn');
  saveAside(p.repo, id, { request: 'aside-29', message: 'Quick question 29?', bot: null, askedAt: at(2900), at: at(2901), runs: [], text: 'Answer 29.', who: 'Opus 5.5', kind: 'question', shown: true, folded: true }); same('after an answer was taken into the record');
  fs.writeFileSync(keepGoingFile(p.repo, id), JSON.stringify({})); same('after the keep going stop ended');
  fs.writeFileSync(stopsFile(jobsDir(p.repo, id)), JSON.stringify([])); same('after the stopped jobs were cleared');
  const record = JSON.parse(fs.readFileSync(path.join(taskDir(p.repo, id), 'task.json'), 'utf8'));
  record.messages.push({ at: at(5004), text: 'And the totals.' }); saveTask(p.repo, record); same('after a new message in the record');
  // A turn at work that writes to the log of a run of the record: the chat reads that log as it grows.
  const log = readTask(p.repo, id).runs.find(run => run.role === 'lead').logFile;
  Object.assign(record, { state: 'running', activeRole: 'lead', activeLog: log }); saveTask(p.repo, record); same('as a turn starts');
  fs.appendFileSync(log, `${JSON.stringify({ type: 'result', structured_output: { summary: 'Written while the turn works.' } })}\n`);
  assert.ok(same('as that log grows').some(entry => entry.text === 'Written while the turn works.'));
});

test('one draw reads each project once, and a session with jobs is its record there: its chat and its last activity are kept with it', { timeout: 120000 }, t => {
  const p = start(t), id = '3';
  longSession(p.repo, id, { messages: 600, runs: 300 });
  // A job of the session that ended and waits to be told: the session in the snapshot is a copy with it.
  const dir = jobsDir(p.repo, id), pointers = path.join(personalDirectory(), 'jobs');
  fs.mkdirSync(path.join(dir, 'night-run'), { recursive: true }); fs.mkdirSync(pointers, { recursive: true });
  fs.writeFileSync(path.join(dir, 'night-run', 'job.json'), JSON.stringify({ name: 'night-run', line: 'npm run gates', startedAt: new Date(Date.now() - 60000).toISOString(), ended: { at: new Date().toISOString(), code: 0 } }));
  fs.writeFileSync(path.join(pointers, `${'a'.repeat(40)}.json`), JSON.stringify({ root: p.repo.root, dir, name: 'night-run', taskId: id }));
  assert.equal(sessionJobsNow(p.repo.root, id, { fresh: true }).length, 1);
  const [one, two] = oneLook(() => [projectSnapshot(p.repo), projectSnapshot(p.repo)]);
  assert.equal(one, two, 'a draw reads the project once');
  assert.notEqual(projectSnapshot(p.repo), projectSnapshot(p.repo), 'the next draw reads it again');
  const copy = one.tasks.find(task => task.id === id), record = viewTask(p.repo, id);
  assert.equal(copy.jobs.length, 1); assert.notEqual(copy, record); assert.equal(Object.isFrozen(copy), false);
  const said = conversationEntries(p.repo, copy, { all: true });
  assert.deepEqual(said, whole(p.repo, record, { all: true }));
  assert.equal(said[0], conversationEntries(p.repo, record, { all: true })[0], 'the copy\'s chat is its record\'s');
  // A copy that holds something of its own is read whole.
  const changed = { ...copy, goal: 'Something else' };
  assert.notEqual(conversationEntries(p.repo, changed, { all: true })[0], said[0]);
  assert.equal(lastActivity(copy), lastActivity(JSON.parse(JSON.stringify(record))));
  assert.equal(lastActivity(record), lastActivity(copy));
});

test('the second draw of an unchanged long session reads its chat at a fraction of what reading it whole takes', { timeout: 120000 }, t => {
  const p = start(t), id = '9';
  longSession(p.repo, id);
  const record = viewTask(p.repo, id);
  conversationEntries(p.repo, record, { all: true });
  const copies = Array.from({ length: 3 }, () => JSON.parse(JSON.stringify(record)));
  const read = median(copies.map(copy => timed(() => conversationEntries(p.repo, copy, { all: true }))));
  const kept = median(Array.from({ length: 5 }, () => timed(() => oneLook(() => { projectSnapshot(p.repo); conversationEntries(p.repo, viewTask(p.repo, id), { all: true }); conversationEntries(p.repo, viewTask(p.repo, id)); }))));
  const chat = median(Array.from({ length: 5 }, () => timed(() => conversationEntries(p.repo, viewTask(p.repo, id), { all: true }))));
  t.diagnostic(`whole ${read.toFixed(1)} ms, kept ${chat.toFixed(2)} ms, a draw's snapshot and chat ${kept.toFixed(1)} ms`);
  assert.ok(chat * 5 < read, `the kept chat took ${chat.toFixed(2)} ms against ${read.toFixed(1)} ms read whole`);
});
