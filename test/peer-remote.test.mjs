import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeTeam, newHome, withHome, registeredProject, liveTask } from './peer-helpers.mjs';
import { fakeClis, git } from './helpers.mjs';
import { EventEmitter } from 'node:events';
import { readProjectSettings } from '../lib/project-settings.mjs';
import { createIdentity } from '../lib/peer/identity.mjs';
import { shareProjects } from './peer-helpers.mjs';
import { markMyComputer } from '../lib/peer/my-computers.mjs';
import { NOT_MINE, UPDATE, UPDATE_LIST, hostMethods, hostTick, listTick, projectKey, relist, remoteCommand, remoteConnected, remoteMachines, remoteSessions, viewMethods, viewTick, watchId } from '../lib/peer/remote.mjs';
import { repository } from '../lib/git.mjs';
import { EluCodeError, atomic, personalDirectory } from '../lib/util.mjs';
import { saveTeamAccess } from '../lib/peer/access.mjs';
import { leaveOp, merge, readLog } from '../lib/peer/roster.mjs';
import { otherSessions } from '../lib/peer/session-tools.mjs';
import { createInvite, redeemCode, takeMineOffer } from '../lib/peer/invite.mjs';
import { pendingRequests, removeRequest, updateRequest } from '../lib/workspace.mjs';
import { requestApproval, pendingApprovals } from '../lib/approvals.mjs';
import { Conductor, enqueue, saveConductorSettings } from '../lib/conductor.mjs';
import { boardRows, remoteRow, rowActions, rowBadge, rowTitle } from '../lib/board.mjs';
import { remoteSessions as remoteGlue } from '../lib/terminal-remote.mjs';
import { sessionChanges } from '../lib/diff.mjs';
import { sessionFiles } from '../lib/session-work.mjs';
import { peerFile } from '../lib/peer/paths.mjs';
import { teamPath } from '../lib/peer/roster.mjs';
import { readTask, saveTask, setTitle, taskDir, taskPlace, taskTitle, tasks } from '../lib/state.mjs';
import { saveSchedule, runScheduleNow, parseWhen, pauseSchedule, removeSchedule } from '../lib/schedules.mjs';
import childProcess, { spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { projectFolder } from '../lib/workspace.mjs';
import { projectSnapshot, registerProject, registeredProjects, sessionModel } from '../lib/projects.mjs';
import { localRepos, saveLocalRepos } from '../lib/peer/cards.mjs';
import { folderRemote } from '../lib/kanban-repos.mjs';
import { addCard, approveDone, boardColumns, closeSession, readBoard, sessionPlace } from '../lib/kanban.mjs';
import { CHECK_FIRST, answerCheck, checkView, moveToDone } from '../lib/owner-check.mjs';
import { deleteSession } from '../lib/session-delete.mjs';
import * as peerFacade from '../lib/peer/index.mjs';
import { listEntries, usesSavedRules } from '../lib/permission-rules.mjs';
import { getRecord, records, saveRecord } from '../lib/peer/taskstore.mjs';
import { task as a2aTask, TaskState } from '../lib/peer/a2a.mjs';
import { textMethods } from '../lib/peer/texts.mjs';
import { FRAME_MAX } from '../lib/peer/transport.mjs';
import { PIECE } from '../lib/peer/pictures.mjs';
import { savePeerPolicy } from '../lib/peer/settings.mjs';
import { approveTask, currentTask, planFile, proposeTask, reportProgress } from '../lib/plan.mjs';
import { slotsWith } from '../lib/peer/project-share.mjs';
import { setBoardOff } from '../lib/peer/shares.mjs';
import { helperBlockText } from '../lib/remote-helper.mjs';

// A connection as the daemon hands it to a method: admitted, on a build that has remote
// sessions and shared projects unless said otherwise, recording what is sent to it.
function connection(key, { remote = 1, answer = null } = {}) {
  const sent = [];
  return { key, admitted: true, remoteHello: remote ? { remote, shared: 1 } : {}, sent, notify: (method, params) => sent.push([method, params]), request: async (method, params) => { sent.push([method, params]); if (!answer) throw new Error('No answer'); return answer(method, params); } };
}
const context = (me, sessions = {}) => ({ me, session: key => sessions[key] ?? null, name: key => key.slice(0, 4), box: () => null, log: () => {}, kick: () => {}, soon: () => {}, event: () => {} });
// Ana's two machines: the team's founder (ana, the laptop) and a member (sara, the devbox).
function machines(t) {
  const team = makeTeam(t, { founderName: 'ana', memberName: 'box' });
  return { team, laptop: team.founder, devbox: team.member };
}
const METHODS = ['elu.remote.start', 'elu.remote.send', 'elu.remote.stop', 'elu.remote.answer', 'elu.remote.task', 'elu.remote.since', 'elu.remote.older', 'elu.remote.list', 'elu.remote.watch', 'elu.remote.rename', 'elu.remote.archive', 'elu.remote.delete', 'elu.remote.check'];
// botsPicked: the bots are the owner's own choice, as every start of this build says.
const START = { id: crypto.randomUUID(), text: 'Make coupons upper case', permissions: 'ask', place: null, model: null, bots: ['reviewer'], botsPicked: true };

// What only shows a session (its listing, a watch, its events and older entries) is answered to
// a teammate for a project shared with a team both are on (test/shared-project.test.mjs).
const SEES = ['elu.remote.since', 'elu.remote.older', 'elu.remote.list', 'elu.remote.watch'], ACTS = METHODS.filter(method => !SEES.includes(method));
test('every remote method is refused from a computer on no team with this one and over a connection never admitted; a teammate is told only the shared project, and a refused start leaves nothing', t => {
  const { team, laptop, devbox } = machines(t);
  const stranger = withHome(newHome(t), () => createIdentity({ name: 'eve' }));
  withHome(devbox.home, () => {
    const project = registeredProject(t), other = registeredProject(t); saveTeamAccess(team.teamId, { root: project.root });
    const teammate = connection(laptop.identity.key), outsider = connection(stranger.key), ctx = context(devbox.identity), methods = { ...hostMethods(ctx), ...viewMethods(ctx) };
    for (const method of [...METHODS, 'elu.remote.events']) assert.throws(() => methods[method]({ ...START, items: [] }, outsider), { message: NOT_MINE }, method);
    for (const method of METHODS) assert.throws(() => methods[method](START, { ...teammate, admitted: false }), { message: NOT_MINE }, method);
    assert.deepEqual(methods['elu.remote.list']({}, teammate).projects.map(row => row.id), [projectKey(project.root)], 'the team\'s project alone');
    assert.throws(() => methods['elu.remote.watch']({ ref: `${projectKey(other.root)}:1` }, teammate), { message: 'That session is not on this computer.' });
    assert.deepEqual(pendingRequests(other.root), []);
    assert.deepEqual(outsider.sent, []);
  });
});

test('a session from another computer on the shared project starts there, with its bots, in the project of our team', t => {
  const { team, laptop, devbox } = machines(t);
  withHome(devbox.home, () => {
    const from = connection(laptop.identity.key), ctx = context(devbox.identity, { [laptop.identity.key]: from }), methods = hostMethods(ctx);
    // No project here shared with it: said plainly, whoever owns that computer.
    assert.throws(() => methods['elu.remote.start'](START, from), { message: 'No project here is shared with that computer.' });
    const project = registeredProject(t); saveTeamAccess(team.teamId, { root: project.root }); shareProjects(devbox.identity.key, laptop.identity.key);
    assert.throws(() => methods['elu.remote.start']({ ...START, bots: ['nobody'] }, from), { message: '@nobody is not a bot on this computer. Make it there, or start without it.' });
    const started = methods['elu.remote.start'](START, from);
    assert.equal(started.id, START.id); assert.equal(started.project, path.basename(project.root));
    const [request] = pendingRequests(project.root);
    assert.equal(request.goal, START.text); assert.equal(request.permissions, 'ask'); assert.deepEqual(request.bots, ['reviewer']);
    assert.deepEqual(request.mine, { machine: laptop.identity.key, name: laptop.identity.key.slice(0, 4), remoteId: START.id });
    assert.equal(request.origin, undefined, 'no teammate origin: it names the computer that asked');
    assert.equal(request.computer, laptop.identity.key);
    // The same id again is the same session; another key cannot take it.
    assert.deepEqual(methods['elu.remote.start'](START, from), started);
    assert.equal(pendingRequests(project.root).length, 1);
    // A message before the session started goes with its first, as one typed here does; stop before it started takes the request back.
    assert.deepEqual(methods['elu.remote.send']({ id: START.id, text: 'And the tests' }, from), { id: START.id, added: true });
    assert.equal(pendingRequests(project.root)[0].goal, `${START.text}\n\nAnd the tests`);
    assert.throws(() => methods['elu.remote.send']({ id: crypto.randomUUID(), text: 'x' }, from), { message: 'That session is not on this computer.' });
    assert.deepEqual(methods['elu.remote.stop']({ id: START.id }, from), { stopping: true });
    assert.deepEqual(pendingRequests(project.root), []);
    // An earlier build there put @reviewer in each new session by itself and does not say the
    // bots are his: @reviewer alone from it is that default, so the session starts with none.
    const { botsPicked, ...older } = START;
    assert.equal(botsPicked, true); methods['elu.remote.start']({ ...older, id: crypto.randomUUID(), text: 'From an earlier build' }, from);
    methods['elu.remote.start']({ ...older, id: crypto.randomUUID(), text: 'Two bots from an earlier build', bots: ['reviewer', 'qa'] }, from);
    const bots = text => pendingRequests(project.root).find(row => row.goal === text).bots;
    assert.deepEqual([bots('From an earlier build'), bots('Two bots from an earlier build')], [[], ['reviewer', 'qa']]);
  });
});

// The laptop's daemon asks before it starts: an older build there is not asked, and starts as before.
test('my computer asks where a session would run there, and an older build there is not asked', async t => {
  const { laptop, devbox } = machines(t);
  await withHome(laptop.home, async () => {
    shareProjects(laptop.identity.key, devbox.identity.key);
    const answers = { 'elu.remote.folders': { pick: true, root: '/home/ana', project: 'home', folders: [{ path: '/home/ana', label: '~', name: 'home', project: true }, { path: '/home/ana/shop', label: '~/shop', name: 'shop', project: false }, { path: 'not/absolute', label: 'x', name: 'x', project: false }, { path: '/home/ana/\u0007bell', label: 'bell', name: 'bell', project: false }] }, 'elu.remote.start': { id: START.id, project: 'shop' } };
    const other = connection(devbox.identity.key, { answer: method => answers[method] }); other.remoteHello = { remote: 1, shared: 1, folders: 1 };
    const ctx = context(laptop.identity, { [devbox.identity.key]: other });
    assert.deepEqual(await remoteCommand(ctx, { type: 'remoteFolders', to: devbox.identity.key }), { pick: true, root: '/home/ana', project: 'home', folders: [{ path: '/home/ana', label: '~', name: 'home', project: true }, { path: '/home/ana/shop', label: '~/shop', name: 'shop', project: false }] }, 'a folder that is not a whole path is left out');
    const started = await remoteCommand(ctx, { type: 'remoteStart', to: devbox.identity.key, text: 'Where are the tests?', permissions: 'ask', folder: '/home/ana/shop' });
    assert.equal(started.project, 'shop');
    assert.deepEqual(other.sent.find(([method]) => method === 'elu.remote.start')[1].folder, '/home/ana/shop');
    // No folder picked: the start says nothing of one, as an older build expects.
    await remoteCommand(ctx, { type: 'remoteStart', to: devbox.identity.key, text: 'Again', permissions: 'ask' });
    assert.equal('folder' in other.sent.filter(([method]) => method === 'elu.remote.start')[1][1], false);
    // An older build: not asked, and the app starts where it would before.
    const old = connection(devbox.identity.key, { answer: () => ({}) });
    assert.deepEqual(await remoteCommand(context(laptop.identity, { [devbox.identity.key]: old }), { type: 'remoteFolders', to: devbox.identity.key }), { pick: false, root: null, project: null, folders: [], older: true });
    assert.deepEqual(old.sent, [], 'nothing was asked of it');
  });
});

test('the project /access chose decides where a session from another computer runs, among the shared projects', t => {
  const { team, laptop, devbox } = machines(t);
  withHome(devbox.home, () => {
    const from = connection(laptop.identity.key), methods = hostMethods(context(devbox.identity, { [laptop.identity.key]: from }));
    const start = () => methods['elu.remote.start']({ ...START, id: crypto.randomUUID(), bots: [] }, from);
    const older = registeredProject(t), newer = registeredProject(t); shareProjects(devbox.identity.key, laptop.identity.key);
    chat(older.root, 1, { minutes: 30 }); chat(newer.root, 1, { minutes: 5 });
    saveTeamAccess(team.teamId, { root: older.root });
    start(); assert.equal(pendingRequests(older.root).length, 1); assert.equal(pendingRequests(newer.root).length, 0);
    saveTeamAccess(team.teamId, { root: newer.root });
    start(); assert.equal(pendingRequests(older.root).length, 1); assert.equal(pendingRequests(newer.root).length, 1);
    // A computer on no team with this one is refused, and nothing is queued.
    const kim = connection('e'.repeat(64));
    assert.throws(() => methods['elu.remote.start']({ ...START, id: crypto.randomUUID(), bots: [] }, kim), { message: NOT_MINE });
    assert.equal(pendingRequests(older.root).length + pendingRequests(newer.root).length, 2);
  });
});
test('mine on a request is checked and never mixed with a teammate origin', t => {
  const { devbox, laptop } = machines(t);
  withHome(devbox.home, () => {
    const project = registeredProject(t), mine = { machine: laptop.identity.key, name: 'ana', remoteId: START.id };
    assert.throws(() => enqueue(project.root, 'x', { mine: { ...mine, machine: 'nope' } }), /needs its key/);
    assert.throws(() => enqueue(project.root, 'x', { mine: { ...mine, extra: 1 } }));
    assert.throws(() => enqueue(project.root, 'x', { mine, continuationTaskId: '1' }), { message: 'Only a new session comes from another computer.' });
  });
});

// The host's events as one tick makes them, folded on the viewer. A gap waits for a catch-up.
test('events stream to the viewer, a gap is caught up by seq, and approvals are answered once from either side', async t => {
  const { team, laptop, devbox } = machines(t);
  const project = withHome(devbox.home, () => { const project = registeredProject(t); saveTeamAccess(team.teamId, { root: project.root }); shareProjects(devbox.identity.key, laptop.identity.key); return project; });
  withHome(laptop.home, () => { shareProjects(laptop.identity.key, devbox.identity.key); });
  // The two daemons, joined by calls: each side's methods run in its own home.
  const toHost = connection(laptop.identity.key), toViewer = connection(devbox.identity.key);
  const hostCtx = context(devbox.identity, { [laptop.identity.key]: toHost }), viewCtx = context(laptop.identity, { [devbox.identity.key]: toViewer });
  const host = hostMethods(hostCtx), viewer = viewMethods(viewCtx);
  toViewer.request = (method, params) => withHome(devbox.home, () => host[method](params, toHost));
  const started = await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteStart', to: devbox.identity.key, text: 'Make coupons upper case', permissions: 'ask', bots: ['reviewer'] }));
  assert.equal(started.project, path.basename(project.root));
  // The bots he chose here, said to be his: the session there starts with them.
  assert.deepEqual(withHome(devbox.home, () => pendingRequests(project.root)[0].bots), ['reviewer']);
  const viewed = () => withHome(laptop.home, () => remoteSessions().find(row => row.id === started.id));
  assert.equal(viewed().behind, true, 'it catches up at once');
  // Before the conductor takes it, the host says it is starting.
  withHome(devbox.home, () => hostTick(hostCtx));
  let pushed = toHost.sent.filter(([method]) => method === 'elu.remote.events');
  assert.equal(pushed.length, 1, 'events pushed to my other computer');
  assert.equal(pushed[0][1].items[0].events[0].state, 'starting');
  // The conductor took the request: the session (an editing one here) has a record and changes.
  const taskId = '1';
  withHome(devbox.home, () => { liveTask(project.root, { id: taskId, goal: 'Make coupons upper case' }); const [request] = pendingRequests(project.root); updateRequest(project.root, request.id, { state: 'running', taskId }); hostTick(hostCtx); });
  pushed = toHost.sent.filter(([method]) => method === 'elu.remote.events');
  assert.equal(pushed.length, 2);
  // The viewer missed the first push: what it has starts after a gap, so it shows nothing yet and catches up.
  withHome(laptop.home, () => viewer['elu.remote.events'](pushed[1][1], toViewer));
  assert.equal(viewed().seq, 0); assert.equal(viewed().behind, true);
  await withHome(laptop.home, () => viewTick(viewCtx));
  const caught = viewed();
  assert.equal(caught.behind, false); assert.equal(caught.state, 'ready'); assert.equal(caught.title, 'Make coupons upper case');
  assert.match(caught.diff.summary, /^1 file · \+\d+ −\d+$/); assert.match(caught.diff.patch, /value\.trim\(\)/);
  assert.equal(caught.seq, withHome(devbox.home, () => JSON.parse(fs.readFileSync(path.join(process.env.XDG_CONFIG_HOME, 'elu-code', 'peer', 'remote', 'host', `${started.id}.json`), 'utf8')).seq));
  // Events already folded are not folded twice; one past a gap waits for the next catch-up.
  withHome(laptop.home, () => viewer['elu.remote.events'](pushed[1][1], toViewer));
  assert.equal(viewed().seq, caught.seq);
  withHome(laptop.home, () => viewer['elu.remote.events']({ items: [{ id: started.id, events: [{ seq: caught.seq + 5, type: 'step', text: 'later' }] }] }, toViewer));
  assert.equal(viewed().behind, true);
  assert.ok(!viewed().steps?.some(step => step.text === 'later'), 'nothing out of order is shown');
  // Another key's events for this session are dropped.
  withHome(laptop.home, () => assert.throws(() => viewer['elu.remote.events']({ items: [{ id: started.id, events: [{ seq: caught.seq + 1, type: 'step', text: 'forged' }] }] }, connection('e'.repeat(64))), { message: NOT_MINE }));
  // An approval the session waits for there: answered here, and only once.
  withHome(devbox.home, () => requestApproval({ id: 'approval-1x', root: project.root, taskId, role: 'lead', vendor: 'claude', tool: 'Bash', input: { command: 'touch x' } }));
  assert.deepEqual(await withHome(devbox.home, () => host['elu.remote.answer']({ id: started.id, approval: 'approval-1x', decision: 'allow' }, toHost)), { answered: true });
  assert.deepEqual(await withHome(devbox.home, () => host['elu.remote.answer']({ id: started.id, approval: 'approval-1x', decision: 'deny' }, toHost)), { answered: false }, 'the first answer wins');
  withHome(devbox.home, () => assert.deepEqual(pendingApprovals({ taskId }), []));
  // One the host's owner answers there is answered for the viewer too.
  withHome(devbox.home, () => requestApproval({ id: 'approval-2', root: project.root, taskId, role: 'bot:reviewer', vendor: 'claude', tool: 'Bash', input: { command: 'ls' } }));
  assert.deepEqual(await withHome(devbox.home, () => host['elu.remote.answer']({ id: started.id, approval: 'approval-2', decision: 'deny' }, toHost)), { answered: true });
  assert.deepEqual(await withHome(devbox.home, () => host['elu.remote.answer']({ id: started.id, approval: 'approval-2', decision: 'allow' }, toHost)), { answered: false });
  assert.throws(() => withHome(devbox.home, () => host['elu.remote.answer']({ id: started.id, approval: 'approval-2', decision: 'maybe' }, toHost)), { message: 'Answer allow or deny.' });
  // A refresh script to keep is allowed only where it shows whole, on the computer it runs on: from here it can be declined.
  withHome(devbox.home, () => requestApproval({ id: 'approval-s1', root: project.root, taskId, role: 'lead', vendor: 'codex', tool: 'ArtifactScript', input: { command: 'elu artifacts script 1 refresh.sh' }, title: 'Save the refresh script of "Chat eval", which ELU runs every 1 min', script: { artifact: 'Chat eval', every: 1, text: 'cat results.json\n' } }));
  for (const always of [undefined, 'project']) assert.throws(() => withHome(devbox.home, () => host['elu.remote.answer']({ id: started.id, approval: 'approval-s1', decision: 'allow', ...(always ? { always } : {}) }, toHost)), { message: 'A refresh script is allowed on the computer it runs on, where it shows whole. n declines it from here.' });
  withHome(devbox.home, () => assert.deepEqual(pendingApprovals({ taskId }).map(row => row.id), ['approval-s1']));
  assert.deepEqual(await withHome(devbox.home, () => host['elu.remote.answer']({ id: started.id, approval: 'approval-s1', decision: 'deny' }, toHost)), { answered: true });
});

// The owner's case, on a session that runs on his other computer: what its model thinks and
// does shows here as it happens, and folds into one line above its reply once the turn ends,
// as in a session here. Each step goes once, and again when it changes.
test('what a turn does on my other computer shows here step by step, then folds above its reply', async t => {
  const { team, laptop, devbox } = machines(t);
  const project = withHome(devbox.home, () => { const project = registeredProject(t); saveTeamAccess(team.teamId, { root: project.root }); shareProjects(devbox.identity.key, laptop.identity.key); return project; });
  withHome(laptop.home, () => { shareProjects(laptop.identity.key, devbox.identity.key); });
  const toHost = connection(laptop.identity.key), toViewer = connection(devbox.identity.key);
  const hostCtx = context(devbox.identity, { [laptop.identity.key]: toHost }), viewCtx = context(laptop.identity, { [devbox.identity.key]: toViewer });
  const host = hostMethods(hostCtx), viewer = viewMethods(viewCtx);
  toViewer.request = (method, params) => withHome(devbox.home, () => host[method](params, toHost));
  const started = await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteStart', to: devbox.identity.key, text: 'Why do coupons fail?', permissions: 'ask' }));
  const viewed = () => withHome(laptop.home, () => remoteSessions().find(row => row.id === started.id));
  // Each tick there, its events reach here in order; a gap is caught up.
  let given = 0;
  const tick = async () => {
    withHome(devbox.home, () => hostTick(hostCtx));
    const pushes = toHost.sent.filter(([method]) => method === 'elu.remote.events');
    for (const [, params] of pushes.slice(given)) withHome(laptop.home, () => viewer['elu.remote.events'](params, toViewer));
    given = pushes.length;
    if (viewed().behind) await withHome(laptop.home, () => viewTick(viewCtx));
  };
  await tick();
  // The session there is a step into its turn: a thought, a file read, a command running.
  const say = content => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [content] }, parent_tool_use_id: null });
  const { repo, worktree } = withHome(devbox.home, () => liveTask(project.root, { id: '1', goal: 'Why do coupons fail?', state: 'running' }));
  const log = path.join(taskDir(repo, '1'), 'lead-1.log'), startedAt = new Date(Date.now() - 65000).toISOString();
  fs.writeFileSync(log, [say({ type: 'thinking', thinking: 'The codes should compare in upper case.' }), say({ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: path.join(worktree, 'src', 'coupon.mjs') } }),
    JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'x' }] } }), say({ type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'npm test' } })].join('\n') + '\n');
  withHome(devbox.home, () => { saveTask(repo, { ...readTask(repo, '1'), activeLog: log, activeSince: startedAt }); const [request] = pendingRequests(project.root); updateRequest(project.root, request.id, { state: 'running', taskId: '1' }); });
  await tick();
  let open = false; const asked = [];
  const glue = remoteGlue({ facade: { mineRows: () => [], remoteSessions: () => [] }, peerRead: () => null, peerCommand: async () => ({}), chatMessage: ({ title, text }) => `${title}\n${text}`, ink: text => text, colour: false, stepsShown: key => { asked.push(key); return open; } });
  const drawn = () => glue.view(remoteRow(viewed(), 'devbox'), 80);
  // Only what it does now shows: the command still running, under one line for the steps before it.
  assert.match(drawn(), /Working on @devbox\n\n▸ 2 earlier steps · ctrl\+o shows all\n● Run: npm test(\n\n|$)/, 'the newest step, the ones before folded');
  assert.doesNotMatch(drawn(), /✻ The codes|Read: src/);
  open = true;
  assert.match(drawn(), /Working on @devbox\n\n▾ 2 earlier steps · ctrl\+o hides them\n✻ The codes should compare in upper case\.\n✓ Read: src\/coupon\.mjs\n● Run: npm test/, 'open: every step so far');
  open = false;
  const acts = () => toHost.sent.filter(([method]) => method === 'elu.remote.events').flatMap(([, params]) => params.items.flatMap(item => item.events)).filter(event => event.type === 'act');
  assert.equal(acts().length, 3); assert.ok(!JSON.stringify(acts()).includes(worktree), 'no path of that computer goes');
  // The command ends and the turn with it: the reply, with the steps folded above it.
  fs.appendFileSync(log, [JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't2', content: 'not ok', is_error: true }] } }), say({ type: 'text', text: 'Fixing normalize.' }),
    JSON.stringify({ type: 'result', subtype: 'success', structured_output: { outcome: 'done', summary: 'Codes compare in upper case now.' } })].join('\n') + '\n');
  withHome(devbox.home, () => { const task = readTask(repo, '1'); saveTask(repo, { ...task, state: 'answered', activeRole: null, activeLog: null, runs: [{ role: 'lead', vendor: 'claude', logFile: log, code: 0, startedAt, at: new Date().toISOString() }] }); });
  await tick();
  assert.equal(acts().length, 5, 'the command again, now failed, and the text: nothing sent twice');
  assert.match(drawn(), /▸ 4 steps in 1m \d+s · ctrl\+o shows them\n\n[^\n]*on @devbox[^\n]*\nCodes compare in upper case now\./, 'folded above the reply');
  assert.doesNotMatch(drawn(), /Working on @devbox|✗ Run: npm test/);
  // The turn is the same one while it works and once it ended, so one opened while it worked stays open.
  assert.equal(new Set(asked).size, 1, `one key for the turn: ${asked.map(key => key.replace('\0', ' ')).join(', ')}`);
  open = true;
  assert.match(drawn(), /▾ 4 steps in 1m \d+s · ctrl\+o hides them\n✻ The codes should compare in upper case\.\n✓ Read: src\/coupon\.mjs\n✗ Run: npm test\n• Fixing normalize\.\n\n[^\n]*on @devbox/);
  // A computer whose ELU sends no runs still shows the newest lines of its activity.
  const old = { ...viewed(), runs: undefined, state: 'running', steps: [{ at: startedAt, text: 'model: Read src/coupon.mjs' }] };
  assert.match(glue.view(remoteRow(old, 'devbox'), 80), /Working on @devbox\n\nmodel: Read src\/coupon\.mjs/);
});

// A turn there whose program prints only when it ends (Antigravity where ACP is not proven,
// or could not start) has no step to send. Its run goes with the program's name, and the view
// here counts its time and says so, as the chat there does; the line goes when the run ends.
test('a turn on my other computer that prints only when it ends shows here how long it has worked and that the program reports at the end', async t => {
  const { team, laptop, devbox } = machines(t);
  const project = withHome(devbox.home, () => { const project = registeredProject(t); saveTeamAccess(team.teamId, { root: project.root }); shareProjects(devbox.identity.key, laptop.identity.key); return project; });
  withHome(laptop.home, () => { shareProjects(laptop.identity.key, devbox.identity.key); });
  const toHost = connection(laptop.identity.key), toViewer = connection(devbox.identity.key);
  const hostCtx = context(devbox.identity, { [laptop.identity.key]: toHost }), viewCtx = context(laptop.identity, { [devbox.identity.key]: toViewer });
  const host = hostMethods(hostCtx), viewer = viewMethods(viewCtx);
  toViewer.request = (method, params) => withHome(devbox.home, () => host[method](params, toHost));
  const started = await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteStart', to: devbox.identity.key, text: 'Why do coupons fail?', permissions: 'full' }));
  const viewed = () => withHome(laptop.home, () => remoteSessions().find(row => row.id === started.id));
  let given = 0;
  const tick = async () => {
    withHome(devbox.home, () => hostTick(hostCtx));
    const pushes = toHost.sent.filter(([method]) => method === 'elu.remote.events');
    for (const [, params] of pushes.slice(given)) withHome(laptop.home, () => viewer['elu.remote.events'](params, toViewer));
    given = pushes.length;
    if (viewed().behind) await withHome(laptop.home, () => viewTick(viewCtx));
  };
  await tick();
  // The session there is a minute into a headless turn: its log is empty, and the session says its run prints at the end.
  const { repo } = withHome(devbox.home, () => liveTask(project.root, { id: '1', goal: 'Why do coupons fail?', state: 'running' }));
  const log = path.join(taskDir(repo, '1'), 'lead-1.log'), startedAt = new Date(Date.now() - 65000).toISOString();
  fs.writeFileSync(log, '');
  withHome(devbox.home, () => { saveTask(repo, { ...readTask(repo, '1'), activeLog: log, activeSince: startedAt, activeSilent: { log, name: 'Antigravity' } }); const [request] = pendingRequests(project.root); updateRequest(project.root, request.id, { state: 'running', taskId: '1' }); });
  await tick();
  const glue = remoteGlue({ facade: { mineRows: () => [], remoteSessions: () => [] }, peerRead: () => null, peerCommand: async () => ({}), chatMessage: ({ title, text }) => `${title}\n${text}`, ink: text => text, colour: false, stepsShown: () => false });
  const drawn = () => glue.view(remoteRow(viewed(), 'devbox'), 80);
  assert.match(drawn(), /Working on @devbox\n\n1m \d+s so far\. Antigravity reports only when it ends\./, 'the time it has worked, and why no step shows');
  const sent = () => toHost.sent.filter(([method]) => method === 'elu.remote.events').flatMap(([, params]) => params.items.flatMap(item => item.events)).filter(event => event.type === 'run');
  assert.deepEqual(sent().map(event => [event.silent, event.count, event.at]), [['Antigravity', 0, null]], 'the run goes once, with its program\'s name');
  assert.ok(!JSON.stringify(sent()).includes(path.dirname(log)), 'no path of that computer goes');
  // A run of another turn there that shows its steps is not marked: an older log named by the flag does not count.
  withHome(devbox.home, () => saveTask(repo, { ...readTask(repo, '1'), activeSilent: { log: path.join(taskDir(repo, '1'), 'lead-0.log'), name: 'Antigravity' } }));
  await tick();
  assert.doesNotMatch(drawn(), /reports only when it ends/, 'the flag names another run');
  withHome(devbox.home, () => saveTask(repo, { ...readTask(repo, '1'), activeSilent: { log, name: 'Antigravity' } }));
  await tick();
  assert.match(drawn(), /Antigravity reports only when it ends\./);
  // The run ends there: the line goes with it.
  withHome(devbox.home, () => { const { activeSilent: _silent, ...task } = readTask(repo, '1'); saveTask(repo, { ...task, state: 'answered', activeRole: null, activeLog: null, runs: [{ role: 'lead', vendor: 'agy', logFile: log, code: 0, startedAt, at: new Date().toISOString() }] }); });
  await tick();
  assert.doesNotMatch(drawn(), /reports only when it ends|Working on @devbox/);
  assert.equal(viewed().runs.at(-1).silent, undefined); assert.ok(viewed().runs.at(-1).at, 'the run ended here too');
});

// The owner watches his devbox sessions from his Mac, and saw "is working" for ten minutes with
// nothing else. What real Claude Code 2.1.322 sends in a long turn (rows in their real
// shapes, made-up content) shows here as it does there: a thought counted in tokens, how long
// a silent command has run, the command in the background; and a turn stopped there keeps its steps.
test('a long turn on my other computer shows here its thought in tokens, how long its command has run and its background command; stopped, its steps stay', async t => {
  const { team, laptop, devbox } = machines(t);
  const project = withHome(devbox.home, () => { const project = registeredProject(t); saveTeamAccess(team.teamId, { root: project.root }); shareProjects(devbox.identity.key, laptop.identity.key); return project; });
  withHome(laptop.home, () => { shareProjects(laptop.identity.key, devbox.identity.key); });
  const toHost = connection(laptop.identity.key), toViewer = connection(devbox.identity.key);
  const hostCtx = context(devbox.identity, { [laptop.identity.key]: toHost }), viewCtx = context(laptop.identity, { [devbox.identity.key]: toViewer });
  const host = hostMethods(hostCtx), viewer = viewMethods(viewCtx);
  toViewer.request = (method, params) => withHome(devbox.home, () => host[method](params, toHost));
  const started = await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteStart', to: devbox.identity.key, text: 'Run the coupon tests', permissions: 'ask' }));
  const viewed = () => withHome(laptop.home, () => remoteSessions().find(row => row.id === started.id));
  let given = 0;
  const tick = async () => {
    withHome(devbox.home, () => hostTick(hostCtx));
    const pushes = toHost.sent.filter(([method]) => method === 'elu.remote.events');
    for (const [, params] of pushes.slice(given)) withHome(laptop.home, () => viewer['elu.remote.events'](params, toViewer));
    given = pushes.length;
    if (viewed().behind) await withHome(laptop.home, () => viewTick(viewCtx));
  };
  await tick();
  const SESSION = '0e2f1a54-7c3b-4d19-9a6e-5b8c2d7f4a10', ID = '4f1c2b7e-9d3a-4e58-8b61-0a7c5d2e9f34', TEST = 'toolu_01Qm7RtYpL2nXv8KcWd4HsZb', WATCH = 'toolu_01Bn5VgTjM9rPx3LqWz6KdYc';
  const row = value => JSON.stringify({ ...value, session_id: SESSION, uuid: ID });
  const say = content => row({ type: 'assistant', message: { id: 'msg_01', role: 'assistant', content: [content] }, parent_tool_use_id: null });
  const tokens = (total, delta) => row({ type: 'system', subtype: 'thinking_tokens', estimated_tokens: total, estimated_tokens_delta: delta });
  const task = (subtype, id, fields) => row({ type: 'system', subtype, task_id: id, run_id: `0${id}-85fcba98`, ...fields });
  const { repo } = withHome(devbox.home, () => liveTask(project.root, { id: '1', goal: 'Run the coupon tests', state: 'running' }));
  const log = path.join(taskDir(repo, '1'), 'lead-1.log'), now = Date.now(), startedAt = new Date(now - 140000).toISOString();
  // Written as it was at each time: a log carries no times, and a row's time is its log's last write when read.
  const write = (at, rows) => { fs.appendFileSync(log, rows.join('\n') + '\n'); fs.utimesSync(log, at / 1000, at / 1000); };
  write(now - 135000, [tokens(50, 50), tokens(209, 159)]);
  withHome(devbox.home, () => { saveTask(repo, { ...readTask(repo, '1'), activeLog: log, activeSince: startedAt }); const [request] = pendingRequests(project.root); updateRequest(project.root, request.id, { state: 'running', taskId: '1' }); });
  await tick();
  let open = false;
  const glue = remoteGlue({ facade: { mineRows: () => [], remoteSessions: () => [] }, peerRead: () => null, peerCommand: async () => ({}), chatMessage: ({ title, text }) => `${title}\n${text}`, ink: text => text, colour: false, stepsShown: () => open });
  const drawn = () => glue.view(remoteRow(viewed(), 'devbox'), 80);
  assert.match(drawn(), /Working on @devbox\n\n✻ thinking · 209 tokens(\n\n|$)/, 'the thought, counted while it goes');
  // The thought ends with no text; a watcher goes to the background; the tests print nothing for two minutes.
  write(now - 130000, [tokens(1240, 1031), say({ type: 'thinking', thinking: '', signature: 'EuYBCkYIBxgCKkD' }),
    say({ type: 'tool_use', id: WATCH, name: 'Bash', input: { command: 'npm run watch', run_in_background: true } }), task('task_started', 'bd27w0ond', { tool_use_id: WATCH, description: 'npm run watch', is_backgrounded: true, task_type: 'local_bash' }),
    row({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: WATCH, content: 'Command running in background with ID: bd27w0ond' }] }, parent_tool_use_id: null }),
    row({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'bd27w0ond', run_id: '0bd27w0ond-85fcba98', task_type: 'local_bash', description: 'npm run watch' }] }),
    say({ type: 'tool_use', id: TEST, name: 'Bash', input: { command: 'npm test' } }), task('task_started', 'bumf0lxl0', { tool_use_id: TEST, description: 'npm test', is_backgrounded: false, task_type: 'local_bash' })]);
  await tick();
  assert.match(drawn(), /Working on @devbox\n\n▸ 2 earlier steps · ctrl\+o shows all\n● Run: npm test · 2m 1\ds\n● 1 background command: npm run watch · 2m 1\ds(\n\n|$)/, 'each line with its time, counted on this computer from when it started there');
  open = true;
  assert.match(drawn(), /Working on @devbox\n\n▾ 2 earlier steps · ctrl\+o hides them\n✻ thought · 1\.2k tokens\n✓ Run: npm run watch\n● Run: npm test · 2m 1\ds\n● 1 background command: npm run watch · 2m 1\ds(\n\n|$)/, 'open: every step');
  open = false;
  for (let n = 0; n < 4; n++) write(now - 130000 + (n + 1) * 30000, [row({ type: 'tool_progress', tool_use_id: `${TEST}-heartbeat-${n}`, tool_name: 'Bash', parent_tool_use_id: TEST, elapsed_time_seconds: (n + 1) * 30, heartbeat: true })]);
  const acts = () => toHost.sent.filter(([method]) => method === 'elu.remote.events').flatMap(([, params]) => params.items.flatMap(item => item.events)).filter(event => event.type === 'act');
  const sent = acts().length;
  await tick();
  assert.equal(acts().length, sent, 'heartbeats that agree with the start change no step: nothing is sent again');
  assert.deepEqual(acts().slice(-2).map(({ kind, text, status, since, count }) => ({ kind, text, status, since, count })), [{ kind: 'tool', text: 'Run: npm test', status: 'running', since: now - 130000, count: undefined }, { kind: 'background', text: 'npm run watch', status: undefined, since: now - 130000, count: 1 }]);
  assert.deepEqual(acts().filter(event => event.kind === 'thinking').map(({ text, tokens, live }) => ({ text, tokens, live })), [{ text: '', tokens: 209, live: true }, { text: '', tokens: 1240, live: undefined }], 'the count again when it changed');
  // Stopped there (/stop): the turn is no run of the session, and what it did stays in its chat here.
  const at = new Date(now).toISOString();
  withHome(devbox.home, () => { const kept = readTask(repo, '1'); saveTask(repo, { ...kept, state: 'stopped', activeRole: null, activeLog: null, stops: [{ role: 'lead', logFile: log, startedAt, at }] }); });
  await tick();
  assert.match(drawn(), /▸ 3 steps in 2m 20s · stopped · ctrl\+o shows them/);
  assert.doesNotMatch(drawn(), /Working on @devbox|● Run|background command/);
  open = true;
  assert.match(drawn(), /▾ 3 steps in 2m 20s · stopped · ctrl\+o hides them\n✻ thought · 1\.2k tokens\n✓ Run: npm run watch\n■ Run: npm test · stopped after 2m 10s(\n\n|$)/, 'the command it was cut in, and for how long it had run');
  // A step with a count or a time that is no number is taken without it.
  const before = viewed().runs.at(-1).steps.length;
  withHome(laptop.home, () => viewer['elu.remote.events']({ items: [{ id: started.id, events: [{ seq: viewed().seq + 1, type: 'act', run: viewed().runs.at(-1).run, n: before, kind: 'background', text: 'x', since: 'soon', count: -4, tokens: 1.5, seconds: '9' }] }] }, toViewer));
  assert.deepEqual(viewed().runs.at(-1).steps.at(-1), { kind: 'background', text: 'x', count: 1 });
});

