import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import blessed from 'blessed';
import { project, git, command, keyLike } from './helpers.mjs';
import { repository } from '../lib/git.mjs';
import { readTask, saveTask } from '../lib/state.mjs';
import { CHANGES_PAGE, sessionWire, taskPatch } from '../lib/projects.mjs';
import { buildChanges, sessionChanges } from '../lib/diff.mjs';
import { changeCounts, changeRows, changeSummary, noteKey, notesMessage } from '../lib/changes.mjs';
import { parseDiff } from '../lib/diff.mjs';
import { visible } from '../lib/terminal-visuals.mjs';

// Git as it is installed, without the settings of whoever runs the tests.
function raw(root, args) {
  const run = command('git', ['-C', root, ...args], root, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' });
  assert.equal(run.status, 0, run.stderr); return run.stdout;
}
const patchOf = (root, extra = []) => raw(root, [...extra, 'diff', '--find-renames', 'HEAD', '--']);
function write(root, files) {
  for (const [name, text] of Object.entries(files)) { const full = path.join(root, name); fs.mkdirSync(path.dirname(full), { recursive: true }); fs.writeFileSync(full, text); }
}
// A repository with one commit that holds `files` beside the sample project.
function fixture(t, files = {}) {
  const { root } = project(t);
  git(root, ['config', 'core.autocrlf', 'false']); git(root, ['config', 'core.precomposeunicode', 'true']);
  write(root, files); git(root, ['add', '-A']); git(root, ['commit', '--allow-empty', '-m', 'Add fixtures']);
  return root;
}
// Git's own count for every changed file: path -> { added, removed, binary, from }.
function counted(root) {
  const parts = raw(root, ['diff', '--find-renames', '--numstat', '-z', 'HEAD', '--']).split('\0'), out = new Map();
  for (let index = 0; index < parts.length; index++) {
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(parts[index]); if (!match) continue;
    const moved = match[3] === '', name = moved ? parts[index + 2] : match[3];
    out.set(name.normalize('NFC'), { added: Number(match[1]) || 0, removed: Number(match[2]) || 0, binary: match[1] === '-', from: moved ? parts[index + 1] : null });
    if (moved) index += 2;
  }
  return out;
}
// The parsed files must agree with Git's count, and every line must sit where its numbers
// say: new numbers in the working file, old numbers in the last commit. links: paths whose
// content is a link's target, which a read of the path would follow.
function assertFaithful(root, files, links = []) {
  const known = counted(root);
  assert.deepEqual(files.map(file => file.path.normalize('NFC')).sort(), [...known.keys()].sort());
  for (const file of files) {
    const row = known.get(file.path.normalize('NFC'));
    assert.deepEqual({ added: file.added, removed: file.removed, binary: file.binary, from: file.from }, row, file.path);
    assert.equal(file.hunks.flatMap(hunk => hunk.lines).filter(line => line.kind === 'add').length, file.added, file.path);
    assert.equal(file.hunks.flatMap(hunk => hunk.lines).filter(line => line.kind === 'del').length, file.removed, file.path);
    if (file.binary || links.includes(file.path)) continue;
    const now = file.status === 'deleted' ? null : fs.readFileSync(path.join(root, file.path), 'utf8').split('\n');
    const before = file.status === 'added' ? null : raw(root, ['show', `HEAD:${file.from ?? file.path}`]).split('\n');
    for (const line of file.hunks.flatMap(hunk => hunk.lines)) {
      assert.equal(line.kind, line.old === null ? 'add' : line.now === null ? 'del' : 'context');
      if (line.now !== null) assert.equal(now[line.now - 1], line.text, `${file.path} new line ${line.now}`);
      if (line.old !== null) assert.equal(before[line.old - 1], line.text, `${file.path} old line ${line.old}`);
    }
  }
}
const numbered = (count, text = index => `line ${index}`) => Array.from({ length: count }, (_, index) => `${text(index + 1)}\n`).join('');
const BLOCKS = Array.from({ length: 6 }, (_, index) => `export function part${index}(value) {\n  const first = value + ${index};\n  const second = first * 2;\n\n  const third = second - 1;\n  const fourth = third / 3;\n  const fifth = fourth + 4;\n  return fifth;\n}\n`).join('\n');

test('parseDiff reads changed, new and deleted files from real git diff output', t => {
  const root = fixture(t, { 'src/long.mjs': BLOCKS, 'docs/notes.txt': 'alpha\n', 'old.txt': 'one\ntwo\nthree\n' });
  write(root, { 'src/long.mjs': BLOCKS.replace('value + 0', 'value + 100').replace('fourth + 4;\n  return fifth;\n}\n\nexport function part5', 'fourth + 4;\n  console.log(fifth);\n  return fifth;\n}\n\nexport function part5'), 'docs/notes.txt': 'beta\n', 'src/new file.mjs': 'export const fresh = true;\nexport const more = 1;\n' });
  git(root, ['rm', '-q', 'old.txt']); git(root, ['add', 'src/new file.mjs']);
  const files = parseDiff(patchOf(root));
  assert.deepEqual(files.map(file => [file.path, file.status, file.from, file.binary, file.note]), [
    ['docs/notes.txt', 'modified', null, false, null], ['old.txt', 'deleted', null, false, null], ['src/long.mjs', 'modified', null, false, null], ['src/new file.mjs', 'added', null, false, null],
  ]);
  assertFaithful(root, files);
  // One changed line: Git leaves the counts out of the header.
  assert.equal(files[0].hunks[0].header, '@@ -1 +1 @@');
  assert.deepEqual(files[0].hunks[0].lines, [{ kind: 'del', old: 1, now: null, text: 'alpha' }, { kind: 'add', old: null, now: 1, text: 'beta' }]);
  // Two places far apart are two hunks, the second with the function it sits in.
  assert.equal(files[2].hunks.length, 2);
  assert.match(files[2].hunks[1].header, /^@@ -\d+,\d+ \+\d+,\d+ @@ export function part4\(value\) \{$/);
  assert.deepEqual(files[2].hunks[0].lines.slice(0, 3), [
    { kind: 'context', old: 1, now: 1, text: 'export function part0(value) {' }, { kind: 'del', old: 2, now: null, text: '  const first = value + 0;' }, { kind: 'add', old: null, now: 2, text: '  const first = value + 100;' },
  ]);
  assert.deepEqual(files[1].hunks[0].lines.map(line => [line.kind, line.old, line.now]), [['del', 1, null], ['del', 2, null], ['del', 3, null]]);
  assert.deepEqual(files[3].hunks[0].lines.map(line => [line.kind, line.old, line.now]), [['add', null, 1], ['add', null, 2]]);
  // Git may write an empty context line with no leading space. The result is the same.
  assert.deepEqual(parseDiff(patchOf(root, ['-c', 'diff.suppressBlankEmpty=true'])), files);
});

test('parseDiff reads renames, with and without changes to the content', t => {
  const root = fixture(t, { 'a.txt': numbered(12), 'big.txt': numbered(30) });
  fs.mkdirSync(path.join(root, 'moved'));
  git(root, ['mv', 'a.txt', 'moved/a.txt']); git(root, ['mv', 'big.txt', 'moved/big renamed.txt']);
  write(root, { 'moved/big renamed.txt': numbered(30).replace('line 7\n', 'line seven\n') });
  const files = parseDiff(patchOf(root));
  assert.deepEqual(files.map(file => [file.path, file.status, file.from, file.added, file.removed, file.hunks.length]), [
    ['moved/a.txt', 'renamed', 'a.txt', 0, 0, 0], ['moved/big renamed.txt', 'renamed', 'big.txt', 1, 1, 1],
  ]);
  assertFaithful(root, files);
});

test('parseDiff reads mode changes, binary files and paths with spaces', t => {
  const root = fixture(t, { 'dir with space/run me.sh': '#!/bin/sh\nexit 0\n', 'logo.bin': Buffer.from([0, 1, 2, 3, 0, 255]), 'tool.sh': '#!/bin/sh\nexit 1\n' });
  fs.chmodSync(path.join(root, 'dir with space/run me.sh'), 0o755);
  fs.chmodSync(path.join(root, 'tool.sh'), 0o755); write(root, { 'tool.sh': '#!/bin/sh\nexit 2\n' }); fs.chmodSync(path.join(root, 'tool.sh'), 0o755);
  write(root, { 'logo.bin': Buffer.from([9, 0, 9, 0]), 'new art.bin': Buffer.from([0, 0, 7]), 'empty.txt': '' }); fs.symlinkSync('tool.sh', path.join(root, 'link'));
  git(root, ['add', 'new art.bin', 'empty.txt', 'link']);
  const files = parseDiff(patchOf(root));
  assert.deepEqual(files.map(file => [file.path, file.status, file.binary, file.note, file.hunks.length]), [
    ['dir with space/run me.sh', 'modified', false, 'now runs as a program', 0], ['empty.txt', 'added', false, 'empty file', 0], ['link', 'added', false, 'symbolic link', 1], ['logo.bin', 'modified', true, 'binary file', 0],
    ['new art.bin', 'added', true, 'binary file', 0], ['tool.sh', 'modified', false, 'now runs as a program', 1],
  ]);
  assertFaithful(root, files, ['link']);
  // Git shows a link it tracks as one line: where the link points.
  assert.deepEqual(files[2].hunks[0].lines, [{ kind: 'add', old: null, now: 1, text: 'tool.sh', eol: false }]);
});

test('parseDiff marks a last line without a newline', t => {
  const root = fixture(t, { 'open.txt': 'one\ntwo', 'closed.txt': 'one\ntwo\n', 'gains.txt': 'one\ntwo' });
  write(root, { 'open.txt': 'one\nTWO', 'closed.txt': 'one\ntwo\nthree', 'gains.txt': 'one\ntwo\n' });
  const files = parseDiff(patchOf(root));
  assert.deepEqual(files.map(file => file.path), ['closed.txt', 'gains.txt', 'open.txt']);
  assertFaithful(root, files);
  assert.deepEqual(files[0].hunks[0].lines.at(-1), { kind: 'add', old: null, now: 3, text: 'three', eol: false });
  assert.deepEqual(files[1].hunks[0].lines.slice(-2), [{ kind: 'del', old: 2, now: null, text: 'two', eol: false }, { kind: 'add', old: null, now: 2, text: 'two' }]);
  assert.deepEqual(files[2].hunks[0].lines.slice(-2), [{ kind: 'del', old: 2, now: null, text: 'two', eol: false }, { kind: 'add', old: null, now: 2, text: 'TWO', eol: false }]);
});

test('parseDiff reads quoted paths', t => {
  const accent = 'caf\u00e9 menu.txt', odd = 'we"ird\tname.txt', script = 'd\u00e9j\u00e0 vu.sh';
  const root = fixture(t, { [accent]: 'one\n', [odd]: 'one\n', [script]: 'exit 0\n' });
  write(root, { [accent]: 'two\n', [odd]: 'two\n' }); fs.chmodSync(path.join(root, script), 0o755);
  const text = patchOf(root), files = parseDiff(text);
  // Git writes these names in quotes, with escapes.
  assert.match(text, /^diff --git "a\/caf\\303\\251 menu\.txt" "b\/caf\\303\\251 menu\.txt"$/m); assert.match(text, /^\+\+\+ "b\/we\\"ird\\tname\.txt"\t?$/m);
  assert.deepEqual(files.map(file => file.path.normalize('NFC')).sort(), [accent, script, odd].sort());
  assert.equal(files.find(file => file.path.normalize('NFC') === script).note, 'now runs as a program');
  assertFaithful(root, files);
  // The same names when Git is told not to escape them.
  assert.deepEqual(parseDiff(patchOf(root, ['-c', 'core.quotePath=false'])), files);
});

test('parseDiff keeps Windows line ends and is not misled by content that looks like a header', t => {
  const tricky = ['-- a/tricky.txt', '++ b/tricky.txt', 'diff --git a/x b/x', '@@ -1,2 +1,2 @@', '\\ No newline at end of file', 'index 123..456 100644', 'keep'];
  const root = fixture(t, { 'win.txt': 'a\r\nb\r\nc\r\n', 'tricky.txt': `${tricky.join('\n')}\n` });
  write(root, { 'win.txt': 'a\r\nB\r\nc\r\n', 'tricky.txt': `${['++ b/other', ...tricky.slice(2, 4), '-- a/other', 'rename to elsewhere', 'keep', 'diff --git a/y b/y'].join('\n')}\n` });
  const files = parseDiff(patchOf(root));
  assert.deepEqual(files.map(file => [file.path, file.status, file.from]), [['tricky.txt', 'modified', null], ['win.txt', 'modified', null]]);
  assertFaithful(root, files);
  assert.deepEqual(files[1].hunks[0].lines.map(line => line.text), ['a\r', 'b\r', 'B\r', 'c\r']);
});

test('parseDiff returns nothing for empty text and for text that is not a diff', () => {
  assert.deepEqual(parseDiff(''), []); assert.deepEqual(parseDiff(undefined), []);
  assert.deepEqual(parseDiff('warning: something else\n* Unmerged path a.txt\n'), []);
  // A conflicted file has a format of its own. It is listed, and its lines are left out.
  assert.deepEqual(parseDiff('diff --cc src/a b.txt\nindex 1,2..3\n--- a/src/a b.txt\n+++ b/src/a b.txt\n@@@ -1,1 -1,1 +1,5 @@@\n++<<<<<<< HEAD\n +one\n'), [
    { path: 'src/a b.txt', from: null, status: 'modified', binary: false, added: 0, removed: 0, hunks: [], note: 'merge conflict, not shown', hidden: 0 },
  ]);
});

// A session with a real worktree, as the runner makes it.
function session(t, files = {}) {
  const root = fixture(t, files), repo = repository(root), base = git(root, ['rev-parse', 'HEAD']), worktree = path.join(repo.worktrees, '1');
  fs.mkdirSync(repo.worktrees, { recursive: true }); git(root, ['worktree', 'add', '-b', 'feat/task-1', worktree, base]);
  saveTask(repo, { id: '1', goal: 'Normalize coupons', state: 'ready', worktree, branch: 'feat/task-1', base, createdAt: new Date().toISOString(), runs: [], reviews: [], messages: [], sessions: {} });
  return { root, repo, base, worktree };
}
const linesOf = file => file.hunks.flatMap(hunk => hunk.lines);

test('taskPatch lists the tracked and the new files of a session', t => {
  const { root, repo, base, worktree } = session(t), secret = path.join(path.dirname(root), 'outside.txt'), marker = path.join(path.dirname(root), 'driver-ran');
  // Settings that change how Git prints a diff, and a diff program that must never run.
  const driver = path.join(path.dirname(root), 'driver.sh'); fs.writeFileSync(driver, `#!/bin/sh\necho ran > "${marker}"\n`, { mode: 0o755 });
  for (const [key, value] of [['diff.noprefix', 'true'], ['diff.mnemonicPrefix', 'true'], ['color.ui', 'always'], ['color.diff', 'always'], ['diff.external', driver], ['diff.renames', 'false']]) git(root, ['config', key, value]);
  fs.writeFileSync(secret, 'TOP-SECRET\n');
  write(worktree, { 'src/coupon.mjs': 'export const normalize = (value) => value.trim();\n', 'notes/new file.txt': 'one\ntwo\n', 'blob.bin': Buffer.from([1, 0, 2]), 'open.txt': 'no newline' });
  git(worktree, ['mv', 'test/coupon.test.mjs', 'test/renamed.test.mjs']);
  fs.symlinkSync(secret, path.join(worktree, 'link.txt'));
  fs.mkdirSync(path.join(worktree, 'nested')); git(path.join(worktree, 'nested'), ['init', '-q']);
  const changes = taskPatch(repo, '1');
  assert.equal(fs.existsSync(marker), false);
  assert.equal(changes.base, base); assert.equal(changes.branch, 'feat/task-1'); assert.equal(changes.cut, false);
  assert.deepEqual(changes.files.map(file => [file.path, file.status, file.from, file.binary, file.added, file.removed, file.note]), [
    ['src/coupon.mjs', 'modified', null, false, 1, 1, null], ['test/renamed.test.mjs', 'renamed', 'test/coupon.test.mjs', false, 0, 0, null],
    ['blob.bin', 'added', null, true, 0, 0, 'binary file'], ['link.txt', 'added', null, false, 0, 0, 'symbolic link, not opened'],
    ['nested/', 'added', null, false, 0, 0, 'not a regular file'], ['notes/new file.txt', 'added', null, false, 2, 0, null], ['open.txt', 'added', null, false, 1, 0, null],
  ]);
  assert.deepEqual([changes.added, changes.removed], [4, 1]);
  assert.deepEqual(changes.files[0].hunks, [{ header: '@@ -1 +1 @@', lines: [{ kind: 'del', old: 1, now: null, text: 'export const normalize = (value) => value;' }, { kind: 'add', old: null, now: 1, text: 'export const normalize = (value) => value.trim();' }] }]);
  assert.deepEqual(changes.files[5].hunks, [{ header: '@@ -0,0 +1,2 @@', lines: [{ kind: 'add', old: null, now: 1, text: 'one' }, { kind: 'add', old: null, now: 2, text: 'two' }] }]);
  assert.deepEqual(changes.files[6].hunks, [{ header: '@@ -0,0 +1 @@', lines: [{ kind: 'add', old: null, now: 1, text: 'no newline', eol: false }] }]);
  // The link is named and never followed.
  assert.doesNotMatch(JSON.stringify(changes), /TOP-SECRET/);
  assert.equal(changeSummary(changes), 'Changes 7');
});

// The window asks for a session's changes every few seconds, for its tab's count: its record,
// many megabytes in a long session, is read as the views hold it (viewTask), parsed again only
// after it changes.
test('taskPatch reads the session\'s record again only after it changes', t => {
  const { repo, worktree } = session(t), real = fs.readFileSync, reads = [];
  write(worktree, { 'src/coupon.mjs': 'export const normalize = (value) => value.trim();\n' });
  t.mock.method(fs, 'readFileSync', function (file, ...rest) { if (path.basename(String(file)) === 'task.json') reads.push(file); return real.call(this, file, ...rest); });
  const first = taskPatch(repo, '1'), once = reads.length;
  assert.equal(changeSummary(first), 'Changes 1');
  assert.deepEqual(taskPatch(repo, '1'), first); assert.deepEqual(taskPatch(repo, '1', { pages: 2 }), first);
  assert.equal(reads.length, once, 'an unchanged record is not read again');
  saveTask(repo, { ...readTask(repo, '1'), goal: 'Normalize every coupon' });
  const before = reads.length; write(worktree, { 'src/rows.mjs': 'export const rows = [];\n' });
  assert.equal(changeSummary(taskPatch(repo, '1')), 'Changes 2');
  assert.equal(reads.length, before + 1, 'a changed record is read again, once');
});

// No limit of ours on what the owner reads (owner rule): the Changes of a session here show
// every file and every line it changed, as the Changes tab of a session on another computer of
// his does (sessionChanges). The view folds files, so a long list costs a row a file.
test('taskPatch shows every file and every line of a huge change, and counts each', t => {
  const { repo, worktree } = session(t);
  write(worktree, { 'src/coupon.mjs': numbered(2300), 'a-big.txt': numbered(2500) });
  for (let index = 0; index < 9; index++) write(worktree, { [`fill-${index}.txt`]: numbered(2000) });
  for (let index = 0; index < 400; index++) write(worktree, { [`z-${String(index).padStart(3, '0')}.txt`]: 'x\n' });
  const changes = taskPatch(repo, '1'), kept = changes.files.map(file => linesOf(file).length);
  assert.equal(changes.files.length, 411); assert.equal(changes.hiddenFiles, 0); assert.equal(changes.cut, false); assert.equal(changes.uncounted, false);
  assert.deepEqual(kept.slice(0, 11), [2301, 2500, ...new Array(9).fill(2000)]); assert.ok(kept.slice(11).every(count => count === 1));
  assert.deepEqual([changes.added, changes.removed, changes.hiddenLines], [2300 + 2500 + 9 * 2000 + 400, 1, 0]);
  assert.ok(changes.files.every(file => file.note === null && file.hidden === 0), 'nothing is said to be left out');
  assert.deepEqual([changes.files[1].path, linesOf(changes.files[1]).at(-1).text, changes.files[410].path], ['a-big.txt', 'line 2500', 'z-399.txt']);
  assert.equal(changeSummary(changes), 'Changes 411');
  const rows = changeRows(changes, 100, false, { open: new Set() });
  assert.match(shown(rows[0]), /^411 files changed · \+23,200 −1 · compared with main as it was when this session started$/);
  assert.equal(rows.filter(row => row.kind === 'file').length, 411, 'folded: a row a file');
  assert.equal(rows.some(row => /Not shown|not shown/.test(shown(row))), false);
});

test('taskPatch shows a large new file whole and counts its lines', t => {
  const { repo, worktree } = session(t);
  write(worktree, { 'wide.txt': numbered(3000, index => `${String(index).padStart(6, '0')} ${'x'.repeat(32)}`) });
  const changes = taskPatch(repo, '1'), [file] = changes.files;
  assert.equal(fs.statSync(path.join(worktree, 'wide.txt')).size, 120000);
  assert.deepEqual([file.added, linesOf(file).length, file.note, file.hunks[0].header], [3000, 3000, null, '@@ -0,0 +1,3000 @@']);
  assert.deepEqual([changes.added, changes.cut, changes.uncounted, changes.hiddenLines], [3000, false, false, 0]);
  assert.equal(linesOf(file).at(-1).text, `003000 ${'x'.repeat(32)}`);
  // One of 5 MB too: the first page shows its start and counts every line, and the next page reads it whole.
  write(worktree, { 'giant.txt': numbered(100000, index => `${String(index).padStart(6, '0')} ${'y'.repeat(42)}`) });
  const first = taskPatch(repo, '1'), start = first.files[0], read = Math.floor(CHANGES_PAGE / 50);
  assert.equal(fs.statSync(path.join(worktree, 'giant.txt')).size, 5000000);
  assert.deepEqual([start.path, start.added, linesOf(start).length, start.more, linesOf(start).at(-1).text], ['giant.txt', 100000, read, true, `${String(read).padStart(6, '0')} ${'y'.repeat(42)}`]);
  assert.deepEqual([first.added, first.cut, first.uncounted, first.more], [103000, false, false, true]);
  const next = taskPatch(repo, '1', { pages: 2 }), giant = next.files[0];
  assert.deepEqual([giant.path, giant.added, linesOf(giant).length, giant.note, linesOf(giant).at(-1).text], ['giant.txt', 100000, 100000, null, `100000 ${'y'.repeat(42)}`]);
  assert.deepEqual([next.added, next.cut, next.uncounted], [103000, false, false]);
  // A binary new file is named as one, however large.
  write(worktree, { 'blob.bin': Buffer.concat([Buffer.from([0]), Buffer.alloc(9000000, 1)]) });
  assert.deepEqual(taskPatch(repo, '1').files.find(row => row.path === 'blob.bin').note, 'binary file');
});

// The view reads a patch a page at a time (CHANGES_PAGE): nothing is left out, what is not read
// yet is counted and is a row under its file, and the next page reads on to its last line.
test('taskPatch reads a patch of any size a page at a time: the rest is counted, and the next page reads on to its last line', t => {
  const { repo, worktree } = session(t);
  // About 18 MB of new lines.
  write(worktree, { 'src/coupon.mjs': `${'data '.repeat(11)}\n`.repeat(320000), 'zz later.txt': 'new\n' }); git(worktree, ['add', 'zz later.txt']);
  const changes = taskPatch(repo, '1'), [coupon, later] = changes.files;
  assert.deepEqual([coupon.path, coupon.status, coupon.added, coupon.removed, coupon.more, later.path, later.added, later.more], ['src/coupon.mjs', 'modified', 320000, 1, true, 'zz later.txt', 1, true]);
  const read = linesOf(coupon).length;
  assert.ok(read > 20000 && read < 320001, `a page of it: ${read} lines`); assert.equal(coupon.hidden, 320001 - read);
  assert.deepEqual([changes.added, changes.removed, changes.more, changes.cut, changes.hiddenFiles], [320001, 1, true, false, 0]);
  assert.doesNotMatch(JSON.stringify(changes.files.map(file => file.note)), /not shown/);
  // The view: a row under the file says how many lines are still to come, and the summary says how to read them.
  const rows = changeRows(changes, 100, false);
  assert.deepEqual(rows.filter(row => row.kind === 'more').map(row => [shown(row), row.file]), [[`  … ${(320001 - read).toLocaleString('en-US')} more lines`, 0], ['  … 1 more line', 1]]);
  assert.ok(rows.some(row => shown(row) === 'Long changes show a part at a time. Enter on "more" reads the next part.'), 'the summary says how');
  // As many pages as it takes: whole.
  const whole = taskPatch(repo, '1', { pages: Math.ceil(20 * 1024 * 1024 / CHANGES_PAGE) });
  assert.deepEqual(whole.files.map(file => [file.path, file.status, file.added, file.removed, linesOf(file).length, file.note, file.more ?? false]), [
    ['src/coupon.mjs', 'modified', 320000, 1, 320001, null, false], ['zz later.txt', 'added', 1, 0, 1, null, false],
  ]);
  assert.deepEqual([whole.added, whole.removed, whole.cut, whole.more ?? false, whole.hiddenFiles, whole.hiddenLines], [320001, 1, false, false, 0, 0]);
  assert.equal(changeRows(whole, 100, false).some(row => row.kind === 'more'), false);
});

// However many lines a file shows, its rows are drawn: a file of 300,000 lines unfolds.
test('changeRows draws a file of any number of lines', () => {
  const changes = buildChanges({ untracked: ['orders.jsonl'], read: () => ({ bytes: Buffer.from('{"order":1}\n'.repeat(300000)), size: 300000 * 12 }) });
  const rows = changeRows(changes, 100, false);
  assert.equal(rows.filter(row => row.kind === 'add').length, 300000);
  assert.equal(shown(rows.at(-1)).trim(), '300000 + {"order":1}');
});

// A new file of any size: the view reads a page of it, counts every line of it without holding
// it, and reads on a page at a time. A file far larger than a string can hold never fails it.
test('taskPatch reads a new file larger than a page a page at a time, counting every line of it', t => {
  const { repo, worktree } = session(t);
  const line = index => `${String(index).padStart(7, '0')} ${'z'.repeat(41)}\n`, total = Math.ceil(CHANGES_PAGE * 2.5 / 50);
  const fd = fs.openSync(path.join(worktree, 'dump.jsonl'), 'w');
  for (let at = 1; at <= total; at += 20000) fs.writeSync(fd, Array.from({ length: Math.min(20000, total - at + 1) }, (_, n) => line(at + n)).join(''));
  fs.closeSync(fd);
  assert.ok(fs.statSync(path.join(worktree, 'dump.jsonl')).size > CHANGES_PAGE * 2);
  for (const [pages, more] of [[1, true], [2, true], [3, false]]) {
    const changes = taskPatch(repo, '1', { pages }), [file] = changes.files, read = linesOf(file).length;
    assert.deepEqual([file.path, file.added, file.note, file.more ?? false, changes.more ?? false, changes.cut, changes.uncounted], ['dump.jsonl', total, null, more, more, false, false], `${pages} pages`);
    assert.equal(read, more ? Math.floor(pages * CHANGES_PAGE / 50) : total, `${pages} pages: the lines read`);
    assert.equal(file.hidden, total - read); assert.equal(linesOf(file).at(-1).text, line(read).trimEnd());
    assert.equal(changes.added, total, 'every line counted');
  }
});

test('taskPatch answers an empty list for a conversation', t => {
  const { repo, root } = session(t);
  saveTask(repo, { id: '2', kind: 'conversation', worktree: root, base: null, branch: null, goal: 'A question', state: 'answered', createdAt: new Date().toISOString(), runs: [], reviews: [], messages: [], sessions: {} });
  const changes = taskPatch(repo, '2');
  assert.deepEqual({ base: changes.base, branch: changes.branch, files: changes.files, added: changes.added, removed: changes.removed, cut: changes.cut }, { base: null, branch: null, files: [], added: 0, removed: 0, cut: false });
  assert.deepEqual(changeRows(changes, 80, false).map(row => [row.kind, row.text]), [['summary', 'No changes yet.']]);
  assert.equal(changeSummary(changes), 'Changes');
  // A session with a worktree and no edits reads the same.
  assert.deepEqual(taskPatch(repo, '1').files, []);
});

test('buildChanges applies its limits and takes the totals from Git when the patch is cut short', t => {
  const root = fixture(t, { 'a.txt': numbered(10), 'b.txt': numbered(10), 'c.txt': numbered(10) });
  write(root, { 'a.txt': numbered(10, index => `changed ${index}`), 'b.txt': `${'y'.repeat(50)}\n${numbered(10)}`, 'c.txt': numbered(12), 'd new.txt': 'fresh\n' }); git(root, ['add', 'd new.txt']);
  const patch = patchOf(root), counts = raw(root, ['diff', '--find-renames', '--raw', '--numstat', '-z', 'HEAD', '--']);
  const small = buildChanges({ base: 'main', branch: 'topic', patch }, { files: 2, fileLines: 4, lines: 6, lineChars: 20, previewBytes: 64000 });
  assert.deepEqual(small.files.map(file => [file.path, file.added, file.removed, linesOf(file).length, file.hidden, file.note]), [['a.txt', 10, 10, 4, 16, '16 more lines not shown'], ['b.txt', 1, 0, 2, 2, '2 more lines not shown']]);
  assert.deepEqual([small.added, small.removed, small.cut, small.hiddenFiles, small.hiddenLines, small.uncounted], [14, 10, true, 2, 19, false]);
  assert.deepEqual(linesOf(small.files[1])[0], { kind: 'add', old: null, now: 1, text: 'y'.repeat(20), more: 30 });
  // Half a patch, as Git hands it over when the whole one is too large to hold.
  const half = buildChanges({ patch: patch.slice(0, patch.indexOf(`+${'y'.repeat(50)}`) + 20), counts });
  assert.deepEqual(half.files.map(file => [file.path, file.status, file.added, file.removed, file.note]), [['a.txt', 'modified', 10, 10, null], ['b.txt', 'modified', 1, 0, '1 more line not shown'], ['c.txt', 'modified', 2, 0, '2 more lines not shown'], ['d new.txt', 'added', 1, 0, '1 more line not shown']]);
  assert.deepEqual([half.added, half.removed, half.cut, half.hiddenFiles, half.hiddenLines], [14, 10, true, 0, 4]);
  assert.deepEqual(linesOf(half.files[1]), []);
  // New files are read one at a time, and not at all once the list is full.
  const asked = [], full = buildChanges({ untracked: ['one.txt', 'gone.txt', 'two.txt', 'three.txt'], read: name => { asked.push(name); return name === 'gone.txt' ? null : { bytes: Buffer.from('a\nb\n'), size: 4 }; } }, { files: 2, fileLines: Infinity, lines: Infinity, lineChars: Infinity, previewBytes: Infinity });
  assert.deepEqual(asked, ['one.txt', 'gone.txt', 'two.txt']);
  assert.deepEqual([full.files.map(file => file.path), full.hiddenFiles, full.added, full.cut, full.uncounted], [['one.txt', 'two.txt'], 1, 4, true, true]);
});

// What a row shows: the terminal library reads its tags, with every style taken as a style.
const shown = row => blessed.helpers.parseTags(row.text, { program: { _attr: () => '' } });
// How wide a row is, by the app's own measure.
const widthOf = row => blessed.unicode.strWidth(visible(row.text));
// A file header: the name at the left, the counts at the right edge.
const edge = (left, right, width = 80) => left + ' '.repeat(width - blessed.unicode.strWidth(left) - blessed.unicode.strWidth(right)) + right;
const LONG = `  const note = '${'long text '.repeat(30)}end';`;
// The lines of a file as they read once their rows are joined. A row with a sign or a number
// starts a line; the rows after it stand under the line's own first character.
function joined(rows, width, gutter = 8) {
  const out = [];
  let hang = 0;
  for (const text of rows.map(shown)) {
    if (text.slice(0, gutter).trim()) { const body = text.slice(gutter); hang = Math.min(body.length - body.trimStart().length, (width - gutter) >> 1); out.push(body); }
    else out[out.length - 1] += text.slice(gutter + hang);
  }
  return out;
}
const PATCH = [
  'diff --git a/src/coupon.mjs b/src/coupon.mjs', 'index 1111111..2222222 100644', '--- a/src/coupon.mjs', '+++ b/src/coupon.mjs', '@@ -8,4 +8,5 @@ export function normalize(value) {',
  ' \tconst text = String(value);', '-\treturn text;', '+\treturn text.trim() // {bold}not a tag{/bold} {red-fg}', `+  const note = '${'long text '.repeat(30)}end';`, '+ab\tc\x1b[31m red \x07 bell', ' }',
  'diff --git a/docs/old name.md b/docs/guides/a much longer new name.md', 'similarity index 90%', 'rename from docs/old name.md', 'rename to docs/guides/a much longer new name.md', 'index 3333333..4444444 100644',
  '--- a/docs/old name.md', '+++ b/docs/guides/a much longer new name.md', '@@ -998,3 +998,3 @@', ' context', '-日本語のテキスト old', '+日本語のテキスト new e\u0301', ' last', '\\ No newline at end of file',
  'diff --git a/logo.png b/logo.png', 'index 5555555..6666666 100644', 'Binary files a/logo.png and b/logo.png differ', '',
].join('\n');
const sample = () => buildChanges({ base: 'a1b2c3d4'.repeat(5), branch: 'feat/task-3', patch: PATCH, untracked: ['notes/new.txt'], read: () => ({ bytes: Buffer.from('one\ntwo\n'), size: 8 }) });

test('changeRows draws the summary, each file, its hunks and its numbered lines', () => {
  const rows = changeRows(sample(), 80, false);
  assert.deepEqual(rows.slice(0, 9).map(shown), [
    '4 files changed · +6 −2',
    '',
    edge('▾ src/coupon.mjs', '+3 −1'),
    // The hunk says where it is in words: the file, the line of its first change, the function.
    'src/coupon.mjs · line 9 · export function normalize(value) {',
    ' 8  8       const text = String(value);',
    ' 9    -     return text;',
    '    9 +     return text.trim() // {bold}not a tag{/bold} {red-fg}',
    `   10 + ${LONG.slice(0, 71)}`,
    `          ${LONG.slice(71, 141)}`,
  ]);
  assert.deepEqual(rows.slice(0, 9).map(row => [row.kind, row.file]), [['summary', null], ['blank', null], ['file', 0], ['hunk', 0], ['context', 0], ['del', 0], ['add', 0], ['add', 0], ['add', 0]]);
  // Content is shown as it is written: braces are text, never a style.
  assert.equal(rows[6].text, '    9 +     return text{bold}{underline}.trim() // {open}bold{close}not a tag{open}/bold{close} {open}red-fg{close}{/underline}{/bold}');
  // A tab goes to the next multiple of 4, and a control character becomes a visible sign.
  const odd = rows.find(row => shown(row).includes('bell'));
  assert.equal(shown(odd), '   11 + ab  c␛[31m red ␇ bell');
  for (const row of rows) assert.doesNotMatch(row.text, /[\x00-\x1f\x7f-\x9f]/);
  // A long line goes on under its own first character, ends each row after a word, and loses nothing.
  const long = rows.filter((row, index) => row.kind === 'add' && index >= 7 && index < rows.findIndex(row => row === odd));
  assert.equal(long.length, 5);
  assert.deepEqual(joined(long, 80), [LONG]);
  for (const row of long.slice(1)) assert.match(shown(row), /^ {10}\S/);
  for (const row of long.slice(0, -1)) assert.match(shown(row), / $/);
  // Numbers are as wide as the largest one in their file.
  const second = rows.filter(row => row.file === 1).map(shown);
  assert.deepEqual(second, [
    edge('▾ docs/guides/a much longer new name.md', 'renamed from docs/old name.md   +1 −1'),
    'docs/guides/a much longer new name.md · line 999',
    ' 998  998   context',
    ' 999      - 日本語のテキスト old',
    '      999 + 日本語のテキスト new e\u0301',
    '1000 1000   last',
    '            no line break at the end of the file',
  ]);
  assert.deepEqual(rows.filter(row => row.file === 2).map(row => [row.kind, shown(row)]), [['file', edge('▾ logo.png', 'binary')]]);
  assert.deepEqual(rows.filter(row => row.file === 3).map(shown), [edge('▾ notes/new.txt', 'new   +2 −0'), 'notes/new.txt · line 1', '  1 + one', '  2 + two']);
  // Nothing of Git's own header reaches the view.
  for (const row of rows) assert.doesNotMatch(shown(row), /^(?:diff --git|index [0-9a-f]|--- |\+\+\+ |@@ )/);
  assert.equal(rows.filter(row => row.kind === 'blank').length, 4);
});

test('changeRows folds files and keeps every row inside the width', () => {
  const changes = sample();
  assert.deepEqual(changeRows(changes, 80, false, { open: new Set() }).map(shown), [
    '4 files changed · +6 −2', '',
    edge('▸ src/coupon.mjs', '+3 −1'), edge('▸ docs/guides/a much longer new name.md', 'renamed from docs/old name.md   +1 −1'), edge('▸ logo.png', 'binary'), edge('▸ notes/new.txt', 'new   +2 −0'),
  ]);
  const one = changeRows(changes, 80, false, { open: new Set([3]) });
  assert.deepEqual(one.map(row => row.kind), ['summary', 'blank', 'file', 'file', 'file', 'file', 'hunk', 'add', 'add']);
  assert.deepEqual(one.filter(row => row.kind === 'file').map(row => shown(row)[0]), ['▸', '▸', '▸', '▾']);
  // A path that does not fit loses its middle and keeps the file name. A rename with no room for its old path says so in a word.
  const narrow = changeRows({ ...changes, files: [{ ...changes.files[0], path: 'packages/storefront/src/components/checkout/CouponField.tsx', status: 'deleted' }, changes.files[1]] }, 40, false, { open: new Set() });
  assert.deepEqual(narrow.slice(1).map(shown), ['', '▸ packa…/CouponField.tsx  deleted  +3 −1', '▸ …ch longer new name.md  renamed  +1 −1']);
  assert.equal(shown(changeRows({ ...changes, files: [{ ...changes.files[0], status: 'deleted' }] }, 60, false, { open: new Set() })[2]), edge('▸ src/coupon.mjs', 'deleted  +3 −1', 60));
  for (const colour of [true, false]) for (const open of [undefined, new Set(), new Set([0, 2])]) for (let width = 40; width <= 300; width++) {
    const rows = changeRows(changes, width, colour, { open });
    for (const row of rows) assert.ok(widthOf(row) <= width, `${width}: ${shown(row)}`);
    // The counts sit at the right edge.
    for (const row of rows.filter(row => row.kind === 'file')) assert.equal(widthOf(row), width, `${width}: ${shown(row)}`);
    // Whatever the width, the lines of a file read the same once their rows are joined.
    if (!open && !colour) assert.deepEqual(joined(rows.filter(row => row.file === 0 && row.kind === 'add'), width), ['    return text.trim() // {bold}not a tag{/bold} {red-fg}', LONG, 'ab  c␛[31m red ␇ bell']);
  }
});

test('changeRows colours added and removed lines, and reads the same without colour', () => {
  const changes = sample(), coloured = changeRows(changes, 80, true), bare = changeRows(changes, 80, false);
  assert.deepEqual(coloured.map(shown), bare.map(shown));
  assert.deepEqual(coloured.map(row => [row.kind, row.file]), bare.map(row => [row.kind, row.file]));
  // Green for added, red for removed, grey for the lines around them, and the numbers dimmer than all three.
  assert.equal(coloured[6].text, '{241-fg}    9{/} {79-fg}+     return text{/}{121-fg}{bold}{underline}.trim() // {open}bold{close}not a tag{open}/bold{close} {open}red-fg{close}{/underline}{/bold}{/}');
  assert.equal(coloured[5].text, '{241-fg} 9   {/} {203-fg}-     return text{/}{217-fg}{bold}{underline};{/underline}{/bold}{/}');
  assert.equal(coloured[4].text, '{241-fg} 8  8{/} {247-fg}      const text = String(value);{/}');
  // The place of a hunk is blue, the function around it grey.
  assert.equal(coloured[3].text, '{75-fg}src/coupon.mjs · line 9{/}{247-fg} · export function normalize(value) {open}{/}');
  assert.match(coloured[2].text, /^\{247-fg\}▾\{\/\} \{255-fg\}\{bold\}src\/coupon\.mjs\{\/bold\}\{\/\} +\{79-fg\}\+3\{\/\} \{203-fg\}−1\{\/\}$/);
  assert.match(coloured[0].text, /\{79-fg\}\+6\{\/\} \{203-fg\}−2\{\/\}$/);
  // Without colour the signs carry the meaning.
  for (const row of bare) assert.doesNotMatch(row.text, /-fg\}|-bg\}/);
  assert.deepEqual(bare.filter(row => row.file === 3 && row.kind === 'add').map(row => row.text), ['  1 + one', '  2 + two']);
  // The words that changed are bold and underlined, with or without colour.
  assert.equal(bare[5].text, ' 9    -     return text{bold}{underline};{/underline}{/bold}');
});

test('changeRows masks secrets, hides Windows line ends and says what a limit left out', () => {
  const key = [keyLike('-----BEGIN RSA ', 'PRIVATE KEY-----'), 'MIIEowIBAAKCAQEAsecretsecretsecret', 'c2VjcmV0c2VjcmV0c2VjcmV0', '-----END RSA PRIVATE KEY-----', 'after the key'];
  const file = (name, lines) => ({ path: name, from: null, status: 'added', binary: false, added: lines.length, removed: 0, hunks: [{ header: `@@ -0,0 +1,${lines.length} @@`, lines: lines.map((text, index) => ({ kind: 'add', old: null, now: index + 1, text })) }], note: null, hidden: 0 });
  const text = rows => rows.filter(row => row.kind === 'add').map(row => shown(row).replace(/^\s*\d+ \+ /, ''));
  assert.deepEqual(text(changeRows({ files: [file('id_rsa', [...key, `const token = "${keyLike('sk-', 'abcdefghijklmnopqrstuvwx')}";`])], added: 6, removed: 0 }, 80, false)), ['[redacted]', '[redacted]', '[redacted]', '[redacted]', 'after the key', 'const [redacted];']);
  // A file with Windows line ends shows no mark for them. A change of line ends shows each one.
  assert.deepEqual(text(changeRows({ files: [file('win.txt', ['a\r', 'b\r'])], added: 2, removed: 0 }, 80, false)), ['a', 'b']);
  assert.deepEqual(text(changeRows({ files: [file('mixed.txt', ['a\r', 'b', 'x\u202ey'])], added: 3, removed: 0 }, 80, false)), ['a␍', 'b', 'x<U+202E>y']);
  // A very long line shows whole, on as many rows as it needs.
  const minified = { untracked: ['min.js'], read: () => ({ bytes: Buffer.from(`${'z'.repeat(5000)}\n`), size: 5001 }) }, whole = buildChanges(minified);
  assert.equal(whole.cut, false); assert.equal(linesOf(whole.files[0])[0].text, 'z'.repeat(5000));
  assert.equal(changeRows(whole, 120, false).filter(row => row.kind === 'add').map(row => shown(row).slice(6)).join(''), 'z'.repeat(5000));
  // Where a caller gives limits, a very long line keeps its start and says how much is missing.
  const clipped = buildChanges(minified, { files: Infinity, fileLines: Infinity, lines: Infinity, lineChars: 2000, previewBytes: Infinity }), rows = changeRows(clipped, 120, false);
  assert.equal(clipped.cut, true); assert.equal(linesOf(clipped.files[0])[0].more, 3000);
  assert.deepEqual(rows.filter(row => row.kind === 'note').map(shown), ['Parts of some files are not shown. Each file says what is missing.', '      … 3,000 more characters not shown']);
  assert.equal(rows.filter(row => row.kind === 'add').map(row => shown(row).slice(6)).join(''), 'z'.repeat(2000));
  // The summary uses separators, one file is singular, and a path cannot draw a style or a control.
  const big = changeRows({ base: 'origin/main', branch: 'feat/task-2', files: [{ ...file('a{bold}\x1b[2J.txt', ['x']), added: 2468, removed: 177 }], added: 2468, removed: 177, cut: false }, 80, false, { open: new Set() });
  assert.deepEqual(big.map(shown), ['1 file changed · +2,468 −177', '', edge('▸ a{bold}␛[2J.txt', 'new  +2,468 −177')]);
  assert.equal(changeSummary({ files: new Array(24).fill(null) }), 'Changes 24'); assert.equal(changeSummary({ files: [], hiddenFiles: 1200 }), 'Changes 1,200'); assert.equal(changeSummary(null), 'Changes');
});

test('changeRows takes line notes: the summary says how, each note shows under its line, and they go to the model as one message', () => {
  const changes = sample(), notes = new Map();
  let rows = changeRows(changes, 80, false, { open: new Set([0]), notes });
  assert.deepEqual(rows.slice(0, 2).map(shown), ['4 files changed · +6 −2', '+ beside a line notes what should change. Notes go to the model together.']);
  // Every row of a line carries it, so a note can be put on any of them.
  const added = rows.find(row => shown(row).includes('return text.trim()')), removed = rows.find(row => row.kind === 'del');
  assert.deepEqual({ ...added.line, text: undefined }, { path: 'src/coupon.mjs', kind: 'add', old: null, now: 9, text: undefined });
  assert.equal(added.line.text, '    return text.trim() // {bold}not a tag{/bold} {red-fg}');
  assert.equal(rows.find(row => row.kind === 'hunk').line, undefined);
  notes.set(noteKey(added.line), { ...added.line, note: 'keep the {bold} comment out' });
  notes.set(noteKey(removed.line), { ...removed.line, note: 'why was this removed?' });
  rows = changeRows(changes, 80, false, { open: new Set([0]), notes });
  assert.equal(shown(rows[1]), '2 notes. s sends them to the model together.');
  const at = rows.findIndex(row => row === rows.find(row => shown(row).includes('return text.trim()')));
  assert.deepEqual(rows.slice(at - 2, at + 2).map(row => [row.kind, shown(row)]), [
    ['del', ' 9    -     return text;'], ['mark', '        ✎ why was this removed?'],
    ['add', '    9 +     return text.trim() // {bold}not a tag{/bold} {red-fg}'], ['mark', '        ✎ keep the {bold} comment out'],
  ]);
  assert.equal(rows[at + 1].line.now, 9);
  for (const row of rows) assert.ok(widthOf(row) <= 80, shown(row));
  // Without the option the view is as it was.
  assert.equal(changeRows(changes, 80, false).some(row => row.kind === 'mark' || /to the model/.test(shown(row))), false);
  // An empty project offers no notes.
  assert.deepEqual(changeRows({ files: [] }, 80, false, { notes: new Map() }).map(shown), ['No changes yet.']);
  // With every change gone the notes still show, each with its line as it was, under how to send them.
  const gone = changeRows({ files: [] }, 80, false, { notes }).map(shown);
  assert.deepEqual(gone.slice(0, 2), ['No changes yet.', '2 notes. s sends them to the model together.']); assert.equal(gone.filter(text => text.startsWith('✎')).length, 2); assert.equal(gone.filter(text => /has changed since this note\. It was:/.test(text)).length, 2);
  assert.equal(changeRows({ files: [] }, 80, false, { notes: new Map([...notes].slice(0, 1)) }).map(shown)[1], '1 note. s sends it to the model.');
  assert.equal(notesMessage(notes), [
    'Notes on your changes. Change what each one asks:',
    '', 'src/coupon.mjs, removed line 9: return text;', 'why was this removed?',
    '', 'src/coupon.mjs, line 9: return text.trim() // {bold}not a tag{/bold} {red-fg}', 'keep the {bold} comment out',
  ].join('\n'));
  assert.equal(notesMessage(new Map()), '');
});

// What a session's computer sends of its changes (taskDetails): Git's patch, then each file
// Git does not track under its name.
const SENT = [PATCH.replace(/similarity index 90%\n/, ''), 'New file: docs/changes.md\n# Changes\n\n- one\n', 'New file: bin/tool\n(binary content)', 'New file: notes/open.txt\nno line end', 'New path: pipes/in (not a regular file)',
  'New file: logs/big.log\nline 9,998\nline 9,999\n\n[File preview truncated.]', 'New file: empty.txt\n', 'New file: last.txt\nNew files end here\n'].join('\n');

test('sessionChanges reads what a session sends: the patch, then every new file, whole, with no limit of the view', () => {
  const changes = sessionChanges(SENT);
  assert.deepEqual(changes.files.map(file => [file.path, file.status, file.binary, file.added, file.removed, file.note]), [
    ['src/coupon.mjs', 'modified', false, 3, 1, null], ['docs/guides/a much longer new name.md', 'renamed', false, 1, 1, null], ['logo.png', 'modified', true, 0, 0, 'binary file'],
    ['docs/changes.md', 'added', false, 3, 0, null], ['bin/tool', 'added', true, 0, 0, 'binary file'], ['notes/open.txt', 'added', false, 1, 0, null], ['pipes/in', 'added', false, 0, 0, 'not a regular file'],
    ['logs/big.log', 'added', false, 2, 0, 'only the end of this file was sent'], ['empty.txt', 'added', false, 0, 0, 'empty file'], ['last.txt', 'added', false, 1, 0, null],
  ]);
  assert.deepEqual([changes.added, changes.removed, changes.hiddenFiles, changes.hiddenLines, changes.base, changes.branch], [11, 2, 0, 0, null, null]);
  // A new file's lines are numbered from 1, and one that does not end with a line break says so.
  assert.deepEqual(linesOf(changes.files[3]), [{ kind: 'add', old: null, now: 1, text: '# Changes' }, { kind: 'add', old: null, now: 2, text: '' }, { kind: 'add', old: null, now: 3, text: '- one' }]);
  assert.deepEqual(linesOf(changes.files[5]), [{ kind: 'add', old: null, now: 1, text: 'no line end', eol: false }]);
  assert.deepEqual(linesOf(changes.files[9]), [{ kind: 'add', old: null, now: 1, text: 'New files end here' }]);
  // Only the end of a large new file is sent: its lines have no numbers, and the totals say they are short.
  assert.deepEqual(linesOf(changes.files[7]).map(line => [line.now, line.text]), [[null, 'line 9,998'], [null, 'line 9,999']]);
  assert.deepEqual([changes.cut, changes.uncounted], [true, true]);
  assert.equal(shown(changeRows(changes, 80, false, { open: new Set([7]) }).find(row => row.kind === 'hunk')), 'logs/big.log · the end of the file');
  // A line of the patch that reads like the start of a new file is a line of its hunk.
  const tricky = sessionChanges(['diff --git a/a.txt b/a.txt', '--- a/a.txt', '+++ b/a.txt', '@@ -1,2 +1,2 @@', '-New file: old.txt', '+New file: new.txt', ' New file: kept.txt', 'New file: real.txt', 'one', ''].join('\n'));
  assert.deepEqual(tricky.files.map(file => [file.path, file.added, file.removed, linesOf(file).map(line => line.text)]), [['a.txt', 1, 1, ['New file: old.txt', 'New file: new.txt', 'New file: kept.txt']], ['real.txt', 1, 0, ['one']]]);
  // New files alone, as for a session that only added some, and no text at all.
  assert.deepEqual(sessionChanges('\nNew file: only.txt\nfirst\nsecond\n').files.map(file => [file.path, file.added]), [['only.txt', 2]]);
  assert.deepEqual([sessionChanges('').files, sessionChanges(null).files, sessionChanges('').cut], [[], [], false]);
  // Nothing is left out for its size: 300 files of 100 lines, a file of 30,000 lines, a line of 50,000 characters.
  const many = Array.from({ length: 300 }, (_, file) => [`diff --git a/src/f${file}.mjs b/src/f${file}.mjs`, `--- a/src/f${file}.mjs`, `+++ b/src/f${file}.mjs`, '@@ -1,100 +1,100 @@', ...Array.from({ length: 100 }, (_, line) => `-old ${line}`), ...Array.from({ length: 100 }, (_, line) => `+new ${line}`)].join('\n')).join('\n');
  const large = sessionChanges([many, `New file: big.txt\n${numbered(30000)}`, `New file: wide.txt\n${'w'.repeat(50000)}\n`].join('\n'));
  assert.deepEqual([large.files.length, large.added, large.removed, large.cut, large.hiddenFiles, large.hiddenLines], [302, 60001, 30000, false, 0, 0]);
  assert.equal(linesOf(large.files[300]).length, 30000); assert.equal(linesOf(large.files[300]).at(-1).text, 'line 30000');
  assert.deepEqual([linesOf(large.files[301])[0].text.length, linesOf(large.files[301])[0].more], [50000, undefined]);
  assert.ok(large.files.every(file => !file.hidden && !file.note));
  // Where the changes are only named: the files and the lines, as the view's own summary counts them.
  assert.equal(changeCounts(changes, false), '10 files · +11 −2'); assert.equal(changeCounts(large, false), '302 files · +60,001 −30,000'); assert.equal(changeCounts({ files: [{}], added: 1, removed: 0 }, false), '1 file · +1 −0');
  assert.equal(changeCounts(changes, true), '{255-fg}10 files{/}{241-fg} · {/}{79-fg}+11{/} {203-fg}−2{/}');
});

// The line the owner could not read in the chat: one template literal of about 400 characters,
// changed inside a function far down its file.
const WIDE = tail => `    lines.push(\`\\nMatching orders with the same coupon on this page (\${d.matchingOrders.length} returned; \${Math.min(d.matchingOrders.length, 5)} shown; \${Math.max(0, d.matchingOrders.length - 5)} omitted; may include this order's own sample; matched by page + coupon code, not by customer — some may belong to a different customer, so do not report their dates, totals${tail} as this order's):\`);`;
const REPORT = ['diff --git a/src/report/format.mjs b/src/report/format.mjs', 'index 1111111..2222222 100644', '--- a/src/report/format.mjs', '+++ b/src/report/format.mjs', '@@ -644,9 +644,15 @@ function formatOrderDetail(d, ctx = {}) {',
  '     // so this list can hold orders from a DIFFERENT customer.', '     // Calling them "the same order" made two reports mix up these dates.', `-${WIDE(' or buyers')}`, `+${WIDE(', buyers or notes')}`, '     d.matchingOrders.slice(0, 5).forEach((o, i) => {',
  "       lines.push(`  ${i + 1}. ${ctx.user?.(o.buyer) ?? o.buyer} on ${o.placedAt} — ${o.total ?? 'unknown total'}`);", '+      // Each row carries its own stored title, so a reply that', '+      // describes one order quotes it instead of the caveat above.', "+      // The header forbids reporting these as this order's.",
  '+      if (o.title) lines.push(`     ${o.title}`);', '+      if (o.note) lines.push(`     note: ${o.note}`);', "+      if (o.refunded) lines.push('     refunded');", '     });', '   }', "   return lines.join('\\n');", ''].join('\n');

test('changeRows makes a very long line readable at every width: the sign and the numbers keep their columns, and the line goes on under its own text', () => {
  assert.deepEqual([WIDE(' or buyers').length, WIDE(', buyers or notes').length], [400, 407]);
  const changes = sessionChanges(REPORT);
  assert.deepEqual([changes.files.length, changes.added, changes.removed], [1, 7, 1]);
  // 72 columns, about what the pane has beside the list in a terminal 120 wide.
  const rows = changeRows(changes, 72, false).map(shown);
  assert.deepEqual(rows.slice(0, 20), [
    '1 file changed · +7 −1',
    '',
    edge('▾ src/report/format.mjs', '+7 −1', 72),
    'src/report/format.mjs · line 646 · function formatOrderDetail(d, ctx = …',
    '644 644       // so this list can hold orders from a DIFFERENT customer.',
    '645 645       // Calling them "the same order" made two reports mix up ',
    '              these dates.',
    '646     -     lines.push(`\\nMatching orders with the same coupon on ',
    '              this page (${d.matchingOrders.length} returned; ',
    '              ${Math.min(d.matchingOrders.length, 5)} shown; ',
    '              ${Math.max(0, d.matchingOrders.length - 5)} omitted; may ',
    "              include this order's own sample; matched by page + coupon ",
    '              code, not by customer — some may belong to a different ',
    '              customer, so do not report their dates, totals or buyers ',
    "              as this order's):`);",
    '    646 +     lines.push(`\\nMatching orders with the same coupon on ',
    '              this page (${d.matchingOrders.length} returned; ',
    '              ${Math.min(d.matchingOrders.length, 5)} shown; ',
    '              ${Math.max(0, d.matchingOrders.length - 5)} omitted; may ',
    "              include this order's own sample; matched by page + coupon ",
  ]);
  for (const colour of [true, false]) for (let width = 24; width <= 200; width++) {
    const drawn = changeRows(changes, width, colour), lines = drawn.filter(row => ['context', 'add', 'del'].includes(row.kind)), texts = lines.map(shown);
    for (const row of drawn) assert.ok(widthOf(row) <= width, `${width}: ${shown(row)}`);
    // Git's own header rows are never shown, and the place of the hunk is said in words.
    for (const row of drawn) assert.doesNotMatch(shown(row), /^(?:diff --git|index [0-9a-f]|--- |\+\+\+ |@@ )/, `${width}`);
    assert.match(shown(drawn.find(row => row.kind === 'hunk')), width >= 40 ? /format\.mjs · line 646/ : /format\.mjs/, `${width}`);
    // The first row of a line holds its numbers and its sign; the rows after it hold neither,
    // and start under the line's first character, so the sign's column reads + or - or nothing.
    for (const text of texts) assert.match(text, /^(?:\d{3}| {3}) (?:\d{3}| {3}) [-+ ] /, `${width}: ${text}`);
    assert.deepEqual(texts.filter(text => text.slice(0, 8).trim()).map(text => text.slice(0, 10)), ['644 644   ', '645 645   ', '646     - ', '    646 + ', '647 647   ', '648 648   ', '    649 + ', '    650 + ', '    651 + ', '    652 + ', '    653 + ', '    654 + ', '649 655   ', '650 656   ', '651 657   '], `${width}`);
    for (const text of texts.filter(text => !text.slice(0, 8).trim())) assert.match(text, /^ {10} *\S/, `${width}: ${text}`);
    // Nothing of the line is lost or added, whatever the width.
    if (!colour) assert.deepEqual(joined(lines, width, 10).slice(2, 4), [WIDE(' or buyers'), WIDE(', buyers or notes')], `${width}`);
    // Where a row has room for words, no word is cut in two.
    if (width >= 60) texts.forEach((text, at) => { const next = texts[at + 1] ?? 'x'; assert.ok(next.slice(0, 8).trim() || !(/\w$/.test(text) && /^\w/.test(next.trimStart())), `${width}: cut inside a word: ${text}`); });
  }
  // Coloured, the sign and the text of an added row are green, of a removed row red, and a row that goes on keeps its colour.
  const coloured = changeRows(changes, 72, true).map(row => row.text);
  assert.equal(coloured[7], '{241-fg}646    {/} {203-fg}-     lines.push(`\\nMatching orders with the same coupon on {/}');
  assert.equal(coloured[8], '              {203-fg}this page (${open}d.matchingOrders.length{close} returned; {/}');
  assert.equal(coloured[15], '{241-fg}    646{/} {79-fg}+     lines.push(`\\nMatching orders with the same coupon on {/}');
  assert.equal(coloured[16], '              {79-fg}this page (${open}d.matchingOrders.length{close} returned; {/}');
  assert.equal(coloured[4], '{241-fg}644 644{/} {247-fg}      // so this list can hold orders from a DIFFERENT customer.{/}');
  // One line of a megabyte is cut into rows as fast as the same text in many lines.
  const line = 'const value = compute(first, second); '.repeat(28000), mega = sessionChanges(`New file: min.js\n${line}\n`), started = Date.now(), wide = changeRows(mega, 100, false);
  assert.ok(Date.now() - started < 3000, `a line of a megabyte took ${Date.now() - started} ms`);
  assert.ok(line.length > 1000000); assert.equal(joined(wide.filter(row => row.kind === 'add'), 100, 6)[0], line);
});

// The words a row stresses: bold and underlined, with or without colour.
const marked = row => [...row.text.matchAll(/\{bold\}\{underline\}(.*?)\{\/underline\}\{\/bold\}/g)].map(found => found[1]);
// One file with one hunk of these lines, as a session sends it.
const hunkOf = lines => sessionChanges(['diff --git a/src/report.mjs b/src/report.mjs', 'index 1111111..2222222 100644', '--- a/src/report.mjs', '+++ b/src/report.mjs', `@@ -1,${lines.filter(line => line[0] !== '+').length} +1,${lines.filter(line => line[0] !== '-').length} @@`, ...lines, ''].join('\n'));
const changed = (changes, width, colour = false) => changeRows(changes, width, colour).filter(row => row.kind === 'add' || row.kind === 'del');

test('changeRows marks the words that changed inside a changed line, and only those: a line of 400 characters shows the few words that were added', () => {
  // The line the owner could not read: about 400 characters, and only `, buyers or notes` was added.
  const changes = hunkOf([' function report(d) {', `-${WIDE('')}`, `+${WIDE(', buyers or notes')}`, ' }']);
  assert.deepEqual([WIDE('').length, WIDE(', buyers or notes').length], [390, 407]);
  for (const colour of [true, false]) for (const width of [24, 30, 54, 76, 100, 136, 300, 500]) {
    const rows = changed(changes, width, colour), added = rows.filter(row => row.kind === 'add'), removed = rows.filter(row => row.kind === 'del');
    // The marks go on over the rows the line takes, and hold the added words and nothing else.
    // A mark that goes on in the next row leaves out the space its row ends with.
    assert.equal(added.flatMap(marked).join(' ').replace(/ +/g, ' ').replace(/^, /, ','), ',buyers or notes', `${width}`);
    for (const text of added.flatMap(marked)) assert.equal(text, text.trim(), `${width}`);
    // The removed line lost nothing that the added one does not have: it has no marks.
    assert.deepEqual(removed.flatMap(marked), [], `${width}`);
    // The marks change no character and no width.
    assert.deepEqual(joined(rows, width, 6), [WIDE(''), WIDE(', buyers or notes')], `${width}`);
    for (const row of rows) assert.ok(widthOf(row) <= width, `${width}: ${shown(row)}`);
  }
  // With colour the changed words are a lighter green, bold and underlined, and the rest of the line keeps its green.
  assert.ok(changed(changes, 500, true)[1].text.endsWith("their dates, totals{/}{121-fg}{bold}{underline}, buyers or notes{/underline}{/bold}{/}{79-fg} as this order's):`);{/}"));
  // Without colour, or in a terminal with few colours, they are bold and underlined all the same.
  assert.ok(changed(changes, 500, false)[1].text.endsWith("their dates, totals{bold}{underline}, buyers or notes{/underline}{/bold} as this order's):`);"));
  // A removed line's lost words are marked in a lighter red.
  const both = changed(hunkOf([`-${WIDE(' or buyers')}`, `+${WIDE(', buyers or notes')}`]), 500, true);
  assert.deepEqual(both.map(marked), [['or'], [',', 'or notes']]);
  assert.match(both[0].text, /totals \{\/\}\{217-fg\}\{bold\}\{underline\}or\{\/underline\}\{\/bold\}\{\/\}\{203-fg\} buyers as this/);

  // Lines are paired as a reader pairs them: each with the one most like it, wherever it stands in the change.
  const moved = hunkOf(['-const alpha = readConfig(path, options);', '-const beta = computeTotals(orders);', '-return render(alpha, beta);', "+import fs from 'node:fs';", '+const beta = computeTotals(orders, coupons);', '+const alpha = readConfig(file, options);']);
  assert.deepEqual(changed(moved, 100).map(row => [shown(row).slice(6), marked(row)]), [
    ['const alpha = readConfig(path, options);', ['path']], ['const beta = computeTotals(orders);', []], ['return render(alpha, beta);', []],
    ["import fs from 'node:fs';", []], ['const beta = computeTotals(orders, coupons);', [', coupons']], ['const alpha = readConfig(file, options);', ['file']],
  ]);
  // A line with nothing in common with the one beside it has no marks: it reads as a line removed and a line added.
  assert.deepEqual(changed(hunkOf(['-const total = sum(cart.items);', "+throw new Error('Not here yet');"]), 100).map(marked), [[], []]);
  assert.deepEqual(changed(hunkOf(['-alpha beta gamma delta', '+one two three four five']), 100).map(marked), [[], []]);
  // Lines with no pair are left alone: only added, only removed, or more of one than of the other.
  assert.deepEqual(changed(hunkOf(['+const fresh = true;', '+const more = 1;']), 100).map(marked), [[], []]);
  assert.deepEqual(changed(hunkOf(['-const first = 1;', '+const first = 2;', '+const second = 2;']), 100).map(marked), [['1'], ['2'], []]);
  // A change of the space before a line is marked too, and the same line moved is not a change of words.
  assert.deepEqual(changed(hunkOf(['-return value;', '+    return value;']), 100).map(marked), [[], ['    ']]);
  // What looks like a tag or a control character inside a changed word stays text.
  const tags = changed(hunkOf(['-const tag = "{bold}";', '+const tag = "{red-fg}\x1b[31m";']), 100);
  assert.deepEqual(tags.map(shown).map(text => text.slice(6)), ['const tag = "{bold}";', 'const tag = "{red-fg}␛[31m";']);
  assert.deepEqual(tags.map(marked), [['bold'], ['red-fg', '␛[31m']]);
  // A change of thousands of lines is marked as fast as it is drawn.
  const large = hunkOf([...Array.from({ length: 4000 }, (_, at) => `-const value${at} = compute(first, ${at});`), ...Array.from({ length: 4000 }, (_, at) => `+const value${at} = compute(first, second, ${at});`)]), started = Date.now();
  const drawn = changed(large, 100);
  assert.ok(Date.now() - started < 4000, `marking 8,000 lines took ${Date.now() - started} ms`);
  assert.deepEqual([drawn.length, marked(drawn[4000]), marked(drawn[7999])], [8000, ['second,'], ['second,']]);
});

// A session of real size: dozens of files in several folders, a renamed file, a deleted one, a
// binary one, a new file of thousands of lines, one that only became a program, and a file
// with twenty changes far apart.
function sized(t) {
  const steps = shift => Array.from({ length: 400 }, (_, at) => `export function step${at}(value) {\n  return value + ${at % 20 === 3 ? at + shift : at};\n}\n`).join('\n');
  const before = { 'README.md': '# Shop\n\nA shop.\n', 'logo.png': Buffer.from([137, 80, 78, 71, 0, 1, 2, 3]), 'src/big.mjs': steps(0), 'src/old-name.mjs': numbered(40, at => `export const v${at} = ${at};`), 'src/gone.mjs': 'export const gone = 1;\nexport const more = 2;\n', 'scripts/run.sh': '#!/bin/sh\nexit 0\n' };
  const after = { 'README.md': '# Shop\n\nA shop with orders.\n', 'logo.png': Buffer.from([137, 80, 78, 71, 9, 9, 9, 9, 9]), 'src/big.mjs': steps(1000), 'docs/generated/api.md': numbered(3200, at => `- entry ${at}`) };
  for (let at = 0; at < 12; at++) { before[`src/orders/order-${at}.mjs`] = `export const order${at} = { id: ${at}, total: ${at * 10} };\n`; after[`src/orders/order-${at}.mjs`] = `export const order${at} = { id: ${at}, total: ${at * 10}, coupon: null };\n`; }
  for (let at = 0; at < 9; at++) { before[`test/orders/order-${at}.test.mjs`] = `check('order ${at}');\n`; after[`test/orders/order-${at}.test.mjs`] = `check('order ${at}');\ncheck('coupon ${at}');\n`; }
  for (let at = 0; at < 6; at++) after[`src/coupons/coupon-${at}.mjs`] = `export const coupon${at} = 'C${at}';\n`;
  const made = session(t, before), { worktree } = made;
  write(worktree, after); git(worktree, ['mv', 'src/old-name.mjs', 'src/orders/a-new-name.mjs']); git(worktree, ['rm', '-q', 'src/gone.mjs']); fs.chmodSync(path.join(worktree, 'scripts/run.sh'), 0o755);
  git(worktree, ['add', '-A']); git(worktree, ['commit', '-q', '-m', 'Rework orders']); write(worktree, { 'notes/todo.md': 'later\n' });
  return made;
}
// Text Git itself prints, which the view never shows.
const RAW = /^\s*(?:diff --git |index [0-9a-f]{7}|--- (?:a\/|\/dev\/null)|\+\+\+ (?:b\/|\/dev\/null)|@@ |\\ No newline|similarity index|rename (?:from|to) |(?:new|deleted) file mode|(?:old|new) mode |Binary files |GIT binary patch)/;

test('the Changes of a session of real size read as a list: files under their folders, what happened to each, the counts in columns, and nothing of Git\'s own text', t => {
  const { repo } = sized(t), changes = taskPatch(repo, '1'), far = sessionChanges(sessionWire(repo, '1'));
  assert.deepEqual([changes.files.length, changes.added, changes.removed], [35, 3249, 35]);
  const rows = changeRows(changes, 100, false, { open: new Set() }), texts = rows.map(shown), mid = (left, state, counts) => edge(left, `${state}${counts}`, 100);
  // The header: how many files and lines in all, and what they are compared with, in words.
  assert.equal(texts[0], '35 files changed · +3,249 −35 · compared with main as it was when this session started');
  // So many files are listed under their folders: the project's own files first, each name in the order a reader expects.
  assert.deepEqual(rows.filter(row => row.kind === 'folder').map(shown), ['docs/generated/', 'notes/', 'scripts/', 'src/', 'src/coupons/', 'src/orders/', 'test/orders/']);
  assert.deepEqual(texts.slice(texts.indexOf('src/orders/') + 1, texts.indexOf('test/orders/')).map(text => text.trim().split(/\s+/)[1]), ['a-new-name.mjs', ...Array.from({ length: 12 }, (_, at) => `order-${at}.mjs`)]);
  // What happened to a file stands before its counts, and the counts stand in two columns down the whole list.
  const listed = rows.filter(row => row.kind === 'file').map(shown);
  assert.equal(listed.length, 35);
  for (const wanted of [
    mid('▸ README.md', '', '    +1  −1'), mid('▸ logo.png', '', 'binary'), mid('  ▸ api.md', 'new  ', '+3,200  −0'), mid('  ▸ todo.md', 'new  ', '    +1  −0'), mid('  ▸ run.sh', 'now runs as a program  ', ' '.repeat(10)),
    mid('  ▸ big.mjs', '', '   +20 −20'), mid('  ▸ gone.mjs', 'deleted  ', '    +0  −2'), mid('  ▸ a-new-name.mjs', 'renamed from src/old-name.mjs  ', '    +0  −0'), mid('  ▸ order-11.mjs', '', '    +1  −1'), mid('  ▸ order-8.test.mjs', '', '    +1  −0'),
  ]) assert.ok(listed.includes(wanted), wanted);
  for (const text of listed) assert.equal(text.length, 100, text);
  // The same list, as wide as the pane beside the sessions of a terminal 80 columns across.
  const narrow = changeRows(changes, 52, false, { open: new Set() }).map(shown);
  assert.deepEqual(narrow.slice(0, 4), ['35 files changed · +3,249 −35', 'compared with main as it was when this session', 'started', '']);
  for (const wanted of [edge('  ▸ api.md', 'new  +3,200  −0', 52), edge('  ▸ gone.mjs', 'deleted      +0  −2', 52), edge('  ▸ a-new-name.mjs', 'renamed      +0  −0', 52), edge('  ▸ run.sh', `now runs as a program  ${' '.repeat(10)}`, 52)]) assert.ok(narrow.includes(wanted), wanted);
  // The file with twenty changes: each one under its place in words, the line and the function.
  const big = changes.files.findIndex(file => file.path === 'src/big.mjs'), opened = changeRows(changes, 100, false, { open: new Set([big]) });
  const places = opened.filter(row => row.kind === 'hunk').map(shown);
  assert.equal(places.length, 20);
  assert.deepEqual(places.slice(0, 2), ['src/big.mjs · line 14 · export function step2(value) {', 'src/big.mjs · line 94 · export function step22(value) {']);
  for (const place of places) assert.match(place, /^src\/big\.mjs · line \d+ · export function step\d+\(value\) \{$/);
  // In a changed line of it only the number that changed is marked.
  assert.deepEqual(opened.filter(row => row.kind === 'add' || row.kind === 'del').slice(0, 2).map(row => [shown(row).trim(), marked(row)]), [['14      -   return value + 3;', ['3']], ['14 +   return value + 1003;', ['1003']]]);
  // Every file open, at every width a pane has: no row is wider than the pane, and none is text Git printed.
  for (const record of [changes, far]) for (const width of [24, 40, 52, 76, 100, 138]) for (const row of changeRows(record, width, false)) {
    assert.ok(widthOf(row) <= width, `${width}: ${shown(row)}`);
    if (!['add', 'del', 'context'].includes(row.kind)) assert.doesNotMatch(shown(row), RAW, `${width}`);
  }
  // A file that only became a program says so once, and a deleted one shows the lines that went.
  const some = new Set(['scripts/run.sh', 'src/gone.mjs', 'logo.png', 'src/orders/a-new-name.mjs'].map(name => changes.files.findIndex(file => file.path === name)));
  const few = changeRows(changes, 100, false, { open: some }).map(shown);
  assert.equal(few.filter(text => /now runs as a program/.test(text)).length, 1);
  assert.deepEqual(few.slice(few.indexOf(mid('  ▾ gone.mjs', 'deleted  ', '    +0  −2')) + 1).slice(0, 3), ['src/gone.mjs · line 1', '1   - export const gone = 1;', '2   - export const more = 2;']);
  // This computer shows every line of every file, as another computer is sent them, and the two read the same.
  assert.equal(texts.some(text => /not shown/i.test(text)), false);
  assert.equal(linesOf(changes.files.find(file => file.path === 'docs/generated/api.md')).length, 3200);
  assert.deepEqual(changeRows(far, 100, false, { open: new Set() }).map(shown), texts);
  assert.deepEqual([far.files.length, far.added, far.removed, far.cut, linesOf(far.files.find(file => file.path === 'docs/generated/api.md')).length], [35, 3249, 35, false, 3200]);
});
