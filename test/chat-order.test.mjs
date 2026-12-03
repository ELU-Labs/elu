import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { project } from './helpers.mjs';
import { liveTask } from './peer-helpers.mjs';
import { git, repository } from '../lib/git.mjs';
import { launchTerminal } from '../lib/terminal.mjs';
import { remoteSessions as remoteGlue } from '../lib/terminal-remote.mjs';
import { remoteRow, rowBadge } from '../lib/board.mjs';
import { taskPlace } from '../lib/terminal-plan.mjs';
import { proposeTask, approveTask, planFile } from '../lib/plan.mjs';
import { saveRequest, pendingRequests, removeRequest } from '../lib/workspace.mjs';
import { KEEP_GOING_TEXT } from '../lib/elu-sent.mjs';
import { ASIDE_ANSWERED, saveAside } from '../lib/message-aside.mjs';
import { saveTask, readTask, taskDir, lock } from '../lib/state.mjs';
import { conversationEntries, archivedRecord } from '../lib/projects.mjs';
import { processIdentity } from '../lib/process.mjs';

// The owner typed a message over a session on his other computer and the pane drew it above
// the session's Changes line and its Task card; over a working one, above the turn's working
// line and live steps. A chat reads in time order: what he sent last, which the session has
// not read yet, is the last thing in it, right above the message box, and nothing is under it.
// A message answered beside the turn that still works (lib/message-aside.mjs) is there too, with
// its answer, right under the working line and its steps.
// These are the rows of the pane, for a session on another computer and for one here.

const ME = 'a'.repeat(64), BOX = 'b'.repeat(64);
const ago = minutes => new Date(Date.now() - minutes * 60000).toISOString();
const TASK = { id: 't-1', session: '1', revision: 1, title: 'Fix the report totals', description: 'One file changes.', goal: 'The totals add up.', objectives: ['The totals add up'], priority: 'high', severity: 'low', startedBy: 'owner', by: 'lead', rejectedAt: null, doneAt: null, subtasks: [], met: [], criteria: [], estimateMinutes: null, etaMinutes: null, etaAt: null };
const proposed = at => ({ ...TASK, state: 'proposed', proposedAt: at, approvedAt: null });
const approved = at => ({ ...TASK, state: 'approved', proposedAt: at, approvedAt: at });
// What its computer sent of its changes: 2 files.
const PATCH = ['diff --git a/src/report.mjs b/src/report.mjs', 'index 1111111..2222222 100644', '--- a/src/report.mjs', '+++ b/src/report.mjs', '@@ -1,1 +1,2 @@', '-export const total = () => 0;', '+export const total = rows => rows.reduce((sum, row) => sum + row, 0);', '+export const count = rows => rows.length;', 'New file: docs/report.md\n# Report\n'].join('\n');
const STEPS = [{ kind: 'tool', text: 'Read: src/report.mjs', status: 'ok' }, { kind: 'tool', text: 'Run: npm test', status: 'running' }];

// The scenes, as a session on another computer sends them. Each: the view, and what its
// pane reads top to bottom (every text is found after the one before it), ending with last.
const SCENES = {
  'a finished session with a Task and changes and one waiting message': {
    view: { state: 'ready', finished: true, plan: approved(ago(9)), diff: { summary: '2 files · +2 −1', patch: PATCH }, waiting: [{ at: ago(0), text: 'Also update the docs', state: 'queued' }],
      entries: [{ role: 'You', at: ago(10), text: 'Fix the report' }, { role: 'Claude', lead: true, at: ago(9.5), text: 'Here is the Task for it.' }, { role: 'Claude', lead: true, at: ago(5), text: 'Done. The totals add up.' }] },
    order: ['Fix the report', 'Here is the Task for it.', 'Task · approved', 'Done. The totals add up.', '(starts next)', 'Also update the docs'], last: 'Starts next on @my-box.' },
  'a working session with steps and one waiting message': {
    view: { state: 'running', held: 1, plan: approved(ago(8.9)), waiting: [{ at: ago(0), text: 'Use CSV for it', state: 'turn', takes: 'beside' }], runs: [{ run: 'run-1', role: 'lead', startedAt: ago(1), at: null, steps: STEPS }],
      entries: [{ role: 'You', at: ago(10), text: 'Fix the report' }, { role: 'Claude', lead: true, at: ago(9), text: 'Here is the Task for it.' }, { role: 'You', at: ago(1), text: 'Go on with it' }] },
    order: ['Fix the report', 'Here is the Task for it.', 'Task · approved', 'Go on with it', 'Working on @my-box', '1 earlier step · ctrl+o shows all', 'Run: npm test', '(answered in a moment)', 'Use CSV for it', 'takes no message while it works'], last: 'sends it now: that stops the turn on @my-box and the command that is running' },
  'a working session with steps and a message answered beside its turn': {
    view: { state: 'running', beside: 3, plan: approved(ago(8.9)), runs: [{ run: 'run-1', role: 'lead', startedAt: ago(1), at: null, steps: STEPS }],
      entries: [{ role: 'You', at: ago(10), text: 'Fix the report' }, { role: 'Claude', lead: true, at: ago(9), text: 'Here is the Task for it.' }, { role: 'You', at: ago(1), text: 'Go on with it' }, { role: 'You', at: ago(0.3), text: 'How far are you?', beside: true }, { role: 'Codex · beside the turn', at: ago(0.2), text: 'Two of three steps are done.', update: true, beside: true }, { role: 'ELU', at: ago(0.2), text: ASIDE_ANSWERED, line: true, beside: true }] },
    order: ['Fix the report', 'Here is the Task for it.', 'Task · approved', 'Go on with it', 'Working on @my-box', '1 earlier step · ctrl+o shows all', 'Run: npm test', 'How far are you?', 'beside the turn', 'Two of three steps are done.', 'Answered beside the running turn'], last: 'The turn goes on.' },
  'two waiting messages': {
    view: { state: 'answered', waiting: [{ at: ago(2), text: 'First of the two', state: 'queued', reason: 'Waiting for a free slot: 1 of 1 session is running. /slots changes it.' }, { at: ago(1), text: 'Second of the two', state: 'queued' }],
      entries: [{ role: 'You', at: ago(10), text: 'Fix the report' }, { role: 'Claude', lead: true, at: ago(9), text: 'It is fixed.' }] },
    order: ['Fix the report', 'It is fixed.', '(starts next)', 'First of the two', '/slots', '(starts next)', 'Second of the two'], last: 'Starts next on @my-box.' },
  'a Task that waits for approval with nothing after it': {
    view: { state: 'answered', plan: proposed(ago(9)),
      entries: [{ role: 'You', at: ago(10), text: 'Fix the report' }, { role: 'Claude', lead: true, at: ago(9.5), text: 'Here is the Task for it.' }] },
    order: ['Fix the report', 'Here is the Task for it.', 'Task · waits for your approval', 'Fix the report totals'], last: 'or type what to change' },
};
const remoteView = view => ({ id: '66666666-6666-4666-8666-666666666666', machine: BOX, createdAt: ago(10), lastAt: ago(0), title: 'Fix the report', project: 'shop', approvals: [], steps: [], ...view });
// What the pane says as one line, however it wrapped its sentences: a message's bar off each row.
const flat = said => said.replace(/^\s*┃ ?/gm, '').replace(/\s+/g, ' ').trim();
// Each text after the one before it; what follows the last one found. A part may be a list of
// the words that can stand there, such as a message's tag and its short form.
const shows = (text, part) => [part].flat().some(one => text.includes(one));
function inOrder(said, order) {
  const text = flat(said); let from = 0;
  for (const part of order) {
    const [found, length] = [part].flat().map(one => [text.indexOf(one, from), one.length]).filter(([at]) => at >= from).sort((a, b) => a[0] - b[0])[0] ?? [-1, 0];
    assert.ok(found >= from, `"${part}" is not after what comes before it:\n${said}`); from = found + length;
  }
  return text.slice(from).trim();
}
const rowsOf = said => said.split('\n').map(row => row.trimEnd()).filter(row => row.trim());
// The pane ends with these words.
const endsWith = (said, last) => assert.ok(flat(said).endsWith(last), `the pane does not end with "${last}":\n${said}`);

