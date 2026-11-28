import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { project, git, temp } from './helpers.mjs';
import { repository, currentBranch, git as runGit } from '../lib/git.mjs';
import { activity, projectSnapshot, dashboardSnapshot, registerProject } from '../lib/projects.mjs';
import { saveTask } from '../lib/state.mjs';

// Records every Git process the code starts, then runs the real Git.
function countGit(t) {
  const dir = temp(t), log = path.join(dir, 'git-calls'), real = runGit(dir, ['--exec-path']).stdout.trim();
  const bin = path.join(dir, 'bin'); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\necho "$*" >> "${log}"\nexec "${path.join(real, 'git')}" "$@"\n`, { mode: 0o755 });
  const previous = { PATH: process.env.PATH, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`; process.env.XDG_CONFIG_HOME = path.join(dir, 'personal');
  t.after(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  return () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).length : 0;
}
function conversation(repo, id, text) {
  const dir = path.join(repo.state, 'tasks', String(id)); fs.mkdirSync(dir, { recursive: true });
  const logFile = path.join(dir, 'lead-1.log'), at = new Date(Date.now() - 1000).toISOString();
  fs.writeFileSync(logFile, `${JSON.stringify({ type: 'result', structured_output: { summary: text } })}\n`);
  const task = { id: String(id), kind: 'conversation', base: null, branch: null, worktree: repo.root, goal: 'question', state: 'answered', activeRole: null, createdAt: at, runs: [{ role: 'lead', vendor: 'claude', logFile, code: 0, at, costUsd: 0.01 }], sessions: {}, reviews: [], responses: [], messages: [] };
  saveTask(repo, task); return { task, logFile };
}

test('redraws read saved state without starting Git again', t => {
  const calls = countGit(t), p = project(t), repo = repository(p.root);
  conversation(repo, 1, 'First reply'); registerProject(repo);
  dashboardSnapshot(); projectSnapshot(repo);
  const before = calls();
  for (let index = 0; index < 5; index++) { dashboardSnapshot(); projectSnapshot(repo); }
  assert.equal(calls() - before, 0);
  assert.equal(dashboardSnapshot().projects[0].branch, 'main');
});

test('cached views show task and log changes as soon as files change', t => {
  countGit(t); const p = project(t), repo = repository(p.root);
  const { task, logFile } = conversation(repo, 1, 'First reply');
  const first = projectSnapshot(repo);
  assert.equal(first.tasks[0].state, 'answered');
  assert.match(first.activity.at(-1).text, /First reply/);
  assert.throws(() => { first.tasks[0].state = 'changed'; }, TypeError);
  saveTask(repo, { ...task, state: 'needs_input' });
  fs.appendFileSync(logFile, `${JSON.stringify({ type: 'result', structured_output: { summary: 'Second reply' } })}\n`);
  const second = projectSnapshot(repo);
  assert.equal(second.tasks[0].state, 'needs_input');
  assert.match(second.activity.at(-1).text, /Second reply/);
  conversation(repo, 2, 'Another chat');
  assert.deepEqual(projectSnapshot(repo).tasks.map(row => row.id), ['1', '2']);
});

test('the newest activity across many logs keeps time order', t => {
  countGit(t); const p = project(t), repo = repository(p.root);
  for (let id = 1; id <= 3; id++) {
    const { task, logFile } = conversation(repo, id, `reply ${id}`);
    fs.writeFileSync(logFile, Array.from({ length: 80 }, (_, row) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: `task ${id} row ${row}` }] } })).join('\n') + '\n');
    saveTask(repo, { ...task, runs: [{ ...task.runs[0], at: new Date(Date.UTC(2026, 0, 1, 0, 4 - id)).toISOString() }] });
  }
  const rows = projectSnapshot(repo).activity.map(row => row.text);
  assert.equal(rows.length, 100);
  assert.match(rows[0], /task 2 row 60/); assert.match(rows.at(-1), /task 1 row 79/);
});

