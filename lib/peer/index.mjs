import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { atomic, cleanPath, mkdir, noSymlinks, onDiskPath, readJson, refuse, isObject } from '../util.mjs';
import { isInstalled, BY_HAND } from '../install.mjs';
import { sameProcess } from '../process.mjs';
import { peerDir, peerFile } from './paths.mjs';
import { sanitize } from './peerdata.mjs';
import * as ids from './identity.mjs';
import { shownReason } from './failure.mjs';
import * as roster from './roster.mjs';
import * as invites from './invite.mjs';
import { TaskState } from './a2a.mjs';
import { getRecord, records, thread } from './taskstore.mjs';
import { asks, drafts, getAsk } from './asks.mjs';
import { cleanBots, cleanBox, overlaps, remoteStatus, thisMachine } from './status.mjs';
import { boardBy, planSharing, teammatePlans } from './plans.mjs';
import { projectOff, savedLocalRepos, savedProjectClones, teammateSessions as cardsIn } from './cards.mjs';
export { boardWho } from './plans.mjs';
// The projects teammates share that this machine does not have, each one's team board, and
// the clone that brings one here (shared.mjs): files only, but for the clone, which runs git.
export { teammateProjects, sharedBoard as teammateProjectBoard, cloneProject } from './shared.mjs';
import { MISSING } from './transport.mjs';
import { CONNECT_MS, joinWait } from './join-text.mjs';
import { unitArgument, unitEnvironment } from '../unit-file.mjs';
import { attachPictures, countText, sizeText, unsentLine } from './pictures.mjs';
import { REMOTE_COMMANDS } from './remote.mjs';
import { TEAM_COMMANDS, waitingStandups } from './standup.mjs';
import { collectFiles, namedPaths, offerLine, pathsInText, stageFiles as stageCollected } from './files.mjs';
// Sessions on your other computers, and which machines are yours: files only, as everything here.
export { remoteSessions, remoteMachines } from './remote.mjs';
// The computers the owner marked on this one as his own (/computers mine): files only.
export { MY_COMPUTERS_FILE, isMyComputer, markMyComputer, myComputers, unmarkMyComputer } from './my-computers.mjs';
export { linkProject, linkedProjects, notesSaid, projectLinks, teamNotes } from './notes.mjs';
import { otherProject, othersOn, teamFolder, teamRoot, teamRoots } from './project-share.mjs';
import { projectName, registeredProjects } from '../projects.mjs';
// Each team project here, by the slot of the team it is (project-share.mjs: the team's id for
// its first project, "<team id>:<id>" for another), with its name here: [{ team, root, name }].
export function teamProjectRoots() {
  try { const me = ids.loadIdentity(); return me ? [...teamRoots(me.key)].map(([team, root]) => ({ team, root, name: projectName(root) })) : []; } catch { return []; }
}
// The repository a project's folder belongs to (its origin remote), or null: Sessions shows the
// sessions of my other computers in projects of the same repository.
export function projectRepoId(root) { return shareStore.repoId(root); }
// The git address teammates are told for a shared project, without any sign-in in it; null when it has none they could clone.
export function projectAddress(root) { return shareStore.remoteAddress(root); }

