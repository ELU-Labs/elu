// How a session on another computer stays one session there and here: followed once, by the id
// it was started by; kept there while it waits; caught up after a restart or a lost save; and
// one bad row leaves the others to run.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { temp } from './helpers.mjs';
import { makeTeam, withHome, registeredProject, shareProjects } from './peer-helpers.mjs';
import { saveTeamAccess } from '../lib/peer/access.mjs';
import { hostMethods, hostTick, listTick, projectKey, relist, remoteCommand, remoteConnected, remoteMachines, remoteSessions, viewMethods, viewTick, watchId } from '../lib/peer/remote.mjs';
import { repository } from '../lib/git.mjs';
import { readTask, saveTask } from '../lib/state.mjs';
import { pendingRequests, projectFolder, updateRequest } from '../lib/workspace.mjs';
import { registerProject } from '../lib/projects.mjs';
import { setLevel } from '../lib/orchestrator-settings.mjs';
import { act } from '../lib/orchestrator-actions.mjs';
import { forgetOverview } from '../lib/session-overview.mjs';
import { peerFile } from '../lib/peer/paths.mjs';
import { slotsWith } from '../lib/peer/project-share.mjs';
import * as peerFacade from '../lib/peer/index.mjs';

// A connection as the daemon hands it to a method; hello: what its hello said.
function connection(key, hello = {}) {
  const sent = [];
  return { key, admitted: true, remoteHello: { remote: 1, shared: 1, ...hello }, sent, notify: (method, params) => sent.push([method, params]), request: async () => { throw new Error('No answer'); } };
}
const context = (me, sessions = {}, logged = []) => ({ me, session: key => sessions[key] ?? null, name: key => key.slice(0, 4), box: () => null, log: line => logged.push(line), kick: () => {}, soon: () => {}, event: () => {} });
// The laptop (viewer) and the devbox (host) of one owner, the devbox with a project of the team; the two daemons joined by calls.
function pair(t, { hello = {} } = {}) {
  const team = makeTeam(t, { founderName: 'ana', memberName: 'box' }), laptop = team.founder, devbox = team.member;
  const L = laptop.identity.key, D = devbox.identity.key;
  const project = withHome(devbox.home, () => { const project = registeredProject(t, { origin: 'https://github.com/acme/shop.git' }); saveTeamAccess(team.teamId, { root: project.root }); shareProjects(D, L); return project; });
  withHome(laptop.home, () => shareProjects(L, D));
  const toHost = connection(L, hello), toViewer = connection(D, hello), logged = [];
  const hostCtx = context(devbox.identity, { [L]: toHost }, logged), viewCtx = context(laptop.identity, { [D]: toViewer }, logged);
  const host = hostMethods(hostCtx), viewer = viewMethods(viewCtx), asked = [];
  toViewer.request = async (method, params) => { asked.push([method, params]); return withHome(devbox.home, () => host[method](params, toHost)); };
  return { team, laptop, devbox, L, D, project, toHost, toViewer, hostCtx, viewCtx, host, viewer, asked, logged };
}
const ids = dir => { try { return fs.readdirSync(dir).filter(name => name.endsWith('.json')).map(name => name.slice(0, -5)).sort(); } catch { return []; } };
const hostRows = p => ids(withHome(p.devbox.home, () => peerFile('remote', 'host')));
const views = p => ids(withHome(p.laptop.home, () => peerFile('remote', 'view')));
const hostRow = (p, id) => withHome(p.devbox.home, () => JSON.parse(fs.readFileSync(peerFile('remote', 'host', `${id}.json`), 'utf8')));
const viewOf = (p, id) => withHome(p.laptop.home, () => remoteSessions().find(row => row.id === id));
// What the devbox pushed since `from`, taken by the laptop as its daemon takes it.
function deliver(p, from = 0) {
  const pushed = p.toHost.sent.slice(from).filter(([method]) => method === 'elu.remote.events');
  for (const [, params] of pushed) withHome(p.laptop.home, () => p.viewer['elu.remote.events'](params, p.toViewer));
  return pushed.flatMap(([, params]) => params.items.map(item => item.id));
}
// A session started on the devbox from the laptop, which the conductor there took as session 1.
async function startFromLaptop(p, { state = 'answered', extra = {} } = {}) {
  const { id } = await withHome(p.laptop.home, () => remoteCommand(p.viewCtx, { type: 'remoteStart', to: p.D, text: 'Make coupons upper case', permissions: 'ask' }));
  withHome(p.devbox.home, () => {
    const [request] = pendingRequests(p.project.root), at = new Date().toISOString();
    saveTask(repository(p.project.root), { id: '1', kind: 'conversation', goal: 'Make coupons upper case', state, worktree: p.project.root, base: null, branch: null, createdAt: at, runs: [], reviews: [], responses: [],
      messages: [{ at, text: 'Make coupons upper case' }, { at, from: '@lead', bot: 'lead', text: 'Upper or lower case?' }], sessions: {}, result: null, activeRole: null,
      origin: { kind: 'mine', mine: true, machine: request.mine.machine, name: request.mine.name, remoteId: request.mine.remoteId }, ...extra });
    updateRequest(p.project.root, request.id, { state: 'running', taskId: '1' });
    hostTick(p.hostCtx); relist();
  });
  deliver(p);
  await withHome(p.laptop.home, () => viewTick(p.viewCtx));
  await withHome(p.laptop.home, () => listTick(p.viewCtx));
  const item = withHome(p.laptop.home, () => remoteMachines()[0].sessions.find(row => row.title === 'Make coupons upper case'));
  return { X: id, item, Y: watchId(p.L, p.D, item.ref) };
}

