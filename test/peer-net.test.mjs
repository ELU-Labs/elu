import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { newHome, peerHome, withHome, makeTeam, registeredProject, answeringClis, liveTask } from './peer-helpers.mjs';
import { CLI, git, keyLike, project } from './helpers.mjs';
import { peerFile, peerRepo } from '../lib/peer/paths.mjs';
import { defaultBox, savePeerSettings, savePeerPolicy } from '../lib/peer/settings.mjs';
import { createIdentity, identity as loadIdentity, plainUserName } from '../lib/peer/identity.mjs';
import { appendOp, createTeam, head, makeOp, merge, readLog, setChannel, team, teamPath, teams as everyTeam } from '../lib/peer/roster.mjs';
import { createInvite } from '../lib/peer/invite.mjs';
import { share as shareWith, setTeamProject } from '../lib/peer/shares.mjs';
// A share is for the teams it was shared with. These tests share with every team on the
// machine, as /share does, without choosing any team's project.
const share = (root, options = {}) => shareWith(root, { teams: everyTeam().map(state => state.id), ...options });
import { pendingRequests, removeRequest, updateRequest } from '../lib/workspace.mjs';
import { repository } from '../lib/git.mjs';
import { lock, saveTask, taskPlace } from '../lib/state.mjs';
import { projectFolder } from '../lib/workspace.mjs';
import { registerProject } from '../lib/projects.mjs';
import { setDone } from '../lib/kanban.mjs';
import { saveDefaultMode } from '../lib/modes.mjs';
import { BINDING, ErrorCode, artifact, createRpcHandler, message, peerExt } from '../lib/peer/a2a.mjs';
import { MESSAGES_PER_DAY, count, intakeMethods } from '../lib/peer/intake.mjs';
import { PeerDaemon } from '../lib/peer/daemon.mjs';
import { createNode, frames, writeFrame, FRAME_MAX } from '../lib/peer/transport.mjs';
import { Session } from '../lib/peer/rpc.mjs';
import { RETAIN_MS, audit, getRecord, lookup, prune, remember, saveRecord, thread, verifyThread } from '../lib/peer/taskstore.mjs';
import { acceptIncoming, processOutbox, sendReply, syncRecords } from '../lib/peer/replies.mjs';
import { task as a2aTask, TaskState } from '../lib/peer/a2a.mjs';
import { peerDataBlock } from '../lib/peer/peerdata.mjs';
import { peerCli } from '../lib/peer/cli.mjs';
import { checkRules, saveTeamAccess, teamAccess, teammateRules } from '../lib/peer/access.mjs';
import { EluCodeError, refuse } from '../lib/util.mjs';
import { processIdentity } from '../lib/process.mjs';
import { BOTS_TOLD, cleanBots, cleanBox, cleanRows, overlaps, statusRows, thisMachine } from '../lib/peer/status.mjs';
import { createAsk, dismissAsk, reconnect, reviewText, teammate, tickAsks, teamAsk, dismissTeam, applyTask, getAsk, asks as allAsks } from '../lib/peer/asks.mjs';
import { RETRY_MS, checkInviterProof, inviteKeys, joinerProof, openInvites, parseInvite, redeemCode } from '../lib/peer/invite.mjs';
import { base32, canonical } from '../lib/peer/canonical.mjs';
import * as peer from '../lib/peer/index.mjs';
import { shareProjects } from './peer-helpers.mjs';
import { LONG_MAX, textMethods } from '../lib/peer/texts.mjs';
import { CARRY_MS, carryMethods, createCarrier, reachOf, savedRoutes, teamTick, tellReach } from '../lib/peer/carry.mjs';
import { inboxRoot } from '../lib/peer/files.mjs';
import { reachText } from '../lib/peer/reach-text.mjs';
import { admitProven, inviterProof, openRelays, relayKeys, sealRelays } from '../lib/peer/invite.mjs';
import { joinWait, noRoute } from '../lib/peer/join-text.mjs';
import { boardRows } from '../lib/board.mjs';
import { botKey, botVendors, botsFile, canShare, removeBot, saveBot } from '../lib/bots.mjs';
import { dashboardSnapshot } from '../lib/projects.mjs';

// Shaped like an access key, so a reply that holds it is stopped. Joined here, never written whole.
const ACCESS_KEY = keyLike('AKIA', 'ABCDEFGHIJKLMNOP');

const require = createRequire(import.meta.url);
const RUNNER = fileURLToPath(new URL('./peer-runner.mjs', import.meta.url));
const ORIGIN = 'https://github.com/elu-labs/sample.git';

// --- Harness: a local DHT testnet and one daemon process per home. ---
// node:test runs after hooks in the order they were added, so this one stops every
// daemon of the test before the testnet goes away.
const running = new WeakMap();
async function testnet(t, host = '127.0.0.1') {
  const createTestnet = require('hyperdht/testnet.js');
  const net = await createTestnet(3, { host });
  running.set(t, []);
  t.after(async () => {
    await Promise.all(running.get(t).map(stop => stop()));
    await Promise.race([net.destroy(), new Promise(resolve => setTimeout(resolve, 10000))]);
  });
  return net.bootstrap.map(node => `${node.host}:${node.port}`);
}
function enable(home, bootstrap, extra = {}) { withHome(home, () => savePeerSettings({ bootstrap, ...extra })); }
async function daemon(t, home, { env = {}, ...options } = {}) {
  const child = spawn(process.execPath, [RUNNER, JSON.stringify(options)], { env: { ...process.env, ...env, XDG_CONFIG_HOME: home }, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '', err = '';
  child.stderr.on('data', data => { err += data; });
  const exited = new Promise(resolve => child.once('exit', resolve));
  const ready = await new Promise((resolve, reject) => {
    child.stdout.on('data', data => { out += data; const line = out.split('\n').find(row => row.startsWith('{')); if (line) resolve(JSON.parse(line)); });
    child.once('exit', code => reject(new Error(`daemon exited ${code}: ${err}`)));
  });
  if (!ready.ready) throw new Error(ready.error);
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode) return;
    child.stdin.end(); const timer = setTimeout(() => child.kill('SIGKILL'), 8000);
    await exited; clearTimeout(timer);
  };
  if (running.has(t)) running.get(t).push(stop); else t.after(stop);
  return { ...ready, child, stop, log: () => err };
}
async function until(check, label, timeout = 90000) {
  const started = Date.now();
  for (;;) {
    let value; try { value = check(); } catch { value = null; }
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error(`Timed out waiting for ${label}`);
    await new Promise(resolve => setTimeout(resolve, 150));
  }
}
const read = (home, ...parts) => withHome(home, () => { const file = peerFile(...parts); return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null; });
const state = home => read(home, 'state.json');
const online = (home, key) => state(home)?.teams?.some(t => t.members.some(m => m.key === key && m.online));
const items = home => withHome(home, () => peer.peerItems());
const item = (home, kind, extra = () => true) => items(home).find(row => row.kind === kind && extra(row));
async function run(home, command, timeout = 90000) {
  const { id } = withHome(home, () => peer.sendPeerCommand(command));
  const result = await until(() => read(home, 'commands', `${id}.result.json`), `${command.type} result`, timeout);
  if (!result.ok) throw new Error(result.error);
  return result.result;
}
const askRecord = (home, id) => read(home, 'asks', `${id}.json`);
const records = home => withHome(home, () => { const dir = peerFile('tasks'); return fs.existsSync(dir) ? fs.readdirSync(dir).map(name => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))) : []; });
// Sara answers from a shared project with the fake CLIs; returns what the tests need.
function answering(t, home, { handle = 'app', origin } = {}) {
  const { parent, root } = withHome(home, () => registeredProject(t, { origin }));
  const fake = answeringClis(parent);
  withHome(home, () => share(root, { handle }));
  return { root, fake, env: { PATH: fake.env.PATH } };
}
async function pair(t, options = {}) {
  const bootstrap = await testnet(t), crew = makeTeam(t), ana = crew.founder, sara = crew.member;
  enable(ana.home, bootstrap); enable(sara.home, bootstrap);
  const side = answering(t, sara.home, options);
  return { bootstrap, crew, ana, sara, side };
}
async function connected(a, b) {
  await until(() => online(a.home, b.identity.key) && online(b.home, a.identity.key), 'both daemons online');
}

// --- Unit tests: framing, sessions, audit chain, status rows, service files. ---
test('frames are newline JSON of at most 1 MiB, and a violation closes', () => {
  const stream = new PassThrough(), got = [], bad = [];
  frames(stream, value => got.push(value), reason => bad.push(reason));
  stream.write('{"a":1}\n{"b"'); stream.write(':2}\n\n');
  assert.deepEqual(got, [{ a: 1 }, { b: 2 }]);
  stream.write('x'.repeat(FRAME_MAX + 1));
  assert.deepEqual(bad, ['frame too large']);
  const other = new PassThrough(), reasons = [];
  frames(other, () => {}, reason => reasons.push(reason)); other.write('not json\n');
  assert.deepEqual(reasons, ['invalid JSON']);
  assert.throws(() => writeFrame(new PassThrough(), { text: 'y'.repeat(FRAME_MAX) }), /larger than 1 MiB/);
});