// The facade the TUI and CLI use. It reads files only
// and never loads hyperswarm or hyperdht; the daemon does the networking.
export { shares, unshare, teamProjects } from './shares.mjs';
import * as shareStore from './shares.mjs';
// Sharing a project makes it the project the chosen teams (by default all of yours) ask
// about when a question names none.
export function share(root, { teams: chosen, ...options } = {}) {
  const me = ids.loadIdentity(), mine = me ? roster.teams().filter(state => state.members.some(m => m.key === me.key && !m.removed)).map(state => state.id) : [];
  const teamIds = chosen ?? mine;
  // The share is kept with the teams it is for: only their members can ask about it. A team
  // someone else is on keeps its first project where it was (keepTeamFolders), and a project
  // shared with a team that has another one is another project of it (addTeamFolders): its
  // own sessions, instructions, context and lessons, never mixed with the other's.
  const before = keepTeamFolders(me, teamIds);
  const row = shareStore.share(root, { ...options, teams: teamIds, mine });
  for (const id of teamIds) shareStore.setTeamProject(id, row.handle);
  keepTeamFolders(me, teamIds, before, row.root);
  addTeamFolders(teamIds, row.root, before);
  // Shared with status on, it is on the team board again if it was kept off.
  if (row.status && shareStore.boardOff(row.root)) shareStore.setBoardOff(row.root, false);
  return row;
}
// What teammates can do here (access.mjs). Saving another folder for their messages moves
// where they run, never the team's project once someone else is on the team.
export function saveTeamAccess(teamId, update = {}) {
  const me = (() => { try { return ids.loadIdentity(); } catch { return null; } })(), before = keepTeamFolders(me, [teamId]);
  const saved = saveAccess(teamId, update);
  keepTeamFolders(me, [teamId], before, saved?.root ?? null);
  return saved;
}
// The folder each team's first project is here, kept for every team in teamIds that someone
// else is on and that has none kept yet (project-share.mjs): before a change, the one it is (as
// an ELU up to 0.1.29 left it); after one, the one it was before, else the folder just given,
// unless that folder is another project of the team. A computer that joined only other projects
// of the team has no first, and a folder it shares or sets for messages later never becomes it.
// Returns what each was before.
function keepTeamFolders(me, teamIds, before = null, root = null) {
  const was = new Map();
  for (const id of teamIds) {
    try {
      const now = teamFolder(id); was.set(id, now);
      const others = shareStore.teamFolders()[id] ?? [], folder = before ? before.get(id) ?? (others.length ? null : root) : now;
      const other = others.some(row => path.resolve(row.root) === path.resolve(folder ?? ''));
      if (me && folder && !other && othersOn(me.key, id)) shareStore.keepTeamRoot(id, folder);
    } catch { /* A folder that cannot be kept stays as the team's setting says. */ }
  }
  return was;
}
// A folder shared with a team that has a project here already is another project of that team,
// under an id of its own, and the first stays the folder it was before the share (before), kept
// so nothing moves it after. A computer that joined only other projects of the team has no
// first: each folder it shares is another project of the team too.
function addTeamFolders(teamIds, root, before) {
  for (const id of teamIds) {
    try {
      const first = before.get(id) ?? teamFolder(id), others = shareStore.teamFolders()[id] ?? [];
      if (first ? path.resolve(first) === path.resolve(root) : !others.length) continue;
      if (first) shareStore.keepTeamRoot(id, first);
      shareStore.addTeamFolder(id, root);
    } catch { /* The share stands; the team's projects stay as they were. */ }
  }
}
// The project an invite is for: the id the folder it was made in has as another project of the
// team (null for the team's first project, or a folder that is none of its projects), kept off
// or not, which the invite names to whoever joins with it.
export function invitedProject(teamId, root) {
  try { return otherProject(teamId, root); } catch { return null; }
}
// A join through an invite for another project of the team (project): the folder it joined in
// is that project here, its own, never the team's first. Before what teammates can do here is
// saved, so that folder is not kept as the first one. member: this computer was on the team
// already, so a code for the team's first project (project null) makes the folder that one, when
// it has none here yet. A folder that is another project of the team here already stays it.
export function joinedProject(teamId, project, root, { member = false } = {}) {
  if (!project && !member) return null;
  const folder = checkRoot(root), same = other => Boolean(other) && path.resolve(other) === path.resolve(folder);
  const first = teamFolder(teamId), kept = (shareStore.teamFolders()[teamId] ?? []).find(row => same(row.root));
  if (project) {
    if (same(first) || kept && kept.id !== project) refuse('This folder is already a project of the team. Join in a folder of its own.');
    return shareStore.addTeamFolder(teamId, folder, project);
  }
  if (kept) refuse('This folder is already a project of the team. Join in a folder of its own.');
  if (first && !same(first)) refuse(`This computer has that project already, in ${first}.`);
  shareStore.keepTeamRoot(teamId, folder);
  return null;
}
// The folder here that is the project of a team this computer has no folder of, as the owner
// says when its first session starts here (the app asks which): kept, so nothing moves it
// after. Only a project here, never one that is another team's project here, and never on a
// computer that joined only another project of the team. A folder the join named that is no
// project here (never opened in ELU, or gone) is no answer: the one chosen takes its place.
export function keepTeamFolder(teamId, root) {
  const me = ids.loadIdentity();
  if (!me || !roster.teams().some(state => state.id === teamId && state.members.some(m => m.key === me.key && !m.removed))) refuse('You are not on that team.');
  const project = registeredProjects().find(repo => path.resolve(repo.root) === path.resolve(String(root ?? '')));
  if (!project) refuse('Open that folder as a project here first.');
  if ((shareStore.teamFolders()[teamId] ?? []).length) refuse('This computer joined another project of that team.');
  const kept = teamFolder(teamId) ?? teamRoot(teamId);
  if (kept && registeredProjects().some(repo => path.resolve(repo.root) === path.resolve(kept))) { if (path.resolve(kept) === path.resolve(project.root)) return project.root; refuse(`That team's project is ${kept} here already.`); }
  const others = roster.teams().filter(state => state.id !== teamId).flatMap(state => [teamFolder(state.id), ...(shareStore.teamFolders()[state.id] ?? []).map(row => row.root)]);
  if (others.some(folder => folder && path.resolve(folder) === path.resolve(project.root))) refuse('That folder is another team\'s project here.');
  shareStore.keepTeamRoot(teamId, project.root, shareStore.keptTeamRoots()[teamId] ?? null);
  return project.root;
}
// The teams a project was joined through: the teams founded by someone else that have it
// as their project on this machine, while I am an active member of them. None for a
// project of my own. A project that a team I founded has as its project too is my own:
// a share is not kept per team, so it could not end for one team and stay for another.
export function joinedTeams(root) {
  const me = ids.loadIdentity(), row = me ? shareStore.shares().find(share => share.root === root) : null;
  if (!row) return [];
  const projects = shareStore.teamProjects();
  const using = roster.teams().filter(state => projects[state.id] === row.handle && state.members.some(member => member.key === me.key && !member.removed));
  return using.some(state => state.founder === me.key) ? [] : using.map(state => ({ id: state.id, name: state.name }));
}
// Leaving a joined project ends its share, so this machine no longer answers teammates
// about it. The team memberships stay. Returns the teams it was joined through.
export function leaveProject(root) {
  const teams = joinedTeams(root);
  if (!teams.length) refuse('This project was not joined through a team.');
  shareStore.unshare(shareStore.shares().find(share => share.root === root).handle);
  return teams;
}
export { peerSettings, savePeerSettings, peerPolicy, savePeerPolicy, peerBox, computerName, nameComputer } from './settings.mjs';
// What teammates can do here, per team (access.mjs). The daemon reads it with each message.
export { teamAccess, accessRows, checkRules, checkRoot, DEFAULT_ACCESS } from './access.mjs';
import { checkRoot, forgetTeamAccess, saveTeamAccess as saveAccess } from './access.mjs';
export { registeredProjects } from '../projects.mjs';
import { peerPolicy, savePeerSettings } from './settings.mjs';
const FRESH_MS = 15000;
function readState() { try { const file = peerFile('state.json'); noSymlinks(file); return fs.existsSync(file) ? readJson(file) : null; } catch { return null; } }
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };
function live(now) {
  const state = readState(), at = typeof state?.at === 'number' ? state.at : Date.parse(state?.at);
  return state && state.running && !state.stopped && now - at < FRESH_MS && Number.isInteger(state.pid) && alive(state.pid) ? state : null;
}
// A daemon keeps the code it started with. One started by another copy, or before an update
// replaced this one's files, says another version in state.json (0.1.3 and earlier say none),
// and is restarted before it is asked to invite or join: it would not know the code.
// Read from package.json each time, since this is the copy a restart would start.
const thisVersion = () => { try { return readJson(fileURLToPath(new URL('../../package.json', import.meta.url))).version; } catch { return null; } };
const stale = state => Boolean(state) && state.version !== thisVersion();
export const STALE = 'The peer daemon of another version of ELU did not stop. Wait a moment, then try again.';
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
// The daemon runs while this machine is on a team: an active member of at least one, read
// from the rosters. An open invite is always for one of those teams. A machine that never
// made or joined a team is on none, so nothing starts and nothing connects.
export function onTeam() {
  try { const me = ids.loadIdentity(); return Boolean(me) && roster.teams().some(t => t.members.some(m => m.key === me.key && !m.removed)); } catch { return false; }
}
// A leave from a team that no teammate has heard yet (roster.mjs): the daemon keeps running
// for it on no team, until one of them has.
export function leaveUnheard() {
  try { const me = ids.loadIdentity(); return Boolean(me) && roster.unheardLeaves(me.key).length > 0; } catch { return false; }
}
// A command the daemon has not read yet, other than a shutdown: a join, say, which a daemon
// started for it handles before this machine is on any team.
function queued() {
  const folder = peerFile('commands');
  try { noSymlinks(folder); if (!fs.existsSync(folder)) return false; } catch { return false; }
  return fs.readdirSync(folder).some(name => { if (!name.endsWith('.json') || name.endsWith('.result.json')) return false; try { return readJson(path.join(folder, name))?.type !== 'shutdown'; } catch { return false; } });
}
// Whether a daemon starting now has anything to do. A login service started on a machine on
// no team, with no leave to deliver, exits at once, before it connects to anything.
export const peerWanted = () => onTeam() || leaveUnheard() || queued();
// 0.1.5 and earlier had peer mode on and off, and their daemon honours a shutdown only while
// the saved setting says off. It is written for them alone; this version never reads it.
const forOlderDaemons = () => { try { savePeerSettings({ enabled: false }); } catch { /* A newer daemon stops anyway. */ } };
// Stops a stale daemon and, while this machine is on a team or has a leave to deliver,
// starts this copy's. True when one was started.
export async function restartStale({ waitMs = 10000 } = {}) {
  if (!stale(live(Date.now()))) return false;
  forOlderDaemons(); sendPeerCommand({ type: 'shutdown' });
  for (const until = Date.now() + waitMs; Date.now() < until && (live(Date.now()) || lockHeld());) await pause(200);
  if (live(Date.now()) || lockHeld()) refuse(STALE);
  if (!onTeam() && !leaveUnheard()) return false;
  spawnDaemon(); return true;
}