test('taskPlace: the Task card comes after the reply that proposed it and before anything that came later', () => {
  const at = (seconds, ms = 0) => new Date(Date.UTC(2026, 10, 13, 9, 0, seconds, ms)).toISOString();
  const entries = [{ role: 'You', at: at(0) }, { role: 'Claude', lead: true, at: at(10) }, { role: 'You', at: at(20) }, { role: 'Claude', lead: true, at: at(30) }];
  // The model's reply is noted before its Task is: the card follows it.
  assert.equal(taskPlace(entries, { by: 'lead', proposedAt: at(10, 200) }), 2);
  assert.equal(taskPlace(entries, { by: 'lead', proposedAt: at(31) }), 4, 'one that waits with nothing after it is last');
  // The reply that proposed it was said before the entries held here: the card is above them.
  assert.equal(taskPlace(entries, { by: 'lead', proposedAt: new Date(Date.UTC(2026, 10, 12)).toISOString() }), 0);
  // A Task that does not say when it was proposed comes after them all, and so does one with none.
  assert.equal(taskPlace(entries, { by: 'lead' }), 4); assert.equal(taskPlace([], { by: 'lead', proposedAt: at(1) }), 0);
  // A bot's reply is noted a moment after its Task is: the card follows what it said then, not what it said later.
  const bot = [{ role: 'You → @fixer', at: at(0) }, { role: '@fixer', bot: 'fixer', at: at(10, 300) }, { role: '@fixer', bot: 'fixer', at: at(40) }];
  assert.equal(taskPlace(bot, { by: '@fixer', proposedAt: at(10, 200) }), 2);
  assert.equal(taskPlace(bot, { by: 'lead', proposedAt: at(10, 200) }), 1);
});

// The parts of the pane of a session on another computer, as the app's glue draws them.
function glue() {
  const status = { key: ME, name: 'ana', teams: [{ id: 'team-1', members: [{ key: ME, name: 'ana', online: true }, { key: BOX, name: 'ana', box: 'my-box', online: true }] }] };
  return remoteGlue({ facade: { mineRows: () => [], remoteSessions: () => [] }, peerRead: () => status, peerCommand: async () => ({}), chatMessage: ({ title, text }) => `${title}: ${text}`, ink: text => text, colour: false, restMs: 1e9 });
}
const partRow = (view, extra = {}) => ({ ...remoteRow(remoteView(view), 'my-box'), listed: true, watched: true, ref: 'p:1', online: true, ...extra });

for (const width of [96, 44]) test(`a session on another computer, ${width} columns of chat: what he sent last ends the pane, the Task sits where it was proposed, and its changes are not a line of the chat`, () => {
  const app = glue();
  for (const [name, scene] of Object.entries(SCENES)) {
    const parts = app.parts(partRow(scene.view), width), said = parts.map(part => part.text).join('\n\n');
    inOrder(said, scene.order); endsWith(said, scene.last);
    // What is about the session and not about a moment is above its first message.
    assert.equal(parts[0].key.split('\0')[0], 'runs', name); assert.equal(flat(parts[0].text), 'Runs on @my-box in shop. Type below to write to it there. Start with @here to ask your agent here.');
    // No line of the chat counts the changes: the tab's name does, as for a session here.
    assert.ok(!parts.some(part => part.key.startsWith('changes') || /Changes · /.test(part.text)), name);
    // Nothing is under what waits: the last parts are his waiting messages, in the order he sent them.
    const waiting = (scene.view.waiting ?? []).map(item => item.text);
    assert.deepEqual(parts.slice(parts.length - waiting.length).map(part => part.key.split('\0')[0]), waiting.map(() => 'waiting'), name);
    assert.deepEqual(parts.filter(part => part.key.startsWith('waiting')).map(part => part.text.split('\n')[0].replace(/^.*\): /, '')), waiting, name);
  }
});

test('a session on another computer: its question, why it stopped, an approval, its agent here and what catches up are all above what he sent last', () => {
  const app = glue(), entries = [{ role: 'You', at: ago(10), text: 'Fix the report' }, { role: 'Claude', lead: true, at: ago(9), text: 'I looked at it.' }];
  const keys = (view, helper = null, extra = {}) => app.parts(partRow(view, extra), 96, helper).map(part => part.key.split('\0')[0]);
  const waiting = [{ at: ago(1), text: 'CSV', state: 'queued' }];
  // A question: after the reply that asked it, above his answer that waits.
  assert.deepEqual(keys({ state: 'needs_input', question: 'Which format?', choices: ['CSV', 'JSON'], entries, waiting }), ['runs', 'entry', 'entry', 'question', 'waiting']);
  // A Task that waits, then a message typed after it: the Task stays where it was proposed.
  assert.deepEqual(keys({ state: 'answered', plan: proposed(ago(8.9)), entries, waiting }), ['runs', 'entry', 'entry', 'task', 'waiting']);
  // The chat went on after the Task: the Task is above what came later.
  assert.deepEqual(keys({ state: 'answered', plan: approved(ago(8.9)), entries: [...entries, { role: 'You', at: ago(5), text: 'Go on' }, { role: 'Claude', lead: true, at: ago(4), text: 'Done.' }], waiting }), ['runs', 'entry', 'entry', 'task', 'entry', 'entry', 'waiting']);
  // Why it stopped, and that this computer is catching up with it.
  assert.deepEqual(keys({ state: 'stopped', error: 'Claude Code is not signed in on that computer.', behind: true, entries, waiting }), ['runs', 'behind', 'entry', 'entry', 'error', 'waiting']);
  // An approval there: above the message, which says where the approval is.
  const asks = app.parts(partRow({ state: 'running', approvals: [{ id: 'a-1', role: 'lead', summary: 'Run: npm test', at: ago(2) }], entries, waiting: [{ at: ago(1), text: 'yes', state: 'turn', takes: 'end' }] }), 96);
  assert.deepEqual(asks.map(part => part.key.split('\0')[0]), ['runs', 'entry', 'entry', 'approval', 'waiting']);
  assert.match(asks.at(-1).text, /It starts when the running turn on @my-box ends\. The approval above still needs your answer\.$/);
  // A computer whose ELU lists no waiting messages says that one waits under the steps, as before.
  assert.deepEqual(keys({ state: 'running', held: 1, runs: [{ run: 'run-1', role: 'lead', startedAt: ago(1), at: null, steps: STEPS }], entries }), ['runs', 'entry', 'entry', 'working', 'live', 'held']);
  // Earlier messages still there: the line that counts them stays right above the oldest one held.
  assert.deepEqual(keys({ state: 'answered', entries: entries.map((entry, index) => ({ ...entry, n: index + 7 })), waiting }), ['runs', 'earlier', 'entry', 'entry', 'waiting']);
  // His agent here: what it said is in time order; a message to it that it has not read yet is
  // last with the others, in the order sent, under the line that says it works.
  const helper = { model: 'Opus 5.5', title: 'Help', working: true, stopped: null, sends: [], approvals: [], entries: [{ role: 'You', at: ago(8), text: 'Help it' }, { role: 'Opus 5.5', lead: true, at: ago(7), text: 'I will.' }, { role: 'You', at: ago(0.5), text: 'And the tests', waiting: true }] };
  const both = app.parts(partRow({ state: 'running', runs: [{ run: 'run-1', role: 'lead', startedAt: ago(1), at: null, steps: STEPS }], entries: [...entries, { role: 'Claude', lead: true, at: ago(0.2), text: 'One more thing.' }], waiting: [{ at: ago(1), text: 'CSV', state: 'turn' }] }), 96, helper);
  assert.deepEqual(both.map(part => part.key.split('\0')[0]), ['runs', 'entry', 'entry', 'here', 'here', 'entry', 'here-working', 'working', 'live', 'waiting', 'here']);
  assert.match(both.at(-1).text, /^You \(starts next\): And the tests$/);
  // One not followed here yet: the message to his agent here is still last.
  const listed = app.parts(partRow({ state: 'answered', entries: [] }, { watched: false }), 96, { ...helper, entries: [helper.entries[2], helper.entries[0], helper.entries[1]] });
  assert.deepEqual(listed.map(part => part.key.split('\0')[0]), ['listed', 'opening', 'here', 'here', 'here']); assert.match(listed.at(-1).text, /^You \(starts next\): And the tests$/);
});