// Two connected fake sockets; writes arrive on the other side on the next turn.
function duplex() {
  const make = () => {
    const side = new EventEmitter(); side.destroyed = false;
    side.write = data => { setImmediate(() => { if (!side.destroyed) side.peer.emit('data', Buffer.from(data)); }); return true; };
    side.destroy = () => { if (side.destroyed) return; side.destroyed = true; side.emit('close'); side.peer.destroy(); };
    return side;
  };
  const left = make(), right = make(); left.peer = right; right.peer = left;
  return [left, right];
}
test('a session needs a hello first, matches responses by id, and times out requests', async () => {
  const [left, right] = duplex(), hello = () => ({ name: 'x', teams: [] });
  const methods = { 'elu.ping': params => ({ pong: params.n }), slow: () => new Promise(() => {}), GetTask: () => null };
  const a = new Session(left, { key: 'b'.repeat(64), hello, admit: () => 'member', methods });
  const b = new Session(right, { key: 'a'.repeat(64), hello, admit: () => 'member', methods });
  await until(() => a.admitted && b.admitted, 'hello exchange', 2000);
  assert.deepEqual(await a.request('elu.ping', { n: 3 }), { pong: 3 });
  await assert.rejects(a.request('slow', {}, { timeoutMs: 50 }), /did not answer in time/);
  await assert.rejects(a.request('SubscribeToTask', { id: 't' }), error => error.details.rpc.code === ErrorCode.UNSUPPORTED_OPERATION);
  await assert.rejects(a.request('GetTask', { id: '../x' }), error => error.details.rpc.code === ErrorCode.INVALID_PARAMS);
  // More than 20 requests in 10 s are refused, and twice that closes the connection.
  const results = await Promise.allSettled(Array.from({ length: 25 }, (_, n) => a.request('elu.ping', { n }, { timeoutMs: 500 })));
  assert.ok(results.some(r => r.status === 'rejected' && /Too many requests/.test(r.reason.message)));
  a.close(); assert.equal(b.state, 'closed');

  const [, early] = duplex();
  const quiet = new Session(early, { key: 'c'.repeat(64), hello, admit: () => 'member' });
  early.emit('data', Buffer.from('{"jsonrpc":"2.0","id":1,"method":"GetTask","params":{"id":"x"}}\n'));
  assert.equal(quiet.state, 'closed', 'a request before the hello closes');
  const [, silent] = duplex();
  const late = new Session(silent, { key: 'c'.repeat(64), hello, admit: () => 'member', helloMs: 50 });
  await until(() => late.state === 'closed', 'hello deadline', 2000);
  const [, stranger] = duplex();
  const refused = new Session(stranger, { key: 'd'.repeat(64), hello, admit: () => null });
  stranger.emit('data', Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', method: 'elu.hello', params: { binding: BINDING, a2aVersion: '1.0', name: 'z', teams: [] } })}\n`));
  assert.equal(refused.state, 'closed', 'a stranger is closed after the hello');
  // A newer 1.x peer gets to admission; another major version is closed with a reason.
  const helloFrame = version => Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', method: 'elu.hello', params: { binding: BINDING, a2aVersion: version, name: 'z', teams: [], future: true } })}\n`);
  const [, newer] = duplex(); let asked = false;
  new Session(newer, { key: 'e'.repeat(64), hello, admit: () => { asked = true; return null; } }); newer.emit('data', helloFrame('1.1'));
  assert.ok(asked, 'a 1.1 hello reaches admission');
  const [, major] = duplex(), logs = [];
  const v2 = new Session(major, { key: 'e'.repeat(64), hello, admit: () => 'member', log: text => logs.push(text) }); major.emit('data', helloFrame('2.0'));
  assert.equal(v2.state, 'closed'); assert.match(logs.join('\n'), /unsupported A2A version "2.0"/);
});

test('thread audit lines are hash chained', t => {
  const home = newHome(t);
  withHome(home, () => {
    const id = 'thread-1', key = 'a'.repeat(64);
    audit(id, { dir: 'in', peer: key, kind: 'ask', text: 'Where?' });
    audit(id, { dir: 'out', peer: key, kind: 'answer', text: 'Here.', cost: 0.01 });
    const lines = thread(id);
    assert.equal(lines.length, 2); assert.equal(lines[0].prev, null); assert.equal(lines[1].prev, lines[0].hash);
    assert.ok(verifyThread(lines));
    assert.equal(verifyThread([lines[0], { ...lines[1], text: 'Edited.' }]), false);
    assert.equal(audit('../x', { dir: 'in', peer: key, kind: 'ask', text: 'x' }), null);
    // Lines are appended and the chain holds across a long line.
    audit(id, { dir: 'in', peer: key, kind: 'ask', text: 'q'.repeat(150000) }); audit(id, { dir: 'out', peer: key, kind: 'answer', text: 'ok' });
    assert.ok(verifyThread(thread(id))); assert.equal(thread(id).length, 4);
    // A text of any length is kept whole, the chain holds after a line of several megabytes,
    // and a long thread goes on recording. ELU 0.1.19 cut a text at 160000 characters and
    // wrote nothing more to a thread over 4 MiB.
    const long = `${'Coupon codes are uppercase now. '.repeat(100000)}The end.`;
    assert.ok(long.length > 3 * 1024 * 1024);
    audit(id, { dir: 'in', peer: key, kind: 'result', text: long }); audit(id, { dir: 'out', peer: key, kind: 'ask', text: 'Thanks.' });
    audit(id, { dir: 'in', peer: key, kind: 'result', text: long });
    assert.equal(audit(id, { dir: 'out', peer: key, kind: 'ask', text: 'more' })?.text, 'more');
    const kept = thread(id);
    assert.equal(kept.length, 8); assert.ok(kept[4].text === long && kept[6].text === long, 'every character of a long text is in the thread');
    assert.equal(kept[5].prev, kept[4].hash); assert.ok(verifyThread(kept));
    // Old finished records and quiet threads are pruned; open records stay.
    const old = new Date(Date.now() - RETAIN_MS - 60000).toISOString();
    const done = saveRecord({ task: a2aTask({ id: 'done-1', contextId: 'thread-1', state: TaskState.REJECTED, statusMessage: 'no' }), peer: key, threadId: 'thread-1', createdAt: old });
    saveRecord({ task: a2aTask({ id: 'open-1', contextId: 'thread-1' }), peer: key, threadId: 'thread-1', createdAt: old });
    fs.utimesSync(peerFile('threads', `${id}.jsonl`), new Date(old), new Date(old));
    prune();
    assert.deepEqual(fs.readdirSync(peerFile('tasks')), ['open-1.json']); assert.equal(thread(id).length, 0);
    void done;
    // An index entry left by a crash (no record) is repointed by the next save.
    remember(key, 'm-9', 'lost-1'); assert.equal(remember(key, 'm-9', 'open-1', { replace: true }), 'open-1'); assert.equal(lookup(key, 'm-9'), 'open-1');
  });
});

test('a request waiting on a dead conductor starts one', t => {
  const crew = makeTeam(t), sara = crew.member;
  withHome(sara.home, () => {
    const { root } = registeredProject(t); share(root, { handle: 'app' });
    const kicks = [], ctx = { me: loadIdentity(), kick: () => kicks.push(1), event: () => {}, push: () => {} };
    const methods = intakeMethods({ ...ctx, kick: () => {} });
    savePeerPolicy(crew.founder.identity.key, { autoAccept: true });
    methods.SendMessage({ message: message({ text: 'Where?', contextId: 'thread-k', messageId: 'k-1', ext: { kind: 'ask', project: null, hop: 1, from: { key: crew.founder.identity.key, name: 'ana' } } }) }, { key: crew.founder.identity.key });
    syncRecords(ctx); syncRecords(ctx);
    assert.equal(kicks.length, 1, 'once, then throttled');
  });
});

test('status rows from teammates are cleaned and overlap is local', () => {
  const repoId = 'f'.repeat(64);
  const rows = cleanRows([{ repoId, handle: 'app', taskId: '2', label: 'Fix\x1b[31m it\nmore', now: 'running', files: ['src/a.js', '../etc/passwd', '/abs', 'ok/b.js', 'a//b'] }, { repoId: 'bad', handle: 'app', taskId: '1', files: [] }, 'junk']);
  assert.equal(rows.length, 1); assert.deepEqual(rows[0].files, ['src/a.js', 'ok/b.js']); assert.equal(rows[0].label, 'Fix it');
  assert.deepEqual(overlaps([{ repoId, files: ['ok/b.js', 'c.js'] }, { repoId: 'e'.repeat(64), files: ['src/a.js'] }], rows)[0].overlap, ['ok/b.js']);
});

test('a teammate\'s box name and bots are cleaned one field at a time, and the list is cut at 20', () => {
  for (const box of ['ana-mbp', 'Studio.2', '_', 'x'.repeat(32)]) assert.equal(cleanBox(box), box);
  for (const box of ['', 'x'.repeat(33), 'my box', 'a/b', 'a\nb', '\x1b[31mred', 'bøx', 7, true, null, undefined, ['ana'], { name: 'ana' }]) assert.equal(cleanBox(box), null, JSON.stringify(box));
  // A bot is kept with its name and what it is for, and nothing else it was sent with.
  const bots = cleanBots([{ name: 'reviewer', about: 'Reviews a diff.', model: 'large', instructions: 'Never shown.', shared: true }, { name: 'Not A Bot', about: 'x' }, { name: 'ctl', about: ' Reads\x1b[31m the\n  docs\t‮aloud ' },
    { name: 'long', about: `${'x'.repeat(119)} ${'y'.repeat(400)}` }, { name: 'reviewer', about: 'The same name again.' }, { name: 'no-about' }, { name: 'num', about: 7 }, { about: 'No name.' }, { name: ['list'], about: 'x' }, 'junk', null, ['reviewer'], { name: 'empty', about: '' }]);
  assert.deepEqual(bots, [{ name: 'reviewer', about: 'Reviews a diff.' }, { name: 'ctl', about: 'Reads the docs aloud' }, { name: 'long', about: 'x'.repeat(119) }, { name: 'empty', about: '' }]);
  for (const value of [undefined, null, 'reviewer', 7, { name: 'reviewer', about: 'x' }, { 0: { name: 'reviewer', about: 'x' }, length: 1 }]) assert.deepEqual(cleanBots(value), [], JSON.stringify(value));
  const many = Array.from({ length: 30 }, (_, n) => ({ name: `bot-${n}`, about: '' }));
  assert.equal(BOTS_TOLD, 20); assert.deepEqual(cleanBots(many).map(bot => bot.name), many.slice(0, 20).map(bot => bot.name));
  assert.equal(cleanBots([...Array.from({ length: 20 }, () => 'junk'), { name: 'late', about: '' }]).length, 0, 'only the first 20 entries are read');
});

test('the facade loads without the networking packages and writes login services without loading them', t => {
  const script = `await import(${JSON.stringify(new URL('../lib/peer/index.mjs', import.meta.url).href)}); const m = (await import('node:module')).default; console.log(Object.keys(m._cache).filter(k => /hyperswarm|hyperdht|blind-relay/.test(k)).length);`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', env: { ...process.env, XDG_CONFIG_HOME: newHome(t) } });
  assert.equal(r.stdout.trim(), '0', r.stderr);
  const home = newHome(t), calls = [], runner = (bin, args) => calls.push([bin, ...args]);
  withHome(home, () => {
    const mac = peer.installService({ platform: 'darwin', home, run: runner, lasting: true });
    assert.ok(mac.file.endsWith('Library/LaunchAgents/dev.elu-code.peer.plist'));
    const plist = fs.readFileSync(mac.file, 'utf8');
    assert.match(plist, /<string>peer<\/string>\s*<string>--daemon<\/string>/); assert.match(plist, /XDG_CONFIG_HOME/);
    const linux = peer.installService({ platform: 'linux', home, env: { XDG_CONFIG_HOME: home, PATH: '/usr/bin' }, run: runner, lasting: true });
    assert.match(fs.readFileSync(linux.file, 'utf8'), /ExecStart=.*elu-code\.mjs peer --daemon/);
    assert.deepEqual(calls.map(c => c[0]), ['launchctl', 'systemctl', 'systemctl']);
    assert.equal(peer.uninstallService({ platform: 'darwin', home, run: runner }).removed, true);
    assert.equal(fs.existsSync(mac.file), false);
    assert.throws(() => peer.installService({ platform: 'win32', home, run: runner }), /macOS and Linux/);
  });
});

test('intake checks membership, caps and shares, is idempotent, and cancels a waiting request', t => {
  const crew = makeTeam(t), ana = crew.founder.identity, sara = crew.member;
  withHome(sara.home, () => {
    const { root } = registeredProject(t); share(root, { handle: 'app' });
    const events = [], ctx = { me: loadIdentity(), kick: () => events.push('kick'), event: text => events.push(text) };
    const methods = intakeMethods(ctx), session = { key: ana.key };
    const send = (text, extra = {}) => methods.SendMessage({ message: message({ text, contextId: extra.thread ?? 'thread-a', messageId: extra.id, ext: { kind: extra.kind ?? 'ask', project: extra.project ?? null, hop: extra.hop ?? 1, from: { key: ana.key, name: 'ana' } } }) }, session);
    const first = send('Where is it?', { id: 'm-1' });
    assert.equal(first.status.state, 'TASK_STATE_SUBMITTED');
    assert.equal(send('Where is it?', { id: 'm-1' }).id, first.id, 'a resend returns the original task');
    // The message waits with the daemon; the request is queued when the owner decides.
    assert.deepEqual(pendingRequests(root), []); assert.equal(getRecord(first.id).waiting, true);
    acceptIncoming(ctx, first.id, { how: 'answer' });
    const row = pendingRequests(root).find(r => r.origin?.a2aTaskId === first.id);
    assert.equal(row.state, 'queued'); assert.equal(row.origin.threadId, 'thread-a'); assert.equal(row.readOnly, true);
    assert.equal(getRecord(first.id).requestId, row.id); assert.deepEqual(events.at(-1), 'kick');
    const reason = task => task.status.message.parts[0].text;
    assert.match(reason(send('x', { id: 'm-2', project: 'nope' })), /No project named nope/);
    assert.match(reason(send('x', { id: 'm-3', hop: 3 })), /too many agents/);
    assert.match(reason(methods.SendMessage({ message: message({ text: 'x', messageId: 'm-4', ext: { kind: 'ask', from: { key: 'c'.repeat(64), name: 'eve' } } }) }, { key: 'c'.repeat(64) })), /not on a team/);
    assert.throws(() => methods.SendMessage({ message: message({ text: 'x', messageId: 'm-6', ext: { kind: 'ask', from: { key: 'c'.repeat(64), name: 'eve' } } }) }, session), /does not match/);
    savePeerSettings({ caps: { peerRunsPerDay: 1 } }); // m-1 already used today's only run.
    assert.match(reason(send('x', { id: 'm-7', thread: 'thread-b' })), /daily request limit for this computer\./);
    assert.throws(() => methods.GetTask({ id: first.id }, { key: 'c'.repeat(64) }), error => error.details.rpc.code === ErrorCode.TASK_NOT_FOUND);
    const canceled = methods.CancelTask({ id: first.id }, session);
    assert.equal(canceled.status.state, 'TASK_STATE_CANCELED');
    assert.equal(pendingRequests(root).some(r => r.id === row.id), false, 'the queued request is removed');
    assert.throws(() => methods.CancelTask({ id: first.id }, session), error => error.details.rpc.code === ErrorCode.TASK_NOT_CANCELABLE);
  });
});

test('a question that names no project goes to the project chosen for the team', t => {
  const crew = makeTeam(t), ana = crew.founder.identity, sara = crew.member;
  withHome(sara.home, () => {
    const app = registeredProject(t), docs = registeredProject(t);
    share(app.root, { handle: 'app' }); share(docs.root, { handle: 'docs' });
    const methods = intakeMethods({ me: loadIdentity(), kick: () => {}, event: () => {} }), session = { key: ana.key };
    const send = (id, project = null) => methods.SendMessage({ message: message({ text: 'Where is it?', contextId: `thread-${id}`, messageId: id, ext: { kind: 'ask', project, hop: 1, from: { key: ana.key, name: 'ana' } } }) }, session);
    // Two shares and no choice: the message still arrives, with no project, and waits for the owner.
    const where = task => { const record = getRecord(task.id); return [record.root, record.project]; };
    const unplaced = send('m-1'); assert.equal(unplaced.status.state, 'TASK_STATE_SUBMITTED'); assert.deepEqual(where(unplaced), [null, null]);
    // Joining from the docs folder picks docs for the team (index.share with the team). The
    // project is chosen at intake and kept on the record; the run is queued when the owner decides.
    peer.share(docs.root, { teams: [crew.teamId] });
    const second = send('m-2'); assert.equal(second.status.state, 'TASK_STATE_SUBMITTED');
    assert.deepEqual(where(second), [docs.root, 'docs']);
    const third = send('m-3', 'app'); assert.equal(third.status.state, 'TASK_STATE_SUBMITTED', 'naming a project still reaches it');
    assert.deepEqual(where(third), [app.root, 'app']);
    // /share with no team named moves every team of mine to that project.
    peer.share(app.root);
    assert.deepEqual(where(send('m-4')), [app.root, 'app']);
    acceptIncoming({ me: loadIdentity(), kick: () => {}, event: () => {} }, second.id, { how: 'answer' });
    assert.ok(pendingRequests(docs.root).some(row => row.origin?.threadId === 'thread-m-2'), 'the run is queued in the chosen project');
  });
});

test('a project is asked about only by the teams it is shared with, by name or without one', t => {
  const crew = makeTeam(t), ana = crew.founder.identity, sara = crew.member, bob = withHome(newHome(t), () => createIdentity({ name: 'bob' })), cy = withHome(newHome(t), () => createIdentity({ name: 'cy' }));
  withHome(sara.home, () => {
    // Sara is in two teams: core with Ana, and her own, where Bob is. Each team gets one project.
    const me = loadIdentity(), second = createTeam(me, 'side');
    redeemCode(createInvite(me, second.id, { hours: 1 }), bob.key, 'bob');
    const app = registeredProject(t), docs = registeredProject(t), web = registeredProject(t), old = registeredProject(t), lost = registeredProject(t);
    shareWith(app.root, { handle: 'app', teams: [crew.teamId] }); shareWith(docs.root, { handle: 'docs', teams: [second.id] });
    const methods = intakeMethods({ me, kick: () => {}, event: () => {} });
    let count = 0;
    const send = (from, project = null) => { const id = `two-${++count}`; return methods.SendMessage({ message: message({ text: 'Where is it?', contextId: `thread-${id}`, messageId: id, ext: { kind: 'ask', project, hop: 1, from: { key: from.key, name: from.name } } }) }, { key: from.key }); };
    const reason = task => task.status.message.parts[0].text, where = task => getRecord(task.id).project;
    // By name: each reaches its own team's project, and the other team's reads as not shared.
    assert.equal(where(send(ana, 'app')), 'app'); assert.equal(where(send(bob, 'docs')), 'docs');
    for (const [from, project] of [[ana, 'docs'], [bob, 'app']]) { const refused = send(from, project); assert.equal(refused.status.state, 'TASK_STATE_REJECTED', `${from.name} ${project}`); assert.equal(reason(refused), `No project named ${project} is shared.`); }
    // Without a name: the one project open to the sender, never the other team's.
    assert.equal(where(send(ana)), 'app'); assert.equal(where(send(bob)), 'docs');
    // A second project for core: the list Ana is offered holds her team's projects only.
    shareWith(web.root, { handle: 'web', teams: [crew.teamId] });
    const unplaced = send(ana); assert.equal(unplaced.status.state, 'TASK_STATE_SUBMITTED'); assert.equal(where(unplaced), null, 'two projects and no choice: it arrives with none'); assert.equal(where(send(bob)), 'docs');
    // Sharing a project again with another team adds that team and keeps the first.
    shareWith(web.root, { teams: [second.id] });
    assert.equal(where(send(ana, 'web')), 'web'); assert.equal(where(send(bob, 'web')), 'web');
    // A share saved before teams were kept with it stays open to every team of mine, as it was.
    const file = peerFile('shares.json'), rows = JSON.parse(fs.readFileSync(file, 'utf8')), at = new Date(0).toISOString();
    fs.writeFileSync(file, JSON.stringify([...rows, { handle: 'old', root: old.root, repoId: null, status: true, createdAt: at }, { handle: 'lost', root: lost.root, repoId: null, status: true, createdAt: at }]));
    setTeamProject(crew.teamId, 'old');
    for (const from of [ana, bob]) for (const project of ['old', 'lost']) assert.equal(where(send(from, project)), project, `${from.name} ${project}`);
    assert.equal(where(send(ana)), 'old', 'it is still the project a question without a name goes to');
    // Shared again, it is tied to the teams I am on then and the team named. A team I join
    // later is not one of them; the share that was not shared again is still open to it.
    peer.share(old.root, { teams: [second.id] });
    assert.deepEqual([...peer.shares().find(row => row.handle === 'old').teams].sort(), [crew.teamId, second.id].sort());
    const late = createTeam(me, 'late');
    redeemCode(createInvite(me, late.id, { hours: 1 }), cy.key, 'cy');
    assert.equal(reason(send(cy, 'old')), 'No project named old is shared.'); assert.equal(where(send(cy, 'lost')), 'lost');
    assert.equal(where(send(ana, 'old')), 'old'); assert.equal(where(send(bob, 'old')), 'old');
  });
});

test('a message reaches a teammate who shares no project and waits; y with the open project starts it there; Auto starts it at once; real refusals still refuse', t => {
  const crew = makeTeam(t), ana = crew.founder.identity, sara = crew.member;
  withHome(sara.home, () => {
    const events = [], ctx = { me: loadIdentity(), kick: () => events.push('kick'), event: text => events.push(text), push: () => {} };
    const methods = intakeMethods(ctx), session = { key: ana.key };
    const send = (text, id, extra = {}) => methods.SendMessage({ message: message({ text, contextId: `thread-${id}`, messageId: id, ext: { kind: 'ask', project: extra.project ?? null, hop: 1, from: { key: ana.key, name: 'ana' } } }) }, extra.session ?? session);
    const reason = task => task.status.message.parts[0].text;
    // Sara shares nothing and never set what teammates can do: the message arrives as chat and waits.
    const first = send('testing if you see this message?', 'm-1');
    assert.equal(first.status.state, 'TASK_STATE_SUBMITTED');
    const record = getRecord(first.id);
    assert.equal(record.waiting, true); assert.equal(record.root, null); assert.equal(record.project, null); assert.equal(record.text, 'testing if you see this message?');
    assert.deepEqual(thread('thread-m-1').map(line => [line.dir, line.kind, line.text]), [['in', 'ask', 'testing if you see this message?']]);
    const item = peer.peerItems().find(row => row.taskId === first.id);
    assert.equal(item.kind, 'incoming'); assert.equal(item.text, 'testing if you see this message?'); assert.equal(item.name, 'ana');
    assert.deepEqual(peer.threadMessages('thread-m-1').map(row => [row.from, row.name, row.text]), [['peer', 'ana', 'testing if you see this message?']]);
    // y needs a project: with none it stays waiting; with the one the owner has open it starts there, as his own session.
    assert.throws(() => acceptIncoming(ctx, first.id, { how: 'own' }), /Open ELU in the project teammates work in/);
    assert.equal(getRecord(first.id).waiting, true);
    assert.throws(() => acceptIncoming(ctx, first.id, { how: 'own', root: '/nowhere' }), /Open a project of yours/);
    const { root } = registeredProject(t);
    acceptIncoming(ctx, first.id, { how: 'own', root });
    const row = pendingRequests(root).find(r => r.origin?.a2aTaskId === first.id);
    assert.equal(row.state, 'queued'); assert.equal(row.permissions, 'ask'); assert.deepEqual(row.place, { kind: 'worktree' }); assert.equal(row.readOnly, false);
    assert.deepEqual(row.origin, { kind: 'handoff', peer: ana.key, name: 'ana', a2aTaskId: first.id, threadId: 'thread-m-1', hop: 1, own: true });
    assert.equal(getRecord(first.id).root, root);
    // Auto with the project chosen at join, which is not shared: the next message starts at once there.
    saveTeamAccess(crew.teamId, { handling: 'auto', rules: 'Be brief.', root });
    const second = send('and this one?', 'm-2'), auto = getRecord(second.id);
    assert.equal(second.status.state, 'TASK_STATE_SUBMITTED'); assert.equal(auto.waiting, false); assert.equal(auto.root, root); assert.deepEqual(auto.accessTeams, [crew.teamId]);
    const started = pendingRequests(root).find(r => r.id === auto.requestId);
    assert.equal(started.state, 'queued'); assert.deepEqual(started.origin.teams, [crew.teamId]); assert.equal(started.origin.own, true); assert.equal(events.at(-1), 'kick');
    // Manual: it waits, in the same project.
    saveTeamAccess(crew.teamId, { handling: 'manual' });
    const third = getRecord(send('a third', 'm-3').id);
    assert.equal(third.waiting, true); assert.equal(third.requestId, null); assert.equal(third.root, root);
    // The real refusals still refuse.
    assert.match(reason(send('x', 'm-4', { project: 'nope' })), /No project named nope is shared\./);
    assert.match(reason(send('   ', 'm-5')), /The message has no text\./);
    savePeerPolicy(ana.key, { muted: true }); assert.match(reason(send('x', 'm-6')), /^This computer is not taking requests from you\.$/);
    savePeerPolicy(ana.key, { muted: false });
    assert.match(reason(methods.SendMessage({ message: message({ text: 'x', messageId: 'm-7', ext: { kind: 'ask', from: { key: 'c'.repeat(64), name: 'eve' } } }) }, { key: 'c'.repeat(64) })), /not on a team/);
    // A question for a shared bot still needs a project to read.
    saveBot({ name: 'docs', instructions: 'Answer from the docs.', shared: true });
    saveTeamAccess(crew.teamId, { root: null });
    const forBot = methods.SendMessage({ message: message({ text: 'Where are the docs?', contextId: 'thread-b', messageId: 'm-8', ext: { kind: 'ask', bot: 'docs', project: null, hop: 1, from: { key: ana.key, name: 'ana' } } }) }, session);
    assert.equal(reason(forBot), 'There is no project here for that bot to read yet.');
  });
});

// A short message travels in its request (SendMessage); a long one goes ahead of it in pieces
// (elu.text.put). A refusal on either way calls this machine a computer, whoever owns the one
// that sent it, and whatever an ELU from 0.1.26 to 0.1.33 marked in peer/mine.json.
test('every computer reads this one as a computer in a refusal, whoever owns it and whatever an older ELU marked, for a short message and for a long one', t => {
  const crew = makeTeam(t), ana = crew.founder.identity, sara = crew.member;
  withHome(sara.home, () => {
    const ctx = { me: loadIdentity(), kick() {}, event() {}, push() {} };
    const methods = textMethods(ctx, intakeMethods(ctx)), session = { key: ana.key, admitted: true };
    let sent = 0;
    const short = () => { const id = `own-${++sent}`; return methods.SendMessage({ message: message({ text: 'x', contextId: `thread-${id}`, messageId: id, ext: { kind: 'ask', project: null, hop: 1, from: { key: ana.key, name: 'ana' } } }) }, session).status.message.parts[0].text; };
    const bytes = Buffer.from('A long message, here in one piece.'), sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    const long = (extra = {}) => { try { return methods['elu.text.put']({ id: crypto.randomUUID(), seq: 0, last: true, size: bytes.length, sha256, data: bytes.toString('base64'), ...extra }, session); } catch (error) { return error.message; } };
    const tooBig = () => long({ size: LONG_MAX + 1 });
    const reads = () => {
      savePeerPolicy(ana.key, { muted: true });
      assert.equal(short(), 'This computer is not taking requests from you.');
      assert.equal(long(), 'This computer is not taking requests from you.');
      savePeerPolicy(ana.key, { muted: false });
      assert.equal(tooBig(), 'A message to this computer can be up to 64 MB.');
    };
    reads();
    // An older ELU's record that both are the owner's: read by nothing, so nothing changes.
    fs.mkdirSync(peerFile(), { recursive: true }); fs.writeFileSync(peerFile('mine.json'), JSON.stringify({ [ana.key]: { at: new Date().toISOString(), theirs: true, theirsAt: new Date().toISOString() } }));
    reads();
  });
});

test('what teammates can do here is saved per team, checked, and its rules reach the sessions of that team', t => {
  const crew = makeTeam(t), ana = crew.founder.identity, sara = crew.member;
  withHome(sara.home, () => {
    assert.equal(teamAccess(crew.teamId), null, 'never set');
    assert.throws(() => saveTeamAccess(crew.teamId, { handling: 'full' }), /Choose auto or manual\./);
    assert.equal(checkRules('x'.repeat(5000)).length, 5000, 'rules of any length are taken whole');
    assert.throws(() => saveTeamAccess(crew.teamId, { folder: '/' }), /Unknown access setting: folder\./);
    assert.throws(() => saveTeamAccess(crew.teamId, { root: path.dirname(os.homedir()) }), /home folder cannot be/);
    assert.throws(() => saveTeamAccess('team', {}), /Choose a team\./);
    assert.equal(teamAccess(crew.teamId), null, 'a refused save writes nothing');
    const saved = saveTeamAccess(crew.teamId, { rules: '  Only work on the elu repo.\r\nDon\'t write anything until I accept it.  ' });
    assert.deepEqual({ ...saved, at: undefined }, { handling: 'auto', rules: 'Only work on the elu repo.\nDon\'t write anything until I accept it.', root: null, at: undefined }, 'Auto is the default');
    assert.equal(saveTeamAccess(crew.teamId, { handling: 'manual' }).rules, saved.rules, 'what is not given is kept');
    assert.equal(teammateRules({ peer: ana.key, team: crew.teamId }), saved.rules);
    assert.equal(teammateRules({ peer: ana.key }), saved.rules, 'a session from before teams were named gets the rules of the teams the teammate is on');
    assert.equal(teammateRules({ peer: 'c'.repeat(64) }), '', 'someone on none of my teams gets none');
    assert.equal(teammateRules({ peer: ana.key, team: 'd'.repeat(64) }), '');
    assert.equal(teammateRules({ peer: ana.key, teams: ['d'.repeat(64)] }), '');
    // A session names every team of its project, and gets the rules of all of them.
    const me = loadIdentity(), side = createTeam(me, 'side');
    saveTeamAccess(side.id, { rules: 'Never touch billing.' });
    assert.equal(teammateRules({ peer: ana.key, teams: [crew.teamId, side.id] }), `${saved.rules}\n\nNever touch billing.`);
  });
});

test('the setting comes from the project a message runs in, never from the room the sender picks; a team ask never starts a session by itself', t => {
  const crew = makeTeam(t), ana = crew.founder.identity, sara = crew.member, bob = withHome(newHome(t), () => createIdentity({ name: 'bob' }));
  withHome(sara.home, () => {
    // Sara and Ana are on core (Auto, project x, no rules) and side (Manual, project y, rules); Bob is on side too.
    const me = loadIdentity(), side = createTeam(me, 'side');
    redeemCode(createInvite(me, side.id, { hours: 1 }), ana.key, 'ana'); redeemCode(createInvite(me, side.id, { hours: 1 }), bob.key, 'bob');
    const x = registeredProject(t), y = registeredProject(t), other = registeredProject(t);
    shareWith(y.root, { handle: 'why', teams: [side.id] }); shareWith(other.root, { handle: 'other', teams: [crew.teamId] });
    saveTeamAccess(crew.teamId, { handling: 'auto', root: x.root });
    saveTeamAccess(side.id, { handling: 'manual', rules: 'Side rules.', root: y.root });
    const ctx = { me, kick: () => {}, event: () => {}, push: () => {} }, methods = intakeMethods(ctx);
    let n = 0;
    const send = (ext, from = ana) => { const id = `room-${++n}`; return getRecord(methods.SendMessage({ message: message({ text: 'Please change it.', contextId: `thread-${id}`, messageId: id, ext: { kind: 'ask', project: null, hop: 1, from: { key: from.key, name: from.name }, ...ext } }) }, { key: from.key }).id); };
    // The room says core, the project is side's: side's Manual and side's rules decide.
    const picked = send({ project: 'why', room: { team: crew.teamId, channel: null } });
    assert.equal(picked.root, y.root); assert.equal(picked.waiting, true); assert.equal(picked.requestId, null); assert.deepEqual(picked.accessTeams, [side.id]);
    acceptIncoming(ctx, picked.task.id, { how: 'own' });
    const row = pendingRequests(y.root).find(r => r.origin?.a2aTaskId === picked.task.id);
    assert.deepEqual(row.origin.teams, [side.id]); assert.equal(teammateRules(row.origin), 'Side rules.');
    // With one team too: a shared project that is not the one core's setting names waits.
    const elsewhere = send({ project: 'other' });
    assert.equal(elsewhere.root, other.root); assert.equal(elsewhere.waiting, true); assert.deepEqual(elsewhere.accessTeams, [crew.teamId]);
    // No project named: core's own project, in Auto.
    const plain = send({ room: { team: crew.teamId, channel: null } });
    assert.equal(plain.root, x.root); assert.equal(plain.waiting, false); assert.ok(plain.requestId);
    // A team ask to #general of a three-member team set to Auto waits on every machine.
    saveTeamAccess(side.id, { handling: 'auto', root: y.root });
    const group = send({ team: true, room: { team: side.id, channel: null } });
    assert.equal(group.root, y.root); assert.equal(group.team, true); assert.equal(group.waiting, true); assert.equal(group.requestId, null);
    // The same message to Sara alone starts at once.
    assert.equal(send({ room: { team: side.id, channel: null }, project: 'why' }).waiting, false);
  });
});

test('elu invite never turns Auto on for a team that already has members; a new team gets Auto unless --manual', async t => {
  const crew = makeTeam(t), ana = crew.founder;
  await withHome(ana.home, async () => {
    const { root } = registeredProject(t);
    const existing = await peerCli(['invite'], { project: root });
    assert.equal(teamAccess(crew.teamId).handling, 'manual', 'Sara is already on it');
    assert.ok(existing.lines.includes('Manual: each message waits for you to approve it.'), existing.lines.join('\n'));
    // A later invite keeps the setting; --auto through elu access is how it changes.
    await peerCli(['invite'], { project: root, auto: true });
    assert.equal(teamAccess(crew.teamId).handling, 'manual', 'only the first invite sets it');
    const me = loadIdentity(), fresh = createTeam(me, 'fresh');
    await peerCli(['invite'], { team: fresh.id, project: root });
    assert.equal(teamAccess(fresh.id).handling, 'auto');
  });
});

// A code made in another project of the team: whoever joins with it writes from that project,
// and a message of theirs that names none runs there (intake.mjs), not in the folder elu access
// set. So the invite names that project, and says such a message waits there for the owner.
test('elu invite in another project of the team names that project and says its messages wait there unless elu access set it', async t => {
  const crew = makeTeam(t), ana = crew.founder;
  await withHome(ana.home, async () => {
    const first = registeredProject(t), notes = registeredProject(t);
    peer.share(first.root, { teams: [crew.teamId] });
    saveTeamAccess(crew.teamId, { handling: 'auto', root: first.root });
    peer.share(notes.root, { handle: 'notes', teams: [crew.teamId] });
    assert.match(peer.invitedProject(crew.teamId, notes.root) ?? '', /^[0-9a-f]{16}$/, 'the notes are another project of the team');
    const there = await peerCli(['invite'], { project: notes.root });
    assert.ok(there.lines.includes(`Project: ${notes.root}`), there.lines.join('\n'));
    assert.ok(there.lines.includes('Manual: each message waits for you to approve it.'), there.lines.join('\n'));
    // In the first project the setting is said as it is.
    const here = await peerCli(['invite'], { project: first.root });
    assert.ok(here.lines.includes(`Project: ${first.root}`), here.lines.join('\n'));
    assert.ok(here.lines.some(line => line.startsWith('Auto: ')), here.lines.join('\n'));
    // Once elu access sets the notes, a code made there says Auto.
    saveTeamAccess(crew.teamId, { handling: 'auto', root: notes.root });
    const set = await peerCli(['invite'], { project: notes.root });
    assert.ok(set.lines.some(line => line.startsWith('Auto: ')), set.lines.join('\n'));
    assert.ok(set.lines.includes(`Project: ${notes.root}`), set.lines.join('\n'));
  });
});

test('elu access shows and changes what teammates can do here; --auto with --manual is refused', async t => {
  const crew = makeTeam(t), sara = crew.member;
  await withHome(sara.home, async () => {
    const { parent, root } = registeredProject(t), was = process.cwd();
    // Run outside any project: there --auto alone keeps the project set.
    t.after(() => process.chdir(was)); process.chdir(parent);
    const unset = await peerCli(['access'], {});
    assert.equal(unset.access, null); assert.equal(unset.lines[0], 'core: Manual. elu access --auto or --manual changes it.');
    await assert.rejects(peerCli(['access'], { auto: true, manual: true }), /Choose --auto or --manual\./);
    const saved = await peerCli(['access'], { manual: true, rules: 'Only answer questions, do not edit files.', project: root });
    assert.equal(saved.message, 'Saved what teammates can do here.');
    assert.deepEqual(saved.lines, ['core', '  Manual: each message waits for you to approve it.', '  Rules: Only answer questions, do not edit files.', `  Project: ${root}`]);
    const auto = await peerCli(['access'], { auto: true });
    assert.equal(auto.access.handling, 'auto'); assert.equal(auto.access.rules, 'Only answer questions, do not edit files.'); assert.equal(auto.access.root, root);
  });
});

// The home folder as the project (a computer that joined from it) takes the project's work by
// itself only once its owner says so there. From a terminal that is --home, with --auto.
test('elu access --auto --home, run in the home folder, lets the other computers on its project work there; elsewhere and without --auto it is refused', async t => {
  const crew = makeTeam(t), sara = crew.member;
  await withHome(sara.home, async () => {
    const { root } = registeredProject(t), was = process.cwd(), home = process.env.HOME;
    t.after(() => { process.chdir(was); if (home === undefined) delete process.env.HOME; else process.env.HOME = home; });
    process.chdir(root);
    await assert.rejects(peerCli(['access'], { auto: true, home: true }), /Only your home folder itself is allowed this way\. Run it there\./);
    assert.equal((await peerCli(['access'], {})).access, null, 'nothing was saved');
    process.env.HOME = root;
    await assert.rejects(peerCli(['access'], { home: true }), /Use --home with --auto, in your home folder\./);
    await assert.rejects(peerCli(['access'], { manual: true, home: true }), /Use --home with --auto, in your home folder\./);
    const saved = await peerCli(['access'], { auto: true, home: true, rules: 'Never print a key.' });
    assert.deepEqual([saved.access.handling, saved.access.root, saved.access.home, saved.access.rules], ['auto', null, true, 'Never print a key.']);
    assert.equal(saved.lines.at(-1), '  Project: your home folder');
    // --manual takes it back.
    const back = await peerCli(['access'], { manual: true });
    assert.equal(back.access.home, undefined); assert.match(back.lines.at(-1), /^  Project: none yet/);
  });
});

// The owner ran elu access --auto in his project's folder and its sessions still had no project
// to start in. A change made in a project is for that project, as other commands take the
// project they run in, from any folder in it; --project still names another.
test('elu access --auto, --manual or --rules run in a project sets that project; showing it, or a folder outside one, keeps the one set', async t => {
  const crew = makeTeam(t), sara = crew.member;
  await withHome(sara.home, async () => {
    const first = registeredProject(t), second = registeredProject(t), was = process.cwd();
    t.after(() => process.chdir(was));
    // Outside any project it has none, and says what to run where.
    process.chdir(first.parent);
    const none = await peerCli(['access'], { auto: true });
    assert.deepEqual([none.access.handling, none.access.root], ['auto', null]);
    assert.ok(none.lines.includes('  Project: none yet; run elu access --auto in the project'), none.lines.join('\n'));
    process.chdir(first.root);
    const auto = await peerCli(['access'], { auto: true });
    assert.deepEqual([auto.access.handling, auto.access.root], ['auto', first.root]);
    assert.ok(auto.lines.includes(`  Project: ${first.root}`), auto.lines.join('\n'));
    process.chdir(second.root);
    assert.equal((await peerCli(['access'], { rules: 'Only answer questions.' })).access.root, second.root);
    assert.equal((await peerCli(['access'], { manual: true, project: first.root })).access.root, first.root, '--project names another');
    assert.equal((await peerCli(['access'], {})).access.root, first.root, 'showing it changes nothing');
    process.chdir(path.join(second.root, 'src'));
    assert.equal((await peerCli(['access'], { auto: true })).access.root, second.root, 'from a folder inside the project');
    // A repository not opened in ELU yet is set, and the line says to open it.
    const other = project(t); process.chdir(other.root);
    const unopened = await peerCli(['access'], { auto: true });
    assert.equal(unopened.access.root, fs.realpathSync(other.root));
    assert.ok(unopened.lines.includes(`  Project: ${fs.realpathSync(other.root)} (open it in ELU)`), unopened.lines.join('\n'));
    // A linked worktree, as a session's, is not the project; nor is a folder outside one.
    process.chdir(first.root); await peerCli(['access'], { auto: true });
    const linked = path.join(first.parent, 'linked'); git(first.root, ['worktree', 'add', '-q', '-b', 'linked', linked]);
    process.chdir(linked);
    assert.equal((await peerCli(['access'], { manual: true })).access.root, first.root, 'a linked worktree keeps it');
    process.chdir(second.parent);
    assert.equal((await peerCli(['access'], { auto: true })).access.root, first.root, 'a folder outside a project keeps it');
  });
});

test('a sender whose teammate runs an ELU that refuses messages without a shared project is told to have them update', t => {
  const crew = makeTeam(t), ana = crew.founder;
  withHome(ana.home, () => {
    const ctx = { me: loadIdentity(), event: () => {}, kick: () => {}, dial: () => {}, session: () => null };
    const ask = createAsk(ctx, { to: 'sara', text: 'testing if you see this message?', byOwner: true });
    applyTask(ctx, crew.member.identity.key, a2aTask({ id: 'old-1', contextId: ask.threadId, state: TaskState.REJECTED, statusMessage: 'They have not shared a project, so there is nothing of theirs to ask about yet.' }), ask.id);
    assert.equal(getAsk(ask.id).state, 'rejected');
    assert.equal(getAsk(ask.id).reason, '@sara needs to update ELU to get messages: their version takes them only when they share a project.');
    const other = createAsk(ctx, { to: 'sara', text: 'and this?', byOwner: true });
    applyTask(ctx, crew.member.identity.key, a2aTask({ id: 'old-2', contextId: other.threadId, state: TaskState.REJECTED, statusMessage: 'This teammate is not taking requests from you.' }), other.id);
    assert.equal(getAsk(other.id).reason, 'This teammate is not taking requests from you.', 'other refusals are shown as they are');
  });
});

test('a project\'s name and its live status go only to teammates on a team it is shared with', async t => {
  const crew = makeTeam(t), ana = crew.founder.identity, sara = crew.member, bob = withHome(newHome(t), () => createIdentity({ name: 'bob' }));
  await withHome(sara.home, async () => {
    const me = loadIdentity(), second = createTeam(me, 'side');
    redeemCode(createInvite(me, second.id, { hours: 1 }), bob.key, 'bob');
    const app = registeredProject(t), docs = registeredProject(t), old = registeredProject(t);
    shareWith(app.root, { handle: 'app', teams: [crew.teamId] }); shareWith(docs.root, { handle: 'docs', teams: [second.id] });
    const daemon = Object.assign(new PeerDaemon({ conductor: () => {} }), { me, methods: {} });
    const row = handle => ({ repoId: null, handle, taskId: '1', label: `Work in ${handle}`, now: 'ready', files: [`${handle}.txt`] });
    daemon.rows = ['app', 'docs'].map(row);
    // A fake socket for each teammate: what the daemon writes to one collects apart from the other.
    const connect = (who, teamId) => {
      const wire = { out: '' }, socket = Object.assign(new EventEmitter(), { destroyed: false, write: chunk => { wire.out += chunk; return true; }, destroy() { this.destroyed = true; this.emit('close'); } });
      daemon.attach(socket, who.key);
      socket.emit('data', Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', method: 'elu.hello', params: { binding: BINDING, a2aVersion: '1.0', name: who.name, teams: [{ id: teamId, ...head(teamId), ops: [] }], handles: [] } })}\n`));
      assert.equal(daemon.sessions.get(who.key)?.admitted, true, who.name);
      const frames = method => wire.out.split('\n').flatMap(line => { try { const frame = JSON.parse(line); return frame.method === method ? [frame.params] : []; } catch { return []; } });
      return { handles: () => frames('elu.hello')[0].handles, rows: () => frames('elu.status').at(-1).rows.map(told => told.handle) };
    };
    const toAna = connect(ana, crew.teamId), toBob = connect(bob, second.id);
    assert.deepEqual([toAna.handles(), toAna.rows()], [['app'], ['app']]);
    assert.deepEqual([toBob.handles(), toBob.rows()], [['docs'], ['docs']]);
    // Shared with the second team as well, the project's rows go to both.
    shareWith(app.root, { teams: [second.id] }); daemon.announce();
    assert.deepEqual([toAna.rows(), toBob.rows()], [['app'], ['app', 'docs']]);
    // A share saved before teams were kept with it is open to every team of mine.
    const file = peerFile('shares.json');
    fs.writeFileSync(file, JSON.stringify([...JSON.parse(fs.readFileSync(file, 'utf8')), { handle: 'old', root: old.root, repoId: null, status: true, createdAt: new Date(0).toISOString() }]));
    daemon.rows = ['app', 'docs', 'old'].map(row); daemon.announce();
    assert.deepEqual([toAna.rows(), toBob.rows()], [['app', 'old'], ['app', 'docs', 'old']]);
    assert.deepEqual([daemon.hello(ana.key).handles, daemon.hello(bob.key).handles], [['app', 'old'], ['docs', 'app', 'old']]);
    // Someone who is not on my roster gets no names, and a shares file that cannot be read shares none.
    assert.deepEqual(daemon.hello('f'.repeat(64)).handles, []);
    fs.writeFileSync(file, '{'); daemon.announce();
    assert.deepEqual([daemon.hello(ana.key).handles, toAna.rows(), toBob.rows()], [[], [], []]);
  });
});

// A fake socket that collects what the daemon writes, and says frames back to it.
function fakeSocket() {
  const wire = { out: '' }, socket = Object.assign(new EventEmitter(), { destroyed: false, write: chunk => { wire.out += chunk; return true; }, destroy() { this.destroyed = true; this.emit('close'); } });
  return { socket, wire, frames: () => wire.out.split('\n').filter(Boolean).map(line => JSON.parse(line)), say: value => socket.emit('data', Buffer.from(`${JSON.stringify(value)}\n`)) };
}
const NOBODY = { name: '', teams: [], handles: [], plans: true, remote: 1, cards: 1, files: 1, standup: 1, folders: 1, carry: 1, model: 1, lists: 1, edit: 1, reach: 1, clean: 1, notes: 1, check: 1, own: 1, board: 1, whole: 1, shared: 1, startFiles: 1, projects: 1, oversee: 1, started: 1, full: 2 };

test('a hello names only the teams its receiver is on, and a stranger or a removed teammate gets no team and no name', async t => {
  const crew = makeTeam(t), ana = crew.founder.identity, sara = crew.member, bob = withHome(newHome(t), () => createIdentity({ name: 'bob' }));
  await withHome(sara.home, async () => {
    const me = loadIdentity(), second = createTeam(me, 'side');
    redeemCode(createInvite(me, second.id, { hours: 1 }), bob.key, 'bob');
    const daemon = Object.assign(new PeerDaemon({ conductor: () => {} }), { me, methods: {} });
    // Each teammate hears my name and only the team we share, with the ops that admit me there.
    const toAna = daemon.hello(ana.key), toBob = daemon.hello(bob.key);
    assert.deepEqual([toAna.name, toAna.teams.map(row => row.id), toBob.name, toBob.teams.map(row => row.id)], ['sara', [crew.teamId], 'sara', [second.id]]);
    assert.ok(toAna.teams[0].ops.length && toAna.teams[0].ops.every(op => op.teamId === crew.teamId));
    for (const word of [second.id, '"side"', bob.key, '"bob"']) assert.equal(JSON.stringify(toAna).includes(word), false, `ana is told ${word}`);
    for (const word of [crew.teamId, '"core"', ana.key, '"ana"']) assert.equal(JSON.stringify(toBob).includes(word), false, `bob is told ${word}`);
    // A key on none of my teams is told nothing about them, and on the wire gets that hello alone before it is closed.
    assert.deepEqual(daemon.hello('f'.repeat(64)), NOBODY);
    const stranger = fakeSocket();
    daemon.attach(stranger.socket, 'f'.repeat(64));
    stranger.say({ jsonrpc: '2.0', method: 'elu.hello', params: { binding: BINDING, a2aVersion: '1.0', name: 'zed', teams: [], handles: [] } });
    assert.equal(stranger.socket.destroyed, true, 'the stranger is closed');
    assert.deepEqual(stranger.frames(), [{ jsonrpc: '2.0', method: 'elu.hello', params: { binding: BINDING, a2aVersion: '1.0', ...NOBODY } }]);
    // Removed from the one team we shared, bob is told nothing either.
    appendOp(second.id, makeOp(me, second.id, 'remove', { key: bob.key }));
    assert.deepEqual(daemon.hello(bob.key), NOBODY);
  });
});

// A long code as 0.1.3 made it, with its row in the inviter's invites.json (the active home's).
function longInvite(me, teamId) {
  const secret = crypto.randomBytes(32).toString('hex'), expiresAt = Date.now() + 3600 * 1000, file = teamPath(teamId, 'invites.json');
  const rows = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
  fs.writeFileSync(file, JSON.stringify([...rows, { hash: crypto.createHash('sha256').update(secret).digest('hex'), expiresAt, usedBy: null }]));
  return { secret, code: `elu-team:v1:${base32(Buffer.from(canonical({ teamId, inviter: me.key, secret, expiresAt })))}` };
}
// An inviter's daemon with fake sockets: no network, and every connection is one the test speaks for.
function inviterDaemon(me) {
  const topics = [];
  const daemon = Object.assign(new PeerDaemon({ conductor: () => {} }), { me, node: { dial() {}, leave() {}, joinTopic: topic => topics.push(`+${topic}`), leaveTopic: topic => topics.push(`-${topic}`) } });
  daemon.methods = daemon.extensions();
  return { daemon, topics };
}
const hi = { jsonrpc: '2.0', method: 'elu.hello', params: { binding: BINDING, a2aVersion: '1.0', ...NOBODY } };
// One side of an invite exchange: the joiner's half, spoken through a fake socket.
async function startInvite(daemon, key, topic) {
  const joiner = fakeSocket(), joinerNonce = crypto.randomBytes(32).toString('hex');
  daemon.attach(joiner.socket, key); joiner.say(hi);
  joiner.say({ jsonrpc: '2.0', id: 1, method: 'elu.invite.start', params: { topic, nonce: joinerNonce } });
  // A reply, not a request of the inviter's with the same id (it has its own once I am a member there).
  const reply = await until(() => joiner.frames().find(frame => frame.id === 1 && !Object.hasOwn(frame, 'method')), 'the start reply', 5000);
  return { joiner, reply, fields: { topic, joinerNonce, inviterNonce: reply.result?.nonce, inviter: daemon.me.key, joiner: key } };
}

test('a long code from 0.1.3 joins over the wire: the joiner is told no team before elu.join, and gets the whole roster in its reply', async t => {
  const anaHome = newHome(t), liHome = newHome(t), li = withHome(liHome, () => createIdentity({ name: 'li' }));
  const { teamId, ops } = await withHome(anaHome, async () => {
    const me = createIdentity({ name: 'ana' }), made = createTeam(me, 'core'); createTeam(me, 'side');
    const { secret } = longInvite(me, made.id);
    const { daemon } = inviterDaemon(me);
    const joiner = fakeSocket();
    daemon.attach(joiner.socket, li.key);
    assert.deepEqual(joiner.frames()[0].params, { binding: BINDING, a2aVersion: '1.0', ...NOBODY });
    joiner.say(hi);
    joiner.say({ jsonrpc: '2.0', id: 1, method: 'elu.join', params: { teamId: made.id, secret, name: 'li' } });
    const reply = await until(() => joiner.frames().find(frame => frame.id === 1), 'the join reply', 5000);
    await until(() => daemon.sessions.get(li.key)?.admitted, 'the joiner admitted', 5000);
    await new Promise(resolve => setImmediate(resolve));
    joiner.socket.destroy();
    // The other team never went out, before the join or after it.
    assert.equal(joiner.wire.out.includes('"side"'), false);
    return { teamId: made.id, ops: reply.result.ops };
  });
  withHome(liHome, () => {
    assert.deepEqual(merge(teamId, ops).rejected, []);
    assert.deepEqual(team(teamId).members.map(m => m.name), ['ana', 'li']);
  });
});

test('a short code over the wire: the inviter announces its topic, proves itself first, names the team only after the joiner\'s proof, and leaves the topic once its joiner can no longer come back', async t => {
  const anaHome = newHome(t), liHome = newHome(t), li = withHome(liHome, () => createIdentity({ name: 'li' }));
  const { teamId, ops } = await withHome(anaHome, async () => {
    const me = createIdentity({ name: 'ana' }), made = createTeam(me, 'core'); createTeam(me, 'side');
    const code = createInvite(me, made.id, { hours: 1 }), keys = inviteKeys(code);
    const { daemon, topics } = inviterDaemon(me);
    daemon.inviteTopics(); daemon.inviteTopics();
    assert.deepEqual(topics, [`+${keys.topic}`], 'announced once');
    const { joiner, reply, fields } = await startInvite(daemon, li.key, keys.topic);
    assert.ok(checkInviterProof(keys.prover, fields, reply.result.proof), 'the inviter proves it knows the code');
    // Nothing about the team has gone out yet.
    for (const word of [made.id, '"core"', '"side"', '"ana"']) assert.equal(joiner.wire.out.includes(word), false, word);
    joiner.say({ jsonrpc: '2.0', id: 2, method: 'elu.invite.prove', params: { proof: joinerProof(keys.seed, fields), name: 'li' } });
    const proved = await until(() => joiner.frames().find(frame => frame.id === 2), 'the prove reply', 5000);
    assert.equal(proved.result.teamId, made.id); assert.equal(proved.result.inviter, me.key);
    await until(() => daemon.sessions.get(li.key)?.admitted, 'the joiner admitted', 5000);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(topics, [`+${keys.topic}`], 'still announced, in case the reply was lost');
    assert.deepEqual(openInvites([made.id]), []);
    daemon.inviteTopics(Date.now() + RETRY_MS + 1000);
    assert.deepEqual(topics, [`+${keys.topic}`, `-${keys.topic}`], 'the used invite\'s topic is left');
    joiner.socket.destroy();
    assert.equal(joiner.wire.out.includes('"side"'), false);
    return { teamId: made.id, ops: proved.result.ops };
  });
  withHome(liHome, () => {
    assert.deepEqual(merge(teamId, ops).rejected, []);
    assert.deepEqual(team(teamId).members.map(m => m.name), ['ana', 'li']);
  });
});

// The owner's computers pair through his GitHub account (lib/peer/github-pairing.mjs), read at
// start and every 15 minutes. A join reads it again within seconds on both sides, so a second
// computer of his is his on the first one at once, not up to 15 minutes later.
test('a join reads the GitHub pairing again within seconds, on the inviter\'s side and on the joiner\'s', async t => {
  const anaHome = newHome(t), liHome = newHome(t), li = withHome(liHome, () => createIdentity({ name: 'li' }));
  await withHome(anaHome, async () => {
    const me = createIdentity({ name: 'ana' }), made = createTeam(me, 'core');
    const code = createInvite(me, made.id, { hours: 1 }), keys = inviteKeys(code);
    const { daemon } = inviterDaemon(me); let checks = 0;
    daemon.testing.pairSoonMs = 20; daemon.pairing = { check: () => { checks++; } };
    daemon.inviteTopics();
    const { joiner, fields } = await startInvite(daemon, li.key, keys.topic);
    assert.equal(checks, 0, 'nothing before the join');
    joiner.say({ jsonrpc: '2.0', id: 2, method: 'elu.invite.prove', params: { proof: joinerProof(keys.seed, fields), name: 'li' } });
    await until(() => daemon.sessions.get(li.key)?.admitted, 'the joiner admitted', 5000);
    await until(() => checks === 1, 'the inviter reads the pairing again', 5000);
    joiner.socket.destroy();
  });
  await withHome(liHome, async () => {
    const daemon = Object.assign(new PeerDaemon({ conductor: () => {}, testing: { pairSoonMs: 20 } }), { me: li, node: { dial() {}, leave() {} } });
    let checks = 0; daemon.pairing = { check: () => { checks++; } }; daemon.joinCode = async () => ({ id: 'team', name: 'core' });
    await daemon.join('elu-team:any');
    await until(() => checks === 1, 'the joiner reads the pairing again', 5000);
  });
});

test('a short code made in another project of the team names it to whoever joins with it, and an ELU before 0.1.31 is told to update first; one made in the first project names none', async t => {
  peerHome(t);
  const me = createIdentity({ name: 'ana' }), made = createTeam(me, 'core'), other = 'e'.repeat(16);
  const { daemon } = inviterDaemon(me);
  const someone = () => withHome(newHome(t), () => createIdentity({ name: 'x' }).key);
  // old: the joiner's hello is an ELU's before 0.1.31, which has no projects in it.
  const join = async (code, { old = false } = {}) => {
    const keys = inviteKeys(code), key = someone(), joiner = fakeSocket(), joinerNonce = crypto.randomBytes(32).toString('hex');
    const { projects, ...before } = hi.params;
    daemon.attach(joiner.socket, key); joiner.say(old ? { ...hi, params: before } : hi);
    joiner.say({ jsonrpc: '2.0', id: 1, method: 'elu.invite.start', params: { topic: keys.topic, nonce: joinerNonce } });
    const started = await until(() => joiner.frames().find(frame => frame.id === 1 && !Object.hasOwn(frame, 'method')), 'the start reply', 5000);
    const fields = { topic: keys.topic, joinerNonce, inviterNonce: started.result?.nonce, inviter: me.key, joiner: key };
    joiner.say({ jsonrpc: '2.0', id: 2, method: 'elu.invite.prove', params: { proof: joinerProof(keys.seed, fields), name: 'li' } });
    const proved = await until(() => joiner.frames().find(frame => frame.id === 2), 'the prove reply', 5000);
    await new Promise(resolve => setImmediate(resolve)); joiner.socket.destroy();
    return { key, proved };
  };
  const onTeam = key => team(made.id).members.some(member => member.key === key && !member.removed);
  const code = createInvite(me, made.id, { hours: 1, project: other });
  // An ELU before 0.1.31 would take its folder for the team's first project: it is told to
  // update and is not admitted, and the code is still unused.
  const old = await join(code, { old: true });
  assert.match(old.proved.error?.message ?? '', /This invite is for another project of the team. Update ELU, then join again: npx -y @elu-labs\/elu@latest/);
  assert.equal(onTeam(old.key), false); assert.equal(openInvites([made.id]).length, 1);
  // Updated, it joins with the same code, and is told which project.
  const now = await join(code);
  assert.equal(now.proved.result?.project, other); assert.equal(onTeam(now.key), true);
  // A code made in the first project names none, and an older ELU joins with it as before.
  const first = await join(createInvite(me, made.id, { hours: 1 }), { old: true });
  assert.equal(first.proved.result?.teamId, made.id); assert.equal(Object.hasOwn(first.proved.result, 'project'), false); assert.equal(onTeam(first.key), true);
});

// A fake socket that hands what is written over on a later turn, as a real one does: what is not
// out yet when it is destroyed is lost, and end() lets it out first.
function queuedSocket() {
  const wire = { out: '' }, queue = [];
  const socket = Object.assign(new EventEmitter(), { destroyed: false,
    write(chunk) { queue.push(String(chunk)); setImmediate(() => { if (!socket.destroyed && queue.length) wire.out += queue.shift(); }); return true; },
    end() { wire.out += queue.splice(0).join(''); setImmediate(() => socket.destroy()); },
    destroy() { if (this.destroyed) return; this.destroyed = true; queue.length = 0; this.emit('close'); } });
  return { socket, wire, frames: () => wire.out.split('\n').filter(Boolean).map(line => JSON.parse(line)), say: value => socket.emit('data', Buffer.from(`${JSON.stringify(value)}\n`)) };
}
// The joiner's half of a short code, through socket: start, then prove; the prove reply.
async function proveOver(daemon, joiner, key, code, hello = hi) {
  const keys = inviteKeys(code), joinerNonce = crypto.randomBytes(32).toString('hex');
  daemon.attach(joiner.socket, key); joiner.say(hello);
  joiner.say({ jsonrpc: '2.0', id: 1, method: 'elu.invite.start', params: { topic: keys.topic, nonce: joinerNonce } });
  const started = await until(() => joiner.frames().find(frame => frame.id === 1 && !Object.hasOwn(frame, 'method')), 'the start reply', 5000);
  const fields = { topic: keys.topic, joinerNonce, inviterNonce: started.result?.nonce, inviter: daemon.me.key, joiner: key };
  joiner.say({ jsonrpc: '2.0', id: 2, method: 'elu.invite.prove', params: { proof: joinerProof(keys.seed, fields), name: 'li' } });
  return until(() => joiner.frames().find(frame => frame.id === 2), 'the prove reply', 5000);
}

test('an ELU before 0.1.31 refused a code made in another project reads why before the connection ends, not that the teammate went away', async t => {
  peerHome(t);
  const me = createIdentity({ name: 'ana' }), made = createTeam(me, 'core'), { daemon } = inviterDaemon(me);
  const key = withHome(newHome(t), () => createIdentity({ name: 'x' }).key), joiner = queuedSocket(), { projects, ...before } = hi.params;
  const proved = await proveOver(daemon, joiner, key, createInvite(me, made.id, { hours: 1, project: 'e'.repeat(16) }), { ...hi, params: before });
  assert.match(proved.error?.message ?? '', /This invite is for another project of the team. Update ELU, then join again/);
  await until(() => joiner.socket.destroyed, 'the connection ends', 5000);
});

test('someone already on the team who uses a code made in another project of it is told that project, is not admitted again, and the code is used', async t => {
  peerHome(t);
  const me = createIdentity({ name: 'ana' }), made = createTeam(me, 'core'), { daemon } = inviterDaemon(me);
  const sara = withHome(newHome(t), () => createIdentity({ name: 'sara' }).key);
  redeemCode(createInvite(me, made.id, { hours: 1 }), sara, 'sara');
  const code = createInvite(me, made.id, { hours: 1, project: 'e'.repeat(16) }), joiner = fakeSocket();
  const proved = await proveOver(daemon, joiner, sara, code);
  assert.equal(proved.result?.member, true, JSON.stringify(proved)); assert.equal(proved.result.project, 'e'.repeat(16)); assert.equal(proved.result.teamId, made.id);
  assert.equal(team(made.id).members.filter(member => member.key === sara).length, 1);
  assert.deepEqual(openInvites([made.id]), []);
  joiner.socket.destroy();
});

test('a short invite refuses whoever cannot prove the code: a wrong code, a relay, a replay, a proof before the start, elu.join, and too many failures from one key', async t => {
  peerHome(t);
  const me = createIdentity({ name: 'ana' }), made = createTeam(me, 'core');
  const code = createInvite(me, made.id, { hours: 1 }), keys = inviteKeys(code), wrong = inviteKeys('k7qm-x2pd-9fhw');
  const { daemon } = inviterDaemon(me);
  const someone = () => withHome(newHome(t), () => createIdentity({ name: 'x' }).key);
  const refused = async (joiner, id, pattern) => {
    const frame = await until(() => joiner.frames().find(row => row.id === id), `reply ${id}`, 5000);
    assert.match(frame.error?.message ?? '', pattern); await until(() => joiner.socket.destroyed, 'closed', 5000);
  };
  const prove = (joiner, fields, seed) => joiner.say({ jsonrpc: '2.0', id: 2, method: 'elu.invite.prove', params: { proof: joinerProof(seed, fields), name: 'eve' } });
  // Someone who found the topic but has the wrong code: the start is answered, the proof is not.
  const eve = someone(), first = await startInvite(daemon, eve, keys.topic);
  assert.equal(checkInviterProof(wrong.prover, first.fields, first.reply.result.proof), false, 'the inviter proof is no help without the code');
  prove(first.joiner, first.fields, wrong.seed); await refused(first.joiner, 2, /proof did not match/);
  // A relay that passes along a proof the real joiner made for its connection to the relay.
  const kim = someone(), relay = someone(), leg = await startInvite(daemon, relay, keys.topic);
  prove(leg.joiner, { ...leg.fields, inviter: relay, joiner: kim }, keys.seed); await refused(leg.joiner, 2, /proof did not match/);
  // A proof replayed on a new connection: the inviter's nonce is new.
  const dan = someone(), once = await startInvite(daemon, dan, keys.topic);
  const replay = await startInvite(daemon, dan, keys.topic);
  replay.joiner.say({ jsonrpc: '2.0', id: 2, method: 'elu.invite.prove', params: { proof: joinerProof(keys.seed, once.fields), name: 'dan' } }); await refused(replay.joiner, 2, /proof did not match/);
  // A proof with no start, and a short invite's keys sent through elu.join.
  for (const frame of [{ method: 'elu.invite.prove', params: { proof: '0'.repeat(128), name: 'x' } }, { method: 'elu.join', params: { teamId: made.id, secret: keys.verifier, name: 'x' } }]) {
    const joiner = fakeSocket(); daemon.attach(joiner.socket, someone()); joiner.say(hi);
    joiner.say({ jsonrpc: '2.0', id: 9, ...frame });
    await until(() => joiner.socket.destroyed, `${frame.method} closed`, 5000);
  }
  // An unknown or malformed topic is refused and closed, and does not count.
  const bob = someone();
  for (const topic of [wrong.topic, wrong.topic, wrong.topic, wrong.topic, 'nope']) { const { joiner, reply } = await startInvite(daemon, bob, topic); assert.match(reply.error.message, /not valid/); await until(() => joiner.socket.destroyed, 'closed', 5000); }
  assert.equal(daemon.proofFails.has(bob), false);
  // Failed proofs on a known topic do: a key with three gets no more answers, even with the right code.
  for (let i = 0; i < 3; i++) { const next = await startInvite(daemon, bob, keys.topic); prove(next.joiner, next.fields, wrong.seed); await refused(next.joiner, 2, /proof did not match/); }
  const blocked = await startInvite(daemon, bob, keys.topic); assert.match(blocked.reply.error.message, /Too many failed invite attempts/);
  // Failures from many keys lock nobody else out: eleven throwaway keys fail three times each.
  await Promise.all(Array.from({ length: 11 }, async () => {
    const key = someone();
    for (let i = 0; i < 3; i++) { const next = await startInvite(daemon, key, keys.topic); prove(next.joiner, next.fields, wrong.seed); await refused(next.joiner, 2, /proof did not match/); }
  }));
  assert.ok([...daemon.proofFails.values()].reduce((sum, times) => sum + times.length, 0) >= 33);
  // None of it used the invite, and nobody was admitted.
  assert.equal(openInvites([made.id]).length, 1); assert.deepEqual(team(made.id).members.map(m => m.name), ['ana']);
  assert.equal(daemon.sessions.size, 0);
  // The real joiner still gets in.
  const li = someone(), real = await startInvite(daemon, li, keys.topic);
  real.joiner.say({ jsonrpc: '2.0', id: 2, method: 'elu.invite.prove', params: { proof: joinerProof(keys.seed, real.fields), name: 'li' } });
  await until(() => daemon.sessions.get(li)?.admitted, 'li admitted', 5000);
  assert.deepEqual(team(made.id).members.map(m => m.name), ['ana', 'li']);
});

test('a joiner whose reply was lost comes back with the same code and gets the same admit; nobody else can, and not after the retry window', async t => {
  const anaHome = newHome(t), li = withHome(newHome(t), () => createIdentity({ name: 'li' })), kim = withHome(newHome(t), () => createIdentity({ name: 'kim' }));
  await withHome(anaHome, async () => {
    const me = createIdentity({ name: 'ana' }), made = createTeam(me, 'core');
    const code = createInvite(me, made.id, { hours: 1 }), keys = inviteKeys(code);
    const { daemon, topics } = inviterDaemon(me);
    daemon.inviteTopics();
    const exchange = async key => {
      const { joiner, reply, fields } = await startInvite(daemon, key, keys.topic);
      if (reply.error) return { joiner, error: reply.error.message };
      assert.ok(checkInviterProof(keys.prover, fields, reply.result.proof));
      joiner.say({ jsonrpc: '2.0', id: 2, method: 'elu.invite.prove', params: { proof: joinerProof(keys.seed, fields), name: key === li.key ? 'li' : 'kim' } });
      const proved = await until(() => joiner.frames().find(frame => frame.id === 2 && !Object.hasOwn(frame, 'method')), 'the prove reply', 5000);
      return { joiner, result: proved.result, error: proved.error?.message };
    };
    // The first exchange admits li; the connection drops before li reads the reply.
    const first = await exchange(li.key); first.joiner.socket.destroy();
    const admits = () => readLog(made.id).ops.filter(op => op.type === 'admit');
    assert.equal(admits().length, 1);
    // li comes back on a new connection, now as a member here, and gets the same op and the roster.
    const again = await exchange(li.key);
    assert.equal(again.error, undefined); assert.equal(again.result.teamId, made.id);
    assert.deepEqual(again.result.ops.filter(op => op.type === 'admit'), admits()); assert.equal(admits().length, 1);
    again.joiner.socket.destroy();
    // With no invite open, a stranger is closed at the hello.
    const stranger = fakeSocket(); daemon.attach(stranger.socket, kim.key); stranger.say(hi);
    await until(() => stranger.socket.destroyed, 'a stranger closed', 5000);
    // With another invite open, someone else with the used code is told so, and that is not a failed proof.
    const next = inviteKeys(createInvite(me, made.id, { hours: 1 }));
    const other = await exchange(kim.key);
    assert.match(other.error, /already used/); assert.equal(daemon.proofFails.has(kim.key), false);
    assert.deepEqual(topics, [`+${keys.topic}`], 'still announced for the retry window');
    // After the window the topic is left and li's start finds nothing.
    const file = teamPath(made.id, 'invites.json'), rows = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify(rows.map(row => row.usedBy ? { ...row, usedAt: new Date(Date.now() - RETRY_MS - 1000).toISOString() } : row)));
    daemon.inviteTopics(); assert.deepEqual(topics, [`+${keys.topic}`, `+${next.topic}`, `-${keys.topic}`]);
    const late = await exchange(li.key); assert.match(late.error, /not valid/); late.joiner.socket.destroy();
  });
});

test('a code is a plain invite to the team, whatever an older caller asked: the join is offered nothing and nothing is marked', async t => {
  const anaHome = newHome(t), li = withHome(newHome(t), () => createIdentity({ name: 'li' }));
  await withHome(anaHome, async () => {
    const me = createIdentity({ name: 'ana' }), made = createTeam(me, 'core');
    savePeerSettings({ box: 'ana-laptop' });
    const { daemon } = inviterDaemon(me);
    const exchange = async keys => {
      const { joiner, reply, fields } = await startInvite(daemon, li.key, keys.topic);
      joiner.say({ jsonrpc: '2.0', id: 2, method: 'elu.invite.prove', params: { proof: joinerProof(keys.seed, fields), name: 'li' } });
      const proved = await until(() => joiner.frames().find(frame => frame.id === 2 && !Object.hasOwn(frame, 'method')), 'the prove reply', 5000);
      joiner.socket.destroy(); void reply;
      return { result: proved.result, error: proved.error?.message };
    };
    // mine: true, as an ELU up to 0.1.33 passed it for another computer of the owner's, asks for nothing now.
    const first = await exchange(inviteKeys(createInvite(me, made.id, { hours: 1, mine: true })));
    assert.equal(first.error, undefined); assert.equal('mineOffer' in first.result, false); assert.equal('mine' in first.result, false);
    assert.equal(fs.existsSync(peerFile('mine.json')), false, 'nothing is marked');
  });
});

test('an expired short invite is no longer announced, and its topic is left', async t => {
  peerHome(t);
  const me = createIdentity({ name: 'ana' }), made = createTeam(me, 'core'), keys = inviteKeys(createInvite(me, made.id, { hours: 1 }));
  const { daemon, topics } = inviterDaemon(me);
  daemon.inviteTopics(); daemon.inviteTopics(Date.now() + 2 * 3600 * 1000);
  assert.deepEqual(topics, [`+${keys.topic}`, `-${keys.topic}`]);
});

test('a team ask goes to every teammate as one thread; the first to take it answers and the other copies are withdrawn', t => {
  const crew = makeTeam(t), ana = crew.founder.identity, sara = crew.member.identity, li = withHome(newHome(t), () => createIdentity({ name: 'li' }));
  withHome(crew.founder.home, () => {
    redeemCode(createInvite(ana, crew.teamId, { hours: 1 }), li.key, 'li');
    const events = [], ctx = { me: loadIdentity(), session: () => null, dial: () => {}, event: text => events.push(text), kick: () => {} };
    const sent = teamAsk(ctx, { text: 'Where does the parser trim a coupon code?' });
    assert.deepEqual(sent.map(ask => ask.to).sort(), [sara.key, li.key].sort());
    assert.equal(new Set(sent.map(ask => ask.group)).size, 1); assert.equal(new Set(sent.map(ask => ask.threadId)).size, 1);
    assert.deepEqual(events, ['ask to the team (2)'], 'one event, not one per teammate');
    const team = () => peer.peerItems().filter(item => item.kind !== 'incoming');
    assert.deepEqual(team().map(item => [item.kind, item.name, item.team, item.state]), [['asked', 'team', true, 'pending']], 'one thread for the team');
    const [toSara, toLi] = [sara, li].map(member => sent.find(ask => ask.to === member.key));
    const reply = (state, id) => a2aTask({ id, contextId: toSara.threadId, state });
    applyTask(ctx, sara.key, reply(TaskState.SUBMITTED, 'task-sara'), toSara.id); applyTask(ctx, li.key, reply(TaskState.SUBMITTED, 'task-li'), toLi.id);
    assert.deepEqual(team().map(item => [item.kind, item.state]), [['asked', 'submitted']]);
    // Sara's agent starts on it: she took it, and Li's copy is withdrawn with a cancel to send.
    applyTask(ctx, sara.key, reply(TaskState.WORKING, 'task-sara'));
    assert.equal(getAsk(toSara.id).state, 'working');
    assert.deepEqual((({ state, cancel, dismissed, reason }) => ({ state, cancel, dismissed, reason }))(getAsk(toLi.id)), { state: 'canceled', cancel: true, dismissed: true, reason: '@sara took it.' });
    assert.ok(events.includes('@sara took the team ask'));
    assert.deepEqual(team().map(item => [item.kind, item.name, item.peer]), [['asked', 'sara', sara.key]], 'now the thread is Sara\'s');
    applyTask(ctx, li.key, reply(TaskState.WORKING, 'task-li'));
    assert.equal(getAsk(toLi.id).state, 'canceled', 'a late start on a withdrawn copy changes nothing');
    // Nobody takes a second one: dismissing it withdraws every copy.
    const second = teamAsk(ctx, { text: 'Which schema version?' });
    dismissTeam(ctx, second[0].group);
    assert.ok(second.every(ask => getAsk(ask.id).dismissed && getAsk(ask.id).state === 'canceled'));
    assert.ok(!peer.peerItems().some(item => item.id === `team:${second[0].group}`));
    // All copies refused: one rejected thread with a reason.
    const third = teamAsk(ctx, { text: 'Who owns the deploy?' });
    for (const ask of third) applyTask(ctx, ask.to, a2aTask({ id: `r-${ask.to.slice(0, 6)}`, contextId: ask.threadId, state: TaskState.REJECTED, statusMessage: 'No project is shared.' }), ask.id);
    assert.deepEqual(peer.peerItems().filter(item => item.id === `team:${third[0].group}`).map(item => [item.kind, item.text]), [['rejected', 'No project is shared.']]);
    const before = allAsks().length;
    assert.throws(() => teamAsk(ctx, { text: 'token ghp_' + 'a'.repeat(36) }), /possible secret/);
    assert.equal(allAsks().length, before, 'a secret saves no copy');
  });
  withHome(newHome(t), () => { const me = createIdentity({ name: 'solo' }); assert.throws(() => teamAsk({ me, session: () => null, dial: () => {}, event: () => {} }, { text: 'hi' }), /No teammates yet/); });
});

test('a teammate sees a team ask as asking the team', t => {
  const crew = makeTeam(t), ana = crew.founder.identity;
  withHome(crew.member.home, () => {
    const { root } = registeredProject(t); share(root, { handle: 'app' });
    const methods = intakeMethods({ me: loadIdentity(), kick: () => {}, event: () => {} });
    methods.SendMessage({ message: message({ text: 'Where is it?', contextId: 'thread-t', messageId: 'm-t', ext: { kind: 'ask', project: null, hop: 1, team: true, from: { key: ana.key, name: 'ana' } } }) }, { key: ana.key });
    methods.SendMessage({ message: message({ text: 'And you?', contextId: 'thread-u', messageId: 'm-u', ext: { kind: 'ask', project: null, hop: 1, from: { key: ana.key, name: 'ana' } } }) }, { key: ana.key });
    const incoming = peer.peerItems().filter(item => item.kind === 'incoming');
    assert.deepEqual(incoming.map(item => [item.text, item.team === true]).sort(), [['And you?', false], ['Where is it?', true]]);
  });
});

test('an ask sent in a team goes to that team, and one sent in a channel to the others in that channel', t => {
  const crew = makeTeam(t), ana = crew.founder.identity, sara = crew.member.identity;
  const [li, mo] = ['li', 'mo'].map(name => withHome(newHome(t), () => createIdentity({ name })));
  withHome(crew.founder.home, () => {
    const join = (teamId, who) => redeemCode(createInvite(ana, teamId, { hours: 1 }), who.key, who.name);
    const core = crew.teamId, side = createTeam(ana, 'side').id; join(core, li); join(side, mo);
    const events = [], ctx = { me: loadIdentity(), session: () => null, dial: () => {}, event: text => events.push(text), kick: () => {} };
    const to = sent => sent.map(ask => ask.to).sort(), keys = (...who) => who.map(member => member.key).sort();
    // No team: every teammate on every team of mine, and no room.
    const all = teamAsk(ctx, { text: 'Who is around?' });
    assert.deepEqual(to(all), keys(sara, li, mo)); assert.ok(all.every(ask => !('room' in getAsk(ask.id))));
    // A team: everyone else on it. That is #general, a room with no channel.
    const general = teamAsk(ctx, { text: 'Where is the schema?', team: core });
    assert.deepEqual(to(general), keys(sara, li));
    for (const ask of general) assert.deepEqual(getAsk(ask.id).room, { team: core, channel: null });
    assert.equal(new Set(general.map(ask => ask.group)).size, 1); assert.equal(new Set(general.map(ask => ask.threadId)).size, 1);
    assert.deepEqual(to(teamAsk(ctx, { text: 'And on this one?', team: side })), keys(mo));
    // A channel: only the others in it.
    const design = setChannel(ana, core, { name: 'design', members: [ana.key, li.key] }).id;
    const [font, ...more] = teamAsk(ctx, { text: 'Which font?', team: core, channel: design });
    assert.equal(font.to, li.key); assert.deepEqual(more, []); assert.deepEqual(getAsk(font.id).room, { team: core, channel: design });
    assert.deepEqual(events, ['ask to the team (3)', 'ask to #general (2)', 'ask to #general (1)', 'ask to #design (1)']);
    // The thread says where it was asked, while it waits and once a teammate takes it.
    const threads = () => Object.fromEntries(peer.peerItems().map(item => [item.text, [item.id.split(':')[0], item.name, item.room ?? null]]));
    assert.deepEqual(threads(), { 'Who is around?': ['team', 'team', null], 'Where is the schema?': ['team', 'team', { team: core, channel: null }], 'And on this one?': ['team', 'team', { team: side, channel: null }], 'Which font?': ['team', 'team', { team: core, channel: design }] });
    applyTask(ctx, li.key, a2aTask({ id: 'task-li', contextId: font.threadId, state: TaskState.WORKING }), font.id);
    assert.deepEqual(threads()['Which font?'], ['asked', 'li', { team: core, channel: design }]);
    // Refusals save no copy and say nothing in the ticker.
    const before = allAsks().length, said = events.length;
    assert.throws(() => teamAsk(ctx, { text: 'x', team: 'f'.repeat(64) }), /You are not on that team\./);
    assert.throws(() => teamAsk(ctx, { text: 'x', team: core, channel: 'f'.repeat(16) }), /You are not in that channel\./);
    assert.throws(() => teamAsk(ctx, { text: 'x', channel: design }), /Name the team that channel is on\./, 'a channel with no team never becomes an ask to everyone');
    assert.throws(() => teamAsk(ctx, { text: 'x', team: side, channel: design }), /You are not in that channel\./, 'a channel belongs to its own team');
    appendOp(core, makeOp(sara, core, 'channel', { id: 'ab'.repeat(8), name: 'ops', members: [sara.key, li.key] }));
    assert.throws(() => teamAsk(ctx, { text: 'x', team: core, channel: 'ab'.repeat(8) }), /You are not in that channel\./);
    const solo = setChannel(ana, core, { name: 'solo', members: [ana.key] }).id;
    assert.throws(() => teamAsk(ctx, { text: 'x', team: core, channel: solo }), /No one else is in #solo\./);
    assert.throws(() => teamAsk(ctx, { text: `token ghp_${'a'.repeat(36)}`, team: core, channel: design }), /possible secret/);
    // Li is removed from the team, and so from the channel: nobody is left to ask there.
    appendOp(core, makeOp(ana, core, 'remove', { key: li.key }));
    assert.throws(() => teamAsk(ctx, { text: 'x', team: core, channel: design }), /No one else is in #design\./);
    assert.equal(allAsks().length, before); assert.equal(events.length, said);
    assert.deepEqual(to(teamAsk(ctx, { text: 'Still here?', team: core })), keys(sara));
  });
  // Someone removed from a team no longer asks in it.
  const removal = withHome(crew.founder.home, () => appendOp(crew.teamId, makeOp(ana, crew.teamId, 'remove', { key: sara.key })).op);
  withHome(crew.member.home, () => {
    const ctx = { me: loadIdentity(), session: () => null, dial: () => {}, event: () => {}, kick: () => {} };
    assert.equal(teamAsk(ctx, { text: 'Am I on it?', team: crew.teamId }).length, 1);
    appendOp(crew.teamId, removal);
    assert.throws(() => teamAsk(ctx, { text: 'x', team: crew.teamId }), /You are not on that team\./);
  });
});

test('the wire says which room an ask was sent in, beside team, and names none for a plain ask', async t => {
  const crew = makeTeam(t), ana = crew.founder.identity, sara = crew.member.identity;
  await withHome(crew.founder.home, async () => {
    const sent = [], session = { request: async (method, params) => { sent.push(params); return { task: a2aTask({ id: `t-${sent.length}`, contextId: params.message.contextId }) }; } };
    const ctx = { me: loadIdentity(), session: () => session, dial: () => {}, event: () => {}, kick: () => {} };
    const design = setChannel(ana, crew.teamId, { name: 'design', members: [ana.key, sara.key] }).id, room = { team: crew.teamId, channel: design };
    teamAsk(ctx, { text: 'To every team.' }); teamAsk(ctx, { text: 'In general.', team: crew.teamId }); teamAsk(ctx, { text: 'In design.', team: crew.teamId, channel: design });
    // createAsk saves the room it is given, for one teammate too.
    const direct = createAsk(ctx, { to: 'sara', text: 'To you, in design.', room }), plain = createAsk(ctx, { to: 'sara', text: 'Only you.' });
    assert.deepEqual(getAsk(direct.id).room, room); assert.equal('room' in getAsk(plain.id), false);
    await until(() => sent.length === 5, 'all delivered', 5000);
    const base = { kind: 'ask', project: null, hop: 1, from: { key: ana.key, name: 'ana' } };
    assert.deepEqual(Object.fromEntries(sent.map(params => [params.message.parts[0].text, peerExt(params.message)])), {
      'To every team.': { ...base, team: true },
      'In general.': { ...base, team: true, room: { team: crew.teamId, channel: null } },
      'In design.': { ...base, team: true, room },
      'To you, in design.': { ...base, room },
      'Only you.': base,
    });
  });
});

test('the peer extension takes a room of a team and a channel, drops unknown fields, and refuses a malformed room', () => {
  const core = 'a'.repeat(64), design = 'b'.repeat(16), from = { key: 'c'.repeat(64), name: 'ana' }, base = { kind: 'ask', project: null, hop: 1, from };
  const ext = extra => peerExt(message({ text: 'x', ext: { kind: 'ask', from, ...extra } }));
  assert.deepEqual(ext({ team: true, room: { team: core, channel: design } }), { ...base, team: true, room: { team: core, channel: design } });
  assert.deepEqual(ext({ room: { team: core, channel: null } }), { ...base, room: { team: core, channel: null } });
  assert.deepEqual(ext({ room: { team: core } }), { ...base, room: { team: core, channel: null } }, 'no channel is #general');
  assert.deepEqual(ext({ room: { team: core, channel: design, topic: 'x' }, colour: 'red' }), { ...base, room: { team: core, channel: design } }, 'unknown fields are dropped');
  assert.deepEqual(ext({}), base); assert.deepEqual(ext({ room: null }), base);
  for (const room of [{}, { channel: design }, { team: core.slice(1) }, { team: core.toUpperCase() }, { team: 7 }, { team: [core], channel: design },
    { team: core, channel: design.slice(1) }, { team: core, channel: `${design}b` }, { team: core, channel: design.toUpperCase() }, { team: core, channel: '' }, { team: core, channel: 7 }, { team: core, channel: core }])
    assert.throws(() => ext({ room }), /Peer metadata room must name a team and a channel\./, JSON.stringify(room));
  for (const room of ['general', 7, true, [core, design]]) assert.throws(() => ext({ room }), /Peer metadata room must be an object\./, JSON.stringify(room));
});

test('an incoming ask keeps its room only when both sides are really in it', t => {
  const crew = makeTeam(t), ana = crew.founder.identity, sara = crew.member.identity;
  withHome(crew.member.home, () => {
    const { root } = registeredProject(t); share(root, { handle: 'app' });
    savePeerSettings({ caps: { peerRunsPerDay: 100, peerUsdPerDay: 100, teamUsdPerDay: 100 } });
    const core = crew.teamId, both = setChannel(sara, core, { name: 'design', members: [sara.key, ana.key] }).id, mine = setChannel(sara, core, { name: 'notes', members: [sara.key] }).id;
    const theirs = appendOp(core, makeOp(ana, core, 'channel', { id: 'ab'.repeat(8), name: 'leads', members: [ana.key] })).op.body.id;
    assert.deepEqual(team(core).channels.map(row => row.id), [both, mine, theirs]);
    const methods = intakeMethods({ me: loadIdentity(), kick: () => {}, event: () => {} });
    let n = 0;
    const got = ext => { const id = `m-${++n}`; return getRecord(methods.SendMessage({ message: message({ text: `Ask ${n}`, contextId: `thread-${id}`, messageId: id, ext: { kind: 'ask', project: null, hop: 1, team: true, from: { key: ana.key, name: 'ana' }, ...ext } }) }, { key: ana.key }).id); };
    const general = got({ room: { team: core, channel: null } }), design = got({ room: { team: core, channel: both } });
    assert.deepEqual(general.room, { team: core, channel: null }); assert.deepEqual(design.room, { team: core, channel: both });
    // Anything else is shown as a plain team ask.
    const unreal = { 'no room': {}, 'a team we do not share': { room: { team: 'f'.repeat(64), channel: null } }, 'that team with a channel of ours': { room: { team: 'f'.repeat(64), channel: both } },
      'no such channel': { room: { team: core, channel: 'cd'.repeat(8) } }, 'a channel the sender is not in': { room: { team: core, channel: mine } }, 'a channel I am not in': { room: { team: core, channel: theirs } } };
    for (const [label, ext] of Object.entries(unreal)) {
      const record = got(ext);
      assert.equal('room' in record, false, label); assert.equal(record.team, true, label); assert.equal(record.task.status.state, TaskState.SUBMITTED, label);
    }
    const incoming = peer.peerItems().filter(item => item.kind === 'incoming');
    assert.equal(incoming.length, 8); assert.ok(incoming.every(item => item.team === true));
    assert.deepEqual(Object.fromEntries(incoming.filter(item => item.room).map(item => [item.text, item.room])), { 'Ask 1': { team: core, channel: null }, 'Ask 2': { team: core, channel: both } });
    // The room stays with the thread once it is taken.
    acceptIncoming({ me: loadIdentity(), kick: () => {}, event: () => {} }, design.task.id, { how: 'answer' });
    assert.deepEqual(peer.peerItems().find(item => item.id === `answering:${design.task.id}`).room, { team: core, channel: both });
  });
});

test('a question for a teammate\'s bot keeps the bot\'s name on the ask, on the wire and on its thread, and only a question to one teammate names one', async t => {
  const crew = makeTeam(t), ana = crew.founder.identity, sara = crew.member.identity;
  await withHome(crew.founder.home, async () => {
    const sent = [], session = { request: async (method, params) => { sent.push(params); return { task: a2aTask({ id: `t-${sent.length}`, contextId: params.message.contextId }) }; } };
    const ctx = { me: loadIdentity(), session: () => session, dial: () => {}, event: () => {}, kick: () => {} };
    const forBot = createAsk(ctx, { to: 'sara', text: 'Review my diff.', bot: 'reviewer' }), plain = createAsk(ctx, { to: 'sara', text: 'Only you.' });
    assert.equal(getAsk(forBot.id).bot, 'reviewer'); assert.equal('bot' in getAsk(plain.id), false, 'a plain ask is saved as before');
    // A team ask never names a bot, whatever it is handed.
    const toTeam = teamAsk(ctx, { text: 'Anyone?', bot: 'reviewer' });
    assert.ok(toTeam.every(ask => !('bot' in getAsk(ask.id))));
    await until(() => sent.length === 3, 'all delivered', 5000);
    const base = { kind: 'ask', project: null, hop: 1, from: { key: ana.key, name: 'ana' } };
    assert.deepEqual(Object.fromEntries(sent.map(params => [params.message.parts[0].text, peerExt(params.message)])), { 'Review my diff.': { ...base, bot: 'reviewer' }, 'Only you.': base, 'Anyone?': { ...base, team: true } });
    // The thread says which bot was asked while it waits, once it is answered, and when it is refused.
    const thread = ask => { const item = peer.peerItems().find(row => row.threadId === ask.threadId); return [item.kind, item.bot, 'bot' in item]; };
    assert.deepEqual(thread(forBot), ['asked', 'reviewer', true]); assert.deepEqual(thread(plain), ['asked', undefined, false]); assert.deepEqual(thread(toTeam[0]), ['asked', undefined, false]);
    applyTask(ctx, sara.key, a2aTask({ id: getAsk(forBot.id).taskId, contextId: forBot.threadId, state: TaskState.COMPLETED, artifacts: [{ artifactId: 'a-1', name: 'Answer', parts: [{ text: 'Safe to merge.' }] }] }));
    assert.deepEqual(thread(forBot), ['answer', 'reviewer', true]);
    const refused = createAsk(ctx, { to: 'sara', text: 'And this one?', bot: 'private' });
    await until(() => getAsk(refused.id).taskId, 'the second one delivered', 5000);
    applyTask(ctx, sara.key, a2aTask({ id: getAsk(refused.id).taskId, contextId: refused.threadId, state: TaskState.REJECTED, statusMessage: 'That bot is not shared with teammates.' }));
    assert.deepEqual(thread(refused), ['rejected', 'private', true]);
    assert.equal(peer.peerItems().find(row => row.threadId === refused.threadId).text, 'That bot is not shared with teammates.');
    // Refusals save nothing: a name that is not a bot name, and a bot on anything but a question to one teammate.
    const count = allAsks().length;
    for (const bot of ['', 'Reviewer', '@reviewer', 'a b', `a${'1'.repeat(30)}`, 7, ['reviewer']])
      assert.throws(() => createAsk(ctx, { to: 'sara', text: 'x', bot }), /A bot name is 1 to 30 lowercase letters, digits or -, starting with a letter\./, JSON.stringify(bot));
    for (const extra of [{ kind: 'handoff' }, { kind: 'review' }, { group: '11111111-1111-4111-8111-111111111111' }])
      assert.throws(() => createAsk(ctx, { to: 'sara', text: 'x', bot: 'reviewer', ...extra }), /Only a question to one teammate can name a bot\./, JSON.stringify(extra));
    assert.equal(allAsks().length, count);
    // The ask command carries the bot; a handoff refuses one and a team question drops it.
    const daemon = Object.assign(new PeerDaemon(), { me: ctx.me, ctx });
    assert.equal(getAsk((await daemon.command({ type: 'ask', to: 'sara', text: 'And the tests?', bot: 'reviewer' })).askId).bot, 'reviewer');
    assert.equal('bot' in getAsk((await daemon.command({ type: 'ask', to: 'sara', text: 'Just you.' })).askId), false);
    // The owner's own message is never refused for looking like it holds a key: a long file path
    // reads as one, and so does a real key the owner chose to send.
    const pathLike = 'See Support/CleanShot/media/media_8Qw4Rt2LmZ/CleanShot and compare.', keyLike = `Use ghp_${'a1B2'.repeat(9)} to push.`;
    for (const text of [pathLike, keyLike]) assert.equal(getAsk((await daemon.command({ type: 'ask', to: 'sara', text })).askId).text, text);
    assert.equal((await daemon.command({ type: 'teamAsk', text: keyLike })).askIds.length > 0, true);
    await assert.rejects(daemon.command({ type: 'handoff', to: 'sara', text: 'Take this over.', bot: 'reviewer' }), /Only a question to one teammate can name a bot\./);
    await assert.rejects(daemon.command({ type: 'ask', to: 'sara', text: 'x', bot: 'Not A Bot' }), /A bot name is 1 to 30 lowercase letters/);
    const { askIds } = await daemon.command({ type: 'teamAsk', text: 'Anyone else?', bot: 'reviewer' });
    assert.equal(askIds.length, 1); assert.ok(askIds.every(id => !('bot' in getAsk(id))));
  });
});

test('a question for a bot is taken only when that bot is shared, waits for the owner like any other, and is queued for that bot', t => {
  const crew = makeTeam(t), ana = crew.founder.identity, sara = crew.member;
  withHome(sara.home, () => {
    const { root } = registeredProject(t); share(root, { handle: 'app' });
    savePeerSettings({ caps: { peerRunsPerDay: 100, peerUsdPerDay: 100, teamUsdPerDay: 100 } });
    saveBot({ name: 'reviewer', instructions: 'Review the diff.', shared: true }); saveBot({ name: 'private', instructions: 'Only for me.' });
    const ctx = { me: loadIdentity(), kick: () => {}, event: () => {}, push: () => {} }, methods = intakeMethods(ctx);
    let n = 0;
    const send = (ext = {}) => { const id = `m-${++n}`; return methods.SendMessage({ message: message({ text: `Ask ${n}`, contextId: `thread-${id}`, messageId: id, ext: { kind: 'ask', project: null, hop: 1, from: { key: ana.key, name: 'ana' }, ...ext } }) }, { key: ana.key }); };
    const reason = task => task.status.message.parts[0].text, origin = task => pendingRequests(root).find(row => row.origin?.a2aTaskId === task.id).origin;
    const forBot = send({ bot: 'reviewer' }), plain = send();
    assert.equal(forBot.status.state, TaskState.SUBMITTED); assert.equal(getRecord(forBot.id).bot, 'reviewer'); assert.equal(getRecord(forBot.id).waiting, true);
    assert.equal('bot' in getRecord(plain.id), false, 'a plain ask is recorded as before');
    assert.deepEqual(pendingRequests(root), [], 'nothing is queued until the owner accepts');
    // A bot that is kept private and a name that is no bot at all are refused the same way, and the record keeps neither the name nor the text.
    for (const bot of ['private', 'nobody']) {
      const task = send({ bot }), record = getRecord(task.id);
      assert.equal(task.status.state, TaskState.REJECTED, bot); assert.equal(reason(task), 'That bot is not shared with teammates.', bot);
      assert.equal('bot' in record, false, bot); assert.equal(record.text, '', bot); assert.equal(record.waiting, false, bot);
    }
    // A team question, a review or a handoff that names a bot is refused before anything is written.
    const written = records(sara.home).length;
    for (const ext of [{ team: true }, { kind: 'review' }, { kind: 'handoff' }]) assert.throws(() => send({ bot: 'reviewer', ...ext }), /Only a question to one teammate can name a bot\./, JSON.stringify(ext));
    assert.equal(records(sara.home).length, written);
    // The owner sees which bot each waiting question is for.
    const waiting = () => Object.fromEntries(peer.peerItems().filter(item => item.kind === 'incoming').map(item => [item.text, 'bot' in item ? item.bot : null]));
    assert.deepEqual(waiting(), { 'Ask 1': 'reviewer', 'Ask 2': null });
    // Accepted, the request names the bot that answers it; a plain ask's request is what it was before bots.
    acceptIncoming(ctx, forBot.id, { how: 'answer' }); acceptIncoming(ctx, plain.id, { how: 'answer' });
    assert.deepEqual(origin(forBot), { kind: 'ask', peer: ana.key, name: 'ana', a2aTaskId: forBot.id, threadId: 'thread-m-1', hop: 1, bot: 'reviewer', teams: [crew.teamId] });
    assert.deepEqual(origin(plain), { kind: 'ask', peer: ana.key, name: 'ana', a2aTaskId: plain.id, threadId: 'thread-m-2', hop: 1, teams: [crew.teamId] }, 'the teams of the project, whose rules the run is told');
    assert.equal(pendingRequests(root).every(row => row.readOnly === true && row.state === 'queued'), true);
    const mine = task => { const item = peer.peerItems().find(row => row.taskId === task.id); return [item.kind, 'bot' in item ? item.bot : null]; };
    assert.deepEqual(mine(forBot), ['answering', 'reviewer']); assert.deepEqual(mine(plain), ['answering', null]);
    // The reply stays with the bot's thread.
    fs.mkdirSync(peerFile('outbox'), { recursive: true });
    for (const task of [forBot, plain]) { const { requestId } = getRecord(task.id); fs.writeFileSync(peerFile('outbox', `${requestId}.json`), JSON.stringify({ requestId, root, origin: origin(task), taskId: '1', outcome: 'done', text: 'Safe to merge.', costUsd: 0, finishedAt: new Date().toISOString(), error: null })); }
    processOutbox(ctx);
    assert.deepEqual(mine(forBot), ['replied', 'reviewer']); assert.deepEqual(mine(plain), ['replied', null]);
    // A question the owner works on themselves is their own session: its request names no bot.
    const worked = send({ bot: 'reviewer' }); acceptIncoming(ctx, worked.id, { how: 'work', permissions: 'ask' });
    assert.deepEqual(origin(worked), { kind: 'handoff', peer: ana.key, name: 'ana', a2aTaskId: worked.id, threadId: worked.contextId, hop: 1, teams: [crew.teamId] });
    // A bot taken back, and a bots file that cannot be read, share nothing from then on.
    const declined = () => { const task = send({ bot: 'reviewer' }); return [task.status.state, reason(task)]; };
    saveBot({ name: 'reviewer', instructions: 'Review the diff.' });
    assert.deepEqual(declined(), [TaskState.REJECTED, 'That bot is not shared with teammates.']);
    saveBot({ name: 'reviewer', instructions: 'Review the diff.', shared: true });
    assert.equal(send({ bot: 'reviewer' }).status.state, TaskState.SUBMITTED, 'shared again, it is taken again');
    // Intake takes exactly the bots teammates are told about: one on a vendor that cannot answer teammates is in neither.
    const vendor = botVendors().find(name => !canShare(name)); assert.ok(vendor, 'a vendor that cannot answer teammates');
    fs.writeFileSync(botsFile(), JSON.stringify({ version: 1, bots: [{ name: 'reviewer', vendor, instructions: 'Review the diff.', shared: true }] }));
    assert.deepEqual(thisMachine().bots, []); assert.deepEqual(declined(), [TaskState.REJECTED, 'That bot is not shared with teammates.']);
    fs.writeFileSync(botsFile(), '{');
    assert.deepEqual(declined(), [TaskState.REJECTED, 'That bot is not shared with teammates.']);
    assert.equal(send().status.state, TaskState.SUBMITTED, 'a plain ask still arrives');
  });
});

test('a later question in a thread continues the run that answered before only when the same bot, or the owner\'s agent both times, answers it', t => {
  const crew = makeTeam(t), ana = crew.founder.identity, sara = crew.member;
  withHome(sara.home, () => {
    const { root } = registeredProject(t); share(root, { handle: 'app' });
    savePeerSettings({ caps: { peerRunsPerDay: 100, peerUsdPerDay: 100, teamUsdPerDay: 100, threadMessages: 100, threadUsd: 100 } });
    for (const name of ['reviewer', 'docs']) saveBot({ name, instructions: 'Answer.', shared: true });
    const ctx = { me: loadIdentity(), kick: () => {}, event: () => {}, push: () => {} }, methods = intakeMethods(ctx);
    fs.mkdirSync(peerFile('outbox'), { recursive: true });
    let n = 0;
    // One question in the thread: sent, accepted, and answered by local task ran. Returns the task its run continued.
    const turn = (bot, ran) => {
      const id = `m-${++n}`, task = methods.SendMessage({ message: message({ text: `Ask ${n}`, contextId: 'thread-c', messageId: id, ext: { kind: 'ask', project: null, hop: 1, from: { key: ana.key, name: 'ana' }, ...(bot ? { bot } : {}) } }) }, { key: ana.key });
      acceptIncoming(ctx, task.id, { how: 'answer' });
      const row = pendingRequests(root).find(request => request.origin?.a2aTaskId === task.id);
      fs.writeFileSync(peerFile('outbox', `${row.id}.json`), JSON.stringify({ requestId: row.id, root, origin: row.origin, taskId: ran, outcome: 'done', text: 'Done.', costUsd: 0, finishedAt: new Date().toISOString(), error: null }));
      processOutbox(ctx); assert.equal(getRecord(task.id).localTaskId, ran);
      return row.continuationTaskId;
    };
    assert.equal(turn('reviewer', '11'), null, 'the first question starts a run');
    assert.equal(turn(null, '12'), null, 'the owner\'s agent does not continue the bot\'s run');
    assert.equal(turn('reviewer', '11'), '11', 'the bot continues its own');
    assert.equal(turn(null, '12'), '12', 'and the owner\'s agent its own');
    assert.equal(turn('docs', '13'), null, 'another bot starts its own');
    assert.equal(turn('docs', '13'), '13');
  });
});

test('teamAsk and channelSet are peer commands, and peer status lists the channels this machine is in', t => {
  const crew = makeTeam(t), ana = crew.founder.identity, sara = crew.member.identity;
  withHome(crew.founder.home, () => {
    const saved = id => { const { at, ...command } = JSON.parse(fs.readFileSync(peerFile('commands', `${id}.json`), 'utf8')); assert.ok(Date.parse(at) <= Date.now()); return command; };
    const commands = [{ type: 'teamAsk', text: 'x' }, { type: 'channelSet', team: 'a'.repeat(64), name: 'design', members: [] }];
    for (const command of commands) { const { id } = peer.sendPeerCommand(command); assert.match(id, /^\d+-[0-9a-f-]{36}$/); assert.deepEqual(saved(id), command); }
    for (const bad of [{ type: 'channelDelete' }, { type: 'teamask' }, { type: 'nope' }, {}, null, 'teamAsk']) assert.throws(() => peer.sendPeerCommand(bad), /Unknown peer command\./, JSON.stringify(bad));
    assert.equal(fs.readdirSync(peerFile('commands')).length, 2, 'a refused command writes no file');
    // Status: with the daemon off it is read from the roster, with it on from the daemon's heartbeat.
    const design = setChannel(ana, crew.teamId, { name: 'design', members: [ana.key, sara.key] }).id;
    appendOp(crew.teamId, makeOp(sara, crew.teamId, 'channel', { id: 'ab'.repeat(8), name: 'notes', members: [sara.key] }));
    assert.deepEqual(team(crew.teamId).channels.map(row => row.name), ['design', 'notes']);
    const mine = [{ id: design, name: 'design', members: [ana.key, sara.key] }], off = peer.peerStatus();
    assert.equal(off.running, false); assert.deepEqual(off.teams.map(row => [row.id, row.channels]), [[crew.teamId, mine]]);
    Object.assign(new PeerDaemon(), { me: loadIdentity() }).heartbeat();
    const on = peer.peerStatus();
    assert.equal(on.running, true); assert.deepEqual(on.teams.map(row => [row.id, row.channels]), [[crew.teamId, mine]]);
    // A team with no channels lists none.
    setChannel(ana, crew.teamId, { id: design, members: [] }); fs.rmSync(peerFile('state.json'));
    assert.deepEqual(peer.peerStatus().teams[0].channels, []);
  });
});

test('peer status shows each machine\'s box name and shared bots, from the daemon and after it stops, and none for a teammate on an older build', t => {
  const crew = makeTeam(t), sara = crew.member.identity;
  withHome(crew.founder.home, () => {
    // What this machine tells its teammates: its box name and only the bots its owner shares.
    assert.deepEqual(thisMachine(), { box: defaultBox(), bots: [] });
    savePeerSettings({ box: 'ana-mbp' });
    saveBot({ name: 'reviewer', instructions: 'Review the diff.\nBe brief.', shared: true }); saveBot({ name: 'private', instructions: 'Only for me.' });
    saveBot({ name: 'docs', about: 'Answers from the docs.', instructions: 'Read docs/.', shared: true });
    // Bots are told in the order they are listed: the ones the app comes with first, then the owner's own.
    const mine = [{ name: 'reviewer', about: 'Review the diff.' }, { name: 'docs', about: 'Answers from the docs.' }], triage = { name: 'triage', about: 'Sorts issues.' };
    assert.deepEqual(thisMachine(), { box: 'ana-mbp', bots: mine });
    const shown = status => status.teams[0].members.map(m => [m.name, m.box, m.bots]), ana = ['ana', 'ana-mbp', mine];
    // Daemon off and nothing heard yet: my own row is filled, a teammate's is empty.
    const off = peer.peerStatus();
    assert.equal(off.running, false); assert.equal(off.box, 'ana-mbp'); assert.deepEqual(shown(off), [ana, ['sara', null, []]]);
    // Daemon on: Sara's machine says what it is called and shares with its status rows.
    const daemon = Object.assign(new PeerDaemon(), { me: loadIdentity() }), session = { key: sara.key, admitted: true };
    const hear = (from, params, stopped = false) => { from.extensions()['elu.status'](params, session); from.heartbeat(stopped); return peer.peerStatus(); };
    daemon.heartbeat(); assert.deepEqual(shown(peer.peerStatus()), [ana, ['sara', null, []]]);
    const on = hear(daemon, { rows: [], box: 'sara-studio', bots: [triage, { name: 'Not A Bot', about: 'x' }] });
    assert.equal(on.running, true); assert.equal(on.box, 'ana-mbp'); assert.deepEqual(shown(on), [ana, ['sara', 'sara-studio', [triage]]]);
    // A malformed field is dropped on its own: the other one still shows.
    assert.deepEqual(shown(hear(daemon, { rows: [], box: 'not a box name', bots: [triage] })), [ana, ['sara', null, [triage]]]);
    assert.deepEqual(shown(hear(daemon, { rows: [], box: 'sara-studio', bots: 'all of them' })), [ana, ['sara', 'sara-studio', []]]);
    // A machine that is not admitted is not heard.
    daemon.extensions()['elu.status']({ rows: [], box: 'someone-else', bots: [{ name: 'intruder', about: '' }] }, { key: sara.key, admitted: false }); daemon.heartbeat();
    assert.deepEqual(shown(peer.peerStatus()), [ana, ['sara', 'sara-studio', []]]);
    // The daemon stops: the last it heard still shows, and the next start still knows it.
    const stopped = hear(daemon, { rows: [], box: 'sara-studio', bots: [triage] }, true);
    assert.equal(stopped.running, false); assert.deepEqual(shown(stopped), [ana, ['sara', 'sara-studio', [triage]]]);
    const next = Object.assign(new PeerDaemon(), { me: loadIdentity() }); next.recall(); next.heartbeat();
    assert.equal(peer.peerStatus().running, true); assert.deepEqual(shown(peer.peerStatus()), [ana, ['sara', 'sara-studio', [triage]]]);
    // A teammate on a build from before bots sends only its rows: no box name and no bots.
    assert.deepEqual(shown(hear(next, { rows: [] })), [ana, ['sara', null, []]]);
    // A state file written by such a build, or left by another identity, shows none either.
    const state = JSON.parse(fs.readFileSync(peerFile('state.json'), 'utf8')), member = state.teams[0].members.find(m => m.key === sara.key);
    assert.equal(member.box, null); assert.deepEqual(member.bots, []);
    delete member.box; delete member.bots; fs.writeFileSync(peerFile('state.json'), JSON.stringify(state));
    assert.deepEqual(shown(peer.peerStatus()), [ana, ['sara', null, []]]);
    Object.assign(member, { box: 'sara-studio', bots: [triage] }); fs.writeFileSync(peerFile('state.json'), JSON.stringify({ ...state, running: false, key: 'f'.repeat(64) }));
    assert.deepEqual(shown(peer.peerStatus()), [ana, ['sara', null, []]]);
    const fresh = Object.assign(new PeerDaemon(), { me: loadIdentity() }); fresh.recall(); assert.equal(fresh.machines.size, 0);
  });
});

test('a status row names a bot at work only when the owner shares that bot', t => {
  withHome(newHome(t), () => {
    const project = registeredProject(t, { origin: ORIGIN }); share(project.root, { handle: 'app' });
    liveTask(project.root, { activeRole: botKey('scout') }); liveTask(project.root, { id: '2', files: { 'README.md': 'x\n' } });
    // A bot teammates were never told about is not named to them, and neither is the key it runs under.
    assert.deepEqual(statusRows().map(row => [row.taskId, row.now]), [['1', 'ready · bot'], ['2', 'ready · lead']]);
    saveBot({ name: 'scout', instructions: 'Look around.' });
    assert.equal(statusRows()[0].now, 'ready · bot');
    saveBot({ name: 'scout', instructions: 'Look around.', shared: true });
    assert.equal(statusRows()[0].now, 'ready · @scout');
  });
});

test('a teammate is told this machine\'s box name and shared bots when they connect, and again within a tick when either changes', async t => {
  const crew = makeTeam(t), sara = crew.member.identity;
  await withHome(crew.founder.home, async () => {
    savePeerSettings({ box: 'ana-mbp' }); saveBot({ name: 'reviewer', instructions: 'Review the diff.', shared: true });
    const reviewer = { name: 'reviewer', about: 'Review the diff.' }, docs = { name: 'docs', about: 'Answers from the docs.' };
    const daemon = Object.assign(new PeerDaemon({ conductor: () => {} }), { me: loadIdentity(), methods: {} });
    // A fake socket: what the daemon writes collects in out; Sara's hello is emitted as data.
    let out = '';
    const socket = Object.assign(new EventEmitter(), { destroyed: false, write: chunk => { out += chunk; return true; }, destroy() { this.destroyed = true; this.emit('close'); } });
    const told = () => out.split('\n').flatMap(line => { try { const frame = JSON.parse(line); return frame.method === 'elu.status' ? [frame] : []; } catch { return []; } });
    daemon.attach(socket, sara.key);
    socket.emit('data', Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', method: 'elu.hello', params: { binding: BINDING, a2aVersion: '1.0', name: 'sara', teams: [{ id: crew.teamId, ...head(crew.teamId), ops: [] }], handles: [] } })}\n`));
    assert.equal(daemon.sessions.get(sara.key)?.admitted, true);
    // On connect, with the rows, as a notification an older build reads the rows of.
    assert.deepEqual(told(), [{ jsonrpc: '2.0', method: 'elu.status', params: { rows: [], box: 'ana-mbp', bots: [reviewer], boards: [], repos: [], projects: [] } }]);
    // The first tick settles the rows; after that a tick with nothing changed says nothing.
    daemon.tick(); const settled = told().length; daemon.tick(); daemon.tick();
    assert.equal(told().length, settled); assert.equal(daemon.error, null);
    const next = change => { const count = told().length; change(); daemon.tick(); assert.equal(told().length, count + 1, 'told once'); daemon.tick(); assert.equal(told().length, count + 1, 'and not again'); return told().at(-1).params; };
    assert.deepEqual(next(() => saveBot({ name: 'docs', about: docs.about, instructions: 'Read docs/.', shared: true })), { rows: [], box: 'ana-mbp', bots: [reviewer, docs], boards: [], repos: [], projects: [] });
    assert.deepEqual(next(() => saveBot({ name: 'reviewer', instructions: 'Review the diff.' })), { rows: [], box: 'ana-mbp', bots: [docs], boards: [], repos: [], projects: [] }, 'a bot taken back is no longer told');
    assert.deepEqual(next(() => savePeerSettings({ box: 'ana-studio' })), { rows: [], box: 'ana-studio', bots: [docs], boards: [], repos: [], projects: [] });
    assert.deepEqual(next(() => saveBot({ name: 'docs', about: 'Answers from docs/ and the README.', instructions: 'Read docs/.', shared: true })).bots, [{ name: 'docs', about: 'Answers from docs/ and the README.' }]);
    // A bot that is not shared changes nothing teammates are told.
    const quiet = told().length; saveBot({ name: 'private', instructions: 'Only for me.' }); daemon.tick();
    assert.equal(told().length, quiet);
    // A bots file that cannot be read shares none; removing a bot does the same.
    const saved = fs.readFileSync(botsFile(), 'utf8');
    assert.deepEqual(next(() => fs.writeFileSync(botsFile(), '{')).bots, []);
    assert.deepEqual(next(() => fs.writeFileSync(botsFile(), saved)).bots.map(bot => bot.name), ['docs']);
    assert.deepEqual(next(() => removeBot('docs')).bots, []);
    // More than 20 shared bots: the first 20 by name are told.
    for (let n = 0; n < 22; n++) saveBot({ name: `bot-${String(n).padStart(2, '0')}`, instructions: 'Answer.', shared: true });
    daemon.tick();
    assert.deepEqual(told().at(-1).params.bots.map(bot => bot.name), Array.from({ length: 20 }, (_, n) => `bot-${String(n).padStart(2, '0')}`));
    daemon.sessions.get(sara.key).close();
  });
});

test('the daemon sets a channel as a signed op, pushes it to connected teammates, and asks in it', async t => {
  const crew = makeTeam(t), ana = crew.founder.identity, sara = crew.member.identity;
  await withHome(crew.founder.home, async () => {
    const pushes = [], events = [], me = loadIdentity();
    const daemon = Object.assign(new PeerDaemon(), { me, ctx: { me, session: () => null, dial: () => {}, event: text => events.push(text), kick: () => {} } });
    daemon.sessions.set(sara.key, { key: sara.key, admitted: true, request: async (method, params) => { pushes.push([method, params]); return {}; } });
    const { id } = await daemon.command({ type: 'channelSet', team: crew.teamId, name: 'design', members: [ana.key, sara.key] });
    assert.deepEqual(team(crew.teamId).channels, [{ id, name: 'design', members: [ana.key, sara.key], createdBy: ana.key, createdAt: pushes[0][1].ops[0].at }]);
    assert.deepEqual(pushes.map(([method, params]) => [method, params.teamId, params.ops.map(op => [op.type, op.by, op.body])]), [['elu.roster.push', crew.teamId, [['channel', ana.key, { id, name: 'design', members: [ana.key, sara.key] }]]]]);
    // The same command with an id changes that channel.
    assert.deepEqual(await daemon.command({ type: 'channelSet', team: crew.teamId, id, name: 'ux', members: [ana.key, sara.key] }), { id });
    assert.deepEqual(team(crew.teamId).channels.map(row => [row.id, row.name]), [[id, 'ux']]); assert.equal(pushes.length, 2);
    await assert.rejects(daemon.command({ type: 'channelSet', team: 'a'.repeat(64), name: 'ops', members: [ana.key] }), /Choose one of your teams\./);
    await assert.rejects(daemon.command({ type: 'channelSet', name: 'ops', members: [ana.key] }), /Choose one of your teams\./);
    await assert.rejects(daemon.command({ type: 'channelSet', team: crew.teamId, name: 'general', members: [ana.key] }), /general is taken/);
    await assert.rejects(daemon.command({ type: 'channelSet', team: crew.teamId, id: 'f'.repeat(16), members: [ana.key] }), /That channel no longer exists\./);
    assert.equal(pushes.length, 2, 'a refused change pushes nothing');
    // teamAsk carries the team and the channel through to the asks.
    const inChannel = await daemon.command({ type: 'teamAsk', text: 'Which font?', team: crew.teamId, channel: id }), toAll = await daemon.command({ type: 'teamAsk', text: 'Who is around?' });
    assert.deepEqual(inChannel.askIds.map(askId => [getAsk(askId).to, getAsk(askId).room]), [[sara.key, { team: crew.teamId, channel: id }]]);
    assert.deepEqual(toAll.askIds.map(askId => [getAsk(askId).to, 'room' in getAsk(askId)]), [[sara.key, false]]);
    assert.deepEqual(events, ['ask to #ux (1)', 'ask to the team (1)']);
    await assert.rejects(daemon.command({ type: 'teamAsk', text: 'x', team: crew.teamId, channel: 'f'.repeat(16) }), /You are not in that channel\./);
  });
});

test('intake writes nothing for strangers or muted teammates, keeps no text on rejections, and reserves runUsd for a burst', t => {
  const crew = makeTeam(t), ana = crew.founder.identity, sara = crew.member;
  withHome(sara.home, () => {
    const { root } = registeredProject(t); share(root, { handle: 'app' });
    const ctx = { me: loadIdentity(), kick: () => {}, event: () => {} }, methods = intakeMethods(ctx), session = { key: ana.key };
    const send = (text, extra = {}) => methods.SendMessage({ message: message({ text, contextId: extra.thread ?? 'thread-a', messageId: extra.id, ext: { kind: 'ask', project: extra.project ?? null, hop: 1, from: { key: ana.key, name: 'ana' } } }) }, session);
    const files = dir => fs.existsSync(peerFile(dir)) ? fs.readdirSync(peerFile(dir)) : [];
    const reason = task => task.status.message.parts[0].text;
    const eve = 'c'.repeat(64);
    assert.match(reason(methods.SendMessage({ message: message({ text: 'x'.repeat(1000), messageId: 's-1', ext: { kind: 'ask', from: { key: eve, name: 'eve' } } }) }, { key: eve })), /not on a team/);
    savePeerPolicy(ana.key, { muted: true });
    assert.match(reason(send('y'.repeat(1000), { id: 'm-1' })), /not taking requests/);
    assert.deepEqual([files('tasks'), files('threads')], [[], []], 'nothing written');
    savePeerPolicy(ana.key, { muted: false });
    const big = 'z'.repeat(5000), refused = send(big, { id: 'm-2', project: 'nope' });
    assert.equal(read(sara.home, 'tasks', `${refused.id}.json`).text, '');
    assert.ok(!fs.readFileSync(peerFile('threads', 'thread-a.jsonl'), 'utf8').includes(big));
    assert.equal(send(big, { id: 'm-2', project: 'nope' }).id, refused.id, 'a resend of a rejection returns it');
    // runUsd 0.5 is reserved per accepted ask, so peerUsdPerDay 1 admits two of a burst.
    savePeerSettings({ caps: { peerUsdPerDay: 1, threadMessages: 100, threadUsd: 100 } });
    const burst = [3, 4, 5].map(n => send('Where?', { id: `b-${n}`, thread: `t-${n}` }));
    assert.deepEqual(burst.map(task => task.status.state), ['TASK_STATE_SUBMITTED', 'TASK_STATE_SUBMITTED', 'TASK_STATE_REJECTED']);
    assert.match(reason(burst[2]), /daily spending limit/);
    methods.CancelTask({ id: burst[0].id }, session);
    assert.equal(send('Where?', { id: 'b-6', thread: 't-6' }).status.state, 'TASK_STATE_SUBMITTED', 'a cancel releases its reservation');
    // Every message counts toward the daily message cap, rejected or not.
    count(ana.key, [], { messages: MESSAGES_PER_DAY });
    assert.match(reason(send('Where?', { id: 'b-7', thread: 't-7' })), /too many messages/);
  });
});

test('a join that gives up says why and what to do; a cancelled one stops at once; a computer that is not connected is told so without the wait', async t => {
  const home = newHome(t);
  await withHome(home, async () => {
    const me = createIdentity({ name: 'sara' }), code = 'k7qm-x2pd-9fhw';
    const made = network => Object.assign(new PeerDaemon({ conductor: () => {} }), { me, node: { dial() {}, leave() {}, joinTopic: () => null, leaveTopic() {}, ...(network ? { network } : {}) } });
    const timed = async promise => { const started = Date.now(), error = await promise.then(() => null, caught => caught); return { message: error?.message ?? null, ms: Date.now() - started }; };
    const connected = () => ({ bootstrapped: true, online: true, answers: 12 });
    // Nobody on the code's topic: when the time is up it says what that means and what to do.
    const gaveUp = await timed(made(connected).join(code, { timeoutMs: 1500 }));
    assert.equal(gaveUp.message, 'Nobody answered for this code. Their ELU is closed or offline, or the code was already used or is older than 24 h. Ask them to open ELU and send a new code with /invite.');
    // Cancelled while it looks: the join ends now, and the daemon is left with no join under way.
    const looking = made(connected), joining = timed(looking.command({ type: 'join', code }));
    await until(() => looking.shortJoin?.keys, 'the search under way', 20000);
    assert.deepEqual(await looking.command({ type: 'joinCancel' }), { cancelled: true });
    const cancelled = await joining;
    assert.equal(cancelled.message, 'Join cancelled. You did not join.');
    assert.equal(looking.shortJoin, null);
    assert.deepEqual(await looking.command({ type: 'joinCancel' }), { cancelled: false }, 'nothing under way to cancel');
    // A join sent right after a cancel, read by the daemon in the same pass, is taken: the cancelled one is not in its way.
    const again = made(connected), one = timed(again.command({ type: 'join', code }));
    await until(() => again.shortJoin?.keys, 'the search under way', 20000);
    const stopped = again.command({ type: 'joinCancel' }), two = timed(again.join(code, { timeoutMs: 1200 }));
    assert.deepEqual(await stopped, { cancelled: true });
    assert.equal((await one).message, 'Join cancelled. You did not join.');
    assert.match((await two).message, /^Nobody answered for this code\./, 'the second join ran, and gave up by itself');
    assert.equal(again.shortJoin, null);
    // Cancelled in the moment before the search starts, while the code's keys are worked out.
    const early = made(connected), first = timed(early.command({ type: 'join', code }));
    assert.deepEqual(await early.command({ type: 'joinCancel' }), { cancelled: true });
    assert.equal((await first).message, 'Join cancelled. You did not join.');
    assert.equal(early.shortJoin, null);
    // Not connected at all: the first lookup is over and no node answered. It says so at once.
    const offline = 'This computer is not connected to the network, so it cannot look for them. Check your internet connection, then join again.';
    const alone = await timed(made(() => ({ bootstrapped: true, online: true, answers: 0 })).join(code));
    assert.equal(alone.message, offline); assert.ok(alone.ms < 15000, `said after ${alone.ms} ms`);
    const dropped = await timed(made(() => ({ bootstrapped: true, online: false, answers: 40 })).join(code));
    assert.equal(dropped.message, offline); assert.ok(dropped.ms < 15000, `said after ${dropped.ms} ms`);
    // Still starting up is not offline: it keeps looking until the first lookup is over.
    let net = { bootstrapped: false, online: true, answers: 0 };
    const starting = made(() => net), slow = timed(starting.join(code));
    await until(() => starting.shortJoin?.keys, 'the search under way', 20000);
    await new Promise(resolve => setTimeout(resolve, 1500));
    assert.ok(starting.shortJoin?.keys, 'still looking while the network starts');
    net = { bootstrapped: true, online: true, answers: 0 };
    assert.equal((await slow).message, offline);
  });
});

test('a join is cancelled before any daemon has read it, and a daemon that never starts is said as that, not as a timeout', async t => {
  const home = newHome(t);
  await withHome(home, async () => {
    createIdentity({ name: 'sara' });
    const code = 'k7qm-x2pd-9fhw', queued = () => fs.readdirSync(peerFile('commands')).filter(name => !name.endsWith('.result.json')).map(name => JSON.parse(fs.readFileSync(peerFile('commands', name), 'utf8')).type);
    // Something else holds the daemon's lock and writes no state: no daemon is started here, and none answers.
    fs.mkdirSync(path.dirname(peerFile('peer.lock')), { recursive: true }); fs.writeFileSync(peerFile('peer.lock'), JSON.stringify({ pid: process.pid, identity: processIdentity(process.pid) }));
    const stopper = new AbortController(), joining = peer.joinTeam(code, { signal: stopper.signal }).then(() => null, error => error.message);
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.deepEqual(queued(), ['join']);
    const started = Date.now(); stopper.abort();
    assert.equal(await joining, 'Join cancelled. You did not join.');
    assert.ok(Date.now() - started < 1000, `no daemon had read it, so it is cancelled at once: ${Date.now() - started} ms`);
    assert.deepEqual(queued(), ['joinCancel'], 'the join is taken back, and a daemon that had read it is told to stop');
    for (const name of fs.readdirSync(peerFile('commands'))) fs.rmSync(peerFile('commands', name));
    const dead = await peer.joinTeam(code, { startMs: 700 }).then(() => null, error => error.message);
    assert.match(dead, /^ELU could not start its network helper on this computer, so nobody was looked for\. Try again\. See .*daemon\.log\.$/);
    assert.deepEqual(queued(), ['joinCancel'], 'the join is not left for a daemon that starts later');
  });
});

// A long code as 0.1.3 made it, for an inviter that is never reached here.
const farLongCode = () => { const hex = () => crypto.randomBytes(32).toString('hex'), value = { teamId: hex(), inviter: hex(), secret: hex(), expiresAt: Date.now() + 3600000 }; return { ...value, code: `elu-team:v1:${base32(Buffer.from(canonical(value)))}` }; };
// A process id nobody has any more.
const gonePid = () => spawnSync(process.execPath, ['-e', '']).pid;

test('a join with an old long code is cancelled as one with a short code is: at once, with nothing left under way, and a join sent right after it is taken', async t => {
  const home = newHome(t);
  await withHome(home, async () => {
    const me = createIdentity({ name: 'sara' }), { code, inviter } = farLongCode();
    const made = () => Object.assign(new PeerDaemon({ conductor: () => {} }), { me, node: { dial() {}, leave() {}, joinTopic: () => null, leaveTopic() {} } });
    const timed = async promise => { const started = Date.now(), error = await promise.then(() => null, caught => caught); return { message: error?.message ?? null, ms: Date.now() - started }; };
    // Cancelled while it waits for the inviter: the join ends now, and the daemon is left with no join under way.
    const looking = made(), joining = timed(looking.command({ type: 'join', code }));
    await until(() => looking.joins.has(inviter), 'the join under way', 20000);
    assert.deepEqual(await looking.command({ type: 'joinCancel' }), { cancelled: true });
    const cancelled = await joining;
    assert.equal(cancelled.message, 'Join cancelled. You did not join.'); assert.ok(cancelled.ms < 5000, `ended after ${cancelled.ms} ms`);
    assert.equal(looking.joins.size, 0); assert.equal(looking.idle(Date.now()), false, 'nothing under way keeps it from stopping later');
    assert.deepEqual(await looking.command({ type: 'joinCancel' }), { cancelled: false }, 'nothing under way to cancel');
    // A join sent right after a cancel, read by the daemon in the same pass, is taken: what the
    // cancelled one ends does not end it, and it can be cancelled in its turn.
    const again = made(), one = timed(again.command({ type: 'join', code }));
    await until(() => again.joins.has(inviter), 'the join under way', 20000);
    const stopped = again.command({ type: 'joinCancel' }), two = timed(again.join(code, { timeoutMs: 20000 }));
    assert.deepEqual(await stopped, { cancelled: true });
    assert.equal((await one).message, 'Join cancelled. You did not join.');
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.ok(again.joins.has(inviter), 'the second join is still under way');
    assert.deepEqual(await again.command({ type: 'joinCancel' }), { cancelled: true });
    const second = await two;
    assert.equal(second.message, 'Join cancelled. You did not join.'); assert.ok(second.ms < 5000, `the second ended after ${second.ms} ms`);
    assert.equal(again.joins.size, 0);
    // Two joins at once are refused, long or short, whichever came first.
    const both = made(), first = timed(both.command({ type: 'join', code }));
    await until(() => both.joins.has(inviter), 'the join under way', 20000);
    assert.equal((await timed(both.command({ type: 'join', code: farLongCode().code }))).message, 'Another join is already under way.');
    assert.equal((await timed(both.command({ type: 'join', code: 'k7qm-x2pd-9fhw' }))).message, 'Another join is already under way.');
    await both.command({ type: 'joinCancel' }); await first;
  });
});

test('a join ends when whoever asked for it is gone, with a long code and a short one; it goes on while they are there', async t => {
  const home = newHome(t);
  await withHome(home, async () => {
    const me = createIdentity({ name: 'sara' }), connected = () => ({ bootstrapped: true, online: true, answers: 12 });
    const made = () => Object.assign(new PeerDaemon({ conductor: () => {} }), { me, node: { dial() {}, leave() {}, joinTopic: () => null, leaveTopic() {}, network: connected } });
    const timed = async promise => { const started = Date.now(), error = await promise.then(() => null, caught => caught); return { message: error?.message ?? null, ms: Date.now() - started }; };
    for (const code of ['k7qm-x2pd-9fhw', farLongCode().code]) {
      // The app that asked quit, or its terminal was closed: nobody waits, so nothing joins later by itself.
      const alone = made(), ended = await timed(alone.command({ type: 'join', code, pid: gonePid() }));
      assert.equal(ended.message, 'Join cancelled. You did not join.'); assert.ok(ended.ms < 10000, `ended after ${ended.ms} ms`);
      assert.equal(alone.shortJoin, null); assert.equal(alone.joins.size, 0);
      assert.match(daemonLog(home), /whoever asked for the join is gone: join cancelled/);
      // Asked by a process that is still there: it keeps looking, and gives up by itself.
      const stays = await timed(made().join(code, { timeoutMs: 2500, asker: process.pid }));
      assert.match(stays.message, /^(Nobody answered for this code\.|The inviter is not reachable\.)/); assert.ok(stays.ms >= 2400, `it looked for ${stays.ms} ms`);
    }
    // The app and the shell name themselves in the join they send, and quitting the app ends
    // its join at once: one no daemon has read is taken back, and a daemon that has it is told to stop.
    const queued = () => fs.readdirSync(peerFile('commands')).filter(name => !name.endsWith('.result.json')).map(name => JSON.parse(fs.readFileSync(peerFile('commands', name), 'utf8')));
    fs.mkdirSync(path.dirname(peerFile('peer.lock')), { recursive: true }); fs.writeFileSync(peerFile('peer.lock'), JSON.stringify({ pid: process.pid, identity: processIdentity(process.pid) }));
    const joining = peer.joinTeam('k7qm-x2pd-9fhw').then(() => null, error => error.message);
    await until(() => queued().length === 1, 'the join sent', 5000);
    assert.deepEqual(queued().map(row => [row.type, row.pid]), [['join', process.pid]]);
    const started = Date.now(); peer.endJoins();
    assert.deepEqual(queued().map(row => row.type), ['joinCancel'], 'taken back as the app quits, before it is gone');
    assert.equal(await joining, 'Join cancelled. You did not join.'); assert.ok(Date.now() - started < 1000);
  });
});

test('a join cancelled while its proof is with the inviter is never left half done: admitted, it stands on both computers; refused, it ends as cancelled', async t => {
  const anaHome = newHome(t), saraHome = newHome(t), sara = withHome(saraHome, () => createIdentity({ name: 'sara' }));
  // The inviter's side, worked out ahead: the code, and the roster as it is once this joiner is admitted.
  const invited = withHome(anaHome, () => {
    const me = createIdentity({ name: 'ana' }), made = createTeam(me, 'core'), code = createInvite(me, made.id, { hours: 1 }), keys = inviteKeys(code);
    return { key: me.key, teamId: made.id, code, keys, admit: () => { admitProven(openInvites([made.id])[0], sara.key, 'sara'); return readLog(made.id).ops; } };
  });
  const connected = () => ({ bootstrapped: true, online: true, answers: 12 });
  // The joiner's daemon with the inviter spoken for through a fake socket, up to the proof it sends.
  const upToProof = async me => {
    const d = Object.assign(new PeerDaemon({ conductor: () => {} }), { me, methods: {}, node: { dial() {}, leave() {}, joinTopic: () => null, leaveTopic() {}, network: connected, route() {}, connections: new Map() } });
    let ended = null; const joining = d.command({ type: 'join', code: invited.code }).then(value => { ended = { value }; }, error => { ended = { error: error.message }; });
    await until(() => d.shortJoin?.keys, 'the search under way', 20000);
    const inviter = fakeSocket(), reply = id => inviter.frames().find(frame => frame.method === id);
    d.attach(inviter.socket, invited.key, { topics: [Buffer.from(invited.keys.topic, 'hex')] }); inviter.say(hi);
    const start = await until(() => reply('elu.invite.start'), 'the start', 5000), inviterNonce = crypto.randomBytes(32).toString('hex');
    const fields = { topic: invited.keys.topic, joinerNonce: start.params.nonce, inviterNonce, inviter: invited.key, joiner: me.key };
    inviter.say({ jsonrpc: '2.0', id: start.id, result: { nonce: inviterNonce, proof: inviterProof(invited.keys.prover, fields) } });
    const prove = await until(() => reply('elu.invite.prove'), 'the proof', 5000);
    // Esc now: the proof is with the inviter, who may already have admitted this machine.
    assert.deepEqual(await d.command({ type: 'joinCancel' }), { cancelled: true });
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(ended, null, 'the join waits for the inviter\'s answer');
    return { d, inviter, prove, joining, ended: () => ended };
  };
  // The inviter admitted: the join stands, and this machine is on the team as the inviter has it.
  const ops = withHome(anaHome, () => invited.admit());
  await withHome(saraHome, async () => {
    const { d, inviter, prove, joining, ended } = await upToProof(sara);
    inviter.say({ jsonrpc: '2.0', id: prove.id, result: { teamId: invited.teamId, inviter: invited.key, ops } });
    await joining;
    assert.deepEqual(ended().value, { id: invited.teamId, name: 'core', inviter: { name: 'ana', fingerprint: invited.key.slice(0, 8) } });
    assert.deepEqual(team(invited.teamId).members.filter(m => !m.removed).map(m => m.name), ['ana', 'sara']);
    assert.equal(d.shortJoin, null);
  });
  // The inviter refused: it ends as the cancel it was, and there is no team here.
  const otherHome = newHome(t), omar = withHome(otherHome, () => createIdentity({ name: 'omar' }));
  await withHome(otherHome, async () => {
    const { d, inviter, prove, joining, ended } = await upToProof(omar);
    inviter.say({ jsonrpc: '2.0', id: prove.id, error: { code: -32000, message: 'This invite was already used.' } });
    await joining;
    assert.equal(ended().error, 'Join cancelled. You did not join.');
    assert.equal(team(invited.teamId), null); assert.equal(d.shortJoin, null);
  });
});

test('a shutdown is honoured whatever an old setting says, unless it predates the daemon', async t => {
  const home = newHome(t), exits = [];
  await withHome(home, async () => {
    const daemon = Object.assign(new PeerDaemon({ onExit: () => exits.push('exit') }), { startedAt: new Date().toISOString() });
    // enabled, saved by 0.1.5 and earlier, means nothing now.
    savePeerSettings({ enabled: true });
    assert.deepEqual(await daemon.command({ type: 'shutdown', at: new Date(Date.now() - 60000).toISOString() }), { stopping: false });
    assert.deepEqual(await daemon.command({ type: 'shutdown', at: new Date(Date.now() + 1000).toISOString() }), { stopping: true });
    await new Promise(resolve => setImmediate(resolve));
  });
  assert.deepEqual(exits, ['exit']);
});

test('the daemon stops by itself once this machine has been on no team for a while, and not while a join or a command is under way', async t => {
  const home = newHome(t), exits = [];
  await withHome(home, async () => {
    const me = createIdentity({ name: 'ana' }), daemon = Object.assign(new PeerDaemon({ idleMs: 1000, conductor: () => {}, onExit: () => exits.push('exit') }), { me });
    const now = Date.now();
    assert.equal(daemon.idle(now), false); assert.equal(daemon.idle(now + 999), false);
    // A join, or a command, keeps it up and starts the wait again.
    daemon.joins.set('k', {}); assert.equal(daemon.idle(now + 5000), false); daemon.joins.clear();
    daemon.running.add('c'); assert.equal(daemon.idle(now + 5000), false); daemon.running.clear();
    assert.equal(daemon.idle(now + 5000), false, 'the wait starts again');
    // On a team it never stops by itself.
    const made = createTeam(me, 'core');
    assert.equal(daemon.idle(now + 60000), false); assert.equal(daemon.idleSince, null);
    // No team left (here the roster is gone; leaving does the same): it stops after idleMs.
    fs.rmSync(teamPath(made.id), { recursive: true, force: true });
    assert.equal(daemon.idle(now + 70000), false); assert.equal(daemon.idle(now + 71000), true);
    assert.equal(daemon.idle(now + 80000), false, 'once');
    await new Promise(resolve => setImmediate(resolve));
  });
  assert.deepEqual(exits, ['exit']);
});

test('elu peer --daemon on a machine on no team exits at once and connects to nothing; with a team and an old enabled false it runs', { timeout: 120000 }, async t => {
  const bootstrap = await testnet(t), home = newHome(t), env = { ...process.env, XDG_CONFIG_HOME: home };
  withHome(home, () => { createIdentity({ name: 'ana' }); savePeerSettings({ enabled: false, bootstrap }); });
  const started = Date.now(), quiet = spawnSync(process.execPath, [CLI, 'peer', '--daemon'], { env, encoding: 'utf8', timeout: 30000 });
  assert.equal(quiet.status, 0, quiet.stderr); assert.equal(quiet.stdout, '');
  assert.ok(Date.now() - started < 30000);
  assert.equal(state(home), null, 'no heartbeat'); assert.equal(read(home, 'peer.lock'), null, 'no lock');
  assert.equal(withHome(home, () => peer.peerWanted()), false);
  // The same machine on a team: an enabled false saved by an older version is ignored.
  withHome(home, () => createTeam(loadIdentity(), 'core'));
  assert.equal(withHome(home, () => peer.peerWanted()), true);
  const child = spawn(process.execPath, [CLI, 'peer', '--daemon'], { env, stdio: 'ignore' }), exited = new Promise(resolve => child.once('exit', resolve));
  t.after(async () => { if (child.exitCode === null) { child.kill('SIGTERM'); await exited; } });
  await until(() => state(home)?.running && withHome(home, () => peer.peerStatus().running), 'the daemon running', 30000);
  assert.equal(read(home, 'settings.json').enabled, false);
  child.kill('SIGTERM'); await exited;
});

test('asks reach a teammate by display name or fingerprint, are scanned, paced on reconnect, back off offline, and cancel on dismiss', async t => {
  const crew = makeTeam(t, { memberName: 'Sara Khan' }), sara = crew.member.identity;
  await withHome(crew.founder.home, async () => {
    const calls = [], dials = [];
    let session = null;
    const ctx = { me: loadIdentity(), session: () => session, dial: key => dials.push(key), event: () => {}, kick: () => {} };
    assert.equal(teammate(ctx.me, '@SaraKhan').key, sara.key);
    assert.equal(teammate(ctx.me, sara.key.slice(0, 8)).key, sara.key);
    assert.throws(() => createAsk(ctx, { to: 'SaraKhan', text: `Use ghp_${'a1B2'.repeat(9)} to push.` }), /possible secret/);
    assert.equal(createAsk(ctx, { to: 'SaraKhan', text: `Read ${os.homedir()}/notes/x.txt` }).text, 'Read [path]', 'paths outside the repo go');
    // Offline: one dial per backoff step, not one per tick.
    const before = dials.length; tickAsks(ctx); tickAsks(ctx);
    assert.equal(dials.length, before + 1);
    // 25 submitted asks: a reconnect polls at most 10 at once and backs off on a rate limit.
    const ids = Array.from({ length: 25 }, () => createAsk(ctx, { to: 'SaraKhan', text: 'Where?' }).id);
    for (const [n, id] of ids.entries()) { const file = peerFile('asks', `${id}.json`); fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), state: 'submitted', taskId: `task-${n}` })); }
    // Dismissing an open ask sends CancelTask for it.
    const cancels = [];
    session = { request: async (method, params) => { cancels.push([method, params]); return {}; } };
    const dismissed = dismissAsk(ctx, ids[24]);
    assert.equal(dismissed.state, 'canceled');
    await until(() => read(crew.founder.home, 'asks', `${ids[24]}.json`).cancel === false, 'cancel sent', 5000);
    assert.deepEqual(cancels, [['CancelTask', { id: 'task-24' }]]);
    session = { request: async (method, params) => { calls.push([method, params]); throw Object.assign(new Error('Too many requests.'), { details: { rpc: { code: -32000 } } }); } };
    await reconnect(ctx, sara.key);
    assert.ok(calls.length <= 10, `${calls.length} requests in one burst`);
    const asks = ids.map(id => read(crew.founder.home, 'asks', `${id}.json`));
    assert.ok(asks.filter(ask => ask.pollAt > Date.now()).length >= 1, 'a rate-limited poll waits');
    assert.ok(asks.filter(ask => ask.pollAt === 0).length >= 14, 'the rest stay due');
    assert.ok(asks.slice(0, 24).every(ask => ask.state === 'submitted'), 'nothing is dropped');
    assert.ok(calls.every(([method]) => ['GetTask', 'SendMessage'].includes(method)), 'the pending ask goes out too');
  });
});