// Two helper agents work side by side on my other computer. What the turn does now shows here
// as it shows there: both agents still running, and the newest step of one under its own agent.
// Each helper step names its agent by its place in the run; one with no such place (an ELU
// before 0.1.26 sends none) shows under the last agent, as before.
test('two helper agents at work on my other computer: the newest step of one shows here under its own agent, beside the other', async t => {
  const { team, laptop, devbox } = machines(t);
  const project = withHome(devbox.home, () => { const project = registeredProject(t); saveTeamAccess(team.teamId, { root: project.root }); shareProjects(devbox.identity.key, laptop.identity.key); return project; });
  withHome(laptop.home, () => { shareProjects(laptop.identity.key, devbox.identity.key); });
  const toHost = connection(laptop.identity.key), toViewer = connection(devbox.identity.key);
  const hostCtx = context(devbox.identity, { [laptop.identity.key]: toHost }), viewCtx = context(laptop.identity, { [devbox.identity.key]: toViewer });
  const host = hostMethods(hostCtx), viewer = viewMethods(viewCtx);
  toViewer.request = (method, params) => withHome(devbox.home, () => host[method](params, toHost));
  const started = await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteStart', to: devbox.identity.key, text: 'Check both paths', permissions: 'ask' }));
  const viewed = () => withHome(laptop.home, () => remoteSessions().find(row => row.id === started.id));
  let given = 0;
  const tick = async () => {
    withHome(devbox.home, () => hostTick(hostCtx));
    const pushes = toHost.sent.filter(([method]) => method === 'elu.remote.events');
    for (const [, params] of pushes.slice(given)) withHome(laptop.home, () => viewer['elu.remote.events'](params, toViewer));
    given = pushes.length;
    if (viewed().behind) await withHome(laptop.home, () => viewTick(viewCtx));
  };
  await tick();
  const say = (content, parent = null) => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [content] }, parent_tool_use_id: parent });
  const result = id => JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'x' }] } });
  const { repo, worktree } = withHome(devbox.home, () => liveTask(project.root, { id: '1', goal: 'Check both paths', state: 'running' }));
  const log = path.join(taskDir(repo, '1'), 'lead-1.log'), file = name => path.join(worktree, 'src', name);
  fs.writeFileSync(log, [say({ type: 'thinking', thinking: 'Two paths to check.' }),
    say({ type: 'tool_use', id: 'checkout', name: 'Agent', input: { description: 'Check the checkout path', prompt: 'Look' } }), say({ type: 'tool_use', id: 'refund', name: 'Agent', input: { description: 'Check the refund path', prompt: 'Look' } }),
    say({ type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: file('refund.mjs') } }, 'refund'), result('r1'),
    say({ type: 'tool_use', id: 'c1', name: 'Read', input: { file_path: file('checkout.mjs') } }, 'checkout')].join('\n') + '\n');
  withHome(devbox.home, () => { saveTask(repo, { ...readTask(repo, '1'), activeLog: log, activeSince: new Date().toISOString() }); const [request] = pendingRequests(project.root); updateRequest(project.root, request.id, { state: 'running', taskId: '1' }); });
  await tick();
  const glue = remoteGlue({ facade: { mineRows: () => [], remoteSessions: () => [] }, peerRead: () => null, peerCommand: async () => ({}), chatMessage: ({ title, text }) => `${title}\n${text}`, ink: text => text, colour: false, stepsShown: () => false });
  const drawn = () => glue.view(remoteRow(viewed(), 'devbox'), 80);
  assert.deepEqual(viewed().runs.at(-1).steps.map(step => step.under), [undefined, undefined, undefined, 2, 1], 'each helper step names its agent');
  assert.match(drawn().replace(/ · \d+s$/gm, ''), /Working on @devbox\n\n▸ 2 earlier steps · ctrl\+o shows all\n● Agent: Check the checkout path\n {2}● Read: src\/checkout\.mjs\n● Agent: Check the refund path(\n\n|$)/, 'under its own agent, the other still running');
  // A step that names no agent, or one that is not a call, shows under the last agent, as before.
  const run = viewed().runs.at(-1).run, n = viewed().runs.at(-1).steps.length;
  withHome(laptop.home, () => viewer['elu.remote.events']({ items: [{ id: started.id, events: [{ seq: viewed().seq + 1, type: 'act', run, n, kind: 'tool', text: 'Read: src/a.mjs', status: 'running', sub: true, under: 'x' }, { seq: viewed().seq + 2, type: 'act', run, n: n + 1, kind: 'tool', text: 'Read: src/b.mjs', status: 'running', sub: true, under: 0 }] }] }, toViewer));
  assert.deepEqual(viewed().runs.at(-1).steps.slice(-2).map(step => step.under), [undefined, 0], 'a place that is no number is dropped');
  assert.match(drawn().replace(/ · \d+s$/gm, ''), /▸ 4 earlier steps · ctrl\+o shows all\n● Agent: Check the checkout path\n● Agent: Check the refund path\n {2}● Read: src\/b\.mjs(\n\n|$)/);
});

// a on an approval answered from the other computer keeps the rule where the session runs:
// its relay reads the rules there. The rule is made there from the request, never sent.
test('a session on another computer is drawn in parts, each keyed by what it shows, that keep their keys as entries come and go', () => {
  const glue = remoteGlue({ facade: { mineRows: () => [], remoteSessions: () => [] }, peerRead: () => null, peerCommand: async () => ({}), chatMessage: ({ title, text }) => `${title}\n${text}`, ink: text => text, colour: false });
  const at = new Date().toISOString(), said = (from, to) => Array.from({ length: to - from + 1 }, (_, index) => ({ role: 'You', at, text: `Entry ${from + index}` }));
  const session = entries => remoteRow({ id: START.id, machine: 'd'.repeat(64), createdAt: at, state: 'running', title: 'Long', entries, steps: [{ at, text: 'Reading the cart' }], approvals: [], diff: { summary: '1 file', patch: '+ one' }, plan: { title: 'Fix it', goal: 'Totals add up', priority: 'P2', severity: 'S3', state: 'approved', objectives: [], subtasks: [], met: [] } }, 'devbox');
  const before = glue.parts(session(said(1, 5)), 80), after = glue.parts(session([...said(3, 5), { role: 'You', at, text: 'Entry 5' }, ...said(6, 7)]), 80);
  assert.equal(glue.view(session(said(1, 5)), 80), before.map(part => part.text).join('\n\n'));
  assert.equal(new Set(before.map(part => part.key)).size, before.length, 'no two parts share a key');
  // The entries that stay keep their keys; so do the parts below them.
  for (const part of before.filter(part => !/Entry [12]$/.test(part.text))) assert.ok(after.some(other => other.key === part.key && other.text === part.text), part.text);
  assert.ok(!after.some(part => before.filter(gone => /Entry [12]$/.test(gone.text)).some(gone => gone.key === part.key)), 'the entries that left the top are gone');
  assert.equal(after.filter(part => /Entry 5$/.test(part.text)).length, 2, 'the same entry twice is drawn twice');
});

test('a from another computer keeps the rule on the computer the session runs on, for a session that uses its rules', async t => {
  const { team, laptop, devbox } = machines(t);
  const project = withHome(devbox.home, () => { const project = registeredProject(t); saveTeamAccess(team.teamId, { root: project.root }); shareProjects(devbox.identity.key, laptop.identity.key); return project; });
  withHome(laptop.home, () => { shareProjects(laptop.identity.key, devbox.identity.key); });
  const toHost = connection(laptop.identity.key), toViewer = connection(devbox.identity.key);
  const hostCtx = context(devbox.identity, { [laptop.identity.key]: toHost }), viewCtx = context(laptop.identity, { [devbox.identity.key]: toViewer });
  const host = hostMethods(hostCtx), viewer = viewMethods(viewCtx);
  toViewer.request = (method, params) => withHome(devbox.home, () => host[method](params, toHost));
  const started = await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteStart', to: devbox.identity.key, text: 'Run the tests', permissions: 'ask' }));
  const taskId = '1';
  // A session that runs under the devbox's own saved rules (one its owner started there; one
  // another computer started runs under the defaults and /access, and offers no a, see
  // permission-rules.test.mjs), followed from the laptop.
  const worktree = withHome(devbox.home, () => {
    const { worktree } = liveTask(project.root, { id: taskId, goal: 'Run the tests', state: 'running' });
    const [request] = pendingRequests(project.root); updateRequest(project.root, request.id, { state: 'running', taskId });
    const ask = (id, command) => requestApproval({ id, root: project.root, taskId, role: 'lead', vendor: 'claude', tool: 'Bash', input: { command }, cwd: worktree, access: 'read', rules: 'saved', sandboxed: true });
    ask('approval-a1', 'npm test'); ask('approval-a2', 'npm test -- --watch=false'); ask('approval-a3', 'git push origin main');
    hostTick(hostCtx);
    return worktree;
  });
  await withHome(laptop.home, () => viewTick(viewCtx));
  const pushed = toHost.sent.filter(([method]) => method === 'elu.remote.events').flatMap(([, params]) => params.items.flatMap(item => item.events));
  for (const event of pushed) withHome(laptop.home, () => viewer['elu.remote.events']({ items: [{ id: started.id, events: [event] }] }, toViewer));
  const seen = withHome(laptop.home, () => remoteSessions().find(row => row.id === started.id));
  // The laptop is told what a would keep, and is offered a only where a rule can be kept.
  assert.deepEqual(seen.approvals.map(item => [item.id, item.always ?? null]), [['approval-a1', 'Run npm test, with any arguments'], ['approval-a2', 'Run npm test, with any arguments'], ['approval-a3', null]]);
  const row = remoteRow(seen, 'devbox');
  assert.deepEqual(rowActions(row).map(([key]) => key), ['y', 'n', 'a', 'enter', 'd']);
  const glue = remoteGlue({ facade: { mineRows: () => [], remoteSessions: () => [] }, peerRead: () => null, peerCommand: command => withHome(laptop.home, () => remoteCommand(viewCtx, command)), chatMessage: ({ text }) => text, ink: text => text, colour: false });
  assert.match(glue.view(row, 80), /y allow · n deny · a always, then Enter/);
  assert.equal(await glue.action(row, 'always', 'project'), 'Allowed. From now on, without asking on @devbox: Run npm test, with any arguments (this project).');
  // Kept on the devbox, for its project; the laptop keeps nothing.
  withHome(devbox.home, () => {
    assert.deepEqual(listEntries().filter(entry => entry.kind === 'rule').map(entry => [entry.rule.words.join(' '), entry.rule.scope, entry.rule.project]), [['npm test', 'project', project.root]]);
    // What else waits that the rule covers is allowed too; the never list still waits.
    assert.deepEqual(pendingApprovals({ taskId }).map(item => item.id), ['approval-a3']);
  });
  withHome(laptop.home, () => assert.deepEqual(listEntries().filter(entry => entry.kind === 'rule'), []));
  // Never for the never list, whatever the laptop sends; a rule for all projects is kept only on
  // the devbox itself; deny with a rule is refused.
  await assert.rejects(withHome(devbox.home, async () => host['elu.remote.answer']({ id: started.id, approval: 'approval-a3', decision: 'allow', always: 'project' }, toHost)), /never list/);
  assert.throws(() => withHome(devbox.home, () => host['elu.remote.answer']({ id: started.id, approval: 'approval-a3', decision: 'allow', always: 'all' }, toHost)), { message: /^Keep the rule for this project\. A rule for all projects is kept on @\S+ itself\.$/ });
  assert.throws(() => withHome(devbox.home, () => host['elu.remote.answer']({ id: started.id, approval: 'approval-a3', decision: 'deny', always: 'all' }, toHost)), { message: 'Keep the rule for this project or all your projects.' });
  withHome(devbox.home, () => assert.deepEqual(pendingApprovals({ taskId }).map(item => item.id), ['approval-a3'], 'still waits for y or n'));
  assert.ok(worktree);
});

test('an older build is told to update, never asked a question instead', async t => {
  const { laptop, devbox } = machines(t);
  await withHome(laptop.home, async () => {
    shareProjects(laptop.identity.key, devbox.identity.key);
    const old = connection(devbox.identity.key, { remote: 0 }), ctx = context(laptop.identity, { [devbox.identity.key]: old });
    await assert.rejects(remoteCommand(ctx, { type: 'remoteStart', to: devbox.identity.key, text: 'hello', permissions: 'ask' }), { message: UPDATE('@' + devbox.identity.key.slice(0, 4)) });
    assert.deepEqual(old.sent, [], 'nothing was sent to it');
    // A build that says remote: 1 but has no such method answers Method not found: the same line.
    const missing = connection(devbox.identity.key); missing.request = async () => { const error = new Error('Method not found'); error.details = { rpc: { code: -32601 } }; throw error; };
    await assert.rejects(remoteCommand(context(laptop.identity, { [devbox.identity.key]: missing }), { type: 'remoteStart', to: devbox.identity.key, text: 'hello', permissions: 'ask' }), { message: UPDATE('@' + devbox.identity.key.slice(0, 4)) });
    assert.deepEqual(remoteSessions(), [], 'no row is left for a session that never started');
    // On connect, an older build is not told about marks.
    remoteConnected(ctx, old); assert.deepEqual(old.sent, []);
  });
});

test('Sessions lists a session on my other computer, says where, and offers its keys', () => {
  const now = Date.parse('2026-11-11T10:00:00Z'), view = { id: START.id, machine: 'a'.repeat(64), createdAt: '2026-11-11T09:59:00Z', lastAt: '2026-11-11T09:59:30Z', state: 'running', title: 'Make coupons upper case', approvals: [], steps: [{ text: 'Reading src/coupon.mjs' }] };
  const running = remoteRow(view, 'devbox', now);
  assert.equal(running.group, 1); assert.equal(rowTitle(running, now), 'on devbox · Make coupons upper case');
  // e renames it there and c archives it there, as on a session here; one that works is renamed, not archived.
  assert.deepEqual(rowActions(running), [['enter', 'open'], ['s', 'stop'], ['d', 'changes'], ['e', 'rename']]);
  const done = { ...remoteRow({ ...view, state: 'answered' }, 'devbox', now), listed: true };
  assert.deepEqual(rowActions(done), [['enter', 'open'], ['d', 'changes'], ['e', 'rename'], ['c', 'archive']]);
  // Archived there: listed last with /archived, u brings it back and x cleans it up there.
  const stored = { ...remoteRow({ ...view, state: 'answered', archived: true }, 'devbox', now), listed: true };
  assert.deepEqual([stored.group, stored.archived, rowBadge(stored, now).title], [5, true, 'on devbox · archived']);
  assert.deepEqual(rowActions(stored), [['enter', 'open'], ['u', 'unarchive'], ['e', 'rename'], ['x', 'clean up'], ['d', 'changes']]);
  // A run that waits to start there, or a session not sent there yet, has no session there to rename or archive.
  assert.deepEqual(rowActions({ ...remoteRow({ ...view, state: 'starting', queued: true }, 'devbox', now), listed: true, queued: true }).map(([key]) => key), ['enter', 's', 'd']);
  assert.deepEqual(rowActions(remoteRow({ ...view, state: 'starting', unsent: { at: view.createdAt } }, 'devbox', now)).map(([key]) => key), ['enter', 's', 'd']);
  const asking = remoteRow({ ...view, approvals: [{ id: 'approval-1', role: 'bot:reviewer', summary: 'Run ls', at: '2026-11-11T09:59:40Z' }] }, 'devbox', now);
  assert.equal(asking.group, 0); assert.equal(rowTitle(asking, now), 'on devbox · @reviewer wants to run ls');
  assert.deepEqual(rowActions(asking).slice(0, 2), [['y', 'allow'], ['n', 'deny']]);
  const task = remoteRow({ ...view, state: 'answered', plan: { title: 'Uppercase coupons', state: 'proposed' } }, 'devbox', now);
  assert.equal(task.label, 'TASK'); assert.deepEqual(rowActions(task).slice(0, 2), [['y', 'approve'], ['n', 'reject']]);
  const rows = boardRows([], now, { remote: [running, asking] });
  assert.deepEqual(rows.map(row => row.kind), ['remote', 'remote']);
  assert.equal(rows[0].key, `remote:${'a'.repeat(64)}\0remote\0${START.id}`);
  // A finished one stays as long as finished sessions here do.
  assert.deepEqual(boardRows([], now + 8 * 86400000, { remote: [remoteRow({ ...view, state: 'answered' }, 'devbox', now + 8 * 86400000)] }), []);
});

// The devbox's folder of the project is its home folder, so its own name for it ("home") means
// nothing here: the line names the project as this computer knows it, by the id the devbox lists it under.
test('a session started on another computer names the project as this computer knows it, not by that computer\'s folder', async t => {
  const D = 'd'.repeat(64), status = { key: 'k'.repeat(64), name: 'ana', box: 'laptop', teams: [{ members: [{ key: 'k'.repeat(64), name: 'ana' }, { key: D, name: 'ana', box: 'devbox', online: true }] }] };
  const there = 'a1b2c3d4e5f60718', answers = [];
  const facade = { remoteSessions: () => [], remoteMachines: () => [{ key: D, theirs: true, projects: [{ id: there, name: 'home', teams: ['team-1'] }], sessions: [] }], teamProjectRoots: () => [{ team: 'team-1', root: '/work/elu', name: 'ELU' }] };
  const glue = remoteGlue({ facade, peerRead: () => status, peerCommand: async () => answers.shift(), chatMessage: ({ text }) => text, ink: text => text, colour: false });
  const settings = { permissions: 'ask', place: null, model: null, bots: [] };
  answers.push({ id: START.id, project: 'home', projectId: there });
  assert.equal((await glue.start(glue.named('@devbox'), 'Fix the login page', settings)).line, 'Started on @devbox in ELU. It shows here as it works.');
  answers.push({ id: START.id, project: 'home', projectId: there, waits: true });
  assert.equal((await glue.start(glue.named('@devbox'), 'Fix the login page', settings)).line, 'Sent to @devbox in ELU. It waits for a yes there.');
  // A computer on ELU up to 0.1.34 names no id, and a project this computer has no folder of keeps its name there.
  answers.push({ id: START.id, project: 'home' });
  assert.equal((await glue.start(glue.named('@devbox'), 'Fix the login page', settings)).line, 'Started on @devbox in home. It shows here as it works.');
  answers.push({ id: START.id, project: 'docs', projectId: 'ffffffffffffffff' });
  assert.equal((await glue.start(glue.named('@devbox'), 'Fix the login page', settings)).line, 'Started on @devbox in docs. It shows here as it works.');
  // While it waits for a yes there the devbox does not list it: its row here says the same name.
  const waits = { id: START.id, machine: D, createdAt: new Date().toISOString(), seq: 0, state: 'blocked', title: 'Fix the login page', text: 'Fix the login page', project: 'home', projectId: there, entries: [], steps: [], approvals: [] };
  const following = remoteGlue({ facade: { ...facade, remoteSessions: () => [waits] }, peerRead: () => status, peerCommand: async () => ({}), chatMessage: ({ text }) => text, ink: text => text, colour: false });
  const row = following.sections(Date.now(), '/work/elu').filter(line => line.row).map(line => line.row).find(found => found.id === START.id);
  assert.equal(row.project, 'ELU');
  assert.equal(remoteGlue({ facade: { ...facade, remoteSessions: () => [{ ...waits, projectId: undefined }] }, peerRead: () => status, peerCommand: async () => ({}), chatMessage: ({ text }) => text, ink: text => text, colour: false }).sections(Date.now(), '/work/elu').filter(line => line.row).map(line => line.row).find(found => found.id === START.id).project, 'home', 'a row an older ELU here kept names it as that computer does');
});

test('the new session box starts a session on a computer of a shared project by its @name, whoever owns it, and a message continues one', async t => {
  const status = { key: 'k'.repeat(64), name: 'ana', box: 'laptop', teams: [{ members: [{ key: 'k'.repeat(64), name: 'ana' }, { key: 'd'.repeat(64), name: 'ana', box: 'devbox', online: true }, { key: 'e'.repeat(64), name: 'kim', box: 'kims-mac', online: true }] }] };
  // The devbox shares a project with this one, so it is listed (remoteMachines); kim's computer shares none.
  const commands = [], facade = { remoteSessions: () => [], remoteMachines: () => [{ key: 'd'.repeat(64), theirs: true, projects: [], sessions: [] }] };
  const glue = remoteGlue({ facade, peerRead: () => status, peerCommand: async command => { commands.push(command); return command.type === 'remoteStart' ? { id: START.id, project: 'shop' } : command.type === 'mine' ? { both: false, older: false } : { answered: true }; }, chatMessage: ({ text }) => text, ink: text => text, colour: false });
  assert.equal(glue.named('@devbox').key, 'd'.repeat(64));
  assert.equal(glue.named('@DevBox').key, 'd'.repeat(64), 'any case');
  assert.equal(glue.named('@kim'), null, 'a computer that shares no project with this one is asked a question as before');
  assert.equal(glue.named('@kims-mac'), null);
  // There is no "mine": no computer is called yours, whoever owns it.
  assert.deepEqual([...glue.yours().values()], []);
  assert.deepEqual([glue.own('d'.repeat(64)), glue.own('e'.repeat(64))], [false, false]);
  assert.deepEqual([glue.words('d'.repeat(64)), glue.words('e'.repeat(64))], ['', '']);
  const started = await glue.start(glue.named('@devbox'), 'Make coupons upper case', { permissions: 'auto', place: { kind: 'worktree' }, model: { vendor: 'claude', model: 'opus' }, bots: ['reviewer'] });
  // typed: the owner typed it in the app here, so a picture there it names goes as a copy its session may read.
  assert.deepEqual(commands.at(-1), { type: 'remoteStart', to: 'd'.repeat(64), text: 'Make coupons upper case', permissions: 'auto', place: { kind: 'worktree' }, model: { vendor: 'claude', model: 'opus' }, bots: ['reviewer'], typed: true });
  assert.equal(started.line, 'Started on @devbox in shop. It shows here as it works.');
  assert.equal(started.key, `remote:${'d'.repeat(64)}\0remote\0${START.id}`);
  const row = remoteRow({ id: START.id, machine: 'd'.repeat(64), createdAt: new Date().toISOString(), state: 'running', title: 'x', approvals: [{ id: 'approval-1', summary: 'Run ls', at: new Date().toISOString() }] }, 'devbox');
  assert.equal(await glue.send(row, 'And the tests'), 'Sent to the session on @devbox.');
  assert.deepEqual(commands.at(-1), { type: 'remoteSend', id: START.id, text: 'And the tests', typed: true });
  assert.equal(await glue.action(row, 'accept'), 'Allowed.');
  assert.deepEqual(commands.at(-1), { type: 'remoteAnswer', id: START.id, approval: 'approval-1', decision: 'allow' });
  assert.match(glue.view({ ...row, remote: { ...row.remote, entries: [{ role: 'You', text: 'Make coupons upper case' }, { role: '@reviewer · review 1', text: 'Looks right.', bot: 'reviewer' }] } }, 80), /Looks right\.[\s\S]*Waiting for your approval on @devbox/);
  // /mine and an old "is it yours too" answer mark nothing: one line, and nothing is sent.
  const before = commands.length;
  assert.equal(await glue.mine(['@devbox']), 'Every computer on a project works the same: there is nothing to mark.');
  assert.equal(await glue.agree('d'.repeat(64), 'ana'), 'Every computer on a project works the same: there is nothing to mark.');
  assert.equal(commands.length, before);
});

// ---- Every session on a computer of mine ----

// A chat session saved as the app saves one: by hand, or with the origin a teammate's message, a bot or my other computer gives it.
function chat(root, id, { goal = `Session ${id}`, state = 'answered', minutes = 0, ...extra } = {}) {
  const at = new Date(Date.now() - minutes * 60000).toISOString(), repo = repository(root);
  saveTask(repo, { id: String(id), kind: 'conversation', goal, state, worktree: root, base: null, branch: null, createdAt: at, runs: [], reviews: [], responses: [], messages: [], sessions: {}, result: null, activeRole: state === 'running' ? 'lead' : null, ...extra });
  return repo;
}
// Both machines mine, the devbox (host) with a project of the given origin; the two daemons joined by calls.
function pair(t, { origin = 'https://github.com/acme/shop.git' } = {}) {
  const { team, laptop, devbox } = machines(t);
  const project = withHome(devbox.home, () => { const project = registeredProject(t, { origin }); saveTeamAccess(team.teamId, { root: project.root }); shareProjects(devbox.identity.key, laptop.identity.key); return project; });
  withHome(laptop.home, () => { shareProjects(laptop.identity.key, devbox.identity.key); });
  const toHost = connection(laptop.identity.key), toViewer = connection(devbox.identity.key);
  const hostCtx = context(devbox.identity, { [laptop.identity.key]: toHost }), viewCtx = context(laptop.identity, { [devbox.identity.key]: toViewer });
  const host = hostMethods(hostCtx), viewer = viewMethods(viewCtx);
  toViewer.request = async (method, params) => withHome(devbox.home, () => host[method](params, toHost));
  return { team, laptop, devbox, project, toHost, toViewer, hostCtx, viewCtx, host, viewer };
}
const pause = ms => new Promise(done => setTimeout(done, ms));

test('a computer on the shared projects lists every session of them here, whoever started it, a page at a time, and then only what changed; a project not shared is not listed', async t => {
  const { team, laptop, devbox, project, toHost, host } = pair(t), kim = 'e'.repeat(64);
  const other = withHome(devbox.home, () => {
    chat(project.root, 1, { goal: 'Typed here by hand', minutes: 6 });
    chat(project.root, 2, { goal: 'Nightly dependency check', minutes: 5 });
    // A schedule started session 2.
    fs.writeFileSync(path.join(process.env.XDG_CONFIG_HOME, 'elu-code', 'schedules.json'), JSON.stringify({ version: 1, schedules: [{ id: 'schedule-1', root: project.root, project: 'shop', goal: 'Nightly dependency check', when: { kind: 'once', at: new Date(Date.now() + 3600000).toISOString() }, enabled: true, lastTaskId: '2', runs: 1 }] }));
    chat(project.root, 3, { goal: 'Fix the login redirect', minutes: 4, origin: { kind: 'handoff', peer: kim, name: 'kim', threadId: null } });
    chat(project.root, 4, { goal: 'Which schema does the API use?', minutes: 3, origin: { kind: 'ask', peer: kim, name: 'kim', threadId: null } });
    chat(project.root, 5, { goal: 'Started from the laptop', minutes: 2, origin: { kind: 'mine', mine: true, machine: laptop.identity.key, name: 'ana', remoteId: START.id } });
    chat(project.root, 6, { goal: 'Notes for the week', minutes: 1, botChat: 'reviewer' });
    chat(project.root, 7, { goal: 'Run the tests', state: 'running' });
    // Finished a month ago: not listed. Waiting for an answer since then: listed.
    chat(project.root, 8, { goal: 'Last month', minutes: 60 * 24 * 30 });
    chat(project.root, 9, { goal: 'Asked last month', state: 'needs_input', minutes: 60 * 24 * 30 });
    requestApproval({ id: 'approval-7a', root: project.root, taskId: '7', role: 'lead', vendor: 'claude', tool: 'Bash', input: { command: 'npm test' } });
    // A second project here with no origin remote, shared too; a third that is not shared.
    const other = registeredProject(t); chat(other.root, 1, { goal: 'Tidy my notes' }); peerFacade.share(other.root, { teams: [team.teamId], handle: 'notes' });
    const unshared = registeredProject(t); chat(unshared.root, 1, { goal: 'Private plans' }); relist();
    return other;
  });
  // The laptop has both projects of the team, and says so (slots, as it does from 0.1.31 on).
  const slots = withHome(devbox.home, () => slotsWith(devbox.identity.key, laptop.identity.key));
  assert.equal(slots.length, 2, 'two projects of the team');
  const listed = withHome(devbox.home, () => host['elu.remote.list']({ slots }, toHost));
  assert.equal(listed.full, true); assert.equal(listed.next, null);
  const by = Object.fromEntries(listed.sessions.map(row => [row.title, row.by]));
  assert.deepEqual(by, { 'Run the tests': 'you', 'Tidy my notes': 'you', 'Notes for the week': 'bot', 'Started from the laptop': 'mine', 'Fix the login redirect': 'teammate', 'Nightly dependency check': 'schedule', 'Typed here by hand': 'you', 'Asked last month': 'you' });
  assert.ok(!listed.sessions.some(row => row.title === 'Last month'), 'a session done with for more than a week is not listed');
  assert.ok(!listed.sessions.some(row => row.title === 'Private plans'), 'a project not shared with that computer is not listed, whoever owns it');
  assert.ok(!listed.sessions.some(row => row.title === 'Which schema does the API use?'), "a teammate's question is answered in Chats there, not listed");
  const row = title => listed.sessions.find(item => item.title === title);
  assert.equal(row('Fix the login redirect').who, 'kim'); assert.equal(row('Notes for the week').who, 'reviewer');
  assert.equal(row('Started from the laptop').remoteId, START.id, 'the computer that started it learns which it is');
  assert.deepEqual(row('Run the tests').approvals.map(item => [item.id, item.summary]), [['approval-7a', 'Run: npm test']]);
  // The two projects: the one with an origin has its repository; the other has none.
  const shop = listed.projects.find(item => item.id === row('Run the tests').project), notes = listed.projects.find(item => item.id === row('Tidy my notes').project);
  assert.match(shop.repoId, /^[0-9a-f]{64}$/); assert.equal(notes.repoId, null);
  // Each session names the repository it works in: here the project's own, or none.
  assert.equal(row('Run the tests').repoId, shop.repoId); assert.equal(row('Tidy my notes').repoId, null);
  // standup: false only on a session a standup here would not ask (lib/standup.mjs).
  // check: only on one that waits for my check there.
  assert.deepEqual(Object.keys(listed.sessions[0]).filter(name => !['standup', 'check'].includes(name)).sort(), ['approvals', 'at', 'by', 'createdAt', 'error', 'plan', 'project', 'question', 'ref', 'repoId', 'since', 'state', 'title', 'who'].sort());
  assert.ok(listed.sessions.every(item => item.standup === undefined || item.standup === false));
  assert.ok(listed.sessions.every(item => item.check === undefined || item.check === true && !['running', 'needs_input'].includes(item.state)));
  void other;
  // A page at a time.
  const first = withHome(devbox.home, () => host['elu.remote.list']({ limit: 3 }, toHost));
  assert.deepEqual(first.sessions.map(item => item.title), listed.sessions.slice(0, 3).map(item => item.title));
  const second = withHome(devbox.home, () => host['elu.remote.list']({ limit: 3, after: first.next }, toHost));
  assert.deepEqual(second.sessions.map(item => item.title), listed.sessions.slice(3, 6).map(item => item.title));
  // Since the cursor: only what changed, and what left.
  await pause(5);
  withHome(devbox.home, () => { chat(project.root, 1, { goal: 'Typed here by hand', minutes: 6, messages: [{ at: new Date().toISOString(), text: 'And the docs' }] }); fs.rmSync(path.join(repository(project.root).state, 'tasks', '6'), { recursive: true }); relist(); });
  const since = withHome(devbox.home, () => host['elu.remote.list']({ since: listed.cursor }, toHost));
  assert.equal(since.full, false);
  assert.deepEqual(since.sessions.map(item => item.title), ['Typed here by hand']);
  assert.deepEqual(since.gone, [row('Notes for the week').ref]);
  // A cursor from before this daemon started lists everything again.
  assert.equal(withHome(devbox.home, () => host['elu.remote.list']({ since: 1 }, toHost)).full, true);
});