// The app itself, at two sizes.
// A message, or a new session, sent into a project that takes its work by hand waits there for
// a yes. That is not a failure and it is never to be sent again: it says what it waits for, its
// row is not a failed one, and the line under the list says it waits. One another computer sent
// reads as that computer's person. A computer on an ELU that does not say the key (yes) reads
// as before.
test('a session on another computer: what waits for a yes there says so, names who sent it, and is never to be sent again', async () => {
  const OTHER = 'c'.repeat(64), asked = [];
  const status = { key: ME, name: 'ana', teams: [{ id: 'team-1', members: [{ key: ME, name: 'ana', online: true }, { key: BOX, name: 'ana', box: 'my-box', online: true }, { key: OTHER, name: 'ben', box: 'studio', online: true }] }] };
  const app = remoteGlue({ facade: { remoteSessions: () => [] }, peerRead: () => status, peerCommand: async command => { asked.push(command.type); return command.type === 'remoteStart' ? { id: '77777777-7777-4777-8777-777777777777', project: 'shop', waits: true } : { id: command.id, waits: true }; }, chatMessage: ({ title, text }) => `${title}: ${text}`, ink: text => text, colour: false, restMs: 1e9 });
  const entries = [{ role: 'You', at: ago(10), text: 'Fix the report' }, { role: 'Claude', lead: true, at: ago(9), text: 'It is fixed.' }];
  const last = waiting => flat(app.parts(partRow({ state: 'answered', entries, waiting }), 96).at(-1).text);
  const YES = { at: ago(1), text: 'Keep the logo', state: 'blocked', reason: 'Waits for a yes on @my-box.', yes: true };
  assert.equal(last([{ ...YES, computer: ME }]), 'You → @my-box (waits for a yes): Keep the logo Waits for a yes on @my-box.');
  assert.equal(last([YES]), 'You → @my-box (waits for a yes): Keep the logo Waits for a yes on @my-box.');
  assert.equal(last([{ ...YES, computer: OTHER }]), 'ben on @studio → @my-box (waits for a yes): Keep the logo Waits for a yes on @my-box.');
  // One that did not start for another reason still says to send it again, as before.
  assert.equal(last([{ at: ago(1), text: 'Keep the logo', state: 'blocked', reason: 'The model was not available.' }]), 'You → @my-box (blocked): Keep the logo The model was not available. Send it again once that is fixed.');
  // A new session that waits there: its row waits, where one that failed to start is a failed row.
  const badge = view => { const { icon, title } = rowBadge(partRow(view)); return [icon, title]; };
  assert.deepEqual(badge({ state: 'blocked', error: 'Waits for a yes on @my-box.', yes: true, entries: [] }), ['◷', 'on my-box · waits for a yes']);
  assert.deepEqual(badge({ state: 'blocked', error: 'The model was not available.', entries: [] }), ['✗', 'on my-box · blocked']);
  // What the line under the list says once it went.
  assert.equal((await app.start({ key: BOX, name: 'my-box' }, 'List the big files', { permissions: 'ask', place: null })).line, 'Sent to @my-box in shop. It waits for a yes there.');
  assert.equal(await app.send(partRow({ state: 'answered', entries }), 'Keep the logo'), 'Sent to Claude on @my-box. It waits for a yes there.');
  assert.deepEqual(asked, ['remoteStart', 'remoteSend']);
});

function fakePeer({ remote = [] } = {}) {
  const calls = [], record = (name, value) => (...args) => { calls.push([name, ...args]); return typeof value === 'function' ? value(...args) : value; };
  const facade = {
    calls, running: true, channels: [], onTeam: () => true,
    peerStatus: record('peerStatus', () => ({ running: true, stale: false, pid: 1, key: ME, name: 'ana', fingerprint: 'aaaaaaaa', error: null, counters: { direct: 1, relayed: 0, failed: 0 },
      teams: [{ id: 'team-1', name: 'Core', role: 'admin', members: [{ key: ME, fingerprint: 'aaaaaaaa', name: 'ana', role: 'admin', online: true, path: null, lastSeen: ago(0) }, { key: BOX, fingerprint: 'bbbbbbbb', name: 'ana', role: 'member', online: true, path: 'direct', lastSeen: ago(0), box: 'my-box', bots: [] }], channels: [] }] })),
    peerItems: record('peerItems', () => []), teamAgents: record('teamAgents', () => []), tickerEvents: record('tickerEvents', () => []),
    sendPeerCommand: record('sendPeerCommand', command => { facade.last = command; return { id: `command-${calls.length}` }; }), awaitCommand: record('awaitCommand', async () => ({})),
    startPeer: record('startPeer', true), restartStale: record('restartStale', false),
    // The box shares a project with this computer, so it lists its sessions here.
    remoteSessions: () => remote, remoteMachines: () => [{ key: BOX, theirs: true, listedAt: new Date().toISOString(), projects: [], sessions: [] }], projectRepoId: () => null,
    access: { 'team-1': { handling: 'auto', rules: '', root: null, at: null } }, teamAccess: id => facade.access[id] ?? null,
  };
  return facade;
}
async function until(check, message = 'condition', timeout = 10000) {
  const started = Date.now();
  while (!check()) { if (Date.now() - started > timeout) throw new Error(`Timed out waiting for ${message}`); await new Promise(resolve => setTimeout(resolve, 10)); }
}
// One after hook for each test: views close first, then the environment goes back and the folders are removed.
function owned(t) {
  const value = { views: [], files: [] };
  t.after(async () => { let failure = null; for (const close of [...value.views.reverse(), ...value.files.reverse()]) { try { await close(); } catch (error) { failure ??= error; } } if (failure) throw failure; });
  return value;
}
function start(t) {
  const mine = owned(t), p = project({ after: close => mine.files.push(close) });
  const values = { XDG_CONFIG_HOME: path.join(p.parent, 'personal'), ELU_NO_COLOR: '1', TERM: 'xterm-256color' }, previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  Object.assign(process.env, values);
  mine.files.push(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  return { ...p, repo: repository(p.root), mine };
}
async function view(p, { columns, rows, ...options }) {
  const input = new PassThrough(), output = new PassThrough();
  input.isTTY = output.isTTY = true; input.setRawMode = () => {}; output.columns = columns; output.rows = rows;
  let rendered;
  const finished = launchTerminal({ ...options, input, output, refreshMs: 30, startConductor: () => false, onRender: value => { rendered = value; } });
  finished.catch(() => {});
  await until(() => rendered, 'first render');
  p.mine.views.push(async () => {
    let closed = false; finished.then(() => { closed = true; }, () => { closed = true; });
    for (const started = Date.now(); !closed && !rendered.screen.destroyed;) {
      const waited = Date.now() - started;
      if (waited > 10000) { input.destroy(); output.destroy(); throw new Error('The view did not close after its test.'); }
      rendered.panels.ask.cancel();
      if (waited > 3000) process.emit('SIGHUP'); else { rendered.panels.tabs[0].focus(); rendered.screen.emit('keypress', 'q', { name: 'q' }); }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    input.destroy(); output.destroy();
  });
  return { input, output, get current() { return rendered; }, get panels() { return rendered.panels; }, lines() { return rendered.screen.lines.map(row => row.map(cell => cell[1]).join('')); } };
}
// The cursor on the row that matches: its session shows beside the list.
async function onRow(v, pattern) {
  const { board } = v.panels;
  await until(() => board.items.some(item => pattern.test(item.getText())), `the row ${pattern}`);
  board.focus(); board.select(board.items.findIndex(item => pattern.test(item.getText())));
}
// The rows of the pane as the screen shows them, inside its border, and the row the message box starts on.
function onScreen(v) {
  const { chat, ask } = v.panels, lines = v.lines();
  const rows = lines.slice(chat.atop + 1, chat.atop + chat.height - 1).map(row => row.slice(chat.aleft + 1, chat.aleft + chat.width - 1).replace(/┃\s*$/, '').trimEnd());
  return { rows, shown: rows.filter(row => row.trim()), under: chat.atop + chat.height, box: ask.atop };
}

for (const [columns, rows] of [[140, 50], [80, 24]]) for (const [name, scene] of Object.entries(SCENES)) test(`the app at ${columns}x${rows}, a session on another computer: ${name}`, { timeout: 60000 }, async t => {
  const p = start(t), v = await view(p, { columns, rows, repo: p.repo, dashboard: true, peer: fakePeer({ remote: [remoteView(scene.view)] }) });
  await onRow(v, /Fix the report/);
  const { chat, sessionTabs } = v.panels;
  await until(() => flat(chat.getText()).includes(scene.order.at(-1)), 'its chat beside the list');
  const said = chat.getText();
  inOrder(said, scene.order); endsWith(said, scene.last);
  assert.match(flat(said), /^Runs on @my-box in shop\. Type below to write to it there\. Start with @here to ask your agent here\./);
  assert.doesNotMatch(flat(said), /Changes · |d opens them/);
  // Its changes are the tab's name, as for a session here; a session with a Task has its Artifacts tab.
  // What waits there is counted last, and a click on the count shows the first of them.
  assert.equal(sessionTabs.hidden, false); assert.equal(sessionTabs.getText().trim(), `${scene.view.diff ? 'Chat   Changes 2' : 'Chat   Changes'}${scene.view.plan && scene.view.plan.state !== 'rejected' ? '   Artifacts' : ''}${scene.view.waiting?.length ? `   ${scene.view.waiting.length} waiting` : ''}`);
  // On the screen: the pane ends with it, and the message box starts right under the pane.
  const screen = onScreen(v); assert.ok(screen.box >= screen.under && screen.box - screen.under <= 1, 'the message box is under the pane, after the status row at most');
  assert.ok(flat(screen.shown.join('\n')).endsWith(scene.last), `the pane on the screen does not end with "${scene.last}":\n${screen.rows.join('\n')}`);
  // A chat longer than the pane is at its end: the row above the box's border is its last row.
  if (rowsOf(said).length > chat.height) assert.ok(scene.last.endsWith(screen.rows.at(-1).trim().split(/\s+/).at(-1)), `the last row of the pane is not the end of the chat:\n${screen.rows.join('\n')}`);
});

// A session here in the same four scenes, built as the runner leaves one: its replies in its
// runs' logs, its Task in its plan file, what waits in the project's requests.
const say = content => ({ type: 'assistant', message: { id: 'm', role: 'assistant', content: [content] }, parent_tool_use_id: null, session_id: 's' });
const done = id => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'out' }] } });
const logged = (file, rows) => fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
function localSession(p, { state, replies = [], asked = [], live = false, plan = null, waiting = [], aside = [] }) {
  const id = '4', { repo, worktree } = liveTask(p.root, { id, goal: 'Fix the report', state: 'ready' }), dir = taskDir(repo, id);
  fs.mkdirSync(dir, { recursive: true });
  const runs = replies.map(([minutes, text], index) => { const logFile = path.join(dir, `lead-${index + 1}.log`); logged(logFile, [{ type: 'system', subtype: 'init', model: 'claude-opus-5-5' }, { type: 'result', structured_output: { outcome: 'done', summary: text } }]); return { role: 'lead', vendor: 'claude', logFile, code: 0, startedAt: ago(minutes + 0.2), at: ago(minutes) }; });
  const working = {};
  if (live) {
    const activeLog = path.join(dir, 'lead-live.log');
    logged(activeLog, [{ type: 'system', subtype: 'init', model: 'claude-opus-5-5' }, say({ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: path.join(worktree, 'src', 'report.mjs') } }), done('t1'), say({ type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'npm test', description: 'Run tests' } })]);
    Object.assign(working, { activeRole: 'lead', activeSince: ago(1), activeLog, owner: { pid: process.pid, identity: processIdentity(process.pid) } });
    p.mine.files.push(lock(repo, `task-${id}`));
  }
  saveTask(repo, { ...readTask(repo, id), permissions: 'ask', state, runs, messages: [{ at: ago(10), text: 'Fix the report' }, ...asked.map(([minutes, text]) => ({ at: ago(minutes), text }))], ...working });
  if (plan) {
    proposeTask(repo, id, { title: TASK.title, description: TASK.description, goal: TASK.goal, objectives: TASK.objectives, priority: 'high', severity: 'low' });
    if (plan.approved) approveTask(repo, id);
    // It was proposed when the reply that holds it was written, not when this test wrote it.
    const kept = JSON.parse(fs.readFileSync(planFile(repo, id), 'utf8'));
    for (const row of kept.tasks) Object.assign(row, { proposedAt: ago(plan.minutes), ...(plan.approved ? { approvedAt: ago(plan.minutes) } : {}) });
    fs.writeFileSync(planFile(repo, id), JSON.stringify(kept));
  }
  for (const [minutes, text] of waiting) saveRequest(p.root, text, null, { state: 'queued', priority: 0, continuationTaskId: id, attempts: 0, notBefore: null, queuedAt: ago(minutes), createdAt: ago(minutes) });
  // A question answered beside the running turn, kept beside its record while that turn holds it.
  aside.forEach(([minutes, message, text], index) => saveAside(repo, id, { request: `aside-${index + 1}`, message, bot: null, askedAt: ago(minutes), at: ago(minutes - 0.1), runs: [], text, who: 'Opus 5.5', kind: 'question', shown: true }));
  return repo;
}
const HERE = {
  'a finished session with a Task and changes and one waiting message': {
    make: { state: 'ready', replies: [[9.5, 'Here is the Task for it.'], [5, 'Done. The totals add up.']], plan: { minutes: 9.4, approved: true }, waiting: [[0.1, 'Also update the docs']] },
    order: ['Fix the report', 'Here is the Task for it.', 'Task · approved', 'Done. The totals add up.', '(starts next)', 'Also update the docs'] },
  'a working session with steps and one waiting message': {
    make: { state: 'running', live: true, replies: [[9, 'Here is the Task for it.']], plan: { minutes: 8.9, approved: true }, asked: [[1, 'Go on with it']], waiting: [[0.1, 'Use CSV for it']] },
    // The row's tag gives way to its short form where it and the time do not fit on one row:
    // at 80 columns from 10:00 to 12:59, when the time takes one more column.
    order: ['Fix the report', 'Here is the Task for it.', 'Task · approved', 'Go on with it', 'is working', '1 earlier step · ctrl+o shows all', 'Run: npm test', ['(read or answered in a moment)', '(read or answered soon)'], 'Use CSV for it'] },
  'a working session with steps and a message answered beside its turn': {
    make: { state: 'running', live: true, replies: [[9, 'Here is the Task for it.']], plan: { minutes: 8.9, approved: true }, asked: [[1, 'Go on with it']], aside: [[0.3, 'How far are you?', 'Two of three steps are done.']] },
    order: ['Fix the report', 'Here is the Task for it.', 'Task · approved', 'Go on with it', 'is working', '1 earlier step · ctrl+o shows all', 'Run: npm test', 'How far are you?', 'beside the turn', 'Two of three steps are done.', 'Answered beside the running turn'] },
  'two waiting messages': {
    make: { state: 'answered', replies: [[9, 'It is fixed.']], waiting: [[2, 'First of the two'], [1, 'Second of the two']] },
    order: ['Fix the report', 'It is fixed.', '(starts next)', 'First of the two', '(starts next)', 'Second of the two'] },
  'a Task that waits for approval with nothing after it': {
    make: { state: 'answered', replies: [[9.5, 'Here is the Task for it.']], plan: { minutes: 9.4, approved: false } },
    order: ['Fix the report', 'Here is the Task for it.', 'Task · waits for your approval', 'Fix the report totals'], last: 'or type what to change' },
};