// What the owner types on a shared project's team board is an ask about that project (the box
// there sends { type: 'ask', project }). It reaches whoever shares it whole: in its message when
// it fits one line on the link, else in elu.text.put pieces ahead of it, as a long DM goes.
test('a long message about a shared project reaches whoever shares it whole: in its message, or in pieces ahead of it', async t => {
  const crew = makeTeam(t), ana = crew.founder.identity, sara = crew.member;
  const methods = withHome(sara.home, () => { const { root } = registeredProject(t); share(root, { handle: 'app' }); const ctx = { me: loadIdentity(), kick: () => {}, event: () => {} }; return textMethods(ctx, intakeMethods(ctx)); });
  const from = { key: ana.key, admitted: true };
  const session = { request: async (method, params) => withHome(sara.home, () => { const result = methods[method](params, from); return method === 'SendMessage' ? { task: result } : result; }) };
  await withHome(crew.founder.home, async () => {
    const ctx = { me: loadIdentity(), session: () => session, dial: () => {}, event: () => {}, kick: () => {} };
    const spec = `Spec for the cart page.\n${'Every line of this spec matters to the cart. '.repeat(460)}THE END`;
    const huge = `A longer spec.\n${'Every line of this spec matters too. '.repeat(40000)}THE END`;
    assert.ok(spec.length > 20000 && Buffer.byteLength(JSON.stringify(huge)) > FRAME_MAX);
    const asked = [createAsk(ctx, { to: 'sara', project: 'app', text: spec, byOwner: true }), createAsk(ctx, { to: 'sara', project: 'app', text: huge, byOwner: true })];
    await until(() => asked.every(ask => getAsk(ask.id)?.taskId), 'both delivered', 30000);
    const ids = asked.map(ask => getAsk(ask.id).taskId), got = withHome(sara.home, () => ids.map(id => getRecord(id)));
    assert.deepEqual(got.map(record => [record.project, record.text.length]), [['app', spec.length], ['app', huge.length]]);
    assert.ok(got[0].text === spec && got[1].text === huge, 'every character of each');
  });
});