test('a session started from here is read, written to and opened here by the id it was started by, so its computer follows it once', async t => {
  const p = pair(t), { X, item, Y } = await startFromLaptop(p);
  assert.equal(item.remoteId, X); assert.equal(item.id, Y, 'listed by the id both computers give it');
  assert.deepEqual([hostRows(p), views(p)], [[X], [X]]);
  // The Orchestrator here reads it: the view here is the one it reads, and nothing is watched there.
  const before = p.asked.length, commands = [];
  const read = await withHome(p.laptop.home, async () => {
    const root = path.join(temp(t), 'web'); fs.mkdirSync(root);
    const repo = projectFolder(root); registerProject(repo); setLevel('act'); forgetOverview();
    saveTask(repo, { id: '1', kind: 'conversation', base: null, branch: null, worktree: repo.root, goal: 'Oversee the sessions', botChat: 'orchestrator', state: 'answered', createdAt: new Date().toISOString(), runs: [], messages: [], reviews: [], responses: [], sessions: {}, permissions: 'auto' });
    return act('session_read', { computer: '@box', session: '1' }, { repo, task: readTask(repo, '1'), bot: { name: 'orchestrator', oversees: true, mcp: ['elu'] }, mode: 'auto', run: 'run-1',
      computers: () => [{ key: p.D, name: 'box', online: true }], machines: () => remoteMachines(), views: () => remoteSessions(), viewWaitMs: 50,
      peerCommand: async command => { commands.push(command.type); return remoteCommand(p.viewCtx, command); } });
  });
  assert.match(JSON.stringify(read), /Upper or lower case\?/, 'it reads the chat followed here');
  assert.deepEqual(commands, []);
  // Opened by its place (the cursor, a note, sessions_send by its listed id): the same view, and nothing is watched there.
  assert.deepEqual(await withHome(p.laptop.home, () => remoteCommand(p.viewCtx, { type: 'remoteWatch', to: p.D, ref: item.ref, cursor: true })), { id: X });
  await withHome(p.laptop.home, () => remoteCommand(p.viewCtx, { type: 'remoteSend', to: p.D, ref: item.ref, text: 'Upper case' }));
  assert.deepEqual(p.asked.slice(before).map(([method, params]) => [method, params.id]), [['elu.remote.send', X]]);
  assert.deepEqual([hostRows(p), views(p)], [[X], [X]], 'one row there and one view here');
  // A computer on 0.1.66 asked for it by its place is answered with that row; an older one is answered as before.
  assert.equal(withHome(p.devbox.home, () => p.host['elu.remote.watch']({ ref: item.ref, started: true }, p.toHost)).id, X);
  assert.deepEqual(hostRows(p), [X]);
  assert.equal(withHome(p.devbox.home, () => p.host['elu.remote.watch']({ ref: item.ref }, p.toHost)).id, Y);
});

