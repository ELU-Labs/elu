// One of ELU's three long-lived processes, run on a project test/synthetic-session.mjs made,
// for test/speed.test.mjs: the window open on the long session (its chat, then its Agents tab,
// or in page mode PgUp pressed many times at once in its chat; in idle-window mode Sessions too,
// in a project where nothing works), the conductor with that
// session's turn running, or the peer daemon with that session followed from another of the
// owner's computers and a teammate's computer that reads its cards and Tasks connected. It
// settles for warmMs, then sits idle for idleMs with nothing changing
// on disk, and prints one line: SPEED {"reads": bytes read per second while idle, "ticks": how
// long each of its ticks took, in ms, ...}.
//
//   node test/speed-child.mjs window|idle-window|page|conductor|peer <project root> <session id> <warmMs> <idleMs>
//
// The environment names the state (XDG_CONFIG_HOME, XDG_DATA_HOME, HOME).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
import { performance } from 'node:perf_hooks';

// Bytes this process has read: what the system counts (every read call, any file), else what
// Node's file reads returned, counted here.
const counted = { bytes: 0, lstats: 0, locks: 0 };
for (const name of ['readSync', 'readFileSync']) {
  const real = fs[name];
  fs[name] = function (...args) { const value = real.apply(this, args); counted.bytes += typeof value === 'number' ? value : value?.length ?? 0; return value; };
}
// Bytes it has written, the same way: what the system counts, else what Node's file writes were given.
const size = data => typeof data === 'string' ? Buffer.byteLength(data) : data?.byteLength ?? 0;
for (const [name, at] of [['writeSync', 1], ['writeFileSync', 1], ['appendFileSync', 1]]) {
  const real = fs[name];
  fs[name] = function (...args) { counted.written = (counted.written ?? 0) + size(args[at]); return real.apply(this, args); };
}
// The files and folders looked at (lstat), and the locks taken (lib/state.mjs lock links each one in).
{ const real = fs.lstatSync; fs.lstatSync = function (...args) { counted.lstats++; return real.apply(this, args); }; }
{ const real = fs.linkSync; fs.linkSync = function (...args) { if (String(args[1]).endsWith('.lock')) counted.locks++; return real.apply(this, args); }; }
const proc = fs.existsSync('/proc/self/io');
const ioCount = name => Number(new RegExp(`${name}: (\\d+)`).exec(fs.readFileSync('/proc/self/io', 'utf8'))[1]);
const readBytes = () => proc ? ioCount('rchar') : counted.bytes;
const writtenBytes = () => proc ? ioCount('wchar') : counted.written ?? 0;
// The time this process spent on a core, in ms: its own and the system's on its behalf.
const cpuMs = () => { const used = process.cpuUsage(); return (used.user + used.system) / 1000; };
// The times it ran Git, counted before any of ELU is loaded.
const counts = { git: 0 };
for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync']) {
  const real = childProcess[name];
  childProcess[name] = function (file, ...rest) { if (path.basename(String(file)) === 'git') counts.git++; return real.call(this, file, ...rest); };
}
syncBuiltinESMExports();
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const median = values => values.length ? [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] : null;
async function until(check, what, timeout = 120000) {
  const started = Date.now();
  while (!check()) { if (Date.now() - started > timeout) throw new Error(`Timed out waiting for ${typeof what === 'function' ? what() : what}`); await sleep(20); }
}
// Times every run of the callbacks a timer with one of these delays calls: a tick. drawn():
// how many draws there have been; ticks.drew keeps the times of the ticks that drew.
function timeTicks(delays, drawn = () => 0) {
  const ticks = [], real = globalThis.setTimeout;
  ticks.drew = [];
  globalThis.setTimeout = function (callback, delay, ...rest) {
    if (typeof callback !== 'function' || !delays.includes(delay)) return real.call(this, callback, delay, ...rest);
    return real.call(this, (...args) => { const started = performance.now(), before = drawn(); try { return callback(...args); } finally { const took = performance.now() - started; ticks.push(took); if (drawn() !== before) ticks.drew.push(took); } }, delay, ...rest);
  };
  return ticks;
}
// The reads of the idle time, by second, and the ticks in it.
// writes: bytes written a second; cpu: the share of one core it used, in percent (every thread
// of it: the garbage collector's helpers too); git: the times it ran Git; draws: the ticks that
// drew; lstatsPerTick: the lstats each tick made; locks: the locks taken.
async function idle(idleMs, ticks) {
  const from = readBytes(), wrote = writtenBytes(), busy = cpuMs(), git = counts.git, first = ticks.length, drew = ticks.drew?.length ?? 0, lstats = counted.lstats, locks = counted.locks, started = performance.now();
  await sleep(idleMs);
  const seconds = (performance.now() - started) / 1000, idleTicks = ticks.slice(first);
  return { reads: Math.round((readBytes() - from) / seconds), writes: Math.round((writtenBytes() - wrote) / seconds), cpu: (cpuMs() - busy) / 10 / seconds, git: counts.git - git, counter: proc ? 'rchar' : 'fs', idleTicks, draws: ticks.drew ? ticks.drew.length - drew : null, lstatsPerTick: idleTicks.length ? (counted.lstats - lstats) / idleTicks.length : null, locks: counted.locks - locks, seconds };
}
// An idle window draws again only once something it reads changed (lib/terminal.mjs
// stillIdle). What a draw costs is timed while one folder it looks at (the approvals') is
// touched four times a second: each tick then draws, and reads what it would read after any change.
async function drawing(ms, ticks) {
  const { personalDirectory } = await import('../lib/util.mjs'), folder = path.join(personalDirectory(), 'approvals');
  fs.mkdirSync(folder, { recursive: true });
  const first = ticks.drew.length, touch = setInterval(() => { const now = new Date(); fs.utimesSync(folder, now, now); }, 250);
  await sleep(ms); clearInterval(touch);
  return ticks.drew.slice(first);
}
const say = value => { process.stdout.write(`SPEED ${JSON.stringify(value)}\n`); };

