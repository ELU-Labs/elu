import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { PassThrough } from 'node:stream';
import { project } from './helpers.mjs';
import { liveTask } from './peer-helpers.mjs';
import { repository } from '../lib/git.mjs';
import { registerProject } from '../lib/projects.mjs';
import { saveTask, taskDir } from '../lib/state.mjs';
import { launchTerminal } from '../lib/terminal.mjs';

// A long session's chat drew its newest 80 entries and nothing said there were more: the
// request that started it, and every turn before those 80, could not be read in the window.
// The chat now draws its newest entries and counts the ones before them, and paging up to that
// line draws more above, down to the first; back at the end it draws the newest ones again, so
// a draw costs what it shows. These open the real window over streams, with no conductor.

function environment(t, values) {
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  Object.assign(process.env, values);
  t.after(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
}
const pause = (ms = 100) => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, what, timeout = 15000) {
  const started = Date.now();
  while (!check()) { if (Date.now() - started > timeout) throw new Error(`Timed out waiting for ${what}`); await pause(10); }
}
const bare = text => String(text ?? '').replace(/\x1b\[[\d;]*m/g, '');
// A session of turns: [turn N] from the owner, then the model's reply, each run with its log.
function longSession(repo, id, turns) {
  const dir = taskDir(repo, id), from = Date.now() - (turns * 2 + 60) * 1000, at = n => new Date(from + n * 1000).toISOString();
  fs.mkdirSync(dir, { recursive: true });
  const messages = [], runs = [];
  for (let n = 1; n <= turns; n++) {
    messages.push({ at: at(n * 2), text: `[turn ${n}] What does part ${n} say?` });
    const logFile = path.join(dir, `lead-${n}.log`);
    fs.writeFileSync(logFile, `${JSON.stringify({ type: 'system', subtype: 'init', model: 'claude-opus-5-5' })}\n${JSON.stringify({ type: 'result', structured_output: { summary: `[reply ${n}] Part ${n} adds up.` } })}\n`);
    runs.push({ role: 'lead', vendor: 'claude', model: 'claude-opus-5-5', logFile, code: 0, session: `s-${n}`, startedAt: at(n * 2), at: at(n * 2 + 1) });
  }
  saveTask(repo, { id, kind: 'conversation', goal: 'Read the long report', state: 'answered', worktree: repo.root, branch: null, base: null, createdAt: at(0), runs, reviews: [], responses: [], messages, sessions: {}, activeRole: null, activeLog: null });
}
async function open(t, turns, { title = /Read the long report/, ready = view => /\[reply \d+\]/.test(bare(view.panels.chat.getContent())), setup = null, refreshMs = 30, onRender = null } = {}) {
  const p = project({ after: close => t.after(close) });
  environment(t, { XDG_CONFIG_HOME: path.join(p.parent, 'personal'), XDG_DATA_HOME: path.join(p.parent, 'data'), TERM: 'xterm-256color', ELU_NO_COLOR: '1' });
  const repo = repository(p.root); registerProject(repo);
  if (setup) setup(p); else longSession(repo, '1', turns);
  const input = new PassThrough(), output = new PassThrough();
  input.isTTY = output.isTTY = true; input.setRawMode = () => {}; output.columns = 100; output.rows = 30; output.on('data', () => {});
  let rendered = null;
  const usage = { home: p.parent, env: { HOME: p.parent }, vendors: () => [] };
  const finished = launchTerminal({ repo, usage, input, output, refreshMs, startConductor: () => false, pictures: false, updateCheck: () => null, onRender: value => { rendered = value; onRender?.(value); } });
  finished.catch(() => {});
  t.after(async () => {
    if (!rendered.screen.destroyed) { rendered.panels.tabs[0].focus(); rendered.screen.emit('keypress', 'q', { name: 'q' }); }
    for (const started = Date.now(); !rendered.screen.destroyed && Date.now() - started < 5000;) await pause(20);
    input.destroy(); output.destroy();
  });
  await until(() => rendered, 'the first draw');
  const board = () => rendered.panels.board, chat = () => rendered.panels.chat;
  await until(() => board().items.some(item => title.test(bare(item.getText()))), 'its row');
  board().focus(); board().select(board().items.findIndex(item => title.test(bare(item.getText()))));
  input.write('\r');
  await until(() => rendered.session && ready(rendered), 'its chat').catch(error => { throw new Error(`${error.message}: ${bare(chat().getContent()).slice(-600)}`); });
  chat().focus();
  return { input, chat, get current() { return rendered; } };
}
const shown = v => bare(v.chat().getContent());
// The first [turn N] in the pane's text, and the one on its top row.
const oldest = v => Number(/\[turn (\d+)\]/.exec(shown(v))?.[1]);
const topTurn = v => { const pane = v.chat(), rows = pane._clines.slice(pane.childBase, pane.childBase + pane.height - pane.iheight).map(bare).join('\n'); return Number(/\[(?:turn|reply) (\d+)\]/.exec(rows)?.[1]); };

test('a long session\'s chat says how many earlier messages there are, and paging up reaches the first one', { timeout: 120000 }, async t => {
  const v = await open(t, 200);
  // The newest 80 entries: turns 161 to 200 and their replies. The line over them counts the rest:
  // the request that started the session, and turns 1 to 160 with theirs.
  await until(() => /^\s*321 earlier messages\. Page up to load them\./m.test(shown(v)), 'the line over the newest 80');
  assert.equal(oldest(v), 161);
  assert.match(shown(v), /\[reply 200\] Part 200 adds up\./);
  // Paged up to that line, 80 more are drawn above, and the oldest he had stays at the top. He
  // stops on the line: a press past it moves on from where they land (the test below).
  for (let pages = 0; oldest(v) === 161 && pages < 200; pages++) { if (v.chat().childBase > 0) v.input.write('\x1b[5~'); await pause(20); }
  await until(() => oldest(v) === 121, 'the 80 before them');
  await until(() => /^\s*241 earlier messages\./m.test(shown(v)), 'the count of what is left');
  await pause(200);
  assert.ok(v.chat().childBase > 0, 'not left at the top, where more would load at once');
  assert.ok([160, 161].includes(topTurn(v)), `the oldest one he had is at the top (${topTurn(v)})`);
  assert.equal(oldest(v), 121, 'nothing more loads until he pages up to the line again');
  // Paging on, every message is reached, to the first, and no line is over it then.
  for (let pages = 0; /earlier message/.test(shown(v)) && pages < 400; pages++) { v.input.write('\x1b[5~'); await pause(15); }
  await until(() => oldest(v) === 1 && !/earlier message/.test(shown(v)), 'the first message, and no line over it');
  assert.match(shown(v), /\[turn 1\] What does part 1 say\?/); assert.match(shown(v), /Read the long report/, 'the request that started it');
  assert.match(shown(v), /\[reply 1\] Part 1 adds up\./, 'its reply, with its turn');
  // So far up, the newest ones give way: it draws 240 entries at most, and a line under them counts the rest.
  const turns = () => (shown(v).match(/\[turn \d+\]/g) ?? []).length;
  assert.ok(turns() <= 120, `at most 240 entries drawn (${turns()} turns)`);
  assert.match(shown(v), /^\s*161 newer messages\. Page down to load them\.\s*$/m);
  assert.doesNotMatch(shown(v), /\[reply 200\]/);
  // Paged down to that line, the newer ones are drawn below it, where he reads on.
  for (let pages = 0; /161 newer messages/.test(shown(v)) && pages < 200; pages++) { if (v.chat().getScrollPerc(true) < 100) v.input.write('\x1b[6~'); await pause(15); }
  await until(() => /^\s*81 newer messages\./m.test(shown(v)), 'the next 80 below');
  await pause(200);
  assert.ok(v.chat().getScrollPerc(true) < 100, 'not left at the end, where more would load at once');
  assert.ok(turns() <= 120, `still at most 240 entries drawn (${turns()} turns)`);
  // Back at the end, the chat draws its newest entries again, and only them.
  for (let pages = 0; (/newer message/.test(shown(v)) || v.chat().getScrollPerc(true) < 100) && pages < 600; pages++) { v.input.write('\x1b[6~'); await pause(15); }
  await until(() => oldest(v) === 161 && /^\s*321 earlier messages\./m.test(shown(v)), 'the newest 80 again');
  assert.match(shown(v), /\[reply 200\]/); assert.doesNotMatch(shown(v), /newer message/);
});

// Forty PgUp presses that arrived at once (a held key, or keys typed while a draw ran) were
// drawn one by one: on a long session the screen held still for seconds. They are drawn
// together now, and each still moves the chat a page: the ones past the line that counts the
// earlier entries move on from where those land, so the burst ends where the same presses one
// at a time end.
test('PgUp presses that arrive together are drawn together, and end where the same presses one at a time end', { timeout: 120000 }, async t => {
  // A tick each second, which draws everything again only every third while nothing changes.
  let draws = 0;
  const v = await open(t, 200, { refreshMs: 1000, onRender: () => { draws++; } });
  await until(() => oldest(v) === 161, 'the newest 80');
  const settled = async () => { for (let was = -1; was !== draws;) { was = draws; await pause(300); } };
  const earlier = () => Number(/(\d+) earlier message/.exec(shown(v))?.[1] ?? 0), at = () => [topTurn(v), v.chat().childBase, earlier()];
  const page = v.chat().height - v.chat().iheight - 1, PRESSES = 43;
  await settled();
  // Within the entries drawn: three presses at once move it three pages, in one draw.
  const base = v.chat().childBase, before = draws;
  assert.ok(base > 3 * page, `${base} lines above the end`);
  v.input.write('\x1b[5~'.repeat(3));
  assert.equal(draws, before, 'no draw while the keys are read');
  await settled();
  assert.equal(v.chat().childBase, base - 3 * page);
  assert.ok(draws - before <= 2, `${draws - before} draws for the three (one, and a tick's)`);
  // One at a time, past the line twice or more.
  for (let n = 3; n < PRESSES; n++) { v.input.write('\x1b[5~'); await pause(40); }
  await settled();
  const one = at();
  assert.ok(oldest(v) < 121, `the earlier entries drawn above, twice or more (oldest turn ${oldest(v)})`);
  // Back at the end, then the same presses at once.
  for (let pages = 0; (/newer message/.test(shown(v)) || v.chat().getScrollPerc(true) < 100 || oldest(v) !== 161) && pages < 600; pages++) { v.input.write('\x1b[6~'); await pause(15); }
  await until(() => oldest(v) === 161 && v.chat().getScrollPerc(true) === 100, 'the newest 80 again');
  await settled();
  const start = draws;
  v.input.write('\x1b[5~'.repeat(PRESSES));
  assert.equal(draws, start, 'no draw while the keys are read');
  await settled();
  assert.deepEqual(at(), one, 'the same turn on the top row, the same line, the same count of earlier messages');
  // A draw for the presses, one more each time 80 earlier entries were drawn above, and a tick's.
  const loads = Math.ceil((321 - one[2]) / 80);
  assert.ok(draws - start <= 2 + loads, `${draws - start} draws for ${PRESSES} presses, with ${loads} loads`);
});

test('a chat no longer than its newest entries has no line over it', { timeout: 60000 }, async t => {
  const v = await open(t, 39);
  await until(() => oldest(v) === 1, 'every entry');
  assert.doesNotMatch(shown(v), /earlier message/);
});

test('a draw of a long session looks at the logs of the turns it shows, not of every turn it ever had', { timeout: 120000 }, async t => {
  const v = await open(t, 1500);
  await until(() => oldest(v) === 1461, 'the newest 80');
  // Every log a draw looks at is a file stat of a lead-N.log.
  const real = fs.lstatSync, looked = new Set();
  fs.lstatSync = function (file, ...rest) { const name = path.basename(String(file)); if (/^lead-\d+\.log$/.test(name)) looked.add(name); return real.call(this, file, ...rest); };
  t.after(() => { fs.lstatSync = real; });
  looked.clear(); const before = v.current;
  await until(() => v.current !== before, 'a draw'); await pause(100);
  fs.lstatSync = real;
  assert.ok(looked.size > 0 && looked.size <= 120, `the logs of the turns drawn (${looked.size})`);
});

// Git ran on the window's own thread: the Changes count of a session was read every ten seconds
// or so, and every five while its Changes showed, and each read held keys and draws until Git
// was done. Here Git takes a second and a half for each diff: the window keeps drawing meanwhile.
test('the window keeps drawing while Git reads what a session changed', { timeout: 60000 }, async t => {
  const real = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim(), bin = fs.mkdtempSync(path.join(os.tmpdir(), 'slow-git-'));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\ncase " $* " in *" diff "*) sleep 1.5;; esac\nexec "${real}" "$@"\n`, { mode: 0o755 });
  const v = await open(t, 0, { title: /Trim coupon codes/, ready: view => /Trim coupon codes/.test(bare(view.panels.chat.getContent())), setup: p => {
    liveTask(p.root, { id: '4', goal: 'Trim coupon codes', state: 'answered' });
    environment(t, { PATH: `${bin}${path.delimiter}${process.env.PATH}` });
  } });
  const delay = monitorEventLoopDelay({ resolution: 10 }); delay.enable();
  await until(() => /Changes 1/.test(v.current.panels.sessionTabs.getText()), 'its count of changed files', 30000);
  delay.disable();
  assert.ok(delay.max / 1e6 < 700, `the window waited ${Math.round(delay.max / 1e6)} ms at most`);
});

// Each tick rebuilt everything the window shows from the files, about three times a second while
// a turn worked, only for the seconds of its step at work to move on. A tick now paints those
// seconds alone while nothing they are drawn from changed, and everything is read again every
// third tick. A step that lands in the log is drawn at the next tick.
test('a tick paints the seconds of the step at work without reading everything again', { timeout: 60000 }, async t => {
  let draws = 0, log = null, root = null;
  const v = await open(t, 0, { refreshMs: 300, onRender: () => { draws++; }, title: /Count the coupons/, ready: view => /npm test · \d+s/.test(bare(view.panels.chat.getContent())), setup: p => {
    const repo = repository(p.root), dir = taskDir(repo, '1'), at = new Date(Date.now() - 5000).toISOString(); root = p.root;
    fs.mkdirSync(dir, { recursive: true }); log = path.join(dir, 'lead-1.log');
    fs.writeFileSync(log, `${JSON.stringify({ type: 'system', subtype: 'init', model: 'claude-opus-5-5' })}\n${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'call-1', name: 'Bash', input: { command: 'npm test' } }] } })}\n`);
    saveTask(repo, { id: '1', kind: 'conversation', goal: 'Count the coupons', state: 'running', worktree: repo.root, branch: null, base: null, createdAt: at, runs: [], reviews: [], responses: [], messages: [], sessions: {}, activeRole: 'lead', activeLog: log, activeSince: at });
  } });
  const seconds = () => Number(/npm test · (\d+)s/.exec(shown(v))?.[1]);
  await until(() => Number.isFinite(seconds()), 'the step at work, with its seconds');
  const looked = new Set(), real = fs.readdirSync;
  fs.readdirSync = function (dir, ...rest) { if (String(dir).endsWith(`${path.sep}tasks`)) looked.add(Date.now()); return real.call(this, dir, ...rest); };
  t.after(() => { fs.readdirSync = real; });
  // Its row in Sessions spins while it works, also between the draws that read everything.
  const spins = new Set(), spinner = () => /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/.exec(v.current.panels.board.items.map(item => bare(item.getText())).find(row => /Count the coupons/.test(row)) ?? '')?.[0];
  const sample = setInterval(() => { const glyph = spinner(); if (glyph) spins.add(glyph); }, 50); t.after(() => clearInterval(sample));
  const first = seconds(), before = draws, began = Date.now();
  await until(() => seconds() >= first + 3, 'its seconds moving on', 10000);
  clearInterval(sample);
  const took = Date.now() - began, ticks = took / 300, drawn = draws - before;
  fs.readdirSync = real;
  assert.ok(drawn <= Math.ceil(ticks / 2), `${drawn} draws read everything in ${ticks.toFixed(1)} ticks`);
  assert.ok(looked.size <= Math.ceil(ticks / 2) + 1, `the sessions were listed ${looked.size} times in ${ticks.toFixed(1)} ticks`);
  assert.ok(spins.size > drawn, `its row spun through ${spins.size} glyphs in ${drawn} draws`);
  // A step that lands in its log shows at the next tick, not three ticks later.
  fs.appendFileSync(log, `${JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'call-1', content: 'ok' }] } })}\n${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'call-2', name: 'Read', input: { file_path: 'src/coupon.mjs' } }] } })}\n`);
  const landed = Date.now();
  await until(() => /coupon\.mjs/.test(shown(v)), 'the new step');
  assert.ok(Date.now() - landed < 750, `drawn ${Date.now() - landed} ms after it landed`);
  assert.ok(root);
});