test('a second watch an earlier build made of a session started from here goes, here and there, once both computers follow it by the id it was started by', async t => {
  const p = pair(t), { X, item, Y } = await startFromLaptop(p);
  // What 0.1.65 left: a second row there and a second view here, by the place.
  withHome(p.devbox.home, () => p.host['elu.remote.watch']({ ref: item.ref }, p.toHost));
  withHome(p.laptop.home, () => { const file = peerFile('remote', 'view', `${Y}.json`); fs.writeFileSync(file, JSON.stringify({ ...viewOf(p, X), id: Y, ref: item.ref, seq: 0, behind: true })); });
  assert.deepEqual([hostRows(p), views(p)], [[X, Y].sort(), [X, Y].sort()]);
  // The next list here lets the second view go, and what is still sent for it makes none again.
  await withHome(p.laptop.home, () => listTick(p.viewCtx, Date.now() + 3001));
  assert.deepEqual(views(p), [X]);
  const sent = p.toHost.sent.length;
  withHome(p.devbox.home, () => { const repo = repository(p.project.root), task = readTask(repo, '1'); task.messages.push({ at: new Date().toISOString(), text: 'And the docs' }); saveTask(repo, task); hostTick(p.hostCtx, Date.now() + 1); });
  assert.deepEqual(deliver(p, sent).sort(), [X, Y].sort(), 'a host before 0.1.66 still sends both');
  assert.deepEqual(views(p), [X]);
  assert.ok(viewOf(p, X).entries.some(entry => entry.text === 'And the docs'));
  // A host on 0.1.66 lets the second row go once the laptop says it follows its own by their start id.
  withHome(p.devbox.home, () => hostTick(p.hostCtx, Date.now() + 2));
  assert.deepEqual(hostRows(p), [X, Y].sort(), 'kept while the laptop has not said so');
  p.toHost.remoteHello.started = 1;
  withHome(p.devbox.home, () => hostTick(p.hostCtx, Date.now() + 3));
  assert.deepEqual(hostRows(p), [X]);
  // A view here still under the second id (its list had not come yet) moves to the first when its catch-up finds the row gone.
  withHome(p.laptop.home, () => { fs.rmSync(peerFile('remote', 'view', `${X}.json`)); fs.writeFileSync(peerFile('remote', 'view', `${Y}.json`), JSON.stringify({ id: Y, machine: p.D, ref: item.ref, createdAt: new Date().toISOString(), seq: 3, state: 'answered', title: 'Make coupons upper case', entries: [], steps: [], approvals: [], plan: null, diff: null, bots: [], mode: null, behind: true })); });
  await withHome(p.laptop.home, () => viewTick(p.viewCtx));
  assert.deepEqual(views(p), [X]);
  await withHome(p.laptop.home, () => viewTick(p.viewCtx));
  assert.ok(viewOf(p, X).entries.some(entry => entry.text === 'And the docs'));
});