// elu peers says each message whole on its line: no length of ours cuts what the owner reads.
test('elu peers shows each message whole on its line, however long', async t => {
  const crew = makeTeam(t);
  await withHome(crew.founder.home, async () => {
    const ctx = { me: loadIdentity(), session: () => null, dial: () => {}, event: () => {}, kick: () => {} };
    const text = `Where is the coupon export? ${'Every word of this question matters. '.repeat(30)}THE END`;
    assert.ok(text.length > 1000);
    createAsk(ctx, { to: 'sara', text, byOwner: true });
    const told = await peerCli(['peers'], {});
    assert.ok(told.lines.includes(`asked  @sara  ${text}`), told.lines.join('\n'));
    assert.equal(told.items.find(item => item.kind === 'asked').text, text);
  });
});

test('a local /a2a task keeps the client context and answers GetTask after the conductor drops its row', t => {
  withHome(newHome(t), () => {
    createIdentity({ name: 'ana' });
    const { root } = registeredProject(t); share(root, { handle: 'app' });
    const daemon = new PeerDaemon({ conductor: () => {} }), local = { peerName: null };
    const msg = extra => ({ messageId: 'l-1', role: 'ROLE_USER', parts: [{ text: 'Summarise the README.' }], ...extra });
    saveDefaultMode('full');
    const sent = daemon.localCall('SendMessage', { message: msg({ contextId: 'ctx-1' }), metadata: { project: 'app' } }, local);
    assert.equal(sent.contextId, 'ctx-1');
    assert.equal(pendingRequests(root).find(row => row.id === sent.id).permissions, 'full', 'the owner\'s own request runs his default mode as it is, Full access included');
    assert.throws(() => daemon.localCall('SendMessage', { message: msg({ taskId: sent.id }), metadata: { project: 'app' } }, local), error => error.details.rpc.code === ErrorCode.UNSUPPORTED_OPERATION);
    assert.throws(() => daemon.localCall('SendMessage', { message: msg({ contextId: 'a b' }), metadata: { project: 'app' } }, local), error => error.details.rpc.code === ErrorCode.INVALID_PARAMS);
    const repo = repository(root);
    saveTask(repo, { id: '5', kind: 'conversation', base: null, branch: null, goal: 'Summarise the README.', state: 'answered', worktree: repo.root, createdAt: new Date().toISOString(), runs: [], reviews: [], messages: [], sessions: {}, result: { summary: 'It explains setup.' } });
    updateRequest(root, sent.id, { state: 'running', taskId: '5' }); daemon.syncLocal();
    assert.equal(daemon.localCall('GetTask', { id: sent.id }, local).status.state, 'TASK_STATE_WORKING');
    removeRequest(root, sent.id);
    const done = daemon.localCall('GetTask', { id: sent.id }, local);
    assert.equal(done.status.state, 'TASK_STATE_COMPLETED'); assert.equal(done.contextId, 'ctx-1');
    assert.equal(done.artifacts[0].parts[0].text, 'It explains setup.');
  });
});

