#!/usr/bin/env node
// A project with one session shaped like the longest real one: a session that ran for eleven
// days with keep going on and two reviewing bots, and was still running. Its record held 4,474
// messages (13.1 MB, most of them bot and model texts kept whole), 4,314 runs (510 of the
// model, 1,966 and 1,838 of the two bots), 78 reviews of about 12 KB each and a 19.7 MB
// task.json, which also held the reviews of 30 pull requests, 8 of the owner's decisions and 5
// changes of them. Beside it: 2,643 job folders, 34 answers given beside a turn (all taken into the
// record), about 1,100 run logs, the side folders of its bots' reviews of pull requests, and a
// project of 157 sessions. scale multiplies everything that grows with the session's history;
// the other sessions of the project stay as they are. One of its model's runs is also kept as a
// stopped turn, as a conductor up to 0.1.66 left a turn it found still working after its run had
// ended by itself (lib/conductor.mjs leftTurn): the peer daemon sent that run again on every look.
//
// Everything is written through ELU's own functions (saveTask, saveAside, proposeTask, ...), so
// a session made here is stored the way the code under test stores one.
//
// From a shell, for a run of the real app on it:
//   XDG_CONFIG_HOME=... XDG_DATA_HOME=... node test/synthetic-session.mjs <folder> [--scale N] [--others N] [--log-bytes N]
// makes <folder>/project, registers it and prints what it made.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { repository } from '../lib/git.mjs';
import { registerProject } from '../lib/projects.mjs';
import { saveTask, taskDir, taskPlace } from '../lib/state.mjs';
import { jobsDir } from '../lib/jobs.mjs';
import { saveAside } from '../lib/message-aside.mjs';
import { OPEN_PULLS_KEPT, PULLS_KEPT, pullsFile } from '../lib/pull-reviews.mjs';
import { CHANGES_KEPT, DECISIONS_MAX } from '../lib/owner-decisions.mjs';
import { keepGoingFile } from '../lib/keep-going.mjs';
import { checkProposal, proposeTask } from '../lib/plan.mjs';
import { KEEP_GOING_TEXT } from '../lib/elu-sent.mjs';
import { CAP_CARRY_TEXT } from '../lib/turn-limits.mjs';

// The real session at 1x, as measured on 2026-12-03.
export const REAL = Object.freeze({ messages: 4474, runs: 4314, leadRuns: 510, advisorRuns: 1966, reviews: 78, jobs: 2643, asides: 34, logs: 1116, pullRows: 380, sessions: 157, pullReviews: 30, ownerDecisions: 8, decisionChanges: 5 });
export const BIG_ID = '113';
export const BIG_GOAL = 'Synthetic long session';
// Its approved Task's title, which the session goes by in the lists.
export const BIG_TITLE = 'Make the report module fast';

// The same words every time: a seeded generator, and slices of one long text cut from it.
function seeded(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const WORDS = ('the report module reads each row of the export once and keeps a running total per account so the summary at the end never walks '
  + 'the rows again tests cover the empty file the file with one row and a file of a million rows the check for negative amounts moved '
  + 'into the parser where the row is first read the reviewer asked whether rounding happens before or after the currency is converted '
  + 'it happens after and a test now says so the build passes on both systems and the change is ready for another look').split(' ');
function corpus(random, size) {
  const parts = []; let length = 0;
  while (length < size) { const word = WORDS[Math.floor(random() * WORDS.length)]; parts.push(word); length += word.length + 1; if (random() < 0.07) { parts.push('.\n'); length += 2; } }
  return parts.join(' ');
}
function texts(seed) {
  const random = seeded(seed), body = corpus(random, 1 << 17);
  // About n characters of text, its own (the number), cut from the long text at a place of its own.
  return (n, size) => { const from = Math.floor(random() * (body.length - size - 1)); return `${n}: ${body.slice(from, from + size)}`; };
}
const uuid = random => [8, 4, 4, 4, 12].map(length => Array.from({ length }, () => Math.floor(random() * 16).toString(16)).join('')).join('-');
const hex = (random, length) => Array.from({ length }, () => Math.floor(random() * 16).toString(16)).join('');

// A run log the chat and the activity read: the model's start, a few lines of what it said, its result.
function writeLog(file, n, model, say, bytes) {
  const lines = [JSON.stringify({ type: 'system', subtype: 'init', model, session_id: `s-${n}` })];
  let size = lines[0].length;
  for (let part = 0; size < bytes; part++) { const line = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: say(n * 100 + part, 600) }] } }); lines.push(line); size += line.length + 1; }
  lines.push(JSON.stringify({ type: 'result', subtype: 'success', structured_output: { summary: say(n, 160) }, total_cost_usd: 0.42, usage: { input_tokens: 1200, output_tokens: 800 } }));
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
}