const [mode, root, id, warmText, idleText] = process.argv.slice(2), warmMs = Number(warmText), idleMs = Number(idleText);
// The PgUp presses of each burst in page mode: enough to page past the entries drawn twice over.
const PRESSES = 100;
const { repository } = await import('../lib/git.mjs');
const repo = repository(root);

if (mode === 'window' || mode === 'idle-window' || mode === 'page') {
  let rendered = null, draws = 0;
  const ticks = timeTicks([350, 1050], () => draws), launched = performance.now();
  const { launchTerminal } = await import('../lib/terminal.mjs');
  const input = new PassThrough(), output = new PassThrough();
  input.isTTY = output.isTTY = true; input.setRawMode = () => {}; output.columns = 170; output.rows = 50; output.resume();
  const home = fs.mkdtempSync(path.join(process.env.TMPDIR ?? '/tmp', 'speed-home-'));
  for (const name of ['claude', 'codex']) fs.mkdirSync(path.join(home, name));
  const usage = { home, env: { HOME: home, CLAUDE_CONFIG_DIR: path.join(home, 'claude'), CODEX_HOME: path.join(home, 'codex') }, vendors: () => [{ vendor: 'claude', available: true, signedIn: true }] };
  const finished = launchTerminal({ repo, input, output, usage, refreshMs: mode === 'page' ? 3600000 : 350, startConductor: () => false, pictures: false, updateCheck: () => null, loginItem: { install: () => null, uninstall: () => null }, onRender: value => { rendered = value; draws++; } });
  finished.catch(error => { console.error(error); process.exit(1); });
  await until(() => rendered, 'the first draw');
  // The long session, opened from Sessions.
  const rows = () => rendered.panels.board.items.map(item => item.getText());
  const { BIG_TITLE } = await import('./synthetic-session.mjs'), named = row => row.includes(BIG_TITLE);
  await until(() => rendered.view === 'tasks' && rows().some(named), () => `the long session in Sessions, not in ${JSON.stringify(rows().slice(0, 8))} (${rendered.view})`);
  // idle-window: a project where nothing works (the session waits for its owner), each view only
  // idle, Sessions first, before the session is opened. What a window does once after it opens
  // (its first look at the schedules, at 30 s, and its first at the artifacts) is past by then.
  const quiet = mode === 'idle-window';
  let sessions = null; if (quiet) { await sleep(Math.max(warmMs, 32000 - (performance.now() - launched))); sessions = await idle(idleMs / 3, ticks); }
  const board = rendered.panels.board; board.focus(); board.select(rows().findIndex(named));
  await until(() => rendered.screen.focused === board, 'its row');
  input.write('\r');
  await until(() => rendered.session === id, 'its chat');
  // The first count of its changes (read on a thread of its own as the chat opens, which reads
  // the session's record whole there once: seconds at 5x) is in by then.
  await sleep(quiet ? Math.max(warmMs, 30000) : warmMs);
  // PgUp presses that arrive together, three times over, with no tick drawing between (refreshMs
  // of an hour): for each, the draws they took, how long the window was busy until it was quiet
  // again, and how many entries the chat drew before its line that counts the earlier ones.
  if (mode === 'page') {
    const earlier = () => Number(/(\d+) earlier messages?\. Page up/.exec(rendered.panels.chat.getText())?.[1] ?? 0);
    const bursts = [];
    for (let n = 0; n < 3; n++) {
      const before = { draws, earlier: earlier() }, started = performance.now();
      input.write('\x1b[5~'.repeat(PRESSES));
      let last = performance.now(), busy = last - started, lastBusy = last;
      while (performance.now() - lastBusy < 600) { await sleep(1); const now = performance.now(), gap = now - last; last = now; if (gap > 5) { busy += gap; lastBusy = now; } }
      bursts.push({ draws: draws - before.draws, busy, loaded: before.earlier - earlier() });
      await sleep(200);
    }
    say({ mode, bursts, busy: median(bursts.map(row => row.busy)), draws: Math.max(...bursts.map(row => row.draws)), loaded: bursts.reduce((sum, row) => sum + row.loaded, 0) });
    process.exit(0);
  }
  // Its chat, then its Agents tab (Ctrl+A), each idle for a third of the idle time, then drawn
  // for a quarter of it.
  const chat = await idle(idleMs / 3, ticks), chatDraws = quiet ? [] : await drawing(idleMs / 4, ticks), shown = rendered.panels.chat.getText().length;
  input.write('\x01'); await until(() => rendered.sessionView === 'agents', 'its Agents tab');
  await sleep(Math.min(warmMs, 2000));
  const agents = await idle(idleMs / 3, ticks), agentsDraws = quiet ? [] : await drawing(idleMs / 4, ticks);
  say({ mode, ...chat, drawTicks: chatDraws, tick: median(chatDraws), shown, agents: { ...agents, drawTicks: agentsDraws, tick: median(agentsDraws), rows: rendered.panels.agents.getText().split('\n').length }, ...(sessions ? { sessions: { ...sessions, tick: median(sessions.idleTicks) } } : {}) });
  process.exit(0);
}