// --- Trusted peers: paths pass through, the secret scan does not. ---
test('a handoff to a trusted teammate keeps its paths, an untrusted one gets [path], and a secret still refuses', async t => {
  const crew = makeTeam(t), sara = crew.member.identity;
  await withHome(crew.founder.home, async () => {
    const sent = [], session = { request: async (method, params) => { sent.push(params); return { task: a2aTask({ id: `t-${sent.length}`, contextId: params.message.contextId }) }; } };
    const ctx = { me: loadIdentity(), session: () => session, dial: () => {}, event: () => {}, kick: () => {} };
    const text = `Start from ${os.homedir()}/evals/run.json and ~/.ssh/config.`;
    const cut = createAsk(ctx, { to: 'sara', kind: 'handoff', text });
    assert.equal(cut.text, 'Start from [path] and [path].'); assert.equal(cut.pathsCut, true);
    assert.equal(peer.peerItems().find(item => item.id === `asked:${cut.id}`).pathsCut, true);
    savePeerPolicy(sara.key, { trusted: true });
    const kept = createAsk(ctx, { to: 'sara', kind: 'handoff', text });
    assert.equal(kept.text, text); assert.equal(kept.pathsCut, undefined);
    assert.equal(peer.peerItems().find(item => item.id === `asked:${kept.id}`).trusted, true);
    await until(() => sent.length === 2, 'both delivered', 5000);
    assert.deepEqual(sent.map(params => params.message.parts[0].text), ['Start from [path] and [path].', text], 'the wire carries what was saved');
    assert.throws(() => createAsk(ctx, { to: 'sara', kind: 'handoff', text: `${text} Token ghp_${'a1B2'.repeat(9)}` }), /possible secret/);
    assert.equal(allAsks().length, 2, 'a secret saves nothing, trusted or not');
    // The model sees the same block for a trusted sender: trust is about display and paths.
    const block = trusted => { savePeerPolicy(sara.key, { trusted }); return peerDataBlock({ text, from: 'sara', key: sara.key, kind: 'handoff' }).replace(/peer-data-[0-9a-f]{16}/g, 'peer-data-N'); };
    assert.equal(block(true), block(false));
  });
});

test('a reply to a trusted teammate keeps its paths but a secret still holds it, and items carry the trust flag', t => {
  const crew = makeTeam(t), ana = crew.founder.identity, sara = crew.member;
  withHome(sara.home, () => {
    const { root } = registeredProject(t); share(root, { handle: 'app' });
    const ctx = { me: loadIdentity(), kick: () => {}, event: () => {}, push: () => {} }, methods = intakeMethods(ctx);
    const incoming = (id, threadId) => getRecord(methods.SendMessage({ message: message({ text: 'Where are the eval files?', contextId: threadId, messageId: id, ext: { kind: 'ask', project: 'app', hop: 1, from: { key: ana.key, name: 'ana' } } }) }, { key: ana.key }).id);
    fs.mkdirSync(peerFile('outbox'), { recursive: true });
    const finish = (record, text) => {
      const { requestId } = getRecord(record.task.id);
      fs.writeFileSync(peerFile('outbox', `${requestId}.json`), JSON.stringify({ requestId, root, origin: { kind: 'ask', peer: ana.key, name: 'ana', a2aTaskId: record.task.id, threadId: record.threadId, hop: 1 }, taskId: '1', outcome: 'done', text, costUsd: 0, finishedAt: new Date().toISOString(), error: null }));
      processOutbox(ctx); return getRecord(record.task.id);
    };
    const reply = `They are in ${os.homedir()}/evals/run.json.`;
    const first = incoming('m-1', 'thread-1'); acceptIncoming(ctx, first.task.id, { how: 'answer' });
    const cut = finish(first, reply);
    assert.equal(cut.reply.text, 'They are in [path].'); assert.equal(cut.reply.pathsCut, true); assert.equal(cut.task.status.state, TaskState.COMPLETED);
    assert.equal(peer.peerItems().find(item => item.id === `replied:${first.task.id}`).pathsCut, true);
    savePeerPolicy(ana.key, { trusted: true });
    const second = incoming('m-2', 'thread-2'); acceptIncoming(ctx, second.task.id, { how: 'answer' });
    const kept = finish(second, reply);
    assert.equal(kept.reply.text, reply); assert.equal(kept.reply.pathsCut, false); assert.equal(kept.task.status.state, TaskState.COMPLETED);
    assert.equal(kept.task.artifacts[0].parts[0].text, reply); assert.equal(thread('thread-2').at(-1).text, reply);
    const third = incoming('m-3', 'thread-3'); acceptIncoming(ctx, third.task.id, { how: 'answer' });
    const held = finish(third, `${reply} Use ${ACCESS_KEY}.`);
    assert.equal(held.reply.blocked, true); assert.equal(held.task.status.state, TaskState.WORKING, 'held, not sent');
    assert.ok(held.reply.text.startsWith(reply), 'the held text keeps its paths for the owner to edit');
    assert.throws(() => sendReply(ctx, third.task.id), /possible secret/);
    assert.throws(() => sendReply(ctx, third.task.id, { text: `Still ${ACCESS_KEY}.` }), /still contains a possible secret/);
    assert.equal(sendReply(ctx, third.task.id, { text: `${reply} Use your own key.` }).artifacts[0].parts[0].text, `${reply} Use your own key.`);
    // Items and thread messages say whether I trust the teammate they are with.
    const mine = () => peer.peerItems().filter(item => item.peer === ana.key);
    assert.equal(mine().length, 3); assert.ok(mine().every(item => item.trusted === true && item.request === 'ask'));
    assert.ok(peer.threadMessages('thread-2').length >= 2 && peer.threadMessages('thread-2').every(m => m.trusted === true));
    savePeerPolicy(ana.key, { trusted: false });
    assert.ok(mine().every(item => item.trusted === false)); assert.ok(peer.threadMessages('thread-2').every(m => m.trusted === false));
  });
});

test('an a2a refusal keeps its paths for a trusted caller and cuts them for anyone else', async t => {
  const crew = makeTeam(t), sara = crew.member.identity;
  await withHome(crew.founder.home, async () => {
    const where = `${os.homedir()}/evals/run.json`;
    const daemon = Object.assign(new PeerDaemon({ conductor: () => {} }), { me: loadIdentity(), methods: { 'elu.ping': () => refuse(`No file at ${where}.`) } });
    const refusal = async trusted => {
      savePeerPolicy(sara.key, { trusted });
      // A fake socket: frames written by the daemon collect in out; Sara's frames are emitted as data.
      let out = '';
      const socket = Object.assign(new EventEmitter(), { destroyed: false, write: chunk => { out += chunk; return true; }, destroy() { this.destroyed = true; this.emit('close'); } });
      const say = value => socket.emit('data', Buffer.from(`${JSON.stringify(value)}\n`));
      daemon.attach(socket, sara.key);
      say({ jsonrpc: '2.0', method: 'elu.hello', params: { binding: BINDING, a2aVersion: '1.0', name: 'sara', teams: [{ id: crew.teamId, ...head(crew.teamId), ops: [] }], handles: [] } });
      assert.equal(daemon.sessions.get(sara.key)?.admitted, true);
      say({ jsonrpc: '2.0', id: 7, method: 'elu.ping', params: {} });
      const response = await until(() => out.split('\n').map(line => { try { return JSON.parse(line); } catch { return null; } }).find(row => row?.id === 7 && row.error), 'refusal', 5000);
      daemon.sessions.get(sara.key).close();
      return response.error.message;
    };
    // The cut swallows the sentence's full stop too: that is the existing publicMessage pattern.
    assert.equal(await refusal(false), 'No file at [path]');
    assert.equal(await refusal(true), `No file at ${where}.`);
    assert.equal(await refusal(false), 'No file at [path]', 'trust removed applies to the next refusal');
  });
});

test('elu team leave and elu team remove: plain refusals, and the op written here when the daemon cannot start', async t => {
  const crew = makeTeam(t), ana = crew.founder.identity, sara = crew.member.identity, teamId = crew.teamId;
  await withHome(crew.founder.home, async () => {
    await assert.rejects(peerCli(['team', 'leave'], {}), /^.*You made core, so you cannot leave it\. elu team remove NAME removes a teammate\.$/);
    await assert.rejects(peerCli(['team', 'remove'], {}), /Use elu team remove NAME \[--team TEAM\]\./);
    await assert.rejects(peerCli(['team', 'remove', 'kim'], {}), /No teammate kim on core\./);
    await assert.rejects(peerCli(['team', 'remove', 'sara'], { team: 'nope' }), /No team of yours matches --team\./);
  });
  await withHome(crew.member.home, async () => {
    await assert.rejects(peerCli(['team', 'remove', 'ana'], {}), /Only an admin of core can remove a teammate\./);
    // Without the networking packages the CLI and the app write the op here: what they call then.
    // Leaving forgets what teammates could do here, and only for that team.
    const other = 'e'.repeat(64);
    saveTeamAccess(teamId, { handling: 'auto', rules: 'Be brief.' }); saveTeamAccess(other, { handling: 'manual' });
    assert.deepEqual(peer.leaveTeam(teamId), { team: teamId, name: 'core' });
    assert.equal(teamAccess(teamId), null, 'the leave forgot its setting');
    assert.equal(teamAccess(other)?.handling, 'manual', 'another team keeps its setting');
    assert.equal(team(teamId).members.find(m => m.key === sara.key).left, true);
    assert.equal(peer.leaveUnheard(), true, 'noted, so the daemon tells them once it can start');
    assert.equal(peer.peerWanted(), true);
    await assert.rejects(peerCli(['team', 'leave'], {}), /Create a team first/);
  });
  await withHome(crew.founder.home, async () => {
    // The founder's log has not heard yet; once it has, sara is no longer there to remove.
    merge(teamId, withHome(crew.member.home, () => readLog(teamId).ops));
    await assert.rejects(peerCli(['team', 'remove', '@sara'], {}), /No teammate sara on core\./);
    redeemCode(createInvite(ana, teamId, { hours: 1 }), sara.key, 'sara');
    assert.deepEqual(peer.removeMember(teamId, sara.key), { team: teamId, name: 'core', key: sara.key, member: 'sara' });
    assert.equal(team(teamId).members.find(m => m.key === sara.key).removed, true);
    await assert.rejects(peer.teamChange({ type: 'teamJoin', team: teamId }), /Unknown team change\./);
  });
});