// The long session. Returns its counts and the size of what it wrote.
// scale: how much of the real session's history it holds (1 is the real one).
// logBytes: about how long each run log is (the real ones run to 200 KB; small by default, as
// only the newest are read). sides: write the folders of the bots' reviews of pull requests,
// each with its run log (the copies of the record kept there are left out).
export function syntheticSession(repo, id = BIG_ID, { scale = 1, logBytes = 1500, sides = true, state = 'running', goal = BIG_GOAL, now = Date.now(), seed = 113 } = {}) {
  const count = key => Math.max(1, Math.round(REAL[key] * scale)), random = seeded(seed), say = texts(seed + 1);
  const messages = count('messages'), runs = count('runs'), reviews = count('reviews'), jobs = count('jobs'), asides = count('asides');
  // Eleven days at 1x; a longer history goes further back.
  const span = 11 * 86400000 * scale, from = now - span - 3600000, at = (n, of) => new Date(from + Math.floor(n * span / of)).toISOString();
  const dir = taskDir(repo, id), place = taskPlace(repo, id), base = git(repo.root, ['rev-parse', 'HEAD']);
  fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(place.worktree)) git(repo.root, ['worktree', 'add', '-q', '-b', place.branch, place.worktree, base]);
  // Runs: the model's, with a log beside the record; the two bots', a few hundred with a log
  // beside the record and the rest in the side folder of the review they did.
  const list = [], sideFolders = new Map(), leadEvery = runs / count('leadRuns'), advisorShare = REAL.advisorRuns / (REAL.runs - REAL.leadRuns);
  const besideShare = Math.max(0, count('logs') - count('leadRuns')) / Math.max(1, runs - count('leadRuns'));
  let logs = 0;
  for (let n = 0; n < runs; n++) {
    const lead = Math.floor(n / leadEvery) !== Math.floor((n + 1) / leadEvery) || n === runs - 1, ran = at(n, runs), startedAt = new Date(Date.parse(ran) - 60000 - Math.floor(random() * 600000)).toISOString();
    let role, logFile;
    if (lead) { role = 'lead'; logFile = path.join(dir, `lead-${uuid(random)}.log`); }
    else {
      role = random() < advisorShare ? 'bot:advisor' : 'bot:pair';
      if (random() < besideShare || !sides) logFile = path.join(dir, `${role.replace(':', '-')}-${uuid(random)}.log`);
      else {
        const folder = path.join(dir, 'pulls', `${Date.parse(ran)}-${hex(random, 6)}-bot`);
        logFile = path.join(folder, `${role.replace(':', '-')}.log`); sideFolders.set(folder, (sideFolders.get(folder) ?? 0) + 1);
      }
    }
    if (lead || path.dirname(logFile) === dir) { writeLog(logFile, n, 'claude-opus-5-5', say, logBytes); logs++; }
    else { fs.mkdirSync(path.dirname(logFile), { recursive: true }); writeLog(logFile, n, 'claude-opus-5-5', say, 400); }
    list.push({ role, vendor: 'claude', version: '2.1.330', versionStatus: 'ok', logFile, stderrFile: logFile.replace(/\.log$/, '.stderr'), code: 0, session: uuid(random), startedAt, at: ran,
      asked: 'claude-opus-5-5', model: 'claude-opus-5-5', effort: 'high', login: 'account-2', timedOut: false, outputLimit: false, stoppedBy: null, ...(lead ? { step: n % 3 ? 'edit' : 'plan', permissions: 'full' } : {}),
      // Its own spend, as the runner keeps it with every run since 0.1.26.
      tokens: { input: 1000 + Math.floor(random() * 90000), output: Math.floor(random() * 12000), cacheRead: Math.floor(random() * 400000), cacheWrite: Math.floor(random() * 40000) },
      ownCost: true, costUsd: Math.round(random() * 300) / 100, sessionCostUsd: Math.round(random() * 3000) / 100, ...(n % 97 === 5 ? { again: 'The first reply could not be read: it ended before its result.', resumed: true } : {}) });
  }
  // Messages, in the mix of a session that bots review and keep going restarts: the bots' and
  // the model's long texts, ELU's one-line notes, and the owner's own messages now and then.
  const rows = [];
  for (let n = 0; n < messages; n++) {
    const pick = random(), when = at(n, messages);
    rows.push(pick < 0.08 ? { at: when, text: say(n, 160 + Math.floor(random() * 300)) }
      : pick < 0.1 ? { at: when, text: `@advisor ${say(n, 120)}`, to: '@advisor' }
      : pick < 0.42 ? { at: when, text: say(n, 2500 + Math.floor(random() * 7000)), bot: random() < 0.5 ? 'advisor' : 'pair', model: 'claude-opus-5-5', effort: 'high' }
      : pick < 0.7 ? { at: when, text: say(n, 1500 + Math.floor(random() * 4000)), whileWorking: true, lead: true, from: 'Opus 5.5', model: 'claude-opus-5-5' }
      : pick < 0.8 ? { at: when, text: random() < 0.5 ? KEEP_GOING_TEXT : CAP_CARRY_TEXT }
      : pick < 0.9 ? { at: when, text: `Job night-${n} ended · exit 0 · ${say(n, 60)}`, line: true, from: 'ELU' }
      : pick < 0.95 ? { at: when, text: say(n, 800 + Math.floor(random() * 2000)), update: true, from: '@pair' }
      : { at: when, text: say(n, 300), during: true, sentAt: when, answeredAt: at(n + 1, messages) });
  }
  // Reviews: each bot's findings on a round of the change.
  const reviewRows = Array.from({ length: reviews }, (_, n) => ({ round: n + 1, role: n % 2 ? 'bot:pair' : 'bot:advisor', at: at(Math.floor(n * messages / reviews), messages), digest: hex(random, 64),
    result: { outcome: n % 5 ? 'changes_requested' : 'approved', summary: say(n, 400), comments: Array.from({ length: 8 }, (_, c) => ({ severity: c % 3 ? 'should_fix' : 'must_fix', file: `src/report/part-${c}.mjs`, line: 10 + c * 7, text: say(n * 10 + c, 1300) })) } }));
  // Where each pull request's reviews stand (lib/pull-reviews.mjs pullSummary), the owner's
  // decisions and the chat's line for each change of them, each up to what ELU keeps.
  const heads = seeded(seed + 2), words = texts(seed + 3), pullReviews = Object.fromEntries(Array.from({ length: Math.min(count('pullReviews'), OPEN_PULLS_KEPT + PULLS_KEPT) }, (_, n) => [`https://github.com/sample/report/pull/${200 + n}`,
    { number: 200 + n, repo: 'sample/report', head: hex(heads, 40), state: n % 4 ? null : 'MERGED', reviews: { advisor: { head: hex(heads, 40), mustFix: n % 3 }, pair: { head: hex(heads, 40), mustFix: 0 } } }]));
  const ownerDecisions = Array.from({ length: Math.min(count('ownerDecisions'), DECISIONS_MAX) }, (_, n) => words(n, 280).replace(/\s+/g, ' '));
  const decisionChanges = Array.from({ length: Math.min(count('decisionChanges'), CHANGES_KEPT) }, (_, n) => ({ at: at(Math.floor(n * messages / count('decisionChanges')), messages), text: `Updated the task: added "${words(n, 340).replace(/\s+/g, ' ')}".`, by: 'orchestrator' }));
  const leads = list.filter(run => run.role === 'lead'), last = leads.at(-1), left = leads.at(-2) ?? last;
  // The model's run before its last, kept as a stopped turn too, with the time ELU found its turn still working.
  const stops = [{ role: 'lead', vendor: 'claude', logFile: left.logFile, session: left.session, startedAt: left.startedAt, at: new Date(Date.parse(left.at) + 60000).toISOString(), model: 'claude-opus-5-5', tokens: left.tokens }];
  const task = { id: String(id), goal, state, worktree: place.worktree, branch: place.branch, base, createdAt: new Date(from - 60000).toISOString(), origin: 'mine', permissions: 'full',
    runs: list, stops, reviews: reviewRows, responses: [], messages: rows, sessions: { lead: last.session }, activeRole: state === 'running' ? 'lead' : null, activeLog: state === 'running' ? last.logFile : null,
    loop: Array.from({ length: 200 }, (_, n) => ({ at: at(messages - 200 + n, messages), text: `Fixed ${n % 7}`, loop: true })),
    evidence: { results: Array.from({ length: 6 }, (_, n) => ({ name: `check-${n}`, command: `npm run check-${n}`, code: 0, at: at(messages - 1, messages) })) },
    agentChanges: [{ at: at(10, messages), text: 'Moved to Opus 5.5.' }], permissionChanges: [{ at: at(5, messages), from: 'ask', to: 'full' }], pullReviews, ownerDecisions, decisionChanges, reply: { outcome: 'done', summary: say(1, 300) } };
  saveTask(repo, task);
  // Its Task, approved, with keep going on: the conductor looks at it every 20 s.
  proposeTask(repo, id, checkProposal({ title: BIG_TITLE, description: say(2, 600), goal: say(3, 200), objectives: ['Reads each row once', 'Tests cover large files', 'Checks pass'], priority: 'high', severity: 'medium' }), { by: 'lead', startedBy: 'lead' });
  fs.writeFileSync(keepGoingFile(repo, id), JSON.stringify({ on: true, chosenAt: new Date(from).toISOString(), flat: 0 }));
  // Its jobs: all ended and told, each a folder with its record, its end and its output.
  const jobFolder = jobsDir(repo, id);
  fs.mkdirSync(jobFolder, { recursive: true });
  for (let n = 0; n < jobs; n++) {
    const name = `job-${n}`, folder = path.join(jobFolder, name), started = at(n, jobs), ended = new Date(Date.parse(started) + 30000 + Math.floor(random() * 900000)).toISOString();
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'job.json'), JSON.stringify({ name, line: `npm run gates -- --part ${n}`, mode: 'full', by: 'lead', startedAt: started, root: repo.root, session: String(id), runner: { pid: 40000 + n, born: started }, ended: { at: ended, code: n % 13 ? 0 : 1, signal: null }, told: ended }));
    fs.writeFileSync(path.join(folder, 'exit.json'), JSON.stringify({ endedAt: ended, code: n % 13 ? 0 : 1, signal: null }));
    fs.writeFileSync(path.join(folder, 'output.log'), `${say(n, 200)}\n`);
  }
  // Answers given beside a turn, all taken into the record already.
  for (let n = 0; n < asides; n++) {
    const asked = at(Math.floor((n + 0.5) * messages / asides), messages);
    saveAside(repo, id, { request: `aside-${n}`, message: say(n, 120), bot: null, askedAt: asked, at: asked, runs: [{ role: 'aside', vendor: 'claude', logFile: path.join(dir, 'aside', `aside-${n}`, 'run.log'), code: 0, at: asked, costUsd: 0.05 }], text: say(n, 3000), who: 'Opus 5.5', kind: 'question', shown: true, folded: true });
  }
  // The bots' reviews of pull requests, as the chat lists them.
  const pullRows = count('pullRows');
  fs.writeFileSync(pullsFile(repo, id), JSON.stringify({ version: 1, pulls: Object.fromEntries(Array.from({ length: 12 }, (_, n) => [String(200 + n), { number: 200 + n, head: hex(random, 40), reviewedAt: at(messages - 12 + n, messages) }])),
    rows: Array.from({ length: pullRows }, (_, n) => n % 2 ? { at: at(Math.floor(n * messages / pullRows), messages), text: say(n, 900), bot: n % 4 === 1 ? 'advisor' : 'pair', pull: { number: 200 + (n % 12) } } : { at: at(Math.floor(n * messages / pullRows), messages), text: `ELU asked for a review of PR #${200 + (n % 12)}.` }),
    runs: [], midTurn: null }));
  return { id: String(id), messages, runs, reviews, jobs, asides, logs, sides: sideFolders.size, recordBytes: recordBytes(repo, id) };
}
// What the session's files beside its record and in it come to, in bytes: every file of its folder but the run logs, jobs and side folders.
export function recordBytes(repo, id) {
  const dir = taskDir(repo, id); let total = 0;
  const walk = folder => { for (const entry of fs.readdirSync(folder, { withFileTypes: true })) { if (['jobs', 'pulls', 'aside'].includes(entry.name) && folder === dir) continue; const file = path.join(folder, entry.name); if (entry.isDirectory()) walk(file); else if (!entry.name.endsWith('.log')) total += fs.statSync(file).size; } };
  walk(dir); return total;
}

