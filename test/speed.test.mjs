import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { BIG_ID, sampleRepository, syntheticProject } from './synthetic-session.mjs';
import { readTask, saveTask } from '../lib/state.mjs';
import { viewTask } from '../lib/projects.mjs';

// ELU on a session that runs for weeks. On 2026-12-03 one such session (4,474 messages, 4,314
// runs, a 19.7 MB record) kept a 32-core computer busy: the window spent half a core and stalled
// keys for half a second, the conductor read 39 MB/s parsing the record twice a second, and the
// peer daemon 8-12 MB/s. Each fix until then cut one constant while the history kept growing.
// These tests make a session shaped like that one (test/synthetic-session.mjs), at its size (1x)
// and five times its history (5x), and hold what must not grow with history:
// - a warm read of the session (nothing changed since the last) takes under 5 ms;
// - saving one new message writes about one message, under 4 KB, and no more at 5x than 1.5 times
//   what it writes at 1x: nothing that grows with history is written again (the record held the
//   reviews of 30 pull requests and the owner's decisions, which a save wrote whole until 0.1.67);
// - a tick of the conductor, a tick of the peer daemon and a draw of the window cost no more at 5x than 1.5 times what they cost at 1x;
// - the window, the conductor and the peer daemon, idle with nothing changing, each read under 100 KB/s;
// - a hundred PgUp presses that arrive at once take a few draws, and cost no more at 5x than 1.5 times what they cost at 1x;
// - the peer daemon, idle with nothing changing, uses under 2% of a core, runs no Git, writes no
//   row of the session it follows and under 4 KB/s in all.
const WARM_READ_MS = 5, SAVE_BYTES = 4 * 1024, GROWTH = 1.5, IDLE_READS = 100 * 1024, IDLE_CPU = 2, IDLE_WRITES = 4 * 1024;
const CHILD = fileURLToPath(new URL('./speed-child.mjs', import.meta.url));

const made = new Map(), folders = [], running = new Set();
// What a test left running ends before its folders go; a file a process wrote as it ended is removed with them.
after(async () => {
  for (const run of running) run.kill('SIGKILL');
  while (running.size) await new Promise(resolve => setTimeout(resolve, 20));
  for (const folder of folders) for (let again = 5; ; again--) { try { fs.rmSync(folder, { recursive: true, force: true }); break; } catch (error) { if (error.code !== 'ENOTEMPTY' || !again) throw error; } }
});
// A world: its own state folders, and a project with the long session at this scale.
function world(scale) {
  if (made.has(scale)) return made.get(scale);
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `elu-speed-${scale}x-`))); folders.push(folder);
  const env = { XDG_CONFIG_HOME: path.join(folder, 'config'), XDG_DATA_HOME: path.join(folder, 'data') };
  const started = performance.now();
  const value = using({ env }, () => { const root = sampleRepository(path.join(folder, 'project')); return { folder, env, root, ...syntheticProject(root, { scale }) }; });
  value.madeMs = Math.round(performance.now() - started);
  made.set(scale, value); return value;
}
// Runs read with the process's environment set to the world's.
function using({ env }, read) {
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  try { return read(); } finally { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } }
}
const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const timed = read => { const started = performance.now(); read(); return performance.now() - started; };
// Bytes this process writes while write runs: what the system counts, else what Node's file writes were given.
function written(write) {
  if (fs.existsSync('/proc/self/io')) {
    const wchar = () => Number(/wchar: (\d+)/.exec(fs.readFileSync('/proc/self/io', 'utf8'))[1]), before = wchar();
    write(); return wchar() - before;
  }
  let bytes = 0; const restore = [];
  const size = data => typeof data === 'string' ? Buffer.byteLength(data) : data?.byteLength ?? 0;
  for (const [name, at] of [['writeFileSync', 1], ['appendFileSync', 1], ['writeSync', 1]]) {
    const real = fs[name]; restore.push(() => { fs[name] = real; });
    fs[name] = function (...args) { bytes += size(args[at]); return real.apply(this, args); };
  }
  try { write(); } finally { for (const back of restore) back(); }
  return bytes;
}