// Some computers make the user name from the address they sign in with (name_gmail_com).
// Teammates see the name ELU offers if it is taken as offered, so no part of an address is in it.
test('elu id with no --name never takes an email address for the name: the plain part of name_gmail_com, or --name asked for', async t => {
  // sam_example_com and box_two_dev may be sam@example.com and box@two.dev: nothing is offered for them.
  const names = ['name_gmail_com', 'first_last_gmail_com', 'name_yahoo_co_uk', 'sam_example_com', 'box_two_dev', 'jane.doe@corp.example', 'jane_doe', 'sam_dev_box', 'kim'];
  assert.deepEqual(names.map(plainUserName), ['name', 'first_last', 'name', '', '', 'jane.doe', 'jane_doe', 'sam_dev_box', 'kim']);
  const previous = { USER: process.env.USER, LOGNAME: process.env.LOGNAME };
  t.after(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  delete process.env.LOGNAME;
  process.env.USER = 'name_gmail_com';
  assert.equal((await withHome(newHome(t), () => peerCli(['id'], {}))).identity.name, 'name');
  process.env.USER = 'sam_example_com';
  await assert.rejects(withHome(newHome(t), () => peerCli(['id'], {})), /Choose a name with --name\./);
});

// The owner's other computer shows this one by its name (On laptop-one · online). elu id says
// that name and how to change it; --computer changes it, and an empty name or default goes
// back to the host name. A bad name, one another computer on the team goes by, or a bot's
// name (there @name finds the bot first) is refused.
test('elu id --computer names this computer for its owner\'s other computers and teammates, refuses a bad or taken name or a bot\'s name in one line, and an empty name or default gives back the host name', async t => {
  const crew = makeTeam(t), sara = crew.member.identity;
  await withHome(crew.founder.home, async () => {
    const me = loadIdentity(), host = defaultBox();
    const first = await peerCli(['id'], {});
    assert.equal(first.lines.at(-1), `Computer: @${host}, from its host name. elu id --computer NAME renames it.`);
    const named = await peerCli(['id'], { computer: 'studio' });
    assert.equal(named.computer, 'studio'); assert.equal(named.message, 'This computer is @studio now. Every computer on your team sees it within seconds.');
    assert.equal(named.lines.at(-1), 'Computer: @studio. elu id --computer NAME renames it.');
    assert.equal(peer.peerSettings().box, 'studio'); assert.equal(peer.peerBox(), 'studio'); assert.equal(peer.peerStatus().box, 'studio');
    assert.equal(loadIdentity().name, 'ana', 'the owner\'s name on the team stays');
    // What teammates last said their computers are called (the daemon's state.json): a name one of them goes by is taken.
    fs.writeFileSync(peerFile('state.json'), JSON.stringify({ running: false, key: me.key, teams: [{ id: crew.teamId, name: 'core', members: [{ key: me.key, name: 'ana' }, { key: sara.key, name: 'sara', box: 'box-two', bots: [{ name: 'deploy', about: 'Ships it.' }] }] }] }));
    // Bots: the ones ELU comes with (removed here too, since the other computers have them), one saved here, one another computer shares.
    saveBot({ name: 'sec', instructions: 'Check for secrets.' }); assert.equal(removeBot('pair'), true);
    const BOT = name => `@${name} is the name of a bot. Choose another name.`;
    const RULE = "A computer's name is 1 to 32 letters, digits, dots, - or _.";
    for (const [typed, said] of [['my box', RULE], ['x'.repeat(33), RULE], ['bøx', RULE], ['a/b', RULE], ['@', RULE], ['Box-Two', 'Another computer on your team is called Box-Two.'], ['model', '@model already means something in ELU. Choose another name.'], ['everyone', '@everyone already means something in ELU. Choose another name.'],
      ['qa', BOT('qa')], ['LEAD', BOT('lead')], ['reviewer', BOT('reviewer')], ['elu', BOT('elu')], ['pair', BOT('pair')], ['sec', BOT('sec')], ['Deploy', BOT('deploy')]])
      await assert.rejects(peerCli(['id'], { computer: typed }), { message: said }, typed);
    assert.equal(peer.peerBox(), 'studio', 'a refused name changes nothing');
    // A leading @ is not part of the name.
    assert.equal((await peerCli(['id'], { computer: '@box-one' })).computer, 'box-one'); assert.equal(peer.peerBox(), 'box-one');
    for (const reset of ['', 'default', 'DEFAULT']) {
      savePeerSettings({ box: 'box-one' });
      const back = await peerCli(['id'], { computer: reset });
      assert.equal(back.computer, host); assert.equal(back.message, `This computer goes by its host name again: @${host}.`, JSON.stringify(reset));
      assert.equal(peer.peerSettings().box, null); assert.equal(peer.peerBox(), host);
    }
    // Both flags: the name on the team and the computer's.
    const both = await peerCli(['id'], { name: 'ana2', computer: 'studio' });
    assert.equal(both.message, 'Name changed. This computer is @studio now. Every computer on your team sees it within seconds.');
    assert.equal(loadIdentity().name, 'ana2'); assert.equal(peer.peerBox(), 'studio');
  });
  // With no identity yet, naming the computer makes none.
  await withHome(newHome(t), async () => {
    const alone = await peerCli(['id'], { computer: 'box-three' });
    assert.equal(alone.computer, 'box-three'); assert.equal(alone.identity, undefined); assert.equal(peer.peerStatus().key, null);
    assert.equal(alone.message, 'This computer is @box-three now.');
  });
  // The command line: --computer takes a name, an empty one too, and is listed in --help.
  const home = newHome(t), run = (...args) => spawnSync(process.execPath, [CLI, ...args, '--json'], { cwd: os.tmpdir(), encoding: 'utf8', env: { ...process.env, XDG_CONFIG_HOME: home } });
  const said = (...args) => JSON.parse(run(...args).stdout);
  assert.equal(said('id', '--computer', 'box-four').computer, 'box-four');
  assert.equal(said('id', '--computer=box-five').computer, 'box-five');
  assert.equal(withHome(home, () => peer.peerBox()), 'box-five');
  assert.equal(said('id', '--computer', '').message, `This computer goes by its host name again: @${defaultBox()}.`);
  assert.equal(said('id', '--computer').message, '--computer needs a value.');
  assert.equal(said('id', '--computer', 'my box').message, "A computer's name is 1 to 32 letters, digits, dots, - or _.");
  // A bot ELU comes with, on the command line too.
  assert.equal(said('id', '--computer', 'qa').message, '@qa is the name of a bot. Choose another name.');
  assert.match(spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8', env: { ...process.env, XDG_CONFIG_HOME: home } }).stdout, /\n {2}id \[--name N\] \[--computer NAME\] \[--export\] \[--import CODE\]\n/);
});

test('elu peer trust and untrust resolve a roster name, refuse unknown and ambiguous names, and show in elu peers; peer on and status are gone, and peer off with no daemon running says so', async t => {
  const crew = makeTeam(t), ana = crew.founder.identity, sara = crew.member.identity;
  await withHome(crew.founder.home, async () => {
    const peers = () => JSON.parse(fs.readFileSync(peerFile('peers.json'), 'utf8'));
    const result = await peerCli(['peer', 'trust', '@sara'], {});
    assert.equal(result.message, 'Trusted @sara. Paths go out as they are. Their text shows as sent.');
    assert.deepEqual(result.peer, { key: sara.key, name: 'sara', trusted: true }); assert.equal(peers()[sara.key].trusted, true);
    const listed = await peerCli(['peers'], {}), lines = listed.lines;
    assert.match(lines.find(line => line.includes(' sara ')), /offline  trusted$/); assert.doesNotMatch(lines.find(line => line.includes(' ana ')), /trusted/);
    assert.match(listed.message, /^The peer daemon is not running\. It starts when you open ELU, invite or ask\. /);
    for (const gone of [['peer'], ['peer', 'on'], ['peer', 'status'], ['peer', 'off', 'now']]) await assert.rejects(peerCli(gone, {}), new RegExp(`Unknown command: ${gone.join(' ')}\\. Use elu peer off, elu peer install\\|uninstall or elu peer trust\\|untrust @NAME\\.$`));
    // elu peer off, from the owner's own stop sequence, as in earlier versions: here nothing runs.
    assert.deepEqual(await peerCli(['peer', 'off'], {}), { peerStopped: false, message: 'The peer daemon is not running.' });
    await assert.rejects(peerCli(['peer', 'trust', '@nobody'], {}), /No teammate is named @nobody\./);
    await assert.rejects(peerCli(['peer', 'trust'], {}), /Use elu peer trust @NAME\./);
    await assert.rejects(peerCli(['peer', 'untrust', '@sara', 'extra'], {}), /Use elu peer untrust @NAME\./);
    await assert.rejects(peerCli(['peer', 'bogus'], {}), /trust\|untrust @NAME/);
    await assert.rejects(peerCli(['team', 'bogus'], {}), /Use elu team create NAME, elu team leave \[TEAM\] or elu team remove NAME \[--team TEAM\]\./);
    redeemCode(createInvite(ana, crew.teamId, { hours: 1 }), 'c'.repeat(64), 'sara');
    await assert.rejects(peerCli(['peer', 'trust', '@sara'], {}), /More than one teammate is named @sara\./);
    const untrusted = await peerCli(['peer', 'untrust', sara.key.slice(0, 8)], {});
    assert.equal(untrusted.message, '@sara is no longer trusted. Paths go out as [path].'); assert.equal(untrusted.peer.trusted, false);
    assert.equal(peers()[sara.key].trusted, false);
    // The daemon command does the same for the TUI's t key, for teammates only.
    const daemon = Object.assign(new PeerDaemon(), { me: loadIdentity() });
    assert.deepEqual(await daemon.command({ type: 'trust', key: sara.key }), { key: sara.key, trusted: true });
    assert.equal(peers()[sara.key].trusted, true);
    assert.deepEqual(await daemon.command({ type: 'untrust', key: sara.key }), { key: sara.key, trusted: false });
    await assert.rejects(daemon.command({ type: 'trust', key: 'd'.repeat(64) }), /Choose a teammate to trust\./);
    await assert.rejects(daemon.command({ type: 'trust', key: 'nope' }), /Choose a teammate to trust\./);
    // h and o in Chats: hold replies and auto-continue for a teammate, kept beside trust.
    assert.deepEqual(await daemon.command({ type: 'peerSetting', key: sara.key, name: 'holdReplies', on: true }), { key: sara.key, holdReplies: true });
    assert.deepEqual(await daemon.command({ type: 'peerSetting', key: sara.key, name: 'autoContinue', on: true }), { key: sara.key, autoContinue: true });
    assert.deepEqual([peers()[sara.key].holdReplies, peers()[sara.key].autoContinue, peers()[sara.key].trusted], [true, true, false]);
    assert.deepEqual(await daemon.command({ type: 'peerSetting', key: sara.key, name: 'holdReplies', on: false }), { key: sara.key, holdReplies: false });
    assert.deepEqual([peers()[sara.key].holdReplies, peers()[sara.key].autoContinue], [false, true]);
    await assert.rejects(daemon.command({ type: 'peerSetting', key: 'd'.repeat(64), name: 'holdReplies', on: true }), /Choose a teammate first\./);
    await assert.rejects(daemon.command({ type: 'peerSetting', key: sara.key, name: 'trusted', on: true }), /Choose hold replies or auto-continue, on or off\./);
    await assert.rejects(daemon.command({ type: 'peerSetting', key: sara.key, name: 'autoContinue', on: 'yes' }), /Choose hold replies or auto-continue, on or off\./);
    assert.equal(peers()[sara.key].trusted, false);
  });
});

test('ops another process writes to the log are pushed to connected teammates', t => {
  const crew = makeTeam(t), sara = crew.member.identity;
  withHome(crew.founder.home, () => {
    const pushes = [], daemon = Object.assign(new PeerDaemon(), { me: loadIdentity(), recheck: () => {} });
    daemon.sessions.set(sara.key, { key: sara.key, admitted: true, request: async (method, params) => { pushes.push([method, params]); return {}; } });
    daemon.forwardLocal();
    assert.equal(pushes.length, 0, 'the first tick only notes what is there');
    const { op } = appendOp(crew.teamId, makeOp(loadIdentity(), crew.teamId, 'relays', { keys: ['e'.repeat(64)] }));
    daemon.forwardLocal(); daemon.forwardLocal();
    assert.deepEqual(pushes, [['elu.roster.push', { teamId: crew.teamId, ops: [op] }]]);
  });
});

test('teammates\' saved status rows show only while they are online', t => {
  withHome(newHome(t), () => {
    const me = createIdentity({ name: 'ana' }), sara = 'b'.repeat(64), repoId = 'f'.repeat(64);
    const heartbeat = online => fs.writeFileSync(peerFile('state.json'), JSON.stringify({ running: true, pid: process.pid, at: new Date().toISOString(), key: me.key, rows: [], teams: [{ id: 'x', name: 'Core', members: [{ key: me.key, name: 'ana', online: true }, { key: sara, name: 'sara', online }] }] }));
    fs.mkdirSync(peerFile('status'), { recursive: true });
    fs.writeFileSync(peerFile('status', `${sara}.json`), JSON.stringify({ at: new Date(Date.now() - 86400000).toISOString(), rows: [{ repoId, handle: 'app', taskId: '7', label: 'editing', now: 'running', files: ['src/a.js'] }] }));
    heartbeat(false); assert.deepEqual(peer.teamAgents()[0].rows, []);
    heartbeat(true); assert.equal(peer.teamAgents()[0].rows.length, 1);
  });
});

// --- Network tests: hyperdht/testnet on 127.0.0.1, two homes, one daemon process each. ---
test('team create, invite and join over the network with a short code', async t => {
  const bootstrap = await testnet(t), ana = newHome(t), sara = newHome(t);
  const { teamId, code } = withHome(ana, () => { const me = createIdentity({ name: 'ana' }), made = createTeam(me, 'core'); return { teamId: made.id, code: createInvite(me, made.id, { hours: 1 }) }; });
  assert.match(code, /^[2-9a-hjkmnp-z]{4}-[2-9a-hjkmnp-z]{4}-[2-9a-hjkmnp-z]{4}$/);
  const saraKey = withHome(sara, () => createIdentity({ name: 'sara' }).key);
  enable(ana, bootstrap); enable(sara, bootstrap);
  // Sara starts looking before Ana's daemon is up, and keeps looking until it announces.
  const s = await daemon(t, sara, { conductor: false }), joining = run(sara, { type: 'join', code });
  await new Promise(resolve => setTimeout(resolve, 4000));
  const a = await daemon(t, ana, { conductor: false });
  // The joiner is told who admitted it, to check with the person who sent the code.
  assert.deepEqual(await joining, { id: teamId, name: 'core', inviter: { name: 'ana', fingerprint: a.key.slice(0, 8) } });
  assert.deepEqual(withHome(sara, () => head(teamId)), withHome(ana, () => head(teamId)));
  assert.deepEqual(withHome(ana, () => team(teamId)).members.map(m => m.name), ['ana', 'sara']);
  await until(() => online(ana, saraKey) && online(sara, a.key), 'teammates online after the join');
  // Each state.json names the version of the daemon that wrote it.
  assert.equal(state(ana).version, require('../package.json').version);
  const status = withHome(sara, () => peer.peerStatus());
  assert.equal(status.running, true); assert.equal(status.teams[0].members.find(m => m.key === a.key).path, 'direct');
  // A stopped daemon leaves its DHT routing table for the next start.
  await a.stop();
  const routing = read(ana, 'routing.json');
  assert.ok(Array.isArray(routing) && routing.length && routing.every(node => node.host && node.port));
  assert.equal(withHome(ana, () => peer.peerStatus()).running, false);
  void s;
});

test('a long code from 0.1.3 still joins over the network', async t => {
  const bootstrap = await testnet(t), ana = newHome(t), sara = newHome(t);
  const { teamId, code } = withHome(ana, () => { const me = createIdentity({ name: 'ana' }), made = createTeam(me, 'core'); return { teamId: made.id, code: longInvite(me, made.id).code }; });
  withHome(sara, () => createIdentity({ name: 'sara' }));
  enable(ana, bootstrap); enable(sara, bootstrap);
  const a = await daemon(t, ana, { conductor: false }); await daemon(t, sara, { conductor: false });
  assert.deepEqual(await run(sara, { type: 'join', code: `${code.slice(0, 200)}\n${code.slice(200)}` }), { id: teamId, name: 'core', inviter: { name: 'ana', fingerprint: a.key.slice(0, 8) } });
  assert.deepEqual(withHome(ana, () => team(teamId)).members.map(m => m.name), ['ana', 'sara']);
  await assert.rejects(run(sara, { type: 'join', code }), /already on this team/);
});

test('a joiner whose reply was lost joins again over the network with the same code', async t => {
  const bootstrap = await testnet(t), ana = newHome(t), sara = newHome(t);
  const { teamId, code } = withHome(ana, () => { const me = createIdentity({ name: 'ana' }), made = createTeam(me, 'core'); return { teamId: made.id, code: createInvite(me, made.id, { hours: 1 }) }; });
  const saraKey = withHome(sara, () => createIdentity({ name: 'sara' }).key);
  enable(ana, bootstrap); enable(sara, bootstrap);
  // Ana's daemon admits Sara, then drops the connection before its reply goes out.
  const a = await daemon(t, ana, { conductor: false, dropProveReply: true }); await daemon(t, sara, { conductor: false });
  await assert.rejects(run(sara, { type: 'join', code }), /disconnected/);
  assert.deepEqual(withHome(ana, () => team(teamId)).members.map(m => m.name), ['ana', 'sara'], 'admitted at the inviter');
  assert.equal(withHome(sara, () => team(teamId)), null, 'but not told so');
  // The same code again: Ana is still on its topic, and Sara gets the admit it missed.
  assert.deepEqual(await run(sara, { type: 'join', code }), { id: teamId, name: 'core', inviter: { name: 'ana', fingerprint: a.key.slice(0, 8) } });
  assert.equal(withHome(ana, () => readLog(teamId)).ops.filter(op => op.type === 'admit').length, 1);
  assert.deepEqual(withHome(sara, () => head(teamId)), withHome(ana, () => head(teamId)));
  await until(() => online(ana, saraKey) && online(sara, a.key), 'teammates online after the join');
});

// A daemon as 0.1.3 runs it, for the version check: a heartbeat with no version, and a
// shutdown honoured only while the saved setting says enabled false, unless told to ignore it.
const OLD_DAEMON = `const fs = require('fs'), path = require('path'), [dir, obey] = process.argv.slice(2);
// Written whole, as every daemon writes it (a rename): one read half way through a write is no daemon.
const beat = stopped => { const file = path.join(dir, 'state.json'); fs.writeFileSync(file + '.tmp', JSON.stringify({ running: !stopped, stopped, pid: process.pid, at: new Date().toISOString(), teams: [] })); fs.renameSync(file + '.tmp', file); };
beat(false);
setInterval(() => {
  beat(false);
  const folder = path.join(dir, 'commands');
  for (const name of fs.existsSync(folder) ? fs.readdirSync(folder) : []) {
    if (name.endsWith('.result.json')) continue;
    const file = path.join(folder, name); let command; try { command = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; } fs.rmSync(file, { force: true });
    const enabled = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')).enabled;
    if (command.type === 'shutdown' && obey === 'yes' && enabled === false) { beat(true); process.exit(0); }
  }
}, 100);`;
test('a daemon from another version is restarted when the daemon is started and before an invite, and one that does not stop is refused with what to do', { timeout: 180000 }, async t => {
  // Added first, so it runs before the home is removed and the testnet goes.
  const exits = []; let home = null;
  t.after(async () => { for (const kill of exits) await kill(); if (home) await withHome(home, async () => { if (peer.peerStatus().running) await stopCurrent().catch(() => {}); }); });
  const bootstrap = await testnet(t), version = require('../package.json').version; home = peerHome(t);
  const me = createIdentity({ name: 'ana' }), made = createTeam(me, 'core'); enable(home, bootstrap);
  const script = path.join(path.dirname(home), 'old-daemon.cjs'); fs.writeFileSync(script, OLD_DAEMON);
  const old = async obey => {
    const child = spawn(process.execPath, [script, peerFile(), obey], { stdio: 'ignore' });
    const exited = new Promise(resolve => child.once('exit', resolve)); exits.push(() => { child.kill('SIGKILL'); return exited; });
    await until(() => peer.peerStatus().running, 'the old daemon running', 10000);
    return { child, exited };
  };
  const current = () => { const status = peer.peerStatus(); return status.running && !status.stale && state(home)?.version === version; };
  async function stopCurrent() {
    const pid = state(home)?.pid; peer.stopPeer();
    await until(() => !peer.peerStatus().running && !(() => { try { process.kill(pid, 0); return true; } catch { return false; } })(), 'the daemon stopped', 20000);
  }
  // Starting with an old daemon running: it is shut down and this version's starts. The old
  // one is told with enabled false, which this version's ignores.
  savePeerSettings({ enabled: true });
  const first = await old('yes');
  assert.equal(peer.peerStatus().stale, true);
  assert.equal(await peer.startPeer(), true);
  await first.exited; await until(current, 'this version\'s daemon running', 30000);
  assert.equal(peer.peerSettings().enabled, false);
  await stopCurrent();
  // An invite with an old daemon running: restarted first, and the new one announces the code's topic.
  const second = await old('yes');
  const code = await peer.createInvite(made.id, { hours: 1 });
  assert.ok(current(), 'the new daemon is running when the invite is made, so the CLI says to stay online');
  await second.exited;
  await until(() => fs.readFileSync(peerFile('daemon.log'), 'utf8').includes(`invite topic ${inviteKeys(code).topic.slice(0, 8)} announced`), 'the topic announced', 30000);
  await stopCurrent();
  // One that ignores the shutdown: refused with what to do, and no invite is made.
  const stubborn = await old('no'), before = fs.readFileSync(teamPath(made.id, 'invites.json'), 'utf8');
  await assert.rejects(peer.createInvite(made.id, { hours: 1 }), /The peer daemon of another version of ELU did not stop\. Wait a moment, then try again\./);
  assert.equal(fs.readFileSync(teamPath(made.id, 'invites.json'), 'utf8'), before);
  assert.equal(stubborn.child.exitCode, null);
});

test('the daemon\'s teamLeave pushes the leave to the teammates online and stops on no team; one that hears it was removed from its last team stops too', async t => {
  const crew = makeTeam(t), ana = crew.founder.identity, sara = crew.member.identity, pushed = [], closed = [], exits = [];
  // The member, with the founder connected, and a project that is the team's.
  await withHome(crew.member.home, async () => {
    const { root } = registeredProject(t), row = shareWith(root, { teams: [crew.teamId] }); setTeamProject(crew.teamId, row.handle);
    const daemon = Object.assign(new PeerDaemon({ conductor: () => {}, onExit: () => exits.push('sara') }), { me: sara, node: { dial: () => {}, leave: () => {} } });
    daemon.sessions.set(ana.key, { key: ana.key, admitted: true, request: async (method, params) => { pushed.push({ method, params }); return { added: 1, rejected: 0 }; }, close: reason => closed.push(reason) });
    assert.deepEqual(await daemon.command({ type: 'teamLeave', team: crew.teamId }), { team: crew.teamId, name: 'core', told: true, stopping: true });
    assert.equal(peer.leaveUnheard(), false, 'the founder took the leave, so nothing is left to tell');
    assert.equal(pushed.length, 1); assert.equal(pushed[0].method, 'elu.roster.push');
    assert.deepEqual(pushed[0].params.ops.map(op => [op.type, op.by]), [['leave', sara.key]]);
    assert.deepEqual(closed, ['no longer a teammate'], 'the connection closes after the push');
    assert.equal(peer.onTeam(), false); assert.equal(peer.peerWanted(), false);
    assert.deepEqual(peer.teamProjects(), {}, 'no project is the team\'s any more'); assert.deepEqual(peer.shares()[0].teams, [], 'and the share is open to no team');
    await new Promise(resolve => setImmediate(resolve));
    await assert.rejects(daemon.command({ type: 'teamLeave', team: crew.teamId }), /Choose one of your teams\./);
  });
  assert.deepEqual(exits, ['sara']);
  // The founder takes the leave in, cannot leave, lets sara back in and removes her: still on
  // the team, the founder's daemon keeps running.
  let back = [], removal = null;
  await withHome(crew.founder.home, async () => {
    assert.equal(merge(crew.teamId, pushed[0].params.ops).added.length, 1);
    assert.deepEqual(team(crew.teamId).members.filter(m => m.key === sara.key).map(m => [m.removed, m.left]), [[true, true]]);
    const daemon = Object.assign(new PeerDaemon({ conductor: () => {}, onExit: () => exits.push('ana') }), { me: ana });
    await assert.rejects(daemon.command({ type: 'teamLeave', team: crew.teamId }), /You made core, so you cannot leave it\./);
    redeemCode(createInvite(ana, crew.teamId, { hours: 1 }), sara.key, 'sara'); back = readLog(crew.teamId).ops;
    assert.deepEqual(await daemon.command({ type: 'teamRemove', team: crew.teamId, key: sara.key }), { team: crew.teamId, name: 'core', key: sara.key, member: 'sara' });
    removal = readLog(crew.teamId).ops.at(-1); assert.equal(removal.type, 'remove');
    await new Promise(resolve => setImmediate(resolve));
  });
  assert.deepEqual(exits, ['sara']);
  // Sara is back on the team, then hears she was removed from it: on no team, her daemon stops.
  await withHome(crew.member.home, async () => {
    merge(crew.teamId, back); assert.equal(peer.onTeam(), true);
    const daemon = Object.assign(new PeerDaemon({ conductor: () => {}, onExit: () => exits.push('sara again') }), { me: sara });
    assert.deepEqual(daemon.extensions()['elu.roster.push']({ teamId: crew.teamId, ops: [removal] }, { key: ana.key }), { added: 1, rejected: 0 });
    // It stops a moment after its answer, so the answer is not lost to the close.
    await new Promise(resolve => setTimeout(resolve, 300)); await new Promise(resolve => setImmediate(resolve));
    assert.equal(peer.onTeam(), false);
  });
  assert.deepEqual(exits, ['sara', 'sara again']);
});

// The daemon of a member, as a test drives it: dials and leaves are recorded, and nothing connects.
const memberDaemon = (me, exits, dials = []) => Object.assign(new PeerDaemon({ conductor: () => {}, onExit: () => exits.push(me.name) }), { me, node: { dial: key => dials.push(key), leave: () => {} } });

test('a leave no teammate heard keeps the daemon running and dialling them; the first to connect is given it, and then the daemon stops', async t => {
  const crew = makeTeam(t), ana = crew.founder.identity, sara = crew.member.identity, exits = [], dials = [];
  const founderIds = withHome(crew.founder.home, () => readLog(crew.teamId).ops.map(op => op.id));
  // The founder's hello to sara: it still lists the team, since its log has her on it.
  const hello = withHome(crew.founder.home, () => Object.assign(new PeerDaemon({ conductor: () => {} }), { me: ana }).hello(sara.key));
  assert.deepEqual(hello.teams.map(row => row.id), [crew.teamId]);
  const pushed = [];
  await withHome(crew.member.home, async () => {
    const daemon = memberDaemon(sara, exits, dials);
    // Nobody is connected: the leave is written and noted as unheard, and the daemon does not stop.
    assert.deepEqual(await daemon.command({ type: 'teamLeave', team: crew.teamId }), { team: crew.teamId, name: 'core', told: false, stopping: false });
    assert.equal(peer.onTeam(), false); assert.equal(peer.leaveUnheard(), true); assert.equal(peer.peerWanted(), true);
    assert.deepEqual([...new Set(dials)], [ana.key], 'it dials the founder');
    assert.equal(daemon.idle(Date.now() + 3600000), false); assert.equal(daemon.alone(), false);
    // The founder connects. Its hello says it still counts sara in, so the connection only brings it up to date.
    const session = { key: ana.key, state: 'open', remoteHello: hello, close: () => {},
      request: async (method, params) => { pushed.push({ method, params }); return method === 'elu.roster.get' ? { teamId: crew.teamId, ids: founderIds } : { added: params.ops.length, rejected: 0 }; } };
    assert.equal(daemon.admit(hello, session), 'member'); assert.equal(session.departed, true);
    await daemon.sync(session);
    assert.deepEqual(pushed.map(row => row.method), ['elu.roster.get', 'elu.roster.push']);
    assert.deepEqual(pushed[1].params.ops.map(op => [op.type, op.by]), [['leave', sara.key]]);
    assert.equal(peer.leaveUnheard(), false); assert.equal(peer.peerWanted(), false);
    await new Promise(resolve => setImmediate(resolve));
  });
  assert.deepEqual(exits, ['sara'], 'with nothing left to tell, it stops');
  await withHome(crew.founder.home, async () => {
    assert.equal(merge(crew.teamId, pushed[1].params.ops).added.length, 1);
    assert.equal(team(crew.teamId).members.find(m => m.key === sara.key).left, true);
  });
});

test('an unheard leave goes with the invite proof, so the inviter lets the member back in; one whose teammates all count it out already is dropped', async t => {
  const crew = makeTeam(t), ana = crew.founder.identity, sara = crew.member.identity, exits = [];
  const sent = await withHome(crew.member.home, async () => {
    const daemon = memberDaemon(sara, exits);
    assert.equal((await daemon.command({ type: 'teamLeave', team: crew.teamId })).told, false);
    const list = daemon.exitsFor(ana.key);
    assert.deepEqual(list.map(row => [row.teamId, row.ops.at(-1).type, row.ops.at(-1).by]), [[crew.teamId, 'leave', sara.key]]);
    assert.deepEqual(daemon.exitsFor('f'.repeat(64)), [], 'only for a former teammate');
    return list;
  });
  await withHome(crew.founder.home, async () => {
    const daemon = memberDaemon(ana, exits);
    const prove = (exitsSent) => {
      const code = createInvite(ana, crew.teamId, { hours: 1 }), keys = inviteKeys(code), row = openInvites([crew.teamId]).find(x => x.topic === keys.topic);
      const fields = { topic: row.topic, joinerNonce: 'a'.repeat(64), inviterNonce: 'b'.repeat(64), inviter: ana.key, joiner: sara.key };
      return daemon.extensions()['elu.invite.prove']({ proof: joinerProof(keys.seed, fields), name: 'sara', ...(exitsSent ? { exits: exitsSent } : {}) }, { key: sara.key, invite: { row, fields }, close: () => {} });
    };
    // Without the leave, the founder still has her on the team; an entry for another team is not taken.
    assert.throws(() => prove(null), /You are already on this team\./);
    assert.throws(() => prove([{ teamId: 'e'.repeat(64), ops: sent[0].ops }]), /You are already on this team\./);
    const back = prove(sent);
    assert.equal(back.teamId, crew.teamId);
    const mine = team(crew.teamId).members.find(m => m.key === sara.key);
    assert.deepEqual([mine.removed, mine.role], [false, 'member']);
    assert.ok(readLog(crew.teamId).ops.some(op => op.type === 'leave' && op.by === sara.key), 'the leave came first');
    await new Promise(resolve => setImmediate(resolve));
  });
  // Back on the team, sara's unheard leave is moot.
  await withHome(crew.member.home, async () => {
    const daemon = memberDaemon(sara, exits);
    merge(crew.teamId, withHome(crew.founder.home, () => readLog(crew.teamId).ops)); daemon.heard(crew.teamId);
    assert.equal(peer.onTeam(), true); assert.equal(peer.leaveUnheard(), false);
    assert.equal(fs.readFileSync(peerFile('unheard.json'), 'utf8').trim(), '[]');
    // She leaves again, unheard; the founder has removed her meanwhile, so its hello leaves the team out: nobody needs the leave.
    assert.equal((await daemon.command({ type: 'teamLeave', team: crew.teamId })).told, false);
    assert.equal(peer.leaveUnheard(), true);
    assert.equal(daemon.admit({ teams: [] }, { key: ana.key }), null);
    assert.equal(peer.leaveUnheard(), false); assert.equal(peer.peerWanted(), false);
    await new Promise(resolve => setImmediate(resolve)); await new Promise(resolve => setImmediate(resolve));
  });
  assert.deepEqual(exits, ['sara']);
});

test('elu team leave and remove start the daemon for them, and a member on no team after a leave stops it; elu peer off and elu peer uninstall stop it from any folder; elu peers stops an older version\'s daemon on no team', { timeout: 240000 }, async t => {
  const exits = [], homes = [];
  // Set before the homes are made, so it runs before they are removed: each daemon is stopped
  // and waited for. One still writing its files would leave its home not empty.
  t.after(async () => {
    for (const kill of exits) await kill();
    for (const h of homes) {
      const pid = state(h)?.pid, ended = () => { try { process.kill(pid, 0); return false; } catch { return true; } };
      withHome(h, () => { if (peer.peerStatus().running) peer.stopPeer(); });
      await until(() => !withHome(h, () => peer.peerStatus().running) && (!pid || ended()), 'the daemon stopped before its home is removed', 30000).catch(() => {});
    }
  });
  const crew = makeTeam(t), home = crew.member.home, founderHome = crew.founder.home; homes.push(home, founderHome);
  const bootstrap = await testnet(t); enable(home, bootstrap); enable(founderHome, bootstrap);
  // The login item lives under HOME on macOS: a scratch one, so nothing of this machine's is touched.
  const previous = process.env.HOME; process.env.HOME = path.dirname(home);
  t.after(() => { if (previous === undefined) delete process.env.HOME; else process.env.HOME = previous; });
  const gone = pid => { try { process.kill(pid, 0); return false; } catch { return true; } };
  const stopped = async (where, label) => { const pid = state(where)?.pid; await until(() => !withHome(where, () => peer.peerStatus().running) && (!pid || gone(pid)), label, 30000); };
  // elu peer off, the owner's own stop: the running daemon stops.
  await withHome(home, async () => {
    await peer.ensurePeer();
    const off = await peerCli(['peer', 'off'], {});
    assert.deepEqual(off, { peerStopped: true, message: 'The peer daemon stopped. It starts again when you open ELU while you are on a team.' });
  });
  await stopped(home, 'the daemon stopped by peer off');
  await withHome(home, async () => {
    // elu peer uninstall: no login item here, and the daemon stops.
    await peer.ensurePeer();
    const uninstalled = await peerCli(['peer', 'uninstall'], {});
    assert.equal(uninstalled.peerStopped, true); assert.equal(uninstalled.message, 'The peer daemon no longer starts at login, and it stopped.');
  });
  await stopped(home, 'the daemon stopped by peer uninstall');
  // elu team leave on the last team, with the founder offline: the daemon is started for it,
  // nobody is there to hear it, so it keeps running for the leave.
  const left = await withHome(home, () => peerCli(['team', 'leave'], {}));
  assert.equal(left.message, 'You left core. No teammate was online, so the first one to connect is told.');
  assert.equal(left.told, false);
  await withHome(home, async () => {
    assert.equal(peer.onTeam(), false); assert.equal(peer.peerWanted(), true); assert.equal(peer.peerStatus().running, true);
    await assert.rejects(peerCli(['team', 'leave'], {}), /Create a team first/);
  });
  // The founder comes online: sara's daemon gives it the leave, and with nothing left to tell, exits.
  await withHome(founderHome, () => peer.ensurePeer());
  await until(() => withHome(founderHome, () => team(crew.teamId).members.find(m => m.key === crew.member.identity.key).left === true), 'the founder has the leave', 90000);
  await stopped(home, 'the daemon exited once the leave was heard');
  withHome(home, () => { assert.equal(peer.leaveUnheard(), false); assert.equal(peer.peerWanted(), false); });
  // elu team remove: the founder's daemon keeps running on the team. Sara is let back in first.
  await withHome(founderHome, async () => {
    redeemCode(createInvite(crew.founder.identity, crew.teamId, { hours: 1 }), crew.member.identity.key, 'sara');
    const removed = await peerCli(['team', 'remove', 'sara'], {});
    assert.equal(removed.message, 'Removed sara from core. A new invite brings them back.');
    assert.equal(team(crew.teamId).members.find(m => m.key === crew.member.identity.key).removed, true);
    assert.equal(peer.peerStatus().running, true);
  });
  // A daemon of 0.1.5 left running on no team: elu peers stops it and starts none.
  await withHome(home, async () => {
    const script = path.join(path.dirname(home), 'old-daemon.cjs'); fs.writeFileSync(script, OLD_DAEMON);
    const child = spawn(process.execPath, [script, peerFile(), 'yes'], { stdio: 'ignore' }), exited = new Promise(resolve => child.once('exit', resolve));
    exits.push(() => { child.kill('SIGKILL'); return exited; });
    await until(() => withHome(home, () => peer.peerStatus().running && peer.peerStatus().stale), 'the old daemon running', 10000);
    const listed = await peerCli(['peers'], {});
    assert.match(listed.message, /^No team yet\. \d+ peer items?\./);
    await exited; await new Promise(resolve => setTimeout(resolve, 1500));
    assert.equal(peer.peerStatus().running, false, 'nothing started in its place');
    await assert.rejects(peerCli(['ask', '@ana', 'hi'], {}), /No team yet\. Create one with elu team create NAME, or join one with elu join CODE\./);
  });
});

test('a teammate the other side has not heard of proves it in the hello, and each side then pushes the roster ops the other lacks', async t => {
  const bootstrap = await testnet(t), founder = newHome(t), bea = newHome(t), cy = newHome(t);
  const beaKey = withHome(bea, () => createIdentity({ name: 'bea' }).key), cyKey = withHome(cy, () => createIdentity({ name: 'cy' }).key);
  const danKey = withHome(newHome(t), () => createIdentity({ name: 'dan' }).key);
  const { teamId, early, all } = withHome(founder, () => {
    const me = createIdentity({ name: 'ana' }), made = createTeam(me, 'core');
    const admit = (key, name) => redeemCode(createInvite(me, made.id, { hours: 1 }), key, name);
    admit(cyKey, 'cy'); const early = readLog(made.id).ops;
    admit(beaKey, 'bea'); admit(danKey, 'dan');
    return { teamId: made.id, early, all: readLog(made.id).ops };
  });
  // Cy joined before Bea and has heard nothing since, and made a channel Bea has not seen. Ana is away.
  withHome(cy, () => { merge(teamId, early); setChannel(loadIdentity(), teamId, { name: 'notes', members: [cyKey] }); });
  withHome(bea, () => merge(teamId, all));
  enable(bea, bootstrap); enable(cy, bootstrap);
  await daemon(t, bea, { conductor: false }); await daemon(t, cy, { conductor: false });
  const ids = home => withHome(home, () => readLog(teamId).ops.map(op => op.id).sort().join());
  await until(() => ids(bea).split(',').length === 5 && ids(bea) === ids(cy), 'both logs whole', 60000);
  assert.deepEqual(withHome(cy, () => team(teamId)).members.map(m => m.name), ['ana', 'cy', 'bea', 'dan']);
  assert.deepEqual(withHome(bea, () => team(teamId)).channels.map(row => row.name), ['notes']);
});

test('an accepted question is answered in its thread: the reply goes at once and no session is listed', async t => {
  const { ana, sara, side } = await pair(t);
  await daemon(t, ana.home, { conductor: false }); await daemon(t, sara.home, { env: side.env });
  await connected(ana, sara);
  const QUESTION = 'Where is coupon normalization?';
  const { askId } = await run(ana.home, { type: 'ask', to: 'sara', text: QUESTION });
  const incoming = await until(() => item(sara.home, 'incoming'), 'incoming ask');
  await run(sara.home, { type: 'accept', id: incoming.id });
  const answered = await until(() => askRecord(ana.home, askId)?.state === 'answered' && askRecord(ana.home, askId), 'answer at the asker with no approve step');
  assert.match(answered.answer.text, /add multiple agents/);
  const replied = await until(() => item(sara.home, 'replied'), 'the reply in Sara\'s thread');
  assert.equal(replied.threadId, answered.threadId); assert.match(replied.text, /add multiple agents/);
  assert.equal(item(sara.home, 'held'), undefined);
  // Sara's run keeps its record, but Sessions lists no session for a question.
  const projects = withHome(sara.home, () => dashboardSnapshot().projects);
  assert.ok(projects.flatMap(project => project.tasks).some(task => task.origin?.kind === 'ask'), 'the run kept its record');
  assert.deepEqual(boardRows(projects).filter(row => row.kind !== 'peer').map(row => row.label), []);
  // Each side reads the thread as a chat.
  const said = home => withHome(home, () => peer.threadMessages(answered.threadId)).map(m => [m.from, m.text]);
  assert.deepEqual(said(sara.home), [['peer', QUESTION], ['me', answered.answer.text]]);
  assert.deepEqual(said(ana.home), [['me', QUESTION], ['peer', answered.answer.text]]);
});

test('an ask waits, runs read-only after accept, is held when Sara holds replies, and reaches the asker on approve', async t => {
  const { ana, sara, side } = await pair(t);
  withHome(sara.home, () => savePeerPolicy(ana.identity.key, { holdReplies: true }));
  await daemon(t, ana.home, { conductor: false }); await daemon(t, sara.home, { env: side.env });
  await connected(ana, sara);
  const QUESTION = 'Where is coupon normalization?';
  const { askId } = await run(ana.home, { type: 'ask', to: 'sara', text: QUESTION });
  const incoming = await until(() => item(sara.home, 'incoming'), 'incoming ask');
  assert.equal(incoming.name, 'ana'); assert.equal(incoming.project, 'app'); assert.equal(incoming.text, QUESTION);
  assert.equal(incoming.request, 'ask'); assert.equal(incoming.trusted, false); assert.equal(incoming.requestId, null);
  assert.deepEqual(withHome(sara.home, () => pendingRequests(side.root)), [], 'nothing is queued until Sara decides');
  await until(() => askRecord(ana.home, askId)?.state === 'submitted', 'asker sees SUBMITTED');

  await run(sara.home, { type: 'accept', id: incoming.id });
  const row = await until(() => withHome(sara.home, () => pendingRequests(side.root)).find(r => r.origin?.a2aTaskId === incoming.taskId), 'the queued request');
  assert.ok(['queued', 'starting', 'running', 'done'].includes(row.state), row.state); assert.equal(row.readOnly, true);
  assert.equal(row.context, QUESTION); assert.doesNotMatch(row.goal, /coupon/, 'the remote text never becomes the goal');
  const held = await until(() => item(sara.home, 'held'), 'held reply');
  assert.match(held.text, /add multiple agents/); assert.equal(held.blocked, false);
  const calls = fs.readFileSync(side.fake.calls, 'utf8').trim().split('\n').map(JSON.parse).filter(c => c.vendor === 'claude' && c.args.includes('--json-schema'));
  assert.ok(calls.length >= 1);
  const args = calls.at(-1).args;
  assert.ok(args.includes('--tools')); assert.doesNotMatch(args[args.indexOf('--tools') + 1], /Write|Edit|Bash/, 'the peer run is read-only with no commands');
  assert.equal(args[args.indexOf('--max-budget-usd') + 1], '0.5');
  await until(() => askRecord(ana.home, askId)?.state === 'held', 'asker sees the held state');

  await run(sara.home, { type: 'approve', id: held.id });
  const answered = await until(() => askRecord(ana.home, askId)?.state === 'answered' && askRecord(ana.home, askId), 'answer at the asker');
  assert.match(answered.answer.text, /add multiple agents/);
  const served = records(sara.home).find(r => r.task.id === answered.taskId);
  assert.equal(served.task.status.state, 'TASK_STATE_COMPLETED'); assert.equal(served.task.artifacts[0].name, 'Answer');
  const lines = withHome(sara.home, () => thread(answered.threadId));
  assert.ok(verifyThread(lines)); assert.deepEqual(lines.map(l => l.dir), ['in', 'local', 'out']);

  // A resend of the same message (the first reply was lost) returns the original task.
  withHome(ana.home, () => fs.writeFileSync(peerFile('asks', `${askId}.json`), JSON.stringify({ ...answered, state: 'pending', taskId: null, answer: null, nextAt: 0 })));
  await until(() => askRecord(ana.home, askId)?.state === 'answered', 'resent ask answered again');
  assert.equal(askRecord(ana.home, askId).taskId, answered.taskId);
  assert.equal(records(sara.home).length, 1, 'no second task for the same message');

  // Caps: with one message per thread, a second ask in the thread is rejected with the reason.
  withHome(sara.home, () => savePeerSettings({ caps: { threadMessages: 1 } }));
  const second = await run(ana.home, { type: 'ask', to: 'sara', text: 'And the tests?', threadId: answered.threadId });
  const rejected = await until(() => askRecord(ana.home, second.askId)?.state === 'rejected' && askRecord(ana.home, second.askId), 'capped ask rejected');
  assert.match(rejected.reason, /message limit/);
  assert.equal(item(ana.home, 'rejected').text, rejected.reason);
});

test('an asker offline during the run gets the answer through GetTask on reconnect', async t => {
  const { ana, sara, side } = await pair(t);
  withHome(sara.home, () => savePeerPolicy(ana.identity.key, { holdReplies: true }));
  const first = await daemon(t, ana.home, { conductor: false }); await daemon(t, sara.home, { env: side.env });
  await connected(ana, sara);
  const { askId } = await run(ana.home, { type: 'ask', to: 'sara', text: 'Which file builds the coupon?' });
  const incoming = await until(() => item(sara.home, 'incoming'), 'incoming ask');
  // Under load the SendMessage reply can reach the asker after the ask shows at sara.
  await until(() => askRecord(ana.home, askId)?.state === 'submitted', 'asker sees SUBMITTED');
  await first.stop();
  await run(sara.home, { type: 'accept', id: incoming.id });
  const held = await until(() => item(sara.home, 'held'), 'held reply');
  await run(sara.home, { type: 'approve', id: held.id });
  assert.equal(records(sara.home)[0].task.status.state, 'TASK_STATE_COMPLETED');
  assert.equal(askRecord(ana.home, askId).state, 'submitted', 'the asker was offline');
  assert.equal(item(ana.home, 'asked').state, 'submitted');
  await daemon(t, ana.home, { conductor: false });
  const answered = await until(() => askRecord(ana.home, askId)?.state === 'answered' && askRecord(ana.home, askId), 'answer after reconnect');
  assert.match(answered.answer.text, /add multiple agents/);
  assert.equal(item(ana.home, 'answer').id, `answer:${askId}`);
});

test('a member removed while away is told so at admission, and served nothing', async t => {
  const { crew, ana, sara, side } = await pair(t);
  // Sara is removed while she is away, so her log still says she is a member.
  withHome(ana.home, () => appendOp(crew.teamId, makeOp(loadIdentity(), crew.teamId, 'remove', { key: sara.identity.key })));
  // After it, dan joins and gets a channel: Sara is told she is out, and nothing written since.
  const dan = 'd'.repeat(64);
  const later = withHome(ana.home, () => { const op = redeemCode(createInvite(loadIdentity(), crew.teamId, { hours: 1 }), dan, 'dan'); return [op.id, setChannel(loadIdentity(), crew.teamId, { name: 'later', members: [ana.identity.key, dan] }).op.id]; });
  await daemon(t, ana.home, { conductor: false }); const hers = await daemon(t, sara.home, { env: side.env });
  // Ana's machine pushes her the removal on that connection and nothing else: her machine then
  // shows no team, and on no team her daemon stops.
  await until(() => withHome(sara.home, () => team(crew.teamId)).members.find(m => m.key === sara.identity.key).removed, 'the removal at sara');
  await until(() => state(sara.home)?.teams?.length === 0, 'no team at sara');
  await until(() => hers.child.exitCode !== null, 'sara\'s daemon stops on no team');
  const log = withHome(ana.home, () => fs.readFileSync(peerFile('daemon.log'), 'utf8'));
  assert.ok(log.includes(`telling ${sara.identity.key.slice(0, 8)} about a team`), log);
  assert.equal(records(ana.home).length, 0);
  assert.equal(online(sara.home, ana.identity.key), false); assert.equal(online(ana.home, sara.identity.key), false);
  assert.ok(!withHome(ana.home, () => team(crew.teamId)).members.find(m => m.key === sara.identity.key && !m.removed));
  const ids = withHome(sara.home, () => readLog(crew.teamId).ops.map(op => op.id));
  for (const id of later) assert.ok(!ids.includes(id), 'nothing after her removal');
  assert.ok(!withHome(sara.home, () => team(crew.teamId)).members.some(m => m.key === dan));
});

test('leaving and removing reach the teammates online, and the same key joins again with a new code', async t => {
  const { crew, ana, sara, side } = await pair(t);
  const a = await daemon(t, ana.home, { conductor: false }); let hers = await daemon(t, sara.home, { env: side.env });
  await connected(ana, sara);
  // The founder cannot leave; Sara cannot remove anyone.
  await assert.rejects(run(ana.home, { type: 'teamLeave', team: crew.teamId }), /You made core, so you cannot leave it\./);
  await assert.rejects(run(sara.home, { type: 'teamRemove', team: crew.teamId, key: ana.identity.key }), /Only an admin of core/);
  // Sara leaves: Ana's machine gets the op at once, and Sara's no longer lists the team or its project.
  withHome(sara.home, () => setTeamProject(crew.teamId, 'app'));
  assert.deepEqual(await run(sara.home, { type: 'teamLeave', team: crew.teamId }), { team: crew.teamId, name: 'core', told: true, stopping: true });
  await until(() => withHome(ana.home, () => team(crew.teamId)).members.find(m => m.key === sara.identity.key)?.left, `the leave at ana\n${a.log()}`);
  await until(() => state(sara.home)?.teams?.length === 0 && !state(ana.home)?.teams[0].members.some(m => m.key === sara.identity.key), 'both heartbeats');
  assert.deepEqual(read(sara.home, 'team-projects.json'), {});
  // On no team, her daemon stops; a join starts one again.
  await until(() => hers.child.exitCode !== null, 'sara\'s daemon stops after the leave');
  hers = await daemon(t, sara.home, { env: side.env });
  // A new code brings the same key back.
  const code = withHome(ana.home, () => createInvite(ana.identity, crew.teamId, { hours: 1 }));
  assert.deepEqual(await run(sara.home, { type: 'join', code }, 120000), { id: crew.teamId, name: 'core', inviter: { name: 'ana', fingerprint: ana.identity.key.slice(0, 8) } });
  await until(() => online(ana.home, sara.identity.key) && online(sara.home, ana.identity.key), 'online again');
  assert.equal(read(sara.home, 'team-projects.json')?.[crew.teamId], undefined, 'coming back shares nothing');
  // Ana removes her: Sara's machine gets it too, and then she joins once more.
  const removed = await run(ana.home, { type: 'teamRemove', team: crew.teamId, key: sara.identity.key });
  assert.deepEqual(removed, { team: crew.teamId, name: 'core', key: sara.identity.key, member: 'sara' });
  await until(() => withHome(sara.home, () => team(crew.teamId)).members.find(m => m.key === sara.identity.key)?.removed && state(sara.home)?.teams?.length === 0, 'the removal at sara');
  await until(() => hers.child.exitCode !== null, 'sara\'s daemon stops after the removal');
  hers = await daemon(t, sara.home, { env: side.env });
  const again = withHome(ana.home, () => createInvite(ana.identity, crew.teamId, { hours: 1 }));
  // The code she came back with is still in its retry window, but its admit no longer stands.
  // The refusal is followed at once by the close, so her side may see either.
  await assert.rejects(run(sara.home, { type: 'join', code }, 120000), /already used|disconnected/);
  assert.equal(withHome(ana.home, () => readLog(crew.teamId)).ops.at(-1).type, 'remove', 'nothing written for the old code');
  assert.ok(withHome(ana.home, () => team(crew.teamId)).members.find(m => m.key === sara.identity.key).removed);
  assert.equal(online(ana.home, sara.identity.key), false);
  await run(sara.home, { type: 'join', code: again }, 120000);
  await until(() => online(ana.home, sara.identity.key) && online(sara.home, ana.identity.key), 'online after the second return');
  assert.deepEqual(withHome(ana.home, () => team(crew.teamId)).members.map(m => [m.name, m.removed]), [['ana', false], ['sara', false]]);
  await until(() => JSON.stringify(withHome(ana.home, () => head(crew.teamId))) === JSON.stringify(withHome(sara.home, () => head(crew.teamId))), 'the same log on both');
});

// Of two connections that cross, the swarm keeps the one the higher key dialled. The inviter's
// computer still dialled the member who left, from before her leave reached it; with the inviter's
// key the higher, that dial won over hers on the code's topic, she refused it as not a teammate,
// and her join gave up after a minute. The leave now ends that dial where it reaches, and a join
// takes a computer it found on the topic whichever side's connection the swarm keeps.
test('a member who left joins again at once with a new code when the inviter\'s key is the higher one', async t => {
  const bootstrap = await testnet(t); let crew;
  do crew = makeTeam(t); while (crew.founder.identity.key < crew.member.identity.key);
  const ana = crew.founder, sara = crew.member;
  enable(ana.home, bootstrap); enable(sara.home, bootstrap);
  await daemon(t, ana.home, { conductor: false }); let hers = await daemon(t, sara.home, { conductor: false });
  await connected(ana, sara);
  // Ana's first dial to her failed while her computer was still starting. The swarm dials a peer
  // whose last try was over a second ago again whenever a connection closes, so Sara's computer
  // closing theirs on her leave starts a new dial from Ana's, before the leave has reached it.
  await new Promise(resolve => setTimeout(resolve, 2000));
  assert.equal((await run(sara.home, { type: 'teamLeave', team: crew.teamId })).told, true);
  await until(() => hers.child.exitCode !== null, 'sara\'s daemon stops after the leave');
  const log = () => withHome(sara.home, () => fs.readFileSync(peerFile('daemon.log'), 'utf8')), before = log().length;
  hers = await daemon(t, sara.home, { conductor: false });
  const code = withHome(ana.home, () => createInvite(ana.identity, crew.teamId, { hours: 1 }));
  assert.deepEqual(await run(sara.home, { type: 'join', code }, 120000), { id: crew.teamId, name: 'core', inviter: { name: 'ana', fingerprint: ana.identity.key.slice(0, 8) } });
  await until(() => online(ana.home, sara.identity.key) && online(sara.home, ana.identity.key), 'online again');
  assert.doesNotMatch(log().slice(before), new RegExp(`closed ${ana.identity.key.slice(0, 8)}: not a teammate`), 'the inviter\'s computer no longer dials her');
});

test('a key left is not dialled again: a retry the swarm had queued for it ends before it connects', async t => {
  const bootstrap = await testnet(t), stops = running.get(t);
  const ana = await createNode({ identity: { seed: crypto.randomBytes(32) }, bootstrap, nodes: [] }); stops.push(() => ana.swarm.destroy());
  const seed = crypto.randomBytes(32), key = ana.keyPair(seed).publicKey.toString('hex');
  // Sara's computer is off: the dial fails, and the swarm queues another try a few seconds on.
  ana.dial(key);
  await until(() => ana.dialOf(key)?.endedAt, 'the first try');
  // She is no longer a teammate, and her computer comes up before that try.
  ana.leave(key);
  const sara = await createNode({ identity: { seed }, bootstrap, nodes: [] }); stops.push(() => sara.swarm.destroy());
  const came = []; sara.on('connection', (socket, from) => came.push(from));
  await sara.listen();
  await new Promise(resolve => setTimeout(resolve, 12000));
  assert.deepEqual(came, [], 'nothing reached her');
});

test('review over the network, a handoff that waits for accept, and status rows with an overlap', async t => {
  const { ana, sara, side } = await pair(t, { origin: ORIGIN });
  const mine = withHome(ana.home, () => { const p = registeredProject(t, { origin: ORIGIN }); share(p.root, { handle: 'web' }); return p; });
  liveTask(mine.root, { goal: 'Trim coupon codes' });
  liveTask(side.root, { goal: 'Uppercase coupons\nand more', files: { 'src/coupon.mjs': 'export const normalize = (value) => value.toUpperCase();\n', 'README.md': 'x\n' } });
  withHome(sara.home, () => savePeerPolicy(ana.identity.key, { autoAccept: true, holdReplies: true }));
  await daemon(t, ana.home, { conductor: false }); await daemon(t, sara.home, { env: side.env });
  await connected(ana, sara);

  const agents = await until(() => { const rows = withHome(ana.home, () => peer.teamAgents()); return rows[0]?.rows.length && rows; }, 'teammate status rows');
  assert.equal(agents[0].name, 'sara'); assert.equal(agents[0].online, true);
  assert.deepEqual(agents[0].rows[0], { repoId: agents[0].rows[0].repoId, handle: 'app', taskId: '1', label: 'Uppercase coupons', now: 'ready · lead', files: ['README.md', 'src/coupon.mjs'], overlap: ['src/coupon.mjs'] });
  await until(() => withHome(sara.home, () => peer.teamAgents())[0]?.rows[0]?.overlap.includes('src/coupon.mjs'), 'overlap on the other side');

  // Review: the local task's diff goes to Sara, whose autoAccept starts the read-only run.
  const { askId } = await run(ana.home, { type: 'review', to: 'sara', root: mine.root, taskId: '1' });
  const held = await until(() => item(sara.home, 'held'), 'held review');
  const served = records(sara.home)[0];
  assert.equal(served.kind, 'review'); assert.match(served.text, /value\.trim\(\)/);
  await run(sara.home, { type: 'approve', id: held.id });
  await until(() => askRecord(ana.home, askId)?.state === 'answered', 'review answer');
  // A diff of any size goes to Sara whole: this one is over 1 MiB, more than one line on the
  // link carries, so it goes ahead of its message in pieces. ELU 0.1.19 refused it over 160000 characters.
  liveTask(mine.root, { id: '2', files: { 'src/coupon.mjs': `// ${'a'.repeat(96)}\n`.repeat(12000) } });
  const big = withHome(ana.home, () => reviewText(mine.root, '2'));
  assert.ok(Buffer.byteLength(big) > 1024 * 1024, String(big.length));
  const second = await run(ana.home, { type: 'review', to: 'sara', root: mine.root, taskId: '2' });
  const bigServed = await until(() => records(sara.home).find(row => row.kind === 'review' && row.text.length > 160000), 'the long review served');
  assert.equal(bigServed.text, big, 'every character of the diff reached the review');
  const heldLong = await until(() => item(sara.home, 'held'), 'the long review run and its held reply');
  await run(sara.home, { type: 'approve', id: heldLong.id });
  await until(() => askRecord(ana.home, second.askId)?.state === 'answered', 'long review answer');

  // A handoff is never auto-accepted: it waits with nothing queued until Sara picks w and a mode.
  const handoff = await run(ana.home, { type: 'handoff', to: 'sara', project: 'app', text: 'Add a coupon expiry check.' });
  assert.equal(handoff.pathsCut, false);
  const incoming = await until(() => item(sara.home, 'incoming', row => row.request === 'handoff'), 'waiting handoff');
  assert.equal(incoming.requestId, null);
  assert.equal(withHome(sara.home, () => pendingRequests(side.root)).some(r => r.origin?.kind === 'handoff'), false);
  await until(() => askRecord(ana.home, handoff.askId)?.state === 'submitted', 'handoff submitted');
  await assert.rejects(run(sara.home, { type: 'work', id: incoming.id }), /Pick a mode to work on a teammate's request\./);
  await run(sara.home, { type: 'work', id: incoming.id, permissions: 'ask' });
  const row = await until(() => withHome(sara.home, () => pendingRequests(side.root)).find(r => r.origin?.a2aTaskId === incoming.taskId), 'the queued work');
  assert.equal(row.readOnly, false); assert.equal(row.permissions, 'ask'); assert.equal(row.origin.kind, 'handoff');
  assert.match(row.goal, /^Work on the handoff from @ana/); assert.equal(row.context, 'Add a coupon expiry check.');
  assert.ok(item(sara.home, 'answering', row => row.request === 'handoff') || item(sara.home, 'replied') || item(sara.home, 'failed'), 'the worked handoff stays in its thread');
  // The work session runs in the mode the owner picked, and its reply waits for the owner's approval.
  const ended = await until(() => ['held', 'answered', 'failed'].includes(askRecord(ana.home, handoff.askId)?.state) && askRecord(ana.home, handoff.askId), 'the work session ended');
  assert.equal(ended.state, 'held');
});

test('an approved Task reaches a teammate\'s machine over the network, follows its changes, and leaves when it is no longer approved', async t => {
  const { ana, sara, side } = await pair(t, { origin: ORIGIN });
  const mine = withHome(ana.home, () => { const p = registeredProject(t, { origin: ORIGIN }); share(p.root, { handle: 'web' }); return p; });
  const task = (extra = {}) => ({ id: 't-0a1b2c3d', session: '1', revision: 1, title: 'Trim coupon codes', description: 'Codes arrive with spaces around them.', goal: 'A coupon code matches whatever spaces surround it.', objectives: ['Leading and trailing spaces are ignored'],
    priority: 'medium', severity: 'low', state: 'approved', startedBy: 'owner', by: 'lead', approvedAt: new Date().toISOString(), subtasks: [{ id: 's1', text: 'Trim in normalize', state: 'doing' }], met: [], edit: { repository: mine.root, request: 'trim them' }, ...extra });
  const write = tasks => withHome(ana.home, () => { const folder = path.join(repository(mine.root).state, 'tasks', '1'); fs.mkdirSync(folder, { recursive: true }); fs.writeFileSync(path.join(folder, 'plan.json'), JSON.stringify({ version: 1, tasks })); });
  write([task()]);
  await daemon(t, ana.home, { conductor: false }); await daemon(t, sara.home, { conductor: false, env: side.env });
  await connected(ana, sara);
  // Sara's machine has the same repository shared with the team, so Ana's Task shows in that project.
  const seen = () => withHome(sara.home, () => peer.teammateTasks(side.root));
  const first = await until(() => { const rows = seen(); return rows[0]?.tasks.length && rows; }, 'the teammate\'s Task');
  assert.deepEqual([first[0].name, first[0].online, first[0].tasks.map(row => [row.title, row.state, row.priority, row.severity, row.who, row.subtasks.map(step => step.state)])], ['ana', true, [['Trim coupon codes', 'approved', 'medium', 'low', 'model', ['doing']]]]);
  const kept = fs.readFileSync(withHome(sara.home, () => peerFile('plans', `${ana.identity.key}.json`)), 'utf8');
  for (const word of ['edit', 'trim them', mine.root]) assert.equal(kept.includes(word), false, word);
  // A subtask finishes and the Task is done: the other side follows.
  write([task({ state: 'done', doneAt: new Date().toISOString(), subtasks: [{ id: 's1', text: 'Trim in normalize', state: 'done' }], met: [1] })]);
  await until(() => seen()[0]?.tasks[0]?.state === 'done' && seen()[0].tasks[0].met.length === 1, 'the finished Task');
  // No approved Task in the session any more: it leaves the teammate's side.
  write([task({ state: 'rejected' })]);
  await until(() => seen().length === 0, 'the Task withdrawn');
  // Nothing of Sara's goes to Ana: she has no Task.
  assert.deepEqual(withHome(ana.home, () => peer.teammateTasks(mine.root)), []);
});

test('same repository, same board: a joiner\'s own clone tells its Tasks over the network without /share, and a finished one moves to Done', async t => {
  const bootstrap = await testnet(t), crew = makeTeam(t), ana = crew.founder, sara = crew.member;
  enable(ana.home, bootstrap); enable(sara.home, bootstrap);
  const mine = withHome(ana.home, () => { const p = registeredProject(t, { origin: ORIGIN }); share(p.root, { handle: 'shop' }); return p; });
  // Sara's own clone of the same repository, written another way, with its history. She never shares it.
  const clone = withHome(sara.home, () => registeredProject(t, { origin: 'git@github.com:elu-labs/sample.git' }));
  const fetched = spawnSync('git', ['-C', clone.root, 'fetch', '-q', mine.root, 'HEAD'], { encoding: 'utf8' }); assert.equal(fetched.status, 0, fetched.stderr);
  const elsewhere = withHome(sara.home, () => registeredProject(t, { origin: 'https://github.com/elu-labs/docs.git' }));
  const task = (extra = {}) => ({ id: 't-5ab0c0de', session: '1', revision: 1, title: 'Fix the checkout total', description: 'The total skips the discount.', goal: 'The total includes the discount.', objectives: ['The discount is applied'],
    priority: 'high', severity: 'medium', state: 'approved', startedBy: 'owner', by: 'lead', approvedAt: new Date().toISOString(), subtasks: [{ id: 's1', text: 'Apply it in total()', state: 'doing' }], met: [], edit: { repository: clone.root, request: 'fix the total' }, ...extra });
  const write = (home, root, tasks) => withHome(home, () => { const folder = path.join(repository(root).state, 'tasks', '1'); fs.mkdirSync(folder, { recursive: true }); fs.writeFileSync(path.join(folder, 'plan.json'), JSON.stringify({ version: 1, tasks })); });
  write(sara.home, clone.root, [task()]); write(sara.home, elsewhere.root, [task({ id: 't-0e15e0e1', title: 'Other repository work' })]);
  write(ana.home, mine.root, [task({ id: 't-a0a0a0a0', title: 'Ana in the shop', edit: { repository: mine.root, request: 'x' } })]);
  await daemon(t, ana.home, { conductor: false }); await daemon(t, sara.home, { conductor: false });
  await connected(ana, sara);
  assert.deepEqual(withHome(sara.home, () => peer.shares()), [], 'Sara shares nothing');
  // At Ana's: Sara's Task, by name, in the project Ana shared; nothing from Sara's other repository.
  const atAna = () => withHome(ana.home, () => peer.teammateTasks(mine.root));
  const first = await until(() => { const rows = atAna(); return rows[0]?.tasks.length && rows; }, 'Sara\'s Task at Ana\'s');
  assert.deepEqual(first.map(person => [person.name, person.online, person.tasks.map(row => [row.title, row.state, row.handle])]), [['sara', true, [['Fix the checkout total', 'approved', 'shop']]]]);
  const kept = fs.readFileSync(withHome(ana.home, () => peerFile('plans', `${sara.identity.key}.json`)), 'utf8');
  for (const word of ['Other repository work', 'fix the total', clone.root]) assert.equal(kept.includes(word), false, word);
  // At Sara's: Ana's Task shows in her clone, which is on the board through Ana's share.
  await until(() => withHome(sara.home, () => peer.teammateTasks(clone.root))[0]?.tasks[0]?.title === 'Ana in the shop', 'Ana\'s Task in Sara\'s clone');
  assert.equal(withHome(sara.home, () => peer.taskSharing(clone.root)), 'board');
  assert.deepEqual(withHome(sara.home, () => peer.taskBoardBy(clone.root)), { team: 'core', by: ['ana'] });
  // Sara shares her clone and stops: elu unshare says Ana's share still keeps its Tasks on the board.
  withHome(sara.home, () => shareWith(clone.root, { handle: 'mine' }));
  const stopped = await withHome(sara.home, () => peerCli(['unshare', 'mine'], {}));
  assert.equal(stopped.message, "Stopped sharing mine. Its Tasks are still on core's board: ana shares this repository. /share off in that project keeps them off.");
  assert.deepEqual(withHome(sara.home, () => peer.teammateTasks(elsewhere.root)), []);
  // Done at Sara's: done at Ana's.
  write(sara.home, clone.root, [task({ state: 'done', doneAt: new Date().toISOString(), subtasks: [{ id: 's1', text: 'Apply it in total()', state: 'done' }], met: [1] })]);
  await until(() => atAna()[0]?.tasks[0]?.state === 'done', 'the finished Task at Ana\'s');
  // Kept off at Sara's: gone at Ana's.
  withHome(sara.home, () => peer.taskBoard(clone.root, false));
  await until(() => atAna().length === 0, 'kept off the board');
  withHome(sara.home, () => peer.taskBoard(clone.root, true));
  await until(() => atAna()[0]?.tasks.length === 1, 'back on the board');
  // Ana stops sharing: Sara's clone leaves the board.
  withHome(ana.home, () => peer.unshare('shop'));
  await until(() => withHome(sara.home, () => peer.taskSharing(clone.root)) === 'none', 'the board gone at Sara\'s');
});

test('every session on one Kanban: a session in a clone under a parent folder shows on a teammate\'s board by its column, and nothing of another repository or history does', async t => {
  const bootstrap = await testnet(t), crew = makeTeam(t), ana = crew.founder, sara = crew.member;
  enable(ana.home, bootstrap); enable(sara.home, bootstrap);
  const run = (cwd, args) => { const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  // A project whose folder holds the clones, as a parent folder or the home folder does.
  const folder = name => { const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'elu-code-board-'))); t.after(() => fs.rmSync(parent, { recursive: true, force: true })); const root = path.join(parent, name); fs.mkdirSync(root); const repo = projectFolder(root); registerProject(repo); return repo; };
  const fresh = (root, origin) => { fs.mkdirSync(root); run(root, ['init', '-q']); run(root, ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', `start ${crypto.randomUUID()}`]); run(root, ['remote', 'add', 'origin', origin]); return root; };
  const session = (repo, id, repository, extra = {}) => { const place = taskPlace(repo, id, repository); saveTask(repo, { id: String(id), goal: 'Fix the cart total', state: 'running', repository, worktree: place.worktree, branch: place.branch, base: 'a'.repeat(40), createdAt: new Date().toISOString(), runs: [], reviews: [], messages: [], sessions: {}, ...extra }); };
  // Ana: her folder with a clone of the shop. Sara: hers with a clone of Ana's (the same history), one of the docs, and in another project the same remote with another history.
  const atAna = withHome(ana.home, () => { const repo = folder('work'); return { repo, shop: fresh(path.join(repo.root, 'shop'), ORIGIN) }; });
  const atSara = withHome(sara.home, () => {
    const repo = folder('code'), shop = path.join(repo.root, 'shop'); run(repo.root, ['clone', '-q', atAna.shop, shop]); run(shop, ['remote', 'set-url', 'origin', 'git@github.com:elu-labs/sample.git']);
    const docs = fresh(path.join(repo.root, 'docs'), 'https://github.com/elu-labs/docs.git');
    const other = folder('other'); fresh(path.join(other.root, 'shop'), ORIGIN);
    session(repo, 1, shop); session(repo, 2, docs, { goal: 'Docs only work' });
    return { repo, shop, docs, other };
  });
  await daemon(t, ana.home, { conductor: false }); await daemon(t, sara.home, { conductor: false });
  await connected(ana, sara);
  assert.deepEqual(withHome(sara.home, () => peer.shares()), [], 'nobody shares anything');
  const board = () => withHome(ana.home, () => peer.teammateSessions(atAna.repo.root));
  const cards = () => board().people.flatMap(person => person.sessions.map(card => [person.name, card.title, card.column, card.by]));
  // In progress while it works, with who started it.
  await until(() => cards().length === 1 && cards(), 'Sara\'s session on Ana\'s Kanban');
  assert.deepEqual(cards(), [['sara', 'Fix the cart total', 'progress', 'sara']]);
  assert.deepEqual(board().repos.map(row => row.name), ['elu-labs/sample']);
  // What Ana's machine keeps holds no path, no other repository and no goal beyond the title.
  const kept = fs.readFileSync(withHome(ana.home, () => peerFile('cards', `${sara.identity.key}.json`)), 'utf8');
  for (const word of ['Docs only work', atSara.shop, atSara.repo.root, 'feat/task']) assert.equal(kept.includes(word), false, word);
  // Needs you when it waits for its owner; Done when it is finished.
  withHome(sara.home, () => session(atSara.repo, 1, atSara.shop, { state: 'needs_input' }));
  await until(() => cards()[0]?.[2] === 'needs', 'Needs you at Ana\'s');
  withHome(sara.home, () => setDone(atSara.repo, { task: { id: '1' } }, true));
  await until(() => cards()[0]?.[2] === 'done', 'Done at Ana\'s');
  // A new message opens it again.
  withHome(sara.home, () => session(atSara.repo, 1, atSara.shop, { state: 'running', messages: [{ at: new Date(Date.now() + 1000).toISOString(), text: 'more' }] }));
  withHome(sara.home, () => setDone(atSara.repo, { task: { id: '1' } }, false));
  await until(() => cards()[0]?.[2] === 'progress', 'back in progress');
  // Ana starts a session in her clone: it shows at Sara's, and not in Sara's other project, a clone of the same remote with another history.
  withHome(ana.home, () => session(atAna.repo, 1, atAna.shop, { goal: 'Ana in the shop' }));
  await until(() => withHome(sara.home, () => peer.teammateSessions(atSara.repo.root)).people[0]?.sessions[0]?.title === 'Ana in the shop', 'Ana\'s session at Sara\'s');
  assert.deepEqual(withHome(sara.home, () => peer.teammateSessions(atSara.other.root)), { repos: [], people: [] });
  // Kept off at Sara's: gone at Ana's, and Ana's not shown at Sara's. Back on: back.
  withHome(sara.home, () => peer.taskBoard(atSara.repo.root, false));
  await until(() => cards().length === 0, 'kept off the board');
  assert.deepEqual(withHome(sara.home, () => peer.teammateSessions(atSara.repo.root)), { repos: [], people: [] });
  withHome(sara.home, () => peer.taskBoard(atSara.repo.root, true));
  await until(() => cards().length === 1, 'back on the board');
});

test('autoAccept answers end to end, autoContinue queues the chat, and a secret keeps a reply held', async t => {
  const { ana, sara, side } = await pair(t);
  const mine = withHome(ana.home, () => registeredProject(t));
  withHome(sara.home, () => savePeerPolicy(ana.identity.key, { autoAccept: true }));
  withHome(ana.home, () => { savePeerPolicy(sara.identity.key, { autoContinue: true }); savePeerSettings({ localA2A: true }); });
  await daemon(t, ana.home, { conductor: false }); await daemon(t, sara.home, { env: side.env });
  await connected(ana, sara);

  const { askId } = await run(ana.home, { type: 'ask', to: 'sara', text: 'How do I add agents?', root: mine.root, chatTaskId: '7' });
  const answered = await until(() => askRecord(ana.home, askId)?.continued && askRecord(ana.home, askId), 'answered and continued');
  assert.match(answered.answer.text, /add multiple agents/);
  const follow = withHome(ana.home, () => pendingRequests(mine.root)).find(r => r.origin?.kind === 'answer');
  assert.equal(follow.continuationTaskId, '7'); assert.equal(follow.priority, 0); assert.equal(follow.context, answered.answer.text);
  assert.deepEqual([item(ana.home, 'answer')?.id, item(ana.home, 'answer')?.continued], [`answer:${askId}`, true], 'a continued answer stays in its thread, marked as continued');

  // The local A2A endpoint turns SendMessage at /a2a/peer/sara into an ask; GetTask follows it.
  const local = await until(() => read(ana.home, 'local-a2a.json'), 'local A2A endpoint');
  const call = async (method, params) => (await (await fetch(`http://127.0.0.1:${local.port}/a2a/peer/sara`, { method: 'POST', headers: { Authorization: `Bearer ${local.token}`, 'Content-Type': 'application/json', 'A2A-Version': '1.0' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json());
  const viaLocal = await call('SendMessage', { message: { messageId: 'local-1', role: 'ROLE_USER', parts: [{ text: 'Asked from another A2A tool.' }] } });
  assert.equal(viaLocal.result.task.status.state, 'TASK_STATE_SUBMITTED');
  const completed = await until(() => askRecord(ana.home, viaLocal.result.task.id)?.state === 'answered', 'local ask answered');
  assert.ok(completed);
  const got = await call('GetTask', { id: viaLocal.result.task.id });
  assert.equal(got.result.status.state, 'TASK_STATE_COMPLETED'); assert.match(got.result.artifacts[0].parts[0].text, /add multiple agents/);

  // An approved agent draft is sent as an ask.
  const draftId = 'aaaaaaaa-1111-4222-8333-444444444444';
  withHome(ana.home, () => fs.mkdirSync(peerFile('drafts'), { recursive: true }));
  withHome(ana.home, () => fs.writeFileSync(peerFile('drafts', `${draftId}.json`), JSON.stringify({ id: draftId, to: 'sara', project: null, question: 'Is the cache safe?', root: mine.root, taskId: '7', threadId: null, createdAt: new Date().toISOString(), state: 'draft' })));
  assert.equal(item(ana.home, 'draft').id, `draft:${draftId}`);
  const sent = await run(ana.home, { type: 'approve', id: `draft:${draftId}` });
  await until(() => askRecord(ana.home, sent.askId)?.state === 'answered', 'draft answered');
  assert.equal(read(ana.home, 'drafts', `${draftId}.json`).state, 'sent');

  // A reply with a secret is held though replies go at once, and cannot be approved as it is.
  side.fake.summary(`Call it with ${ACCESS_KEY} as the key.`);
  const secret = await run(ana.home, { type: 'ask', to: 'sara', text: 'Which key do I use?' });
  const held = await until(() => item(sara.home, 'held'), 'blocked reply');
  assert.equal(held.blocked, true); assert.deepEqual(held.problems, ['aws-access-key']);
  await until(() => askRecord(ana.home, secret.askId)?.state === 'held', 'asker sees it held');
  await assert.rejects(run(sara.home, { type: 'approve', id: held.id }), /possible secret/);
  await assert.rejects(run(sara.home, { type: 'approve', id: held.id, text: `Still ${ACCESS_KEY}.` }), /still contains a possible secret/);
  await run(sara.home, { type: 'approve', id: held.id, text: 'Use the key from your own vault.' });
  const fixed = await until(() => askRecord(ana.home, secret.askId)?.state === 'answered' && askRecord(ana.home, secret.askId), 'edited reply');
  assert.equal(fixed.answer.text, 'Use the key from your own vault.');
});

// A teammate's result or answer and its line in the thread are kept together: the line is
// written first, so whoever reads one on the message (its row, the thread screen) finds it in
// the thread. The thread's lock held here stands for a thread that cannot be written just then.
test('a result shows on a message only once its line is in the thread: while the thread is busy the teammate is told to try again, and sending it again writes each once', async t => {
  const crew = makeTeam(t), sara = crew.member.identity;
  await withHome(crew.founder.home, async () => {
    const ctx = { me: loadIdentity(), kick: () => {}, event: () => {}, push: () => {}, session: () => null, dial: () => {} };
    const handle = createRpcHandler(intakeMethods(ctx));
    const asked = createAsk(ctx, { to: sara.key, text: 'Make coupon codes uppercase.', threadId: 'thread-kept' });
    const send = (messageId, text) => handle({ jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message: message({ text, contextId: 'thread-kept', messageId, ext: { kind: 'result', project: null, hop: 1, from: { key: sara.key, name: 'sara' } } }) } }, { key: sara.key });
    const lines = () => thread('thread-kept').filter(line => line.dir === 'in' && line.kind === 'result').map(line => line.text);
    const first = crypto.randomUUID(), second = crypto.randomUUID();
    let release = lock(peerRepo(), 'thread-thread-kept'), reply = await send(first, 'Coupon codes are uppercase now.');
    assert.equal(getAsk(asked.id).result, undefined, 'no result on the message while its line is not in the thread');
    assert.deepEqual(lines(), []); assert.equal(reply.error?.code, -32000, JSON.stringify(reply));
    release();
    reply = await send(first, 'Coupon codes are uppercase now.');
    assert.equal(reply.result?.task.status.state, TaskState.COMPLETED, JSON.stringify(reply));
    assert.equal(getAsk(asked.id).result.text, 'Coupon codes are uppercase now.'); assert.deepEqual(lines(), ['Coupon codes are uppercase now.']);
    // The line is written and the message cannot be saved: sent again, the thread keeps one line of it.
    release = lock(peerRepo(), 'asks'); reply = await send(second, 'The coupon test passes.');
    assert.equal(reply.error?.code, -32000, JSON.stringify(reply)); assert.equal(getAsk(asked.id).result.text, 'Coupon codes are uppercase now.');
    release();
    for (let again = 0; again < 2; again++) assert.equal((await send(second, 'The coupon test passes.')).result?.task.status.state, TaskState.COMPLETED);
    assert.equal(getAsk(asked.id).result.text, 'The coupon test passes.'); assert.deepEqual(lines(), ['Coupon codes are uppercase now.', 'The coupon test passes.']);
    // The same words in a result of its own are a line of their own.
    await send(crypto.randomUUID(), 'The coupon test passes.');
    assert.deepEqual(lines(), ['Coupon codes are uppercase now.', 'The coupon test passes.', 'The coupon test passes.']); assert.ok(verifyThread(thread('thread-kept')));
    assert.deepEqual(peer.threadMessages('thread-kept').map(row => [row.from, row.text]), [['me', 'Make coupon codes uppercase.'], ['peer', 'Coupon codes are uppercase now.'], ['peer', 'The coupon test passes.'], ['peer', 'The coupon test passes.']]);
  });
});

test('an answer shows on a message only once its line is in the thread: while the thread is busy the message stays open and the teammate is asked again, and the line is written once', t => {
  const crew = makeTeam(t), sara = crew.member.identity;
  withHome(crew.founder.home, () => {
    const ctx = { me: loadIdentity(), kick: () => {}, event: () => {}, push: () => {}, session: () => null, dial: () => {} };
    const asked = createAsk(ctx, { to: sara.key, text: 'Where are coupon codes normalized?', threadId: 'thread-answered' });
    const working = a2aTask({ contextId: 'thread-answered', state: TaskState.WORKING }), done = a2aTask({ id: working.id, contextId: 'thread-answered', state: TaskState.COMPLETED, artifacts: [artifact({ name: 'Answer', text: 'In src/coupon.mjs.' })] });
    const lines = () => thread('thread-answered').filter(line => line.dir === 'in' && line.kind === 'answer').map(line => line.text);
    applyTask(ctx, sara.key, working, asked.id);
    assert.equal(getAsk(asked.id).state, 'working');
    // The answer comes as the teammate's ELU tells it (elu.taskUpdate) while the thread is busy.
    const release = lock(peerRepo(), 'thread-thread-answered');
    assert.throws(() => applyTask(ctx, sara.key, done), /holds this lock/);
    assert.equal(getAsk(asked.id).state, 'working', 'not answered while its line is not in the thread'); assert.equal(getAsk(asked.id).answer, null);
    assert.deepEqual(lines(), []); assert.ok(getAsk(asked.id).pollAt > Date.now(), 'the teammate is asked for it again');
    release();
    // Asked again (GetTask), the same answer is kept: on the message and in the thread, once.
    assert.equal(applyTask(ctx, sara.key, done, asked.id).state, 'answered');
    assert.equal(getAsk(asked.id).answer.text, 'In src/coupon.mjs.'); assert.deepEqual(lines(), ['In src/coupon.mjs.']);
    assert.equal(applyTask(ctx, sara.key, done, asked.id), null); assert.deepEqual(lines(), ['In src/coupon.mjs.']);
    // A line that was written before the message could be saved is not written again.
    const next = createAsk(ctx, { to: sara.key, text: 'And the tests?', threadId: 'thread-answered' }), later = a2aTask({ contextId: 'thread-answered', state: TaskState.COMPLETED, artifacts: [artifact({ name: 'Answer', text: 'In test/coupon.test.mjs.' })] });
    audit('thread-answered', { dir: 'in', peer: sara.key, kind: 'answer', text: 'In test/coupon.test.mjs.', id: later.id });
    assert.equal(getAsk(next.id).state, 'pending');
    assert.equal(applyTask(ctx, sara.key, later, next.id).state, 'answered');
    assert.deepEqual(lines(), ['In src/coupon.mjs.', 'In test/coupon.test.mjs.']); assert.ok(verifyThread(thread('thread-answered')));
  });
});

test('a teammate\'s message shows here only once its line is in the thread: while the thread is busy nothing is kept or queued and the teammate is told to try again, and sending it again writes it once', async t => {
  const crew = makeTeam(t), ana = crew.founder.identity;
  await withHome(crew.member.home, async () => {
    const { root } = registeredProject(t); share(root, { handle: 'app' }); savePeerPolicy(ana.key, { autoAccept: true });
    const ctx = { me: loadIdentity(), kick: () => {}, event: () => {}, push: () => {}, session: () => null, dial: () => {} };
    const handle = createRpcHandler(intakeMethods(ctx));
    const send = (messageId, text) => handle({ jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message: message({ text, contextId: 'thread-asked', messageId, ext: { kind: 'ask', project: null, hop: 1, from: { key: ana.key, name: 'ana' } } }) } }, { key: ana.key });
    const lines = () => thread('thread-asked').filter(line => line.dir === 'in').map(line => line.text);
    const kept = () => fs.existsSync(peerFile('tasks')) ? fs.readdirSync(peerFile('tasks')).length : 0;
    const first = crypto.randomUUID(), second = crypto.randomUUID();
    const release = lock(peerRepo(), 'thread-thread-asked'); let reply = await send(first, 'Where are coupon codes normalized?');
    assert.equal(reply.error?.code, -32000, JSON.stringify(reply));
    assert.equal(kept(), 0, 'no message here while its line is not in the thread'); assert.deepEqual(pendingRequests(root), [], 'and nothing is queued for it'); assert.deepEqual(lines(), []);
    release();
    reply = await send(first, 'Where are coupon codes normalized?');
    assert.equal(reply.result?.task.status.state, TaskState.SUBMITTED, JSON.stringify(reply));
    assert.equal(kept(), 1); assert.equal(pendingRequests(root).length, 1); assert.deepEqual(lines(), ['Where are coupon codes normalized?']);
    // Sent again it is the same message: one record, one run, one line.
    assert.equal((await send(first, 'Where are coupon codes normalized?')).result?.task.id, reply.result.task.id);
    assert.equal(kept(), 1); assert.equal(pendingRequests(root).length, 1); assert.deepEqual(lines(), ['Where are coupon codes normalized?']);
    // A line that was written before the message could be saved is not written again.
    audit('thread-asked', { dir: 'in', peer: ana.key, kind: 'ask', text: 'And the tests?', id: second });
    assert.equal((await send(second, 'And the tests?')).result?.task.status.state, TaskState.SUBMITTED);
    assert.equal(kept(), 2); assert.deepEqual(lines(), ['Where are coupon codes normalized?', 'And the tests?']); assert.ok(verifyThread(thread('thread-asked')));
  });
});

test('a result of any length reaches the teammate whole: over 16000 characters as it is, and over 1 MiB in pieces; both threads keep every character and the chat continues with all of it', async t => {
  const { ana, sara, side } = await pair(t);
  const mine = withHome(ana.home, () => registeredProject(t));
  withHome(ana.home, () => savePeerPolicy(sara.identity.key, { autoContinue: true }));
  await daemon(t, ana.home, { conductor: false }); await daemon(t, sara.home, { conductor: false });
  await connected(ana, sara);
  const { askId } = await run(ana.home, { type: 'ask', to: 'sara', text: 'Make coupon codes uppercase.', root: mine.root, chatTaskId: '7' });
  const threadId = askRecord(ana.home, askId).threadId;
  await until(() => item(sara.home, 'incoming'), 'the message at sara');
  // What the approved work did, as the conductor leaves it for the daemon (Conductor.result).
  const tell = text => withHome(sara.home, () => {
    const requestId = `request-${crypto.randomUUID()}`; fs.mkdirSync(peerFile('outbox'), { recursive: true });
    fs.writeFileSync(peerFile('outbox', `result-${requestId}.json`), JSON.stringify({ requestId, root: side.root, peer: ana.identity.key, name: 'ana', threadId, taskId: '1', outcome: 'done', text, finishedAt: new Date().toISOString() }));
  });
  const lines = (home, dir) => withHome(home, () => thread(threadId)).filter(line => line.kind === 'result' && line.dir === dir).map(line => line.text);
  const continued = () => withHome(ana.home, () => pendingRequests(mine.root)).filter(row => row.origin?.kind === 'answer' && row.continuationTaskId === '7').map(row => row.context);

  // Over 16000 characters: ELU 0.1.19 refused to send it and the teammate never heard.
  const long = `${Array.from({ length: 400 }, (_, index) => `Step ${index + 1}: normalize returns the coupon code in upper case.`).join('\n')}\nThe end.`;
  assert.ok(long.length > 16000 && long.length < 160000, String(long.length));
  tell(long);
  await until(() => askRecord(ana.home, askId)?.result?.text === long, 'the long result at ana');
  // The thread gets its line right after the result is kept: a moment later under load.
  await until(() => lines(ana.home, 'in').length === 1, 'the long result in the thread at ana');
  assert.deepEqual(lines(sara.home, 'out'), [long]); assert.deepEqual(lines(ana.home, 'in'), [long]);
  await until(() => continued().length === 1, 'the chat continued with the long result');
  assert.deepEqual(continued(), [long]);

  // Sara checks what goes to Ana first, and writes a much longer result in its place: over
  // 1 MiB, more than one line on the link carries, so it goes ahead of its message in pieces.
  withHome(sara.home, () => savePeerPolicy(ana.identity.key, { holdReplies: true }));
  tell('Done.');
  const held = await until(() => item(sara.home, 'held', row => row.result), 'the held result');
  const huge = `${Array.from({ length: 30000 }, (_, index) => `Step ${index + 1}: normalize returns the coupon code in upper case, and the coupon test passes.`).join('\n')}\nThe end.`;
  assert.ok(Buffer.byteLength(huge) > 2 * 1024 * 1024, String(huge.length));
  await run(sara.home, { type: 'approve', id: held.id, text: huge });
  await until(() => askRecord(ana.home, askId)?.result?.text === huge, 'the result over 1 MiB at ana', 120000);
  await until(() => lines(ana.home, 'in').length === 2, 'the result over 1 MiB in the thread at ana');
  assert.deepEqual(lines(sara.home, 'out'), [long, huge]); assert.deepEqual(lines(ana.home, 'in'), [long, huge]);
  // The chat is continued right after the result is kept: a moment later under load.
  await until(() => continued().length === 2, 'the chat continued with the second result');
  assert.deepEqual(continued(), [long, huge]);
  // The thread reads whole on both sides, and its chain holds after the long lines.
  for (const home of [ana.home, sara.home]) {
    assert.ok(withHome(home, () => peer.threadMessages(threadId)).some(row => row.text === huge), 'the thread shows every character');
    assert.ok(verifyThread(withHome(home, () => thread(threadId))));
  }
  // A second one that long takes each thread past 4 MiB: what comes after is still recorded.
  withHome(sara.home, () => savePeerPolicy(ana.identity.key, { holdReplies: false }));
  tell(`${huge}\nAgain.`);
  await until(() => askRecord(ana.home, askId)?.result?.text === `${huge}\nAgain.`, 'the second long result at ana', 120000);
  tell('All done.');
  await until(() => askRecord(ana.home, askId)?.result?.text === 'All done.', 'the result after a long thread');
  await until(() => withHome(ana.home, () => thread(threadId)).at(-1)?.text === 'All done.', 'the result after a long thread in the thread at ana');
  for (const home of [ana.home, sara.home]) {
    const kept = withHome(home, () => thread(threadId));
    assert.equal(kept.at(-1).text, 'All done.'); assert.ok(verifyThread(kept));
  }
});

// Relaying: on loopback hyperdht takes the LAN shortcut, so the testnet runs on a LAN
// address, and both daemons turn off holepunching, fast open and the LAN path, as
// hyperdht's own test/relaying.js does. Hyperswarm then retries through the relay array.
const lan = Object.values(os.networkInterfaces()).flat().find(row => row?.family === 'IPv4' && !row.internal)?.address;
test('a relayed connection carries an ask and its answer, and the relay refuses strangers', { skip: lan ? false : 'This machine has no non-loopback IPv4 address for the testnet.' }, async t => {
  const bootstrap = await testnet(t, lan), crew = makeTeam(t), ana = crew.founder, sara = crew.member;
  const side = answering(t, sara.home);
  // The relay runs in this process with a home of its own that holds a copy of the roster.
  const relayHome = newHome(t), previous = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = relayHome; t.after(() => { if (previous === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = previous; });
  fs.cpSync(withHome(ana.home, () => peerFile('teams')), peerFile('teams'), { recursive: true });
  const { runRelay } = await import('../lib/peer/relay.mjs');
  const relay = await runRelay({ identity: createIdentity({ name: 'relay' }), bootstrap, testing: { dht: { quickFirewall: false, ephemeral: true } } });
  t.after(() => relay.close());
  for (const home of [ana.home, sara.home]) enable(home, bootstrap, { relays: [relay.key] });
  withHome(sara.home, () => savePeerPolicy(ana.identity.key, { autoAccept: true }));
  await daemon(t, ana.home, { conductor: false, noPunch: true }); await daemon(t, sara.home, { env: side.env, noPunch: true });
  await connected(ana, sara);
  const path = state(ana.home).teams[0].members.find(m => m.key === sara.identity.key).path;
  assert.equal(path, 'relayed');
  const { askId } = await run(ana.home, { type: 'ask', to: 'sara', text: 'Through the relay?' });
  await until(() => askRecord(ana.home, askId)?.state === 'answered', 'relayed answer');
  assert.ok(relay.stats().sessions.accepted >= 2 && relay.stats().pairings.matched >= 1); assert.ok(state(ana.home).counters.relayed >= 1);

  const DHT = require('hyperdht'), stranger = new DHT({ bootstrap: bootstrap.map(row => ({ host: row.split(':')[0], port: Number(row.split(':')[1]) })) });
  t.after(() => stranger.destroy());
  const socket = stranger.connect(Buffer.from(relay.key, 'hex'));
  const outcome = await new Promise(resolve => { socket.on('open', () => resolve('open')); socket.on('error', error => resolve(error.code ?? 'error')); socket.on('close', () => resolve('closed')); });
  assert.notEqual(outcome, 'open', 'a key outside the team gets no relay session');
});

// --- A join whose two computers cannot connect directly. The runner's noPunch stands in for
// the two networks: no direct connection to a teammate or to whoever is found on a code's
// topic, on a testnet at a LAN address as above. A computer started without it is reachable
// by everyone, as one on an open network is. noPunchTo does the same for one pair only: no
// direct connection to the computers it names, and every other one as usual. join shortens the waits.
const quick = { connectMs: 30000, retryMs: 1500, carryMs: 2000 };
const skipLan = { skip: lan ? false : 'This machine has no non-loopback IPv4 address for the testnet.', timeout: 240000 };
const daemonLog = home => withHome(home, () => { const file = peerFile('daemon.log'); return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''; });
const memberOf = (home, teamId, key) => state(home)?.teams?.find(row => row.id === teamId)?.members.find(m => m.key === key);
const relayed = (home, teamId, key) => { const m = memberOf(home, teamId, key); return Boolean(m?.online) && m.path === 'relayed'; };
// An inviter on a team of its own, with an open invite.
function inviter(t, bootstrap, name = 'ana') {
  const home = newHome(t), made = withHome(home, () => { const me = createIdentity({ name }), crew = createTeam(me, 'core'); return { key: me.key, teamId: crew.id, code: createInvite(me, crew.id, { hours: 1 }) }; });
  enable(home, bootstrap); return { home, ...made };
}
// A key outside the pair a relay was made for gets no session on it.
async function shutOut(t, bootstrap, relay) {
  const DHT = require('hyperdht'), stranger = new DHT({ bootstrap: bootstrap.map(row => ({ host: row.split(':')[0], port: Number(row.split(':')[1]) })) });
  t.after(() => stranger.destroy());
  const socket = stranger.connect(Buffer.from(relay, 'hex'));
  const outcome = await new Promise(resolve => { socket.on('open', () => resolve('open')); socket.on('error', error => resolve(error.code ?? 'error')); socket.on('close', () => resolve('closed')); });
  assert.notEqual(outcome, 'open', 'a stranger gets no session on the relay');
}

test('a join that finds the inviter but cannot connect keeps trying, then says it was found, why they could not connect and what works', skipLan, async t => {
  const bootstrap = await testnet(t, lan), ana = inviter(t, bootstrap), sara = newHome(t);
  withHome(sara, () => createIdentity({ name: 'sara' })); enable(sara, bootstrap);
  await daemon(t, ana.home, { conductor: false, firewalled: true }); await daemon(t, sara, { conductor: false, noPunch: true, join: quick });
  const started = Date.now(), joining = run(sara, { type: 'join', code: ana.code }, 120000).then(() => null, error => error);
  // While it tries, the line the app counts with says the inviter was found.
  let line = null; const watch = setInterval(() => { if (state(sara)?.join?.stage === 'retrying') line ??= withHome(sara, () => peer.joinLine?.(12, 'Esc')); }, 200);
  const error = await joining; clearInterval(watch);
  assert.equal(error?.message, 'Found their computer, but could not connect: the networks between you blocked it. No other computer was online to pass it along. Join again from another network, or while ELU is open on another computer on your team or theirs.');
  assert.doesNotMatch(error.message, /Nobody/, 'the inviter was there, so it never says nobody was');
  assert.equal(line, 'Found them, but could not connect yet. Trying again… 12 s. Esc cancels.');
  assert.ok(Date.now() - started >= quick.connectMs - 1000, 'it kept trying for the whole wait');
  const tries = daemonLog(sara).split('\n').filter(line => /invite join: found [0-9a-f]{8}, try \d+ failed: HOLEPUNCH_ABORTED/.test(line));
  assert.ok(tries.length >= 4, `tried again and again, at the pace a new try needs: ${tries.length} tries`);
  assert.equal(state(sara)?.join, undefined, 'the line is gone once the join has ended');
  assert.deepEqual(withHome(ana.home, () => team(ana.teamId)).members.map(m => m.name), ['ana']);
  assert.equal(withHome(ana.home, () => openInvites([ana.teamId])).length, 1, 'the code is still unused');
});

test('a join whose first direct try is aborted tries again and joins when a later one works', skipLan, async t => {
  const bootstrap = await testnet(t, lan), ana = inviter(t, bootstrap), sara = newHome(t);
  const saraKey = withHome(sara, () => createIdentity({ name: 'sara' }).key); enable(sara, bootstrap);
  const a = await daemon(t, ana.home, { conductor: false, firewalled: true }); await daemon(t, sara, { conductor: false, abortFound: 2, join: quick });
  assert.deepEqual(await run(sara, { type: 'join', code: ana.code }, 120000), { id: ana.teamId, name: 'core', inviter: { name: 'ana', fingerprint: a.key.slice(0, 8) } });
  const log = daemonLog(sara);
  assert.match(log, /invite join: found [0-9a-f]{8}, try 1 failed: HOLEPUNCH_ABORTED/); assert.match(log, /invite join: found [0-9a-f]{8}, try 2 failed: HOLEPUNCH_ABORTED/);
  await until(() => online(ana.home, saraKey) && online(sara, a.key), 'teammates online after the join');
  assert.equal(memberOf(sara, ana.teamId, a.key).path, 'direct');
  assert.deepEqual(withHome(sara, () => savedRoutes()), {}, 'a direct join keeps no relay');
});

test('a join goes through another computer of the joiner when the two cannot connect directly, and they keep talking through it', skipLan, async t => {
  const bootstrap = await testnet(t, lan), ana = inviter(t, bootstrap), own = makeTeam(t, { founderName: 'sara', memberName: 'sara', teamName: 'mine' }), sara = own.founder, box = own.member;
  enable(sara.home, bootstrap); enable(box.home, bootstrap, { box: 'studio' });
  // Both computers are sara's and share a project; neither marks the other, and it carries her join as any computer would.
  for (const [here, there] of [[sara, box], [box, sara]]) withHome(here.home, () => { shareProjects(here.identity.key, there.identity.key); });
  await daemon(t, box.home, { conductor: false, join: quick });
  const a = await daemon(t, ana.home, { conductor: false, noPunch: true, join: quick });
  let s = await daemon(t, sara.home, { conductor: false, noPunch: true, join: quick });
  await until(() => online(sara.home, box.identity.key), 'sara connected to her other computer');
  const joined = await run(sara.home, { type: 'join', code: ana.code }, 120000);
  assert.deepEqual(joined, { id: ana.teamId, name: 'core', inviter: { name: 'ana', fingerprint: a.key.slice(0, 8) }, via: "sara's computer" });
  assert.match(daemonLog(sara.home), /invite join: found [0-9a-f]{8}, try 1 failed: HOLEPUNCH_ABORTED/, 'the direct try came first, and failed');
  assert.match(daemonLog(box.home), new RegExp(`passing along ${sara.identity.key.slice(0, 8)} and ${a.key.slice(0, 8)}`));
  await until(() => relayed(sara.home, ana.teamId, a.key) && relayed(ana.home, ana.teamId, sara.identity.key), 'both sides online through the relay');
  // The computer that carries is itself reached directly, by the one that asked it.
  assert.equal(memberOf(sara.home, own.teamId, box.identity.key).path, 'direct'); assert.equal(memberOf(box.home, own.teamId, sara.identity.key).path, 'direct');
  // The other computer only passes bytes along: it is on nobody's team because of it.
  assert.deepEqual(withHome(ana.home, () => team(ana.teamId)).members.map(m => m.name), ['ana', 'sara']);
  assert.equal(withHome(box.home, () => team(ana.teamId)), null);
  // Each side keeps the relay for the other, so they find each other the same way later.
  const route = withHome(sara.home, () => savedRoutes())[a.key];
  assert.deepEqual(route.mine.map(entry => entry.helper), [box.identity.key]);
  await until(() => withHome(ana.home, () => savedRoutes())[sara.identity.key]?.theirs[0] === route.mine[0].relay, 'the inviter was told the relay');
  await shutOut(t, bootstrap, route.mine[0].relay);
  // Sara's daemon stops and starts again: the two are back in touch, through the relay again.
  await s.stop();
  await until(() => !online(ana.home, sara.identity.key), 'sara offline at ana');
  s = await daemon(t, sara.home, { conductor: false, noPunch: true, join: quick });
  await until(() => relayed(sara.home, ana.teamId, a.key) && relayed(ana.home, ana.teamId, sara.identity.key), 'back online through the relay');
});

test('a join goes through a teammate of the inviter when the two cannot connect directly, and they keep talking through it', skipLan, async t => {
  const bootstrap = await testnet(t, lan), crew = makeTeam(t, { memberName: 'li' }), ana = crew.founder, li = crew.member, sara = newHome(t);
  const code = withHome(ana.home, () => createInvite(ana.identity, crew.teamId, { hours: 1 }));
  const saraKey = withHome(sara, () => createIdentity({ name: 'sara' }).key);
  for (const home of [ana.home, li.home, sara]) enable(home, bootstrap);
  await daemon(t, li.home, { conductor: false, join: quick });
  await daemon(t, ana.home, { conductor: false, noPunch: true, join: quick });
  // Ana's teammate agrees to pass the join along, and ana publishes that for whoever holds the code.
  await until(() => /invite [0-9a-f]{8}: 1 relay published/.test(daemonLog(ana.home)), 'the relay published');
  let s = await daemon(t, sara, { conductor: false, noPunch: true, join: quick });
  const joined = await run(sara, { type: 'join', code }, 120000);
  assert.deepEqual(joined, { id: crew.teamId, name: 'core', inviter: { name: 'ana', fingerprint: ana.identity.key.slice(0, 8) }, via: 'a computer on their side' });
  await until(() => relayed(sara, crew.teamId, ana.identity.key) && relayed(ana.home, crew.teamId, saraKey), 'both sides online through the relay');
  assert.deepEqual(withHome(ana.home, () => team(crew.teamId)).members.map(m => m.name), ['ana', 'li', 'sara']);
  assert.equal(memberOf(ana.home, crew.teamId, li.identity.key).path, 'direct', 'the teammate that carries is itself reached directly');
  // Ana asks her teammate to carry the two of them from now on, and tells sara which relay that is.
  const kept = await until(() => { const mine = withHome(ana.home, () => savedRoutes())[saraKey]?.mine ?? []; return mine.length ? mine : null; }, 'ana keeps a relay for sara');
  assert.deepEqual(kept.map(entry => entry.helper), [li.identity.key]);
  await until(() => withHome(sara, () => savedRoutes())[ana.identity.key]?.theirs.includes(kept[0].relay), 'sara was told the relay');
  // The connection still runs on the relay the invite gave: each names the computer that runs it.
  await until(() => memberOf(ana.home, crew.teamId, saraKey).via === 'li\'s computer' && memberOf(sara, crew.teamId, ana.identity.key).via === 'li\'s computer', 'both name the computer that carries them');
  await shutOut(t, bootstrap, kept[0].relay);
  await s.stop();
  await until(() => !online(ana.home, saraKey), 'sara offline at ana');
  s = await daemon(t, sara, { conductor: false, noPunch: true, join: quick });
  await until(() => relayed(sara, crew.teamId, ana.identity.key) && relayed(ana.home, crew.teamId, saraKey), 'back online through the relay');
});

test('a join whose app is gone in the middle of it leaves nothing half joined: no team here, nothing at the inviter, and the same code joins later', skipLan, async t => {
  const bootstrap = await testnet(t, lan), ana = inviter(t, bootstrap), sara = newHome(t);
  const saraKey = withHome(sara, () => createIdentity({ name: 'sara' }).key); enable(sara, bootstrap);
  await daemon(t, sara, { conductor: false, join: quick });
  // The app that asks, as a process of its own: it sends the join and waits, as /join does.
  const script = `const peer = await import(${JSON.stringify(new URL('../lib/peer/index.mjs', import.meta.url).href)}); await peer.joinTeam(process.argv[1]).catch(() => {});`;
  const app = spawn(process.execPath, ['--input-type=module', '-e', script, ana.code], { env: { ...process.env, XDG_CONFIG_HOME: sara }, stdio: 'ignore' });
  t.after(() => app.kill('SIGKILL'));
  await until(() => state(sara)?.join?.stage === 'looking', 'the join under way: nobody is on the code yet');
  // The app is gone without a word: its terminal was closed, or it was killed.
  app.kill('SIGKILL');
  await until(() => state(sara) && !state(sara).join, 'the join ended by itself', 15000);
  assert.match(daemonLog(sara), /whoever asked for the join is gone: join cancelled/);
  // The inviter comes online a moment later: nothing joins behind the person's back.
  const a = await daemon(t, ana.home, { conductor: false });
  await new Promise(resolve => setTimeout(resolve, 6000));
  assert.equal(withHome(sara, () => team(ana.teamId)), null, 'no team here');
  assert.deepEqual(state(sara).teams, []);
  assert.deepEqual(withHome(ana.home, () => team(ana.teamId)).members.map(m => m.name), ['ana'], 'nobody was added at the inviter');
  assert.equal(withHome(ana.home, () => openInvites([ana.teamId])).length, 1, 'the code is still unused');
  assert.equal(state(ana.home).teams[0].members.length, 1);
  // Joining again with the same code works.
  assert.deepEqual(await run(sara, { type: 'join', code: ana.code }, 120000), { id: ana.teamId, name: 'core', inviter: { name: 'ana', fingerprint: a.key.slice(0, 8) } });
  await until(() => online(ana.home, saraKey) && online(sara, a.key), 'teammates online after the join');
});

// --- Two teammates who cannot connect directly, and a third computer on the team that reaches both. ---
// Three computers on one team: ana made it, sara and li joined. ana and sara count each other as their own computers.
function trio(t) {
  const crew = makeTeam(t), ana = crew.founder, sara = crew.member, home = newHome(t), third = withHome(home, () => createIdentity({ name: 'li' }));
  const log = withHome(ana.home, () => { redeemCode(createInvite(ana.identity, crew.teamId, { hours: 1 }), third.key, 'li'); return readLog(crew.teamId).ops; });
  for (const at of [sara.home, home]) withHome(at, () => { const { rejected } = merge(crew.teamId, log); if (rejected.length) throw new Error(rejected[0].reason); });
  for (const [here, there] of [[ana, sara], [sara, ana]]) withHome(here.home, () => { shareProjects(here.identity.key, there.identity.key); });
  return { teamId: crew.teamId, ana, sara, li: { home, identity: third } };
}
const peersText = home => withHome(home, async () => (await peerCli(['peers'], {})).lines.join('\n'));
const filesUnder = dir => fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true }).map(String) : [];

test('two teammates who cannot connect directly reach each other through a third computer on the team: presence, a message, a session and a file pass; without it each says why; they go back to direct when it works', skipLan, async t => {
  const bootstrap = await testnet(t, lan), { teamId, ana, sara, li } = trio(t), ways = { ...quick, wayMs: 1500, directMs: 3000 };
  enable(ana.home, bootstrap, { box: 'vm' }); enable(sara.home, bootstrap, { box: 'laptop' }); enable(li.home, bootstrap, { box: 'studio' });
  const side = answering(t, sara.home);
  // Its project is the team's project, so ana works in its sessions from her computer (Auto).
  withHome(sara.home, () => { shareProjects(sara.identity.key, ana.identity.key); savePeerPolicy(ana.identity.key, { autoAccept: true }); });
  // sara's computer has a home folder of its own, so what it receives lands in an inbox only this test writes to.
  const house = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'elu-code-house-'))), inbox = inboxRoot({ home: house, env: {} }); t.after(() => fs.rmSync(house, { recursive: true, force: true }));
  // ana and sara cannot connect to each other directly (noPunchTo, for that pair only); each connects to li as usual.
  let c = await daemon(t, li.home, { conductor: false, join: ways });
  const a = await daemon(t, ana.home, { conductor: false, noPunchTo: [sara.identity.key], join: ways }), b = await daemon(t, sara.home, { env: { ...side.env, HOME: house, XDG_DATA_HOME: '' }, noPunchTo: [ana.identity.key], join: ways });
  const through = (home, key) => { const m = memberOf(home, teamId, key); return Boolean(m?.online) && m.path === 'relayed' && m.via === "li's computer"; };
  await until(() => through(ana.home, sara.identity.key) && through(sara.home, ana.identity.key), 'ana and sara online to each other through li');
  // Both reach li directly, and li only passes bytes along.
  assert.equal(memberOf(ana.home, teamId, li.identity.key).path, 'direct'); assert.equal(memberOf(sara.home, teamId, li.identity.key).path, 'direct');
  assert.match(daemonLog(ana.home) + daemonLog(sara.home), /is there but cannot be connected to directly: through li's computer/);
  assert.match(daemonLog(li.home), /passing along [0-9a-f]{8} and [0-9a-f]{8}/);
  // elu peers says how each one is reached.
  assert.match(await peersText(ana.home), /● sara {2}member {2}online · through li's computer/); assert.match(await peersText(ana.home), /● li {2}member {2}direct/);
  // Each side keeps the route, and knows which computer runs the relay the other one told it.
  const route = await until(() => { const row = withHome(ana.home, () => savedRoutes())[sara.identity.key]; return row?.mine.length ? row : null; }, 'ana keeps the route');
  assert.deepEqual(route.mine.map(entry => entry.helper), [li.identity.key]);
  await until(() => withHome(sara.home, () => savedRoutes())[ana.identity.key]?.mine[0]?.relay === route.mine[0].relay, 'sara keeps the same relay: li made one for the pair');
  // A computer that is not on the team gets nothing from the one that carries: no session on the relay.
  await shutOut(t, bootstrap, route.mine[0].relay);

  // A message and its answer.
  const { askId } = await run(ana.home, { type: 'ask', to: 'sara', text: 'Through li?' });
  await until(() => askRecord(ana.home, askId)?.state === 'answered', 'the answer came back through li');
  // A session started on the other computer, watched from here as it runs.
  const started = await run(ana.home, { type: 'remoteStart', to: sara.identity.key, text: 'Say which computer this is', permissions: 'ask' });
  const viewed = () => withHome(ana.home, () => peer.remoteSessions().find(row => row.id === started.id));
  await until(() => { const row = viewed(); return row && row.seq > 0 && !['starting'].includes(row.state) && row.entries?.length > 0; }, 'the session on sara\'s computer shows here as it runs');
  // A file to that session.
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'elu-code-send-'))); t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const bytes = crypto.randomBytes(300000); fs.writeFileSync(path.join(folder, 'notes.bin'), bytes);
  const files = withHome(ana.home, () => peer.stageFiles(peer.offerPaths([path.join(folder, 'notes.bin')])));
  const sent = await run(ana.home, { type: 'remoteFiles', id: started.id, text: '', files }, 120000);
  assert.equal(sent.files, 1); assert.equal(sent.bytes, bytes.length);
  const landed = filesUnder(inbox).filter(name => name.endsWith('notes.bin'));
  assert.equal(landed.length, 1, 'the file is in the session\'s inbox on the other computer');
  // Compared as bytes: a failed deepEqual of two buffers this long builds a diff that takes all the memory there is.
  assert.ok(fs.readFileSync(path.join(inbox, landed[0])).equals(bytes), 'with the bytes that were sent');
  assert.ok(state(ana.home).counters.relayed >= 1);

  // The computer that carried quits: each says the other is offline, and why.
  await c.stop();
  const blocked = (home, key) => { const m = memberOf(home, teamId, key); return m && !m.online && m.reach === 'blocked'; };
  await until(() => blocked(ana.home, sara.identity.key) && blocked(sara.home, ana.identity.key), 'both say why the other is offline');
  assert.match(await peersText(ana.home), /○ sara {2}member {2}offline · no computer on the team reaches you both/);
  assert.match(await peersText(ana.home), /○ li {2}member {2}offline$/m, 'one that is simply not there is offline, with no reason');
  // It returns: they are back in touch through it.
  c = await daemon(t, li.home, { conductor: false, join: ways });
  await until(() => through(ana.home, sara.identity.key) && through(sara.home, ana.identity.key), 'back online through li');

  // The networks start letting them connect directly: they go back to direct.
  a.child.kill('SIGUSR2'); b.child.kill('SIGUSR2');
  const direct = (home, key) => { const m = memberOf(home, teamId, key); return Boolean(m?.online) && m.path === 'direct' && m.via === undefined; };
  await until(() => direct(ana.home, sara.identity.key) && direct(sara.home, ana.identity.key), 'direct again');
  assert.match(daemonLog(ana.home) + daemonLog(sara.home), /a direct connection to [0-9a-f]{8} works again: connecting afresh/);
  assert.match(await peersText(ana.home), /● sara {2}member {2}direct/);
});