if (mode === 'conductor') {
  const { readTask, saveTask } = await import('../lib/state.mjs');
  const { processRecord } = await import('../lib/process.mjs');
  const { Conductor } = await import('../lib/conductor.mjs');
  // The session's turn runs in this conductor, as it did in the real one: the record names this
  // process, so the conductor does not take the turn for one an earlier conductor left.
  const task = readTask(repo, id); task.owner = processRecord(); saveTask(repo, task);
  const conductor = new Conductor({ tickMs: 500, idleMs: 3600000 }).start();
  conductor.runs.set(`${repo.root}\0${id}`, { controller: { repo, stop: async () => {} }, root: repo.root, taskId: id, requestId: crypto.randomUUID(), startedAt: new Date().toISOString(), attempts: 1, origin: null, done: Promise.resolve() });
  const ticks = [], tick = conductor.tick.bind(conductor);
  conductor.tick = () => { const started = performance.now(); try { return tick(); } finally { ticks.push(performance.now() - started); } };
  clearInterval(conductor.timer); conductor.timer = setInterval(() => conductor.tick(), conductor.tickMs);
  process.stdout.write('READY\n');
  await sleep(warmMs);
  const result = await idle(idleMs, ticks);
  // Then ticks that each do every look a tick does now and then (jobs every second, keep going
  // and the Orchestrator's wake every 20 s): the most a tick costs.
  clearInterval(conductor.timer);
  const full = [];
  for (let n = 0; n < 16; n++) {
    Object.assign(conductor.longWork ??= {}, { jobsAt: 0, keepAt: 0, wakeAt: 0 });
    const started = performance.now(); tick(); full.push(performance.now() - started);
    await sleep(50);
  }
  say({ mode, ...result, tick: median(result.idleTicks), fullTick: median(full.slice(1)), fullTicks: full });
  conductor.runs.clear(); await conductor.stop();
  process.exit(0);
}