// One of the project's other sessions: a short chat that ended.
export function shortSession(repo, id, { now = Date.now(), seed = Number(id) } = {}) {
  const random = seeded(seed), say = texts(seed + 7), dir = taskDir(repo, id), n = 6 + Math.floor(random() * 40), from = now - (2 + Math.floor(random() * 20)) * 86400000;
  fs.mkdirSync(dir, { recursive: true });
  const at = k => new Date(from + k * 120000).toISOString(), runs = [], messages = [];
  for (let k = 0; k < n; k++) {
    messages.push(k % 2 ? { at: at(k), text: say(k, 400 + Math.floor(random() * 1500)), whileWorking: true, lead: true, from: 'Opus 5.5', model: 'claude-opus-5-5' } : { at: at(k), text: say(k, 120) });
    if (k % 2) { const logFile = path.join(dir, `lead-${uuid(random)}.log`); writeLog(logFile, k, 'claude-opus-5-5', say, 800); runs.push({ role: 'lead', vendor: 'claude', logFile, code: 0, session: uuid(random), startedAt: at(k), at: at(k), tokens: { input: 4000, output: 900, cacheRead: 30000, cacheWrite: 2000 }, ownCost: true, costUsd: 0.3 }); }
  }
  saveTask(repo, { id: String(id), kind: 'conversation', base: null, branch: null, worktree: repo.project ?? repo.root, goal: `Look at part ${id} of the report`, state: 'answered', activeRole: null, createdAt: at(0), runs, sessions: {}, reviews: [], responses: [], messages });
}