test('the computer that carries two teammates is picked again when it goes away, and one that does not reach both is not used', skipLan, async t => {
  const bootstrap = await testnet(t, lan), { teamId, ana, sara, li } = trio(t), ways = { ...quick, wayMs: 1500, directMs: 600000 };
  // A fourth computer on the team: omar.
  const home = newHome(t), omar = withHome(home, () => createIdentity({ name: 'omar' }));
  const log = withHome(ana.home, () => { redeemCode(createInvite(ana.identity, teamId, { hours: 1 }), omar.key, 'omar'); return readLog(teamId).ops; });
  for (const at of [sara.home, li.home, home]) withHome(at, () => merge(teamId, log));
  for (const at of [ana.home, sara.home, li.home, home]) enable(at, bootstrap);
  const c = await daemon(t, li.home, { conductor: false, join: ways });
  await daemon(t, ana.home, { conductor: false, noPunch: true, join: ways }); await daemon(t, sara.home, { conductor: false, noPunch: true, join: ways });
  const via = (at, key) => { const m = memberOf(at, teamId, key); return m?.online && m.path === 'relayed' ? m.via : null; };
  await until(() => via(ana.home, sara.identity.key) === "li's computer" && via(sara.home, ana.identity.key) === "li's computer", 'through li');
  // omar comes online, reachable by both; li goes away: the two find omar.
  await daemon(t, home, { conductor: false, join: ways });
  await until(() => online(ana.home, omar.key) && online(sara.home, omar.key), 'omar online');
  await c.stop();
  await until(() => via(ana.home, sara.identity.key) === "omar's computer" && via(sara.home, ana.identity.key) === "omar's computer", 'through omar once li has gone');
  const kept = withHome(ana.home, () => savedRoutes())[sara.identity.key];
  assert.ok(kept.mine.some(entry => entry.helper === omar.key), 'the route names the computer that carries now');
});