test('the branch read from HEAD matches Git for checkouts, worktrees and detached heads', t => {
  const p = project(t), linked = path.join(p.parent, 'linked');
  git(p.root, ['worktree', 'add', '-b', 'feature/view', linked]);
  assert.equal(currentBranch(p.root), 'main');
  assert.equal(currentBranch(linked), 'feature/view');
  git(linked, ['checkout', '--detach']);
  assert.equal(currentBranch(linked), git(linked, ['branch', '--show-current']));
  assert.equal(currentBranch(linked), '');
});

// 2026-11-28: the app and the peer daemon of a computer with one long session (3,518 runs)
// each spent a core: the newest activity looked up each log's run among all the runs (millions
// of comparisons) and checked every log, on every draw (350 ms) and every look (2 s).
test("the newest activity of a session with thousands of runs looks at each run a few times and reads only the logs it shows", t => {
  countGit(t); const p = project(t), repo = repository(p.root);
  const { task } = conversation(repo, 1, 'First reply'), dir = path.dirname(task.runs[0].logFile), count = 2000;
  const runs = Array.from({ length: count }, (_, n) => {
    const logFile = path.join(dir, `bot-${n}.log`);
    fs.writeFileSync(logFile, `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: `run ${n}` }] } })}\n`);
    return { role: n % 2 ? 'bot:reviewer' : 'lead', vendor: 'claude', logFile, code: 0, at: new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString() };
  });
  // The first run that names a log is its run, as before: a second one naming it changes nothing.
  runs.push({ ...runs[count - 1], role: 'bot:other', at: runs[count - 1].at });
  let reads = 0;
  const counted = new Proxy(runs, { get(target, key, receiver) { if (typeof key === 'string' && /^\d+$/.test(key)) reads++; return Reflect.get(target, key, receiver); } });
  const touched = new Set(), real = fs.lstatSync, realOpen = fs.openSync;
  const note = file => { const name = path.basename(String(file)); if (/^bot-[0-9]+\.log$/.test(name)) touched.add(name); };
  t.mock.method(fs, 'lstatSync', function (file, ...rest) { note(file); return real.call(this, file, ...rest); });
  t.mock.method(fs, 'openSync', function (file, ...rest) { note(file); return realOpen.call(this, file, ...rest); });
  const rows = activity(repo, [{ ...task, runs: counted }], 100);
  assert.equal(rows.length, 100);
  assert.ok(touched.size <= 100, `only the logs of the rows shown are read (${touched.size} of ${count})`);
  assert.ok(touched.has('bot-1999.log') && touched.has('bot-1900.log') && !touched.has('bot-1899.log'));
  assert.equal(rows.at(-1).text, '@reviewer: run 1999', 'the newest log, under its first run');
  assert.equal(rows.at(-2).text, 'model: run 1998');
  assert.ok(reads < 10 * runs.length, `each run is looked at a few times, not once per log (${reads} reads of ${runs.length} runs)`);
});

// 2026-11-28: the same app spent much of what was left on finding each session's files from
// the root again (every folder on the way checked for a link), five times a session, on every draw.
test('a redraw of a project with many sessions checks a few paths for each, not every folder from the root for each of its files', t => {
  countGit(t); const p = project(t), repo = repository(p.root), count = 40;
  for (let id = 1; id <= count; id++) conversation(repo, id, `reply ${id}`);
  projectSnapshot(repo);
  let checks = 0; const real = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', function (...args) { checks++; return real.apply(this, args); });
  const shown = projectSnapshot(repo);
  assert.equal(shown.tasks.length, count);
  assert.ok(checks < 20 * count, `${checks} checks for ${count} sessions`);
  // A session's name, saved beside its record, still shows at the next draw.
  fs.writeFileSync(path.join(repo.state, 'tasks', '7', 'name.json'), JSON.stringify({ owner: 'Renamed chat' }));
  assert.equal(projectSnapshot(repo).tasks.find(task => task.id === '7').title, 'Renamed chat');
});
