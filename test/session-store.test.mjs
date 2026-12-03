import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { temp } from './helpers.mjs';
import { changeSettings, lock, readTask, saveTask, taskDir } from '../lib/state.mjs';
import { BEFORE, MORE_LISTS, forgetSession, listFile } from '../lib/session-store.mjs';

const STATE = fileURLToPath(new URL('../lib/state.mjs', import.meta.url));
const conversation = (root, extra = {}) => ({ id: '7', kind: 'conversation', base: null, branch: null, worktree: root, goal: 'Long session', state: 'answered', createdAt: '2026-12-01T00:00:00.000Z', runs: [], messages: [], ...extra });
const message = at => ({ at: new Date(Date.UTC(2026, 11, 1, 0, 0, at)).toISOString(), text: `message ${at} with some words in it, as a chat holds them` });
const run = at => ({ id: `run-${at}`, role: 'lead', vendor: 'claude', at: new Date(Date.UTC(2026, 11, 1, 0, 0, at)).toISOString(), usage: { costUsd: 0.01 } });
function setup(t, extra) {
  const root = temp(t), repo = { root, state: path.join(root, 'state') };
  return { root, repo, dir: () => taskDir(repo, '7'), task: conversation(root, extra) };
}
const lines = file => fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(row => JSON.parse(row));
// Reads the record as another process would: from disk, with nothing kept from earlier reads.
function fresh(repo, id = '7') {
  const out = spawnSync(process.execPath, ['--input-type=module', '-e', `import { readTask } from ${JSON.stringify(STATE)}; process.stdout.write(JSON.stringify(readTask(${JSON.stringify(repo)}, ${JSON.stringify(id)})));`], { encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  return JSON.parse(out.stdout);
}
// Saves in another process: change is the body of a function of the task read there.
function elsewhere(repo, change, id = '7') {
  const out = spawnSync(process.execPath, ['--input-type=module', '-e', `import { readTask, saveTask } from ${JSON.stringify(STATE)}; const repo = ${JSON.stringify(repo)}; const task = readTask(repo, ${JSON.stringify(id)}); (${change})(task); saveTask(repo, task);`], { encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
}

test('a session is saved as a small record and a file of lines for each long list, and reads back the same', t => {
  const s = setup(t, { messages: Array.from({ length: 50 }, (_, at) => message(at)), runs: Array.from({ length: 30 }, (_, at) => run(at)), reviews: [] });
  saveTask(s.repo, s.task);
  const record = JSON.parse(fs.readFileSync(path.join(s.dir(), 'task.json'), 'utf8'));
  assert.deepEqual(record.messages, []); assert.deepEqual(record.runs, []); assert.deepEqual(record.listFiles, ['runs', 'messages', 'reviews']);
  assert.equal(lines(listFile(s.dir(), 'messages')).length, 50);
  assert.deepEqual(readTask(s.repo, '7'), s.task);
  assert.deepEqual(fresh(s.repo), s.task);
  // The order of the record's keys is kept.
  assert.deepEqual(Object.keys(fresh(s.repo)), Object.keys(s.task));
});

test('a save writes only what changed: one new message is one line, and task.json stays small', t => {
  const s = setup(t, { messages: Array.from({ length: 2000 }, (_, at) => message(at)), runs: Array.from({ length: 2000 }, (_, at) => run(at)) });
  saveTask(s.repo, s.task);
  const task = readTask(s.repo, '7'), file = listFile(s.dir(), 'messages'), before = fs.statSync(file).size, runsBefore = fs.statSync(listFile(s.dir(), 'runs')).size;
  task.messages.push(message(5000)); task.state = 'running';
  saveTask(s.repo, task);
  const added = fs.readFileSync(file, 'utf8').slice(before);
  assert.deepEqual(added.trim().split('\n').map(row => JSON.parse(row)), [{ n: 2001, v: message(5000) }]);
  assert.equal(fs.statSync(listFile(s.dir(), 'runs')).size, runsBefore, 'the runs were not written again');
  assert.ok(fs.statSync(path.join(s.dir(), 'task.json')).size < 1000);
  const read = fresh(s.repo);
  assert.equal(read.messages.length, 2001); assert.equal(read.state, 'running'); assert.deepEqual(read.messages.at(-1), message(5000));
});

test('a change to an item in place, an item taken out and a trimmed list are saved as such', t => {
  const s = setup(t, { messages: Array.from({ length: 10 }, (_, at) => message(at)), loop: Array.from({ length: 200 }, (_, at) => ({ at: String(at), text: `loop ${at}` })) });
  saveTask(s.repo, s.task);
  const task = readTask(s.repo, '7');
  Object.assign(task.messages[2], { answeredAt: 'now', carriedOn: true });
  task.messages.splice(5, 1);
  task.loop = [...task.loop, { at: '200', text: 'loop 200' }].slice(-200);
  saveTask(s.repo, task);
  const read = fresh(s.repo);
  assert.equal(read.messages.length, 9); assert.equal(read.messages[2].answeredAt, 'now'); assert.equal(read.messages.some(row => row.text === message(5).text), false);
  assert.equal(read.loop.length, 200); assert.equal(read.loop[0].text, 'loop 1'); assert.equal(read.loop.at(-1).text, 'loop 200');
  assert.deepEqual(read, JSON.parse(JSON.stringify(task)));
});

test('a list file is written again whole once more of its lines are changes than items', t => {
  const s = setup(t, { runs: [run(1), run(2)] });
  saveTask(s.repo, s.task);
  const task = readTask(s.repo, '7'), file = listFile(s.dir(), 'runs'), first = fs.statSync(file).ino;
  for (let at = 0; at < 70; at++) { task.runs[1].usage = { costUsd: at }; saveTask(s.repo, task); }
  assert.notEqual(fs.statSync(file).ino, first, 'written again');
  assert.ok(lines(file).length < 10);
  assert.equal(fresh(s.repo).runs[1].usage.costUsd, 69);
});

test('a read reads only what was added since this process read it', t => {
  const s = setup(t, { messages: Array.from({ length: 500 }, (_, at) => message(at)) });
  saveTask(s.repo, s.task);
  assert.equal(readTask(s.repo, '7').messages.length, 500);
  const file = listFile(s.dir(), 'messages'), size = fs.statSync(file).size;
  elsewhere(s.repo, 'task => { task.messages.push({ at: "x", text: "from another process" }); }');
  const reads = [], real = fs.readSync;
  t.mock.method(fs, 'readSync', function (fd, buffer, offset, length, position) { reads.push({ length, position }); return real.call(this, fd, buffer, offset, length, position); });
  const read = readTask(s.repo, '7');
  assert.equal(read.messages.length, 501); assert.equal(read.messages.at(-1).text, 'from another process');
  // From the 64 bytes before it on: those tell that the file is the one read before.
  assert.ok(reads.length > 0 && reads.every(row => row.position >= size - 64), `read from ${size - 64} on: ${JSON.stringify(reads)}`);
  // Nothing changed: nothing is read.
  reads.length = 0; readTask(s.repo, '7'); assert.equal(reads.length, 0);
});

test('two processes changing different things never undo each other', t => {
  const s = setup(t, { messages: [message(1)], runs: [run(1)] });
  saveTask(s.repo, s.task);
  const mine = readTask(s.repo, '7');
  // Another process sets a spending limit and the turn's reply lands meanwhile.
  elsewhere(s.repo, 'task => { task.budgetUsd = 5; }');
  mine.messages.push(message(2)); mine.runs.push(run(2)); mine.state = 'answered'; mine.result = { summary: 'Done.' };
  saveTask(s.repo, mine);
  elsewhere(s.repo, 'task => { task.messages.push({ at: "z", text: "a teammate\'s message" }); }');
  mine.state = 'idle'; saveTask(s.repo, mine);
  const read = fresh(s.repo);
  assert.equal(read.budgetUsd, 5); assert.equal(read.state, 'idle'); assert.deepEqual(read.result, { summary: 'Done.' });
  assert.deepEqual(read.messages.map(row => row.text), [message(1).text, message(2).text, 'a teammate\'s message']);
  assert.equal(read.runs.length, 2);
});

// changeSettings reads the record, then takes the session: a turn that saved its reply and let
// go of the session in between kept its reply, and the session reads as answered.
test('a setting changed just as a turn ends keeps the turn\'s reply', t => {
  const s = setup(t, { state: 'running', messages: [message(1)], runs: [run(1)] });
  saveTask(s.repo, s.task);
  const turn = readTask(s.repo, '7'), release = lock(s.repo, 'task-7');
  changeSettings(s.repo, '7', task => {
    // The turn ends between the read and the lock: its last save, then it lets go.
    turn.runs.push(run(2)); turn.messages.push({ at: 'r', text: 'The reply.' }); turn.state = 'answered'; turn.result = { summary: 'DET' };
    saveTask(s.repo, turn); release();
    task.budgetUsd = 5;
  });
  const read = fresh(s.repo);
  assert.equal(read.state, 'answered'); assert.equal(read.result.summary, 'DET'); assert.equal(read.runs.length, 2); assert.equal(read.messages.at(-1).text, 'The reply.');
  assert.equal(read.budgetUsd, 5);
});

test('a record an earlier ELU saved whole reads as before, and its first save writes it in lines', t => {
  const s = setup(t, { messages: Array.from({ length: 300 }, (_, at) => message(at)), runs: Array.from({ length: 300 }, (_, at) => run(at)), reviews: [{ at: '1', text: 'ok' }] });
  fs.mkdirSync(s.dir(), { recursive: true }); fs.writeFileSync(path.join(s.dir(), 'task.json'), JSON.stringify(s.task));
  assert.deepEqual(readTask(s.repo, '7'), s.task);
  const task = readTask(s.repo, '7'); task.messages.push(message(900)); task.state = 'running';
  saveTask(s.repo, task);
  const record = JSON.parse(fs.readFileSync(path.join(s.dir(), 'task.json'), 'utf8'));
  assert.deepEqual(record.messages, []); assert.ok(Array.isArray(record.listFiles));
  assert.equal(fs.existsSync(path.join(s.dir(), BEFORE)), false, 'the whole record is removed once the new one reads back the same');
  assert.deepEqual(fresh(s.repo), JSON.parse(JSON.stringify(task)));
});

test('a whole record is not written in lines while another process holds the session', t => {
  const s = setup(t, { messages: [message(1)] });
  fs.mkdirSync(s.dir(), { recursive: true }); fs.writeFileSync(path.join(s.dir(), 'task.json'), JSON.stringify(s.task));
  // Another live process (this test) holds the session; the save is made in a process of its own.
  const release = lock(s.repo, 'task-7');
  elsewhere(s.repo, 'task => { task.messages.push({ at: "2", text: "two" }); }');
  const record = JSON.parse(fs.readFileSync(path.join(s.dir(), 'task.json'), 'utf8'));
  assert.equal(record.listFiles, undefined); assert.equal(record.messages.length, 2);
  release();
  elsewhere(s.repo, 'task => { task.state = "idle"; }');
  const after = JSON.parse(fs.readFileSync(path.join(s.dir(), 'task.json'), 'utf8'));
  assert.deepEqual(after.messages, []); assert.equal(fresh(s.repo).messages.length, 2);
});

test('what an earlier ELU adds to a record in lines and saves is taken into the lists, once', t => {
  const s = setup(t, { messages: [message(1), message(2)] });
  saveTask(s.repo, s.task);
  const file = path.join(s.dir(), 'task.json'), older = JSON.parse(fs.readFileSync(file, 'utf8'));
  // An earlier ELU reads empty lists, adds to one and saves the record whole, as it does.
  older.messages.push({ at: '3', text: 'added by an earlier ELU' }); older.state = 'answered';
  fs.writeFileSync(file, JSON.stringify(older));
  assert.deepEqual(fresh(s.repo).messages.map(row => row.text), [message(1).text, message(2).text, 'added by an earlier ELU']);
  const task = readTask(s.repo, '7'); task.messages.push({ at: '4', text: 'four' }); saveTask(s.repo, task);
  // It saves again what it holds, with one more.
  older.messages.push({ at: '5', text: 'five' }); fs.writeFileSync(file, JSON.stringify(older));
  forgetSession(s.dir());
  assert.deepEqual(fresh(s.repo).messages.map(row => row.text), [message(1).text, message(2).text, 'added by an earlier ELU', 'four', 'five']);
  assert.equal(fresh(s.repo).state, 'answered');
});

test('a record built anew replaces the fields saved, and keeps the messages others added to the lists it came from', t => {
  const s = setup(t, { messages: [message(1)], runs: [run(1)], budgetUsd: null, autoSessions: { a: 1 } });
  saveTask(s.repo, s.task);
  const conversation = readTask(s.repo, '7');
  elsewhere(s.repo, 'task => { task.messages.push({ at: "t", text: "meanwhile" }); }');
  const edit = { id: '7', base: 'a'.repeat(40), branch: 'feat/task-7', worktree: '/w', goal: 'Edit', state: 'running', runs: conversation.runs, messages: conversation.messages, reviews: [], responses: [] };
  // readTask would refuse an editing record placed nowhere real: the files are what is checked.
  saveTask(s.repo, edit);
  const record = JSON.parse(fs.readFileSync(path.join(s.dir(), 'task.json'), 'utf8'));
  assert.equal(record.kind, undefined); assert.equal(record.autoSessions, undefined); assert.equal(record.goal, 'Edit');
  assert.deepEqual(lines(listFile(s.dir(), 'messages')).map(row => row.v.text), [message(1).text, 'meanwhile']);
});

// A full disk refuses task.json after the lines went in: the lines are taken off again, so no
// reader sees a message the record never saved, and the next save writes it once.
// A record saved as a copy with a change, then saved itself as it was read, is back as it was
// read: the copy's save was its own.
test('a session saved as a changed copy and then as it was read is back as it was', t => {
  const s = setup(t, { messages: [message(1)] });
  saveTask(s.repo, s.task);
  const before = readTask(s.repo, '7');
  saveTask(s.repo, { ...before, state: 'running', activeRole: 'lead' });
  assert.equal(fresh(s.repo).state, 'running');
  before.messages.push(message(2));
  saveTask(s.repo, before);
  const now = fresh(s.repo);
  assert.equal(now.state, 'answered'); assert.equal(now.activeRole, undefined);
  assert.deepEqual(now.messages.map(row => row.text), [message(1).text, message(2).text]);
  // Another process's change since stays: only what this one changed is set back.
  elsewhere(s.repo, 'task => { task.budgetUsd = 3; }');
  saveTask(s.repo, { ...before, state: 'running' }); saveTask(s.repo, before);
  assert.deepEqual([fresh(s.repo).state, fresh(s.repo).budgetUsd], ['answered', 3]);
});

test('a save a full disk refuses leaves no line of it behind, and the next save writes it once', t => {
  const s = setup(t, { messages: [message(1)] });
  saveTask(s.repo, s.task);
  const task = readTask(s.repo, '7'), file = listFile(s.dir(), 'messages'), size = fs.statSync(file).size;
  task.messages.push(message(2));
  const real = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', function (target, ...rest) { if (String(target).includes('task.json')) throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }); return real.call(this, target, ...rest); });
  assert.throws(() => saveTask(s.repo, task), /ENOSPC/);
  t.mock.restoreAll();
  assert.equal(fs.statSync(file).size, size);
  assert.equal(fresh(s.repo).messages.length, 1);
  saveTask(s.repo, task);
  assert.deepEqual(fresh(s.repo).messages.map(row => row.text), [message(1).text, message(2).text]);
});

// A read hands out each list as it is first read (lib/session-store.mjs later): a long session's
// record costs a reader of its fields nothing, whatever its history.
test('a list of a read record is copied when first read: a save of its fields writes none of it, and a list read, changed or set later is saved as such', t => {
  const s = setup(t, { messages: [message(1), message(2)], runs: [run(1)] });
  saveTask(s.repo, s.task);
  const task = readTask(s.repo, '7'), file = listFile(s.dir(), 'messages');
  elsewhere(s.repo, 'task => { task.messages.push({ at: "z", text: "a teammate\'s message" }); }');
  const size = fs.statSync(file).size, runs = fs.statSync(listFile(s.dir(), 'runs')).size;
  task.state = 'idle'; saveTask(s.repo, task);
  assert.deepEqual([fs.statSync(file).size, fs.statSync(listFile(s.dir(), 'runs')).size], [size, runs]);
  assert.equal(fresh(s.repo).state, 'idle');
  // Read after that save, its lists are as it read them; an item changed in place is saved.
  assert.deepEqual(task.messages.map(row => row.text), [message(1).text, message(2).text]);
  task.messages[0].text = 'changed'; task.runs[0].usage.costUsd = 2; saveTask(s.repo, task);
  let read = fresh(s.repo);
  assert.deepEqual(read.messages.map(row => row.text), ['changed', message(2).text, 'a teammate\'s message']);
  assert.equal(read.runs[0].usage.costUsd, 2);
  // What a reader changes never reaches what is kept.
  assert.equal(readTask(s.repo, '7').messages[0].text, 'changed');
  readTask(s.repo, '7').messages[0].text = 'not saved';
  assert.equal(readTask(s.repo, '7').messages[0].text, 'changed');
  // A list set before it was read takes the place of the one saved; a record built from a read
  // one ({ ...task, state }) saves its lists' changes.
  const again = readTask(s.repo, '7');
  again.runs = [run(5)]; saveTask(s.repo, again);
  assert.deepEqual(fresh(s.repo).runs, [run(5)]);
  const built = readTask(s.repo, '7');
  saveTask(s.repo, { ...built, messages: [...built.messages, message(9)], state: 'answered' });
  read = fresh(s.repo);
  assert.deepEqual([read.state, read.messages.length, read.messages.at(-1).text], ['answered', 4, message(9).text]);
  // A record frozen before its lists were read still reads them.
  assert.equal(Object.freeze(readTask(s.repo, '7')).messages.length, 4);
});

// A save that puts an item anywhere but at the end writes its list again whole: what another
// process changed in an item this one left alone, or took out, stays so.
test('a list put in another order keeps what another process changed or took out meanwhile', t => {
  const s = setup(t, { messages: [message(1), message(2), message(3), message(4)] });
  saveTask(s.repo, s.task);
  const mine = readTask(s.repo, '7'); mine.messages;
  elsewhere(s.repo, 'task => { task.messages[1].text = "changed there"; task.messages.splice(2, 1); }');
  mine.messages.unshift({ at: '0', text: 'put first' }); saveTask(s.repo, mine);
  assert.deepEqual(fresh(s.repo).messages.map(row => row.text), ['put first', message(1).text, 'changed there', message(4).text]);
});

// A whole record numbers its items by place: once another process took one out and saved it
// whole, a change and a taking out by a record read before go to the items they were made to.
test('a whole record saved by another process with an item taken out keeps each change on its own item', t => {
  const s = setup(t, { messages: [message(1), message(2), message(3), message(4)] });
  const file = path.join(s.dir(), 'task.json');
  fs.mkdirSync(s.dir(), { recursive: true }); fs.writeFileSync(file, JSON.stringify(s.task));
  const mine = readTask(s.repo, '7'); mine.messages;
  const older = JSON.parse(fs.readFileSync(file, 'utf8')); older.messages.splice(1, 1); fs.writeFileSync(file, JSON.stringify(older));
  mine.messages[2].text = 'changed here'; mine.messages.splice(3, 1); saveTask(s.repo, mine);
  assert.deepEqual(fresh(s.repo).messages.map(row => row.text), [message(1).text, 'changed here']);
});

// An earlier ELU's stop in a list this record never had, whose file another process made
// meanwhile, is taken into it by this record's save, not dropped.
test('what an earlier ELU adds to a list a record does not have is kept by that record\'s save', t => {
  const s = setup(t, { messages: [message(1)] });
  saveTask(s.repo, s.task);
  const mine = readTask(s.repo, '7');
  elsewhere(s.repo, 'task => { task.stops = [{ at: "1", text: "first stop" }]; }');
  const file = path.join(s.dir(), 'task.json'), older = JSON.parse(fs.readFileSync(file, 'utf8'));
  older.stops = [{ at: '2', text: 'an earlier ELU\'s stop' }]; fs.writeFileSync(file, JSON.stringify(older));
  mine.state = 'idle'; saveTask(s.repo, mine);
  assert.deepEqual(fresh(s.repo).stops.map(row => row.text), ['first stop', 'an earlier ELU\'s stop']);
});

// JSON writes NaN as null: the check that a whole record reads back the same in lines reads it so.
test('a whole record holding a number JSON writes as null is written in lines', t => {
  const s = setup(t, { messages: [message(1)] });
  fs.mkdirSync(s.dir(), { recursive: true }); fs.writeFileSync(path.join(s.dir(), 'task.json'), JSON.stringify(s.task));
  const task = readTask(s.repo, '7'); task.spentUsd = NaN;
  saveTask(s.repo, task);
  const record = JSON.parse(fs.readFileSync(path.join(s.dir(), 'task.json'), 'utf8'));
  assert.ok(Array.isArray(record.listFiles)); assert.equal(record.spentUsd, null);
  assert.deepEqual(fresh(s.repo).messages.map(row => row.text), [message(1).text]);
});

// A list file written again whole can be given the number its old file had: one that does not
// end where this process read it to is read again from its start, not on from there.
test('a list file written again under the same file number is read again whole', t => {
  const s = setup(t, { messages: [message(1), message(2)] });
  saveTask(s.repo, s.task);
  assert.equal(readTask(s.repo, '7').messages.length, 2);
  const list = listFile(s.dir(), 'messages'), ino = fs.statSync(list).ino, size = fs.statSync(list).size;
  fs.writeFileSync(list, [{ n: 1, v: { at: '1', text: 'written again, and longer than it was'.repeat(8) } }, { n: 3, v: { at: '3', text: 'three' } }, { n: 4, v: { at: '4', text: 'four' } }].map(row => `${JSON.stringify(row)}\n`).join(''));
  assert.equal(fs.statSync(list).ino, ino); assert.ok(fs.statSync(list).size > size);
  const file = path.join(s.dir(), 'task.json'), record = JSON.parse(fs.readFileSync(file, 'utf8'));
  record.state = 'idle'; fs.writeFileSync(`${file}.next`, JSON.stringify(record)); fs.renameSync(`${file}.next`, file);
  assert.deepEqual(readTask(s.repo, '7').messages.map(row => row.text), ['written again, and longer than it was'.repeat(8), 'three', 'four']);
});

// Where there are no hard links (some shared and removable disks), the list as it was is kept as
// a copy while it is written again whole: the save goes through.
test('a list file is written again whole on a file system without hard links', t => {
  const s = setup(t, { runs: [run(1), run(2)] });
  saveTask(s.repo, s.task);
  t.mock.method(fs, 'linkSync', () => { throw Object.assign(new Error('EPERM: operation not permitted, link'), { code: 'EPERM' }); });
  const task = readTask(s.repo, '7'), file = listFile(s.dir(), 'runs'), first = fs.statSync(file).ino;
  for (let at = 0; at < 70; at++) { task.runs[1].usage = { costUsd: at }; saveTask(s.repo, task); }
  t.mock.restoreAll();
  assert.notEqual(fs.statSync(file).ino, first, 'written again');
  assert.equal(fs.existsSync(`${file}.prev`), false);
  assert.equal(fresh(s.repo).runs[1].usage.costUsd, 69);
});

// The other fields that grow with a session's history, as a long session holds them: its pull
// requests' reviews (a map by URL), the owner's decisions and their changes, its agents' changes
// and its permission changes.
const pull = n => [`https://github.com/owner/repo/pull/${n}`, { number: n, repo: 'owner/repo', head: String(n).padStart(40, 'a'), state: null, reviews: { advisor: { head: String(n).padStart(40, 'a'), mustFix: n % 3 } } }];
const grown = () => ({ pullReviews: Object.fromEntries(Array.from({ length: 30 }, (_, n) => pull(n + 1))), ownerDecisions: ['Keep the tests green', 'Ask before deleting a branch'],
  decisionChanges: [{ at: '2026-12-01T00:00:00.000Z', text: 'Updated the task: added "Keep the tests green".', by: 'orchestrator' }], agentChanges: [{ at: '1', text: 'Moved to Opus 5.5.' }], permissionChanges: [{ at: '1', from: 'ask', to: 'full' }] });

test('the fields that grow with history are kept in files: a new message writes none of them, and a change to one pull request\'s reviews is one line', t => {
  const s = setup(t, { messages: [message(1)], ...grown() });
  saveTask(s.repo, s.task);
  const file = path.join(s.dir(), 'task.json'), record = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual([record.pullReviews, record.ownerDecisions, record.decisionChanges, record.agentChanges, record.permissionChanges], [{}, [], [], [], []]);
  assert.deepEqual(record.listFiles, ['runs', 'messages']); assert.deepEqual(record.moreListFiles, MORE_LISTS);
  assert.ok(fs.statSync(file).size < 1000);
  assert.deepEqual(readTask(s.repo, '7'), s.task); assert.deepEqual(fresh(s.repo), s.task);
  assert.deepEqual(Object.keys(fresh(s.repo).pullReviews), Object.keys(s.task.pullReviews));
  const sizes = () => MORE_LISTS.map(key => fs.statSync(listFile(s.dir(), key)).size), before = sizes();
  const task = readTask(s.repo, '7'); task.messages.push(message(2)); saveTask(s.repo, task);
  assert.deepEqual(sizes(), before);
  // The summary is set whole (lib/pull-reviews.mjs foldPulls): only the pull request that changed is written.
  const again = readTask(s.repo, '7'), summary = JSON.parse(JSON.stringify(grown().pullReviews));
  summary[pull(7)[0]].reviews.advisor.mustFix = 9; again.pullReviews = summary; saveTask(s.repo, again);
  const added = fs.readFileSync(listFile(s.dir(), 'pullReviews'), 'utf8').slice(before[0]).trim().split('\n').map(row => JSON.parse(row));
  assert.deepEqual(added, [{ n: 7, v: [pull(7)[0], summary[pull(7)[0]]] }]);
  let read = fresh(s.repo);
  assert.equal(read.pullReviews[pull(7)[0]].reviews.advisor.mustFix, 9); assert.deepEqual(Object.keys(read.pullReviews), Object.keys(summary));
  // A setting's change adds its line; a list taken away takes its file with it.
  changeSettings(s.repo, '7', task => { task.decisionChanges = [...task.decisionChanges, { at: '2', text: 'Updated the task: removed 2.', by: 'orchestrator' }]; task.ownerDecisions = task.ownerDecisions.slice(0, 1); });
  const gone = readTask(s.repo, '7'); delete gone.pullReviews; saveTask(s.repo, gone);
  read = fresh(s.repo);
  assert.deepEqual([read.ownerDecisions, read.decisionChanges.length, read.pullReviews, read.messages.length], [['Keep the tests green'], 2, undefined, 2]);
  assert.equal(fs.existsSync(listFile(s.dir(), 'pullReviews')), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).moreListFiles, MORE_LISTS.filter(key => key !== 'pullReviews'));
});

// ELU 0.1.66 kept these fields whole in task.json, beside its own lists in files; an ELU before
// it kept the whole record there.
test('a record ELU 0.1.66 or an earlier one saved has the fields that grow with history moved to files by its first save', t => {
  const s = setup(t, { messages: [message(1), message(2)], ...grown() });
  saveTask(s.repo, s.task);
  const file = path.join(s.dir(), 'task.json'), record = JSON.parse(fs.readFileSync(file, 'utf8'));
  Object.assign(record, grown()); delete record.moreListFiles;
  for (const key of MORE_LISTS) fs.rmSync(listFile(s.dir(), key));
  // A file left from before that task.json does not name is written again, not added to.
  fs.writeFileSync(listFile(s.dir(), 'agentChanges'), `${JSON.stringify({ n: 1, v: { at: '0', text: 'left behind' } })}\n`);
  fs.writeFileSync(file, JSON.stringify(record)); forgetSession(s.dir());
  assert.deepEqual(fresh(s.repo), s.task);
  const task = readTask(s.repo, '7'); task.state = 'idle'; saveTask(s.repo, task);
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual([after.pullReviews, after.ownerDecisions, after.moreListFiles], [{}, [], MORE_LISTS]);
  assert.deepEqual(fresh(s.repo), { ...s.task, state: 'idle' });
  // A whole record.
  const whole = setup(t, { messages: [message(1)], ...grown() });
  fs.mkdirSync(whole.dir(), { recursive: true }); fs.writeFileSync(path.join(whole.dir(), 'task.json'), JSON.stringify(whole.task));
  assert.deepEqual(readTask(whole.repo, '7'), whole.task);
  const first = readTask(whole.repo, '7'); first.state = 'idle'; saveTask(whole.repo, first);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(whole.dir(), 'task.json'), 'utf8')).moreListFiles, MORE_LISTS);
  assert.deepEqual(fresh(whole.repo), { ...whole.task, state: 'idle' });
});