// The session read and saved in this process, at each scale.
const inProcess = new Map();
function readAndSave(scale) {
  if (inProcess.has(scale)) return inProcess.get(scale);
  const w = world(scale);
  const value = using(w, () => {
    const cold = timed(() => readTask(w.repo, BIG_ID));
    const warm = median(Array.from({ length: 7 }, () => timed(() => readTask(w.repo, BIG_ID))));
    // A reader that changes nothing may ask for the record as kept (lib/state.mjs readTask view).
    const kept = median(Array.from({ length: 7 }, () => timed(() => readTask(w.repo, BIG_ID, { view: true }))));
    viewTask(w.repo, BIG_ID);
    const view = median(Array.from({ length: 7 }, () => timed(() => viewTask(w.repo, BIG_ID))));
    const messages = readTask(w.repo, BIG_ID).messages.length;
    const bytes = written(() => { const fresh = readTask(w.repo, BIG_ID); fresh.messages.push({ at: new Date().toISOString(), text: 'One more message.', from: 'ELU', line: true }); saveTask(w.repo, fresh); });
    const back = readTask(w.repo, BIG_ID);
    return { cold, warm, kept, view, bytes, saved: back.messages.length === messages + 1 && back.messages.at(-1).text === 'One more message.' };
  });
  inProcess.set(scale, value); return value;
}

test('a warm read of a long session takes under 5 ms, at its size and five times it', { timeout: 600000 }, t => {
  const failures = [];
  for (const scale of [1, 5]) {
    const w = world(scale), read = readAndSave(scale);
    t.diagnostic(`${scale}x: ${w.big.messages} messages, ${w.big.runs} runs, ${w.big.jobs} jobs; the record and the files beside it ${(w.big.recordBytes / 1e6).toFixed(1)} MB; made in ${w.madeMs} ms`);
    t.diagnostic(`${scale}x: readTask first ${read.cold.toFixed(1)} ms, warm ${read.warm.toFixed(2)} ms, warm as kept (view) ${read.kept.toFixed(2)} ms; viewTask warm ${read.view.toFixed(2)} ms`);
    if (!(read.warm < WARM_READ_MS)) failures.push(`${scale}x: a warm read of the session took ${read.warm.toFixed(2)} ms`);
  }
  assert.deepEqual(failures, []);
});

test('saving one new message to a long session writes under 4 KB, the same at its size and five times it', { timeout: 600000 }, t => {
  const failures = [];
  for (const scale of [1, 5]) {
    const read = readAndSave(scale);
    t.diagnostic(`${scale}x: one new message wrote ${read.bytes} bytes`);
    assert.ok(read.saved, `${scale}x: the message is saved`);
    if (!(read.bytes < SAVE_BYTES)) failures.push(`${scale}x: saving one new message wrote ${read.bytes} bytes`);
  }
  const one = readAndSave(1).bytes, five = readAndSave(5).bytes;
  if (!(five <= GROWTH * one)) failures.push(`saving one new message wrote ${five} bytes at 5x against ${one} at 1x`);
  assert.deepEqual(failures, []);
});

// Runs one of the processes on a world; resolves with what it printed (speed-child.mjs).
function child(w, mode, { warmMs, idleMs, ready = null }) {
  return new Promise((resolve, reject) => {
    const home = path.join(w.folder, `home-${mode}`); fs.mkdirSync(home, { recursive: true });
    const env = { ...process.env, ...w.env, HOME: home, ELU_NO_COLOR: '1', ELU_NO_UPDATE_CHECK: '1', ELU_NO_GITHUB_PAIRING: '1', TERM: 'xterm-256color' };
    for (const key of ['ELU_SESSION', 'ELU_PROJECT', 'ELU_COMMAND_FOLDER', 'ELU_TURN', 'NODE_TEST_CONTEXT']) delete env[key];
    // SPEED_PROFILE=<folder>: each process writes its CPU profiles (one for each of its threads) in a folder there named by what it was.
    const profile = process.env.SPEED_PROFILE ? ['--cpu-prof', `--cpu-prof-dir=${path.join(process.env.SPEED_PROFILE, `${mode}-${path.basename(w.folder)}`)}`] : [];
    const run = spawn(process.execPath, [...profile, CHILD, mode, w.root, BIG_ID, String(warmMs), String(idleMs)], { env, cwd: w.root, stdio: ['ignore', 'pipe', 'pipe'] });
    running.add(run);
    let out = '', err = '';
    run.stdout.on('data', data => { out += data; if (ready && out.includes('READY')) { ready(); ready = null; } });
    run.stderr.on('data', data => { err += data; });
    run.on('error', reject);
    run.on('close', code => {
      running.delete(run);
      const line = out.split('\n').find(row => row.startsWith('SPEED '));
      if (code !== 0 || !line) return reject(new Error(`${mode} exited ${code}: ${err.slice(-2000)}`));
      resolve(JSON.parse(line.slice(6)));
    });
  });
}