test('a session started from here that waits for an answer there for more than a week is kept there, and one let go before is followed again by its listed place', async t => {
  const p = pair(t), { X, item } = await startFromLaptop(p, { state: 'needs_input', extra: { result: { outcome: 'needs_input', question: 'Upper or lower case?' } } });
  assert.equal(viewOf(p, X).state, 'needs_input');
  // Eight days with nothing new: it still waits for an answer, so its row there stays, and the answer goes.
  withHome(p.devbox.home, () => hostTick(p.hostCtx, Date.now() + 8 * 86400000));
  assert.deepEqual(hostRows(p), [X]);
  await withHome(p.laptop.home, () => remoteCommand(p.viewCtx, { type: 'remoteSend', id: X, text: 'Upper case' }));
  assert.equal(withHome(p.devbox.home, () => pendingRequests(p.project.root)).at(-1).goal, 'Upper case');
  // An ELU before 0.1.66 let it go anyway. An answer from here follows it again by its listed place, under the same id.
  withHome(p.devbox.home, () => { for (const ext of ['json', 'jsonl']) fs.rmSync(peerFile('remote', 'host', `${X}.${ext}`), { force: true }); });
  assert.deepEqual(await withHome(p.laptop.home, () => remoteCommand(p.viewCtx, { type: 'remoteSend', id: X, text: 'Lower case then' })), { id: X });
  assert.equal(withHome(p.devbox.home, () => pendingRequests(p.project.root)).at(-1).goal, 'Lower case then');
  assert.deepEqual([hostRows(p), views(p)], [[X], [X]]);
  // Let go again, a catch-up finds it gone there: it is followed again, and the view starts over in place.
  withHome(p.devbox.home, () => { for (const ext of ['json', 'jsonl']) fs.rmSync(peerFile('remote', 'host', `${X}.${ext}`), { force: true }); });
  withHome(p.laptop.home, () => remoteConnected(p.viewCtx, p.toViewer));
  await withHome(p.laptop.home, () => viewTick(p.viewCtx, Date.now() + 1));
  assert.deepEqual([hostRows(p), views(p)], [[X], [X]]);
  assert.notEqual(viewOf(p, X).state, 'gone');
  const sent = p.toHost.sent.length;
  withHome(p.devbox.home, () => hostTick(p.hostCtx, Date.now() + 2));
  deliver(p, sent);
  assert.equal(viewOf(p, X).state, 'needs_input');
  assert.ok(viewOf(p, X).entries.some(entry => entry.text === 'Upper or lower case?'));
  assert.equal(item.remoteId, X);
});

test('after its daemon starts again, a computer still knows which projects of the team this one has, and its catch-ups are not refused', async t => {
  const p = pair(t);
  const other = withHome(p.devbox.home, () => {
    const other = registeredProject(t); peerFacade.share(other.root, { teams: [p.team.teamId], handle: 'notes' });
    saveTask(repository(other.root), { id: '1', kind: 'conversation', goal: 'Tidy my notes', state: 'needs_input', worktree: other.root, base: null, branch: null, createdAt: new Date().toISOString(), runs: [], reviews: [], responses: [], messages: [{ at: new Date().toISOString(), text: 'Tidy my notes' }], sessions: {}, result: null });
    relist(); return other;
  });
  const slots = withHome(p.devbox.home, () => slotsWith(p.D, p.L));
  assert.equal(slots.length, 2, 'the laptop has both projects of the team');
  withHome(p.devbox.home, () => p.host['elu.remote.list']({ slots }, p.toHost));
  const { id } = withHome(p.devbox.home, () => p.host['elu.remote.watch']({ ref: `${projectKey(other.root)}:1` }, p.toHost));
  withHome(p.devbox.home, () => hostTick(p.hostCtx));
  // The devbox's daemon starts again, and the laptop's first catch-up comes before its list.
  const fresh = await import(`../lib/peer/remote.mjs?restart=${Date.now()}`);
  const after = withHome(p.devbox.home, () => fresh.hostMethods(p.hostCtx)['elu.remote.since']({ id, after: 0 }, p.toHost));
  assert.equal(after.id, id);
  assert.ok(after.events.length > 0);
});