// An earlier ELU reads each of them empty ([] or {}) and keeps moreListFiles as it read it.
test('what an earlier ELU saves in the fields that grow with history is taken in once, and its whole map of pull requests is the map', t => {
  const s = setup(t, { messages: [message(1)], ...grown() });
  saveTask(s.repo, s.task);
  const file = path.join(s.dir(), 'task.json'), older = JSON.parse(fs.readFileSync(file, 'utf8'));
  older.ownerDecisions.push('Run the checks before a push'); older.decisionChanges.push({ at: '3', text: 'Updated the task: added "Run the checks before a push".', by: 'orchestrator' });
  older.pullReviews = Object.fromEntries([pull(40)]); older.state = 'idle';
  fs.writeFileSync(file, JSON.stringify(older));
  const expect = read => {
    assert.deepEqual(read.ownerDecisions, [...grown().ownerDecisions, 'Run the checks before a push']);
    assert.equal(read.decisionChanges.length, 2); assert.deepEqual(read.pullReviews, Object.fromEntries([pull(40)]));
  };
  expect(fresh(s.repo));
  const task = readTask(s.repo, '7'); task.messages.push(message(3)); saveTask(s.repo, task);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).pullReviews, {});
  // Written once: the next save writes none of it again.
  const map = listFile(s.dir(), 'pullReviews'), written = fs.statSync(map);
  const next = readTask(s.repo, '7'); next.state = 'running'; saveTask(s.repo, next);
  assert.deepEqual([fs.statSync(map).ino, fs.statSync(map).size], [written.ino, written.size]);
  next.state = 'idle'; saveTask(s.repo, next);
  // It saves again what it holds.
  fs.writeFileSync(file, JSON.stringify(older)); forgetSession(s.dir());
  expect(fresh(s.repo)); expect(readTask(s.repo, '7'));
  assert.equal(fresh(s.repo).messages.length, 2);
});

// A later ELU may keep more of a record's fields in files: this one reads them as task.json
// holds them, and keeps them named, so what it saves there the later one takes in.
test('a list a later ELU keeps in a file stays named when this ELU saves the record', t => {
  const s = setup(t, { messages: [message(1)] });
  saveTask(s.repo, s.task);
  const file = path.join(s.dir(), 'task.json'), later = JSON.parse(fs.readFileSync(file, 'utf8'));
  later.laterList = []; later.moreListFiles = ['laterList']; fs.writeFileSync(file, JSON.stringify(later));
  const task = readTask(s.repo, '7'); assert.deepEqual(task.laterList, []);
  task.state = 'idle'; saveTask(s.repo, task);
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual([record.moreListFiles, record.laterList, record.state], [['laterList'], [], 'idle']);
});
