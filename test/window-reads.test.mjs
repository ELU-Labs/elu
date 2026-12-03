import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { temp } from './helpers.mjs';
import { modelLabel } from '../lib/projects.mjs';
import { runsOfEntries } from '../lib/run-activity.mjs';
import { logSpend } from '../lib/agent-spend.mjs';

// What the window works out again on every draw, or every refresh of a tab, from a project's
// whole history: each is worked out from what changed, or once, and says what it said.

// Placing a long session's runs under its replies read every run's time again for every
// reply: about 165,000 Date.parse calls a draw for 2,000 runs. Each time is read once now.
const SPOKE_MS = 5000;
function placedBefore(entries, runs) {
  const owned = new Map(), taken = new Set(), ms = value => { const at = Date.parse(value ?? ''); return Number.isFinite(at) ? at : null; };
  const speaker = entry => entry.lead && !entry.loop ? 'lead' : entry.bot ? `bot:${entry.bot}` : null;
  let asked = -Infinity; const spoke = new Map();
  for (const entry of entries) {
    const at = ms(entry.at), role = speaker(entry);
    if (at === null || entry.loop || entry.whileWorking) continue;
    if (!role) { if (!entry.shell && (!entry.line || entry.sent) && !entry.update) asked = Math.max(asked, at); continue; }
    const after = Math.max(asked, spoke.get(role) ?? -Infinity);
    const mine = runs.filter(run => !taken.has(run) && run.role === role && ms(run.at) !== null && ms(run.at) > after && ms(run.at) <= at + SPOKE_MS);
    if (mine.length) { owned.set(entry, mine); for (const run of mine) taken.add(run); }
    spoke.set(role, at);
  }
  const left = runs.filter(run => !taken.has(run)), before = new Map(), dated = entries.filter(entry => ms(entry.at) !== null);
  let rest = left.filter(run => ms(run.at) !== null && dated.length && ms(run.at) >= ms(dated[0].at));
  for (const entry of dated.slice(1)) {
    const mine = rest.filter(run => ms(run.at) <= ms(entry.at)); if (!mine.length) continue;
    before.set(entry, mine); rest = rest.filter(run => !mine.includes(run));
  }
  return { owned, left, before, after: dated.length ? rest : left };
}
// A long session's chat as the window places it: its last 80 entries, and every run it had.
function longChat({ entries = 80, runs = 2000 } = {}) {
  const from = Date.parse('2026-11-01T00:00:00Z'), at = minute => new Date(from + minute * 60000).toISOString();
  const runRows = Array.from({ length: runs }, (_, n) => ({ role: n % 9 === 4 ? 'bot:sec' : 'lead', at: n % 97 === 13 ? 'not a time' : at(n * 2 + 1), key: `run-${n}` }));
  const first = runs * 2 - entries * 3, chat = [];
  for (let n = 0; n < entries; n++) {
    const minute = first + n * 3, kind = n % 8;
    chat.push(kind === 0 || kind === 4 ? { at: at(minute), text: `Ask ${n}` }
      : kind === 1 || kind === 5 ? { at: at(minute), lead: true, text: `Reply ${n}` }
      : kind === 2 ? { at: at(minute), bot: 'sec', text: `Review ${n}` }
      : kind === 3 ? { at: at(minute), lead: true, loop: true, text: `On the review ${n}` }
      : kind === 6 ? (n % 16 === 6 ? { text: `No time ${n}` } : { at: at(minute), line: true, text: `ELU line ${n}` })
      : { at: at(minute), lead: true, whileWorking: true, text: `Working ${n}` });
  }
  return { entries: chat, runs: runRows };
}
const keyed = (placed, entries, runs) => ({
  owned: [...placed.owned].map(([entry, mine]) => [entries.indexOf(entry), mine.map(run => runs.indexOf(run))]),
  before: [...placed.before].map(([entry, mine]) => [entries.indexOf(entry), mine.map(run => runs.indexOf(run))]),
  left: placed.left.map(run => runs.indexOf(run)), after: placed.after.map(run => runs.indexOf(run)),
});