// A schedule's run names its schedule from its start, so my other computer shows it as a
// schedule's at once, with the schedule's wording; the earlier runs it archived leave the list
// there as they leave Sessions here, and a run that waits to start takes the name the owner
// gave the last one.
test("a schedule's run shows on my other computer as a schedule's from its start, with its wording, and the runs it archived leave the list", async t => {
  const { devbox, project, toHost, host, hostCtx } = pair(t), list = since => withHome(devbox.home, () => { relist(); return host['elu.remote.list'](since ? { since } : {}, toHost); });
  const shown = listed => Object.fromEntries(listed.sessions.map(value => [value.ref.split(':').at(-1), [value.title, value.by, value.state]]));
  const row = withHome(devbox.home, () => {
    const row = saveSchedule({ root: project.root, goal: 'Check the nightly build\nand say what failed', when: parseWhen('every 3h') });
    chat(project.root, 1, { goal: row.goal, minutes: 30, scheduleId: row.id });
    // Run 2 has just started: the schedule has not kept its number yet.
    chat(project.root, 2, { goal: row.goal, minutes: 1, scheduleId: row.id, state: 'running' });
    return row;
  });
  const first = list();
  assert.deepEqual(shown(first), { 1: ['Check the nightly build', 'schedule', 'answered'], 2: ['Check the nightly build', 'schedule', 'running'] });
  const ref = id => first.sessions.find(value => value.ref.endsWith(`:${id}`)).ref;
  // Run 2 answered. The next run archives both: they leave the list here, and the run that waits to start shows as the schedule's.
  await pause(5);
  withHome(devbox.home, () => { chat(project.root, 2, { goal: row.goal, minutes: 1, scheduleId: row.id }); runScheduleNow(row.id, new Date(), { start: () => true }); });
  const second = list(first.cursor);
  assert.deepEqual(second.gone.sort(), [ref(1), ref(2)].sort());
  assert.deepEqual(second.sessions.map(value => [value.title, value.by, value.state]), [['Check the nightly build', 'schedule', 'starting']]);
  // He renamed run 3 himself: run 4 waits to start under his name.
  await pause(5);
  withHome(devbox.home, () => {
    const request = pendingRequests(project.root).find(value => value.scheduleId === row.id); updateRequest(project.root, request.id, { state: 'done', taskId: '3' });
    chat(project.root, 3, { goal: row.goal, minutes: 1, scheduleId: row.id }); setTitle(repository(project.root), '3', 'Nightly review');
    runScheduleNow(row.id, new Date(), { start: () => true });
  });
  const [waiting] = list().sessions;
  assert.deepEqual([waiting.title, waiting.by, waiting.state], ['Nightly review', 'schedule', 'starting']);
  // Followed from here while it waits, it goes by that name too.
  const watched = withHome(devbox.home, () => host['elu.remote.watch']({ ref: waiting.ref }, toHost));
  assert.equal(watched.title, 'Nightly review');
  withHome(devbox.home, () => hostTick(hostCtx));
  const pushed = toHost.sent.filter(([method]) => method === 'elu.remote.events').flatMap(([, params]) => params.items).filter(item => item.id === watched.id).flatMap(item => item.events);
  assert.deepEqual(pushed.filter(event => event.state).map(event => [event.state, event.title]), [['starting', 'Nightly review']]);
});

// The owner on 2026-11-15: a schedule's run has the schedule's mark on my other computer, as
// here (timed), while the schedule is there, grey while it is paused (timedPaused). Deleted,
// the runs stay, with no mark; they still say a schedule started them. A run that waits to
// start says the same.
test("a schedule's run on my other computer has the schedule's mark while the schedule is there", async t => {
  const { laptop, devbox, project, toHost, toViewer, host, viewCtx } = pair(t), list = () => withHome(devbox.home, () => { relist(); return host['elu.remote.list']({}, toHost); });
  const shown = listed => listed.sessions.map(value => [value.ref.split(':').at(-1), value.by, value.timed]);
  const row = withHome(devbox.home, () => {
    const row = saveSchedule({ root: project.root, goal: 'Check the nightly build', when: parseWhen('every 3h') });
    chat(project.root, 1, { goal: row.goal, minutes: 30, scheduleId: row.id });
    chat(project.root, 2, { goal: 'Tidy my notes', minutes: 20 });
    return row;
  });
  assert.deepEqual(shown(list()), [['2', 'you', undefined], ['1', 'schedule', true]]);
  // Its Kanban there, read from here, marks its card the same way.
  toViewer.remoteHello = { remote: 1, shared: 1, board: 1 };
  const id = projectKey(project.root), marks = board => Object.fromEntries(board.columns.flatMap(column => column.items).map(item => [item.title, item.timed ? item.timedPaused ? 'paused' : true : null]));
  const sent = withHome(devbox.home, () => host['elu.remote.board']({ project: id }, toHost));
  assert.deepEqual(marks(sent), { 'Check the nightly build': true, 'Tidy my notes': null });
  const board = await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteBoard', to: devbox.identity.key, project: id }));
  assert.deepEqual(marks(board), { 'Check the nightly build': true, 'Tidy my notes': null });
  // Paused there, its run and its card say so, and only while the schedule is there.
  withHome(devbox.home, () => pauseSchedule(row.id, true));
  assert.deepEqual(list().sessions.map(value => [value.ref.split(':').at(-1), value.timed, value.timedPaused]), [['2', undefined, undefined], ['1', true, true]]);
  assert.deepEqual(marks(await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteBoard', to: devbox.identity.key, project: id }))), { 'Check the nightly build': 'paused', 'Tidy my notes': null });
  withHome(devbox.home, () => pauseSchedule(row.id, false));
  assert.deepEqual(list().sessions.map(value => [value.ref.split(':').at(-1), value.timed, value.timedPaused]), [['2', undefined, undefined], ['1', true, undefined]]);
  withHome(devbox.home, () => runScheduleNow(row.id, new Date(), { start: () => true }));
  assert.deepEqual(list().sessions.filter(value => value.by === 'schedule').map(value => [value.state, value.timed]), [['starting', true]]);
  await pause(5);
  withHome(devbox.home, () => { removeSchedule(row.id); chat(project.root, 3, { goal: 'Check the nightly build', minutes: 1, scheduleId: row.id }); });
  assert.deepEqual(list().sessions.filter(value => value.ref.endsWith(':3')).map(value => [value.by, value.timed]), [['schedule', false]]);
});

// A message longer than one line on the link (1 MiB) goes ahead of its request in elu.text.put
// pieces, as a long message to a teammate does, and the request names it. Nothing is cut.
test('a message too long for one line on the link reaches a session on my other computer whole, in pieces: a new session and a message to it', async t => {
  const { laptop, devbox, project, toHost, toViewer, hostCtx, viewCtx, host } = pair(t);
  const put = textMethods(hostCtx, {})['elu.text.put'];
  toViewer.request = async (method, params) => { toViewer.sent.push([method, params]); return withHome(devbox.home, () => (method === 'elu.text.put' ? put : host[method])(params, toHost)); };
  const long = `Plan the coupons.\n${'Every line of this message matters. '.repeat(40000)}THE END`;
  assert.ok(Buffer.byteLength(JSON.stringify(long)) > FRAME_MAX, 'longer than one line on the link');
  const started = await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteStart', to: devbox.identity.key, text: long, permissions: 'ask', bots: [] }));
  const requests = () => withHome(devbox.home, () => pendingRequests(project.root));
  assert.equal(requests().length, 1);
  assert.ok(requests()[0].goal === long, 'every character of it starts the session');
  const lines = toViewer.sent.map(([method, params]) => [method, Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }))]);
  assert.deepEqual(lines.map(([method]) => method), ['elu.text.put', 'elu.text.put', 'elu.text.put', 'elu.remote.start']);
  assert.ok(lines.every(([, size]) => size < FRAME_MAX), 'each request fits one line on the link');
  assert.equal('text' in toViewer.sent.at(-1)[1], false, 'the request names the text');
  // What was sent shows here whole until the session's own chat arrives, and nothing stays staged there.
  assert.ok(withHome(laptop.home, () => remoteSessions().find(row => row.id === started.id)).text === long);
  const staged = () => withHome(devbox.home, () => { const dir = path.join(process.env.XDG_CONFIG_HOME, 'elu-code', 'peer', 'texts', 'in', laptop.identity.key); return fs.existsSync(dir) ? fs.readdirSync(dir) : []; });
  assert.deepEqual(staged(), []);
  // A message to it, once the conductor started it.
  const first = requests()[0].id;
  withHome(devbox.home, () => { liveTask(project.root, { id: '1', goal: 'Plan the coupons.' }); updateRequest(project.root, first, { state: 'running', taskId: '1' }); });
  const more = `And this too.\n${'Line. '.repeat(200000)}DONE`;
  assert.ok(Buffer.byteLength(JSON.stringify(more)) > FRAME_MAX);
  await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteSend', id: started.id, text: more }));
  assert.ok(requests().find(row => row.continuationTaskId === '1').goal === more, 'every character of it continues the session');
  assert.deepEqual(staged(), []);
  // A short message still travels in its request.
  toViewer.sent.length = 0;
  await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteSend', id: started.id, text: 'And the tests' }));
  assert.deepEqual(toViewer.sent.map(([method, params]) => [method, params.text]), [['elu.remote.send', 'And the tests']]);
  // A computer on a build before long messages is said to need an update: nothing is cut to fit, and no session starts.
  const before = requests().length;
  toViewer.request = async method => { if (method === 'elu.text.put') throw Object.assign(new Error('Method not found'), { details: { rpc: { code: -32601 } } }); throw new Error('Nothing else is asked.'); };
  const update = { message: `@${devbox.identity.key.slice(0, 4)} needs to update ELU to get a message this long.` };
  await assert.rejects(withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteStart', to: devbox.identity.key, text: long, permissions: 'ask', bots: [] })), update);
  await assert.rejects(withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteSend', id: started.id, text: more })), update);
  assert.equal(requests().length, before);
  assert.equal(withHome(laptop.home, () => remoteSessions().length), 1, 'a refused start leaves no row here');
});

test('the pieces of a long message are taken from a computer of mine whatever its teammate setting, one sent again is taken once, and a message whose text is not there is asked for again', async t => {
  const { laptop, devbox, project, toHost, hostCtx, host } = pair(t), put = textMethods(hostCtx, {})['elu.text.put'];
  const bytes = Buffer.from(`Start here.\n${'x'.repeat(PIECE * 2)}`), id = crypto.randomUUID(), sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  const piece = seq => ({ id, seq, last: seq === 2, size: bytes.length, sha256, data: bytes.subarray(seq * PIECE, (seq + 1) * PIECE).toString('base64') });
  const longText = { id, size: bytes.length, sha256 }, start = { ...START, id: crypto.randomUUID(), text: undefined, longText };
  await withHome(devbox.home, async () => {
    // Named before its pieces are here: said as a rate limit, which the sender takes as "send it again".
    await assert.rejects(async () => host['elu.remote.start'](start, toHost), error => error.details?.rpc?.code === -32000 && /has not arrived/.test(error.message));
    assert.equal(pendingRequests(project.root).length, 0);
    for (const seq of [0, 1, 1, 2, 2]) assert.deepEqual(put(piece(seq), toHost), { ok: true });
    const result = await host['elu.remote.start'](start, toHost);
    assert.ok(pendingRequests(project.root)[0].goal === bytes.toString('utf8'));
    // Asked again after its answer was lost: the same session, though the text is gone from the staging folder.
    assert.deepEqual(await host['elu.remote.start'](start, toHost), result);
    assert.equal(pendingRequests(project.root).length, 1);
    // Muted, any computer is refused, whoever owns it, and the refusal says computer.
    savePeerPolicy(laptop.identity.key, { muted: true });
    assert.throws(() => put({ ...piece(0), id: crypto.randomUUID() }, toHost), { message: 'This computer is not taking requests from you.' });
  });
});

test('the model and effort of each entry travel with it to my other computer, checked there; an entry without them reads as before', async t => {
  const { laptop, devbox, project, toHost, hostCtx, viewCtx, viewer } = pair(t), at = () => new Date().toISOString();
  withHome(devbox.home, () => { chat(project.root, 1, { goal: 'Plan the coupons', state: 'answered', messages: [{ at: at(), text: 'Plan the coupons', to: '@lead' }, { at: at(), from: '@lead', bot: 'lead', text: 'Planned.', model: 'claude-fable-5-2', effort: 'medium' }, { at: at(), from: '@reviewer', bot: 'reviewer', text: 'Looks right.' }] }); relist(); });
  await withHome(laptop.home, () => listTick(viewCtx));
  const item = withHome(laptop.home, () => remoteMachines())[0].sessions[0];
  await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteWatch', to: devbox.identity.key, ref: item.ref }));
  withHome(devbox.home, () => hostTick(hostCtx));
  const pushed = toHost.sent.filter(([method]) => method === 'elu.remote.events').at(-1)[1];
  const sent = pushed.items.flatMap(row => row.events).filter(event => event.type === 'entry');
  assert.deepEqual(sent.filter(event => event.bot).map(event => [event.bot, event.model ?? null, event.effort ?? null]), [['lead', 'claude-fable-5-2', 'medium'], ['reviewer', null, null]]);
  // What arrives is checked: a model or an effort that does not read as one is left out.
  const forged = structuredClone(pushed); forged.items[0].events.find(event => event.bot === 'reviewer').model = 'opus 5.5\u001b[2J'; forged.items[0].events.find(event => event.bot === 'reviewer').effort = 'MAX!';
  withHome(laptop.home, () => viewer['elu.remote.events'](forged, connection(devbox.identity.key)));
  await withHome(laptop.home, () => viewTick(viewCtx));
  const seen = withHome(laptop.home, () => remoteSessions().find(row => row.id === item.id));
  assert.deepEqual(seen.entries.filter(entry => entry.bot).map(entry => [entry.role, entry.model ?? null, entry.effort ?? null]), [['@lead', 'claude-fable-5-2', 'medium'], ['@reviewer', null, null]]);
  // Watched again, the host sends nothing new for entries it already sent: the model is not part of an entry's key.
  withHome(devbox.home, () => { const repo = repository(project.root), task = readTask(repo, '1'); delete task.messages[1].model; saveTask(repo, task); hostTick(hostCtx, Date.now() + 1); });
  const again = toHost.sent.filter(([method]) => method === 'elu.remote.events').slice(1).flatMap(([, params]) => params.items.flatMap(row => row.events)).filter(event => event.type === 'entry');
  assert.deepEqual(again, []);
});

// A bot's review is drawn on my other computer where it was given. An ELU up to 0.1.19 kept no
// time with a review and sent it with none, and the viewer drew it above the first message.
test("a bot's review goes to my other computer with the time it was given; one saved without a time goes with the end of the bot's run that gave it", async t => {
  const { laptop, devbox, project, toHost, hostCtx, viewCtx, viewer } = pair(t), base = Date.now(), at = n => new Date(base - 60000 + n * 1000).toISOString();
  const review = (role, round, summary, when) => ({ role, round, ...(when ? { at: when } : {}), result: { summary, comments: [] } });
  withHome(devbox.home, () => {
    chat(project.root, 1, { goal: 'Plan the coupons', messages: [{ at: at(0), text: 'Plan the coupons' }, { at: at(9), text: 'And the docs' }],
      // @reviewer ran once and reviewed once: its review is as late as that run. @critic ran three times for two reviews: which run gave the second is not known.
      runs: [{ role: 'bot:reviewer', at: at(2) }, { role: 'bot:critic', at: at(3) }, { role: 'bot:critic', at: at(5) }, { role: 'bot:critic', at: at(7) }],
      reviews: [review('bot:reviewer', 1, 'Kept before reviews said when.'), review('bot:critic', 1, 'Said when.', at(4)), review('bot:critic', 2, 'No run to go by.')] });
    relist();
  });
  await withHome(laptop.home, () => listTick(viewCtx));
  const item = withHome(laptop.home, () => remoteMachines())[0].sessions[0];
  await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteWatch', to: devbox.identity.key, ref: item.ref }));
  withHome(devbox.home, () => hostTick(hostCtx));
  const pushed = () => toHost.sent.filter(([method]) => method === 'elu.remote.events'), reviews = list => list.filter(entry => entry.bot).map(entry => [entry.role, entry.at ?? null]);
  const deliver = async from => { for (const [method, params] of pushed().slice(from)) withHome(laptop.home, () => viewer[method](params, connection(devbox.identity.key))); await withHome(laptop.home, () => viewTick(viewCtx)); };
  assert.deepEqual(reviews(pushed().flatMap(([, params]) => params.items.flatMap(row => row.events)).filter(event => event.type === 'entry')), [['@reviewer · review 1', at(2)], ['@critic · review 1', at(4)], ['@critic · review 2', null]]);
  await deliver(0);
  const seen = () => withHome(laptop.home, () => remoteSessions().find(row => row.id === item.id));
  assert.deepEqual(reviews(seen().entries), [['@reviewer · review 1', at(2)], ['@critic · review 1', at(4)], ['@critic · review 2', null]]);
  // Its time known later (that computer updated): the viewer keeps it once, with its time.
  const sent = pushed().length;
  withHome(devbox.home, () => { const repo = repository(project.root), task = readTask(repo, '1'); task.reviews[2].at = at(8); saveTask(repo, task); hostTick(hostCtx, Date.now() + 1); });
  await deliver(sent);
  assert.deepEqual(reviews(seen().entries), [['@reviewer · review 1', at(2)], ['@critic · review 1', at(4)], ['@critic · review 2', at(8)]]);
});

// Nothing of a session on my other computer is cut on its way here: an entry or a diff longer
// than one event carries goes in several, in order, and what one notification does not hold is
// asked for (elu.remote.since), each line on the link under its limit.
test('a chat entry, a review and a diff of any length reach the computer that follows the session whole', async t => {
  const { laptop, devbox, project, toHost, toViewer, hostCtx, viewCtx, viewer, host } = pair(t), at = n => new Date(Date.now() - 60000 + n * 1000).toISOString();
  const answer = `Here is the whole plan.\n${'Every step of the plan, in full. '.repeat(40000)}THE END \u{1F600}`;
  const generated = `${'export const line = "a long generated line";\n'.repeat(30000)}// LAST LINE\n`;
  withHome(devbox.home, () => {
    const { repo, worktree } = liveTask(project.root, { id: '1', goal: 'Plan the coupons', files: { 'src/generated.mjs': generated } });
    assert.equal(spawnSync('git', ['-C', worktree, 'add', 'src/generated.mjs']).status, 0);
    const task = readTask(repo, '1');
    task.messages = [{ at: at(0), text: 'Plan the coupons', to: '@lead' }, { at: at(1), from: '@lead', bot: 'lead', text: answer }];
    task.reviews = [{ role: 'bot:reviewer', round: 1, at: at(2), result: { summary: 'Thirty things to fix.', comments: Array.from({ length: 30 }, (_, n) => ({ id: `c${n + 1}`, severity: 'must_fix', body: `Comment ${n + 1}: ${'x'.repeat(1000)}` })) } }];
    saveTask(repo, task); relist();
  });
  const lines = [];
  toViewer.request = async (method, params) => { const result = await withHome(devbox.home, () => host[method](params, toHost)); lines.push(Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id: 1, result }))); return result; };
  await withHome(laptop.home, () => listTick(viewCtx));
  const item = withHome(laptop.home, () => remoteMachines())[0].sessions[0];
  await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteWatch', to: devbox.identity.key, ref: item.ref }));
  withHome(devbox.home, () => hostTick(hostCtx));
  const pushed = toHost.sent.filter(([method]) => method === 'elu.remote.events');
  for (const [method, params] of pushed) { lines.push(Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', method, params }))); withHome(laptop.home, () => viewer[method](params, connection(devbox.identity.key))); }
  const seen = () => withHome(laptop.home, () => remoteSessions().find(row => row.id === item.id));
  // The rest is asked for, a few requests at a time, until nothing is missing.
  for (let n = 0, now = Date.now(); n < 60 && seen().behind; n++) await withHome(laptop.home, () => viewTick(viewCtx, now += 2000));
  const view = seen();
  assert.equal(view.behind, false);
  assert.ok(lines.length > 4 && lines.every(size => size < FRAME_MAX), 'each line on the link is under its limit');
  const lead = view.entries.find(entry => entry.bot === 'lead'), review = view.entries.find(entry => entry.bot === 'reviewer');
  assert.ok(lead.text === answer, 'every character of the answer');
  assert.match(review.text, /^Thirty things to fix\.\nmust_fix: Comment 1: x+\n/); assert.match(review.text, /\nmust_fix: Comment 30: x{1000}$/);
  assert.ok(view.diff.patch.length > generated.length && view.diff.patch.includes('+// LAST LINE'), 'every line of the diff');
  assert.equal(view.diff.patch.includes('The rest of the diff is on the other computer'), false);
  assert.match(view.diff.summary, /^1 file · \+30001 −0$/);
  // Looked at again, the host sends none of it twice.
  const before = toHost.sent.length;
  withHome(devbox.home, () => hostTick(hostCtx, Date.now() + 1));
  assert.deepEqual(toHost.sent.slice(before).flatMap(([, params]) => params.items.flatMap(row => row.events)).filter(event => /^(entry|diff)/.test(event.type)), []);
});

test('a session followed from my other computer says how many entries it has, and paging up brings the ones before, a page at a time, to the first', async t => {
  const { laptop, devbox, project, toHost, hostCtx, viewCtx, viewer } = pair(t), at = n => new Date(Date.parse('2026-01-01T00:00:00Z') + n * 60000).toISOString();
  const message = n => n % 2 ? { at: at(n), from: '@lead', bot: 'lead', text: `Answer ${n + 1}` } : { at: at(n), text: `Message ${n + 1}`, to: '@lead' };
  const said = count => Array.from({ length: count }, (_, n) => message(n));
  withHome(devbox.home, () => { chat(project.root, 1, { goal: 'Message 1', messages: said(300) }); relist(); });
  await withHome(laptop.home, () => listTick(viewCtx));
  const item = withHome(laptop.home, () => remoteMachines())[0].sessions[0];
  await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteWatch', to: devbox.identity.key, ref: item.ref }));
  const seen = () => withHome(laptop.home, () => remoteSessions().find(row => row.id === item.id)), texts = () => seen().entries.map(entry => entry.text);
  // What the host has to say reaches the viewer, and the rest is asked for until nothing is missing.
  let clock = Date.now();
  const flow = async () => {
    const from = toHost.sent.length; withHome(devbox.home, () => hostTick(hostCtx, clock += 1000));
    for (const [method, params] of toHost.sent.slice(from).filter(([method]) => method === 'elu.remote.events')) withHome(laptop.home, () => viewer[method](params, connection(devbox.identity.key)));
    for (let n = 0; n < 60 && seen().behind; n++) await withHome(laptop.home, () => viewTick(viewCtx, clock += 2000));
  };
  const older = async () => { await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteOlder', id: item.id })); await flow(); };
  const all = count => said(count).map(row => row.text);
  // The first look: its newest 80, and how many the chat has.
  await flow();
  assert.deepEqual(texts(), all(300).slice(-80)); assert.equal(seen().entries[0].n, 221, 'the oldest one here says its place: 220 come before it');
  // A session followed since ELU 0.1.19 holds its entries without a place: paged to the top, its
  // computer is asked for them, sends those entries again, and each is kept once, with its place.
  withHome(laptop.home, () => { const file = path.join(process.env.XDG_CONFIG_HOME, 'elu-code', 'peer', 'remote', 'view', `${item.id}.json`), row = JSON.parse(fs.readFileSync(file, 'utf8')); fs.writeFileSync(file, JSON.stringify({ ...row, entries: row.entries.map(({ n: _n, ...entry }) => entry) })); });
  assert.equal(seen().entries.some(entry => entry.n), false);
  await older();
  assert.deepEqual(texts(), all(300).slice(-80)); assert.deepEqual(seen().entries.map(entry => entry.n), Array.from({ length: 80 }, (_, index) => 221 + index));
  // Paged up to the oldest one held: the 80 before it, in their place.
  await older();
  assert.deepEqual(texts(), all(300).slice(-160));
  // The chat goes on: the viewer holds its newest 200 again, and the count follows.
  withHome(devbox.home, () => { const repo = repository(project.root), task = readTask(repo, '1'); task.messages = said(450); saveTask(repo, task); });
  await flow();
  assert.deepEqual(texts(), all(450).slice(-310), 'it lets none go once he paged up, and takes the new ones');
  // Each page up brings 80 more, the ones that went out before among them, none twice, to the very first.
  for (let pages = 0; pages < 4 && seen().entries.length < 450; pages++) await older();
  assert.deepEqual(texts(), all(450), 'every entry, from the first, in order');
  // At the first entry there is nothing more to ask, and nothing is sent again.
  const before = toHost.sent.length; await older();
  assert.deepEqual(toHost.sent.slice(before).flatMap(([, params]) => params.items.flatMap(row => row.events)).filter(event => /^entry/.test(event.type)), []);
  assert.deepEqual(texts(), all(450));
});

test('a viewer that holds only the newest 200 of a long chat gets the ones it let go when its owner pages up', async t => {
  const { laptop, devbox, project, toHost, hostCtx, viewCtx, viewer } = pair(t), at = n => new Date(Date.parse('2026-01-01T00:00:00Z') + n * 60000).toISOString();
  const said = count => Array.from({ length: count }, (_, n) => n % 2 ? { at: at(n), from: '@lead', bot: 'lead', text: `Answer ${n + 1}` } : { at: at(n), text: `Message ${n + 1}`, to: '@lead' });
  withHome(devbox.home, () => { chat(project.root, 1, { goal: 'Message 1', messages: said(100) }); relist(); });
  await withHome(laptop.home, () => listTick(viewCtx));
  const item = withHome(laptop.home, () => remoteMachines())[0].sessions[0];
  await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteWatch', to: devbox.identity.key, ref: item.ref }));
  const seen = () => withHome(laptop.home, () => remoteSessions().find(row => row.id === item.id)), texts = () => seen().entries.map(entry => entry.text);
  let clock = Date.now();
  const flow = async () => {
    const from = toHost.sent.length; withHome(devbox.home, () => hostTick(hostCtx, clock += 1000));
    for (const [method, params] of toHost.sent.slice(from).filter(([method]) => method === 'elu.remote.events')) withHome(laptop.home, () => viewer[method](params, connection(devbox.identity.key)));
    for (let n = 0; n < 60 && seen().behind; n++) await withHome(laptop.home, () => viewTick(viewCtx, clock += 2000));
  };
  await flow();
  // 250 more arrive as they are said: the viewer keeps the newest 200, as before.
  for (let count = 150; count <= 350; count += 50) { withHome(devbox.home, () => { const repo = repository(project.root), task = readTask(repo, '1'); task.messages = said(count); saveTask(repo, task); }); await flow(); }
  const all = said(350).map(row => row.text);
  assert.deepEqual(texts(), all.slice(-200)); assert.equal(seen().entries[0].n, 151);
  // Paged up: the 80 before them come again, though the host sent them once already.
  await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteOlder', id: item.id })); await flow();
  assert.deepEqual(texts(), all.slice(-280));
  await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteOlder', id: item.id })); await flow();
  assert.deepEqual(texts(), all, 'to the first entry');
});

// A session that moved to a newer main and committed on branches of its own: its folder against
// the commit it started from counts what other people landed too. What its computer sends is
// what the session itself changed, branch by branch.
test('a session on my other computer that moved to a newer main and made branches there sends only what it changed itself, and the computer that follows it counts the same', async t => {
  const { laptop, devbox, project, toHost, toViewer, hostCtx, viewCtx, viewer, host } = pair(t);
  const run = (root, ...args) => { const done = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' }); assert.equal(done.status, 0, done.stderr); return done.stdout.trim(); };
  const worktree = withHome(devbox.home, () => {
    const made = liveTask(project.root, { id: '1', goal: 'Fix the totals', files: {} });
    // Other people land forty files on main. The session moves to it and commits on a branch of its own, twice.
    for (let at = 0; at < 40; at++) fs.writeFileSync(path.join(project.root, `landed-${at}.txt`), `landed ${at}\n`.repeat(20));
    run(project.root, 'add', '-A'); run(project.root, 'commit', '-q', '-m', 'Land forty files');
    for (const [branch, file, text] of [['fix/one', 'src/one.mjs', 'export const one = 1;\n'], ['fix/two', 'src/two.mjs', 'export const two = 2;\nexport const more = 3;\n']]) {
      run(made.worktree, 'checkout', '-q', '-b', branch, 'main'); fs.writeFileSync(path.join(made.worktree, file), text); run(made.worktree, 'add', '-A'); run(made.worktree, 'commit', '-q', '-m', `Add ${file}`);
    }
    fs.writeFileSync(path.join(made.worktree, 'notes.md'), 'not committed\n');
    // The session's folder against the commit it started from counts all forty.
    assert.equal(run(made.worktree, 'diff', '--name-only', made.base, '--').split('\n').length, 41);
    relist(); return made.worktree;
  });
  toViewer.request = (method, params) => withHome(devbox.home, () => host[method](params, toHost));
  await withHome(laptop.home, () => listTick(viewCtx));
  const item = withHome(laptop.home, () => remoteMachines())[0].sessions[0];
  await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteWatch', to: devbox.identity.key, ref: item.ref }));
  const seen = () => withHome(laptop.home, () => remoteSessions().find(row => row.id === item.id));
  const follow = async now => {
    const before = toHost.sent.length; withHome(devbox.home, () => hostTick(hostCtx, now));
    for (const [method, params] of toHost.sent.slice(before).filter(([name]) => name === 'elu.remote.events')) withHome(laptop.home, () => viewer[method](params, connection(devbox.identity.key)));
    for (let n = 0; n < 60 && seen().behind; n++) await withHome(laptop.home, () => viewTick(viewCtx, now += 2000));
    return seen().diff;
  };
  const diff = await follow(Date.now());
  assert.equal(diff.summary, '3 files · +4 −0');
  assert.doesNotMatch(diff.patch, /landed-/);
  const changes = sessionChanges(diff.patch), BRANCHED = 'main as it was when this session branched';
  assert.deepEqual(changes.parts.map(part => [part.branch, part.current, part.files, part.added, part.removed, part.compared]), [['fix/two', true, 2, 3, 0, BRANCHED], ['fix/one', false, 1, 1, 0, BRANCHED]]);
  assert.deepEqual(changes.files.map(file => [file.branch, file.path, file.status]), [['fix/two', 'src/two.mjs', 'added'], ['fix/two', 'notes.md', 'added'], ['fix/one', 'src/one.mjs', 'added']]);
  assert.deepEqual([changes.files.length, changes.added, changes.removed, changes.note], [3, 4, 0, null]);
  // What its teammates' boards are told it changed is the same three files.
  assert.deepEqual(withHome(devbox.home, () => sessionFiles(readTask(repository(project.root), '1'))), ['notes.md', 'src/one.mjs', 'src/two.mjs']);
  // It stops with one more commit: the next look sends the new count.
  withHome(devbox.home, () => { run(worktree, 'add', '-A'); run(worktree, 'commit', '-q', '-m', 'Add the notes'); const repo = repository(project.root); saveTask(repo, { ...readTask(repo, '1'), state: 'blocked' }); });
  const later = await follow(Date.now() + 60000);
  assert.equal(later.summary, '3 files · +4 −0');
  assert.deepEqual(sessionChanges(later.patch).parts.map(part => [part.branch, part.commits, part.files]), [['fix/two', 2, 2], ['fix/one', 1, 1]]);
  // A session that stopped is not read again while nothing about it moves. One whose changes an
  // ELU from before this rule read last (it kept no rule number with what it read) is read once more.
  const kept = withHome(devbox.home, () => { const file = peerFile('remote', 'host', `${item.id}.json`), row = JSON.parse(fs.readFileSync(file, 'utf8')); return { file, row }; });
  assert.match(kept.row.diffMark, /^2:blocked:/);
  withHome(devbox.home, () => fs.writeFileSync(path.join(worktree, 'late.md'), 'written after it stopped\n'));
  assert.equal((await follow(Date.now() + 120000)).summary, '3 files · +4 −0');
  withHome(devbox.home, () => { const row = JSON.parse(fs.readFileSync(kept.file, 'utf8')); fs.writeFileSync(kept.file, JSON.stringify({ ...row, diffMark: row.diffMark.replace(/^2:/, '') })); });
  assert.equal((await follow(Date.now() + 180000)).summary, '4 files · +5 −0');
});

test('a new file of any size in a session on my other computer reaches the computer that follows it whole, and a binary one is only named', async t => {
  const { laptop, devbox, project, toHost, toViewer, hostCtx, viewCtx, viewer, host } = pair(t);
  // 6,000 lines, about 170,000 bytes: well past the 64,000 a preview held.
  const notes = `${Array.from({ length: 6000 }, (_, n) => `Note ${n + 1} of the new file.`).join('\n')}\n`;
  withHome(devbox.home, () => { liveTask(project.root, { id: '1', goal: 'Write the notes', files: { 'docs/notes.md': notes, 'art/logo.bin': Buffer.concat([Buffer.from([137, 0, 1, 2]), Buffer.alloc(300000, 65)]) } }); relist(); });
  toViewer.request = (method, params) => withHome(devbox.home, () => host[method](params, toHost));
  await withHome(laptop.home, () => listTick(viewCtx));
  const item = withHome(laptop.home, () => remoteMachines())[0].sessions[0];
  await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteWatch', to: devbox.identity.key, ref: item.ref }));
  withHome(devbox.home, () => hostTick(hostCtx));
  for (const [method, params] of toHost.sent.filter(([name]) => name === 'elu.remote.events')) withHome(laptop.home, () => viewer[method](params, connection(devbox.identity.key)));
  const seen = () => withHome(laptop.home, () => remoteSessions().find(row => row.id === item.id));
  for (let n = 0, now = Date.now(); n < 60 && seen().behind; n++) await withHome(laptop.home, () => viewTick(viewCtx, now += 2000));
  const patch = seen().diff.patch;
  assert.equal(patch.includes('[File preview truncated.]'), false);
  assert.ok(patch.includes(`New file: docs/notes.md\n${notes}`), 'every line of the new file');
  assert.ok(patch.includes('New file: art/logo.bin\n(binary content)') && patch.length < notes.length + 1000, 'the binary file is named, not sent');
  // The Changes tab reads it as two new files, the text one whole from its line 1.
  const changes = sessionChanges(patch), text = changes.files.find(file => file.path === 'docs/notes.md');
  assert.deepEqual([changes.files.length, changes.added, changes.cut, text.added, text.note ?? null], [2, 6000, false, 6000, null]);
  assert.deepEqual([text.hunks[0].lines[0], text.hunks[0].lines.at(-1)].map(line => [line.now, line.text]), [[1, 'Note 1 of the new file.'], [6000, 'Note 6000 of the new file.']]);
  assert.equal(changes.files.find(file => file.path === 'art/logo.bin').binary, true);
});

test('a long session keeps its newest 4000 events there, and a computer that was away longer goes on from the oldest kept', async t => {
  const { laptop, devbox, project, toHost, hostCtx, viewCtx, viewer } = pair(t), at = () => new Date().toISOString();
  withHome(devbox.home, () => { chat(project.root, 1, { goal: 'Plan the coupons', messages: [{ at: at(), text: 'Plan the coupons', to: '@lead' }] }); relist(); });
  await withHome(laptop.home, () => listTick(viewCtx));
  const item = withHome(laptop.home, () => remoteMachines())[0].sessions[0];
  await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteWatch', to: devbox.identity.key, ref: item.ref }));
  withHome(devbox.home, () => {
    hostTick(hostCtx);
    const folder = path.join(process.env.XDG_CONFIG_HOME, 'elu-code', 'peer', 'remote', 'host'), file = path.join(folder, `${item.id}.json`), log = path.join(folder, `${item.id}.jsonl`);
    const row = JSON.parse(fs.readFileSync(file, 'utf8')), lines = [];
    // 6100 events, among them an answer in two events of which only the second will be kept.
    for (let seq = row.seq + 1; seq <= 6100; seq++) lines.push(JSON.stringify(seq === 2101 ? { seq, at: at(), type: 'entry', role: '@lead', bot: 'lead', text: 'Half of an answer', more: true } : seq === 2102 ? { seq, at: at(), type: 'entry+', text: ' and its orphaned rest' } : { seq, at: at(), type: 'step', text: `step ${seq}` }));
    fs.appendFileSync(log, `${lines.join('\n')}\n`); fs.writeFileSync(file, JSON.stringify({ ...row, seq: 6100 }));
    const repo = repository(project.root), task = readTask(repo, '1'); task.messages.push({ at: at(), from: '@lead', bot: 'lead', text: 'Planned.' }); saveTask(repo, task);
    hostTick(hostCtx, Date.now() + 1);
    const kept = fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line).seq);
    assert.equal(kept.length, 4000); assert.deepEqual([kept[0], kept.at(-1)], [2102, 6101]);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).first, 2102);
    assert.deepEqual(fs.readdirSync(folder).filter(name => name.endsWith('.tmp')), []);
  });
  for (const [method, params] of toHost.sent.filter(([method]) => method === 'elu.remote.events')) withHome(laptop.home, () => viewer[method](params, connection(devbox.identity.key)));
  const seen = () => withHome(laptop.home, () => remoteSessions().find(row => row.id === item.id));
  assert.equal(seen().behind, true);
  for (let n = 0, now = Date.now(); n < 20 && seen().behind; n++) await withHome(laptop.home, () => viewTick(viewCtx, now += 2000));
  assert.equal(seen().behind, false); assert.equal(seen().seq, 6101);
  assert.deepEqual(seen().entries.map(entry => entry.text), ['Plan the coupons', 'Planned.'], 'the rest of an answer whose start is gone is not shown as one');
  assert.equal(seen().steps.at(-1).text, 'step 6100');
});