// Each member's machine: its box name and the bots its owner shares. Mine are read here;
// a teammate's are what the daemon last heard, which stay in state.json after it stops. A
// teammate on a build from before bots, or never heard from, has no box name and no bots.
function machines(me) {
  const saved = readState(), heard = new Map(), mine = thisMachine();
  if (me && saved?.key === me.key) for (const t of Array.isArray(saved.teams) ? saved.teams : []) for (const m of Array.isArray(t?.members) ? t.members : []) if (typeof m?.key === 'string') heard.set(m.key, { box: cleanBox(m.box), bots: cleanBots(m.bots) });
  return { mine, of: key => key === me?.key ? mine : heard.get(key) ?? { box: null, bots: [] } };
}
// A team closed since the daemon's last heartbeat (solo.mjs) is not listed from it.
const kept = t => !teamClosed(t?.id);
export function peerStatus(now = Date.now()) {
  const state = live(now), me = (() => { try { return ids.loadIdentity(); } catch { return null; } })(), machine = machines(me);
  const offline = () => roster.teams().filter(t => me && t.members.some(m => m.key === me.key && !m.removed)).map(t => ({ id: t.id, name: t.name, founder: t.founder, role: t.members.find(m => m.key === me.key)?.role ?? 'member',
    members: t.members.filter(m => !m.removed).map(m => ({ key: m.key, fingerprint: m.key.slice(0, 8), name: sanitize(m.name, 64), role: m.role, online: false, path: null, lastSeen: null })),
    channels: t.channels.filter(row => row.members.includes(me.key)).map(row => ({ id: row.id, name: row.name, members: row.members })) }));
  return {
    running: Boolean(state), stale: stale(state), pid: state?.pid ?? null, key: me?.key ?? null, fingerprint: me?.fingerprint ?? null, name: me?.name ?? null, box: machine.mine.box, error: state?.error ?? null,
    teams: (state?.teams?.filter(kept) ?? offline()).map(t => ({ ...t, members: (t.members ?? []).map(m => ({ ...m, ...machine.of(m.key) })) })), counters: state?.counters ?? { direct: 0, relayed: 0, failed: 0 },
  };
}
const nameOf = key => sanitize(roster.teams().flatMap(t => t.members).find(m => m.key === key)?.name ?? key.slice(0, 8), 64);
const team = record => record.team ? { team: true } : {};
// Whether I trust a teammate, read once per key per listing; the TUI shows a
// trusted sender's text without secret masking. Trust is about display and paths only.
function trustLookup() {
  const seen = new Map();
  return key => { if (typeof key !== 'string' || !key) return false; if (!seen.has(key)) seen.set(key, peerPolicy(key).trusted === true); return seen.get(key); };
}
// Questions I answered stay in Chats for a week.
const RECENT_MS = 7 * 24 * 3600 * 1000;
// A thread as chat messages, oldest first: {from: 'me' | 'peer' | 'note', peer, name, kind, text, at, trusted}.
// A team ask sent to several teammates is one message; a held reply shows until it is sent.
export function threadMessages(threadId) {
  const lines = thread(threadId), out = [], trusted = trustLookup(), mine = new Map(), theirs = new Map();
  // A message that came or went with pictures names them under its text.
  for (const ask of asks()) if (ask.threadId === threadId && ask.pictures) mine.set(ask.text, sentPictures(ask).pictures);
  for (const record of records()) if (record.threadId === threadId && record.pictures?.length) theirs.set(record.text, gotPictures(record).pictures);
  lines.forEach((line, index) => {
    const text = sanitize(line.text, Infinity), base = { peer: line.peer ?? null, name: line.peer ? nameOf(line.peer) : null, kind: line.kind, at: line.at, trusted: trusted(line.peer) };
    if (line.dir === 'local') { if (!lines.slice(index + 1).some(next => next.dir !== 'local')) out.push({ ...base, from: 'me', held: true, blocked: line.kind === 'blocked', text }); return; }
    if (line.kind === 'rejected') { out.push({ ...base, from: 'note', text: line.dir === 'out' ? text === 'discarded' ? 'You did not send a reply.' : text === 'result discarded' ? 'You did not send the result.' : 'You declined.' : 'Declined.' }); return; }
    const from = line.dir === 'out' ? 'me' : 'peer', last = out.at(-1);
    const pictures = ['ask', 'handoff'].includes(line.kind) ? (from === 'me' ? mine : theirs).get(line.text) : null;
    const body = pictures ? `${text}\n${pictures.unsent ? `Pictures not sent: ${pictures.text}\n${pictures.unsent}` : `Pictures: ${pictures.text}`}` : text;
    if (from === 'me' && last?.from === 'me' && !last.held && last.kind === line.kind && last.text === body) return;
    out.push({ ...base, from, text: body, ...(pictures ? { pictures } : {}) });
  });
  return out;
}
// The pictures of a message for a row and a thread: {list: [{name, size}], count: '2 pictures',
// size: '1.5 MB' (all of them), text: 'a.png (1.2 MB), b.png (340 KB)'}, and on one I sent,
// unsent: why they did not go.
function pictureRows(list) {
  const rows = (Array.isArray(list) ? list : []).slice(0, 8).map(row => ({ name: sanitize(row?.name, 120), size: Number.isFinite(row?.size) ? row.size : 0 }));
  return { list: rows, count: countText(rows.length), size: sizeText(rows.reduce((sum, row) => sum + row.size, 0)), text: rows.map(row => `${row.name} (${sizeText(row.size)})`).join(', ') };
}
const sentPictures = ask => { const unsent = ask.pictures ? unsentLine(ask.pictures, ask.name) : null; return ask.pictures?.list?.length ? { pictures: { ...pictureRows(ask.pictures.list), ...(unsent ? { unsent } : {}) } } : {}; };
const gotPictures = record => record.pictures?.length ? { pictures: pictureRows(record.pictures) } : {};
// A message from the message box with the pictures it names copied for the daemon
// (pictures.mjs). Only these three commands carry pictures, and only through here: the
// command line, a model's draft and the local A2A endpoint never attach a file. A message
// over a limit is refused with one line before anything is sent.
export function withPictures(command) {
  if (!isObject(command) || !['ask', 'handoff', 'teamAsk'].includes(command.type) || typeof command.text !== 'string') return command;
  const { text, pictures } = attachPictures(command.text);
  return pictures ? { ...command, text, pictures } : command;
}
// Files from this computer for a session on another computer of mine (files.mjs). A message
// typed to that session that names files or folders here offers to send them with it:
// { entries, count, bytes, keys, line }, or { entries, refused } when they are over a limit or
// cannot be read, or null when it names none. /send names them one by one (offerPaths). The
// owner may send anything he can read: both computers are his. stageFiles copies them for the
// daemon once he said yes, and returns what the remoteFiles command takes.
export function offerFiles(text) {
  const entries = pathsInText(text);
  if (!entries.length) return null;
  try { const found = collectFiles(entries); return { entries, count: found.files.length, bytes: found.bytes, keys: found.keys, line: offerLine(found) }; }
  catch (error) { return { entries, refused: error.message }; }
}
export function offerPaths(list) {
  const entries = namedPaths(list), found = collectFiles(entries);
  return { entries, count: found.files.length, bytes: found.bytes, keys: found.keys, line: offerLine(found, { message: false }) };
}
export const stageFiles = offer => stageCollected(collectFiles(offer.entries));
// Peer items for the board and the Team view, newest first. Each carries trusted
// for the teammate it is with, request (the wire kind) for a message I received, and
// bot when the question is for a shared bot: theirs on one I sent, mine on one I received.
// A row's text is its start; whole: every text whole, as elu peers prints them.
export function peerItems({ whole = false } = {}) {
  const items = [], trusted = trustLookup(), short = text => sanitize(text, whole ? Infinity : 400), got = records();
  for (const record of got) {
    const state = record.task.status.state, base = { peer: record.peer, name: sanitize(record.name ?? nameOf(record.peer), 64), project: record.project, threadId: record.threadId, root: record.root, requestId: record.requestId, taskId: record.task.id, state, request: record.kind, trusted: trusted(record.peer), ...(record.room ? { room: record.room } : {}), ...(record.bot ? { bot: record.bot } : {}), ...gotPictures(record) };
    if (state === TaskState.SUBMITTED && record.waiting) items.push({ id: `incoming:${record.task.id}`, kind: 'incoming', text: short(record.text), at: record.createdAt, ...(record.team ? { team: true } : {}), ...base });
    else if (state === TaskState.WORKING && record.reply && !record.reply.discarded) items.push({ id: `held:${record.task.id}`, kind: 'held', text: short(record.reply.text), question: short(record.text), at: record.reply.at, blocked: record.reply.blocked, pathsCut: record.reply.pathsCut === true, problems: record.reply.problems.map(p => p.kind), ...base });
    // A message I took stays in its thread, a handoff I work on too: my agent
    // on it, my reply, or a run that failed.
    else if ([TaskState.SUBMITTED, TaskState.WORKING].includes(state) && !record.waiting) items.push({ id: `answering:${record.task.id}`, kind: 'answering', text: short(record.text), at: record.createdAt, ...team(record), ...base });
    else if (Date.now() - Date.parse(record.createdAt) > RECENT_MS) continue;
    else if (state === TaskState.COMPLETED && record.reply?.sentAt) items.push({ id: `replied:${record.task.id}`, kind: 'replied', text: short(record.reply.text), question: short(record.text), at: record.reply.sentAt, pathsCut: record.reply.pathsCut === true, ...team(record), ...base });
    // One that failed here says why, as this computer's own session says it (failure.mjs); one that failed before 0.1.20 kept only what its sender was told.
    else if (state === TaskState.FAILED) items.push({ id: `failed:${record.task.id}`, kind: 'failed', text: short(record.text), reason: short(record.failure ?? record.task.status.message?.parts?.map(part => part.text ?? '').join(' ') ?? ''), at: record.task.status.timestamp ?? record.createdAt, ...(typeof record.why === 'string' ? { why: short(record.why) } : {}), ...team(record), ...base });
    else if (state === TaskState.REJECTED) items.push({ id: `declined:${record.task.id}`, kind: 'declined', text: short(record.text), at: record.task.status.timestamp ?? record.createdAt, ...team(record), ...base });
  }
  for (const draft of drafts().filter(row => row.state === 'draft')) {
    items.push({ id: `draft:${draft.id}`, kind: 'draft', peer: null, name: sanitize(draft.to, 64), project: draft.project ?? null, text: short(draft.question), at: draft.createdAt, state: 'draft', threadId: draft.threadId ?? null, root: draft.root ?? null, taskId: draft.taskId ?? null, trusted: false });
  }
  const pushAsk = ask => {
    const base = { peer: ask.to, name: sanitize(ask.name, 64), project: ask.project, at: ask.createdAt, state: ask.state, threadId: ask.threadId, root: ask.root ?? undefined, taskId: ask.chatTaskId ?? undefined, trusted: trusted(ask.to), ...(ask.pathsCut ? { pathsCut: true } : {}), ...(ask.room ? { room: ask.room } : {}), ...(ask.bot ? { bot: ask.bot } : {}), ...sentPictures(ask) };
    // A result that waits for my y (holdResult) sits with my held replies; a sent one is no row.
    if (ask.kind === 'result') { if (ask.state === 'review') items.push({ id: `held:result-${ask.id}`, kind: 'held', result: true, text: short(ask.text), question: short(got.filter(row => row.threadId === ask.threadId && row.peer === ask.to).sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)).at(-1)?.text ?? ask.text), ...base, state: 'held', blocked: ask.blocked === true, pathsCut: ask.pathsCut === true, problems: (ask.problems ?? []).map(p => p.kind) }); return; }
    if (['pending', 'submitted', 'working', 'held'].includes(ask.state)) items.push({ id: `asked:${ask.id}`, kind: 'asked', text: short(ask.text), ...base, ...(ask.deliveredAt ? { deliveredAt: ask.deliveredAt } : {}), ...(ask.startedAs ? { startedAs: sanitize(ask.startedAs, 80) } : {}) });
    // A result that came later (takeResult) is the newest word in the thread, so the row shows
    // it, also when the answer before it already continued a chat. Once a chat went on with
    // what the row shows, the thread stays listed for a week, marked continued: c has nothing
    // left to do there, and Sessions shows no row for it (peerRow in lib/board.mjs).
    else if (ask.state === 'answered') {
      const waits = !ask.continued || Boolean(ask.result) && !ask.resultContinuedAt, wentOn = Date.parse((ask.result ? ask.resultContinuedAt : ask.continuedAt) ?? ask.answer?.at ?? ask.createdAt);
      if (waits || Date.now() - wentOn <= RECENT_MS) items.push({ id: `answer:${ask.id}`, kind: 'answer', text: short(ask.result?.text ?? ask.answer?.text), question: short(ask.text), ...base, at: ask.result?.at ?? ask.answer?.at ?? ask.createdAt, ...(ask.result ? { result: true } : {}), ...(waits ? {} : { continued: true }) });
    }
    else if (ask.state === 'expired') items.push({ id: `expired:${ask.id}`, kind: 'expired', text: short(ask.text), ...base });
    else if (['rejected', 'failed'].includes(ask.state)) items.push({ id: `rejected:${ask.id}`, kind: 'rejected', text: short(shownReason(ask) ?? ask.text), question: short(ask.text), ...base });
  };
  const groups = new Map();
  for (const ask of asks().filter(row => !row.dismissed)) {
    if (ask.group) groups.set(ask.group, [...(groups.get(ask.group) ?? []), ask]); else pushAsk(ask);
    // One that waits on the teammate's computer says what it waits for there (applyTask).
    if (!ask.group && ask.state === 'submitted' && ask.waits && items.at(-1)?.id === `asked:${ask.id}`) items.at(-1).note = short(ask.waits);
  }
  // A team ask is one thread until a teammate takes it, then that teammate's.
  for (const [group, rows] of groups) {
    const taken = rows.filter(row => ['working', 'held', 'answered'].includes(row.state));
    if (taken.length) { taken.forEach(pushAsk); continue; }
    const first = rows[0], open = rows.filter(row => ['pending', 'submitted'].includes(row.state));
    const base = { id: `team:${group}`, peer: null, name: 'team', team: true, ...(first.room ? { room: first.room } : {}), project: first.project, at: first.createdAt, threadId: first.threadId, root: first.root ?? undefined, taskId: first.chatTaskId ?? undefined, trusted: false, ...sentPictures(first) };
    if (open.length) items.push({ ...base, kind: 'asked', text: short(first.text), state: open.some(row => row.state === 'submitted') ? 'submitted' : 'pending' });
    else if (rows.every(row => row.state === 'expired')) items.push({ ...base, kind: 'expired', text: short(first.text), state: 'expired' });
    else items.push({ ...base, kind: 'rejected', text: short(rows.map(row => row.reason).find(Boolean) ?? first.text), question: short(first.text), state: 'rejected' });
  }
  // A teammate's standup that waits for the owner's y (standup.mjs): one item a round.
  for (const row of waitingStandups()) items.push({ id: `standup:${row.id}`, kind: 'standup', peer: row.peer, name: row.name, project: null, text: row.question ? `asks every session: ${row.question}` : 'asks every session for a standup update', sessions: row.sessions, at: row.at, state: 'waiting', trusted: trusted(row.peer) });
  return items.sort((a, b) => Date.parse(b.at ?? 0) - Date.parse(a.at ?? 0));
}
// The whole text of a held reply or a held result, by its item id, for the owner to edit
// before it goes (a row of peerItems carries its start only). null once it no longer waits.
export function heldText(id) {
  const ref = String(id ?? '').replace(/^held:/, '');
  if (ref.startsWith('result-')) { const held = getAsk(ref.slice(7)); return held?.kind === 'result' && held.state === 'review' ? held.text : null; }
  const record = getRecord(ref);
  return record?.reply && !record.reply.sentAt && !record.reply.discarded && record.task.status.state === TaskState.WORKING ? record.reply.text : null;
}
// Teammates' Tasks for one of this machine's projects, and whether its own are told (plans.mjs).
export const teammateTasks = (root, now = Date.now()) => teammatePlans(root, now);
// Teammates' sessions in the repositories of one of this machine's projects (cards.mjs):
// { repos: [{repoId, name, at}], people: [{ peer, name, box, online, heardAt, sessions }] }.
export const teammateSessions = (root, now = Date.now()) => cardsIn(root, now);
// The clones a project's folder holds, as the daemon last found them (cards.mjs).
export const projectClones = root => savedProjectClones(root);
// The repositories a project's Kanban boards are for, as the daemon last found them (cards.mjs):
// the clones its folder holds and those its recent sessions work in, by repository id.
export const projectRepoIds = root => [...new Set([...savedLocalRepos().values()].filter(row => row.roots.includes(root)).map(row => row.repoId))];
// Whether a project is kept off the team board (/share off, or a share from here with status off).
export const boardKeptOff = root => projectOff(root);
export const taskSharing = root => planSharing(root);
// For a project whose Tasks reach a board through someone else's share: { team, by }, else null.
export const taskBoardBy = root => boardBy(root);
// /share off keeps a project's Tasks off the team board, though a teammate shares the same
// repository; /share on puts it back. A project shared from here has its status switched too.
export function taskBoard(root, on) {
  if (typeof on !== 'boolean') refuse('Say on or off.');
  return shareStore.setBoardOff(root, !on);
}
export function teamAgents(now = Date.now()) {
  const state = live(now), status = peerStatus(now), mine = Array.isArray(state?.rows) ? state.rows : [], seen = new Map();
  for (const t of status.teams) for (const m of t.members) if (m.key !== status.key && !seen.has(m.key)) seen.set(m.key, m);
  // A teammate's saved rows are shown only while they are connected; they resend on connect.
  return [...seen.values()].map(m => ({ peer: m.key, name: m.name, online: m.online, rows: m.online ? overlaps(mine, remoteStatus(m.key)?.rows ?? []) : [] }));
}