test('the computer that carries two teammates goes away without a word, as one whose lid was closed: each says why the other is offline, and they are back through it when it returns', skipLan, async t => {
  const bootstrap = await testnet(t, lan), { teamId, ana, sara, li } = trio(t), ways = { ...quick, wayMs: 1500, directMs: 600000 };
  for (const at of [ana.home, sara.home, li.home]) enable(at, bootstrap);
  let c = await daemon(t, li.home, { conductor: false, join: ways });
  await daemon(t, ana.home, { conductor: false, noPunchTo: [sara.identity.key], join: ways }); await daemon(t, sara.home, { conductor: false, noPunchTo: [ana.identity.key], join: ways });
  const via = (at, key) => { const m = memberOf(at, teamId, key); return m?.online && m.path === 'relayed' ? m.via : null; };
  await until(() => via(ana.home, sara.identity.key) === "li's computer" && via(sara.home, ana.identity.key) === "li's computer", 'through li');
  // No goodbye: the process is gone at once, and what it had announced is still out there.
  c.child.kill('SIGKILL');
  const blocked = (home, key) => { const m = memberOf(home, teamId, key); return m && !m.online && m.reach === 'blocked'; };
  await until(() => blocked(ana.home, sara.identity.key) && blocked(sara.home, ana.identity.key), 'both say why the other is offline', 120000);
  assert.equal(memberOf(ana.home, teamId, li.identity.key).reach ?? null, null, 'the one that is gone is only offline');
  c = await daemon(t, li.home, { conductor: false, join: ways });
  await until(() => via(ana.home, sara.identity.key) === "li's computer" && via(sara.home, ana.identity.key) === "li's computer", 'back through li', 120000);
});

test('a computer back after a long time is reached at once through the computer of the team that reaches it, from the teammate that cannot reach it directly too; that teammate says it is looking, never that there is no way', { ...skipLan, timeout: 300000 }, async t => {
  // Three computers on a team: the laptop (li) and the devbox (ana) share a project. The devbox
  // and the studio (sara) cannot connect directly; the laptop reaches both.
  const bootstrap = await testnet(t, lan), { teamId, ana, sara, li } = trio(t), prod = { conductor: false, tickMs: 2000, statusMs: 10000 };
  for (const home of [ana.home, sara.home]) withHome(home, () => fs.rmSync(peerFile('mine.json'), { force: true }));
  for (const [here, there] of [[ana, li], [li, ana]]) withHome(here.home, () => { shareProjects(here.identity.key, there.identity.key); });
  enable(ana.home, bootstrap, { box: 'devbox' }); enable(sara.home, bootstrap, { box: 'studio' }); enable(li.home, bootstrap, { box: 'laptop' });
  await daemon(t, li.home, prod); await daemon(t, ana.home, { ...prod, noPunchTo: [sara.identity.key] });
  await until(() => online(ana.home, li.identity.key) && online(li.home, ana.identity.key), 'the devbox and the laptop online');
  // The studio has been away a while: the devbox's own tries to reach it now come many minutes apart.
  await new Promise(resolve => setTimeout(resolve, 75000));
  // It comes back. Its own tries through the laptop do not get through, as on a network that lets few through.
  const back = Date.now(), said = new Set();
  await daemon(t, sara.home, { ...prod, noPunchTo: [ana.identity.key], throughFails: 1000 });
  const via = (home, key) => { const m = memberOf(home, teamId, key); return m?.online && m.path === 'relayed' ? m.via : null; };
  await until(() => {
    const m = memberOf(ana.home, teamId, sara.identity.key); if (m && !m.online) said.add(m.reach ?? 'offline');
    return via(ana.home, sara.identity.key) === "li's computer" && via(sara.home, ana.identity.key) === "li's computer";
  }, 'the devbox and the studio online to each other through the laptop', 40000);
  const took = Date.now() - back;
  assert.ok(took < 40000, `within seconds of the studio coming back, not minutes: ${took} ms`);
  assert.ok(!said.has('blocked'), `the devbox never said there was no way through while it looked: ${[...said].join(', ')}`);
  assert.match(daemonLog(ana.home), /is there but cannot be connected to directly: through li's computer/);
  assert.match(await peersText(ana.home), /● sara\s+member\s+online · through li's computer/);
});

test('a computer asked to carry for two teammates does it only while it reaches the other one, tells who runs a relay, and refuses a computer that is not on its team', async t => {
  const me = 'c'.repeat(64), a = 'a'.repeat(64), b = 'b'.repeat(64), stranger = 'd'.repeat(64), relay = 'e'.repeat(64);
  peerHome(t);
  const granted = [], sessions = new Map(), connections = new Map();
  const d = { me: { key: me, seed: Buffer.alloc(32, 1) }, node: { connections, route: () => {} }, ctx: { session: key => sessions.get(key) ?? null }, teammateKeys: () => [a, b], log: () => {},
    carrier: { grants: new Map(), grant: async (by, x, y) => { granted.push([by, x, y]); return relay; } } };
  const carry = carryMethods(d)['elu.carry'];
  // Not on a team with this machine: refused, and nothing is made.
  await assert.rejects(carry({ with: a }, { key: stranger }), /You are not on a team with this machine\./);
  await assert.rejects(carry({ with: me }, { key: a }), /Name the other computer by its key\./);
  assert.deepEqual(granted, []);
  // b is not connected here: asked for two teammates (reach), it makes no relay.
  assert.deepEqual(await carry({ with: b, reach: true }, { key: a }), { relay: null, online: false });
  // b connected directly: it carries. Reached only through a relay itself, it does not.
  sessions.set(b, { key: b }); connections.set(b, { via: null });
  assert.deepEqual(await carry({ with: b, reach: true }, { key: a }), { relay, ms: CARRY_MS, online: true });
  connections.set(b, { via: 'f'.repeat(64) });
  assert.deepEqual(await carry({ with: b, reach: true }, { key: a }), { relay: null, online: false });
  // For a join the other key is no teammate of this machine: it is carried without that check, as before.
  assert.deepEqual(await carry({ with: stranger }, { key: a }), { relay, ms: CARRY_MS, online: false });
  assert.deepEqual(granted, [[a, a, b], [a, a, stranger]]);
  // A teammate says which relays its helpers run for the two of us, and which computer runs each.
  const route = carryMethods(d)['elu.route'], from = { key: a, admitted: true };
  route({ relays: [relay], by: [b] }, from);
  assert.deepEqual(savedRoutes()[a], { mine: [], theirs: [relay], told: [{ helper: b, relay }] });
  route({ relays: [relay], by: ['nonsense'] }, from);
  assert.deepEqual(savedRoutes()[a], { mine: [], theirs: [relay], told: [] });
  route({ relays: [relay] }, { key: stranger, admitted: true });
  assert.equal(savedRoutes()[stranger], undefined, 'a route from someone who is no teammate is not kept');
});

// One machine's daemon as teamTick and the carry methods see it, on a team with the devbox and the Mac, in a home of its own.
function wayDaemon(t, { wayMs = 400 } = {}) {
  peerHome(t);
  const me = createIdentity({ name: 'grok' }), state = createTeam(me, 'core'), [D, M, X] = ['d', 'c', 'b'].map(char => char.repeat(64));
  for (const [key, name] of [[D, 'devbox'], [M, 'mac'], [X, 'old']]) redeemCode(createInvite(me, state.id, { hours: 1 }), key, name);
  const admitted = new Map(), sessions = new Map(), dials = new Map(), dialled = [], told = [];
  const names = new Map([[D, 'devbox'], [M, 'mac'], [X, 'old']]);
  const d = { me, testing: { join: { wayMs } }, sessions, log: () => {}, closed: false, myTeams: () => everyTeam(), teammateKeys: () => [D, M, X], machines: new Map(), name: key => names.get(key) ?? null,
    ctx: { session: key => admitted.get(key) ?? null }, node: { connections: new Map(), dialOf: key => dials.get(key) ?? null, dial: key => dialled.push(key), route: () => {}, routeOf: () => [] } };
  const session = (key, hello, request = async () => ({ relay: null, online: false })) => ({ key, admitted: true, remoteHello: hello, request, notify: (method, params) => told.push([key, method, params]) });
  return { d, me, D, M, X, admitted, sessions, dials, dialled, told, session };
}
const later = ms => new Promise(resolve => setTimeout(resolve, ms));

test('a teammate that answered but cannot be connected to directly is looked for while a computer that could carry it is still connecting or did not answer, and only then said to have no way through', async t => {
  const { d, D, M, X, admitted, sessions, dials, dialled, session } = wayDaemon(t);
  const blocked = { pending: false, open: false, code: 'HOLEPUNCH_DOUBLE_RANDOMIZED_NATS', relay: false, startedAt: 1, endedAt: 2 };
  const gone = { pending: false, open: false, code: 'PEER_NOT_FOUND', relay: false, startedAt: 1, endedAt: 2 };
  dials.set(D, blocked); dials.set(X, gone);
  // The Mac is still connecting: the devbox is looked for.
  sessions.set(M, { key: M, admitted: false }); dials.set(M, { ...gone, pending: true, endedAt: null });
  teamTick(d); await later(20);
  assert.equal(reachOf(d, D), 'looking', 'a computer that could carry it is still connecting');
  // It did not connect after all: every computer that could carry it has had its say, and none does.
  sessions.delete(M); dials.set(M, gone);
  await later(150); teamTick(d); await later(20);
  assert.equal(reachOf(d, D), 'blocked', 'no computer on the team reaches both');
  // The Mac connects, but its answer does not come in time: still looked for, and asked again within a moment.
  let asked = 0;
  const slow = session(M, { carry: 1 }, async () => { asked++; throw new EluCodeError('The teammate did not answer in time.', { timeout: true }); });
  admitted.set(M, slow); sessions.set(M, slow); d.wayWoke = true;
  teamTick(d); await later(20);
  assert.equal(reachOf(d, D), 'looking', 'an answer that did not come is not a no');
  await later(150); teamTick(d); await later(20);
  assert.equal(asked, 2, 'asked again within a moment, not minutes later');
  // It answers with a relay: the way is tried at once, and still looked for until it connects.
  const relay = 'e'.repeat(64), quick = session(M, { carry: 1 }, async () => ({ relay, ms: CARRY_MS, online: true }));
  admitted.set(M, quick); sessions.set(M, quick); dialled.length = 0;
  await later(150); teamTick(d); await later(20);
  assert.deepEqual(savedRoutes()[D].mine, [{ helper: M, relay }]);
  assert.deepEqual(dialled, [D], 'dialled through it at once');
  assert.equal(reachOf(d, D), 'looking');
});

test('a computer that connects hears of the teammates the computer it reached reaches directly, and they hear of it: each dials the other at once and looks for a way; an older build is told nothing', async t => {
  const { d, D, M, X, admitted, sessions, dialled, told, session } = wayDaemon(t);
  // On the Mac: the devbox and an older build are connected directly; one more is reached only through a relay.
  const devbox = session(D, { carry: 1, reach: 1 }), old = session(X, { carry: 1 }), grok = session(M, { carry: 1, reach: 1 });
  for (const row of [devbox, old, grok]) { admitted.set(row.key, row); sessions.set(row.key, row); }
  tellReach(d, grok);
  assert.deepEqual(told, [[M, 'elu.reach', { here: [D, X] }], [D, 'elu.reach', { here: [M] }]], 'the newcomer hears of both, the devbox hears of it, the older build hears nothing');
  told.length = 0; d.node.connections.set(M, { via: 'f'.repeat(64) });
  tellReach(d, grok);
  assert.deepEqual(told, [], 'one reached through a relay is not said to be reached');
  // On the devbox: the Mac says it reaches the Grok box, which is not connected here: dialled at once, and looked for.
  admitted.clear();
  const reach = carryMethods(d)['elu.reach'], mac = { key: M, admitted: true };
  reach({ here: [D, 'a'.repeat(64), d.me.key, 'nonsense'] }, mac);
  assert.deepEqual(dialled, [D], 'only a teammate, never this machine or a stranger');
  assert.equal(reachOf(d, D), 'looking');
  // From a computer that is not on a team with this machine, nothing is done.
  dialled.length = 0; reach({ here: [X] }, { key: 'a'.repeat(64), admitted: true });
  assert.deepEqual(dialled, []);
});

test('how a teammate is reached reads the same in the roster and in elu peers: direct, through a computer, offline, looking for a way, or offline with why', () => {
  assert.equal(reachText({ online: true, path: 'direct' }), 'direct');
  assert.equal(reachText({ online: true, path: null }), 'online');
  assert.equal(reachText({ online: true, path: 'relayed', via: "li's computer" }), "online · through li's computer");
  assert.equal(reachText({ online: true, path: 'relayed' }), 'online · through another computer');
  assert.equal(reachText({ online: false }), 'offline');
  assert.equal(reachText({ online: false, reach: 'blocked' }), 'offline · no computer on the team reaches you both');
  // A row with less room says why in fewer words, and never only that they are offline.
  assert.equal(reachText({ online: false, reach: 'blocked' }, { fit: 50 }), 'offline · no computer on the team reaches you both');
  assert.equal(reachText({ online: false, reach: 'blocked' }, { fit: 49 }), 'offline · no computer reaches you both');
  assert.equal(reachText({ online: false, reach: 'blocked' }, { fit: 36 }), 'offline · nobody reaches you both');
  assert.equal(reachText({ online: true, path: 'relayed', via: 'kim\'s computer' }, { fit: 30 }), 'through kim\'s computer');
  assert.equal(reachText({ online: true, path: 'relayed', via: 'kim\'s computer' }, { fit: 31 }), 'online · through kim\'s computer');
  assert.equal(reachText({ online: false, reach: 'blocked' }, { fit: 31 }), 'offline · no way through');
  assert.equal(reachText({ online: false, reach: 'blocked' }, { fit: 5 }), 'offline · no way through');
  assert.equal(reachText({ online: false }, { fit: 5 }), 'offline');
  // While a way is still looked for, it says so, and never that there is none.
  assert.equal(reachText({ online: false, reach: 'looking' }), 'offline · looking for a way through');
  assert.equal(reachText({ online: false, reach: 'looking' }, { fit: 30 }), 'looking for a way through');
  assert.equal(reachText({ online: false, reach: 'looking' }, { fit: 5 }), 'looking for a way');
  assert.equal(reachText({ online: false, reach: 'looking' }, { whole: true }), 'offline. Their computer is on, but your two networks do not connect directly. ELU is looking for a computer on the team that reaches you both.');
  // Whole, for the window that shows one teammate.
  assert.equal(reachText({ online: false, reach: 'blocked' }, { whole: true }), 'offline. Their computer is on, but your two networks do not connect directly, and no computer on the team reaches you both. Open ELU on another computer on the team.');
  assert.equal(reachText({ online: true, path: 'relayed', via: 'your computer studio' }, { whole: true }), 'online, through your computer studio. Your two networks do not connect directly, so it passes the connection along. It cannot read it.');
});

test('a relay made for a pair lets in those two keys only and stops letting anyone in once its time is up; an invite relay record opens only with the code', async t => {
  const servers = [], keyOf = seed => ({ publicKey: crypto.createHash('sha256').update(seed).digest() });
  const node = { keyPair: keyOf, dht: { createRawStream: () => ({}), createServer: (options, onconnection) => { const server = { options, onconnection, closed: false, listen: async keyPair => { server.keyPair = keyPair; }, close: async () => { server.closed = true; } }; servers.push(server); return server; } } };
  const carrier = createCarrier(node, Buffer.alloc(32, 7)), a = 'a'.repeat(64), b = 'b'.repeat(64), c = 'c'.repeat(64), now = Date.now();
  const lets = (server, key) => !server.options.firewall(Buffer.from(key, 'hex'));
  const first = await carrier.grant(a, a, b, now);
  assert.match(first, /^[0-9a-f]{64}$/); assert.equal(servers.length, 1);
  assert.equal(await carrier.grant(a, b, a, now), first, 'the same pair has the same relay, whoever is named first');
  assert.ok(lets(servers[0], a) && lets(servers[0], b)); assert.equal(lets(servers[0], c), false);
  const second = await carrier.grant(a, a, c, now);
  assert.notEqual(second, first, 'another pair has a relay of its own'); assert.equal(lets(servers[1], b), false);
  // Past its time it lets nobody in; with no connection left on it, it is closed.
  const later = now + CARRY_MS + 1000, real = Date.now; Date.now = () => later; t.after(() => { Date.now = real; });
  assert.equal(lets(servers[0], a), false);
  carrier.sweep(later); await new Promise(resolve => setImmediate(resolve));
  assert.ok(servers[0].closed && servers[1].closed); assert.equal(carrier.grants.size, 0);
  Date.now = real;
  // One teammate cannot fill it: six pairs each, sixteen in all.
  for (let i = 0; i < 6; i++) await carrier.grant(a, a, String(i).repeat(64));
  await assert.rejects(carrier.grant(a, a, 'f'.repeat(64)), /passing along as many connections as it can/);
  // The record an inviter publishes: sealed with a key the code gives, relay keys only.
  const keys = inviteKeys('k7qm-x2pd-9fhw'), other = inviteKeys('k7qm-x2pd-9fhx'), secret = relayKeys(keys.prover), sealed = sealRelays(secret.box, [first, second]);
  assert.deepEqual(openRelays(secret.box, sealed), [first, second]);
  assert.deepEqual(openRelays(relayKeys(other.prover).box, sealed), [], 'another code opens nothing');
  assert.deepEqual(openRelays(secret.box, null), []); assert.deepEqual(openRelays(secret.box, sealRelays(secret.box, [])), []);
  assert.ok(!sealed.toString('hex').includes(first), 'the keys are not readable in the record');
  assert.notDeepEqual(secret.record, secret.joiner);
});

test('what a join says: the line while it waits, and the reason when the two computers cannot connect', () => {
  assert.equal(joinWait(null, 3, 'Esc'), 'Looking for the person who invited you… 3 s. Their ELU must be open. Esc cancels.');
  assert.equal(joinWait({ stage: 'looking' }, 3, 'Ctrl-C'), 'Looking for the person who invited you… 3 s. Their ELU must be open. Ctrl-C cancels.');
  assert.equal(joinWait({ stage: 'connecting' }, 4, 'Esc'), 'Found them. Connecting… 4 s. Esc cancels.');
  assert.equal(joinWait({ stage: 'retrying' }, 31, 'Esc'), 'Found them, but could not connect yet. Trying again… 31 s. Esc cancels.');
  assert.equal(joinWait({ stage: 'relay', via: 'your computer studio' }, 9, 'Esc'), 'Found them. Connecting through your computer studio… 9 s. Esc cancels.');
  assert.equal(joinWait({ stage: 'relay', via: null }, 9, 'Esc'), 'Found them. Connecting through another computer… 9 s. Esc cancels.');
  // Every line that counts fits the two rows an 80-column app has for it, a long name and three digits of seconds included.
  for (const progress of [null, { stage: 'connecting' }, { stage: 'retrying' }, { stage: 'relay', via: `your computer ${'m'.repeat(32)}` }]) assert.ok(joinWait(progress, 180, 'Esc').length <= 92, joinWait(progress, 180, 'Esc'));
  // In a shell the line is redrawn in place, so it is kept to one row: it drops what the search needs first, then is cut.
  assert.equal(joinWait(null, 3, 'Ctrl-C', 79), 'Looking for the person who invited you… 3 s. Ctrl-C cancels.');
  assert.equal(joinWait(null, 3, 'Ctrl-C', 120), 'Looking for the person who invited you… 3 s. Their ELU must be open. Ctrl-C cancels.');
  assert.equal(joinWait({ stage: 'retrying' }, 31, 'Ctrl-C', 79), 'Found them, but could not connect yet. Trying again… 31 s. Ctrl-C cancels.');
  assert.equal(joinWait({ stage: 'relay', via: 'your computer studio' }, 9, 'Ctrl-C', 40), 'Found them. Connecting through your com…');
  const end = ' Join again from another network, or while ELU is open on another computer on your team or theirs.';
  assert.equal(noRoute({ theirs: 3, mine: 2 }), `Found their computer, but could not connect: their network gives every connection a new port, as a phone hotspot does. No other computer was online to pass it along.${end}`);
  assert.equal(noRoute({ theirs: 2, mine: 3, tried: ['your computer studio'] }), `Found their computer, but could not connect: your network gives every connection a new port, as a phone hotspot does. Your computer studio could not pass it along either.${end}`);
  assert.equal(noRoute({ theirs: 3, mine: 3, tried: ['li\'s computer', 'a computer on their side'] }), `Found their computer, but could not connect: both networks give every connection a new port. Li\'s computer and a computer on their side could not pass it along either.${end}`);
  assert.equal(noRoute(), `Found their computer, but could not connect: the networks between you blocked it. No other computer was online to pass it along.${end}`);
});
