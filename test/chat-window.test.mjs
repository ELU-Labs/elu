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
async function open(t, turns, { title = /Read the long report/, ready = view => /\[reply \d+\]/.test(bare(view.panels.chat.getContent())), setup = null } = {}) {
  const p = project({ after: close => t.after(close) });
  environment(t, { XDG_CONFIG_HOME: path.join(p.parent, 'personal'), XDG_DATA_HOME: path.join(p.parent, 'data'), TERM: 'xterm-256color', ELU_NO_COLOR: '1' });
  const repo = repository(p.root); registerProject(repo);
  if (setup) setup(p); else longSession(repo, '1', turns);
  const input = new PassThrough(), output = new PassThrough();
  input.isTTY = output.isTTY = true; input.setRawMode = () => {}; output.columns = 100; output.rows = 30; output.on('data', () => {});
  let rendered = null;
  const usage = { home: p.parent, env: { HOME: p.parent }, vendors: () => [] };
  const finished = launchTerminal({ repo, usage, input, output, refreshMs: 30, startConductor: () => false, pictures: false, updateCheck: () => null, onRender: value => { rendered = value; } });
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
  await until(() => rendered.session && ready(rendered), 'its chat');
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
  // Paged up to that line, 80 more are drawn above, and the oldest he had stays at the top.
  for (let pages = 0; oldest(v) === 161 && pages < 200; pages++) { v.input.write('\x1b[5~'); await pause(20); }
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
  // Back at the end, the chat draws its newest entries again.
  v.input.write('\x1b[F'); for (let pages = 0; v.chat().getScrollPerc(true) < 100 && pages < 400; pages++) { v.input.write('\x1b[6~'); await pause(10); }
  await until(() => oldest(v) === 161 && /^\s*321 earlier messages\./m.test(shown(v)), 'the newest 80 again');
  assert.match(shown(v), /\[reply 200\]/);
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