const TYPES = ['ask', 'teamAsk', 'channelSet', 'teamLeave', 'teamRemove', 'review', 'handoff', 'approve', 'discard', 'accept', 'work', 'continue', 'mute', 'unmute', 'trust', 'untrust', 'peerSetting', 'join', 'joinCancel', 'mineAuto', 'shutdown', ...REMOTE_COMMANDS, ...TEAM_COMMANDS];
export function sendPeerCommand(command) {
  if (!isObject(command) || !TYPES.includes(command.type)) refuse('Unknown peer command.');
  const id = `${Date.now()}-${crypto.randomUUID()}`;
  atomic(peerFile('commands', `${id}.json`), { ...command, at: new Date().toISOString() });
  return { id };
}
export async function awaitCommand(id, timeoutMs = 30000) {
  if (!/^[A-Za-z0-9-]{1,64}$/.test(id ?? '')) refuse('Unknown command.');
  const file = peerFile('commands', `${id}.result.json`), until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    noSymlinks(file);
    if (fs.existsSync(file)) { const result = readJson(file); fs.rmSync(file, { force: true }); if (!result.ok) refuse(result.error); return result.result; }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  refuse('The peer daemon did not answer. Check elu peers.');
}

export function identity({ create = false, name } = {}) {
  if (create) return ids.createIdentity({ name });
  if (name !== undefined) return ids.renameIdentity(name);
  return ids.identity();
}
export const exportIdentity = () => ids.exportIdentity();
export const importIdentity = (code, options) => ids.importIdentity(code, options);
export const createTeam = name => roster.createTeam(ids.identity(), name);
// A team of mine that nobody else was ever on is closed once I am on a team somebody else is
// on (solo.mjs): the daemon does it as a join lands, and the app once as it opens. The two
// lines are what the app and the shell say about it.
export { closeSoloTeams, closedLine, teamCount, teamsLine } from './solo.mjs';
import { teamClosed } from './solo.mjs';
// Leaving a team and removing a teammate, written to the log here, for when the daemon cannot
// start (no networking packages). The daemon tells teammates when it next connects to them: a
// leave is noted as unheard, so the daemon runs for it once it can. Otherwise the app and CLI
// send the teamLeave and teamRemove commands, so they are told at once.
export function leaveTeam(teamId) {
  const { op, team: state } = roster.leaveOp(ids.identity(), teamId); shareStore.forgetTeam(teamId); forgetTeamAccess(teamId);
  roster.noteUnheard(teamId, op.id);
  return { team: state.id, name: state.name };
}
export function removeMember(teamId, key) {
  const { team: state, member } = roster.removeOp(ids.identity(), teamId, key);
  return { team: state.id, name: state.name, key: member.key, member: sanitize(member.name, 64) };
}
// For the CLI and the app. This machine is on the team, so the daemon is started for it when
// it is not running (a stale one is restarted), and the teammates online now are told at once.
// told is false when no teammate took a leave (the daemon keeps running until one does), and
// for any change written here because the daemon could not start (daemon is false then).
// Once this machine is on no team with nothing left to tell, the daemon stops: stopping is
// true then.
export async function teamChange(command) {
  if (!isObject(command) || !['teamLeave', 'teamRemove'].includes(command.type)) refuse('Unknown team change.');
  let up = false;
  try { await ensurePeer(); up = true; } catch (error) { if (error.message === STALE) throw error; }
  if (up) return { told: true, ...await awaitCommand(sendPeerCommand(command).id, 30000), daemon: true };
  const done = command.type === 'teamLeave' ? leaveTeam(command.team) : removeMember(command.team, command.key);
  return { ...done, told: false, daemon: false, stopping: !onTeam() && !leaveUnheard() && stopPeer() };
}
// The daemon runs from here on: started, or a stale one restarted, and waited for, so the
// one running announces the code's topic and whoever reports the invite sees it running.
// root: the folder the invite is made in, after it was shared with the team: the code names
// the project of the team it is (invitedProject), so whoever joins with it joins that one.
export async function createInvite(teamId, { root = null, ...options } = {}) {
  await ensurePeer();
  const project = invitedProject(teamId, root);
  return invites.createInvite(ids.identity(), teamId, { ...options, ...(project ? { project } : {}) });
}
// Through the daemon. With none running, one is started for the join and keeps running
// once this machine is on the team; when the join fails it stops by itself.
export const JOIN_CANCELLED = 'Join cancelled. You did not join.';
export const JOIN_NO_DAEMON = 'ELU could not start its network helper on this computer, so nobody was looked for. Try again.';
export const JOIN_NO_ANSWER = 'The network helper of ELU on this computer stopped answering, so the join was given up. Try again.';
// signal: Esc in the app or Ctrl-C in the shell stops the join at once.
// The daemon looks for timeoutMs; once it has found their computer it keeps trying to connect for CONNECT_MS in all.
// The join names this process (pid): the daemon ends a join whose asker is gone, so one never
// goes through with nobody there. endJoins() ends them at once, for the app as it quits.
const underWay = new Set();
export function endJoins() { for (const giveUp of [...underWay]) { try { giveUp(); } catch { /* The daemon ends it when it sees this process gone. */ } } }
export async function joinTeam(code, { timeoutMs = 60000, signal, startMs = 20000 } = {}) {
  invites.parseInvite(code);
  if (!networkInstalled()) refuse(MISSING);
  ids.identity();
  const restarted = await restartStale(), { id } = sendPeerCommand({ type: 'join', code, pid: process.pid });
  if (!restarted && !live(Date.now()) && !lockHeld()) { dropShutdowns(); spawnDaemon(); }
  // The daemon answers a join it gave up on in plain words. Only a daemon that never ran is
  // silent: that is said after 20 seconds (startMs) without one, as what it is, and the join
  // is ended, so a daemon that starts later does not join by itself.
  const file = peerFile('commands', `${id}.json`), answer = peerFile('commands', `${id}.result.json`), until = Date.now() + Math.max(timeoutMs, CONNECT_MS) + 25000;
  // Whatever ends the wait here ends the join: one not read yet is taken back, and a daemon that has it is told to stop.
  // True when no daemon had read it, so there is nothing to wait for.
  let gave = null;
  const giveUp = () => gave ??= (() => { let unread = true; try { fs.rmSync(file); } catch { unread = false; } try { sendPeerCommand({ type: 'joinCancel' }); } catch { /* Nothing to tell. */ } return unread; })();
  let seen = Date.now(), looked = 0, cancelledAt = null;
  underWay.add(giveUp);
  try {
    for (;;) {
      const now = Date.now(); noSymlinks(answer);
      if (fs.existsSync(answer)) { const result = readJson(answer); fs.rmSync(answer, { force: true }); if (!result.ok) refuse(result.error); return result.result; }
      if (cancelledAt === null && (signal?.aborted || gave !== null)) {
        // A join that went through in the same moment stays, and is answered above as the join it is.
        cancelledAt = now; if (giveUp()) refuse(JOIN_CANCELLED);
      } else if (cancelledAt !== null) { if (now - cancelledAt > 3000) refuse(JOIN_CANCELLED); }
      else {
        if (now - looked >= 250) { looked = now; if (live(now)) seen = now; else if (now - seen > startMs) { giveUp(); refuse(`${JOIN_NO_DAEMON} See ${peerFile('daemon.log')}.`); } }
        if (now > until) { giveUp(); refuse(`${JOIN_NO_ANSWER} See ${peerFile('daemon.log')}.`); }
      }
      await pause(100);
    }
  } finally { underWay.delete(giveUp); }
}
// The line that counts while a join waits: what the daemon says it is doing now (looking,
// connecting, trying again, going through another computer), the seconds, and the key that
// cancels. width: the row it must fit, in a shell.
export function joinLine(seconds, cancel, width = Infinity, now = Date.now()) {
  const join = live(now)?.join;
  return joinWait(isObject(join) ? { stage: join.stage, via: typeof join.via === 'string' ? sanitize(join.via, 60) : null } : null, seconds, cancel, width);
}