// A long run of tool steps while this computer was away: its computer kept only its newest
// events, and the entries said early in that run went with the older ones.
test('a chat followed from my other computer while it was away through a long run there gets every entry said meanwhile, even the ones whose events its computer let go', async t => {
  const { laptop, devbox, project, toHost, toViewer, hostCtx, viewCtx, viewer } = pair(t), at = n => new Date(Date.parse('2026-01-01T00:00:00Z') + n * 60000).toISOString();
  const said = count => Array.from({ length: count }, (_, n) => n % 2 ? { at: at(n), from: '@lead', bot: 'lead', text: `Answer ${n + 1}` } : { at: at(n), text: `Message ${n + 1}`, to: '@lead' });
  const all = count => said(count).map(row => row.text);
  withHome(devbox.home, () => { chat(project.root, 1, { goal: 'Message 1', messages: said(100) }); relist(); });
  await withHome(laptop.home, () => listTick(viewCtx));
  const item = withHome(laptop.home, () => remoteMachines())[0].sessions[0];
  await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteWatch', to: devbox.identity.key, ref: item.ref }));
  const seen = () => withHome(laptop.home, () => remoteSessions().find(row => row.id === item.id)), texts = () => seen().entries.map(entry => entry.text);
  let clock = Date.now();
  const look = () => withHome(devbox.home, () => hostTick(hostCtx, clock += 1000));
  const flow = async () => {
    const from = toHost.sent.length; look();
    for (const [method, params] of toHost.sent.slice(from).filter(([method]) => method === 'elu.remote.events')) withHome(laptop.home, () => viewer[method](params, connection(devbox.identity.key)));
    for (let n = 0; n < 60 && (seen().behind || seen().refill); n++) await withHome(laptop.home, () => viewTick(viewCtx, clock += 2000));
  };
  await flow();
  assert.deepEqual(texts(), all(100).slice(-80));
  // The laptop goes offline. On the devbox the session says 60 more, works through a long run
  // of tool steps, and says 20 more: its log keeps only its newest 4000 events.
  const say = count => withHome(devbox.home, () => { const repo = repository(project.root), task = readTask(repo, '1'); task.messages = said(count); saveTask(repo, task); });
  say(160); look();
  withHome(devbox.home, () => {
    const folder = path.join(process.env.XDG_CONFIG_HOME, 'elu-code', 'peer', 'remote', 'host'), file = path.join(folder, `${item.id}.json`), row = JSON.parse(fs.readFileSync(file, 'utf8')), lines = [];
    for (let seq = row.seq + 1; seq <= row.seq + 6100; seq++) lines.push(JSON.stringify({ seq, at: new Date().toISOString(), type: 'step', text: `step ${seq}` }));
    fs.appendFileSync(path.join(folder, `${item.id}.jsonl`), `${lines.join('\n')}\n`); fs.writeFileSync(file, JSON.stringify({ ...row, seq: row.seq + 6100 }));
  });
  say(180); look();
  const logged = withHome(devbox.home, () => fs.readFileSync(path.join(process.env.XDG_CONFIG_HOME, 'elu-code', 'peer', 'remote', 'host', `${item.id}.jsonl`), 'utf8'));
  assert.ok(!logged.includes('"Answer 102"') && logged.includes('"Answer 162"'), 'the events of the entries said early in the run are gone there');
  // Back online: it catches up from the oldest event kept, and the entries it never had come too, each in its place.
  // A reconnect marks no view behind on disk: each asks its computer once, on the next ticks (recheck).
  withHome(laptop.home, () => remoteConnected(viewCtx, toViewer));
  for (let n = 0; n < 60 && (seen().behind || viewCtx.recheck?.has(item.id)); n++) await withHome(laptop.home, () => viewTick(viewCtx, clock += 2000));
  await flow();
  assert.deepEqual(texts(), all(180).slice(20), 'no entry is missing between the oldest held and the newest');
  assert.deepEqual(seen().entries.map(entry => entry.n), Array.from({ length: 160 }, (_, index) => 21 + index));
  assert.equal(seen().refill, undefined);
  // The chat goes on as before: the viewer keeps its newest 200, the oldest let go first.
  say(260); await flow();
  assert.deepEqual(texts(), all(260).slice(-200));
});

// A list of many pages after the projects that computer shows changed (/share off and on there):
// its first page says full, and so do the pages after it, so no session drops out of the list.
test('a computer with more than a page of sessions is listed here whole again after the projects it shows change, every page of it', async t => {
  const { laptop, devbox, project, toHost, viewCtx, host } = pair(t);
  withHome(devbox.home, () => { for (let id = 1; id <= 150; id++) chat(project.root, id, { goal: `Session ${id}`, minutes: 150 - id }); relist(); });
  let now = Date.now();
  const tick = async () => { now += 4000; await withHome(laptop.home, () => listTick(viewCtx, now)); };
  const listed = () => withHome(laptop.home, () => remoteMachines()[0]?.sessions?.length ?? 0);
  await tick(); await tick();
  assert.equal(listed(), 150);
  withHome(devbox.home, () => relist()); await tick();
  assert.equal(listed(), 150);
  withHome(devbox.home, () => { setBoardOff(project.root, true); relist(); }); await tick();
  assert.equal(listed(), 0);
  withHome(devbox.home, () => { setBoardOff(project.root, false); relist(); }); await tick(); await tick();
  assert.equal(listed(), 150, 'every session again, not only the first page');
  withHome(devbox.home, () => relist()); await tick(); await tick();
  assert.equal(listed(), 150);
  // An ELU from before this asks for the pages after a full first one with its old cursor: they go full too.
  const cursor = withHome(devbox.home, () => host['elu.remote.list']({ limit: 100 }, toHost)).cursor;
  withHome(devbox.home, () => { setBoardOff(project.root, true); relist(); host['elu.remote.list']({ since: cursor, limit: 100 }, toHost); setBoardOff(project.root, false); relist(); });
  const first = withHome(devbox.home, () => host['elu.remote.list']({ since: cursor, limit: 100 }, toHost));
  const second = withHome(devbox.home, () => host['elu.remote.list']({ since: cursor, after: first.next, limit: 100 }, toHost));
  assert.deepEqual([first.full, first.sessions.length, second.full, second.sessions.length, second.next], [true, 100, true, 50, null]);
});