if (mode === 'peer') {
  const { PeerDaemon } = await import('../lib/peer/daemon.mjs');
  const { peerDir, peerFile, peerRepo } = await import('../lib/peer/paths.mjs');
  const { createIdentity, identity, loadIdentity } = await import('../lib/peer/identity.mjs');
  const { thisMachine } = await import('../lib/peer/status.mjs');
  const { lock } = await import('../lib/state.mjs');
  const { mkdir, atomic } = await import('../lib/util.mjs');
  // The long session, followed from another of the owner's computers: two rows, as the real one had.
  mkdir(peerDir()); mkdir(peerFile('remote', 'host'));
  const machine = crypto.randomBytes(32).toString('hex'), now = new Date().toISOString();
  for (let n = 0; n < 2; n++) { const row = crypto.randomUUID(); atomic(peerFile('remote', 'host', `${row}.json`), { id: row, machine, root: repo.root, requestId: null, taskId: String(id), ref: `ref-${n}`, watched: true, text: 'Synthetic long session', createdAt: now, updatedAt: now, seq: 0, first: 1, seen: {} }); }
  // The daemon as start() makes it, with no network under it.
  const daemon = new PeerDaemon({ conductor: () => {}, idleMs: Infinity });
  if (!loadIdentity()) createIdentity({ name: 'speed' });
  daemon.release = lock(peerRepo(), 'peer'); daemon.me = identity(); daemon.recall(); daemon.mine = thisMachine();
  daemon.ctx = { me: daemon.me, event: text => daemon.event(text), kick: () => {}, dial: () => {}, session: () => null, push: () => {}, name: key => daemon.name(key), box: () => null, log: text => daemon.log(text), soon: () => {}, boxName: () => daemon.mine?.box ?? null, repos: () => daemon.repos ?? null };
  daemon.node = { dial() {}, leave() {}, refresh: async () => {}, saveRouting() {}, destroy: async () => {}, connections: new Map(), counters: { direct: 0, relayed: 0, failed: 0 } };
  daemon.methods = {}; daemon.startedAt = now; daemon.lastTick = Date.now();
  // A teammate's computer, connected, that reads this computer's cards and Tasks: they are
  // worked out from every session every 5 s for it (tellCards, tellPlans), as for a real one.
  const teammate = crypto.randomBytes(32).toString('hex');
  daemon.sessions.set(teammate, { key: teammate, admitted: true, remoteHello: { cards: 1, plans: true }, notify() {}, request: async () => null, close() {} });
  const ticks = [], tick = daemon.tick.bind(daemon);
  daemon.tick = () => { const started = performance.now(); try { return tick(); } finally { ticks.push(performance.now() - started); } };
  daemon.timer = setInterval(() => daemon.tick(), daemon.tickMs); daemon.tick();
  await sleep(warmMs);
  // The rows of the session it follows, as files: each write of one is a new file (atomic).
  const rows = () => fs.readdirSync(peerFile('remote', 'host')).filter(name => name.endsWith('.json')).map(name => `${name}:${fs.statSync(peerFile('remote', 'host', name)).ino}`);
  const kept = rows(), result = await idle(idleMs, ticks), rowsWritten = rows().filter(row => !kept.includes(row)).length;
  // Then ticks that each do every look a tick does now and then (the cards and Tasks every 5 s,
  // the status every 10 s, the repositories every 30 s): the most a tick costs.
  clearInterval(daemon.timer);
  const full = [];
  for (let n = 0; n < 16; n++) {
    Object.assign(daemon, { cardsAt: 0, plansAt: 0, statusAt: 0, reposAt: 0 });
    const started = performance.now(); tick(); full.push(performance.now() - started);
    await sleep(50);
  }
  say({ mode, ...result, rowsWritten, tick: median(result.idleTicks), fullTick: median(full.slice(1)), fullTicks: full });
  daemon.closed = true; try { daemon.release(); } catch { /* Gone with the folder. */ }
  process.exit(0);
}
console.error(`Unknown mode ${mode}`); process.exit(2);
