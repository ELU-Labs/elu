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
// - saving one new message writes under 64 KB;
// - a tick of the conductor and a draw of the window cost no more at 5x than 1.5 times what they cost at 1x;
// - the window, the conductor and the peer daemon, idle with nothing changing, each read under 100 KB/s.
const WARM_READ_MS = 5, SAVE_BYTES = 64 * 1024, GROWTH = 1.5, IDLE_READS = 100 * 1024;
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

test('a warm read of a long session takes under 5 ms, and saving one new message writes under 64 KB, at its size and five times it', { timeout: 600000 }, t => {
  const failures = [];
  for (const scale of [1, 5]) {
    const w = world(scale);
    t.diagnostic(`${scale}x: ${w.big.messages} messages, ${w.big.runs} runs, ${w.big.jobs} jobs; the record and the files beside it ${(w.big.recordBytes / 1e6).toFixed(1)} MB; made in ${w.madeMs} ms`);
    using(w, () => {
      const cold = timed(() => readTask(w.repo, BIG_ID));
      const warm = median(Array.from({ length: 7 }, () => timed(() => readTask(w.repo, BIG_ID))));
      viewTask(w.repo, BIG_ID);
      const view = median(Array.from({ length: 7 }, () => timed(() => viewTask(w.repo, BIG_ID))));
      const task = readTask(w.repo, BIG_ID), messages = task.messages.length;
      const bytes = written(() => { const fresh = readTask(w.repo, BIG_ID); fresh.messages.push({ at: new Date().toISOString(), text: 'One more message.', from: 'ELU', line: true }); saveTask(w.repo, fresh); });
      const back = readTask(w.repo, BIG_ID);
      t.diagnostic(`${scale}x: readTask cold ${cold.toFixed(1)} ms, warm ${warm.toFixed(2)} ms; viewTask warm ${view.toFixed(2)} ms; one new message wrote ${bytes} bytes`);
      assert.equal(back.messages.length, messages + 1, 'the message is saved');
      assert.equal(back.messages.at(-1).text, 'One more message.');
      if (!(warm < WARM_READ_MS)) failures.push(`${scale}x: a warm read of the session took ${warm.toFixed(2)} ms`);
      if (!(bytes < SAVE_BYTES)) failures.push(`${scale}x: saving one new message wrote ${bytes} bytes`);
    });
  }
  assert.deepEqual(failures, []);
});

// Runs one of the processes on a world; resolves with what it printed (speed-child.mjs).
function child(w, mode, { warmMs, idleMs, ready = null }) {
  return new Promise((resolve, reject) => {
    const home = path.join(w.folder, `home-${mode}`); fs.mkdirSync(home, { recursive: true });
    const env = { ...process.env, ...w.env, HOME: home, ELU_NO_COLOR: '1', ELU_NO_UPDATE_CHECK: '1', ELU_NO_GITHUB_PAIRING: '1', TERM: 'xterm-256color' };
    for (const key of ['ELU_SESSION', 'ELU_PROJECT', 'ELU_COMMAND_FOLDER', 'ELU_TURN', 'NODE_TEST_CONTEXT']) delete env[key];
    // SPEED_PROFILE=<folder>: each process writes a CPU profile there, named by what it was.
    const profile = process.env.SPEED_PROFILE ? ['--cpu-prof', `--cpu-prof-dir=${process.env.SPEED_PROFILE}`, `--cpu-prof-name=${mode}-${path.basename(w.folder)}.cpuprofile`] : [];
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

test('the conductor\'s tick and the window\'s draw cost no more at five times the history than 1.5 times what they cost, and each process idle reads under 100 KB/s', { timeout: 600000 }, async t => {
  const worlds = [world(1), world(5)], warmMs = 4000, idleMs = 24000;
  // The conductors first: each names itself in the record as its turn's, a write the others would read.
  const conductors = worlds.map(w => { let ready; const started = new Promise(resolve => { ready = resolve; }); return { done: child(w, 'conductor', { warmMs, idleMs, ready }), started }; });
  await Promise.race([Promise.all(conductors.map(row => row.started)), Promise.all(conductors.map(row => row.done))]);
  const others = worlds.map(w => [child(w, 'window', { warmMs, idleMs }), child(w, 'peer', { warmMs, idleMs })]);
  const [[conductor1, conductor5], [[window1, peer1], [window5, peer5]]] = await Promise.all([Promise.all(conductors.map(row => row.done)), Promise.all(others.map(pair => Promise.all(pair)))]);
  const kb = value => `${(value / 1024).toFixed(1)} KB/s`, ms = value => value === null ? '-' : `${value.toFixed(1)} ms`;
  for (const [scale, rows] of [[1, [window1, conductor1, peer1]], [5, [window5, conductor5, peer5]]]) {
    t.diagnostic(`${scale}x idle reads: window ${kb(rows[0].reads)} (${rows[0].idleTicks.length} draws, median ${ms(rows[0].tick)}), conductor ${kb(rows[1].reads)} (median tick ${ms(rows[1].tick)}, a tick with every look ${ms(rows[1].fullTick)}), peer daemon ${kb(rows[2].reads)} (median tick ${ms(rows[2].tick)}); counted by ${rows[0].counter}`);
  }
  const failures = [];
  const growth = (what, one, five) => { if (!(five <= GROWTH * Math.max(one, 1))) failures.push(`${what} took ${ms(five)} at 5x against ${ms(one)} at 1x (${(five / one).toFixed(2)}x)`); };
  growth('a conductor tick with every look', conductor1.fullTick, conductor5.fullTick);
  growth('a window draw', window1.tick, window5.tick);
  for (const [name, row] of [['window', window1], ['conductor', conductor1], ['peer daemon', peer1], ['window at 5x', window5], ['conductor at 5x', conductor5], ['peer daemon at 5x', peer5]]) {
    if (!(row.reads < IDLE_READS)) failures.push(`the ${name}, idle, read ${kb(row.reads)}`);
  }
  assert.deepEqual(failures, []);
});
