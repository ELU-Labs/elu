import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { temp } from './helpers.mjs';
import { readTask, saveTask, taskDir } from '../lib/state.mjs';
import { atomic } from '../lib/util.mjs';
import { listFile } from '../lib/session-store.mjs';

const record = (root, extra) => ({ id: '7', kind: 'conversation', base: null, branch: null, worktree: root, state: 'answered', runs: [], ...extra });

// A session's record is saved compact and, when nearly all of it is ASCII, in ASCII (lib/session-store.mjs
// recordText), so reading it never decodes a two-byte string. Its long lists are files of lines
// beside it, each line read on its own. Text in any script, emoji, a line separator and a lone
// surrogate read back as they were saved, through ELU's reader and through a plain JSON.parse.
const listed = (repo, key) => fs.readFileSync(listFile(taskDir(repo, '7'), key), 'utf8').trim().split('\n').map(row => JSON.parse(row).v);
test('a session record is saved compact and in ASCII, and reads back the same with any text in it', t => {
  const root = temp(t), repo = { root, state: path.join(root, 'state') };
  const text = `café — naïve → ✓ 日本語 Ελληνικά עברית 😀 ${String.fromCharCode(0x2028)} tab\t "quoted" back\\slash \ud800 end`;
  const task = record(root, { goal: text, result: { summary: 'Plain words of a long answer, the most of what a record holds. '.repeat(100) }, runs: [{ role: 'lead', note: text }], messages: Array.from({ length: 200 }, (_, at) => ({ at, text: `${at} plain words of a long session, the most of what a record holds` })) });
  saveTask(repo, task);
  const file = path.join(taskDir(repo, '7'), 'task.json'), bytes = fs.readFileSync(file);
  assert.ok(bytes.every(byte => byte < 0x80), 'every byte of the saved record is ASCII');
  const saved = bytes.toString('latin1');
  assert.ok(!saved.includes('\n  '), 'no indents');
  assert.ok(saved.endsWith('}\n'), 'one line, ended');
  assert.match(saved, /caf\\u00e9 \\u2014 na\\u00efve \\u2192 \\u2713 /);
  assert.match(saved, /\\ud83d\\ude00 \\u2028 tab/, 'an emoji is its two escaped halves');
  assert.match(saved, /\\ud800 end/, 'a lone surrogate stays escaped');
  assert.deepEqual(JSON.parse(saved), { ...task, runs: [], messages: [], listFiles: ['runs', 'messages'] }, 'the long lists are not in it');
  assert.deepEqual(listed(repo, 'messages'), task.messages); assert.deepEqual(listed(repo, 'runs'), task.runs);
  const read = readTask(repo, '7');
  assert.equal(read.goal, text);
  assert.deepEqual(read.messages, task.messages);
  assert.deepEqual(read.runs, task.runs);
});

// A record held mostly in another script stays UTF-8, compact: escaped it would be about twice
// the size and slower to save and to read. It reads back the same.
test('a session record mostly in another script is saved compact as UTF-8, and reads back the same', t => {
  const root = temp(t), repo = { root, state: path.join(root, 'state') };
  const text = 'این پیام درباره کد است و باید خوانده شود. ', task = record(root, { goal: text.repeat(3), messages: Array.from({ length: 40 }, (_, at) => ({ at, text: text.repeat(3) })) });
  saveTask(repo, task);
  const saved = fs.readFileSync(path.join(taskDir(repo, '7'), 'task.json'), 'utf8');
  assert.ok(saved.includes(text), 'the text as written, not escaped');
  assert.ok(!saved.includes('\n  ') && saved.endsWith('}\n'), 'one line, no indents');
  assert.deepEqual(JSON.parse(saved), { ...task, runs: [], messages: [], listFiles: ['runs', 'messages'] });
  assert.ok(fs.readFileSync(listFile(taskDir(repo, '7'), 'messages'), 'utf8').includes(text), 'lines are UTF-8');
  assert.deepEqual(readTask(repo, '7').messages, task.messages);
});

// A write that fails leaves nothing beside the file: on the devbox a full disk once left 633
// empty .tmp files in ELU's folder that nothing would ever read or remove.
test('a failed write leaves no part-written file behind', t => {
  const dir = temp(t), leftovers = () => fs.readdirSync(dir).filter(name => name.endsWith('.tmp'));
  // The rename fails: a folder is where the file goes.
  const taken = path.join(dir, 'taken.json'); fs.mkdirSync(taken); fs.writeFileSync(path.join(taken, 'inside'), 'x');
  assert.throws(() => atomic(taken, { a: 1 }));
  assert.deepEqual(leftovers(), []);
  // The write fails once the file is made, as a full disk does.
  const file = path.join(dir, 'state.json'); atomic(file, { before: true });
  const write = fs.writeFileSync;
  fs.writeFileSync = (target, ...rest) => { write(target, '', { flag: 'wx' }); throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }); };
  try { assert.throws(() => atomic(file, { before: false }), /ENOSPC/); } finally { fs.writeFileSync = write; }
  assert.deepEqual(leftovers(), []);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { before: true }, 'the file as it was');
  // Text is written as given, and the next write works.
  atomic(file, 'plain\n'); assert.equal(fs.readFileSync(file, 'utf8'), 'plain\n');
  assert.deepEqual(leftovers(), []);
});