test('placing a long session\'s runs under its replies reads each time once, and places them where it did', () => {
  for (const size of [{ entries: 80, runs: 2000 }, { entries: 30, runs: 40 }, { entries: 80, runs: 0 }, { entries: 0, runs: 50 }]) {
    const { entries, runs } = longChat(size), real = Date.parse; let calls = 0;
    Date.parse = value => { calls += 1; return real.call(Date, value); };
    let placed; try { placed = runsOfEntries(entries, runs); } finally { Date.parse = real; }
    assert.ok(calls <= entries.length + runs.length, `${calls} reads of a time for ${entries.length} entries and ${runs.length} runs`);
    assert.deepEqual(keyed(placed, entries, runs), keyed(placedBefore(entries, runs), entries, runs), JSON.stringify(size));
  }
  const { entries, runs } = longChat(), placed = runsOfEntries(entries, runs);
  assert.ok(placed.owned.size > 10, 'replies own their runs'); assert.ok(placed.left.length > 1000, 'older runs are left over');
});

// A model chosen by a short name (opus) with no run of that family looked through every run of
// the project, working each one's family out twice, for each label of every draw.
test('a model\'s label looks through a list of runs once, and says what it said', () => {
  let reads = 0;
  const row = (vendor, model) => ({ vendor, get model() { reads += 1; return model; } });
  const known = [row('claude', 'claude-opus-5-1'), ...Array.from({ length: 3000 }, () => row('claude', 'claude-fable-5-1')), row('codex', 'gpt-6.1-sol')];
  assert.equal(modelLabel({ vendor: 'claude', model: 'opus' }, known), 'Opus 5.1');
  assert.ok(reads > 0);
  const once = reads;
  for (let n = 0; n < 5; n++) assert.equal(modelLabel({ vendor: 'claude', model: 'opus' }, known), 'Opus 5.1');
  assert.equal(reads, once, 'the same list is not looked through again');
  // What each kind of choice reads as.
  assert.equal(modelLabel({ vendor: 'claude', model: 'fable' }, known), 'Fable 5.1');
  assert.equal(modelLabel({ vendor: 'claude', model: 'sonnet' }, known), 'Sonnet');
  assert.equal(modelLabel({ vendor: 'claude', model: null }, known), 'Fable 5.1');
  assert.equal(modelLabel({ vendor: 'claude', model: 'claude-sonnet-5' }, known), 'Sonnet 5', 'a name with its own version is never named by another run');
  assert.equal(modelLabel({ vendor: 'claude', model: 'claude-fable-5-2' }, known), 'Fable 5.2');
  assert.equal(modelLabel({ vendor: 'codex', model: null }, known), 'gpt-6.1-sol');
  assert.equal(modelLabel({ vendor: 'grok', model: null }, known), 'Grok Build');
  assert.equal(modelLabel({ vendor: 'claude', model: 'opus' }, []), 'Opus');
  // A list that grew is looked through again.
  known.push({ vendor: 'claude', model: 'claude-opus-5-5' });
  assert.equal(modelLabel({ vendor: 'claude', model: 'opus' }, known), 'Opus 5.5');
});

// A helper's log, written while the Agents tab is open, was read whole on every refresh until
// its result came: 25MB a second for a long one. It is read on from where the last read stopped.
function countReads(t) {
  const real = fs.readSync; let bytes = 0;
  fs.readSync = (...args) => { const got = real(...args); bytes += got; return got; };
  t.after(() => { fs.readSync = real; });
  return () => { const value = bytes; bytes = 0; return value; };
}
const usage = n => ({ input_tokens: n, output_tokens: 2 * n, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });

test('a Claude Code log that is still written is read on from where the last read stopped', t => {
  const dir = temp(t), file = path.join(dir, 'helper.log'), read = countReads(t);
  const filler = 'x'.repeat(2000), rows = [JSON.stringify({ type: 'system', subtype: 'init', model: 'claude-opus-5-5' })];
  for (let n = 0; n < 2500; n++) rows.push(JSON.stringify({ type: 'user', message: { content: filler } }), JSON.stringify({ type: 'assistant', message: { id: `m${n}`, usage: usage(1) } }));
  fs.writeFileSync(file, `${rows.join('\n')}\n`);
  const size = fs.statSync(file).size; assert.ok(size > 4 * 1024 * 1024);
  const first = logSpend(file, 'claude');
  assert.equal(first.model, 'claude-opus-5-5'); assert.equal(first.result, null); assert.deepEqual(first.tokens, { input: 2500, output: 5000, cacheRead: 0, cacheWrite: 0 });
  assert.ok(read() >= size, 'the first look reads it whole');
  // One more answer, written in two parts: the line counts once it is whole, and only once.
  const line = JSON.stringify({ type: 'assistant', message: { id: 'late', usage: usage(10) } });
  fs.appendFileSync(file, line.slice(0, 20));
  assert.deepEqual(logSpend(file, 'claude').tokens, { input: 2500, output: 5000, cacheRead: 0, cacheWrite: 0 });
  assert.ok(read() < 256 * 1024, 'a look after a few bytes more reads about those');
  fs.appendFileSync(file, `${line.slice(20)}\n`);
  assert.deepEqual(logSpend(file, 'claude').tokens, { input: 2510, output: 5020, cacheRead: 0, cacheWrite: 0 });
  assert.ok(read() < 256 * 1024);
  // Its result, once it comes, is what it says.
  fs.appendFileSync(file, `${JSON.stringify({ type: 'result', total_cost_usd: 1.5, usage: usage(7), modelUsage: { 'claude-opus-5-5': { inputTokens: 7, outputTokens: 14, costUSD: 1.5 } } })}\n`);
  const done = logSpend(file, 'claude');
  assert.ok(done.result, 'the result is read'); assert.equal(done.tokens, undefined);
  assert.ok(read() < 256 * 1024);
  // A log written again from its start is read from its start, and so is a new log on the
  // same path that is longer than the last read: its first line is another one.
  fs.writeFileSync(file, `${rows.slice(0, 3).join('\n')}\n`);
  assert.deepEqual(logSpend(file, 'claude').tokens, { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 });
  const other = [JSON.stringify({ type: 'system', subtype: 'init', model: 'claude-sonnet-5', session_id: 'another' }), ...rows.slice(1, 7)];
  fs.writeFileSync(file, `${other.join('\n')}\n`);
  const again = logSpend(file, 'claude');
  assert.equal(again.model, 'claude-sonnet-5'); assert.deepEqual(again.tokens, { input: 3, output: 6, cacheRead: 0, cacheWrite: 0 });
});

test('a Codex log that is still written is read on from where the last read stopped', t => {
  const dir = temp(t), file = path.join(dir, 'helper.log'), read = countReads(t);
  const turn = n => JSON.stringify({ type: 'turn.completed', usage: { input_tokens: n, cached_input_tokens: 0, output_tokens: n } });
  const rows = [JSON.stringify({ type: 'thread.started', thread_id: 'thread-1', model: 'gpt-6.1-sol' })];
  for (let n = 1; n <= 1500; n++) rows.push(JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', aggregated_output: 'y'.repeat(2000) } }), turn(n));
  fs.writeFileSync(file, `${rows.join('\n')}\n`);
  const size = fs.statSync(file).size, first = logSpend(file, 'codex');
  assert.equal(first.thread, 'thread-1'); assert.equal(first.model, 'gpt-6.1-sol'); assert.equal(first.tokens.input, 1500);
  assert.ok(read() >= size);
  fs.appendFileSync(file, `${turn(1501)}\n`);
  const next = logSpend(file, 'codex');
  assert.equal(next.tokens.input, 1501); assert.equal(next.thread, 'thread-1'); assert.equal(next.model, 'gpt-6.1-sol');
  assert.ok(read() < 256 * 1024, 'a look after one more row reads about that row');
});