// The window, the conductor and the peer daemon, each run at each scale, all at once (speed-child.mjs).
let processes = null;
function runProcesses() {
  processes ??= (async () => {
    const worlds = [world(1), world(5)], warmMs = 4000, idleMs = 24000;
    // The conductors first: each names itself in the record as its turn's, a write the others would read.
    const conductors = worlds.map(w => { let ready; const started = new Promise(resolve => { ready = resolve; }); return { done: child(w, 'conductor', { warmMs, idleMs, ready }), started }; });
    await Promise.race([Promise.all(conductors.map(row => row.started)), Promise.all(conductors.map(row => row.done))]);
    const others = worlds.map(w => [child(w, 'window', { warmMs, idleMs }), child(w, 'peer', { warmMs, idleMs })]);
    const [[conductor1, conductor5], [[window1, peer1], [window5, peer5]]] = await Promise.all([Promise.all(conductors.map(row => row.done)), Promise.all(others.map(pair => Promise.all(pair)))]);
    return { 1: { window: window1, conductor: conductor1, peer: peer1 }, 5: { window: window5, conductor: conductor5, peer: peer5 } };
  })();
  return processes;
}
const kb = value => `${(value / 1024).toFixed(1)} KB/s`, ms = value => value === null || value === undefined ? '-' : `${value.toFixed(1)} ms`;
// Within GROWTH of what it is at 1x; under a millisecond counts as one.
const grows = (what, one, five) => five <= GROWTH * Math.max(one, 1) ? null : `${what} took ${ms(five)} at 5x against ${ms(one)} at 1x (${(five / one).toFixed(2)}x)`;

test('a tick of the conductor costs no more at five times the history than 1.5 times what it costs', { timeout: 600000 }, async t => {
  const runs = await runProcesses();
  for (const scale of [1, 5]) t.diagnostic(`${scale}x: conductor median tick ${ms(runs[scale].conductor.tick)}, a tick with every look ${ms(runs[scale].conductor.fullTick)}`);
  assert.deepEqual([grows('a conductor tick with every look', runs[1].conductor.fullTick, runs[5].conductor.fullTick)].filter(Boolean), []);
});

test('a tick of the peer daemon costs no more at five times the history than 1.5 times what it costs', { timeout: 600000 }, async t => {
  const runs = await runProcesses();
  for (const scale of [1, 5]) t.diagnostic(`${scale}x: peer daemon median tick ${ms(runs[scale].peer.tick)}, a tick with every look ${ms(runs[scale].peer.fullTick)}`);
  assert.deepEqual([grows('a peer daemon tick with every look', runs[1].peer.fullTick, runs[5].peer.fullTick)].filter(Boolean), []);
});

test('a draw of the window open on the session\'s chat costs no more at five times the history than 1.5 times what it costs', { timeout: 600000 }, async t => {
  const runs = await runProcesses();
  for (const scale of [1, 5]) t.diagnostic(`${scale}x: window median draw ${ms(runs[scale].window.tick)} in the chat (${runs[scale].window.idleTicks.length} draws)`);
  assert.deepEqual([grows('a draw of the chat', runs[1].window.tick, runs[5].window.tick)].filter(Boolean), []);
});

test('a draw of the window open on the session\'s Agents tab costs no more at five times the history than 1.5 times what it costs', { timeout: 600000 }, async t => {
  const runs = await runProcesses();
  for (const scale of [1, 5]) t.diagnostic(`${scale}x: window median draw ${ms(runs[scale].window.agents.tick)} in Agents (${runs[scale].window.agents.idleTicks.length} draws)`);
  assert.deepEqual([grows('a draw of the Agents tab', runs[1].window.agents.tick, runs[5].window.agents.tick)].filter(Boolean), []);
});