// A project at root (a Git repository with a commit) with the long session and others more,
// registered so every view lists it.
export function syntheticProject(root, { scale = 1, others = REAL.sessions - 1, logBytes, sides, now = Date.now() } = {}) {
  const repo = repository(root);
  registerProject(repo);
  for (let n = 1; n <= others; n++) shortSession(repo, String(n < Number(BIG_ID) ? n : n + 1), { now });
  const big = syntheticSession(repo, BIG_ID, { scale, logBytes, sides, now });
  return { repo, big };
}
export function sampleRepository(root) {
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'report.mjs'), 'export const total = rows => rows.reduce((sum, row) => sum + row.amount, 0);\n');
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'sample', type: 'module', scripts: { test: 'node --test' } }));
  git(root, ['init', '-q', '--initial-branch=main']); git(root, ['config', 'user.name', 'Test Owner']); git(root, ['config', 'user.email', 'owner@example.invalid']);
  git(root, ['add', '.']); git(root, ['commit', '-q', '-m', 'Add sample']);
  return fs.realpathSync(root);
}
function git(root, args) {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stderr || `git ${args.join(' ')} failed`);
  return result.stdout.trim();
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2), option = (name, fallback) => { const at = args.indexOf(name); return at >= 0 ? Number(args[at + 1]) : fallback; };
  const folder = args[0];
  if (!folder || folder.startsWith('--') || !process.env.XDG_CONFIG_HOME) { console.error('Usage: XDG_CONFIG_HOME=... node test/synthetic-session.mjs <folder> [--scale N] [--others N] [--log-bytes N]'); process.exit(2); }
  const root = sampleRepository(path.join(path.resolve(folder), 'project')), started = Date.now();
  const { repo, big } = syntheticProject(root, { scale: option('--scale', 1), others: option('--others', REAL.sessions - 1), logBytes: option('--log-bytes', undefined) });
  console.log(JSON.stringify({ root, state: repo.state, ...big, ms: Date.now() - started }));
}