test('events written by a daemon that stopped before it saved its row keep their numbers, and a viewer that catches up through them ends on what is true now', async t => {
  const p = pair(t);
  const start = Date.now(), stamp = n => new Date(start + n * 1000).toISOString();
  const chat = (state, texts) => withHome(p.devbox.home, () => { saveTask(repository(p.project.root), { id: '1', kind: 'conversation', goal: 'Roll the release', state, worktree: p.project.root, base: null, branch: null, createdAt: stamp(0), runs: [], reviews: [], responses: [], messages: texts.map((text, n) => ({ at: stamp(n), text })), sessions: {}, result: null, activeRole: state === 'running' ? 'lead' : null }); relist(); });
  chat('answered', ['Roll the release']);
  await withHome(p.laptop.home, () => listTick(p.viewCtx));
  const item = withHome(p.laptop.home, () => remoteMachines()[0].sessions[0]);
  const { id } = await withHome(p.laptop.home, () => remoteCommand(p.viewCtx, { type: 'remoteWatch', to: p.D, ref: item.ref }));
  withHome(p.devbox.home, () => hostTick(p.hostCtx));
  deliver(p);
  await withHome(p.laptop.home, () => viewTick(p.viewCtx));
  assert.equal(viewOf(p, id).state, 'answered');
  const kept = withHome(p.devbox.home, () => fs.readFileSync(peerFile('remote', 'host', `${id}.json`), 'utf8'));
  // A turn starts there; its events are written, and the daemon stops before its row is saved (the laptop got nothing).
  chat('running', ['Roll the release', 'And tag it']);
  withHome(p.devbox.home, () => hostTick(p.hostCtx, Date.now() + 1));
  withHome(p.devbox.home, () => fs.writeFileSync(peerFile('remote', 'host', `${id}.json`), kept));
  // The turn ends with a reply, and the daemon started again looks at it.
  chat('answered', ['Roll the release', 'And tag it', 'Tagged v1.2.']);
  withHome(p.devbox.home, () => hostTick(p.hostCtx, Date.now() + 2));
  const seqs = withHome(p.devbox.home, () => fs.readFileSync(peerFile('remote', 'host', `${id}.jsonl`), 'utf8').trim().split('\n').map(line => JSON.parse(line).seq));
  assert.equal(new Set(seqs).size, seqs.length, 'no number is used twice');
  assert.equal(hostRow(p, id).seq, Math.max(...seqs));
  // The laptop connects again and catches up through all of it.
  withHome(p.laptop.home, () => remoteConnected(p.viewCtx, p.toViewer));
  await withHome(p.laptop.home, () => viewTick(p.viewCtx, Date.now() + 3));
  assert.equal(viewOf(p, id).state, 'answered');
  assert.deepEqual(viewOf(p, id).entries.map(entry => entry.text), ['Roll the release', 'And tag it', 'Tagged v1.2.']);
});

test('a hosted session whose files cannot be written is said in the log, and the other sessions, catch-ups and lists go on', async t => {
  const p = pair(t);
  withHome(p.devbox.home, () => {
    for (const id of ['1', '2']) saveTask(repository(p.project.root), { id, kind: 'conversation', goal: `Session ${id}`, state: 'answered', worktree: p.project.root, base: null, branch: null, createdAt: new Date().toISOString(), runs: [], reviews: [], responses: [], messages: [{ at: new Date().toISOString(), text: `Session ${id}` }], sessions: {}, result: null });
    relist();
  });
  await withHome(p.laptop.home, () => listTick(p.viewCtx));
  const refs = withHome(p.laptop.home, () => remoteMachines()[0].sessions.map(row => row.ref).sort());
  const watched = [];
  for (const ref of refs) watched.push((await withHome(p.laptop.home, () => remoteCommand(p.viewCtx, { type: 'remoteWatch', to: p.D, ref }))).id);
  // The events file of the row looked at first cannot be written.
  const [bad, good] = withHome(p.devbox.home, () => { const rows = ids(peerFile('remote', 'host')); return [rows[0], rows[1]]; });
  withHome(p.devbox.home, () => { const file = peerFile('remote', 'host', `${bad}.jsonl`); fs.writeFileSync(file, ''); fs.chmodSync(file, 0o400); });
  t.after(() => withHome(p.devbox.home, () => { try { fs.chmodSync(peerFile('remote', 'host', `${bad}.jsonl`), 0o600); } catch { /* Gone already. */ } }));
  const sent = p.toHost.sent.length;
  assert.doesNotThrow(() => withHome(p.devbox.home, () => hostTick(p.hostCtx)));
  assert.ok(p.logged.some(line => line.startsWith(`remote ${bad.slice(0, 8)}`)), 'said in the log');
  assert.ok(hostRow(p, good).seq > 0, 'the other session is looked at');
  assert.deepEqual(deliver(p, sent), [good], 'and sent');
  assert.deepEqual(watched.sort(), [bad, good].sort());
});