test('the window, the conductor and the peer daemon, idle with nothing changing, each read under 100 KB/s, at the session\'s size and five times it', { timeout: 600000 }, async t => {
  const runs = await runProcesses(), failures = [];
  for (const scale of [1, 5]) {
    const { window, conductor, peer } = runs[scale];
    t.diagnostic(`${scale}x idle reads: window ${kb(window.reads)} in the chat and ${kb(window.agents.reads)} in Agents, conductor ${kb(conductor.reads)}, peer daemon ${kb(peer.reads)} (median tick ${ms(peer.tick)}); counted by ${window.counter}`);
    for (const [name, reads] of [['window in the chat', window.reads], ['window in Agents', window.agents.reads], ['conductor', conductor.reads], ['peer daemon', peer.reads]]) if (!(reads < IDLE_READS)) failures.push(`${scale}x: the ${name}, idle, read ${kb(reads)}`);
  }
  assert.deepEqual(failures, []);
});

// A hundred PgUp presses that arrived at once on the long session at 5x were drawn one by one,
// each a whole draw: the screen held still for seconds, then caught up a page at a time. They
// are drawn together now, with one more draw each time the chat reaches the line that counts its
// earlier entries and draws the next ones above: so the presses cost no more at five times the
// history than 1.5 times what they cost, and take a few draws, not one for each press.
const BURST_DRAWS = 8;
test('PgUp pressed a hundred times at once on the long session takes a few draws, and costs no more at five times the history than 1.5 times what it costs', { timeout: 600000 }, async t => {
  const [one, five] = await Promise.all([1, 5].map(scale => child(world(scale), 'page', { warmMs: 3000, idleMs: 0 })));
  for (const [scale, run] of [[1, one], [5, five]]) t.diagnostic(`${scale}x: three bursts of a hundred PgUp presses: ${run.bursts.map(row => `${row.draws} draws, busy ${ms(row.busy)}, ${row.loaded} more entries drawn`).join('; ')}`);
  const failures = [];
  for (const [scale, run] of [[1, one], [5, five]]) {
    if (!(run.draws <= BURST_DRAWS)) failures.push(`${scale}x: a burst took ${run.draws} draws`);
    if (!(run.loaded > 0)) failures.push(`${scale}x: the presses past the entries drawn drew no earlier ones`);
  }
  assert.deepEqual([...failures, grows('a burst of a hundred PgUp presses', one.busy, five.busy)].filter(Boolean), []);
});

// 2026-12-03: the peer daemon of a computer whose sessions another computer of the owner's
// followed, 104 of them and nearly all at rest, took 7-8.5% of a core and read 386-400 KB/s with
// nothing changing. Every 2 s it looked at each session again, read its Task and artifacts and
// ran Git for its diff (50 runs in 45 s), and a long session's two rows were written again
// whether they changed or not (14 KB/s at 1x, 24 KB/s at 5x). A session is now looked at again
// only once one of its files changed (lib/peer/remote.mjs lookStamp), and a row written only
// when what it holds changed.
test('the peer daemon, idle with nothing changing, uses under 2% of a core, runs no Git and writes no row of the session it follows, at the session\'s size and five times it', { timeout: 600000 }, async t => {
  const runs = await runProcesses(), failures = [];
  for (const scale of [1, 5]) {
    const { peer } = runs[scale];
    t.diagnostic(`${scale}x idle peer daemon: ${peer.cpu.toFixed(2)}% of a core, ${kb(peer.writes)} written, ${peer.git} Git runs, ${peer.rowsWritten} rows written (median tick ${ms(peer.tick)})`);
    if (!(peer.cpu < IDLE_CPU)) failures.push(`${scale}x: the peer daemon, idle, used ${peer.cpu.toFixed(2)}% of a core`);
    if (peer.git) failures.push(`${scale}x: the peer daemon, idle, ran Git ${peer.git} times`);
    if (peer.rowsWritten) failures.push(`${scale}x: the peer daemon, idle, wrote ${peer.rowsWritten} rows of the session it follows`);
    if (!(peer.writes < IDLE_WRITES)) failures.push(`${scale}x: the peer daemon, idle, wrote ${kb(peer.writes)}`);
  }
  assert.deepEqual(failures, []);
});