const BIN = fileURLToPath(new URL('../../bin/elu-code.mjs', import.meta.url));
const daemonArgs = (bin = BIN) => [process.execPath, bin, 'peer', '--daemon'];
// Starts the daemon detached, the same way startConductor does, while this machine is on a
// team or has a leave no teammate has heard; it keeps running when the app closes, so teammates can reach this machine. A daemon
// of another version is restarted. True when one was started. Resolving, not importing,
// keeps the networking packages out of the TUI process.
const networkInstalled = () => { try { import.meta.resolve('hyperswarm'); import.meta.resolve('hyperdht'); return true; } catch { return false; } };
export async function startPeer() {
  if (!networkInstalled()) refuse(MISSING);
  ids.identity();
  if (await restartStale()) return true;
  if (!onTeam() && !leaveUnheard()) return false;
  dropShutdowns();
  if (live(Date.now()) || lockHeld()) return false;
  spawnDaemon(); return true;
}
// startPeer, then waits for the daemon's first heartbeat, so a start failure shows here and
// not only in the log.
export async function ensurePeer({ waitMs = 20000 } = {}) {
  const started = await startPeer();
  for (const until = Date.now() + waitMs; Date.now() < until && !live(Date.now());) await pause(200);
  if (!live(Date.now())) refuse(onTeam() || leaveUnheard() ? `The peer daemon did not start. See ${peerFile('daemon.log')}.` : 'No team yet. Create one with elu team create NAME, or join one with elu join CODE.');
  return started;
}
function spawnDaemon(bin = BIN) {
  mkdir(peerDir());
  const log = peerFile('daemon.log'); noSymlinks(log);
  if (fs.existsSync(log) && fs.statSync(log).size > 1024 * 1024) fs.truncateSync(log, 0);
  const out = fs.openSync(log, 'a', 0o600);
  try { const [node, ...args] = daemonArgs(bin); spawn(node, args, { cwd: os.homedir(), env: process.env, detached: true, stdio: ['ignore', out, out] }).unref(); }
  finally { fs.closeSync(out); }
}
// A stop a moment ago may have left a shutdown the daemon has not read yet.
function dropShutdowns() {
  const folder = peerFile('commands');
  try { noSymlinks(folder); if (!fs.existsSync(folder)) return; } catch { return; }
  for (const name of fs.readdirSync(folder).filter(name => name.endsWith('.json') && !name.endsWith('.result.json'))) {
    try { const file = path.join(folder, name); if (readJson(file)?.type === 'shutdown') fs.rmSync(file, { force: true }); } catch { /* Read by the daemon already. */ }
  }
}
function lockHeld() {
  try { const file = peerFile('peer.lock'); noSymlinks(file); if (!fs.existsSync(file)) return false; return sameProcess(readJson(file)) === true; } catch { return false; }
}
// Stops the daemon, for elu uninstall and elu peer uninstall. It starts again when the app
// opens, or an elu peer command runs, on a machine that is still on a team. True when one was
// running.
export function stopPeer() {
  const state = live(Date.now());
  if (!state && !lockHeld()) return false;
  if (stale(state)) forOlderDaemons();
  sendPeerCommand({ type: 'shutdown' }); return true;
}