test('a session started there by hand is watched from here: live, continued, stopped and answered as one started from here', async t => {
  const { laptop, devbox, project, toHost, hostCtx, viewCtx, viewer } = pair(t);
  withHome(devbox.home, () => { chat(project.root, 1, { goal: 'Make coupons upper case', state: 'answered', messages: [{ at: new Date().toISOString(), text: 'Make coupons upper case' }, { at: new Date().toISOString(), from: 'Lead', text: 'Done: codes are upper case now.' }] }); relist(); });
  // The laptop lists what is there.
  await withHome(laptop.home, () => listTick(viewCtx));
  const [listedHere] = withHome(laptop.home, () => remoteMachines());
  assert.equal(listedHere.key, devbox.identity.key); assert.equal(listedHere.older, false);
  const item = listedHere.sessions[0];
  assert.equal(item.title, 'Make coupons upper case'); assert.equal(item.by, 'you');
  assert.equal(item.id, watchId(laptop.identity.key, devbox.identity.key, item.ref), 'the id both sides give it');
  // Opened here: watched there, then caught up here.
  assert.deepEqual(await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteWatch', to: devbox.identity.key, ref: item.ref })), { id: item.id });
  withHome(devbox.home, () => hostTick(hostCtx));
  const pushed = toHost.sent.filter(([method]) => method === 'elu.remote.events').at(-1)[1];
  withHome(laptop.home, () => viewer['elu.remote.events'](pushed, connection(devbox.identity.key)));
  await withHome(laptop.home, () => viewTick(viewCtx));
  const seen = () => withHome(laptop.home, () => remoteSessions().find(row => row.id === item.id));
  assert.equal(seen().ref, item.ref); assert.equal(seen().state, 'answered');
  assert.deepEqual(seen().entries.map(entry => entry.text), ['Make coupons upper case', 'Done: codes are upper case now.']);
  // A reply from here continues it there, as typed there.
  await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteSend', id: item.id, to: devbox.identity.key, ref: item.ref, text: 'And the tests' }));
  const [request] = withHome(devbox.home, () => pendingRequests(project.root));
  assert.equal(request.goal, 'And the tests'); assert.equal(request.continuationTaskId, '1'); assert.equal(request.origin, undefined);
  // It works there and asks for an approval: the laptop answers it, and the first answer wins.
  withHome(devbox.home, () => { chat(project.root, 1, { goal: 'Make coupons upper case', state: 'running' }); requestApproval({ id: 'approval-3', root: project.root, taskId: '1', role: 'lead', vendor: 'claude', tool: 'Bash', input: { command: 'npm test' } }); hostTick(hostCtx, Date.now() + 1); });
  withHome(laptop.home, () => viewer['elu.remote.events'](toHost.sent.filter(([method]) => method === 'elu.remote.events').at(-1)[1], connection(devbox.identity.key)));
  assert.deepEqual(seen().approvals.map(entry => entry.summary), ['Run: npm test']);
  assert.deepEqual(await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteAnswer', id: item.id, approval: 'approval-3', decision: 'allow' })), { answered: true });
  withHome(devbox.home, () => assert.deepEqual(pendingApprovals({ taskId: '1' }), []));
  assert.deepEqual(seen().approvals, [], 'gone from Needs you here at once');
  // Sent now from here (Enter in the empty box): a turn there that takes its messages and can
  // be told to take one now is told, and goes on. Nothing is stopped.
  withHome(devbox.home, () => chat(project.root, 1, { goal: 'Make coupons upper case', state: 'running', activeInbox: true, activeSendNow: true }));
  assert.deepEqual(await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteStop', id: item.id, now: true })), { stopping: false, now: 1 });
  withHome(devbox.home, () => { const [row] = pendingRequests(project.root); assert.deepEqual([row.goal, row.state, typeof row.now, row.reason], ['And the tests', 'queued', 'string', 'Sending it now.']); });
  // A turn there that takes no message while it works stops, and what waits starts the next one.
  withHome(devbox.home, () => chat(project.root, 1, { goal: 'Make coupons upper case', state: 'running' }));
  assert.deepEqual(await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteStop', id: item.id, now: true })), { stopping: true });
  // Stop reaches it there.
  assert.deepEqual(await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteStop', id: item.id })), { stopping: true });
  // Another key cannot read or act on the watch the laptop made, and gets no listing either.
  const kim = connection('e'.repeat(64));
  for (const method of ['elu.remote.since', 'elu.remote.send', 'elu.remote.answer', 'elu.remote.list', 'elu.remote.watch']) assert.throws(() => withHome(devbox.home, () => hostMethods(hostCtx)[method]({ id: item.id, ref: item.ref, text: 'x', approval: 'x', decision: 'allow' }, kim)), { message: NOT_MINE }, method);
  assert.deepEqual(kim.sent, []);
});

test("a yes typed on my other computer answers the session that waits here, and until it runs that computer is told why it waits: queued, nothing running it, starting, blocked, its turn", async t => {
  const { laptop, devbox, project, toHost, hostCtx, viewCtx, viewer } = pair(t), at = new Date().toISOString();
  let kicks = 0; hostCtx.kick = () => { kicks++; };
  withHome(devbox.home, () => { chat(project.root, 1, { goal: 'Invoice totals fix', state: 'needs_input', runs: [{ role: 'lead', vendor: 'claude', at, logFile: path.join(project.root, 'elsewhere', 'run.log') }], messages: [{ at, text: 'Fix the totals, update the tests that are broken' }], result: { outcome: 'needs_input', question: 'May the next turn update the tests that are broken and go on?', choices: [] } }); relist(); });
  await withHome(laptop.home, () => listTick(viewCtx));
  const item = withHome(laptop.home, () => remoteMachines())[0].sessions[0];
  await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteWatch', to: devbox.identity.key, ref: item.ref }));
  const seen = () => withHome(laptop.home, () => remoteSessions().find(row => row.id === item.id));
  const events = () => toHost.sent.filter(([method]) => method === 'elu.remote.events');
  // One look there, ahead milliseconds from now, and what it sends arrives here.
  let delivered = 0;
  const look = (ahead = 0) => {
    withHome(devbox.home, () => hostTick(hostCtx, Date.now() + ahead));
    for (const [, params] of events().slice(delivered)) withHome(laptop.home, () => viewer['elu.remote.events'](params, connection(devbox.identity.key)));
    delivered = events().length;
  };
  const send = text => withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteSend', id: item.id, to: devbox.identity.key, ref: item.ref, text }));
  const queue = () => withHome(devbox.home, () => pendingRequests(project.root));
  // Each names the computer that sent it (computer), so no other computer reads it as its own.
  const from = { computer: laptop.identity.key };
  look(); await withHome(laptop.home, () => viewTick(viewCtx));
  assert.equal(seen().state, 'needs_input'); assert.match(seen().question, /go on\?$/);
  assert.equal(seen().model, 'Claude', 'the model its next message goes to, as the message box there names it');
  // Nothing waits, so nothing is said about it: a viewer from before gets no event it does not know.
  assert.equal(seen().waiting, undefined);
  assert.ok(!events().some(([, params]) => params.items.some(row => row.events.some(event => event.type === 'waiting'))));
  // The owner's yes, typed on the laptop: it is the session's next message here, as typed here,
  // and a conductor is asked for at once, whatever window is open here, or none.
  assert.deepEqual(await send('yes'), { id: item.id }, 'it waits for him, so it reads this at once');
  const [request] = queue();
  assert.deepEqual([request.goal, request.continuationTaskId, request.state, request.origin, request.helps], ['yes', '1', 'queued', undefined, undefined]);
  assert.equal(queue().length, 1, 'one message, and no other session');
  assert.equal(kicks, 1);
  // Until it runs, the laptop is told that it waits.
  look();
  assert.deepEqual(seen().waiting, [{ at: request.createdAt, text: 'yes', state: 'queued', ...from }]);
  // No conductor runs here and it still waits: the laptop is told so, and one is started again, not more than every half minute.
  look(20000);
  assert.deepEqual(seen().waiting, [{ at: request.createdAt, text: 'yes', state: 'stuck', ...from }]); assert.equal(kicks, 2);
  look(25000); assert.equal(kicks, 2);
  look(55000); assert.equal(kicks, 3);
  // The conductor takes it.
  withHome(devbox.home, () => updateRequest(project.root, request.id, { state: 'starting', reason: 'Starting.' }));
  look(56000);
  assert.deepEqual(seen().waiting, [{ at: request.createdAt, text: 'yes', state: 'starting', ...from }]);
  // It could not start: the laptop is told why.
  withHome(devbox.home, () => updateRequest(project.root, request.id, { state: 'blocked', blockedAt: new Date().toISOString(), reason: 'Claude Code is signed out on this computer.' }));
  look(57000);
  assert.deepEqual(seen().waiting, [{ at: request.createdAt, text: 'yes', state: 'blocked', reason: 'Claude Code is signed out on this computer.', ...from }]);
  // Sent again from the laptop once that is fixed: the one that did not start is spent, as it is here.
  await pause(5); await send('yes');
  const again = queue().find(row => row.id !== request.id);
  look(58000);
  assert.deepEqual(seen().waiting.map(row => [row.at, row.text]), [[again.createdAt, 'yes']]);
  // It runs: nothing waits.
  withHome(devbox.home, () => { chat(project.root, 1, { goal: 'Invoice totals fix', state: 'running', messages: [{ at, text: 'Fix the totals, update the tests that are broken' }, { at: again.createdAt, text: 'yes' }] }); updateRequest(project.root, again.id, { state: 'running', taskId: '1', reason: 'Working.' }); });
  look(59000);
  assert.deepEqual(seen().waiting, []); assert.equal(seen().state, 'running');
  assert.ok(seen().entries.some(entry => entry.text === 'yes'), 'his answer is in its chat, as typed there');
  // A message sent while it works: the laptop is told at once that it works and what its turn does
  // with a message (here its turn has not said yet whether it takes one), and the pane says it.
  assert.deepEqual(await send('now go on to the next ones'), { id: item.id, working: true, takes: 'soon' });
  const next = queue().find(row => row.goal === 'now go on to the next ones');
  look(60000);
  assert.deepEqual(seen().waiting, [{ at: next.createdAt, text: 'now go on to the next ones', state: 'turn', takes: 'soon', ...from }]);
  // A message to one of its bots waits under the bot's name, as typed.
  withHome(devbox.home, () => updateRequest(project.root, next.id, { bot: 'reviewer' }));
  look(61000);
  assert.deepEqual(seen().waiting.map(row => row.text), ['@reviewer now go on to the next ones']);
  // The turn ends and the conductor runs it: nothing waits again.
  withHome(devbox.home, () => updateRequest(project.root, next.id, { state: 'running', taskId: '1', reason: 'Working.' }));
  look(62000);
  assert.deepEqual(seen().waiting, []);
});

// A message sent after a /model with words waits behind it for the turn to end (typedFront): my
// other computer is told it starts when the running turn ends, not that the turn reads it.
test('a message my other computer sent after a /model message there is said to start when the running turn ends', async t => {
  const { laptop, devbox, project, toHost, hostCtx, viewCtx, viewer } = pair(t), at = new Date().toISOString();
  withHome(devbox.home, () => { chat(project.root, 1, { goal: 'Invoice totals fix', state: 'running', activeInbox: true, messages: [{ at, text: 'Fix the totals' }] }); relist(); });
  await withHome(laptop.home, () => listTick(viewCtx));
  const item = withHome(laptop.home, () => remoteMachines())[0].sessions[0];
  await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteWatch', to: devbox.identity.key, ref: item.ref }));
  const seen = () => withHome(laptop.home, () => remoteSessions().find(row => row.id === item.id));
  const events = () => toHost.sent.filter(([method]) => method === 'elu.remote.events');
  let delivered = 0, clock = Date.now();
  const look = () => {
    withHome(devbox.home, () => hostTick(hostCtx, clock += 1000));
    for (const [, params] of events().slice(delivered)) withHome(laptop.home, () => viewer['elu.remote.events'](params, connection(devbox.identity.key)));
    delivered = events().length;
  };
  const send = text => withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteSend', id: item.id, to: devbox.identity.key, ref: item.ref, text }));
  const queue = () => withHome(devbox.home, () => pendingRequests(project.root));
  look(); await withHome(laptop.home, () => viewTick(viewCtx));
  // The first is at the front, so the running turn reads it: its send says so, as before.
  const first = await send('Check the test file too');
  assert.deepEqual([first.working, first.takes, first.ends], [true, 'turn', undefined]);
  const model = queue().find(row => row.goal === 'Check the test file too');
  withHome(devbox.home, () => updateRequest(project.root, model.id, { model: { vendor: 'claude', model: 'sonnet' } }));
  // The one sent after the /model message waits behind it: its send says it starts when the turn
  // ends (ends), and takes stays what an older ELU here reads, so it says what it said before.
  await pause(5); const second = await send('And the README');
  assert.deepEqual([second.working, second.takes, second.ends], [true, 'turn', true]);
  look();
  assert.deepEqual(seen().waiting.map(row => [row.text, row.takes]), [['Check the test file too', 'end'], ['And the README', 'end']]);
  // With the /model message gone, it is at the front, and the running turn reads it at its next step.
  withHome(devbox.home, () => updateRequest(project.root, model.id, { state: 'running', taskId: '1' }));
  look();
  assert.deepEqual(seen().waiting.map(row => [row.text, row.takes]), [['And the README', 'step']]);
});

// The model on my other computer asked a question with numbered choices, and he answered it with
// the number of one. The question and its choices stay in the chat here under the reply that
// asked them, as they do there, so his "2" still says what it chose. While it still asks, the
// question shows once, below the reply, as before; the agent here that helps it reads them too.
test("a question the model asked on my other computer, and its choices, stay under its reply here once he answered", async t => {
  const { laptop, devbox, project, toHost, hostCtx, viewCtx, viewer } = pair(t), sent = new Date(Date.now() - 120000).toISOString(), at = new Date(Date.now() - 60000).toISOString();
  const glue = remoteGlue({ facade: { mineRows: () => [], remoteSessions: () => [] }, peerRead: () => null, peerCommand: async () => ({}), chatMessage: ({ title, text }) => `${title}\n${text}`, ink: text => text, colour: false });
  const asked = { outcome: 'needs_input', summary: 'Updated coupon normalization.', question: 'Which format?', choices: ['Uppercase', 'Lowercase'] };
  withHome(devbox.home, () => {
    const repo = chat(project.root, 1, { goal: 'Normalize coupons', state: 'needs_input', messages: [{ at: sent, text: 'Normalize coupons' }], result: asked }), log = path.join(taskDir(repo, '1'), 'lead-1.jsonl');
    fs.writeFileSync(log, `${JSON.stringify({ type: 'result', structured_output: asked })}\n`);
    saveTask(repo, { ...readTask(repo, '1'), runs: [{ role: 'lead', vendor: 'claude', session: 'launch-1', at, logFile: log }] });
    relist();
  });
  await withHome(laptop.home, () => listTick(viewCtx));
  const item = withHome(laptop.home, () => remoteMachines())[0].sessions.find(row => row.title === 'Normalize coupons');
  await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteWatch', to: devbox.identity.key, ref: item.ref }));
  let ticks = 0;
  const push = () => { withHome(devbox.home, () => hostTick(hostCtx, Date.now() + ++ticks)); withHome(laptop.home, () => viewer['elu.remote.events'](toHost.sent.filter(([method]) => method === 'elu.remote.events').at(-1)[1], connection(devbox.identity.key))); };
  const seen = () => withHome(laptop.home, () => remoteSessions().find(row => row.id === item.id)), shown = () => glue.view(remoteRow(seen(), 'devbox'), 200).replace(/\{\/?bold\}/g, '');
  push();
  assert.match(shown(), /Updated coupon normalization\.\n\nWaiting for you\nWhich format\?\n\n1\. Uppercase\n2\. Lowercase/, `the question under the reply:\n${shown()}`);
  assert.equal(shown().split('Which format?').length, 2, 'once while it asks');
  // He answers 2, and the next turn there replies.
  withHome(devbox.home, () => {
    const repo = repository(project.root), task = readTask(repo, '1'), now = new Date().toISOString(), log = path.join(taskDir(repo, '1'), 'lead-2.jsonl'), done = { outcome: 'done', summary: 'Coupons are lower case now.' };
    fs.writeFileSync(log, `${JSON.stringify({ type: 'result', structured_output: done })}\n`);
    saveTask(repo, { ...task, state: 'answered', result: done, messages: [...task.messages, { at: now, text: '2' }], runs: [...task.runs, { role: 'lead', vendor: 'claude', session: 'launch-1', at: now, logFile: log }] });
  });
  push();
  assert.match(shown(), /Updated coupon normalization\.\n\nWhich format\?\n\n1\. Uppercase\n2\. Lowercase\n\n[^\n]*\n2\n\n[^]*Coupons are lower case now\./, `the question kept above his answer:\n${shown()}`);
  assert.doesNotMatch(shown(), /Waiting for you/);
  assert.equal(shown().split('Which format?').length, 2, 'once');
  assert.match(helperBlockText({ name: 'devbox' }, seen()), /Updated coupon normalization\.\n\nWhich format\?\n\n1\. Uppercase\n2\. Lowercase/);
});

test("a teammate's session there is watched and answered from here by its place, with no watch first", async t => {
  const { laptop, devbox, project, hostCtx, viewCtx } = pair(t);
  withHome(devbox.home, () => { chat(project.root, 2, { goal: 'Fix the login redirect', state: 'running', origin: { kind: 'handoff', peer: 'e'.repeat(64), name: 'kim', threadId: null } }); requestApproval({ id: 'approval-4', root: project.root, taskId: '2', role: 'lead', vendor: 'claude', tool: 'Bash', input: { command: 'git status' } }); relist(); });
  await withHome(laptop.home, () => listTick(viewCtx));
  const item = withHome(laptop.home, () => remoteMachines()[0].sessions.find(row => row.title === 'Fix the login redirect'));
  assert.equal(item.by, 'teammate'); assert.equal(item.who, 'kim'); assert.deepEqual(item.approvals.map(row => row.id), ['approval-4']);
  // y on its row under Needs you: watched there first, then answered.
  assert.deepEqual(await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteAnswer', id: item.id, to: devbox.identity.key, ref: item.ref, approval: 'approval-4', decision: 'deny' })), { answered: true });
  withHome(devbox.home, () => { assert.deepEqual(pendingApprovals({ taskId: '2' }), []); hostTick(hostCtx); });
  assert.ok(withHome(laptop.home, () => remoteSessions().some(row => row.id === item.id && row.ref === item.ref)), 'it is followed here now');
  // A place that is not a session there is refused plainly.
  await assert.rejects(withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteWatch', to: devbox.identity.key, ref: `${item.project}:99` })), /That session is not on this computer\./);
});

test('a model with a message goes only to a computer whose ELU takes one: an older one is named in one line and is sent nothing', async t => {
  const { laptop, devbox, project, toViewer, viewCtx } = pair(t), model = true;
  withHome(devbox.home, () => { chat(project.root, 1, { goal: 'Make coupons upper case', messages: [{ at: new Date().toISOString(), text: 'Make coupons upper case' }] }); relist(); });
  await withHome(laptop.home, () => listTick(viewCtx));
  const item = withHome(laptop.home, () => remoteMachines()[0].sessions[0]);
  await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteWatch', to: devbox.identity.key, ref: item.ref }));
  // What reaches the devbox: a send with a model is only recorded here (the host test covers what it does there).
  const sends = [], host = toViewer.request;
  toViewer.request = async (method, params) => { if (method === 'elu.remote.send') sends.push(params); return method === 'elu.remote.send' && params.model ? { id: params.id, model: 'Sonnet 5.5', sent: /\s/.test(params.text) } : host(method, params); };
  // Its hello does not say model: 1 (ELU 0.1.19): the message would arrive and the model stay, so nothing goes.
  for (const text of ['sonnet And the tests', 'sonnet']) await assert.rejects(withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteSend', id: item.id, text, model })), /Update ELU on @\S+ to change its model from here\.$/);
  assert.deepEqual(sends, []);
  // A message with no model still goes to it.
  assert.deepEqual(await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteSend', id: item.id, text: 'No model' })), { id: item.id });
  assert.deepEqual(sends, [{ id: item.id, text: 'No model' }]); assert.equal(withHome(devbox.home, () => pendingRequests(project.root)).at(-1).goal, 'No model');
  // Updated, its hello says model: 1: the name goes as typed with the message, for that computer
  // to read, and what it took the name for comes back for the status line.
  toViewer.remoteHello = { remote: 1, shared: 1, model: 1 };
  assert.deepEqual(await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteSend', id: item.id, text: 'sonnet And the tests', model })), { id: item.id, model: 'Sonnet 5.5', sent: true });
  assert.deepEqual(sends.at(-1), { id: item.id, text: 'sonnet And the tests', model: true });
  assert.deepEqual(await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteSend', id: item.id, text: 'sonnet', model })), { id: item.id, model: 'Sonnet 5.5', sent: false });
});

// His session on the devbox, written to @lead, then his approval and his continue, which name
// nobody. What he types over it on the laptop goes where one typed on the devbox goes: with no
// @name to @lead, and "@model ..." to the session's model. The laptop's box names @lead, as the
// devbox's does. A message from an older ELU on the laptop, which takes @model off and says
// nothing of it, goes to the model as before.
test('a message typed over my session on my other computer goes where one typed there goes: to its working bot, and @model to its model; an older ELU\'s goes to its model as before', async t => {
  const { laptop, devbox, project, toHost, hostCtx, viewCtx, viewer } = pair(t), at = () => new Date().toISOString();
  withHome(devbox.home, () => { chat(project.root, 1, { goal: 'Plan coupons', bots: ['lead'], botsPicked: true, messages: [{ at: at(), text: 'Plan coupons', to: '@lead' }, { at: at(), text: 'Planned.', from: '@lead', bot: 'lead' }, { at: at(), text: 'Approved the Task: Uppercase coupons' }, { at: at(), text: 'continue' }] }); relist(); });
  await withHome(laptop.home, () => listTick(viewCtx));
  const item = withHome(laptop.home, () => remoteMachines()[0].sessions[0]);
  await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteWatch', to: devbox.identity.key, ref: item.ref }));
  withHome(devbox.home, () => hostTick(hostCtx));
  withHome(laptop.home, () => viewer['elu.remote.events'](toHost.sent.filter(([method]) => method === 'elu.remote.events').at(-1)[1], connection(devbox.identity.key)));
  const seen = () => withHome(laptop.home, () => remoteSessions().find(row => row.id === item.id));
  assert.equal(seen().talks, 'lead', 'the devbox says who a message with no @name goes to');
  // The app on the laptop, as it sends what he typed over the session.
  const status = { key: laptop.identity.key, name: 'ana', box: 'laptop', teams: [{ members: [{ key: laptop.identity.key, name: 'ana' }, { key: devbox.identity.key, name: 'box', box: 'devbox', online: true }] }] };
  const commands = [], app = remoteGlue({ facade: { mineRows: () => [{ key: devbox.identity.key, mine: true, theirs: true }], remoteSessions: () => [] }, peerRead: () => status, peerCommand: async command => { commands.push(command); return withHome(laptop.home, () => remoteCommand(viewCtx, command)); }, chatMessage: ({ text }) => text, ink: text => text, colour: false });
  const row = remoteRow(seen(), 'devbox');
  assert.match(app.label(row), /^ Message @lead on @devbox( · @model writes to .+)? $/, 'the box names @lead');
  assert.doesNotMatch(app.label(row, Infinity, '@model hi'), /@lead/, 'and the model while @model starts the text');
  const requests = () => withHome(devbox.home, () => pendingRequests(project.root));
  const typed = async text => { const way = app.route(row, text); return app.send(row, way.text, { toModel: way.toModel === true }); };
  // continue, as he types it there with no @name: @lead's.
  assert.equal(await typed('continue'), 'Sent to @lead on @devbox.');
  assert.deepEqual([commands.at(-1).toSession, commands.at(-1).toModel], [true, undefined]);
  assert.deepEqual([requests().at(-1).goal, requests().at(-1).bot, requests().at(-1).toModel], ['continue', 'lead', undefined]);
  // @model hi: the session's model, kept as his message to @model.
  assert.match(await typed('@model hi'), /^Sent to (?!@lead).+ on @devbox\.$/);
  assert.deepEqual([commands.at(-1).toSession, commands.at(-1).toModel], [undefined, true]);
  assert.deepEqual([requests().at(-1).goal, requests().at(-1).bot, requests().at(-1).toModel], ['hi', undefined, true]);
  // An older ELU on the laptop sends neither: its message goes to the model, as before.
  await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteSend', id: item.id, text: 'go on', typed: true }));
  assert.deepEqual([requests().at(-1).goal, requests().at(-1).bot, requests().at(-1).toModel], ['go on', undefined, undefined]);
  // A session written only to @reviewer, a bot that answers and does not work, goes to its
  // model from the laptop, as before; the box names the model.
  withHome(devbox.home, () => { chat(project.root, 2, { goal: 'Review coupons', bots: ['reviewer'], botsPicked: true, messages: [{ at: at(), text: 'Look at the coupon code', to: '@reviewer' }, { at: at(), text: 'It looks fine.', from: '@reviewer', bot: 'reviewer' }] }); relist(); });
  await withHome(laptop.home, () => listTick(viewCtx, Date.now() + 10000));
  const review = withHome(laptop.home, () => remoteMachines()[0].sessions.find(row => row.title === 'Review coupons'));
  await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteWatch', to: devbox.identity.key, ref: review.ref }));
  withHome(devbox.home, () => hostTick(hostCtx, Date.now() + 1));
  withHome(laptop.home, () => viewer['elu.remote.events'](toHost.sent.filter(([method]) => method === 'elu.remote.events').at(-1)[1], connection(devbox.identity.key)));
  const reviewed = remoteRow(withHome(laptop.home, () => remoteSessions().find(row => row.id === review.id)), 'devbox');
  assert.equal(reviewed.remote.talks, null);
  assert.doesNotMatch(app.label(reviewed), /@reviewer/);
  const sent = await app.send(reviewed, 'And the tests?');
  assert.doesNotMatch(sent, /@reviewer/);
  const last = withHome(devbox.home, () => pendingRequests(project.root).filter(row => String(row.continuationTaskId) === '2').at(-1));
  assert.deepEqual([last.goal, last.bot, last.toModel], ['And the tests?', undefined, undefined]);
});

// The owner, on his laptop, in a session that lives on his devbox, typed /rename and was told
// to open a session. A session on my other computer is renamed, archived and brought back
// there, by that computer's own code, and this computer shows it at once.
test('a session on another computer on the shared project is renamed, archived and brought back there by its own code, and this computer shows it at once', async t => {
  const { laptop, devbox, project, toViewer, toHost, host, hostCtx, viewCtx, viewer } = pair(t);
  toViewer.remoteHello = { remote: 1, shared: 1, edit: 1 };
  const repo = withHome(devbox.home, () => { const made = chat(project.root, 1, { goal: 'Make coupons upper case', messages: [{ at: new Date().toISOString(), text: 'Make coupons upper case' }] }); relist(); return made; });
  await withHome(laptop.home, () => listTick(viewCtx));
  const [machine] = withHome(laptop.home, () => remoteMachines()), item = machine.sessions[0];
  assert.equal(machine.edit, true, 'its hello says it renames and archives its sessions');
  const listedHere = () => withHome(laptop.home, () => remoteMachines()[0].sessions.find(row => row.ref === item.ref));
  const command = (extra, row = item) => withHome(laptop.home, () => remoteCommand(viewCtx, { id: row.id, to: devbox.identity.key, ref: row.ref, ...extra }));
  // Followed here: its chat beside the list is named by that computer's events.
  await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteWatch', to: devbox.identity.key, ref: item.ref }));
  // Renamed there, as /rename there names it: the owner's name.
  assert.deepEqual(await command({ type: 'remoteRename', title: 'Coupon casing' }), { title: 'Coupon casing', titleBy: 'owner', shown: 'Coupon casing' });
  withHome(devbox.home, () => assert.deepEqual([readTask(repo, '1').title, readTask(repo, '1').titleBy], ['Coupon casing', 'owner']));
  // This computer shows it at once, in its list and in the chat it follows, before the next listing or event.
  assert.deepEqual([listedHere().title, listedHere().named], ['Coupon casing', true]);
  assert.equal(withHome(laptop.home, () => remoteSessions().find(row => row.id === item.id)).title, 'Coupon casing');
  // That computer's next events and listing say the same.
  withHome(devbox.home, () => hostTick(hostCtx));
  const pushed = toHost.sent.filter(([method]) => method === 'elu.remote.events').at(-1)[1];
  assert.equal(pushed.items[0].events.find(event => event.type === 'state').title, 'Coupon casing');
  withHome(laptop.home, () => viewer['elu.remote.events'](pushed, toViewer));
  await withHome(laptop.home, () => listTick(viewCtx, Date.now() + 5000));
  assert.deepEqual([listedHere().title, listedHere().named], ['Coupon casing', true]);
  // A name that is not one line of up to 60 characters is refused there, in the line it has there.
  await assert.rejects(command({ type: 'remoteRename', title: 'x'.repeat(61) }), /A session name is one line of up to 60 characters\. This one is 61\./);
  // An empty name takes the owner's name away again: it is named after its first message.
  assert.deepEqual(await command({ type: 'remoteRename', title: '' }), { title: null, titleBy: null, shown: 'Make coupons upper case' });
  assert.deepEqual([listedHere().title, listedHere().named], ['Make coupons upper case', undefined]);
  // Archived there, as c archives it there: its message of mine that did not run goes with it.
  withHome(devbox.home, () => { const request = enqueue(project.root, 'And the docs', { continuationTaskId: '1', priority: 0 }); updateRequest(project.root, request.id, { state: 'blocked', reason: 'Stopped.' }); });
  const before = withHome(devbox.home, () => host['elu.remote.list']({ archived: true }, toHost)).cursor;
  await pause(5);
  assert.deepEqual(await command({ type: 'remoteArchive', archived: true }), { archived: true, shown: 'Make coupons upper case' });
  withHome(devbox.home, () => { assert.deepEqual(projectSnapshot(repo).closed, ['1']); assert.deepEqual(pendingRequests(project.root), []); });
  assert.equal(listedHere().archived, true, 'archived here at once');
  // Archived sessions are each computer's own: it is listed to no other computer as archived,
  // whoever owns it, even one that asks for them; it leaves the list there, as before 0.1.26.
  const since = withHome(devbox.home, () => host['elu.remote.list']({ since: before, archived: true }, toHost));
  assert.deepEqual([since.sessions.map(row => row.ref), since.gone], [[], [item.ref]]);
  const older = withHome(devbox.home, () => host['elu.remote.list']({ since: before }, toHost));
  assert.deepEqual([older.sessions.map(row => row.ref), older.gone], [[], [item.ref]]);
  assert.ok(!withHome(devbox.home, () => host['elu.remote.list']({}, toHost)).sessions.some(row => row.ref === item.ref));
  // Brought back there, as u brings it back there while its row is still here; here at once.
  await pause(5);
  assert.deepEqual(await command({ type: 'remoteArchive', archived: false }), { archived: false, shown: 'Make coupons upper case' });
  withHome(devbox.home, () => assert.deepEqual(projectSnapshot(repo).closed, []));
  assert.equal(listedHere().archived, undefined, 'back in the list here at once');
  assert.deepEqual(withHome(devbox.home, () => host['elu.remote.list']({ since: before }, toHost)).sessions.map(row => row.ref), [item.ref], 'and in the list of an ELU before 0.1.26 again');
  // A session that works there is renamed all the same; archived, it is refused as here.
  withHome(devbox.home, () => { chat(project.root, 2, { goal: 'Run the tests', state: 'running' }); relist(); });
  await withHome(laptop.home, () => listTick(viewCtx, Date.now() + 15000));
  const running = withHome(laptop.home, () => remoteMachines()[0].sessions.find(row => row.title === 'Run the tests'));
  await assert.rejects(command({ type: 'remoteArchive', archived: true }, running), /"Run the tests" is running\. Stop it first with \/stop\./);
  assert.equal((await command({ type: 'remoteRename', title: 'Nightly tests' }, running)).title, 'Nightly tests');
  withHome(devbox.home, () => assert.deepEqual([projectSnapshot(repo).closed, readTask(repo, '2').title], [[], 'Nightly tests']));
});

// The owner archived, from his laptop, a session he had started on his devbox that waited for
// him there. Its chat followed here kept the state it had, so it stayed under Needs you and under
// the devbox, and came back each time the devbox listed its sessions again. It leaves both at
// once, stays out after the next list and the next events, and is back once brought back.
test('a session I started on my other computer and archive there leaves Needs you and its computer here at once, and does not come back with the next list', async t => {
  const { team, laptop, devbox, project, toHost, toViewer, hostCtx, viewCtx, viewer } = pair(t), D = devbox.identity.key;
  toViewer.remoteHello = { remote: 1, shared: 1, edit: 1 };
  const started = await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteStart', to: D, text: 'Which coupon wins?', permissions: 'ask' }));
  // It started there, from its message, and asks the owner which coupon wins.
  withHome(devbox.home, () => { const [request] = pendingRequests(project.root); chat(project.root, 1, { goal: 'Which coupon wins?', state: 'needs_input', origin: { kind: 'mine', mine: true, ...request.mine }, result: { outcome: 'needs_input', question: 'The newest one or the biggest?', choices: [] } }); updateRequest(project.root, request.id, { state: 'running', taskId: '1' }); });
  let given = 0, at = Date.now();
  const refresh = async () => {
    at += 5000;
    withHome(devbox.home, () => { relist(); hostTick(hostCtx); });
    const pushes = toHost.sent.filter(([method]) => method === 'elu.remote.events');
    for (const [, params] of pushes.slice(given)) withHome(laptop.home, () => viewer['elu.remote.events'](params, toViewer));
    given = pushes.length;
    await withHome(laptop.home, () => viewTick(viewCtx, at));
    await withHome(laptop.home, () => listTick(viewCtx, at));
  };
  await refresh();
  const listed = withHome(laptop.home, () => remoteMachines())[0];
  assert.equal(listed.sessions.find(row => row.remoteId === started.id)?.state, 'needs_input', 'listed there as asking');
  const status = { key: laptop.identity.key, name: 'ana', box: 'laptop', teams: [{ id: team.teamId, members: [{ key: laptop.identity.key, name: 'ana' }, { key: D, name: 'box', box: 'devbox', online: true }] }] };
  const facade = { mineRows: peerFacade.mineRows, remoteSessions: peerFacade.remoteSessions, remoteMachines: peerFacade.remoteMachines, projectRepoId: () => listed.projects[0].repoId, projectRepoIds: () => [], teamProjectRoots: () => (listed.projects[0].teams ?? []).map(slot => ({ team: slot, root: '/work/shop', name: 'shop' })) };
  const glue = remoteGlue({ facade, peerRead: () => status, peerCommand: async command => withHome(laptop.home, () => remoteCommand(viewCtx, command)), chatMessage: ({ title, text }) => `${title}\n${text}`, ink: text => text, colour: false, restMs: 1e9 });
  let n = 0;
  const needsYou = () => withHome(laptop.home, () => glue.rows(at + 1000 * ++n)).filter(row => row.id === started.id);
  const underDevbox = () => withHome(laptop.home, () => glue.sections(at + 1000 * ++n, '/work/shop')).filter(line => line.row?.id === started.id);
  assert.deepEqual(needsYou().map(row => row.label), ['WAITING YOU']);
  assert.equal(underDevbox().length, 1, 'under the devbox too');
  // Archived from here: done there, and gone from both lists here at once.
  const [row] = underDevbox();
  assert.equal((await withHome(laptop.home, () => glue.archive(row.row))).archived, true);
  withHome(devbox.home, () => assert.deepEqual(projectSnapshot(repository(project.root)).closed, ['1']));
  assert.deepEqual([needsYou(), underDevbox()], [[], []]);
  // The devbox lists its sessions again without it, and sends what it has: it stays out, though nothing it sends says it was archived.
  await refresh(); await refresh();
  assert.ok(!withHome(laptop.home, () => remoteMachines())[0].sessions.some(item => item.remoteId === started.id), 'that computer lists it no more');
  assert.deepEqual([needsYou(), underDevbox()], [[], []], 'not back with its state from before');
  assert.equal(withHome(laptop.home, () => remoteSessions().find(view => view.id === started.id)).archived, true, 'its chat here is marked archived');
  // Brought back there: listed again, and here again.
  assert.equal((await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteArchive', id: started.id, to: D, ref: row.row.ref, archived: false }))).archived, false);
  await refresh();
  assert.deepEqual(needsYou().map(value => value.label), ['WAITING YOU']);
  assert.equal(underDevbox().length, 1);
});

test('a session on a computer I marked as mine and archived from here stays kept here, marked archived, so it can be brought back from here', async t => {
  const { laptop, devbox, project, toHost, toViewer, hostCtx, viewCtx, viewer } = pair(t), D = devbox.identity.key;
  toViewer.remoteHello = { remote: 1, shared: 1, edit: 1 };
  withHome(laptop.home, () => markMyComputer(D, 'devbox'));
  const started = await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteStart', to: D, text: 'Which coupon wins?', permissions: 'ask' }));
  withHome(devbox.home, () => { const [request] = pendingRequests(project.root); chat(project.root, 1, { goal: 'Which coupon wins?', state: 'needs_input', origin: { kind: 'mine', mine: true, ...request.mine }, result: { outcome: 'needs_input', question: 'Which one?' } }); });
  let given = 0, at = Date.now();
  const refresh = async () => {
    at += 5000;
    withHome(devbox.home, () => { relist(); hostTick(hostCtx); });
    const pushes = toHost.sent.filter(([method]) => method === 'elu.remote.events');
    for (const [, params] of pushes.slice(given)) withHome(laptop.home, () => viewer['elu.remote.events'](params, toViewer));
    given = pushes.length;
    await withHome(laptop.home, () => viewTick(viewCtx, at));
    await withHome(laptop.home, () => listTick(viewCtx, at));
  };
  await refresh();
  const kept = () => withHome(laptop.home, () => remoteMachines())[0].sessions.find(row => row.remoteId === started.id);
  const ref = kept()?.ref; assert.ok(ref, 'listed');
  assert.equal((await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteArchive', id: started.id, to: D, ref, archived: true }))).archived, true);
  await refresh(); await refresh();
  assert.equal(kept()?.archived, true, 'kept here, marked archived, after that computer lists its sessions again');
  assert.equal((await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteArchive', id: started.id, to: D, ref, archived: false }))).archived, false);
  await refresh();
  assert.notEqual(kept()?.archived, true, 'back, and listed as open');
});

// A session started from here is renamed by the id both machines give it, once it has started there.
test('a session I started on my other computer is renamed there once it has started, and one not started yet says so', async t => {
  const { laptop, devbox, project, toViewer, viewCtx } = pair(t);
  toViewer.remoteHello = { remote: 1, shared: 1, edit: 1 };
  const started = await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteStart', to: devbox.identity.key, text: 'Make coupons upper case', permissions: 'ask' }));
  await assert.rejects(withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteRename', id: started.id, title: 'Coupons' })), /This session has not started yet\. Try again once it has\./);
  withHome(devbox.home, () => { liveTask(project.root, { id: '1', goal: 'Make coupons upper case' }); const [request] = pendingRequests(project.root); updateRequest(project.root, request.id, { state: 'running', taskId: '1' }); });
  assert.equal((await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteRename', id: started.id, title: 'Coupons' }))).title, 'Coupons');
  assert.equal(withHome(devbox.home, () => readTask(repository(project.root), '1')).title, 'Coupons');
  assert.equal(withHome(laptop.home, () => remoteSessions().find(row => row.id === started.id)).title, 'Coupons', 'its view here is named at once');
});

// A computer of mine on ELU 0.1.25 cannot rename or archive its sessions from here: one line
// names it and the version it needs, and nothing is sent. A teammate's computer refuses.
test('a computer on an ELU before 0.1.26 is named with the version it needs and sent nothing; one that shares no project is refused', async t => {
  const { laptop, devbox, project, toViewer, toHost, host, viewCtx } = pair(t);
  withHome(devbox.home, () => { chat(project.root, 1, { goal: 'Make coupons upper case' }); relist(); });
  await withHome(laptop.home, () => listTick(viewCtx));
  const item = withHome(laptop.home, () => remoteMachines()[0].sessions[0]), name = `@${devbox.identity.key.slice(0, 4)}`;
  assert.equal(withHome(laptop.home, () => remoteMachines()[0].edit), false, 'its hello does not say it can');
  const sent = [], answer = toViewer.request;
  toViewer.request = async (method, params) => { sent.push(method); return answer(method, params); };
  const command = extra => withHome(laptop.home, () => remoteCommand(viewCtx, { id: item.id, to: devbox.identity.key, ref: item.ref, ...extra }));
  await assert.rejects(command({ type: 'remoteRename', title: 'Coupons' }), { message: `${name} needs ELU 0.1.26 to rename its sessions.` });
  await assert.rejects(command({ type: 'remoteArchive', archived: true }), { message: `${name} needs ELU 0.1.26 to archive its sessions.` });
  await assert.rejects(command({ type: 'remoteArchive', archived: false }), { message: `${name} needs ELU 0.1.26 to unarchive its sessions.` });
  assert.deepEqual(sent, [], 'nothing was sent to it');
  // One whose hello says it can, but that has no such method, answers Method not found: the same line.
  toViewer.remoteHello = { remote: 1, shared: 1, edit: 1 };
  toViewer.request = async () => { const error = new Error('Method not found'); error.details = { rpc: { code: -32601 } }; throw error; };
  await assert.rejects(command({ type: 'remoteRename', title: 'Coupons' }), { message: `${name} needs ELU 0.1.26 to rename its sessions.` });
  // A computer that shares no project with that one is refused there in one line, and here before anything is sent.
  const kim = connection('e'.repeat(64));
  for (const method of ['elu.remote.rename', 'elu.remote.archive']) assert.throws(() => withHome(devbox.home, () => host[method]({ ref: item.ref, title: 'Mine now', archived: true }, kim)), { message: NOT_MINE }, method);
  withHome(devbox.home, () => assert.equal(readTask(repository(project.root), '1').title, undefined));
  await assert.rejects(withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteRename', to: 'e'.repeat(64), ref: item.ref, title: 'Mine now' })), { message: /^@\S+ shares no project with this computer\.$/ });
  void toHost;
});

// Nothing goes to Done by itself (lib/owner-check.mjs): a session on my other computer that ended
// waits there for my check, and I give it from here. Its list says which wait; the check shows the
// goal and objectives there; Done, a new goal and a copy are done there, by its own code, as mine.
test('a session on my other computer that waits for my check is checked from here: what it shows, then Done, a new goal and a copy, done there', async t => {
  const { laptop, devbox, project, toViewer, toHost, host, viewCtx } = pair(t);
  toViewer.remoteHello = { remote: 1, shared: 1, edit: 1, check: 1 };
  const repo = repository(project.root), TASK = { title: 'Uppercase coupons', description: 'Make normalize return upper case.', goal: 'Codes compare equal whatever their case.', objectives: ['normalize returns upper case', 'The coupon test passes'], priority: 'medium', severity: 'low' };
  withHome(devbox.home, () => {
    liveTask(project.root, { id: '1', goal: 'Make coupons upper case', state: 'ready' });
    proposeTask(repo, '1', TASK); approveTask(repo, '1'); reportProgress(repo, '1', { met: [1, 2], evidence: [[1, 'src/coupon.mjs returns value.toUpperCase()'], [2, 'npm test: 1 passed']] });
    chat(project.root, 2, { goal: 'Where is the export?' });
    chat(project.root, 3, { goal: 'Run the tests', state: 'running' });
    relist();
  });
  await withHome(laptop.home, () => listTick(viewCtx));
  const machine = () => withHome(laptop.home, () => remoteMachines()[0]), listed = title => machine().sessions.find(row => row.title === title);
  assert.equal(machine().check, true, 'its hello says it takes my check');
  assert.deepEqual(['Uppercase coupons', 'Where is the export?', 'Run the tests'].map(title => listed(title).check ?? false), [true, true, false]);
  const one = listed('Uppercase coupons'), two = listed('Where is the export?'), three = listed('Run the tests');
  const check = (item, extra = {}) => withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteCheck', to: devbox.identity.key, ref: item.ref, ...extra }));
  // What the check shows: the Task's goal and each objective with its mark and evidence; with no Task, the first message.
  // With them, the checklist of its work from the records there (lib/checklist.mjs).
  const CHECKLIST = [{ text: 'Edits committed', met: false, evidence: 'Not committed: src/coupon.mjs. /publish commits them.' }, { text: 'Checks passed', met: false, evidence: 'Not run since the last edit. /publish runs them first.' }, { text: 'Pushed', met: false, evidence: '/publish commits and pushes it.' }, { text: 'Pull request', met: false, evidence: '/publish opens a draft pull request.' }];
  assert.deepEqual(await check(one), { title: 'Uppercase coupons', ended: 'ready to publish', goal: TASK.goal, objectives: [{ text: TASK.objectives[0], met: true, evidence: 'src/coupon.mjs returns value.toUpperCase()' }, { text: TASK.objectives[1], met: true, evidence: 'npm test: 1 passed' }], checklist: CHECKLIST });
  assert.deepEqual(await check(two), { title: 'Where is the export?', ended: 'replied', first: 'Where is the export?', checklist: [{ text: 'Replied', met: true, evidence: 'Its reply is in the chat.' }] });
  // look: its Task as its header's Task shows it, at any time, one at work too: the goal (with no
  // Task, its first message), the objectives, the checklist, and whether it waits for my check.
  assert.deepEqual(await check(one, { look: true }), { title: 'Uppercase coupons', waits: true, goal: TASK.goal, objectives: [{ text: TASK.objectives[0], met: true, evidence: 'src/coupon.mjs returns value.toUpperCase()' }, { text: TASK.objectives[1], met: true, evidence: 'npm test: 1 passed' }], checklist: CHECKLIST });
  assert.deepEqual(await check(two, { look: true }), { title: 'Where is the export?', waits: true, goal: 'Where is the export?', objectives: null, checklist: [{ text: 'Replied', met: true, evidence: 'Its reply is in the chat.' }] });
  assert.deepEqual(await check(three, { look: true }), { title: 'Run the tests', waits: false, goal: 'Run the tests', objectives: null, checklist: [{ text: 'Working now', met: false, evidence: 'The model is working on it.' }] });
  // Only the owner's own computers answer a check there (needMine): the laptop is marked his on the devbox.
  withHome(devbox.home, () => markMyComputer(laptop.identity.key, 'laptop'));
  // Keep open, new goal: the Task takes it there, and its work goes on as my message.
  assert.deepEqual(await check(one, { answer: 'goal', text: 'Trim spaces too\nnormalize trims the code' }), { answer: 'goal', shown: 'Uppercase coupons' });
  withHome(devbox.home, () => {
    assert.deepEqual([currentTask(repo, '1').goal, currentTask(repo, '1').objectives], ['Trim spaces too', ['normalize trims the code']]);
    const [sent] = pendingRequests(project.root);
    assert.deepEqual([sent.goal, sent.continuationTaskId, sent.typed], ['Trim spaces too\nnormalize trims the code', '1', true]);
    updateRequest(project.root, sent.id, { state: 'done', taskId: '1' });
    assert.equal(sessionPlace(readBoard(repo), readTask(repo, '1')), 'needs');
  });
  // Its Task there shows the goal it has now, then the earlier goal as it was until I set the new one (goals).
  const replaced = withHome(devbox.home, () => currentTask(repo, '1').goals[0].at);
  assert.deepEqual((await check(one, { look: true })).goals, [{ goal: TASK.goal, objectives: [{ text: TASK.objectives[0], met: true, evidence: 'src/coupon.mjs returns value.toUpperCase()' }, { text: TASK.objectives[1], met: true, evidence: 'npm test: 1 passed' }], until: replaced }]);
  // At work there with its Task, it takes a new goal too, its turn not stopped: the answer says
  // so, with when its turn is told (takes), for the status line here.
  const before = withHome(devbox.home, () => { const was = readTask(repo, '1'); saveTask(repo, { ...was, state: 'running', activeRole: 'lead', activeInbox: true }); return was; });
  assert.deepEqual(await check(one, { answer: 'goal', text: 'Trim spaces too\nnormalize trims the code\nREADME says so' }), { answer: 'goal', shown: 'Uppercase coupons', working: true, takes: 'turn' });
  withHome(devbox.home, () => {
    assert.deepEqual([currentTask(repo, '1').objectives.length, currentTask(repo, '1').realign], [2, true]);
    for (const row of pendingRequests(project.root).filter(value => value.state === 'queued')) updateRequest(project.root, row.id, { state: 'done', taskId: '1' });
    saveTask(repo, before);
  });
  // Done: in Done there, with when.
  assert.deepEqual(await check(two, { answer: 'done' }), { answer: 'done', shown: 'Where is the export?' });
  withHome(devbox.home, () => { assert.equal(sessionPlace(readBoard(repo), readTask(repo, '2')), 'done'); assert.equal(typeof readBoard(repo).checked['2'], 'string'); });
  // Done, and a copy with a new goal: the copy starts there, on a branch where this one ended.
  assert.deepEqual(await check(one, { answer: 'copy', text: 'Show the code as typed' }), { answer: 'copy', shown: 'Uppercase coupons', branch: 'feat/task-1-next' });
  withHome(devbox.home, () => {
    assert.equal(sessionPlace(readBoard(repo), readTask(repo, '1')), 'done');
    const copy = pendingRequests(project.root).find(row => row.copied);
    assert.deepEqual([copy.goal, copy.place, copy.copied.goal, copy.copied.from.session], ['Show the code as typed', { kind: 'branch', branch: 'feat/task-1-next' }, 'Show the code as typed', '1']);
  });
  // One at work is not checked: refused before anything is shown, and its answer too.
  await assert.rejects(check(three), /"Run the tests" is working\. Check it when it stops\./);
  await assert.rejects(check(three, { answer: 'done' }), /"Run the tests" is working\. Check it when it stops\./);
  // A computer on an ELU before 0.1.26 is sent nothing; a teammate's computer is refused there.
  const sent = [], answer = toViewer.request; toViewer.request = async (method, params) => { sent.push(method); return answer(method, params); };
  toViewer.remoteHello = { remote: 1, shared: 1, edit: 1 };
  await assert.rejects(check(three), { message: `@${devbox.identity.key.slice(0, 4)} needs ELU 0.1.26 to check its sessions.` });
  assert.deepEqual(sent, []);
  assert.throws(() => withHome(devbox.home, () => host['elu.remote.check']({ ref: one.ref, answer: 'done' }, connection('e'.repeat(64)))), { message: NOT_MINE });
  void toHost;
});

// The ref of a session on a computer by its title. Archived sessions are listed to no other
// computer, so a clean-up (an ELU from before sends one) names them by the ref it kept.
const refHere = (home, root, title) => withHome(home, () => { const task = tasks(repository(root)).find(row => taskTitle(row) === title); return task ? `${projectKey(root)}:${task.id}` : undefined; });

// The lessons run there takes as long as the model does. What was checked before it is checked
// again after it, there: a session that came back meanwhile stays, and work on no remote that
// appeared meanwhile, which nobody was asked about, is kept.
test('a clean-up from my other computer leaves a session that came back while the lessons ran there, and keeps work on no remote that appeared meanwhile', async t => {
  const { laptop, devbox, project, toViewer, host, viewCtx } = pair(t);
  toViewer.remoteHello = { remote: 1, shared: 1, edit: 1, clean: 1 };
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'elu-code-clean-'))), hold = path.join(parent, 'hold'); t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const fake = fakeClis(parent, { mode: 'answer', learned: { add: ['Use pnpm, not npm.'], remove: [] }, hold });
  const names = ['PATH', 'XDG_DATA_HOME', 'CLAUDE_CONFIG_DIR'], previous = Object.fromEntries(names.map(name => [name, process.env[name]]));
  t.after(() => { for (const name of names) { if (previous[name] === undefined) delete process.env[name]; else process.env[name] = previous[name]; } });
  for (const name of names) process.env[name] = fake.env[name];
  // Both hold nothing on no remote: their work is committed and on another branch there too.
  const repo = withHome(devbox.home, () => {
    const made = repository(project.root);
    for (const [id, goal] of [['1', 'Trim coupon codes'], ['2', 'Round totals']]) {
      liveTask(project.root, { id, goal, state: 'stopped' }); const folder = path.join(made.worktrees, id);
      git(folder, ['add', '.']); git(folder, ['commit', '-qm', goal]); git(project.root, ['branch', `kept-${id}`, `feat/task-${id}`]);
      closeSession(made, id);
    }
    relist(); return made;
  });
  await withHome(laptop.home, () => listTick(viewCtx));
  const refOf = title => refHere(devbox.home, project.root, title);
  const refs = [refOf('Trim coupon codes'), refOf('Round totals')];
  fs.writeFileSync(hold, '');
  const running = withHome(devbox.home, () => host['elu.remote.delete']({ refs, learn: true }, connection(laptop.identity.key))); running.catch(() => {});
  const started = Date.now();
  while (!(fs.existsSync(path.join(parent, 'inputs.jsonl')) && fs.readFileSync(path.join(parent, 'inputs.jsonl'), 'utf8').includes('about to delete'))) { assert.ok(Date.now() - started < 30000, 'the lessons run started'); await pause(25); }
  // Meanwhile 1 comes back with a message, and its turn commits on its branch; 2 stays archived,
  // and a file is added in its folder by hand.
  const folder1 = path.join(repo.worktrees, '1'), folder2 = path.join(repo.worktrees, '2');
  withHome(devbox.home, () => {
    const one = readTask(repo, '1'); saveTask(repo, { ...one, state: 'ready', runs: [...one.runs, { at: new Date(Date.now() + 1000).toISOString(), role: 'lead' }] });
    fs.writeFileSync(path.join(folder1, 'later.txt'), 'later\n'); git(folder1, ['add', '.']); git(folder1, ['commit', '-qm', 'Later']);
    fs.writeFileSync(path.join(folder2, 'notes.txt'), 'by hand\n');
  });
  fs.rmSync(hold, { force: true });
  const done = await running;
  assert.deepEqual(done.lines, ['Saved to memory: Use pnpm, not npm.']);
  assert.deepEqual(done.deleted.map(row => [row.shown, row.kept?.branch ?? null]), [['Round totals', 'feat/task-2']]);
  assert.deepEqual(done.failed, ['"Trim coupon codes": It is no longer archived.']);
  withHome(devbox.home, () => {
    assert.equal(fs.existsSync(taskDir(repo, '1')), true); assert.equal(fs.readFileSync(path.join(folder1, 'later.txt'), 'utf8'), 'later\n');
    assert.equal(fs.existsSync(taskDir(repo, '2')), false); assert.equal(fs.readFileSync(path.join(folder2, 'notes.txt'), 'utf8'), 'by hand\n');
    assert.match(git(project.root, ['branch', '--list', 'feat/task-*']), /feat\/task-1[\s\S]*feat\/task-2/);
  });
});

// The work on no remote the owner was told of goes with the delete (seen). A session that holds
// more there by the time the delete arrives is not deleted, and says so: he is asked again. A
// viewer from before that sends no count is answered as before, by the work as it is then.
test('a clean-up from my other computer leaves a session that holds more work on no remote than the owner was told of, and says so', async t => {
  const { laptop, devbox, project, toViewer, host, viewCtx } = pair(t);
  toViewer.remoteHello = { remote: 1, shared: 1, edit: 1, clean: 1 };
  // Neither holds anything on no remote: their work is committed and on another branch there too.
  const repo = withHome(devbox.home, () => {
    const made = repository(project.root);
    for (const [id, goal] of [['1', 'Trim coupon codes'], ['2', 'Round totals']]) {
      liveTask(project.root, { id, goal, state: 'stopped' }); const folder = path.join(made.worktrees, id);
      git(folder, ['add', '.']); git(folder, ['commit', '-qm', goal]); git(project.root, ['branch', `kept-${id}`, `feat/task-${id}`]);
      closeSession(made, id);
    }
    relist(); return made;
  });
  await withHome(laptop.home, () => listTick(viewCtx));
  const refOf = title => refHere(devbox.home, project.root, title), refs = [refOf('Trim coupon codes'), refOf('Round totals')];
  const clean = extra => withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteClean', to: devbox.identity.key, refs, ...extra }));
  const told = (await clean({ check: true })).sessions;
  assert.deepEqual(told.map(row => [row.shown, row.commits, row.edits]), [['Trim coupon codes', 0, 0], ['Round totals', 0, 0]]);
  // Before the owner answered, a commit landed on the first one's branch there.
  const folder1 = path.join(repo.worktrees, '1');
  withHome(devbox.home, () => { fs.writeFileSync(path.join(folder1, 'later.txt'), 'later\n'); git(folder1, ['add', '.']); git(folder1, ['commit', '-qm', 'Later']); });
  const sent = [], answer = toViewer.request;
  toViewer.request = async (method, params) => { sent.push([method, params]); return answer(method, params); };
  const done = await clean({ seen: told });
  assert.deepEqual(sent.map(([method, params]) => [method, params.seen]), [['elu.remote.delete', told.map(({ ref, commits, edits }) => ({ ref, commits, edits }))]], 'what he was told went with it');
  assert.deepEqual(done.deleted.map(row => row.shown), ['Round totals']);
  assert.deepEqual(done.failed, ['"Trim coupon codes": It now has 1 commit not pushed. Clean it up again to be asked about it.']);
  withHome(devbox.home, () => {
    assert.equal(fs.existsSync(taskDir(repo, '1')), true); assert.equal(fs.readFileSync(path.join(folder1, 'later.txt'), 'utf8'), 'later\n');
    assert.equal(fs.existsSync(taskDir(repo, '2')), false);
  });
  // Asked again, he is told of it.
  assert.deepEqual((await clean({ refs: [refs[0]], check: true })).sessions.map(row => [row.shown, row.commits, row.edits]), [['Trim coupon codes', 1, 0]]);
  // A viewer from before sends no count: the work there as it is when the delete arrives counts, as before.
  const before = await withHome(devbox.home, () => host['elu.remote.delete']({ refs: [refs[0]] }, connection(laptop.identity.key)));
  assert.deepEqual([before.deleted.map(row => row.shown), before.failed], [['Trim coupon codes'], []]);
  withHome(devbox.home, () => assert.equal(fs.existsSync(taskDir(repo, '1')), false));
});

test('a session deleted here while my other computer follows it is said gone there, and no look at it fails', async t => {
  const { laptop, devbox, project, toHost, hostCtx, viewCtx } = pair(t);
  withHome(devbox.home, () => { chat(project.root, 1, { goal: 'Make coupons upper case', messages: [{ at: new Date().toISOString(), text: 'Make coupons upper case' }] }); relist(); });
  await withHome(laptop.home, () => listTick(viewCtx));
  const item = withHome(laptop.home, () => remoteMachines()[0].sessions[0]);
  await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteWatch', to: devbox.identity.key, ref: item.ref }));
  withHome(devbox.home, () => hostTick(hostCtx));
  // Deleted here, by x or elu sessions delete, not from that computer.
  const logged = []; hostCtx.log = line => logged.push(line);
  withHome(devbox.home, () => { const repo = repository(project.root); closeSession(repo, '1'); deleteSession(repo, '1'); hostTick(hostCtx, Date.now() + 1); hostTick(hostCtx, Date.now() + 2); });
  assert.deepEqual(logged, [], 'no look at it fails');
  const states = toHost.sent.filter(([method]) => method === 'elu.remote.events').flatMap(([, params]) => params.items.flatMap(row => row.events)).filter(event => event.type === 'state');
  assert.deepEqual([states.at(-1).state, states.at(-1).error], ['gone', 'The session was deleted on that computer.']);
  assert.equal(states.filter(event => event.state === 'gone').length, 1, 'said once');
});

test('a watch its computer let go is made again: a reply still reaches the session, and a listing it never sent catches the view up', async t => {
  const { laptop, devbox, project, hostCtx, viewCtx } = pair(t);
  withHome(devbox.home, () => { chat(project.root, 1, { goal: 'Make coupons upper case', messages: [{ at: new Date().toISOString(), text: 'Make coupons upper case' }] }); relist(); });
  await withHome(laptop.home, () => listTick(viewCtx));
  const item = withHome(laptop.home, () => remoteMachines()[0].sessions[0]);
  await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteWatch', to: devbox.identity.key, ref: item.ref }));
  withHome(devbox.home, () => hostTick(hostCtx));
  await withHome(laptop.home, () => viewTick(viewCtx));
  // A week with nothing new: the devbox lets the watch go.
  withHome(devbox.home, () => hostTick(hostCtx, Date.now() + 8 * 86400000));
  assert.throws(() => withHome(devbox.home, () => hostMethods(hostCtx)['elu.remote.since']({ id: item.id, after: 0 }, connection(laptop.identity.key))), /That session is not on this computer\./);
  // A reply from here watches it again and goes through.
  assert.deepEqual(await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteSend', id: item.id, text: 'And the tests' })), { id: item.id });
  assert.equal(withHome(devbox.home, () => pendingRequests(project.root)).at(-1).goal, 'And the tests');
  // A view whose listing shows a change it never sent is kept, and catches up.
  withHome(laptop.home, () => {
    const file = path.join(process.env.XDG_CONFIG_HOME, 'elu-code', 'peer', 'remote', 'view', `${item.id}.json`), hour = new Date(Date.now() - 3600000).toISOString();
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), behind: false, lastAt: hour, watchedAt: hour }));
  });
  withHome(devbox.home, () => { chat(project.root, 1, { goal: 'Make coupons upper case', messages: [{ at: new Date(Date.now() + 1000).toISOString(), text: 'Typed there later' }] }); relist(); });
  await withHome(laptop.home, () => listTick(viewCtx, Date.now() + 3001));
  const seen = () => withHome(laptop.home, () => remoteSessions().find(row => row.id === item.id));
  assert.equal(seen()?.behind, true, 'kept, to catch up');
  withHome(devbox.home, () => hostTick(hostCtx, Date.now() + 1));
  await withHome(laptop.home, () => viewTick(viewCtx));
  assert.ok(seen().entries.some(entry => entry.text === 'Typed there later')); assert.equal(seen().behind, false); assert.equal(seen().ref, item.ref);
});

test('a watched session whose events did not all arrive here keeps its view: the listing that shows more catches it up, a watch its computer let go is made again in place, and only a session gone there loses it', async t => {
  const { laptop, devbox, project, toHost, hostCtx, viewCtx, viewer } = pair(t), start = Date.now(), minute = 60000, day = 86400000;
  const said = (text, at) => ({ at: new Date(at).toISOString(), text });
  const typed = [said('Roll the release', start)];
  const there = (text, at) => { typed.push(said(text, at)); withHome(devbox.home, () => { chat(project.root, 1, { goal: 'Roll the release', state: 'needs_input', messages: typed }); relist(); }); };
  withHome(devbox.home, () => { chat(project.root, 1, { goal: 'Roll the release', state: 'needs_input', messages: typed }); relist(); });
  await withHome(laptop.home, () => listTick(viewCtx));
  const item = withHome(laptop.home, () => remoteMachines()[0].sessions[0]);
  await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteWatch', to: devbox.identity.key, ref: item.ref }));
  withHome(devbox.home, () => hostTick(hostCtx));
  withHome(laptop.home, () => viewer['elu.remote.events'](toHost.sent.filter(([method]) => method === 'elu.remote.events').at(-1)[1], connection(devbox.identity.key)));
  await withHome(laptop.home, () => viewTick(viewCtx));
  const file = withHome(laptop.home, () => path.join(process.env.XDG_CONFIG_HOME, 'elu-code', 'peer', 'remote', 'view', `${item.id}.json`));
  const seen = () => withHome(laptop.home, () => remoteSessions().find(row => row.id === item.id));
  assert.deepEqual(seen().entries.map(entry => entry.text), ['Roll the release']);
  // Five minutes on, something is typed there. The devbox sends its events, which never arrive here.
  there('Typed there later', start + 5 * minute);
  withHome(devbox.home, () => hostTick(hostCtx, start + 5 * minute));
  // The next listing shows that change. The devbox still keeps the watch: the view here stays, and catches up.
  await withHome(laptop.home, () => listTick(viewCtx, start + 5 * minute + 3001));
  assert.ok(fs.existsSync(file), 'the view here is kept');
  assert.equal(seen().behind, true);
  await withHome(laptop.home, () => viewTick(viewCtx));
  assert.deepEqual(seen().entries.map(entry => entry.text), ['Roll the release', 'Typed there later']);
  assert.equal(seen().behind, false); assert.equal(seen().ref, item.ref);
  // A listing that says the same again asks for nothing more.
  await withHome(laptop.home, () => listTick(viewCtx, start + 5 * minute + 6002));
  assert.equal(seen().behind, false);
  // A week with nothing new: the devbox lets the watch go. Then something is typed there again.
  withHome(devbox.home, () => hostTick(hostCtx, start + 8 * day));
  assert.throws(() => withHome(devbox.home, () => hostMethods(hostCtx)['elu.remote.since']({ id: item.id, after: 0 }, connection(laptop.identity.key))), /That session is not on this computer\./);
  there('Typed there a week later', start + 8 * day);
  await withHome(laptop.home, () => listTick(viewCtx, start + 8 * day + 3001));
  assert.ok(fs.existsSync(file)); assert.equal(seen().behind, true);
  // Catching up finds the watch gone: it is made again under the same id, and the view starts over in place, never removed.
  await withHome(laptop.home, () => viewTick(viewCtx));
  assert.ok(fs.existsSync(file), 'the view here is kept');
  assert.equal(seen().ref, item.ref); assert.equal(seen().title, 'Roll the release'); assert.equal(seen().behind, true);
  withHome(devbox.home, () => hostTick(hostCtx));
  await withHome(laptop.home, () => viewTick(viewCtx));
  assert.deepEqual(seen().entries.map(entry => entry.text), ['Roll the release', 'Typed there later', 'Typed there a week later']);
  assert.equal(seen().behind, false);
  // A message from here still goes there, to the same session.
  assert.deepEqual(await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteSend', id: item.id, text: 'Ship it' })), { id: item.id });
  assert.equal(withHome(devbox.home, () => pendingRequests(project.root)).at(-1).goal, 'Ship it');
  // The session is gone there: its project there is gone, and the watch too. Only then does the view here go.
  withHome(devbox.home, () => { hostTick(hostCtx, Date.now() + 8 * day); fs.rmSync(path.join(repository(project.root).state, 'tasks', '1'), { recursive: true, force: true }); relist(); });
  await assert.rejects(withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteSend', id: item.id, text: 'Still there?' })), /not on this computer/);
  assert.ok(!fs.existsSync(file), 'a session gone there loses its view here');
});

test('a watched session quiet for a while keeps its view here when something new happens there and the listing shows it before its events come', async t => {
  const { laptop, devbox, project, toHost, hostCtx, viewCtx, viewer } = pair(t), start = Date.now(), minute = 60000;
  const typed = [{ at: new Date(start).toISOString(), text: 'Roll the release' }];
  const save = () => withHome(devbox.home, () => { chat(project.root, 1, { goal: 'Roll the release', state: 'needs_input', messages: typed }); relist(); });
  const deliver = () => withHome(laptop.home, () => viewer['elu.remote.events'](toHost.sent.filter(([method]) => method === 'elu.remote.events').at(-1)[1], connection(devbox.identity.key)));
  save();
  await withHome(laptop.home, () => listTick(viewCtx, start));
  const item = withHome(laptop.home, () => remoteMachines()[0].sessions[0]);
  await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteWatch', to: devbox.identity.key, ref: item.ref }));
  withHome(devbox.home, () => hostTick(hostCtx, start)); deliver();
  await withHome(laptop.home, () => viewTick(viewCtx));
  const file = withHome(laptop.home, () => path.join(process.env.XDG_CONFIG_HOME, 'elu-code', 'peer', 'remote', 'view', `${item.id}.json`));
  const seen = () => withHome(laptop.home, () => remoteSessions().find(row => row.id === item.id));
  assert.deepEqual(seen().entries.map(entry => entry.text), ['Roll the release']);
  // Quiet for 15 minutes: the devbox looks at it every 30 s. It looks now, and a few seconds later something is typed there.
  const quiet = start + 15 * minute;
  withHome(devbox.home, () => hostTick(hostCtx, quiet));
  typed.push({ at: new Date(quiet + 5000).toISOString(), text: 'Typed there later' }); save();
  // The listing shows that change before the devbox looks again and sends its events: the view here is kept.
  await withHome(laptop.home, () => listTick(viewCtx, quiet + 6000));
  assert.ok(fs.existsSync(file), 'the view here is kept while the devbox keeps the watch');
  await withHome(laptop.home, () => viewTick(viewCtx));
  assert.ok(fs.existsSync(file));
  // The devbox looks again and sends the events: the same view shows them, with its place there.
  withHome(devbox.home, () => hostTick(hostCtx, quiet + 31000)); deliver();
  await withHome(laptop.home, () => viewTick(viewCtx));
  assert.deepEqual(seen().entries.map(entry => entry.text), ['Roll the release', 'Typed there later']);
  assert.equal(seen().ref, item.ref); assert.equal(seen().title, 'Roll the release'); assert.ok(!seen().handoff);
  assert.equal(seen().createdAt, item.createdAt, 'the same view, not one made again');
});

test('a watch whose view here went while its computer still sends its events keeps its listed place, and a view saved without one takes it at the next list', async t => {
  const { laptop, devbox, project, toHost, hostCtx, viewCtx, viewer } = pair(t);
  withHome(devbox.home, () => { chat(project.root, 1, { goal: 'Roll the release', state: 'running', messages: [{ at: new Date().toISOString(), text: 'Roll the release' }] }); relist(); });
  await withHome(laptop.home, () => listTick(viewCtx));
  const item = withHome(laptop.home, () => remoteMachines()[0].sessions[0]);
  await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteWatch', to: devbox.identity.key, ref: item.ref }));
  const viewPath = () => path.join(process.env.XDG_CONFIG_HOME, 'elu-code', 'peer', 'remote', 'view', `${item.id}.json`);
  // The view here goes; the devbox keeps the watch and sends its events on.
  withHome(laptop.home, () => fs.rmSync(viewPath()));
  withHome(devbox.home, () => hostTick(hostCtx));
  withHome(laptop.home, () => viewer['elu.remote.events'](toHost.sent.filter(([method]) => method === 'elu.remote.events').at(-1)[1], connection(devbox.identity.key)));
  const seen = () => withHome(laptop.home, () => remoteSessions().filter(row => row.id === item.id));
  assert.equal(seen().length, 1);
  assert.equal(seen()[0].ref, item.ref, 'the place its computer listed');
  assert.equal(seen()[0].handoff, undefined, 'not taken for a handoff');
  assert.equal(seen()[0].title, 'Roll the release');
  // A view an earlier build saved with no place takes the listed one at the next list.
  withHome(laptop.home, () => { const row = JSON.parse(fs.readFileSync(viewPath(), 'utf8')); delete row.ref; fs.writeFileSync(viewPath(), JSON.stringify({ ...row, project: null, handoff: true, title: 'Your handoff' })); });
  await withHome(laptop.home, () => listTick(viewCtx, Date.now() + 3001));
  assert.equal(seen()[0].ref, item.ref); assert.equal(seen()[0].handoff, undefined); assert.equal(seen()[0].project, withHome(laptop.home, () => remoteMachines()[0].projects.find(row => row.id === item.project).name));
  // An id no listing has, such as a session handed off there, is not followed from here.
  const handoff = crypto.randomUUID();
  withHome(laptop.home, () => viewer['elu.remote.events']({ items: [{ id: handoff, events: [] }] }, connection(devbox.identity.key)));
  await withHome(laptop.home, () => listTick(viewCtx, Date.now() + 6002));
  assert.equal(withHome(laptop.home, () => remoteSessions().find(row => row.id === handoff)), undefined);
});

// The number /slots sets holds back only what starts by itself, on the computer the session
// runs on. What the owner types on his other computer is his typed message there: it comes
// from a computer that is his on both sides, and says that he typed it.
test('what another computer sends to a session of the shared project waits for a free slot there, typed there by hand or not, as a teammate\'s does; a computer on no team with it is refused', async t => {
  const { laptop, devbox, project, host, hostCtx, viewCtx, toHost, viewer } = pair(t), at = new Date().toISOString();
  const SLOT = 'Waiting for a free slot: 1 of 1 session is running. /slots changes it.', commands = [];
  // The app here, as its message box sends: every command goes to the daemon of this computer.
  const glue = remoteGlue({ facade: { mineRows: () => [], remoteSessions: () => [] }, peerRead: () => null, peerCommand: async command => { commands.push(command); return command.model ? { model: 'Sonnet', sent: true } : withHome(laptop.home, () => remoteCommand(viewCtx, command)); }, chatMessage: ({ title, text }) => `${title}\n${text}`, ink: text => text, colour: false });
  // The devbox runs one session at once (/slots 1), and another session of the project has the slot.
  const started = [], conductor = withHome(devbox.home, () => {
    chat(project.root, 1, { goal: 'Make coupons upper case', state: 'answered', messages: [{ at, text: 'Make coupons upper case' }, { at, from: 'Lead', text: 'Done: codes are upper case now.' }] });
    chat(project.root, 2, { goal: 'Fix the cart total', state: 'running' });
    saveConductorSettings({ maxAgents: 1 }); relist();
    const conductor = new Conductor(); conductor.runs.set('run-2', { root: project.root, taskId: '2', requestId: 'request-2' });
    conductor.launch = (repo, row) => started.push(row.goal); return conductor;
  });
  await withHome(laptop.home, () => listTick(viewCtx));
  const item = withHome(laptop.home, () => remoteMachines())[0].sessions.find(row => row.title === 'Make coupons upper case');
  await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteWatch', to: devbox.identity.key, ref: item.ref }));
  withHome(devbox.home, () => hostTick(hostCtx, Date.now() + 1)); withHome(laptop.home, () => viewer['elu.remote.events'](toHost.sent.filter(([method]) => method === 'elu.remote.events').at(-1)[1], connection(devbox.identity.key)));
  const row = () => remoteRow(withHome(laptop.home, () => remoteSessions().find(value => value.id === item.id)), 'devbox');
  const saved = goal => withHome(devbox.home, () => pendingRequests(project.root).find(value => value.goal === goal));
  const pass = () => { started.length = 0; withHome(devbox.home, () => conductor.dispatch()); return [...started]; };
  // A session here sends it a message with its tool: nobody typed that, so it waits for the slot.
  await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteSend', id: item.id, text: 'A note from another session' }));
  assert.equal(saved('A note from another session').typed, undefined);
  assert.deepEqual(pass(), []);
  assert.deepEqual([saved('A note from another session').state, saved('A note from another session').reason], ['queued', SLOT]);
  // Typed in the app here: the app says so (typed), and the computer there takes it as any
  // computer's message, whoever owns this one: it waits for the slot, as above.
  assert.match(await glue.send(row(), 'And the tests'), /^Sent to .* on @devbox\.$/);
  assert.deepEqual(commands.map(command => [command.type, command.text, command.typed]), [['remoteSend', 'And the tests', true]]);
  assert.equal(saved('And the tests').typed, undefined);
  assert.deepEqual(pass(), []);
  assert.equal(saved('And the tests').state, 'queued');
  // /model NAME message, typed here, says so too (the host's own test covers what it does there).
  await glue.send(row(), 'sonnet use the short form', { model: true });
  assert.deepEqual([commands.at(-1).type, commands.at(-1).model, commands.at(-1).typed], ['remoteSend', true, true]);
  // A new session started from here waits for a slot there as well.
  await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteStart', to: devbox.identity.key, text: 'Tidy the login form', permissions: 'ask', place: null, model: null, bots: [] }));
  assert.ok(!pass().includes('Tidy the login form'));
  assert.equal(saved('Tidy the login form').state, 'queued');
  // A computer on no team with this one is not heard at all, whatever it says.
  assert.throws(() => withHome(devbox.home, () => host['elu.remote.send']({ id: item.id, text: 'Typed, says a teammate', typed: true }, connection('e'.repeat(64)))), { message: NOT_MINE });
  assert.equal(saved('Typed, says a teammate'), undefined);
  // And a teammate's message that reaches the project as theirs is never typed: it waits for the slot.
  withHome(devbox.home, () => enqueue(project.root, 'Answer the question from @kim shown in the peer data block.', { priority: 1, readOnly: true, origin: { kind: 'ask', peer: 'e'.repeat(64), name: 'kim', a2aTaskId: 'task-1', threadId: 'thread-1', hop: 1 }, context: 'Where are coupon codes normalized?' }));
  assert.ok(!pass().includes('Answer the question from @kim shown in the peer data block.'));
  assert.deepEqual(saved('Answer the question from @kim shown in the peer data block.').waits, { on: 'slot', running: 1, limit: 1 });
});

test('the Task block of a session in Done on my other computer says how it ended there, with no ETA, until a message starts its next turn', async t => {
  const { laptop, devbox, project, toHost, hostCtx, viewCtx, viewer } = pair(t), at = new Date(Date.now() - 6 * 3600000).toISOString();
  const glue = remoteGlue({ facade: { mineRows: () => [], remoteSessions: () => [] }, peerRead: () => null, peerCommand: async () => ({}), chatMessage: ({ title, text }) => `${title}\n${text}`, ink: text => text, colour: false });
  // A schedule's run there answered six hours ago. Its Task, half an hour of work, is not done:
  // a conversation that answered waits for the owner's check on that computer's board, and is
  // in Done once he checked it.
  withHome(devbox.home, () => {
    const repo = chat(project.root, 1, { goal: 'Check the dependencies', state: 'answered', messages: [{ at, text: 'Check the dependencies' }, { at, from: 'Lead', text: 'Two packages are behind.' }] });
    proposeTask(repo, '1', { title: 'Nightly dependency check', description: 'Look for outdated packages.', goal: 'Every package is current.', objectives: ['List outdated packages', 'Open one update'], priority: 'high', severity: 'medium', estimateMinutes: 30 }, { startedBy: 'schedule' });
    const file = planFile(repo, '1'), value = JSON.parse(fs.readFileSync(file, 'utf8')); for (const row of value.tasks) row.proposedAt = row.approvedAt = at; fs.writeFileSync(file, JSON.stringify(value));
    relist();
  });
  await withHome(laptop.home, () => listTick(viewCtx));
  const item = withHome(laptop.home, () => remoteMachines())[0].sessions.find(row => row.title === 'Nightly dependency check');
  await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteWatch', to: devbox.identity.key, ref: item.ref }));
  let ticks = 0;
  const push = () => { withHome(devbox.home, () => hostTick(hostCtx, Date.now() + ++ticks)); withHome(laptop.home, () => viewer['elu.remote.events'](toHost.sent.filter(([method]) => method === 'elu.remote.events').at(-1)[1], connection(devbox.identity.key))); };
  const seen = id => withHome(laptop.home, () => remoteSessions().find(row => row.id === id)), shown = id => glue.view(remoteRow(seen(id), 'devbox'), 200).replace(/\{\/?bold\}/g, '');
  push(); await withHome(laptop.home, () => viewTick(viewCtx));
  assert.equal(seen(item.id).ended, 'replied · check it');
  assert.match(shown(item.id), /Task · replied · check it\nNightly dependency check\nhigh priority · medium severity · started by schedule\nGoal: Every package is current\.\n/);
  assert.doesNotMatch(shown(item.id), /ETA |overdue|approved · |no subtasks yet/);
  // He checked it there: in Done, it says how it ended.
  withHome(devbox.home, () => { const repo = repository(project.root); approveDone(repo, readTask(repo, '1')); });
  push();
  assert.equal(seen(item.id).ended, 'replied');
  assert.match(shown(item.id), /Task · replied\nNightly dependency check\n/);
  // A message to it waits there to start its next turn: its Task reads as work again.
  withHome(devbox.home, () => enqueue(project.root, 'Open the update', { continuationTaskId: '1' }));
  push();
  assert.equal(seen(item.id).ended, undefined);
  assert.match(shown(item.id), /Task · approved · no subtasks yet\nNightly dependency check\n.*\nETA .* · overdue by 5 h 30 min\n/);
  // What a computer sends is read field by field: how it ended is a short text, or nothing.
  withHome(laptop.home, () => viewer['elu.remote.events']({ items: [{ id: item.id, events: [{ seq: seen(item.id).seq + 1, type: 'state', state: 'answered', ended: { word: 'answered' } }] }] }, connection(devbox.identity.key)));
  assert.equal(seen(item.id).ended, undefined);
});

// A session on my other computer runs in Ask for approval, and its turn ended on an approval
// nobody answered, on a never-list command and on what only Full access allows. Opened here, its
// chat says each Blocked line that computer's own window says, under the reply: what it asks to
// do there names that computer, and a reply from here goes there as it is.
test("the Blocked lines of a session on my other computer show here as its own window shows them, and what is done there says so", async t => {
  const { laptop, devbox, project, toHost, hostCtx, viewCtx, viewer } = pair(t), at = new Date().toISOString();
  const glue = remoteGlue({ facade: { mineRows: () => [], remoteSessions: () => [] }, peerRead: () => null, peerCommand: async () => ({}), chatMessage: ({ title, text }) => `${title}\n${text}`, ink: text => text, colour: false });
  withHome(devbox.home, () => {
    const repo = chat(project.root, 1, { goal: 'Ship the fix', state: 'needs_input', permissions: 'ask', messages: [{ at, text: 'Ship the fix' }] }), log = path.join(taskDir(repo, '1'), 'lead-1.jsonl');
    fs.writeFileSync(log, `${JSON.stringify({ type: 'result', structured_output: { summary: 'I stopped here.' } })}\n`);
    saveTask(repo, { ...readTask(repo, '1'), approvals: [{ id: 'launch-1-toolu_e', tool: 'Edit', summary: 'Edit: /srv/shared/app.ts', decision: 'timeout', wait: 1200, at, role: 'lead', session: 'launch-1' }],
      runs: [{ role: 'lead', vendor: 'claude', session: 'resumed-1', launch: 'launch-1', at, logFile: log, permissions: 'ask', denials: [
        { tool: 'Edit', tool_use_id: 'toolu_e', input: { file_path: '/srv/shared/app.ts' } }, { tool: 'Bash', input: { command: 'git push origin main' } }, { tool: 'Bash', input: { command: 'npm install' } }] }] });
    relist();
  });
  await withHome(laptop.home, () => listTick(viewCtx));
  const item = withHome(laptop.home, () => remoteMachines())[0].sessions.find(row => row.title === 'Ship the fix');
  await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteWatch', to: devbox.identity.key, ref: item.ref }));
  let ticks = 0;
  const push = () => { withHome(devbox.home, () => hostTick(hostCtx, Date.now() + ++ticks)); withHome(laptop.home, () => viewer['elu.remote.events'](toHost.sent.filter(([method]) => method === 'elu.remote.events').at(-1)[1], connection(devbox.identity.key))); };
  const seen = id => withHome(laptop.home, () => remoteSessions().find(row => row.id === id)), shown = id => glue.view(remoteRow(seen(id), 'devbox'), 200).replace(/\{\/?bold\}/g, '');
  push();
  const lines = ['Stopped: Edit /srv/shared/app.ts. No answer in 20 minutes; reply to try again.', 'Blocked: git push is not allowed outside Full access (git push origin main). Run it yourself.', 'Blocked: Run npm install. Needs Full access: /permissions full continues it.'];
  assert.deepEqual(seen(item.id).blocked, [{ text: lines[0] }, { text: lines[1], there: 'Run it yourself' }, { text: lines[2], there: '/permissions full' }]);
  // Under the reply, as that computer's window has them: a reply from here tries again there; the rest is done there.
  assert.match(shown(item.id), /I stopped here\.\n\nStopped: Edit \/srv\/shared\/app\.ts\. No answer in 20 minutes; reply to try again\.\nBlocked: git push is not allowed outside Full access \(git push origin main\)\. Run it yourself on @devbox\.\nBlocked: Run npm install\. Needs Full access: \/permissions full on @devbox continues it\./);
  // A message from here started its next turn there: the lines go with the turn that had them.
  withHome(devbox.home, () => { const repo = repository(project.root); saveTask(repo, { ...readTask(repo, '1'), state: 'running', activeRole: 'lead' }); });
  push();
  assert.equal(seen(item.id).blocked, undefined, 'while it works, as there');
  withHome(devbox.home, () => { const repo = repository(project.root); saveTask(repo, { ...readTask(repo, '1'), state: 'answered', activeRole: null, runs: [...readTask(repo, '1').runs, { role: 'lead', vendor: 'claude', session: 'resumed-2', at, logFile: readTask(repo, '1').runs[0].logFile, permissions: 'ask', denials: [] }] }); });
  push();
  assert.equal(seen(item.id).blocked, undefined); assert.doesNotMatch(shown(item.id), /Blocked:|Stopped:/);
  // A refused command that holds the words of what to do there: where it is done goes after those
  // words at the end of the line, never inside the command it quotes.
  withHome(devbox.home, () => { const repo = repository(project.root); saveTask(repo, { ...readTask(repo, '1'), state: 'needs_input', runs: [...readTask(repo, '1').runs, { role: 'lead', vendor: 'claude', session: 'resumed-3', at, logFile: readTask(repo, '1').runs[0].logFile, permissions: 'ask', denials: [{ tool: 'Bash', input: { command: 'echo Run it yourself; git push origin main' } }] }] }); });
  push();
  assert.match(shown(item.id), /\(part of: echo Run it yourself; git push origin main\)\. Run it yourself on @devbox\./);
  // What a computer sends is read field by field: a line is text, and what is done there is part of it.
  withHome(laptop.home, () => viewer['elu.remote.events']({ items: [{ id: item.id, events: [{ seq: seen(item.id).seq + 1, type: 'state', state: 'needs_input', blocked: [{ text: 'Blocked: Run ls. Needs Full access: /permissions full continues it.', there: 'rm -rf /' }, 'Blocked: a string', { text: { word: 'x' } }] }] }] }, connection(devbox.identity.key)));
  assert.deepEqual(seen(item.id).blocked, [{ text: 'Blocked: Run ls. Needs Full access: /permissions full continues it.' }]);
});

test('a message that has not started on my other computer says here what it waits for, in the sentence its own chat shows', async t => {
  const { laptop, devbox, project, toHost, hostCtx, viewCtx, viewer } = pair(t), at = new Date().toISOString();
  // Said here with the computer whose /slots changes it.
  const SLOT = 'Waiting for a free slot: 1 of 1 session is running. /slots changes it.', THERE = 'Waiting for a free slot: 1 of 1 session is running. /slots on @devbox changes it.';
  const glue = remoteGlue({ facade: { mineRows: () => [], remoteSessions: () => [] }, peerRead: () => null, peerCommand: async () => ({}), chatMessage: ({ title, text }) => `${title}\n${text}`, ink: text => text, colour: false });
  // The devbox runs one session at once (/slots 1), and another session of the project has the slot.
  const conductor = withHome(devbox.home, () => {
    chat(project.root, 1, { goal: 'Make coupons upper case', state: 'answered', messages: [{ at, text: 'Make coupons upper case' }, { at, from: 'Lead', text: 'Done: codes are upper case now.' }] });
    chat(project.root, 2, { goal: 'Fix the cart total', state: 'running' });
    saveConductorSettings({ maxAgents: 1 }); relist();
    const conductor = new Conductor(); conductor.runs.set('run-2', { root: project.root, taskId: '2', requestId: 'request-2' }); return conductor;
  });
  await withHome(laptop.home, () => listTick(viewCtx));
  const item = withHome(laptop.home, () => remoteMachines())[0].sessions.find(row => row.title === 'Make coupons upper case');
  await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteWatch', to: devbox.identity.key, ref: item.ref }));
  let ticks = 0;
  const push = () => { withHome(devbox.home, () => hostTick(hostCtx, Date.now() + ++ticks)); withHome(laptop.home, () => viewer['elu.remote.events'](toHost.sent.filter(([method]) => method === 'elu.remote.events').at(-1)[1], connection(devbox.identity.key))); };
  const seen = id => withHome(laptop.home, () => remoteSessions().find(row => row.id === id)), shown = id => glue.view(remoteRow(seen(id), 'devbox'), 200);
  push(); await withHome(laptop.home, () => viewTick(viewCtx));
  assert.equal(seen(item.id).state, 'answered'); assert.equal(seen(item.id).waits, undefined);
  // It has been at rest for more than ten minutes, so its computer looks at it only every 30 s.
  withHome(devbox.home, () => {
    const file = path.join(process.env.XDG_CONFIG_HOME, 'elu-code', 'peer', 'remote', 'host', `${item.id}.json`), long = new Date(Date.now() - 11 * 60000).toISOString();
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), createdAt: long, updatedAt: long }));
  });
  push();
  // A message a session here sent it with its tool (send_to_session) continues it there, and
  // waits for a slot like all that starts by itself. Its computer looks at it at once, a moment
  // before the conductor there passes the message over and notes why, and looks again when that is noted.
  await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteSend', id: item.id, to: devbox.identity.key, ref: item.ref, text: 'And the tests' }));
  push();
  withHome(devbox.home, () => conductor.dispatch());
  const [request] = withHome(devbox.home, () => pendingRequests(project.root));
  assert.deepEqual([request.goal, request.state, request.reason], ['And the tests', 'queued', SLOT]);
  push();
  assert.deepEqual(seen(item.id).waits, { on: 'slot', running: 1, limit: 1 });
  // The pane says the sentence once: in a line of its own, or under the message where the view lists the waiting messages themselves.
  assert.equal(shown(item.id).split(THERE).length - 1, 1);
  if (!seen(item.id).waiting?.length) assert.match(shown(item.id), new RegExp(`A message to it waits on @devbox\\. ${THERE.replace(/[.:/@]/g, '\\$&')}`));
  assert.doesNotMatch(glue.view(remoteRow({ ...seen(item.id), waiting: [{ at, text: 'And the tests', state: 'queued', reason: SLOT }] }, 'devbox'), 200), /A message to it waits on @devbox/);
  // A session started from here that has not started there says it too, in place of only "Starting":
  // its first try failed for a rate limit, and what is tried again by itself waits for a slot.
  const started = await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteStart', to: devbox.identity.key, text: 'Tidy the login form', permissions: 'ask', place: null, model: null, bots: [] }));
  withHome(devbox.home, () => { updateRequest(project.root, pendingRequests(project.root).find(row => row.goal === 'Tidy the login form').id, { attempts: 1 }); conductor.dispatch(); }); push();
  assert.equal(seen(started.id).state, 'starting'); assert.deepEqual(seen(started.id).waits, { on: 'slot', running: 1, limit: 1 });
  assert.match(shown(started.id), /Starting on @devbox\n\nWaiting for a free slot: 1 of 1 session is running\. \/slots on @devbox changes it\./);
  // Its row in Sessions reads as a queued one, with no spinner: it is not at work.
  assert.deepEqual(rowBadge(remoteRow(seen(started.id), 'devbox')), { icon: '·', tone: 'muted', title: 'on devbox · queued' });
  // The slot frees and its turn starts: nothing waits any more.
  withHome(devbox.home, () => { updateRequest(project.root, request.id, { state: 'running', taskId: '1', waits: undefined, reason: 'Running.' }); chat(project.root, 1, { goal: 'Make coupons upper case', state: 'running', messages: [{ at, text: 'Make coupons upper case' }, { at, from: 'Lead', text: 'Done: codes are upper case now.' }, { at, text: 'And the tests' }] }); });
  push();
  assert.equal(seen(item.id).state, 'running'); assert.equal(seen(item.id).waits, undefined);
  assert.doesNotMatch(shown(item.id), /waits on @devbox/);
  // A message typed while that turn works waits for the turn: the count reaches this computer, which offers to send it now.
  withHome(devbox.home, () => enqueue(project.root, 'Also the docs', { continuationTaskId: '1' }));
  push();
  assert.equal(seen(item.id).held, 1);
  // The newest message that waits for the turn says what happens to it, and names the key under it, last in the pane.
  assert.match(shown(item.id), /Working on @devbox\n\nYou → @devbox \([^)\n]+\)\nAlso the docs\n[^\n]+\nEnter in the empty box sends it now: that stops the turn on @devbox and the command that is running$/);
  // What a computer sends is read field by field: a wait that is not one is dropped.
  withHome(laptop.home, () => viewer['elu.remote.events']({ items: [{ id: item.id, events: [{ seq: seen(item.id).seq + 1, type: 'state', state: 'answered', waits: { on: 'slot', running: 'many', limit: 1 }, held: 'x' }] }] }, connection(devbox.identity.key)));
  assert.equal(seen(item.id).waits, undefined); assert.equal(seen(item.id).held, undefined);
});

// A run on my other computer that waits to start with no session yet, such as a schedule's
// run that waits there for a free slot, shows here as it shows there: in its place, with its
// message and what it waits for. What I type to it goes with its message and starts it there
// now, as typing into it there does; /stop cancels it there.
test("a schedule's run that waits for a free slot on another computer shows here with what it waits for; what I type goes with it and waits with it, and /stop cancels one", async t => {
  const { laptop, devbox, project, toViewer, viewCtx } = pair(t), D = devbox.identity.key;
  const started = [], conductor = withHome(devbox.home, () => {
    chat(project.root, 2, { goal: 'Fix the cart total', state: 'running' });
    saveConductorSettings({ maxAgents: 1 });
    const conductor = new Conductor(); conductor.runs.set('run-2', { root: project.root, taskId: '2', requestId: 'request-2' });
    conductor.launch = (repo, row) => started.push(row.goal); return conductor;
  });
  const pass = () => { started.length = 0; withHome(devbox.home, () => conductor.dispatch()); return [...started]; };
  const saved = goal => withHome(devbox.home, () => pendingRequests(project.root).find(row => row.goal.startsWith(goal)));
  const list = async () => { withHome(devbox.home, () => relist()); withHome(laptop.home, () => remoteConnected(viewCtx, toViewer)); await withHome(laptop.home, () => listTick(viewCtx)); };
  // Two schedules came due there while another session had its one slot.
  withHome(devbox.home, () => { enqueue(project.root, 'Check the nightly build', { priority: 1, scheduleId: 'schedule-0000000c' }); enqueue(project.root, 'Weekly cleanup', { priority: 1, scheduleId: 'schedule-0000000d' }); });
  assert.deepEqual(pass(), []);
  await list();
  const listed = withHome(laptop.home, () => remoteMachines())[0], item = listed.sessions.find(row => row.title === 'Check the nightly build');
  assert.ok(item, 'listed here, not only there');
  assert.deepEqual([item.state, item.by, item.queued, item.waits, item.standup, item.text], ['starting', 'schedule', true, { on: 'slot', running: 1, limit: 1 }, false, 'Check the nightly build']);
  // In Sessions under its computer, as a queued row with no spinner; its pane says what it waits for, in that computer's words.
  const status = { key: laptop.identity.key, name: 'ana', box: 'laptop', teams: [{ members: [{ key: laptop.identity.key, name: 'ana' }, { key: D, name: 'box', box: 'devbox', online: true }] }] };
  const facade = { mineRows: peerFacade.mineRows, remoteSessions: peerFacade.remoteSessions, remoteMachines: peerFacade.remoteMachines, projectRepoId: () => listed.projects[0].repoId, projectRepoIds: () => [], teamProjectRoots: () => (listed.projects[0].teams ?? []).map(team => ({ team, root: '/work/shop', name: 'shop' })) };
  const commands = [], app = () => withHome(laptop.home, () => remoteGlue({ facade, peerRead: () => status, peerCommand: async command => { commands.push(command); return withHome(laptop.home, () => remoteCommand(viewCtx, command)); }, chatMessage: ({ title, text }) => `${title}\n${text}`, ink: text => text, colour: false, restMs: 1e9 }));
  const glue = app(), shownRows = () => withHome(laptop.home, () => glue.sections(Date.now() + 1000 * commands.length, '/work/shop').filter(line => line.row).map(line => line.row));
  const row = title => shownRows().find(value => value.remote.title === title);
  assert.equal(rowTitle(row('Check the nightly build')), 'Check the nightly build');
  assert.deepEqual(rowBadge(row('Check the nightly build')), { icon: '·', tone: 'muted', title: 'on devbox · queued' });
  const pane = withHome(laptop.home, () => glue.view(row('Check the nightly build'), 200));
  assert.match(pane, /Schedule \(queued\)\nCheck the nightly build/);
  assert.match(pane, /Waiting for a free slot: 1 of 1 session is running\. \/slots on @devbox changes it\./);
  assert.match(pane, /What you type goes with it\. \/stop cancels it\./);
  // He types to it here: it goes with the schedule's message there, which it never replaces, and waits with it for the slot.
  assert.equal(await withHome(laptop.home, () => glue.send(row('Check the nightly build'), 'Also check the docs build')), 'Added to its message on @devbox.');
  assert.equal(saved('Check the nightly build').goal, 'Check the nightly build\n\nAlso check the docs build');
  assert.equal(saved('Check the nightly build').scheduleId, 'schedule-0000000c'); assert.equal(saved('Check the nightly build').typed, undefined);
  assert.deepEqual(pass(), []);
  // The session it started is the one followed here: one row, by the same id.
  const followed = commands.find(command => command.type === 'remoteSend');
  const watch = withHome(laptop.home, () => remoteSessions().find(view => view.ref === item.ref));
  assert.ok(watch && followed, 'watched there when it was written to');
  withHome(devbox.home, () => { const request = saved('Check the nightly build'); updateRequest(project.root, request.id, { state: 'running', taskId: '3' }); chat(project.root, 3, { goal: request.goal, state: 'running' }); });
  await list();
  const runs = withHome(laptop.home, () => remoteMachines())[0].sessions.filter(value => value.title.startsWith('Check the nightly build'));
  assert.deepEqual(runs.map(value => [value.ref, value.remoteId]), [[`${item.project}:3`, watch.id]]);
  const after = withHome(laptop.home, () => app().sections(Date.now() + 99000, '/work/shop')).filter(line => line.row?.remote.title.startsWith('Check the nightly build'));
  assert.deepEqual(after.map(line => [line.row.id, line.row.queued ?? false]), [[watch.id, false]]);
  // /stop on the other one cancels it there: it never starts.
  assert.equal(await withHome(laptop.home, () => glue.action(row('Weekly cleanup'), 'stop')), 'Cancelled on @devbox. It will not start.');
  assert.equal(saved('Weekly cleanup'), undefined);
});

// A session started from here for my other computer while it is offline is kept here, and
// goes as soon as it connects, as a message in Chats does. What I add goes with it.
test('a session started for my other computer while it is offline goes as soon as it connects, and says so until then', async t => {
  const { laptop, devbox, project, toViewer, viewCtx } = pair(t), D = devbox.identity.key;
  let online = false;
  const ctx = { ...viewCtx, session: key => online ? viewCtx.session(key) : null };
  const status = { key: laptop.identity.key, name: 'ana', box: 'laptop', teams: [{ members: [{ key: laptop.identity.key, name: 'ana' }, { key: D, name: 'box', box: 'devbox', online: false }] }] };
  const facade = { mineRows: peerFacade.mineRows, remoteSessions: peerFacade.remoteSessions, remoteMachines: peerFacade.remoteMachines, projectRepoId: () => null, projectRepoIds: () => [] };
  let n = 0;
  const glue = remoteGlue({ facade, peerRead: () => status, peerCommand: async command => withHome(laptop.home, () => remoteCommand(ctx, command)), chatMessage: ({ title, text }) => `${title}\n${text}`, ink: text => text, colour: false, restMs: 1e9 });
  const shownRows = () => withHome(laptop.home, () => glue.sections(Date.now() + 1000 * ++n, '/work/shop').filter(line => line.row).map(line => line.row));
  // Typed as "@devbox Tidy the login form" in the new session box: nothing is refused.
  const begun = await withHome(laptop.home, () => glue.start({ key: D, name: 'devbox' }, 'Tidy the login form', { permissions: 'ask', place: null, model: null, bots: [] }));
  assert.equal(begun.line, '@devbox is offline. Your message goes as soon as it connects.');
  const [row] = shownRows();
  assert.equal(row.id, begun.id); assert.equal(rowTitle(row), 'Tidy the login form');
  assert.deepEqual(rowBadge(row), { icon: '·', tone: 'muted', title: 'on devbox · not sent yet' });
  // Nothing works on it yet, so its row counts how long it has waited, as a queued one does, not a running clock.
  assert.equal(row.time, 'just now');
  const pane = withHome(laptop.home, () => glue.view(row, 200));
  assert.match(pane, /You → @devbox \(not sent yet\)\nTidy the login form/);
  assert.match(pane, /@devbox is offline\. Your message goes as soon as it connects\. \/stop cancels it\./);
  // What he adds while it waits goes with it.
  assert.equal(await withHome(laptop.home, () => glue.send(row, 'And the signup form')), 'Added to your message. It goes to @devbox as soon as it connects.');
  // Nothing reaches the devbox while it is offline, however often this computer looks.
  await withHome(laptop.home, () => viewTick(ctx));
  assert.deepEqual(withHome(devbox.home, () => pendingRequests(project.root)), []);
  // It connects: the session starts there, once, with both messages, and is followed here as one started there now is.
  online = true;
  await withHome(laptop.home, () => viewTick(ctx)); await withHome(laptop.home, () => viewTick(ctx, Date.now() + 60000));
  const there = withHome(devbox.home, () => pendingRequests(project.root));
  assert.deepEqual(there.map(request => [request.goal, request.mine?.remoteId]), [['Tidy the login form\n\nAnd the signup form', begun.id]]);
  const view = withHome(laptop.home, () => remoteSessions().find(value => value.id === begun.id));
  assert.equal(view.unsent, undefined); assert.equal(view.project, path.basename(project.root));
  // One that computer refuses keeps its reason here, in place of a session.
  online = false;
  const second = await withHome(laptop.home, () => glue.start({ key: D, name: 'devbox' }, 'Rename the shop', { permissions: 'ask', place: null, model: null, bots: [] }));
  online = true;
  const asked = toViewer.request;
  toViewer.request = async (method, params) => { if (method === 'elu.remote.start') throw new EluCodeError('Pick one of the folders listed.', { rpc: { code: -32602 } }); return asked(method, params); };
  await withHome(laptop.home, () => viewTick(ctx, Date.now() + 120000));
  toViewer.request = asked;
  const refused = withHome(laptop.home, () => remoteSessions().find(value => value.id === second.id));
  assert.deepEqual([refused.state, refused.unsent], ['blocked', undefined]); assert.match(refused.error, /Pick one of the folders listed\./);
  // /stop on one not sent yet takes it back: nothing goes.
  online = false;
  const third = await withHome(laptop.home, () => glue.start({ key: D, name: 'devbox' }, 'Never mind this', { permissions: 'ask', place: null, model: null, bots: [] }));
  const thirdRow = shownRows().find(value => value.id === third.id);
  assert.equal(await withHome(laptop.home, () => glue.action(thirdRow, 'stop')), 'Cancelled. Nothing was sent to @devbox.');
  online = true; await withHome(laptop.home, () => viewTick(ctx, Date.now() + 180000));
  assert.equal(withHome(devbox.home, () => pendingRequests(project.root)).some(request => request.goal === 'Never mind this'), false);
  assert.equal(withHome(laptop.home, () => remoteSessions()).some(value => value.id === third.id), false);
});

test('a session followed here by the id both machines give it shows once in Sessions and under Needs you, and a handoff not listed yet shows once', async () => {
  const D = 'd'.repeat(64), SHOP = 'a'.repeat(64), p = '1'.repeat(16), now = Date.now(), ago = minutes => new Date(now - minutes * 60000).toISOString();
  const status = { key: 'k'.repeat(64), name: 'ana', box: 'laptop', teams: [{ members: [{ key: 'k'.repeat(64), name: 'ana' }, { key: D, name: 'ana', box: 'devbox', online: true }] }] };
  const listed = (task, title, minutes, extra = {}) => ({ id: crypto.randomUUID(), ref: `${p}:${task}`, project: p, title, state: 'running', at: ago(minutes), createdAt: ago(minutes + 1), approvals: [], by: 'you', who: null, repoId: SHOP, ...extra });
  const view = (id, title, minutes, extra = {}) => ({ id, machine: D, createdAt: ago(minutes + 1), lastAt: ago(minutes), state: 'running', title, project: null, entries: [], steps: [], approvals: [], ...extra });
  const wants = [{ id: 'approval-1', role: 'lead', summary: 'Run npm test', at: ago(1) }];
  const roll = listed(10, 'Roll', 1, { state: 'needs_input', question: 'Roll now?' }), backlog = listed(9, 'Shipping labels', 2, { by: 'teammate', who: 'kim', approvals: wants });
  const healing = listed(7, 'Sales export', 3), mine = crypto.randomUUID(), started = listed(6, 'Started from the laptop', 4, { by: 'mine', remoteId: mine });
  const fresh = crypto.randomUUID();
  const views = [
    // Followed here under the listed id, with no place there: an earlier build made these.
    view(roll.id, 'Roll', 1, { state: 'needs_input', question: 'Roll now?', handoff: true }), view(backlog.id, 'Shipping labels', 2, { approvals: wants, handoff: true }),
    // Paired by its place, and by the id it has here: as before.
    view(crypto.randomUUID(), 'Sales export', 3, { ref: healing.ref, project: 'shop' }), view(mine, 'Started from the laptop', 4),
    // Handed off just now: not listed yet.
    view(fresh, 'Your handoff', 0, { state: 'starting', handoff: true })];
  // The project there is the team's project, whose folder here is /work/shop.
  const machinesFile = [{ key: D, listedAt: ago(0), older: false, projects: [{ id: p, name: 'shop', repoId: SHOP, home: false, teams: ['team-1'] }], sessions: [roll, backlog, healing, started] }];
  const facade = { remoteSessions: () => views, remoteMachines: () => machinesFile, projectRepoId: root => root === '/work/shop' ? SHOP : null, teamProjectRoots: () => [{ team: 'team-1', root: '/work/shop', name: 'shop' }] };
  const commands = [], glue = remoteGlue({ facade, peerRead: () => status, peerCommand: async command => { commands.push(command); return { answered: true }; }, chatMessage: () => '', ink: text => text, colour: false, restMs: 0 });
  const rows = glue.sections(now, '/work/shop').filter(line => line.row).map(line => line.row);
  assert.deepEqual(rows.map(row => row.remote.title), ['Your handoff', 'Roll', 'Shipping labels', 'Sales export', 'Started from the laptop'], 'each once');
  const by = title => rows.find(row => row.remote.title === title);
  for (const [title, item] of [['Roll', roll], ['Shipping labels', backlog]]) { assert.equal(by(title).id, item.id); assert.equal(by(title).ref, item.ref, 'the view takes the listed place'); assert.equal(by(title).watched, true); assert.equal(by(title).listed, true); }
  assert.equal(by('Shipping labels').by, 'teammate');
  assert.equal(by('Your handoff').listed, false); assert.equal(by('Your handoff').by, 'here');
  assert.equal(by('Sales export').ref, healing.ref); assert.equal(by('Sales export').id, views[2].id);
  assert.equal(by('Started from the laptop').id, mine); assert.equal(by('Started from the laptop').ref, started.ref); assert.equal(by('Started from the laptop').by, 'mine');
  // Needs you: each waiting session once, and the board lists it once.
  const waiting = glue.rows(now);
  assert.deepEqual(waiting.map(row => row.remote.title).sort(), ['Roll', 'Shipping labels']);
  assert.equal(boardRows([], now, { remote: waiting }).filter(row => row.kind === 'remote').length, 2);
  // y answers it by the id it is followed by here: no second watch.
  await glue.action(waiting.find(row => row.approval), 'accept');
  assert.deepEqual(commands.at(-1), { type: 'remoteAnswer', id: backlog.id, approval: 'approval-1', decision: 'allow' });
  // Once listed, the fresh handoff is that one row too.
  const listedFresh = listed(11, 'Your handoff', 0, { id: fresh, state: 'starting' });
  machinesFile[0].sessions = [listedFresh, ...machinesFile[0].sessions];
  const later = remoteGlue({ facade, peerRead: () => status, peerCommand: async () => ({}), chatMessage: () => '', ink: text => text, colour: false }).sections(now, '/work/shop').filter(line => line.row).map(line => line.row);
  assert.equal(later.filter(row => row.id === fresh).length, 1); assert.equal(later.find(row => row.id === fresh).ref, listedFresh.ref);
  assert.equal(later.length, 5);
});

test('a computer with many sessions is listed a page a tick, everything only on connect, and lists, catch-ups and watches share one budget', async t => {
  const { team, laptop, devbox } = machines(t), key = devbox.identity.key, P = '1'.repeat(16);
  await withHome(laptop.home, async () => {
    shareProjects(laptop.identity.key, key);
    const base = Date.now(), row = n => ({ ref: `${P}:${n}`, project: P, title: `Session ${n}`, state: 'answered', at: new Date(base - n * 1000).toISOString(), approvals: [], by: 'you' });
    const answer = (method, params) => method === 'elu.remote.watch' ? { id: watchId(laptop.identity.key, key, params.ref), project: 'shop', title: 'x' }
      : method === 'elu.remote.since' ? { id: params.id, events: [], more: false, last: 0, first: 1 }
      : params.after ? { full: params.since == null, cursor: 5, projects: [{ id: P, name: 'shop', teams: [team.teamId] }], sessions: [row(3)], gone: [], next: null }
      : { full: params.since == null, cursor: 5, projects: [{ id: P, name: 'shop', teams: [team.teamId] }], sessions: params.since == null ? [row(1), row(2)] : [], gone: [], next: params.since == null ? `${row(2).at}|${P}:2` : null };
    const link = connection(key, { answer }), ctx = context(laptop.identity, { [key]: link }), now = Date.now(), lists = () => link.sent.filter(([method]) => method === 'elu.remote.list');
    await listTick(ctx, now);
    assert.equal(lists().length, 1); assert.deepEqual(remoteMachines(), [], 'nothing is kept until the last page');
    await listTick(ctx, now + 100);
    assert.equal(lists().length, 2); assert.equal(lists()[1][1].after, `${row(2).at}|${P}:2`);
    assert.deepEqual(remoteMachines()[0].sessions.map(item => item.title), ['Session 1', 'Session 2', 'Session 3']);
    // Then only what changed, every few seconds, never everything again while it stays connected.
    await listTick(ctx, now + 200); assert.equal(lists().length, 2);
    for (let at = now + 3200; at < now + 140000; at += 12000) await listTick(ctx, at);
    assert.ok(lists().slice(2).every(([, params]) => params.since === 5), 'only what changed since');
    // On a new connection, everything once.
    remoteConnected(ctx, link); await listTick(ctx, now + 150000);
    assert.equal(lists().at(-1)[1].since, null);
    // Ten sessions behind and a list due at once: no more than 8 requests in 10 s.
    const views = path.join(process.env.XDG_CONFIG_HOME, 'elu-code', 'peer', 'remote', 'view'); fs.mkdirSync(views, { recursive: true });
    for (let n = 0; n < 10; n++) { const id = crypto.randomUUID(); fs.writeFileSync(path.join(views, `${id}.json`), JSON.stringify({ id, machine: key, seq: 0, behind: true, createdAt: new Date().toISOString() })); }
    link.sent.length = 0; ctx.sent = new Map(); ctx.listedAt = new Map(); ctx.paging = new Map(); const t0 = Date.now();
    await listTick(ctx, t0 + 0);
    for (let n = 0; n < 5; n++) await viewTick(ctx, t0);
    assert.equal(link.sent.length, 8);
    // A watch the cursor asks for still fits, up to 14; past that it waits a moment.
    for (let n = 10; n < 16; n++) await remoteCommand(ctx, { type: 'remoteWatch', to: key, ref: `${P}:${n}`, cursor: true });
    await assert.rejects(remoteCommand(ctx, { type: 'remoteWatch', to: key, ref: `${P}:16`, cursor: true }), /is busy\. It opens in a moment\./);
    // What the owner does is never held back.
    await remoteCommand(ctx, { type: 'remoteWatch', to: key, ref: `${P}:17` });
    assert.equal(link.sent.length, 15);
  });
});

test('a computer of mine on an older build is listed as one to update, and nothing is asked of one that is not mine', async t => {
  const { laptop, devbox } = machines(t);
  await withHome(laptop.home, async () => {
    shareProjects(laptop.identity.key, devbox.identity.key);
    // Sessions on other computers, but no list: Method not found.
    const missing = connection(devbox.identity.key); missing.request = async method => { missing.sent.push([method]); const error = new Error('Method not found'); error.details = { rpc: { code: -32601 } }; throw error; };
    await listTick(context(laptop.identity, { [devbox.identity.key]: missing }));
    assert.equal(remoteMachines()[0].older, true);
    assert.equal(UPDATE_LIST('devbox'), 'Update ELU on devbox to see its sessions here.');
    // Not asked again for ten minutes.
    await listTick(context(laptop.identity, { [devbox.identity.key]: missing })); assert.equal(missing.sent.length, 1);
    // A build from before sessions on other computers is asked nothing at all.
    fs.rmSync(path.join(process.env.XDG_CONFIG_HOME, 'elu-code', 'peer', 'remote', 'machines'), { recursive: true });
    const old = connection(devbox.identity.key, { remote: 0 });
    await listTick(context(laptop.identity, { [devbox.identity.key]: old }));
    assert.deepEqual(old.sent, []); assert.equal(remoteMachines()[0].older, true);
  });
});

// The owner, on a computer with no project, opened Kanban: a project on his devbox shows its
// board, read there, and what he does to a card is done there, by that computer's own Kanban.
test("Kanban of a project on my other computer is read there and changed there; a teammate's computer and an older one get none of it", async t => {
  const { laptop, devbox, project, toViewer, host, viewCtx } = pair(t), to = devbox.identity.key, id = projectKey(project.root);
  // A build that sends its boards takes the owner's check too (lib/peer/daemon.mjs hello).
  toViewer.remoteHello = { remote: 1, shared: 1, board: 1, check: 1 };
  const repo = withHome(devbox.home, () => { const made = chat(project.root, 1, { goal: 'Fix the login redirect', state: 'needs_input' }); addCard(made, 'Write the release notes'); return made; });
  const read = () => withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteBoard', to, project: id }));
  const titles = async () => Object.fromEntries((await read()).columns.map(column => [column.column, column.items.map(item => item.title)]));
  const act = extra => withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteBoardAct', to, project: id, ...extra }));
  const board = await read();
  assert.equal(board.name, withHome(devbox.home, () => projectSnapshot(repo).name));
  assert.deepEqual(board.columns.map(column => column.name), ['To do', 'In progress', 'Needs you', 'Done']);
  assert.deepEqual(await titles(), { todo: ['Write the release notes'], progress: [], needs: ['Fix the login redirect'], done: [] });
  const card = board.columns[0].items[0], session = board.columns[2].items[0];
  assert.match(card.card.id, /^card-[0-9a-f]{8}$/); assert.deepEqual([session.ref, session.state], [`${id}:1`, 'needs_input']);
  // Shift+→ on the To do card starts it there: its session is queued there, as its own Kanban queues one.
  assert.deepEqual(await act({ act: 'forward', key: card.key }), { said: 'Started. It moves to Needs you when the model stops.' });
  withHome(devbox.home, () => { assert.equal(readBoard(repo).cards[0].column, 'started'); assert.deepEqual(pendingRequests(project.root).map(row => row.goal), ['Write the release notes']); });
  assert.deepEqual(await titles(), { todo: [], progress: ['Write the release notes'], needs: ['Fix the login redirect'], done: [] });
  await assert.rejects(act({ act: 'forward', key: card.key }), /It is being worked on\. It moves to Needs you when the model stops\./);
  // Shift+→ on a session that needs me does not move it to Done there: it waits for my check,
  // and the check's Done moves it (elu.remote.check). Shift+← reopens it.
  await assert.rejects(act({ act: 'forward', key: session.key }), /Its check comes first: Shift\+→ on it shows its goal and objectives, then Done\./);
  withHome(devbox.home, () => assert.deepEqual(readBoard(repo).done, []));
  // Only the owner's own computers answer a check there (needMine): the laptop is marked his on the devbox.
  withHome(devbox.home, () => markMyComputer(laptop.identity.key, 'laptop'));
  assert.deepEqual(await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteCheck', to, ref: session.ref, answer: 'done' })), { answer: 'done', shown: 'Fix the login redirect' });
  withHome(devbox.home, () => assert.deepEqual(readBoard(repo).done, ['1']));
  assert.deepEqual((await titles()).done, ['Fix the login redirect']);
  assert.deepEqual(await act({ act: 'back', key: session.key }), { said: 'Reopened.' });
  assert.deepEqual((await titles()).needs, ['Fix the login redirect']);
  // n adds a card to To do there, Enter edits it, x removes it.
  assert.deepEqual(await act({ act: 'add', text: 'Tidy the changelog' }), { said: 'Added to To do. Shift+→ on it starts it.' });
  const added = (await read()).columns[0].items[0];
  assert.deepEqual(await act({ act: 'edit', key: added.key, text: 'Tidy the whole changelog' }), { said: 'Saved.' });
  assert.deepEqual((await titles()).todo, ['Tidy the whole changelog']);
  assert.deepEqual(await act({ act: 'remove', key: added.key }), { said: 'Removed from the board.' });
  withHome(devbox.home, () => assert.deepEqual(readBoard(repo).cards.map(row => row.text), ['Write the release notes']));
  await assert.rejects(act({ act: 'remove', key: added.key }), /That card is no longer on the board there\./);
  await assert.rejects(withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteBoard', to, project: 'f'.repeat(16) })), /That project is not on this computer\./);
  // A teammate's computer gets none of it: not the board, and no change to it.
  const kim = connection('e'.repeat(64));
  for (const method of ['elu.remote.board', 'elu.remote.boardAct']) assert.throws(() => withHome(devbox.home, () => host[method]({ project: id, act: 'add', text: 'Mine now' }, kim)), { message: NOT_MINE }, method);
  withHome(devbox.home, () => assert.equal(readBoard(repo).cards.length, 1));
  // Offline, it is not asked; on ELU 0.1.25 it is not asked either, and says older.
  assert.deepEqual(await withHome(laptop.home, () => remoteCommand(context(laptop.identity), { type: 'remoteBoard', to, project: id })), { offline: true });
  toViewer.remoteHello = { remote: 1, shared: 1 };
  assert.deepEqual(await read(), { older: true });
  assert.deepEqual(await act({ act: 'add', text: 'x' }), { older: true });
  withHome(devbox.home, () => assert.equal(readBoard(repo).cards.length, 1));
});

// Done waits for the owner's check on my other computer's board exactly as on that computer's
// own: a key there and a key on its own board are refused alike (moveToDone), the check from
// here shows what its own shows (checkView), and only the check's Done moves a session, recorded
// the same way (approveDone, checked).
test("a session moved to Done from my other computer waits for my check, exactly as one on that computer's own board does", async t => {
  const { laptop, devbox, project, toViewer, viewCtx } = pair(t), to = devbox.identity.key, id = projectKey(project.root);
  toViewer.remoteHello = { remote: 1, shared: 1, board: 1, check: 1 };
  const repo = withHome(devbox.home, () => { chat(project.root, 1, { goal: 'Fix the login redirect' }); return chat(project.root, 2, { goal: 'Tidy the docs' }); });
  const columns = async () => (await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteBoard', to, project: id }))).columns;
  const titles = async column => (await columns()).find(row => row.column === column).items.map(item => item.title).sort();
  const there = (await columns()).find(row => row.column === 'needs').items.find(item => item.title === 'Fix the login redirect');
  // It waits for my check there, and says so here: its card reads "check it" as on that computer's board.
  assert.equal(there.check, true); assert.match(there.detail, /check it$/);
  const here = () => withHome(devbox.home, () => boardColumns(readBoard(repo), projectSnapshot(repo)).find(row => row.column === 'needs').items.find(item => item.title === 'Tidy the docs'));
  assert.deepEqual(await titles('needs'), ['Fix the login redirect', 'Tidy the docs']);
  // Shift+→ from here, and Shift+→ on that computer's own board: both refused alike, and nothing moves.
  // From here the refusal names the computer it comes from, as every refusal from there does.
  await assert.rejects(withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteBoardAct', to, project: id, act: 'forward', key: there.key })), error => /^@\S+: /.test(error.message) && error.message.replace(/^@\S+: /, '') === CHECK_FIRST);
  assert.throws(() => withHome(devbox.home, () => moveToDone(repo, here())), { message: CHECK_FIRST });
  withHome(devbox.home, () => { const board = readBoard(repo); assert.deepEqual([board.done, board.checked ?? {}], [[], {}]); assert.equal(readBoard(repo).cards.length, 0); });
  assert.deepEqual(await titles('needs'), ['Fix the login redirect', 'Tidy the docs']);
  // The check from here is the check there.
  const view = withHome(devbox.home, () => checkView(repo, readTask(repo, '1')));
  assert.deepEqual(await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteCheck', to, ref: there.ref })), { title: view.title, ended: view.ended, first: view.first, checklist: view.checklist });
  // Only the owner's own computers answer a check there (needMine): the laptop is marked his on the devbox.
  withHome(devbox.home, () => markMyComputer(laptop.identity.key, 'laptop'));
  // Its Done, from here, does what the check's Done there does.
  assert.deepEqual(await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteCheck', to, ref: there.ref, answer: 'done' })), { answer: 'done', shown: 'Fix the login redirect' });
  withHome(devbox.home, () => answerCheck(repo, project.root, readTask(repo, '2'), 'done', ''));
  withHome(devbox.home, () => {
    const board = readBoard(repo);
    assert.deepEqual(['1', '2'].map(n => sessionPlace(board, readTask(repo, n))), ['done', 'done']);
    assert.deepEqual(['1', '2'].map(n => typeof board.checked[n]), ['string', 'string']);
  });
  assert.deepEqual([await titles('needs'), await titles('done')], [[], ['Fix the login redirect', 'Tidy the docs']]);
});

// A busy board there: its reply still fits one peer message (FRAME_MAX), its oldest Done cards left out first.
test('a busy Kanban on my other computer still comes in one peer message, its oldest Done cards left out first', async t => {
  const { laptop, devbox, project, toViewer, toHost, host, viewCtx } = pair(t), to = devbox.identity.key, id = projectKey(project.root);
  toViewer.remoteHello = { remote: 1, shared: 1, board: 1 };
  // 300 cards in To do and 300 in Done, each with a long text: well over 1 MiB as they are.
  const long = n => `Card ${n} ${'x'.repeat(2400)}`, at = n => new Date(Date.now() - n * 60000).toISOString(), card = (n, column, moved) => ({ id: `card-${n.toString(16).padStart(8, '0')}`, text: long(n), column, requestId: null, taskId: null, createdAt: at(n), movedAt: at(moved) });
  withHome(devbox.home, () => {
    const repo = repository(project.root), cards = [...Array.from({ length: 300 }, (_, n) => card(n, 'todo', n)), ...Array.from({ length: 300 }, (_, n) => card(1000 + n, 'done', n))];
    fs.mkdirSync(repo.state, { recursive: true }); fs.writeFileSync(path.join(repo.state, 'kanban.json'), JSON.stringify({ cards, done: [], closed: {}, archived: [] }));
  });
  const reply = withHome(devbox.home, () => host['elu.remote.board']({ project: id }, toHost));
  assert.ok(Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id: 1, result: reply })) < FRAME_MAX, 'it fits one peer message');
  const [todo, , , done] = reply.columns;
  assert.equal(todo.items.length, 300, 'every To do card goes');
  assert.ok(done.items.length > 0 && done.items.length < 300, `the newest Done cards go: ${done.items.length}`);
  assert.equal(done.items[0].card.id, 'card-000003e8', 'the one moved there last first');
  // Read from here, it shows.
  const board = await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteBoard', to, project: id }));
  assert.deepEqual([board.columns[0].items.length, board.columns[3].items.length], [300, done.items.length]);
});

// A schedule's run there opens with the schedule's message, which nobody typed: it reads as the
// schedule's, as that computer's own chat says it, never as one sent from here.
test("a schedule's run on another computer shows its first message as the schedule's", () => {
  const SHOP = 'a'.repeat(64), D = 'd'.repeat(64), shop = '1'.repeat(16), now = Date.now(), ago = minutes => new Date(now - minutes * 60000).toISOString();
  const status = { key: 'k'.repeat(64), name: 'ana', box: 'laptop', teams: [{ members: [{ key: 'k'.repeat(64), name: 'ana' }, { key: D, name: 'ana', box: 'devbox', online: true }] }] };
  const shown = (by, entries) => {
    const listed = { id: crypto.randomUUID(), ref: `${shop}:2`, project: shop, title: 'Nightly check', state: 'answered', at: ago(1), createdAt: ago(6), approvals: [], by, who: null };
    const watched = { id: crypto.randomUUID(), machine: D, ref: `${shop}:2`, createdAt: ago(6), lastAt: ago(1), state: 'answered', title: 'Nightly check', entries, steps: [], approvals: [] };
    const facade = { teamProjectRoots: () => [{ team: 'team-1', root: '/work/shop', name: 'shop' }], remoteSessions: () => [watched], remoteMachines: () => [{ key: D, listedAt: ago(0), older: false, projects: [{ id: shop, name: 'shop', repoId: SHOP, home: false, teams: ['team-1'] }], sessions: [listed] }], projectRepoId: root => root === '/work/shop' ? SHOP : null };
    const glue = remoteGlue({ facade, peerRead: () => status, peerCommand: async () => ({}), chatMessage: ({ title, text }) => `${title}: ${text}`, ink: text => text, colour: false, restMs: 0 });
    return glue.view(glue.sections(now, '/work/shop').find(line => line.row?.ref === `${shop}:2`).row, 80);
  };
  const chat = [{ n: 1, role: 'You', at: ago(5), text: 'Check the build' }, { n: 2, role: 'Opus 5.5', lead: true, at: ago(4), text: 'It builds.' }, { n: 3, role: 'You', at: ago(2), text: 'And the tests?' }];
  const timed = shown('schedule', chat);
  assert.match(timed, /^Schedule: Check the build$/m);
  assert.doesNotMatch(timed, /You → @devbox: Check the build/);
  // What came after it is the owner's, as before.
  assert.match(timed, /Opus 5\.5 on @devbox: It builds\.[\s\S]*You → @devbox: And the tests\?/);
  // Only its first message: when the newest entries alone are here, the first one held is not the schedule's.
  assert.match(shown('schedule', chat.slice(1)), /^You → @devbox: And the tests\?$/m);
  // A session the owner started reads as his, as before.
  assert.match(shown('you', chat), /^You → @devbox: Check the build$/m);
});

// The owner's two computers as they are: projects that are folders holding clones, with no
// origin of their own. A session there shows here when it works in a repository this project
// holds, found as the Kanban finds it.
function folderAt(t, name) {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'elu-code-mine-'))); t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const root = path.join(parent, name); fs.mkdirSync(root);
  const repo = projectFolder(root); registerProject(repo); return repo;
}
function cloneAt(folder, name, origin) {
  const target = path.join(folder, name), run = args => { const r = spawnSync('git', ['-C', target, ...args], { encoding: 'utf8' }); if (r.status !== 0) throw new Error(r.stderr); };
  fs.mkdirSync(target); run(['init', '-q']); run(['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', `start ${name}`]); run(['remote', 'add', 'origin', origin]);
  return target;
}
// A session whose edit runs in a clone (task.repository), as a Task's edit does.
function editIn(repo, id, repository, goal, minutes = 0) {
  const place = taskPlace(repo, id, repository);
  saveTask(repo, { id: String(id), goal, state: 'answered', repository, worktree: place.worktree, branch: place.branch, base: 'a'.repeat(40), createdAt: new Date(Date.now() - minutes * 60000).toISOString(), runs: [], reviews: [], messages: [], sessions: {} });
}

test("a session with no repository of its own goes with the main repository picked from every session of its project, archived and older ones too, as on the Kanban", t => {
  const { laptop, devbox } = machines(t), X = 'https://github.com/acme/shop.git', Z = 'https://github.com/acme/other.git';
  const toHost = connection(laptop.identity.key), host = hostMethods(context(devbox.identity, { [laptop.identity.key]: toHost }));
  withHome(devbox.home, () => {
    // The home-like folder holds a clone of X and one of Z. The newest session with a
    // repository of its own worked in X nine days ago, one in Z before it; neither is listed.
    // A conversation started there now has no Task.
    const home = folderAt(t, 'ana'), shop = cloneAt(home.root, 'shop-web', X), other = cloneAt(home.root, 'other', Z);
    editIn(home, 1, other, 'Tidy the other one', 60 * 24 * 12); editIn(home, 2, shop, 'Fix the cart total', 60 * 24 * 9);
    saveTask(home, { id: '3', kind: 'conversation', goal: 'Where is the cart?', state: 'answered', worktree: home.root, base: null, branch: null, createdAt: new Date(Date.now() - 60000).toISOString(), runs: [], reviews: [], responses: [], messages: [], sessions: {}, result: null });
    shareProjects(devbox.identity.key, laptop.identity.key);
    const listed = () => { relist(); return host['elu.remote.list']({}, toHost).sessions.map(row => [row.title, row.repoId]); };
    assert.deepEqual(listed(), [['Where is the cart?', folderRemote(shop).repoId]]);
    // A session in Z, newer, archived: not listed, and now the conversation goes with Z.
    editIn(home, 4, other, 'Rename the other one', 30); closeSession(home, '4');
    assert.deepEqual(listed(), [['Where is the cart?', folderRemote(other).repoId]]);
  });
});

test('the Changes of a session on my other computer are read once and whole, never a line of its chat, and asked for when the tab opens before they were sent', async () => {
  const ME = 'a'.repeat(64), D = 'd'.repeat(64), at = new Date().toISOString(), sent = [];
  const status = { key: ME, name: 'ana', teams: [{ id: 'team-1', members: [{ key: ME, name: 'ana', online: true }, { key: D, name: 'ana', box: 'devbox', online: true }] }] };
  const make = peerCommand => remoteGlue({ facade: { mineRows: () => [], remoteSessions: () => [] }, peerRead: () => status, peerCommand, chatMessage: ({ title, text }) => `${title}\n${text}`, ink: text => text, colour: false, restMs: 1e9 });
  const glue = make(async command => { sent.push(command); return {}; });
  const row = (view = {}, extra = {}) => ({ ...remoteRow({ id: START.id, machine: D, createdAt: at, state: 'ready', title: 'Fix the report', entries: [{ role: 'You', at, text: 'Fix the report' }], steps: [], approvals: [], ...view }, 'devbox'), listed: true, watched: true, ref: 'p:1', online: true, ...extra });
  const patch = ['diff --git a/src/cart.mjs b/src/cart.mjs', 'index 1111111..2222222 100644', '--- a/src/cart.mjs', '+++ b/src/cart.mjs', '@@ -2,2 +2,3 @@ export function addItem(cart, item) {', '-  cart.items.push(item);', '+  cart.items.push({ ...item });', '+  cart.count++;', '   return cart;', 'New file: docs/notes.md\n# Notes\n'].join('\n');
  // Sent: read into files once for each text, however often the pane is drawn.
  const first = glue.changes(row({ diff: { summary: '2 files · +3 −1', patch } }));
  assert.deepEqual([first.note, first.changes.files.map(file => [file.path, file.status, file.added, file.removed]), first.changes.added, first.changes.removed], [null, [['src/cart.mjs', 'modified', 2, 1], ['docs/notes.md', 'added', 1, 0]], 3, 1]);
  assert.equal(glue.changes(row({ diff: { summary: '2 files · +3 −1', patch: ` ${patch}`.slice(1) } })).changes, first.changes, 'the same text is not read again');
  assert.notEqual(glue.changes(row({ diff: { summary: '2 files · +4 −1', patch: `${patch}more\n` } })).changes, first.changes);
  // Its chat holds no line for them and never the diff, at any width: the name of its Changes tab counts them, as for a session here.
  for (const width of [80, 30]) assert.ok(glue.parts(row({ diff: { summary: '2 files · +3 −1', patch } }), width).every(part => !part.key.startsWith('changes') && !/Changes ·|d opens them|diff --git|@@|cart\.items|index 1111111/.test(part.text)));
  // Followed here with nothing changed, still arriving, or behind: a line says which.
  assert.deepEqual(glue.changes(row()), { changes: null, tone: 'muted', note: 'No changes yet.' });
  assert.equal(glue.changes(row({ diff: { summary: 'No changes', patch: '' } })).note, 'No changes yet.');
  assert.equal(glue.changes(row({ partialDiff: { summary: '9 files', patch: 'diff --git a/x b/x' } })).note, 'Its changes are arriving from @devbox…');
  assert.equal(glue.changes(row({ behind: true })).note, 'Catching up with @devbox…');
  assert.ok(!glue.parts(row(), 80).some(part => part.key.startsWith('changes')), 'no line in the chat without changes');
  assert.deepEqual(sent, []);
  // Not followed here yet: drawing the tab asks nothing, opening it asks at once, and once only while the answer is on its way.
  const waiting = row({}, { watched: false });
  assert.deepEqual(glue.changes(waiting), { changes: null, tone: 'muted', note: '@devbox has not sent its changes yet. Asking for them…' });
  assert.deepEqual(sent, []);
  glue.changes(waiting, { fetch: true });
  assert.deepEqual(sent, [{ type: 'remoteWatch', to: D, ref: 'p:1', cursor: true }], 'asked the moment the tab opens, with no wait for the cursor to rest');
  glue.changes(waiting, { fetch: true }); glue.parts(waiting, 80);
  assert.equal(sent.length, 1);
  // One that is followed is never asked for again, and an offline computer is not asked at all.
  glue.changes(row({ diff: { summary: '2 files · +3 −1', patch } }), { fetch: true });
  const away = row({}, { watched: false, online: false });
  assert.deepEqual(glue.changes(away, { fetch: true }), { changes: null, tone: 'muted', note: '@devbox is offline. Its changes show here once it is back.' });
  assert.equal(sent.length, 1);
  // A computer that refuses says why, in the tab.
  const refusing = make(async () => { throw new Error('@devbox: Not now.'); });
  refusing.changes(waiting, { fetch: true }); await pause(0);
  assert.deepEqual(refusing.changes(waiting), { changes: null, tone: 'orange', note: '@devbox: Not now.' });
});

// No length or count of ours on what the owner reads: every message of his that waits for a
// session on his other computer shows here whole, however many and however long, and so does an
// answer beside its turn. The list a viewer on ELU 0.1.28 or earlier reads (waiting: at most 20
// rows of 4,000 characters) still goes; the whole list follows it in held events, which such a
// viewer passes over, each within one line on the link.
test('every message that waits for a session on my other computer shows here whole, however many and however long, and an older viewer still reads its list', async t => {
  const { laptop, devbox, project, toHost, hostCtx, viewCtx, viewer } = pair(t);
  withHome(devbox.home, () => { chat(project.root, 1, { goal: 'Invoice totals fix', state: 'running' }); relist(); });
  await withHome(laptop.home, () => listTick(viewCtx));
  const item = withHome(laptop.home, () => remoteMachines())[0].sessions[0];
  await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteWatch', to: devbox.identity.key, ref: item.ref }));
  const seen = () => withHome(laptop.home, () => remoteSessions().find(row => row.id === item.id));
  const events = () => toHost.sent.filter(([method]) => method === 'elu.remote.events');
  let delivered = 0;
  const look = (ahead = 0) => {
    withHome(devbox.home, () => hostTick(hostCtx, Date.now() + ahead));
    for (const [, params] of events().slice(delivered)) withHome(laptop.home, () => viewer['elu.remote.events'](params, connection(devbox.identity.key)));
    delivered = events().length;
  };
  look();
  const long = `Fix the totals.\n${'Every word of this message matters to the invoice. '.repeat(200)}THE END`;
  assert.ok(long.length > 10000);
  const sent = [long, ...Array.from({ length: 24 }, (_, n) => `Message ${n + 2}`)];
  for (const text of sent) { await pause(2); await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteSend', id: item.id, to: devbox.identity.key, ref: item.ref, text })); }
  const answer = `The totals are summed per line now. ${'Every word of this answer matters. '.repeat(300)}THE END`;
  withHome(devbox.home, () => { const asked = pendingRequests(project.root).find(row => row.goal === 'Message 2'); updateRequest(project.root, asked.id, { aside: { state: 'answered', text: answer, who: 'Claude', at: new Date().toISOString() } }); });
  look(1000);
  const waiting = seen().waiting;
  assert.equal(waiting.length, 25, 'every one of them');
  assert.deepEqual(waiting.map(row => row.text.length), sent.map(text => text.length));
  assert.ok(waiting.every((row, n) => row.text === sent[n]), 'each whole');
  assert.equal(waiting[1].aside.state, 'answered'); assert.ok(waiting[1].aside.text === answer, 'the answer beside the turn whole');
  // What a viewer on ELU 0.1.28 or earlier reads: the newest waiting event, as it always was.
  const wire = events().flatMap(([, params]) => params.items.flatMap(row => row.events));
  const older = wire.filter(event => event.type === 'waiting').at(-1);
  assert.equal(older.list.length, 20); assert.ok(older.list.every(row => row.text.length <= 4001));
  assert.equal(older.list[0].text, `${long.slice(0, 4000)}…`); assert.equal(older.list[1].aside.text, answer.slice(0, 4000));
  assert.ok(wire.some(event => event.type === 'held'), 'the whole list goes in events such a viewer passes over');
  assert.ok(wire.every(event => Buffer.byteLength(JSON.stringify(event)) < FRAME_MAX));
  // The list changes: what is newer replaces it whole.
  withHome(devbox.home, () => { for (const row of pendingRequests(project.root).filter(value => value.continuationTaskId === '1').slice(0, 24)) updateRequest(project.root, row.id, { state: 'running', taskId: '1' }); });
  look(2000);
  assert.deepEqual(seen().waiting.map(row => row.text), ['Message 25']);
});

// A run that waits to start there with no session yet: the list carries the start of its message
// (a page of the list stays within one line on the link, and a viewer from before reads that);
// once it is followed, its whole message comes in its events.
test('a run that waits to start on my other computer shows its whole message once it is followed', async t => {
  const { laptop, devbox, project, toHost, hostCtx, viewCtx, viewer } = pair(t);
  const long = `Check the nightly build.\n${'Every word of this message matters to the build. '.repeat(200)}THE END`;
  withHome(devbox.home, () => { enqueue(project.root, long, { priority: 0 }); relist(); });
  await withHome(laptop.home, () => listTick(viewCtx));
  const item = withHome(laptop.home, () => remoteMachines())[0].sessions.find(row => row.queued);
  assert.ok(item, 'it is listed as waiting to start');
  assert.ok(long.startsWith(item.text.replace(/…$/, '')), 'the list carries its start');
  await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteWatch', to: devbox.identity.key, ref: item.ref }));
  withHome(devbox.home, () => hostTick(hostCtx));
  for (const [, params] of toHost.sent.filter(([method]) => method === 'elu.remote.events')) withHome(laptop.home, () => viewer['elu.remote.events'](params, connection(devbox.identity.key)));
  const seen = withHome(laptop.home, () => remoteSessions().find(row => row.id === item.id));
  assert.equal(seen.text.length, long.length); assert.ok(seen.text === long, 'its whole message');
});

// The owner's check of a session on his other computer (lib/owner-check.mjs): it shows the whole
// Task, and a new goal or message of any length goes with his answer, in its request or in
// elu.text.put pieces ahead of it. A computer on ELU 0.1.28 or earlier refuses one over 4,000
// characters, so a longer one is not sent to it: he is told to update it. One that fits goes as before.
test('a new goal of any length goes with my check to a session on my other computer, and the check there shows its whole Task; an older one is sent what it takes', async t => {
  const { laptop, devbox, project, toViewer, toHost, hostCtx, viewCtx, host } = pair(t);
  toViewer.remoteHello = { remote: 1, shared: 1, edit: 1, check: 1, whole: 1 };
  const put = textMethods(hostCtx, {})['elu.text.put'];
  toViewer.request = async (method, params) => { toViewer.sent.push([method, params]); return withHome(devbox.home, () => (method === 'elu.text.put' ? put : host[method])(params, toHost)); };
  const repo = repository(project.root);
  const TASK = { title: 'Uppercase coupons', description: 'Make normalize return upper case.', goal: `Codes compare equal ${'whatever their case and '.repeat(19)}always.`, objectives: Array.from({ length: 8 }, (_, n) => `Objective ${n + 1} holds: ${'the code compares in upper case and '.repeat(7)}done.`), priority: 'medium', severity: 'low' };
  assert.ok(TASK.goal.length > 300 && TASK.objectives.every(text => text.length > 200));
  withHome(devbox.home, () => {
    liveTask(project.root, { id: '1', goal: 'Make coupons upper case', state: 'ready' });
    proposeTask(repo, '1', TASK); approveTask(repo, '1'); reportProgress(repo, '1', { met: [1], evidence: [[1, 'src/coupon.mjs returns value.toUpperCase()']] });
    chat(project.root, 2, { goal: 'Where is the export?' });
    relist();
  });
  await withHome(laptop.home, () => listTick(viewCtx));
  const listed = title => withHome(laptop.home, () => remoteMachines()[0]).sessions.find(row => row.title === title);
  const check = (item, extra = {}) => withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteCheck', to: devbox.identity.key, ref: item.ref, ...extra }));
  // The whole Task: its goal and every objective, as long as each is.
  const shown = await check(listed('Uppercase coupons'));
  assert.equal(shown.goal, TASK.goal); assert.deepEqual(shown.objectives.map(row => row.text), TASK.objectives);
  // A new message of 6,000 characters for a session with no Task: taken whole, in its request.
  const message = `Look again at the export. ${'Every word of this message matters to the export. '.repeat(120)}THE END`;
  assert.ok(message.length > 6000);
  const sentGoal = () => withHome(devbox.home, () => pendingRequests(project.root).filter(row => row.continuationTaskId === '2').at(-1)?.goal);
  // Only the owner's own computers answer a check there (needMine): the laptop is marked his on the devbox.
  withHome(devbox.home, () => markMyComputer(laptop.identity.key, 'laptop'));
  assert.deepEqual(await check(listed('Where is the export?'), { answer: 'goal', text: message }), { answer: 'goal', shown: 'Where is the export?' });
  assert.ok(sentGoal() === message, 'every character of it');
  assert.equal(toViewer.sent.filter(([method]) => method === 'elu.remote.check').at(-1)[1].text, message, 'in its request');
  // Longer than one line on the link: in pieces ahead of it.
  const huge = `Look again. ${'Every line of this message matters. '.repeat(40000)}THE END`;
  assert.ok(Buffer.byteLength(JSON.stringify(huge)) > FRAME_MAX);
  toViewer.sent.length = 0;
  await check(listed('Where is the export?'), { answer: 'goal', text: huge });
  assert.ok(sentGoal() === huge, 'every character of one longer than a line on the link');
  assert.deepEqual([...new Set(toViewer.sent.map(([method]) => method))], ['elu.text.put', 'elu.remote.check']);
  // A computer on ELU 0.1.28 or earlier: a longer one is not sent, and he is told to update it.
  toViewer.remoteHello = { remote: 1, shared: 1, edit: 1, check: 1 };
  toViewer.sent.length = 0;
  await assert.rejects(check(listed('Where is the export?'), { answer: 'goal', text: message }), { message: `@${devbox.identity.key.slice(0, 4)} needs to update ELU to get a message this long.` });
  assert.deepEqual(toViewer.sent, []);
  const fits = `Look again. ${'x'.repeat(3980)}`;
  await check(listed('Where is the export?'), { answer: 'goal', text: fits });
  assert.equal(sentGoal(), fits);
  assert.deepEqual(toViewer.sent.map(([method, params]) => [method, params.text]), [['elu.remote.check', fits]]);
});

// His new goal for a session with a Task there has no length or count of ours: however long, with
// as many objectives as he wrote, its Task there takes it whole, and the look at its Task, the
// check and the Task its watch sends show each of them whole, every objective with its mark.
test('a new goal of any length with any number of objectives is taken by the Task of a session on my other computer, and comes back whole', async t => {
  const { laptop, devbox, project, toViewer, toHost, hostCtx, viewCtx, host, viewer } = pair(t);
  toViewer.remoteHello = { remote: 1, shared: 1, edit: 1, check: 1, whole: 1 };
  const put = textMethods(hostCtx, {})['elu.text.put'];
  toViewer.request = async (method, params) => { toViewer.sent.push([method, params]); return withHome(devbox.home, () => (method === 'elu.text.put' ? put : host[method])(params, toHost)); };
  const repo = repository(project.root);
  const TASK = { title: 'Uppercase coupons', description: 'Make normalize return upper case.', goal: 'Codes compare equal whatever their case.', objectives: ['normalize returns upper case'], priority: 'medium', severity: 'low' };
  withHome(devbox.home, () => { liveTask(project.root, { id: '1', goal: 'Make coupons upper case', state: 'ready' }); proposeTask(repo, '1', TASK); approveTask(repo, '1'); relist(); });
  await withHome(laptop.home, () => listTick(viewCtx));
  const item = withHome(laptop.home, () => remoteMachines()[0]).sessions.find(row => row.title === 'Uppercase coupons');
  const check = extra => withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteCheck', to: devbox.identity.key, ref: item.ref, ...extra }));
  const goal = `Codes compare equal ${'whatever their case and wherever they are typed '.repeat(125)}THE END`;
  const objectives = Array.from({ length: 12 }, (_, n) => `Objective ${n + 1} holds: ${'the code compares in upper case and '.repeat(10)}done.`);
  assert.ok(goal.length > 6000 && objectives.every(text => text.length > 300));
  // Only the owner's own computers answer a check there (needMine): the laptop is marked his on the devbox.
  withHome(devbox.home, () => markMyComputer(laptop.identity.key, 'laptop'));
  // Taken whole there: the goal on its first line, an objective a line.
  assert.deepEqual(await check({ answer: 'goal', text: [goal, ...objectives].join('\n') }), { answer: 'goal', shown: 'Uppercase coupons' });
  const there = withHome(devbox.home, () => currentTask(repo, '1'));
  assert.ok(there.goal === goal, 'the whole goal there'); assert.deepEqual(there.objectives, objectives);
  // Its work marks the last of them met.
  withHome(devbox.home, () => reportProgress(repo, '1', { met: [1, 12], evidence: [[12, 'npm test: 12 passed']] }));
  // The look at its Task, and the check: whole, every objective.
  for (const extra of [{ look: true }, {}]) {
    const shown = await check(extra);
    assert.ok(shown.goal === goal, `the whole goal ${JSON.stringify(extra)}`);
    assert.deepEqual(shown.objectives.map(row => [row.text, row.met]), objectives.map((text, n) => [text, n === 0 || n === 11]));
    assert.equal(shown.objectives[11].evidence, 'npm test: 12 passed');
  }
  // The Task its watch sends: whole too, with the mark on the twelfth.
  await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteWatch', to: devbox.identity.key, ref: item.ref }));
  withHome(devbox.home, () => hostTick(hostCtx));
  for (const [, params] of toHost.sent.filter(([method]) => method === 'elu.remote.events')) withHome(laptop.home, () => viewer['elu.remote.events'](params, connection(devbox.identity.key)));
  const plan = withHome(laptop.home, () => remoteSessions().find(row => row.id === item.id))?.plan;
  assert.ok(plan, 'its Task came');
  assert.ok(plan.goal === goal, 'the whole goal'); assert.deepEqual(plan.objectives, objectives); assert.deepEqual(plan.met, [1, 12]);
});

// 2026-11-28: a computer whose one long session (a 15.7 MB record, 3,518 runs) was followed from
// the owner's other computer under two ids spent a core: each look, every 2 s for each id,
// parsed the whole record again and read the diff again, though neither had changed.
test('a long session followed from my other computer by two ids is looked at every tick without its record parsed again or its diff read twice, and a change shows at the next look', async t => {
  const { team, laptop, devbox } = machines(t);
  const project = withHome(devbox.home, () => { const project = registeredProject(t); saveTeamAccess(team.teamId, { root: project.root }); shareProjects(devbox.identity.key, laptop.identity.key); return project; });
  withHome(laptop.home, () => { shareProjects(laptop.identity.key, devbox.identity.key); });
  const toHost = connection(laptop.identity.key), hostCtx = context(devbox.identity, { [laptop.identity.key]: toHost });
  const host = hostMethods(hostCtx);
  const toViewer = connection(devbox.identity.key), viewCtx = context(laptop.identity, { [devbox.identity.key]: toViewer });
  toViewer.request = (method, params) => withHome(devbox.home, () => host[method](params, toHost));
  const started = await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteStart', to: devbox.identity.key, text: 'Make coupons upper case', permissions: 'ask' }));
  const record = withHome(devbox.home, () => {
    const { repo } = liveTask(project.root, { id: '1', goal: 'Make coupons upper case', state: 'running' });
    const [request] = pendingRequests(project.root); updateRequest(project.root, request.id, { state: 'running', taskId: '1' });
    // A long session: 600 runs of its bots, each with its log.
    const task = readTask(repo, '1'), dir = taskDir(repo, '1');
    task.runs = Array.from({ length: 600 }, (_, n) => { const logFile = path.join(dir, `bot-${n}.log`); fs.writeFileSync(logFile, `${JSON.stringify({ type: 'item.completed', item: { id: `i${n}`, type: 'agent_message', text: `Run ${n}.` } })}\n`); return { role: 'bot:reviewer', vendor: 'codex', logFile, code: 0, startedAt: new Date(Date.now() - 60000).toISOString(), at: new Date(Date.now() - 60000 + n).toISOString() }; });
    saveTask(repo, task);
    hostTick(hostCtx);
    // The same session followed by a second id, as a handoff and a start of mine can both follow it.
    const first = JSON.parse(fs.readFileSync(peerFile('remote', 'host', `${started.id}.json`), 'utf8')), second = { ...first, id: crypto.randomUUID(), seq: 0, seen: {} };
    delete second.diffAt; delete second.diffMark; delete second.diffSize;
    fs.writeFileSync(peerFile('remote', 'host', `${second.id}.json`), JSON.stringify(second));
    return { repo, file: path.join(dir, 'task.json'), second: second.id };
  });
  // What each tick reads: the session's record, and Git asked for its diff.
  const parsed = [], diffs = [], realRead = fs.readFileSync, realSpawn = childProcess.spawnSync;
  t.mock.method(fs, 'readFileSync', function (file, ...rest) { if (String(file) === record.file) parsed.push(file); return realRead.call(this, file, ...rest); });
  childProcess.spawnSync = (bin, args, ...rest) => { if (Array.isArray(args) && args.includes('diff') && args.includes('--find-renames')) diffs.push(args); return realSpawn(bin, args, ...rest); };
  syncBuiltinESMExports();
  t.after(() => { childProcess.spawnSync = realSpawn; syncBuiltinESMExports(); });
  const events = () => toHost.sent.filter(([method]) => method === 'elu.remote.events').flatMap(([, params]) => params.items);
  let before = events().length;
  withHome(devbox.home, () => { for (let tick = 0; tick < 3; tick++) hostTick(hostCtx); });
  assert.equal(diffs.length, 0, 'the diff read for the first id lately serves the second');
  assert.deepEqual(parsed, [], 'the record is not parsed again while it stays the same');
  const shown = events().slice(before).find(item => item.id === record.second);
  assert.ok(shown, 'the second id is looked at too');
  const runs = shown.events.filter(event => event.type === 'run');
  assert.equal(runs.length, 20, 'the newest 20 runs go, as before');
  assert.ok(shown.events.some(event => event.type === 'act' && /Run 599\./.test(JSON.stringify(event))), 'with the newest run\'s step');
  assert.ok(shown.events.some(event => event.type === 'diff'), 'its diff goes to the second id');
  // A message saved there shows at the next look, under both ids, from one read of the record.
  withHome(devbox.home, () => { const task = readTask(record.repo, '1'); task.messages.push({ at: new Date().toISOString(), text: 'Also lower case' }); saveTask(record.repo, task); });
  before = events().length; parsed.length = 0;
  withHome(devbox.home, () => hostTick(hostCtx));
  assert.equal(parsed.length, 1, 'read once for both ids');
  const now = events().slice(before);
  for (const id of [started.id, record.second]) assert.ok(now.find(item => item.id === id)?.events.some(event => event.type === 'entry' && event.text === 'Also lower case'), `the new message goes to ${id === started.id ? 'the first' : 'the second'} id`);
});

// 2026-12-02: the devbox's peer daemon followed its one long session (a 19.7 MB record, 4,500
// messages) under two ids, and every 2 s built the whole of its view once for each id, about
// 112 ms each. It also read all 108 rows of the sessions it follows again every tick.
test('a session followed from my other computer by two ids is looked at once a tick for both, each from where its viewer paged up to, and a row is read again only when its file changes', async t => {
  const { team, laptop, devbox } = machines(t);
  const project = withHome(devbox.home, () => { const project = registeredProject(t); saveTeamAccess(team.teamId, { root: project.root }); shareProjects(devbox.identity.key, laptop.identity.key); return project; });
  withHome(laptop.home, () => { shareProjects(laptop.identity.key, devbox.identity.key); });
  const toHost = connection(laptop.identity.key), hostCtx = context(devbox.identity, { [laptop.identity.key]: toHost });
  const host = hostMethods(hostCtx);
  const toViewer = connection(devbox.identity.key), viewCtx = context(laptop.identity, { [devbox.identity.key]: toViewer });
  toViewer.request = (method, params) => withHome(devbox.home, () => host[method](params, toHost));
  const started = await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteStart', to: devbox.identity.key, text: 'Make coupons upper case', permissions: 'ask' }));
  const events = () => toHost.sent.filter(([method]) => method === 'elu.remote.events').flatMap(([, params]) => params.items);
  const of = (items, id) => items.filter(item => item.id === id).flatMap(item => item.events);
  const places = list => list.filter(event => event.type === 'entry').map(event => event.n);
  // A long chat: 200 messages, more than a first look sends.
  const { repo, requests, hostRows } = withHome(devbox.home, () => {
    const { repo } = liveTask(project.root, { id: '1', goal: 'Make coupons upper case', state: 'running' });
    const [request] = pendingRequests(project.root); updateRequest(project.root, request.id, { state: 'running', taskId: '1' });
    const task = readTask(repo, '1'); task.messages = Array.from({ length: 200 }, (_, n) => ({ at: new Date(Date.now() - 200000 + n * 1000).toISOString(), text: `Message ${n + 1}` })); saveTask(repo, task);
    return { repo, requests: path.join(personalDirectory(), 'requests'), hostRows: peerFile('remote', 'host') };
  });
  let before = events().length;
  withHome(devbox.home, () => hostTick(hostCtx));
  const first = of(events().slice(before), started.id), total = Math.max(...places(first));
  assert.ok(total > 200);
  assert.deepEqual(places(first), Array.from({ length: 80 }, (_, n) => total - 79 + n), 'the first id is sent the newest 80');
  // What one look reads of the session: its files and what waits to run in its project.
  const reads = [], realRead = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', function (file, ...rest) { reads.push(String(file)); return realRead.call(this, file, ...rest); });
  const ofSession = () => reads.filter(file => file.startsWith(repo.state) || file.startsWith(requests)).sort();
  reads.length = 0;
  withHome(devbox.home, () => hostTick(hostCtx));
  const one = ofSession();
  assert.ok(one.some(file => file.startsWith(requests)), 'a look reads what waits to run');
  // The same session followed by a second id, whose viewer paged up to the first message.
  const second = withHome(devbox.home, () => {
    const row = { ...JSON.parse(realRead(path.join(hostRows, `${started.id}.json`), 'utf8')), id: crypto.randomUUID(), seq: 0, seen: {}, from: 1 };
    delete row.diffAt; delete row.diffMark; delete row.diffSize;
    fs.writeFileSync(path.join(hostRows, `${row.id}.json`), JSON.stringify(row));
    return row.id;
  });
  reads.length = 0; before = events().length;
  withHome(devbox.home, () => hostTick(hostCtx));
  assert.deepEqual(ofSession(), one, 'two ids cost one look');
  const both = events().slice(before), seen = of(both, second);
  assert.deepEqual(places(seen), Array.from({ length: total }, (_, n) => n + 1), 'the second id is sent the chat from where its viewer paged up to');
  assert.deepEqual(places(of(both, started.id)), [], 'the first is sent none again');
  const told = list => { const { seq: _seq, at: _at, ...state } = list.find(event => event.type === 'state'); return state; };
  assert.deepEqual(told(seen), told(first), 'both are told the same state');
  assert.ok(seen.some(event => event.type === 'diff'), 'and the second its diff');
  // A row is read again only when its file changed: a save is a new file.
  const rowReads = () => reads.filter(file => file.startsWith(hostRows) && file.endsWith('.json'));
  withHome(devbox.home, () => hostTick(hostCtx));
  reads.length = 0;
  withHome(devbox.home, () => { for (let tick = 0; tick < 3; tick++) hostTick(hostCtx); });
  assert.deepEqual(rowReads(), [], 'rows that stay the same are not read again');
  // A message saved there shows at the next look, under both ids, from one look.
  withHome(devbox.home, () => { const task = readTask(repo, '1'); task.messages.push({ at: new Date().toISOString(), text: 'Also lower case' }); saveTask(repo, task); });
  before = events().length;
  withHome(devbox.home, () => hostTick(hostCtx));
  for (const id of [started.id, second]) assert.ok(of(events().slice(before), id).some(event => event.type === 'entry' && event.text === 'Also lower case'), `the new message goes to ${id === second ? 'the second' : 'the first'} id`);
  // A row changed on disk is read again: one last seen more than a week ago is let go. (The
  // looks that sent the message saved both rows, so the tick after them reads both once.)
  withHome(devbox.home, () => hostTick(hostCtx));
  const file = path.join(hostRows, `${second}.json`), old = new Date(Date.now() - 8 * 24 * 3600000).toISOString();
  atomic(file, { ...JSON.parse(realRead(file, 'utf8')), createdAt: old, updatedAt: old });
  reads.length = 0;
  withHome(devbox.home, () => hostTick(hostCtx));
  assert.deepEqual(rowReads(), [file], 'only the changed row is read');
  assert.equal(fs.existsSync(file), false, 'and it is let go');
  before = events().length;
  withHome(devbox.home, () => { const task = readTask(repo, '1'); task.messages.push({ at: new Date().toISOString(), text: 'One more' }); saveTask(repo, task); hostTick(hostCtx); });
  assert.deepEqual(events().slice(before).map(item => item.id), [started.id], 'the first id is still followed');
});

// 2026-12-03: the peer daemon of a computer whose sessions another computer of the owner's
// followed, 104 of them and nearly all at rest, read 18 MB and ran Git 50 times in 45 s with
// nothing changed: each session was looked at again, its Task, artifacts, board and waiting
// messages read again, and its diff, whose mark was never written, read again too.
test('a session at rest followed from my other computer is looked at again only once a file a look reads changes: nothing is read, no Git runs and its row is not written in between', async t => {
  const { team, laptop, devbox } = machines(t);
  const project = withHome(devbox.home, () => { const project = registeredProject(t); saveTeamAccess(team.teamId, { root: project.root }); shareProjects(devbox.identity.key, laptop.identity.key); return project; });
  withHome(laptop.home, () => { shareProjects(laptop.identity.key, devbox.identity.key); });
  const toHost = connection(laptop.identity.key), hostCtx = context(devbox.identity, { [laptop.identity.key]: toHost });
  const host = hostMethods(hostCtx);
  const toViewer = connection(devbox.identity.key), viewCtx = context(laptop.identity, { [devbox.identity.key]: toViewer });
  toViewer.request = (method, params) => withHome(devbox.home, () => host[method](params, toHost));
  const started = await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteStart', to: devbox.identity.key, text: 'Make coupons upper case', permissions: 'ask' }));
  const events = () => toHost.sent.filter(([method]) => method === 'elu.remote.events').flatMap(([, params]) => params.items).flatMap(item => item.events);
  // Its turn ended: it rests, its change uncommitted in its folder, and nothing waits to run.
  const { repo, rowFile, requests } = withHome(devbox.home, () => {
    const { repo } = liveTask(project.root, { id: '1', goal: 'Make coupons upper case', state: 'unverified' });
    const [request] = pendingRequests(project.root); updateRequest(project.root, request.id, { state: 'running', taskId: '1' });
    hostTick(hostCtx); removeRequest(project.root, request.id);
    hostTick(hostCtx); hostTick(hostCtx);
    return { repo, rowFile: peerFile('remote', 'host', `${started.id}.json`), requests: path.join(personalDirectory(), 'requests') };
  });
  assert.ok(events().some(event => event.type === 'diff'), 'its diff was sent');
  // What idle ticks read of it and run.
  const reads = [], gits = [], realRead = fs.readFileSync, realSpawn = childProcess.spawnSync;
  t.mock.method(fs, 'readFileSync', function (file, ...rest) { if (String(file).startsWith(repo.state) || String(file).startsWith(requests)) reads.push(String(file)); return realRead.call(this, file, ...rest); });
  childProcess.spawnSync = (bin, args, ...rest) => { if (path.basename(String(bin)) === 'git') gits.push(args); return realSpawn(bin, args, ...rest); };
  syncBuiltinESMExports();
  t.after(() => { childProcess.spawnSync = realSpawn; syncBuiltinESMExports(); });
  const idle = () => {
    const row = fs.statSync(rowFile).ino, sent = events().length; reads.length = 0; gits.length = 0;
    withHome(devbox.home, () => { for (let tick = 0; tick < 3; tick++) hostTick(hostCtx); });
    assert.deepEqual(reads, [], 'none of its files is read');
    assert.deepEqual(gits, [], 'Git is not run');
    assert.equal(fs.statSync(rowFile).ino, row, 'its row is not written');
    assert.equal(events().length, sent, 'nothing is sent');
  };
  const next = (change, type, what) => { const sent = events().length; withHome(devbox.home, () => { change(); hostTick(hostCtx); }); assert.ok(events().slice(sent).some(type), what); };
  idle();
  // A Task proposed and approved there (its Task file) shows at the next tick.
  next(() => { proposeTask(repo, '1', { title: 'Uppercase coupons', description: 'Make normalize return upper case.', goal: 'Codes compare equal whatever their case.', objectives: ['normalize returns upper case'], priority: 'medium', severity: 'low' }); approveTask(repo, '1'); }, event => event.type === 'plan' && event.plan?.state === 'approved', 'the approved Task is sent');
  withHome(devbox.home, () => hostTick(hostCtx));
  idle();
  // Archived there (its project's board alone): how it ended shows in its Task block.
  next(() => closeSession(repo, '1'), event => event.type === 'state' && typeof event.ended === 'string' && event.ended, 'how it ended is sent');
  withHome(devbox.home, () => hostTick(hostCtx));
  idle();
  // A message of mine that waits to run in it (its project's waiting messages alone).
  next(() => enqueue(project.root, 'And the docs', { continuationTaskId: '1', priority: 0 }), event => event.type === 'waiting' && event.list.some(item => item.text === 'And the docs'), 'the message that waits is sent');
});

// 2026-12-03: a conductor up to 0.1.66 that found a turn left working after its run had ended
// by itself kept that run as a stopped turn too (lib/conductor.mjs leftTurn): one run, in
// task.runs and in task.stops. Both went to the computer that followed the session, under the
// one key its log gives, and at each look the one undid the mark the other had left: every tick
// sent the run again and wrote the row again, whole (13 KB a tick for each row of the long
// session, 24 KB at five times its history). It is one run, the one that ended by itself.
test('a run kept as a run and as a stopped turn goes to my other computer once, as it ended, and the looks after it send nothing and write no row', async t => {
  const { team, laptop, devbox } = machines(t);
  const project = withHome(devbox.home, () => { const project = registeredProject(t); saveTeamAccess(team.teamId, { root: project.root }); shareProjects(devbox.identity.key, laptop.identity.key); return project; });
  withHome(laptop.home, () => { shareProjects(laptop.identity.key, devbox.identity.key); });
  const toHost = connection(laptop.identity.key), hostCtx = context(devbox.identity, { [laptop.identity.key]: toHost });
  const host = hostMethods(hostCtx);
  const toViewer = connection(devbox.identity.key), viewCtx = context(laptop.identity, { [devbox.identity.key]: toViewer }), viewer = viewMethods(viewCtx);
  toViewer.request = (method, params) => withHome(devbox.home, () => host[method](params, toHost));
  const started = await withHome(laptop.home, () => remoteCommand(viewCtx, { type: 'remoteStart', to: devbox.identity.key, text: 'Why do coupons fail?', permissions: 'ask' }));
  const viewed = () => withHome(laptop.home, () => remoteSessions().find(row => row.id === started.id));
  const events = () => toHost.sent.filter(([method]) => method === 'elu.remote.events').flatMap(([, params]) => params.items).flatMap(item => item.events);
  let given = 0;
  const tick = async () => {
    withHome(devbox.home, () => hostTick(hostCtx));
    const pushes = toHost.sent.filter(([method]) => method === 'elu.remote.events');
    for (const [, params] of pushes.slice(given)) withHome(laptop.home, () => viewer['elu.remote.events'](params, toViewer));
    given = pushes.length;
    if (viewed().behind) await withHome(laptop.home, () => viewTick(viewCtx));
  };
  // Its turn answered, then ELU opened and found the turn still marked working: the run that
  // ended is in task.runs, and the same log in task.stops with the time ELU opened.
  const say = content => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [content] }, parent_tool_use_id: null });
  const now = Date.now(), startedAt = new Date(now - 300000).toISOString(), ended = new Date(now - 240000).toISOString(), opened = new Date(now - 60000).toISOString();
  const { rowFile } = withHome(devbox.home, () => {
    const { repo } = liveTask(project.root, { id: '1', goal: 'Why do coupons fail?', state: 'stopped', activeRole: null });
    const log = path.join(taskDir(repo, '1'), 'lead-1.log');
    fs.writeFileSync(log, [say({ type: 'thinking', thinking: 'The codes should compare in upper case.' }), say({ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test' } }),
      JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } }), say({ type: 'text', text: 'They compare in upper case now.' }),
      JSON.stringify({ type: 'result', subtype: 'success', structured_output: { outcome: 'done', summary: 'Codes compare in upper case now.' } })].join('\n') + '\n');
    saveTask(repo, { ...readTask(repo, '1'), error: { message: 'ELU stopped before this response finished. Retry to continue.' },
      runs: [{ role: 'lead', vendor: 'claude', logFile: log, code: 0, startedAt, at: ended }], stops: [{ role: 'lead', vendor: 'claude', logFile: log, startedAt, at: opened }] });
    const [request] = pendingRequests(project.root); updateRequest(project.root, request.id, { state: 'running', taskId: '1' });
    hostTick(hostCtx); removeRequest(project.root, request.id);
    return { rowFile: peerFile('remote', 'host', `${started.id}.json`) };
  });
  await tick(); await tick();
  const runs = () => events().filter(event => event.type === 'run');
  assert.deepEqual(runs().map(({ at, stopped }) => ({ at, stopped })), [{ at: ended, stopped: undefined }], 'the run, once, as it ended');
  assert.deepEqual(viewed().runs.map(({ at, stopped, steps }) => ({ at, stopped, steps: steps.length })), [{ at: ended, stopped: undefined, steps: 3 }], 'shown there once, as it ended');
  // Nothing changes there: nothing is sent and the row is not written again.
  const row = fs.statSync(rowFile).ino, sent = events().length;
  for (let n = 0; n < 4; n++) await tick();
  assert.equal(events().length, sent, 'nothing is sent');
  assert.equal(fs.statSync(rowFile).ino, row, 'its row is not written');
  // A computer there on ELU up to 0.1.66 sends it each way in turn: here it is what the last said.
  const key = runs()[0].run;
  withHome(laptop.home, () => viewer['elu.remote.events']({ items: [{ id: started.id, events: [{ seq: viewed().seq + 1, type: 'run', run: key, role: 'lead', startedAt, at: opened, count: 3, stopped: true }, { seq: viewed().seq + 2, type: 'run', run: key, role: 'lead', startedAt, at: ended, count: 3 }] }] }, toViewer));
  assert.deepEqual(viewed().runs.map(({ at, stopped }) => ({ at, stopped })), [{ at: ended, stopped: undefined }]);
});