for (const [columns, rows] of [[140, 50], [80, 24]]) for (const [name, scene] of Object.entries(HERE)) test(`the app at ${columns}x${rows}, a session here: ${name}`, { timeout: 60000 }, async t => {
  const p = start(t); localSession(p, scene.make);
  const v = await view(p, { columns, rows, repo: p.repo, dashboard: true, peer: fakePeer() });
  await onRow(v, /Fix the report/);
  const { chat } = v.panels, waiting = (scene.make.waiting ?? []).map(([, text]) => text);
  await until(() => shows(flat(chat.getText()), scene.order.at(-1)) && shows(flat(chat.getText()), scene.order.at(-2)), 'its chat beside the list');
  const said = chat.getText(), rest = inOrder(said, scene.order);
  // A session here has no line of its chat for its changes either.
  assert.doesNotMatch(flat(said), /Changes · |d opens them/);
  if (scene.last) endsWith(said, scene.last);
  // Under his last waiting message: only what says when it goes and the keys for it. No Task, no steps, no reply.
  else assert.doesNotMatch(rest, /Task ·|is working|Read: |Run: |Objectives|Claude|Opus|Checks complete|\(waiting\)|You \(/, `something is drawn under what he sent last:\n${said}`);
  // In the order he sent them, each once, and none says only that it waits.
  for (const text of waiting) assert.equal(said.split(text).length - 1, 1, `"${text}" is not shown once:\n${said}`);
  assert.doesNotMatch(said, /\(waiting\)/);
  // On the screen: the pane ends with the end of the chat, and the message box starts right under it.
  const screen = onScreen(v), end = rowsOf(said).at(-1).trim().split(/\s+/).at(-1); assert.ok(screen.box >= screen.under && screen.box - screen.under <= 1, 'the message box is under the pane, after the status row at most');
  assert.ok(screen.shown.at(-1).trim().endsWith(end), `the pane on the screen does not end with the end of the chat ("${end}"):\n${screen.rows.join('\n')}`);
});

// An entry from the other computer that says no time: an ELU there up to 0.1.19 sent a bot's
// review with none, and the pane drew it above the first message. It goes after the entry it
// came after, and a Task proposed before it is still drawn above it.
test('an entry from the other computer that says no time is drawn after the entry it came after, never above the first message', () => {
  const app = glue(), review = { role: '@reviewer · review 1', at: null, text: 'Looks right.', bot: 'reviewer' };
  const said = entries => app.parts(partRow({ state: 'answered', entries }), 96).map(part => part.text).join('\n\n');
  const you = [{ role: 'You', at: ago(10), text: 'Fix the report' }, { role: 'Claude', lead: true, at: ago(9), text: 'I looked at it.' }];
  inOrder(said([...you, review, { role: 'You', at: ago(5), text: 'Go on' }]), ['Runs on @my-box', 'Fix the report', 'I looked at it.', 'Looks right.', 'Go on']);
  // Sent first, it is still under the first message.
  inOrder(said([review, ...you]), ['Runs on @my-box', 'Fix the report', 'Looks right.', 'I looked at it.']);
  // Sent last, it is last, and a Task proposed before it stays above it.
  const parts = app.parts(partRow({ state: 'answered', plan: approved(ago(9.5)), entries: [...you, review] }), 96);
  assert.deepEqual(parts.map(part => part.key.split('\0')[0]), ['runs', 'entry', 'task', 'entry', 'entry']); assert.match(parts.at(-1).text, /Looks right\.$/);
  const at = seconds => new Date(Date.UTC(2026, 10, 13, 9, 0, seconds)).toISOString();
  assert.equal(taskPlace([{ at: at(0) }, { at: at(10) }, { at: at(20) }, { at: null }], { by: 'lead', proposedAt: at(15) }), 2);
  assert.equal(taskPlace([{ at: at(0) }, { at: at(10) }, { at: null }, { at: at(20) }], { by: 'lead', proposedAt: at(15) }), 3);
});

// The window made smaller or larger: a chat longer than its pane, at its end, stays at its
// end, so the newest message stays in view. One the owner scrolled up stays where he put it.
const pause = ms => new Promise(done => setTimeout(done, ms));
const resizeTo = async (v, columns, rows) => { v.output.columns = columns; v.output.rows = rows; v.output.emit('resize'); await until(() => v.current.screen.width === columns && v.current.screen.height === rows, `${columns}x${rows}`); await pause(200); };
// The last row the pane shows on the screen, and the last row of its chat.
const ends = v => { const said = rowsOf(v.panels.chat.getText()), screen = onScreen(v); return { shown: screen.shown.at(-1)?.trim() ?? '', last: said.at(-1)?.trim() ?? '' }; };
const LINES = 'The report adds every row and keeps its totals in cents, so nothing is rounded on the way.';
const LONG = {
  here: { state: 'answered', replies: Array.from({ length: 30 }, (_, index) => [9 - index * 0.3, `Reply ${index + 1}. ${LINES} ${LINES}`]), asked: Array.from({ length: 29 }, (_, index) => [8.85 - index * 0.3, `Question ${index + 2} about the totals.`]), waiting: [[0.1, 'Also update the docs']] },
  remote: { state: 'answered', waiting: [{ at: ago(0), text: 'Also update the docs', state: 'queued' }], entries: Array.from({ length: 60 }, (_, index) => index % 2 ? { role: 'Claude', lead: true, at: ago(9 - index * 0.15), text: `Reply ${index}. ${LINES} ${LINES}` } : { role: 'You', at: ago(9 - index * 0.15), text: `Question ${index + 1} about the totals.` }) },
};
for (const kind of ['here', 'remote']) test(`a chat longer than its pane, at its end, stays at its end when the window is made smaller or larger: a session ${kind === 'here' ? 'here' : 'on another computer'}`, { timeout: 90000 }, async t => {
  const p = start(t); if (kind === 'here') localSession(p, LONG.here);
  const v = await view(p, { columns: 140, rows: 50, repo: p.repo, dashboard: true, peer: fakePeer(kind === 'here' ? {} : { remote: [remoteView(LONG.remote)] }) });
  await onRow(v, /Fix the report|Question 1/);
  const { chat } = v.panels;
  await until(() => flat(chat.getText()).includes('Also update the docs'), 'its chat'); await pause(200);
  assert.ok(rowsOf(chat.getText()).length > 2 * chat.height, 'the chat is longer than the pane');
  let end = ends(v); assert.equal(end.shown, end.last, `not at its end at 140x50:\n${onScreen(v).rows.join('\n')}`);
  for (const [columns, rows] of [[80, 24], [140, 50], [100, 30], [80, 24], [120, 40], [90, 26]]) {
    await resizeTo(v, columns, rows); end = ends(v);
    assert.equal(end.shown, end.last, `not at its end at ${columns}x${rows}:\n${onScreen(v).rows.join('\n')}`);
  }
  // Made too small to draw, in both directions or in one, and back: still at its end.
  for (const [columns, rows] of [[40, 10], [79, 10], [40, 20], [60, 24], [80, 12]]) {
    await resizeTo(v, columns, rows); await resizeTo(v, 80, 24); end = ends(v);
    assert.equal(end.shown, end.last, `not at its end after ${columns}x${rows}:\n${onScreen(v).rows.join('\n')}`);
  }
  await resizeTo(v, 140, 50); chat.focus(); v.input.write('\x1b[5~'); await pause(200); v.input.write('\x1b[5~'); await pause(200);
  const first = flat(onScreen(v).shown[0]).split(' ').slice(0, 4).join(' ');
  assert.notEqual(ends(v).shown, ends(v).last, 'paged up');
  for (const [columns, rows] of [[80, 24], [120, 40], [140, 50]]) {
    await resizeTo(v, columns, rows); end = ends(v);
    assert.notEqual(end.shown, end.last, `back at the end at ${columns}x${rows}, though he paged up`);
    assert.ok(flat(onScreen(v).shown.join('\n')).includes(first), `"${first}" left the pane at ${columns}x${rows}:\n${onScreen(v).rows.join('\n')}`);
  }
  // And after the window was too small to draw.
  await resizeTo(v, 40, 10); await resizeTo(v, 140, 50); end = ends(v);
  assert.notEqual(end.shown, end.last, 'back at the end after 40x10, though he paged up');
  assert.ok(flat(onScreen(v).shown.join('\n')).includes(first), `"${first}" left the pane after 40x10:\n${onScreen(v).rows.join('\n')}`);
});

// While a session here works: nothing is drawn under the owner's waiting message, and the
// hint that a message goes any time and /stop stops the turn is in the key bar under the box.
for (const [columns, rows] of [[140, 50], [80, 24]]) test(`the app at ${columns}x${rows}, a working session here: /stop is named under the message box, not between the steps and a waiting message`, { timeout: 60000 }, async t => {
  const p = start(t); localSession(p, HERE['a working session with steps and one waiting message'].make);
  const v = await view(p, { columns, rows, repo: p.repo, dashboard: true, peer: fakePeer() });
  await onRow(v, /Fix the report/);
  const { chat, ask, keys } = v.panels;
  await until(() => flat(chat.getText()).includes('Use CSV for it') && flat(chat.getText()).includes('Run: npm test'), 'its chat beside the list');
  const said = flat(chat.getText());
  assert.doesNotMatch(said, /type a message any time|\/stop to stop/, `a hint is drawn in the chat:\n${chat.getText()}`);
  assert.doesNotMatch(said.slice(said.indexOf('Run: npm test'), said.search(/\(read or answered (?:in a moment|soon)\)/)), /\/stop|message/, 'something is between the live steps and the waiting message');
  ask.focus();
  await until(() => /(?:^| {2})\/stop stop(?: {2}|$)/.test(keys.getText().trim()), `/stop in the key bar: ${keys.getText().trim()}`);
  assert.ok(keys.getText().trim().length <= columns - 2, 'the key bar fits');
});

// The Changes tab of a session here counts its changes without the owner having opened them,
// as one on another computer does. Git is asked when the session shows and when its state
// changes, not at each draw; with no changes the tab has no count.
// Who did what, by computer: a message another computer on the shared project sent into a
// session here (its key, computer) reads as that computer's person on that computer, here as on
// every other computer; one typed here, or one this computer sent, reads You.
test('a message another computer sent into a session here reads as its person on that computer, and one typed here reads You', { timeout: 60000 }, async t => {
  const p = start(t), repo = localSession(p, { state: 'answered', replies: [[9, 'It is fixed.']], asked: [[5, 'And the header too'], [4, 'Keep the logo']] });
  const task = readTask(repo, '4');
  saveTask(repo, { ...task, messages: task.messages.map(row => row.text === 'And the header too' ? { ...row, computer: BOX } : row.text === 'Keep the logo' ? { ...row, computer: ME } : row) });
  const v = await view(p, { columns: 140, rows: 50, repo: p.repo, dashboard: true, peer: fakePeer() });
  await onRow(v, /Fix the report/);
  await until(() => v.lines().some(line => line.includes('Keep the logo')), 'the chat shows');
  const shown = v.lines().map(line => line.slice(42)).join('\n');
  assert.match(shown, /ana on @my-box[^\n]*\n[^\n]*And the header too/);
  assert.match(shown, /You  [^\n]*\n[^\n]*Keep the logo/);
  assert.match(shown, /You  [^\n]*\n[^\n]*Fix the report/);
});

// A message, or a new session, that another computer on the shared project sent into a project
// that takes its work by hand waits here for this computer's yes. It reads as that computer's
// person, never as You or as a saved request of the owner's own: r says yes, and Enter does not
// bring its text into the message box to be sent again.
test('what another computer sent that waits for a yes here names that computer, r says yes, and nothing is to be sent again', { timeout: 60000 }, async t => {
  const p = start(t); localSession(p, { state: 'answered', replies: [[9, 'It is fixed.']] });
  const from = { priority: 0, attempts: 0, notBefore: null, computer: BOX, state: 'waiting' };
  saveRequest(p.root, 'Keep the logo', null, { ...from, continuationTaskId: '4', queuedAt: ago(2), createdAt: ago(2) });
  saveRequest(p.root, 'List the big files', null, { ...from, queuedAt: ago(1), createdAt: ago(1) });
  const v = await view(p, { columns: 140, rows: 50, repo: p.repo, dashboard: true, peer: fakePeer() });
  const { chat, keys, status, ask } = v.panels;
  // Into a session here.
  await onRow(v, /Fix the report/);
  await until(() => flat(chat.getText()).includes('Keep the logo'), 'the chat shows');
  assert.match(flat(chat.getText()), /ana on @my-box \(waits for your yes\)[^]*Keep the logo Yes · Dismiss · Reply$/);
  assert.doesNotMatch(flat(chat.getText()), /You \(saved\)|sends it again/);
  await until(() => /enter open {2}r yes {2}s remove/.test(keys.getText()), `its keys: ${keys.getText()}`);
  // A new session.
  await onRow(v, /List the big files/);
  await until(() => flat(chat.getText()).includes('List the big files'), 'the request shows');
  assert.match(flat(chat.getText()), /^ana on @my-box \(waits for your yes\)[^]*List the big files In Sessions, r starts it and c removes it\.$/);
  assert.doesNotMatch(flat(chat.getText()), /Saved request|Send it to retry/);
  // Its title is its first words, as its row reads, never "saved request".
  await until(() => /· {2}List the big files$/.test(v.panels.header.getText().trim()), `its title: ${v.panels.header.getText()}`);
  assert.doesNotMatch(v.panels.header.getText(), /saved request/);
  await until(() => /enter open {2}r yes {2}c remove/.test(keys.getText()), `its keys: ${keys.getText()}`);
  // r from the list is named first, as every row key is, and Enter does it.
  v.input.write('r');
  await until(() => /enter says yes/.test(keys.getText()), 'what r does').catch(error => { throw new Error(`${error.message}: ${keys.getText()}`); });
  v.input.write('\r');
  await until(() => /You said yes\. It starts next\./.test(status.getText()) && pendingRequests(p.root).find(row => row.goal === 'List the big files')?.state === 'queued', 'the yes').catch(error => { throw new Error(`${error.message}: ${status.getText()} | ${keys.getText()} | ${JSON.stringify(pendingRequests(p.root).map(row => [row.goal, row.state]))}`); });
  // Enter opens the session, and what waits in it stays out of the message box.
  await onRow(v, /Fix the report/);
  await until(() => /r yes/.test(keys.getText()), 'its row again');
  v.input.write('\r'); await pause(400);
  assert.equal(ask.getValue(), ''); assert.doesNotMatch(status.getText(), /Saved request restored/);
});

test('the Changes tab of a session here counts its changes without being opened, and again when its state changes', { timeout: 60000 }, async t => {
  const p = start(t), repo = localSession(p, { state: 'answered', replies: [[9, 'It is fixed.']] }), worktree = readTask(repo, '4').worktree;
  const v = await view(p, { columns: 140, rows: 50, repo: p.repo, dashboard: true, peer: fakePeer() });
  await onRow(v, /Fix the report/);
  const { sessionTabs, changes } = v.panels, tab = () => sessionTabs.getText().trim();
  await until(() => tab() === 'Chat   Changes 1', `the tab counts its one changed file: "${tab()}"`);
  assert.equal(changes.hidden, true, 'its Changes were never opened');
  // A file changes while nothing about the session does: the tab is not read again on each draw.
  fs.writeFileSync(path.join(worktree, 'src', 'extra.mjs'), 'export const extra = 1;\n');
  await pause(1200); assert.equal(tab(), 'Chat   Changes 1');
  // Its state changes: read again.
  saveTask(repo, { ...readTask(repo, '4'), state: 'ready' });
  await until(() => tab() === 'Chat   Changes 2', `counted again when its state changed: "${tab()}"`);
  // No changes left: no count.
  fs.rmSync(path.join(worktree, 'src', 'extra.mjs')); git(worktree, ['checkout', '--', '.']);
  saveTask(repo, { ...readTask(repo, '4'), state: 'answered' });
  await until(() => tab() === 'Chat   Changes', `no count with no changes: "${tab()}"`);
});

// The tab's count of a session here, read without its Changes open, is what the session itself
// changed (lib/session-work.mjs): one that moved to a newer main and committed on a branch of
// its own is not counted the files other people landed on main in between.
test('the Changes tab of a session here that moved to a newer main counts only its own work, without being opened', { timeout: 60000 }, async t => {
  const p = start(t), repo = localSession(p, { state: 'answered', replies: [[9, 'It is fixed.']] }), worktree = readTask(repo, '4').worktree;
  const v = await view(p, { columns: 140, rows: 50, repo: p.repo, dashboard: true, peer: fakePeer() });
  await onRow(v, /Fix the report/);
  const { sessionTabs, changes } = v.panels, tab = () => sessionTabs.getText().trim();
  await until(() => tab() === 'Chat   Changes 1', `its one changed file: "${tab()}"`);
  // Other people land forty files on main. The session moves to that main, on a branch of its own, and commits one file there.
  for (let at = 0; at < 40; at++) fs.writeFileSync(path.join(p.root, `landed-${at}.txt`), `landed ${at}\n`);
  git(p.root, ['add', '-A']); git(p.root, ['commit', '-q', '-m', 'Land forty files']);
  git(worktree, ['checkout', '-q', '-b', 'fix/report-rows', 'main']);
  fs.writeFileSync(path.join(worktree, 'src', 'rows.mjs'), 'export const rows = [];\n'); git(worktree, ['add', 'src/rows.mjs']); git(worktree, ['commit', '-q', '-m', 'Add the rows']);
  assert.equal(git(worktree, ['diff', '--name-only', readTask(repo, '4').base, '--']).stdout.split('\n').filter(Boolean).length, 42, 'its folder against the commit it started from holds the forty too');
  saveTask(repo, { ...readTask(repo, '4'), state: 'ready' });
  await until(() => tab() === 'Chat   Changes 2', `its own two files when its state changed: "${tab()}"`);
  await pause(1200); assert.equal(tab(), 'Chat   Changes 2');
  assert.equal(changes.hidden, true, 'its Changes were never opened');
});

test('the Changes tab of a session here counts a commit made in its folder between turns, at the next draw', { timeout: 60000 }, async t => {
  const p = start(t), repo = localSession(p, { state: 'answered', replies: [[9, 'It is fixed.']] }), worktree = readTask(repo, '4').worktree;
  const v = await view(p, { columns: 140, rows: 50, repo: p.repo, dashboard: true, peer: fakePeer() });
  await onRow(v, /Fix the report/);
  const { sessionTabs, changes } = v.panels, tab = () => sessionTabs.getText().trim();
  await until(() => tab() === 'Chat   Changes 1', `its one changed file: "${tab()}"`);
  // Between turns, with nothing about the session's state changing, a second file is committed in its folder.
  fs.writeFileSync(path.join(worktree, 'src', 'rows.mjs'), 'export const rows = [];\n'); git(worktree, ['add', 'src/rows.mjs']); git(worktree, ['commit', '-q', '-m', 'Add the rows']);
  await pause(2000); v.current.screen.emit('resize');
  await pause(1200); assert.equal(tab(), 'Chat   Changes 1', 'a fresh count is not read again on every draw');
  await pause(8000); v.current.screen.emit('resize');
  await until(() => tab() === 'Chat   Changes 2', `the commit counts once the count is ten seconds old and the screen changes: "${tab()}"`);
  assert.equal(changes.hidden, true, 'its Changes were never opened');
});

// Its bots' reviews beside its turns join its record as runs, most of a busy session's runs, and
// change nothing in its folder: the tab is not read again for them, only when a run that can
// change its folder ends.
test('the Changes tab of a session here is not read again when its bots\' reviews join its record, and is when a run of its own ends', { timeout: 60000 }, async t => {
  const p = start(t), repo = localSession(p, { state: 'answered', replies: [[9, 'It is fixed.']] }), worktree = readTask(repo, '4').worktree, dir = taskDir(repo, '4');
  const v = await view(p, { columns: 140, rows: 50, repo: p.repo, dashboard: true, peer: fakePeer() });
  await onRow(v, /Fix the report/);
  const { sessionTabs, changes } = v.panels, tab = () => sessionTabs.getText().trim();
  await until(() => tab() === 'Chat   Changes 1', `its one changed file: "${tab()}"`);
  fs.writeFileSync(path.join(worktree, 'src', 'extra.mjs'), 'export const extra = 1;\n');
  // Two of its bots review a pull request of its, and their runs join its record.
  const reviews = ['pair', 'advisor'].map(name => { const logFile = path.join(dir, `bot-${name}-review.log`); logged(logFile, []); return { role: `bot:${name}`, vendor: 'claude', logFile, code: 0, startedAt: ago(0.5), at: ago(0.4), pullReview: true }; });
  saveTask(repo, { ...readTask(repo, '4'), runs: [...readTask(repo, '4').runs, ...reviews] });
  await pause(1200); v.current.screen.emit('resize');
  await pause(1200); assert.equal(tab(), 'Chat   Changes 1', 'its bots\' reviews do not read the count again');
  // A run of the model ends, and its state stays the same: read again.
  const logFile = path.join(dir, 'lead-2.log'); logged(logFile, [{ type: 'system', subtype: 'init', model: 'claude-opus-5-5' }, { type: 'result', structured_output: { outcome: 'done', summary: 'The extra file is in.' } }]);
  saveTask(repo, { ...readTask(repo, '4'), runs: [...readTask(repo, '4').runs, { role: 'lead', vendor: 'claude', logFile, code: 0, startedAt: ago(0.3), at: ago(0.2) }] });
  await until(() => tab() === 'Chat   Changes 2', `counted again when a run of its own ended: "${tab()}"`);
  assert.equal(changes.hidden, true, 'its Changes were never opened');
});

// A chat reads in time order, a message that still waits included: one sent days ago that
// waits for a yes, or did not run, sits where it was sent, above the replies that came after
// it, never under them. Only what was sent after the last reply ends the chat.
test('a message that waits for a yes, sent before the last reply, sits at its time in a session here', { timeout: 60000 }, async t => {
  const p = start(t); localSession(p, { state: 'answered', replies: [[9, 'It is fixed.'], [1, 'And the header is checked.']] });
  saveRequest(p.root, 'Keep the logo', null, { priority: 0, attempts: 0, notBefore: null, computer: BOX, state: 'waiting', continuationTaskId: '4', queuedAt: ago(5), createdAt: ago(5) });
  const v = await view(p, { columns: 140, rows: 50, repo: p.repo, dashboard: true, peer: fakePeer() });
  await onRow(v, /Fix the report/);
  const { chat } = v.panels;
  await until(() => flat(chat.getText()).includes('Keep the logo') && flat(chat.getText()).includes('And the header is checked.'), 'the chat shows');
  inOrder(chat.getText(), ['It is fixed.', 'ana on @my-box (waits for your yes)', 'Keep the logo', 'Yes · Dismiss · Reply', 'And the header is checked.']);
  endsWith(chat.getText(), 'And the header is checked.');
});

test('a message that waits on another computer, sent before the last reply there, sits at its time', () => {
  const app = glue();
  const scene = { state: 'answered', waiting: [{ at: ago(5), text: 'Keep the logo', state: 'blocked', yes: true }, { at: ago(0.5), text: 'Also the footer', state: 'queued' }],
    entries: [{ role: 'You', at: ago(10), text: 'Fix the report' }, { role: 'Claude', lead: true, at: ago(9), text: 'It is fixed.' }, { role: 'Claude', lead: true, at: ago(1), text: 'And the header is checked.' }] };
  const parts = app.parts(partRow(scene), 96), said = parts.map(part => part.text).join('\n\n');
  inOrder(said, ['It is fixed.', 'waits for a yes', 'Keep the logo', 'And the header is checked.', 'Also the footer']);
  assert.deepEqual(parts.filter(part => part.key.startsWith('waiting')).map(part => part.text.split('\n')[0].replace(/^.*\): /, '')), ['Keep the logo', 'Also the footer']);
  assert.equal(parts.at(-1).key.split('\0')[0], 'waiting', 'what was sent after the last reply ends the pane');
});