// For elu update: stops the running daemon and, once it has exited, starts the one in bin, the
// copy just installed, while this machine is on a team or has a leave to deliver. It waits:
// a daemon still running ignores a second one, and startPeer drops a shutdown the daemon has
// not read yet, so a start right after a stop would leave the old code running.
// Returns 'restarted', 'stopped' (nothing to run now), 'none' (none was running) or 'stuck'.
export async function restartPeer({ bin = BIN, waitMs = 20000 } = {}) {
  const state = live(Date.now());
  if (!state && !lockHeld()) return 'none';
  forOlderDaemons(); sendPeerCommand({ type: 'shutdown' });
  for (const until = Date.now() + waitMs; Date.now() < until && (live(Date.now()) || lockHeld());) await pause(200);
  if (live(Date.now()) || lockHeld()) return 'stuck';
  if (!onTeam() && !leaveUnheard()) return 'stopped';
  dropShutdowns(); spawnDaemon(bin); return 'restarted';
}

// Login service. run(bin, args) loads or unloads it; tests pass their own and never load.
const LABEL = 'dev.elu-code.peer';
const xml = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const runDefault = (bin, args) => { const r = spawnSync(bin, args, { encoding: 'utf8', timeout: 15000 }); if (r.status !== 0) refuse(`${bin} could not load the service.`); };
export function servicePath({ platform = process.platform, home = os.homedir(), env = process.env } = {}) {
  if (platform === 'darwin') return path.join(onDiskPath(path.join(home, 'Library', 'LaunchAgents')), `${LABEL}.plist`);
  if (platform === 'linux') return path.join(onDiskPath(path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'systemd', 'user')), 'elu-code-peer.service');
  refuse('Starting at login works on macOS and Linux only.');
}
export function installService({ platform = process.platform, home = os.homedir(), env = process.env, run = runDefault, lasting = isInstalled({ env, home }) } = {}) {
  const file = servicePath({ platform, home, env }), args = daemonArgs();
  // A login service names this copy's files, so it is written only by the installed command.
  // A copy a package runner fetched (npx and the like) sits in a cache that gets cleared.
  if (!lasting) refuse(`Install ELU first, then start it at login: ${BY_HAND}`);
  const keep = Object.fromEntries(['PATH', 'XDG_CONFIG_HOME', 'HOME'].filter(name => env[name]).map(name => [name, name === 'PATH' ? cleanPath(env[name]) : env[name]]));
  if (platform === 'darwin') {
    const log = peerFile('daemon.log');
    atomic(file, `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n  <key>Label</key><string>${LABEL}</string>\n  <key>ProgramArguments</key>\n  <array>\n${args.map(arg => `    <string>${xml(arg)}</string>`).join('\n')}\n  </array>\n  <key>EnvironmentVariables</key>\n  <dict>\n${Object.entries(keep).map(([k, v]) => `    <key>${k}</key><string>${xml(v)}</string>`).join('\n')}\n  </dict>\n  <key>RunAtLoad</key><true/>\n  <key>StandardOutPath</key><string>${xml(log)}</string>\n  <key>StandardErrorPath</key><string>${xml(log)}</string>\n</dict>\n</plist>\n`);
    run('launchctl', ['bootstrap', `gui/${process.getuid()}`, file]);
  } else {
    atomic(file, `[Unit]\nDescription=ELU peer network\n\n[Service]\nExecStart=${args.map(unitArgument).join(' ')}\n${Object.entries(keep).map(([k, v]) => unitEnvironment(k, v)).join('\n')}\nRestart=on-failure\n\n[Install]\nWantedBy=default.target\n`);
    run('systemctl', ['--user', 'daemon-reload']);
    run('systemctl', ['--user', 'enable', '--now', 'elu-code-peer.service']);
  }
  return { file };
}
export function uninstallService({ platform = process.platform, home = os.homedir(), env = process.env, run = runDefault } = {}) {
  const file = servicePath({ platform, home, env });
  noSymlinks(file); if (!fs.existsSync(file)) return { file, removed: false };
  try {
    if (platform === 'darwin') run('launchctl', ['bootout', `gui/${process.getuid()}`, file]);
    else run('systemctl', ['--user', 'disable', '--now', 'elu-code-peer.service']);
  } catch { /* It may not be loaded; the file still goes. */ }
  fs.rmSync(file, { force: true }); return { file, removed: true };
}