// Under each message that waits in the chat: Yes, Dismiss and Reply, each a word to click.
// Reply makes the message box answer whoever sent it; the answer shows in the chat as his, the
// message it answers does not run, and the session's model never reads it. The session's tabs
// count the messages that wait.
const clickWord = (v, nth, word) => {
  const rows = v.lines().map((line, y) => ({ line, y })).filter(({ line }) => /(?:Yes|Send again) · Dismiss/.test(line));
  const { line, y } = rows[nth], x = line.indexOf(word, line.search(/(?:Yes|Send again) · Dismiss/));
  v.panels.chat.emit('click', { x: x + 1, y });
};
test('Yes, Dismiss and Reply under messages that wait for a yes do what they say, and the tabs count what waits', { timeout: 60000 }, async t => {
  const p = start(t), repo = localSession(p, { state: 'answered', replies: [[9, 'It is fixed.'], [1, 'And the header is checked.']] });
  const from = { priority: 0, attempts: 0, notBefore: null, computer: BOX, state: 'waiting', continuationTaskId: '4' };
  saveRequest(p.root, 'Keep the logo', null, { ...from, queuedAt: ago(5), createdAt: ago(5) });
  saveRequest(p.root, 'Drop the footer', null, { ...from, queuedAt: ago(4), createdAt: ago(4) });
  saveRequest(p.root, 'Use the old colours', null, { ...from, queuedAt: ago(3), createdAt: ago(3) });
  const v = await view(p, { columns: 140, rows: 50, repo: p.repo, dashboard: true, peer: fakePeer() });
  await onRow(v, /Fix the report/);
  const { chat, sessionTabs, ask } = v.panels, state = goal => pendingRequests(p.root).find(row => row.goal === goal)?.state;
  await until(() => flat(chat.getText()).includes('Use the old colours'), 'the chat shows');
  await until(() => /3 waiting/.test(sessionTabs.getText()), `the count: ${sessionTabs.getText()}`);
  // Dismiss takes the second away.
  clickWord(v, 1, 'Dismiss');
  await until(() => state('Drop the footer') === undefined, 'Dismiss');
  await until(() => !flat(chat.getText()).includes('Drop the footer'), 'it leaves the chat');
  // Yes queues the first.
  clickWord(v, 0, 'Yes');
  await until(() => state('Keep the logo') === 'queued', 'Yes');
  // Reply answers the last: the box says whom it answers, and Esc would leave it.
  await until(() => v.lines().filter(line => /Yes · Dismiss/.test(line)).length === 1, 'one left to answer');
  clickWord(v, 0, 'Reply');
  await until(() => /Reply to ana on @my-box/.test(ask._label?.getText?.() ?? ''), `the box: ${ask._label?.getText?.()}`);
  ask.setValue('Already done in #12'); v.input.write('\r');
  await until(() => state('Use the old colours') === undefined, 'the reply takes the message away');
  await until(() => /You → ana on @my-box[^]*Already done in #12/.test(flat(chat.getText())), `the reply in the chat:\n${chat.getText()}`);
  assert.ok(!(readTask(repo, '4').messages ?? []).some(row => String(row.text).includes('Already done')), 'the reply is not a message to the session');
  assert.match(fs.readFileSync(path.join(taskDir(repo, '4'), 'replies.jsonl'), 'utf8'), /"who":"ana on @my-box"/);
});

test('a click on the count of messages that wait shows the first of them at the top of the chat', { timeout: 60000 }, async t => {
  const LINES = 'The totals add up now, and each row shows the right number of items in it.';
  const p = start(t); localSession(p, { state: 'answered', replies: Array.from({ length: 24 }, (_, index) => [9 - index * 0.3, `Reply ${index + 1}. ${LINES} ${LINES}`]) });
  saveRequest(p.root, 'Keep the logo', null, { priority: 0, attempts: 0, notBefore: null, computer: BOX, state: 'waiting', continuationTaskId: '4', queuedAt: ago(8), createdAt: ago(8) });
  const v = await view(p, { columns: 140, rows: 30, repo: p.repo, dashboard: true, peer: fakePeer() });
  await onRow(v, /Fix the report/);
  const { sessionTabs } = v.panels;
  await until(() => /1 waiting/.test(sessionTabs.getText()), `the count: ${sessionTabs.getText()}`);
  await until(() => onScreen(v).shown.some(row => row.includes('Reply 24.')), 'the chat at its end');
  assert.ok(!onScreen(v).shown.some(row => row.includes('waits for your yes')), 'the message that waits is above, out of sight');
  sessionTabs.emit('click', { x: sessionTabs.aleft + sessionTabs.getText().indexOf('1 waiting'), y: sessionTabs.atop });
  await until(() => onScreen(v).shown[0]?.includes('ana on @my-box (waits for your yes)'), `the first row of the chat:\n${onScreen(v).rows.join('\n')}`);
});

// What ELU wrote in the owner's place is not his to send again (lib/elu-sent.mjs approvalText,
// writtenByElu): ↑ in the message box of a session here brings back what he typed, never the
// message an approval of a Task starts its work with, or a note ELU sent the session by itself.
test("↑ in a session here brings back only what the owner typed: never an approval of a Task, a mode's approval or a note of ELU's", { timeout: 60000 }, async t => {
  const p = start(t); localSession(p, { state: 'answered', replies: [[9, 'Here is the Task for it.'], [2, 'Done.']], asked: [[8, 'Approved the Task: Fix the report totals'], [6, 'Also trim spaces'], [5, 'Approve for me approved the Task: Fix the report totals'], [4, KEEP_GOING_TEXT]] });
  const v = await view(p, { columns: 140, rows: 50, repo: p.repo, dashboard: true, peer: fakePeer() });
  await onRow(v, /Fix the report/);
  const { ask } = v.panels;
  v.input.write('\r'); await until(() => v.current.screen.focused === ask && v.current.session === '4', 'the message box of the session');
  const seen = [];
  for (let press = 0; press < 6; press++) {
    v.input.write('\x1b[A'); await pause(200);
    if (v.current.screen.focused !== ask || ask.getValue() === seen.at(-1)) break;
    seen.push(ask.getValue());
  }
  assert.deepEqual(seen, ['Also trim spaces', 'Fix the report']);
});

// A message sent after a /model with words waits behind it for the turn to end (lib/workspace.mjs
// typedFront): the running turn does not read it, and its row says it starts when that turn ends.
test('a message sent after a /model message waits for the running turn to end, and its row says so', { timeout: 60000 }, async t => {
  const p = start(t), repo = localSession(p, { state: 'running', live: true, replies: [[9, 'Here is the Task for it.']], asked: [[1, 'Go on with it']] });
  saveTask(repo, { ...readTask(repo, '4'), activeInbox: true });
  const queued = { state: 'queued', priority: 0, continuationTaskId: '4', attempts: 0, notBefore: null, typed: true };
  const model = saveRequest(p.root, 'Check the test file too', null, { ...queued, model: { vendor: 'claude', model: 'sonnet' }, queuedAt: ago(0.3), createdAt: ago(0.3) });
  saveRequest(p.root, 'And the README', null, { ...queued, queuedAt: ago(0.2), createdAt: ago(0.2) });
  const v = await view(p, { columns: 140, rows: 50, repo: p.repo, dashboard: true, peer: fakePeer() });
  await onRow(v, /Fix the report/);
  const { chat } = v.panels, ENDS = /\((?:starts when this turn ends|starts next turn)\)/;
  await until(() => flat(chat.getText()).includes('And the README'), 'its chat');
  const said = flat(chat.getText()), readme = said.slice(said.indexOf('Check the test file too') + 'Check the test file too'.length);
  assert.doesNotMatch(said, /going to the (?:running )?turn|reads it at its next step/, `a message behind the /model one is said to go to the running turn:\n${chat.getText()}`);
  assert.match(readme, ENDS); assert.match(readme, /And the README It starts when the running turn ends\./);
  // With the /model message gone, it is at the front and goes to the running turn.
  removeRequest(p.root, model.id);
  await until(() => /\((?:going to the running turn|going to the turn)\)/.test(flat(chat.getText())), `it goes to the running turn:\n${chat.getText()}`);
});

// The status line took fewer rows but still more than one while the chat was at its end (a Task
// that waits for approval keeps one of them): the pane above grew, and the chat stays at its end
// and follows what comes next, without the owner paging down.
test('at 80x24 a chat at its end stays at its end when the status line under it takes fewer rows, and follows what comes next', { timeout: 60000 }, async t => {
  const p = start(t), repo = localSession(p, { ...LONG.here, waiting: [], plan: { minutes: 0.2, approved: false } });
  const v = await view(p, { columns: 80, rows: 24, repo: p.repo, dashboard: true, peer: fakePeer() });
  await onRow(v, /Fix the report/);
  const { chat, ask, status } = v.panels;
  await until(() => flat(chat.getText()).includes('Fix the report totals'), 'its chat');
  v.input.write('\r'); await until(() => v.current.screen.focused === ask && v.current.session === '4', 'the message box of the session'); await pause(200);
  const say = async (text, said, rows) => {
    await until(() => ask.__listener, 'message box');
    ask.setValue(text); ask.submit();
    await until(() => said.test(flat(status.getText())) && status.height === rows, `the status line on ${rows} rows: ${status.height} ${JSON.stringify(status.getText())}`);
    await pause(300);
  };
  // At its end: the last row of the chat is the last row of the pane, on the screen too.
  const atEnd = when => {
    const shown = onScreen(v).shown.at(-1)?.trim() ?? '', rows = `${when}:\n${onScreen(v).rows.join('\n')}`;
    assert.equal(chat.childBase + chat.height - chat.iheight, chat.getScrollHeight(), `not at its end ${rows}`);
    assert.ok(shown && flat(chat.getText()).endsWith(flat(shown)), `the end of the chat is not the last row on the screen ${rows}`);
  };
  atEnd('at first');
  await say('/ask', /Unknown command: \/ask\./, 3); atEnd('with the status line on 3 rows');
  await say('/stop', /Nothing is running in this chat\./, 2); atEnd('once the status line took 2 rows');
  // What comes next shows at the end of the pane.
  const task = readTask(repo, '4');
  saveTask(repo, { ...task, messages: [...task.messages, { at: new Date().toISOString(), text: 'One more question about the totals.' }] });
  await until(() => flat(chat.getText()).includes('One more question about the totals.'), 'the new message in the chat'); await pause(300);
  atEnd('after what came next');
  assert.ok(onScreen(v).shown.some(row => row.includes('One more question')), `what came next is not in view:\n${onScreen(v).rows.join('\n')}`);
});

// What his other computer (or a teammate's) wrote to the session's working bot reads as theirs,
// waiting and after its turn took it, as one written to no bot does: never "You → @lead" here,
// and never his own words in what the lessons pass keeps.
test('a message another computer wrote to the session\'s working bot names who wrote it, held and after its turn', { timeout: 60000 }, async t => {
  const p = start(t), id = '4', { repo } = liveTask(p.root, { id, goal: 'Fix the report', state: 'ready' }), dir = taskDir(repo, id);
  fs.mkdirSync(dir, { recursive: true });
  const logFile = path.join(dir, 'lead-1.log');
  logged(logFile, [{ type: 'system', subtype: 'init', model: 'claude-opus-5-5' }, { type: 'result', structured_output: { outcome: 'done', summary: 'It is fixed.' } }]);
  // As lib/runner.mjs writes them: a message to the bot (to) from the box (computer), one taken by the running turn (during), and his own here.
  saveTask(repo, { ...readTask(repo, id), permissions: 'ask', state: 'answered', runs: [{ role: 'lead', vendor: 'claude', logFile, code: 0, startedAt: ago(9.2), at: ago(9) }], messages: [
    { at: ago(10), text: 'Fix the report' },
    { at: ago(6), text: 'Typed here to lead', to: '@lead' },
    { at: ago(5), text: 'From the box to lead', to: '@lead', computer: BOX },
    { at: ago(3), text: 'From the box during', to: '@lead', computer: BOX, during: true },
  ] });
  saveRequest(p.root, 'Held from the box to lead', null, { priority: 0, attempts: 0, notBefore: null, computer: BOX, state: 'queued', continuationTaskId: id, bot: 'lead', queuedAt: ago(1), createdAt: ago(1) });
  const task = readTask(repo, id), entries = conversationEntries(repo, task, { all: true });
  assert.deepEqual(entries.filter(entry => /lead$/.test(entry.text)).map(entry => [entry.role, entry.computer ?? null]), [['You → @lead', null], ['You → @lead', BOX]]);
  assert.equal(entries.find(entry => entry.text === 'From the box during').computer, BOX);
  assert.deepEqual(archivedRecord(repo, task).messages.filter(row => row.from === 'owner').map(row => row.text), ['Fix the report', 'Typed here to lead'], 'only what he typed here is his');
  const v = await view(p, { columns: 140, rows: 70, repo: p.repo, dashboard: true, peer: fakePeer() });
  await onRow(v, /Fix the report/);
  await until(() => v.panels.chat.getText().includes('Held from the box to lead'), 'the chat shows');
  const said = v.panels.chat.getText(), head = text => rowsOf(said)[rowsOf(said).findIndex(row => row.includes(text)) - 1] ?? '';
  assert.match(head('Typed here to lead'), /^You → @lead\b/);
  assert.match(head('From the box to lead'), /^ana on @my-box → @lead\b/);
  assert.match(head('From the box during'), /^ana on @my-box → @lead\b/);
  assert.match(head('Held from the box to lead'), /^ana on @my-box → @lead \(/);
});
