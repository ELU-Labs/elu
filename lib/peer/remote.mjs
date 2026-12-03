import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { EluCodeError, atomic, fileLines, hash, homeOrAbove, isHomeFolder, isObject, mkdir, noSymlinks, personalDirectory, readJson, refuse, within } from '../util.mjs';
import { changeSettings, firstWords, messageTitle, nameProblem, ownCommitStop, readTask, setTitle, taskDir, taskTitle, tasks } from '../state.mjs';
import { finished } from '../task-head.mjs';
import { inTimeOrder, runSteps, endedSteps, stoppedTurns } from '../run-activity.mjs';
import { conductorStatus, enqueue, sendCommand } from '../conductor.mjs';
import { addToRequest, pendingRequests, removeRequest, requestsStamp, supersededRequests, typedRequest, typedFront, sendTypedNow } from '../workspace.mjs';
import { activity, chatFiles, conversationEntries, newestEvents, wroteIt, readMarks, modelLabel, modelWaiting, projectSnapshot, registeredProjects, learnArchived, reportedModels, savedProjectName, sessionModel, sessionWire, viewTask } from '../projects.mjs';
import { sessionChanges } from '../diff.mjs';
import { pullsStamp } from '../pulls.mjs';
import { listSchedules, runSchedule } from '../schedules.mjs';
import { repoId } from './shares.mjs';
import { clonesIn } from './cards.mjs';
import { cleanWait, sessionWait, waitOf } from '../waiting.mjs';
import { folderRemote, ownFolder, sessionFolders, withNewestOwned } from '../kanban-repos.mjs';
import { SCRIPT_TOOL, approvalsStamp, pendingApprovals, answerApproval } from '../approvals.mjs';
import { keepOffer, keepRule } from '../permission-rules.mjs';
import { approveTask, approvesTasks, currentTask, readMinutes, rejectTask, sessionTasks, sharedTask, waitingTask } from '../plan.mjs';
import { artifactRows, readSharedArtifacts, readStore, sharedArtifacts, storeFile } from '../artifacts.mjs';
import { CHAT_BOTS_MAX, BOT_NAME, botModelProblem, botOfKey, botOversees, everOversawCheck, getBot, listBots, oldDefaultBots, sessionBots, sessionWorker } from '../bots.mjs';
import { MODES, checkFolders, checkMode, checkPlace, defaultMode } from '../modes.mjs';
import { checkModel, modelWords, setSessionModel } from '../models.mjs';
import { AUTO_NAME, LINES as AUTO_LINES, autoOn, isAutoWord } from '../auto-model.mjs';
import { changeAgent, changeLine, effortProblem, pickedOverAuto, sessionBot } from '../agent-change.mjs';
import { modelEfforts, readAllModels } from '../bot-models.mjs';
import { CAPS } from '../vendors.mjs';
import { peerFile } from './paths.mjs';
import { sanitize } from './peerdata.mjs';
import { hereName, remoteError } from './failure.mjs';
import { peerBox } from './settings.mjs';
import { EDIT_UPDATE } from './reach-text.mjs';
import { teams } from './roster.mjs';
import { autoAtHome, teamAccess } from './access.mjs';
import { accessTeams, autoIn } from './intake.mjs';
import { SLOT, commonTeams, slotsWith, teamOf, toldRoots } from './project-share.mjs';
import { getRecord } from './taskstore.mjs';
import { longText, stagedText } from './texts.mjs';
import { addFolder, setBots, setPermissions } from '../runner.mjs';
import { isMyComputer } from './my-computers.mjs';
import { LOG_ROWS_DEFAULT, LOG_ROWS_MAX, NEEDS_NEWER, NEW_REMOTE_COMMANDS, NOT_MY_COMPUTER, OWNER_WORD_FULL, REMOTE_METHODS, SETTINGS_PARTS, START_FIELDS, TITLE_MAX, asOwnerMark } from './remote-methods.mjs';
import { checkChange as checkDecisionChange, updateTask as updateOwnerTask } from '../owner-decisions.mjs';
import { AGENT_KINDS, AGENT_STATES, SUMMARY_MAX, agentThread, sessionAgents } from '../session-agents.mjs';
import { scanSecrets } from './secrets.mjs';
import { cleanTopAgents } from '../agent-spend.mjs';
import { PIECE, checkInbox, dropOutgoingFiles, filesLine, inboxRoot, landFiles, landedText, pieces, stagedFiles, takePiece } from './files.mjs';
import { hostStandup, hostStandupRead, hostStandupStop, readWhole } from './standup.mjs';
import { closeSession, endedAs, heldBySession, lastActivity, readBoard, reopenSession, rowSince, sessionArchived, sessionClosed, sessionPlace, waitsCheck } from '../kanban.mjs';
import { answerCheck, checkView, taskView } from '../owner-check.mjs';
import { cleanChecklist } from '../checklist.mjs';
import { cleanJobsWire, jobsWire, sessionJobsNow } from '../jobs.mjs';
import { stopLongWork } from '../long-work.mjs';
import { blockedRows } from '../blocked.mjs';
import { deleteSession, unpushedText, unpushedWork } from '../session-delete.mjs';
import { boardAct, boardOf, cleanBoard } from './remote-board.mjs';
import { standupOpen } from '../standup.mjs';
import { unreviewedLines } from '../pull-reviews.mjs';

// Sessions of a shared project on another computer (docs/peer-network.md, "A shared project").
// Every computer on a team sees the sessions of each project of that team it has too, on every
// other computer that has it, and works on them: one (the viewer) starts a session on another
// (the host), writes to one, answers it, renames, archives or deletes it, and the host sends
// back what happens in it as numbered events. The viewer folds them into one file per session
// and the app draws that. It is the same for every computer, whoever owns it: nothing reaches a
// project here that is not shared with that computer's team, and what acts on one runs under
// that project's access rules here (/access): Auto runs it now; Manual waits for the owner here.
export const UPDATE = name => `${name} needs to update ELU to run sessions from here.`;
// A computer on a build that cannot list its sessions yet.
export const UPDATE_LIST = name => `Update ELU on ${name} to see its sessions here.`;
// Refused to a computer that shares no project with this one. The name is kept for older code.
export const NOT_MINE = 'Only computers on a project with this one can do this.';
// What a computer is told when the project's access here is not Auto and what it asked cannot
// wait for a yes (a rename, an archive, an answer). It is this computer's half of the line: the
// one that asked puts this computer's name before it ("@devbox: This project ..."). A folder
// above the home folder is never Auto, so its line does not offer that.
export const BY_HAND = 'This project takes its work by hand. Do it there, or set /access to Auto there.';
export const BY_HAND_HOME = 'Its project holds its whole home folder, where work is always by hand. Do it there.';
const byHand = root => homeOrAbove(root) && !isHomeFolder(root) ? BY_HAND_HOME : BY_HAND;
// A new session with files from a teammate's computer, in a project that takes its work by hand
// here: its files would land before the owner says yes, so none is taken.
export const FILES_BY_HAND = 'This project takes its work by hand, so a new session from another computer takes no files here. Start it with the text only.';
// A message typed into a new session that still waits for that yes.
export const NOT_YET = 'It has not started: it waits for a yes there. Write to it once it has.';
// A start or a message that waits for that yes, as its row there shows it.
export const WAITS_YES = at => `Waits for a yes on ${at}.`;
// What /mine says now: there is nothing to mark.
export const NO_MINE = 'Every computer on a project works the same: there is nothing to mark.';
// What an ELU from before this answers when this computer is not marked as its own there.
export const OLDER_HOST = name => `Update ELU on ${name} to work on its sessions from here.`;
// A computer of mine on a build that cannot take a message longer than one line on the link.
export const LONG_UPDATE = name => `${name} needs to update ELU to get a message this long.`;
// A computer of mine on a build that cannot take files yet.
export const FILES_UPDATE = name => `${name} needs to update ELU to receive files.`;
// A computer on a build that keeps no mark of the bot that oversees the sessions (oversee in its hello): its note would read there as the owner's words.
export const OVERSEE_UPDATE = name => `Update ELU on ${name} so the bot that oversees your sessions can write to its sessions from here.`;
// A computer of mine on a build that reads no model's name in a message: it would send the whole text as one and keep the old model.
export const MODEL_UPDATE = name => `Update ELU on ${name} to change its model from here.`;
// Files never go to a session that answers another computer's message in its thread there.
export const NOT_OWN_SESSION = "That session answers another computer's message. Files go only to the project's own sessions.";
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// A session there that has not started: there is nothing to rename or archive yet.
const NOT_STARTED = 'This session has not started yet. Try again once it has.';
const HEX64 = /^[0-9a-f]{64}$/;
// A message to a session on another computer of mine is of any length. One that fits one line
// on the link travels in its request; a longer one (longText in texts.mjs) goes ahead of it in
// elu.text.put pieces, and the request names it (longText: { id, size, sha256 }). ELU 0.1.19
// and earlier took 16000 characters. A chat entry and the diff of a session there reach the
// computer that follows it whole: one event carries at most CHUNK characters of text, a longer
// text goes on in the events after it (entry+, diff+), and a notification or an answer holds
// at most BATCH_BYTES of events, the rest being asked for by seq. STEP_MAX is one line of the
// activity list, as this computer shows it too.
const CHUNK = 60000, STEP_MAX = 400, BATCH_BYTES = 400 * 1024;
// How much the host keeps of each session's events, and how much a viewer keeps of its chat.
const EVENTS_KEPT = 4000, ENTRIES_KEPT = 200, STEPS_KEPT = 60, SEEN_KEPT = 600;
// What a turn did (lib/run-activity.mjs): the newest runs of the session, each with its steps.
const RUNS_KEPT = 20, PLAN_MAX = 50;
// A viewer is sent a session's newest FIRST_LOOK entries, and keeps its newest ENTRIES_KEPT.
// Neither is the end of the chat: each entry says its place in the chat (n, from 1), so the
// viewer knows how many come before its oldest one, and when its owner pages up to that one
// it asks for the OLDER_PAGE before it (elu.remote.older). They go out as the events of the
// next look, like any entry, and the viewer lets none go from then on, so paging up reaches
// the first one. An ELU from before this says no place and knows no older: what it shows is
// what it has.
const FIRST_LOOK = 80, OLDER_PAGE = 80;
// The diff of a working session is read again every DIFF_MS, and a long one less often: about
// DIFF_RATE characters of it a millisecond go over the link.
const DIFF_RATE = 25;
const PUSH_MS = 1500, DIFF_MS = 10000, KEPT_MS = 7 * 24 * 3600000, VIEWS_MAX = 200;
// The owner's messages to a session that have not run yet (held) go to a viewer every one,
// each whole (heldEvents). OLDER_HELD and OLDER_TEXT are what a viewer on ELU 0.1.28 or
// earlier reads of them: so many, so much of each. A run that waits to start with no session
// yet is listed with LISTED_TEXT of its message, so a page of the list stays within one line on
// the link; once it is followed its message comes whole. How long one may wait with no
// conductor running before it is said, and one is started again: STUCK_MS, KICK_MS.
const OLDER_HELD = 20, OLDER_TEXT = 4000, LISTED_TEXT = 4000, STUCK_MS = 15000, KICK_MS = 30000;
const HELD = ['turn', 'queued', 'starting', 'stuck', 'blocked'];
// What a running turn does with a message sent to it (takes), and the states of its answer beside the turn (lib/message-aside.mjs).
const TAKES = ['step', 'command', 'now', 'fixed', 'beside', 'soon', 'end'], ASIDE_STATES = ['running', 'answered', 'failed'];

const hostFile = (id, ext = 'json') => peerFile('remote', 'host', `${id}.${ext}`);
const viewFile = id => peerFile('remote', 'view', `${id}.json`);
const readRow = file => { try { noSymlinks(file); if (!fs.existsSync(file)) return null; const value = readJson(file); return isObject(value) ? value : null; } catch { return null; } };
const list = (folder, named = ID) => { try { noSymlinks(folder); if (!fs.existsSync(folder)) return []; return fs.readdirSync(folder).filter(name => name.endsWith('.json') && named.test(name.slice(0, -5))).map(name => name.slice(0, -5)); } catch { return []; } };
const firstLine = value => String(value ?? '').split('\n').find(line => line.trim())?.trim() ?? '';
const short = (value, max) => sanitize(value, max);
// The mark on a request, a chat entry or a message that waits, that the owner's word came through
// the bot that oversees his sessions (asOwnerMark in remote-methods.mjs), checked as it goes and comes.
const ownerMark = row => { const mark = asOwnerMark(row?.asOwner); return mark ? { asOwner: mark } : {}; };

// The name a machine goes by in lines on the other side: its box name, else its owner's name.
const called = (ctx, key) => `@${String(ctx.box?.(key) || ctx.name?.(key) || key.slice(0, 8)).replace(/[\s@]+/g, '')}`;
// The projects of the teams each computer said it has, when it last listed this one's sessions
// (elu.remote.list slots): key → Set of slots. One that never said (an ELU before 0.1.31) is
// told each team's first project only (project-share.mjs toldRoots). What each said is kept on
// disk too (peer/remote/slots/<key>.json): a daemon started again knows it before that computer
// lists again, so its first catch-ups of a session in a team's second project are not refused.
const viewerSlots = new Map();
const slotsFile = key => peerFile('remote', 'slots', `${key}.json`);
const cleanSlots = value => new Set((Array.isArray(value) ? value : []).filter(slot => typeof slot === 'string' && SLOT.test(slot)).slice(0, 256));
function slotsOf(key) {
  if (!viewerSlots.has(key)) { const kept = HEX64.test(key ?? '') ? readRow(slotsFile(key)) : null; viewerSlots.set(key, kept ? cleanSlots(kept.slots) : null); }
  return viewerSlots.get(key);
}
function keepSlots(key, slots) {
  const before = slotsOf(key);
  viewerSlots.set(key, slots);
  if (!HEX64.test(key ?? '') || before && [...before].sort().join(',') === [...slots].sort().join(',')) return;
  try { mkdir(peerFile('remote', 'slots')); atomic(slotsFile(key), { slots: [...slots] }); } catch { /* Kept in memory; said again at its next list. */ }
}
const toldTo = (ctx, key) => toldRoots(ctx.me.key, key, slotsOf(key));
// The projects here a computer sees and works on: those shared with a team we are both on that
// it has too, by root (project-share.mjs), which is none once each is kept off. A computer on
// no team with this one gets nothing. It is the same for every computer, whoever owns it.
function needSee(ctx, session) {
  if (!session?.admitted || !commonTeams(ctx.me.key, session.key).length) refuse(NOT_MINE);
  return toldTo(ctx, session.key);
}
const NOT_HERE = 'That session is not on this computer.';
// A session of a project that is not shared with that computer reads as no session at all.
const seenRoot = (roots, root) => { if (!roots.has(root)) refuse(NOT_HERE); };
// The bot that oversees the owner's sessions (lib/bots.mjs botOversees) reads every session and
// every fact on this computer, so what it holds stays here: its chat, a start of one that waits,
// its runs and replies in any session, and what it asks the owner are never listed, shown,
// followed or answered from another computer, the owner's own included, and nobody there writes
// to it. A note it sent a session is that session's, and shows as the bot's. overseers() reads
// the bots once, for one look: name → whether a bot oversees, or ever oversaw, under that name
// (lib/bots.mjs everOversaw). A chat keeps the name its bot had when it was made, so one renamed
// or removed since still stays here. A bots file that cannot be read counts every name.
export const ONLY_OWNER = name => `Only the owner writes to @${name}, on the computer it runs on.`;
// What a computer that followed such a chat before is told of it: the host's words, read there.
const OVERSEEN_CHAT = name => `The chat of @${name} stays on that computer.`;
export function overseers() { return everOversawCheck(); }
// What that bot asked the owner: marked so (oversee, lib/approvals.mjs), or asked in its turn.
const overseenAsk = (oversees, item) => item?.oversee === true || oversees(botOfKey(item?.role));
// This computer as the others call it: its box name, else its owner's name.
const hereAt = ctx => { let box = null; try { box = ctx.boxName?.() ?? null; } catch { box = null; } return `@${String(box || ctx.me.name || '').replace(/[\s@]+/g, '') || 'that-computer'}`; };
// How this computer takes what key asks of a session in the project at root: the teams of that
// project we are both on (accessTeams in intake.mjs, as a teammate's message is decided), and
// whether every one of them is set to Auto with root as its project. The home folder is Auto
// only where its owner allowed that in so many words (autoAtHome in access.mjs), and a folder
// above it never is.
function handling(ctx, key, root) {
  const ids = accessTeams(root, commonTeams(ctx.me.key, key));
  return { ids, auto: homeOrAbove(root) ? autoAtHome(root, ids) : autoIn(root, ids) };
}
// What acts on a session here: the project is shared with that computer, and it is Auto here.
function needAct(ctx, session, root) {
  seenRoot(needSee(ctx, session), root);
  if (!handling(ctx, session.key, root).auto) refuse(byHand(root));
}
// The project here a Kanban request from another computer is about, by its id there: one
// shared with it, else none.
function boardRepo(ctx, session, params) {
  const roots = needSee(ctx, session);
  const repo = isObject(params) && PROJECT.test(params.project ?? '') ? registeredProjects().find(row => projectKey(row.root) === params.project && roots.has(row.root)) : null;
  return repo ?? refuse('That project is not on this computer.');
}
// A mode another computer asks for here, kept within this computer's own default: Full access
// and approvals stay this computer's (lib/modes.mjs). One the owner marked here as his own
// (lib/peer/my-computers.mjs) starts it as he asked there, Full access included.
const cappedMode = (wanted, key) => { if (isMyComputer(key)) return wanted; const own = defaultMode(); return MODES.indexOf(wanted) <= MODES.indexOf(own) ? wanted : own; };
// What only the owner's own computers may ask here (lib/peer/remote-methods.mjs): every other
// computer, a teammate's, is refused it plainly, before anything here is looked up.
const needMine = session => { if (!isMyComputer(session?.key)) refuse(NOT_MY_COMPUTER); };

// ---- Host: the machine the session runs on ----

// Every session followed from another computer here, by its row. The daemon reads them every
// tick, and a computer that followed a hundred sessions has a hundred rows: on 2026-12-02 108
// rows (2.6 MB) were read about every 1.4 s. A row is parsed again only when its file changed,
// as a view is (viewedForReads): each save is a new file (atomic), so its inode changes. The
// rows are shared between reads, so a reader never changes them; hostTick changes a copy.
const hostCache = new Map();
const hosted = () => {
  const seen = new Set(), rows = [], folder = peerFile('remote', 'host'), file = id => path.join(folder, `${id}.json`);
  for (const id of list(folder)) {
    seen.add(id);
    let stat; try { stat = fs.lstatSync(file(id)); } catch { hostCache.delete(id); continue; }
    const key = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
    let kept = hostCache.get(id);
    if (kept?.key !== key) { kept = { key, row: readRow(file(id)) }; hostCache.set(id, kept); }
    rows.push(kept.row);
  }
  for (const id of hostCache.keys()) if (!seen.has(id)) hostCache.delete(id);
  return rows.filter(row => row && row.id && HEX64.test(row.machine ?? ''));
};
const saveHosted = row => { mkdir(peerFile('remote', 'host')); atomic(hostFile(row.id), row); };
function hostedFor(session, id) {
  if (!ID.test(id ?? '')) refuse('Choose a session.');
  const row = readRow(hostFile(id));
  // Another machine's session reads as no session at all.
  if (!row || row.machine !== session.key) refuse('That session is not on this computer.');
  return row;
}
// The projects here shared with that computer, as registered here.
const sharedRepos = (ctx, session) => { const roots = needSee(ctx, session); return registeredProjects().filter(repo => roots.has(repo.root)); };
// Where a session from another computer starts here, of the projects shared with it: the one a
// team we are both on set with /access, else the only one. With several and none set, that
// computer picks among them (elu.remote.folders). Never a project not shared with it.
function whereFor(ctx, session) {
  const repos = sharedRepos(ctx, session);
  for (const id of commonTeams(ctx.me.key, session.key)) {
    const root = teamAccess(id)?.root, repo = root && repos.find(row => row.root === root);
    if (repo) return { repo, team: true, repos };
  }
  return { repo: repos.length === 1 ? repos[0] : null, team: false, repos };
}
const realHome = () => { try { return fs.realpathSync(os.homedir()); } catch { return path.resolve(os.homedir()); } };
const homeLabel = (dir, home = realHome()) => dir === home ? '~' : within(home, dir) ? `~/${path.relative(home, dir)}` : dir;
const FOLDER = /^\/[^\u0000-\u001f\u007f]{0,4095}$/;
const PICK_LISTED = 'Pick one of the folders listed.';
// The folders a start may pick: the projects here shared with that computer.
const folderChoices = repos => repos.filter(repo => FOLDER.test(repo.root)).map(repo => ({ path: repo.root, label: short(homeLabel(repo.root), 200), name: short(projectName(repo.root), 60), project: true }));
// The project a start runs in: the folder picked there, which must be one of those, else whereFor's.
function startRepo(ctx, session, folder) {
  const where = whereFor(ctx, session);
  if (folder != null) {
    if (typeof folder !== 'string' || !FOLDER.test(folder)) refuse(PICK_LISTED);
    return where.repos.find(repo => repo.root === folder) ?? refuse(PICK_LISTED);
  }
  return where.repo ?? refuse(where.repos.length ? 'Pick the project to start it in.' : 'No project here is shared with that computer.');
}
const projectName = root => savedProjectName(root) ?? path.basename(root);
// A tick of hostTick finds each project once (tickRepos), not once for every session it looks at.
let tickRepos = null;
const repoOf = root => {
  if (tickRepos?.has(root)) return tickRepos.get(root);
  const repo = registeredProjects().find(row => row.root === root) ?? null;
  tickRepos?.set(root, repo); return repo;
};
// The session's task id, once the conductor started its first message.
function taskOf(row) {
  if (row.taskId) return { taskId: row.taskId, request: null };
  let request = null; try { request = pendingRequests(row.root).find(value => value.id === row.requestId) ?? null; } catch { /* Read again next tick. */ }
  if (request?.taskId) return { taskId: request.taskId, request };
  // The conductor lets a finished request go after a while: the session's own record says which it was.
  if (!request) { try { const repo = repoOf(row.root), found = repo && tasks(repo).find(task => task.origin?.mine === true && task.origin.remoteId === row.id); if (found) return { taskId: found.id, request: null }; } catch { /* Read again next tick. */ } }
  return { taskId: null, request };
}
// The inbox a start with files made (startWithFiles) for a session that never began: its request
// was refused or cancelled here before it started. It goes once the waiting requests and the
// sessions were both read and neither has it, so a read that failed never takes a session's files.
function dropUnstartedInbox(row, repo) {
  if (!ID.test(row.id ?? '')) return;
  let dir; try { dir = path.join(inboxRoot(), `${projectKey(row.root)}-${row.id}`); if (!fs.existsSync(dir)) return; } catch { return; }
  try {
    if (pendingRequests(row.root).some(value => value.id === row.requestId)) return;
    if (tasks(repo).some(task => task.origin?.mine === true && task.origin.remoteId === row.id)) return;
    fs.rmSync(dir, { recursive: true, force: true });
  } catch { /* Looked at again next tick. */ }
}
function appendEvents(row, events) {
  if (!events.length) return [];
  const file = hostFile(row.id, 'jsonl'), at = new Date().toISOString(), out = events.map(event => ({ seq: ++row.seq, at, ...event }));
  mkdir(peerFile('remote', 'host')); noSymlinks(file);
  fs.appendFileSync(file, out.map(event => JSON.stringify(event)).join('\n') + '\n', { mode: 0o600 });
  // A long session keeps its newest events; a viewer that was away longer catches up from the
  // oldest kept. The file is copied a line at a time: it may be larger than one string.
  if (row.seq - (row.first ?? 1) > EVENTS_KEPT * 1.5) {
    const from = row.seq - EVENTS_KEPT + 1, tmp = `${file}.${crypto.randomUUID()}.tmp`, fd = fs.openSync(tmp, 'wx', 0o600);
    let first = null;
    try { for (const line of fileLines(file)) { const seq = seqOf(line); if (seq === null || seq < from) continue; first ??= seq; fs.writeSync(fd, `${line}\n`); } } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
    row.first = first ?? row.seq + 1;
  }
  row.bytes = fs.statSync(file).size;
  return out;
}
// bytes: the size of the events file when the row was last saved (appendEvents). A file of
// another size holds events the row never kept (the daemon stopped, or the save failed, after
// they were written): their seqs are taken, so the next ones go after them, and what holds one
// value (the state, the approvals, the Task, the changes, what waits) is said again after them,
// as it is now. A viewer that took them, or catches up through them, ends on what is true.
function unkept(row) {
  if (!Number.isSafeInteger(row.bytes)) return;
  const file = hostFile(row.id, 'jsonl'); let size = 0;
  try { noSymlinks(file); size = fs.statSync(file).size; } catch { return; }
  if (!size || size === row.bytes) return;
  let last = row.seq; for (const line of fileLines(file)) { const seq = seqOf(line); if (seq !== null && seq > last) last = seq; }
  if (last > row.seq) { row.seq = last; const seen = row.seen ??= {}; for (const field of ['state', 'approvals', 'plan', 'diff', 'waiting', 'message']) seen[field] = ''; }
  row.bytes = size;
}
// Each line of the events file starts with its seq (appendEvents), read without parsing the line.
const seqOf = line => { const seq = Number(/^\{"seq":(\d{1,15})[,}]/.exec(line)?.[1] ?? NaN); return Number.isSafeInteger(seq) ? seq : null; };
// The events of a session after seq `after`, oldest first, one at a time.
function* eventsAfter(row, after = 0) {
  const file = hostFile(row.id, 'jsonl');
  try { noSymlinks(file); } catch { return; }
  for (const line of fileLines(file)) {
    const seq = seqOf(line);
    if (seq === null || seq <= after) continue;
    try { const value = JSON.parse(line); if (isObject(value) && value.seq === seq) yield value; } catch { /* A line cut by a crash: left out. */ }
  }
}
// A text as the events that carry it: the first in an event of its own kind, the rest in the
// ones after it. No piece ends between the two halves of one character.
function chunks(text) {
  const out = [];
  for (let at = 0; at < text.length;) { let end = Math.min(text.length, at + CHUNK); const code = text.charCodeAt(end - 1); if (end < text.length && code >= 0xd800 && code <= 0xdbff) end--; out.push(text.slice(at, end)); at = end; }
  return out.length ? out : [''];
}
function spread(type, item, field) {
  const [head, ...rest] = chunks(String(item[field] ?? ''));
  return [{ type, ...item, [field]: head, ...(rest.length ? { more: true } : {}) }, ...rest.map((text, index) => ({ type: `${type}+`, [field]: text, ...(index < rest.length - 1 ? { more: true } : {}) }))];
}
// What the viewer shows about the session now: its state and the parts that are compared
// with what was sent before. Entries and steps are sent once each, by a key of their own.
// here: this computer's key, which a message typed here is said to be typed on. oversees: as
// overseers gives it, read once a tick. looks: what this tick's looks made of each session (sessionLook).
// holds: its turn works and its diff was read since its work or its repository last changed
// (hostTick): it is not read again only because DIFF_MS went by.
function hostView(row, now, previous, here = null, oversees = overseers(), looks = new Map(), { holds = false } = {}) {
  const repo = repoOf(row.root);
  if (!repo) return { state: { state: 'gone', error: 'The project is no longer open on that computer.' } };
  const { taskId, request } = taskOf(row);
  if (taskId && !row.taskId) row.taskId = String(taskId);
  // What a start of the owner's own computer set (startExtras) goes on the session once it is here,
  // and the session is looked at again after it.
  if (taskId && isObject(row.apply)) { applyStart(repo, String(taskId), row); looks.delete(`${row.root}\0${taskId}`); }
  if (!taskId && oversees(request?.bot)) return { state: { state: 'gone', error: OVERSEEN_CHAT(request.bot) } };
  if (!taskId) {
    if (!request) dropUnstartedInbox(row, repo);
    // One that waits to start says what for (lib/waiting.mjs): a free slot here, or a time. A
    // schedule's run goes by the name it takes, as the list says.
    const title = short(runTitle(request, row.text), 80), message = request ? { message: { text: String(request.goal ?? '') } } : {};
    const waits = waitOf(request, now); if (waits) return { state: { state: 'starting', error: null, title, waits, since: { at: request.queuedAt ?? request.createdAt } }, ...message };
    // One that waits for the owner's yes here (Manual, needAct) says so. yes: it is that and no
    // failure, so the viewer never says to send it again; an ELU up to 0.1.33 reads only the words.
    const waiting = request && ['blocked', 'waiting'].includes(request.state);
    return { state: { state: request ? waiting ? 'blocked' : 'starting' : 'stopped', error: waiting ? short(request.state === 'waiting' ? waitsHere() : remoteError(null, request.reason), 400) : null, ...(request?.state === 'waiting' ? { yes: true } : {}), title, ...(request ? { since: { at: request.queuedAt ?? request.createdAt } } : {}) }, ...message };
  }
  // A session deleted here (lib/session-delete.mjs) is gone, as one whose project closed is.
  if (!fs.existsSync(taskDir(repo, taskId))) return { state: { state: 'gone', error: 'The session was deleted on that computer.' } };
  // A session followed here by two ids (two rows) is looked at once a tick for both (looks):
  // what a look reads of it and makes of it is the same for each (sessionLook). Only the place
  // its viewer paged up to, the count beside the turn that place gives, and its diff are its own.
  const sessionKey = `${row.root}\0${taskId}`;
  if (!looks.has(sessionKey)) looks.set(sessionKey, sessionLook(repo, taskId, row.root, now, oversees));
  const look = looks.get(sessionKey);
  if (look.gone) return { state: look.gone };
  const { task, every } = look;
  // From the newest FIRST_LOOK entries, or from the place the viewer paged up to (row.from).
  const start = Math.max(0, Math.min(every.length - FIRST_LOOK, Number.isSafeInteger(row.from) ? row.from - 1 : Infinity));
  // A quick answer of Auto model's (quick) reads as an answer beside the turn does: its header, and ELU's line when it was handed up.
  const entries = every.slice(start).map((entry, index) => ({ n: start + index + 1, role: short(entry.role, 80), at: entry.at ?? null, text: short(entry.text, Infinity), ...(entry.lead ? { lead: true } : {}), ...(entry.bot ? { bot: short(entry.bot, 30) } : {}), ...(entry.failed ? { failed: true } : {}), ...(entry.quiet ? { quiet: true } : {}), ...(entry.shell ? { shell: true } : {}), ...(entry.during ? { during: true } : {}), ...((entry.aside || entry.told || entry.quick) && entry.line ? { line: true } : {}), ...((entry.aside || entry.quick) && entry.update ? { update: true } : {}), ...(entry.beside ? { beside: true } : {}), ...typedOn(entry, here), ...wroteIt(entry), ...(entry.during ? readMarks(entry) : {}), ...(entry.whileWorking ? { whileWorking: true } : {}), ...askedOn(entry), ...ownerMark(entry) }));
  // beside: how many of its newest rows marked beside were answered beside the turn that works
  // now (lib/message-aside.mjs). An entry is sent once, so its own mark outlives that turn; this count does not.
  const besideNow = entries.filter(entry => entry.beside).length;
  // The reviews of its bots go after its entries, as the look made them (sessionLook).
  entries.push(...look.reviews);
  const state = { ...look.state, ...(besideNow ? { beside: besideNow } : {}), ...look.since };
  // The diff is read again at most every DIFF_MS while the session works (a long one less
  // often, as all of it is sent), and once when it stops. It is what this computer's own
  // Changes view shows: what the session itself changed, branch by branch, whole, new files
  // too. Where this process cannot hold a new file, each one over 64,000 bytes goes as its
  // end, and says so. It is read once more when a pull request of the session becomes known,
  // and once by an ELU whose rule for what a session changed is newer than the one that read
  // it last (the 2 the mark starts with): what the other computer holds is then the old count.
  const mark = `2:${task.state}:${task.runs?.length ?? 0}:${task.activeRole ?? ''}:${task.kind === 'conversation' ? 0 : pullsStamp(task.worktree)}`;
  let diff = previous?.diff ?? null;
  if (task.kind !== 'conversation' && (mark !== row.diffMark || (task.state === 'running' && !holds && now - (row.diffAt ?? 0) > Math.max(DIFF_MS, (row.diffSize ?? 0) / DIFF_RATE)))) {
    // A session followed here by two ids (two rows) has its diff read once for both (diffsRead).
    const key = `${row.root}\0${task.id}`, kept = diffsRead.get(key);
    if (kept?.mark === mark && now >= kept.at && now - kept.at < DIFF_MS) { diff = kept.diff; row.diffSize = kept.diff.patch.length; }
    else try {
      const read = whole => short(sessionWire(repo, task.id, { whole }), Infinity);
      let text; try { text = read(true); } catch { text = read(false); }
      diff = { summary: diffSummary(text), patch: text }; row.diffSize = text.length;
      diffsRead.set(key, { mark, at: now, diff });
    }
    catch { diff = previous?.diff ?? null; }
    row.diffAt = now; row.diffMark = mark;
  }
  return { state, entries, steps: look.steps, runs: look.runs, approvals: look.approvals, plan: look.plan, diff, waiting: look.waiting };
}
// What a look makes of a session's history. A long session has thousands of messages, runs
// and reviews, and one that works is looked at every tick: what is made of them is kept with
// the record viewTask gives (the same frozen record until one of its files changes) and the
// names of the bots that oversee (oversees.key), frozen, as every look shares it. A record
// that is not frozen, or a check with no key, is worked out again each time.
const histories = new WeakMap(), chatsSent = new WeakMap();
const keptFor = (oversees, value) => typeof oversees?.key === 'string' && Object.isFrozen(value) ? oversees.key : null;
// The session's whole chat as it is sent: what the bot that oversees the sessions said here stays here (overseers); a note it sent goes, as its.
function chatOf(repo, task, oversees) {
  const chat = conversationEntries(repo, task, { all: true, shared: true }), key = keptFor(oversees, chat), kept = key === null ? null : chatsSent.get(chat);
  if (kept?.key === key) return kept.every;
  const every = chat.filter(entry => !(oversees(entry.bot) && !entry.overseer));
  if (key !== null) chatsSent.set(chat, { key, every: Object.freeze(every) });
  return every;
}
// reviews: the reviews of its bots, as entries. stepRuns: the runs its steps are read from.
// own: its runs of the model and its bots, and the turns the owner stopped, in the order they
// ended; logs: the logs they name. dir: the session's folder.
function lookHistory(task, dir, oversees) {
  const key = keptFor(oversees, task), kept = key === null ? null : histories.get(task);
  if (kept?.key === key && kept.dir === dir) return kept;
  // A review of a bot is part of what the session shows: its summary and what it found, at the
  // time it was given. One saved before reviews kept their time (ELU up to 0.1.19) goes at the
  // end of the bot's run that gave it, where that bot's runs and reviews pair one to one; else
  // with none, and the viewer puts it after the entry before it.
  const reviewAt = review => { if (review.at) return review.at; const theirs = (task.reviews ?? []).filter(row => row.role === review.role), runs = (task.runs ?? []).filter(run => run.role === review.role); return theirs.length === runs.length ? runs[theirs.indexOf(review)]?.at ?? null : null; };
  const reviews = [];
  for (const review of task.reviews ?? []) {
    const who = String(review.role ?? '').startsWith('bot:') ? review.role.slice(4) : null, result = review.result ?? {};
    const comments = (result.comments ?? []).map(comment => `${comment.severity ?? 'note'}: ${comment.body ?? ''}`);
    if (who && !oversees(who) && (result.summary || comments.length)) reviews.push({ role: `@${who} · review ${review.round ?? ''}`.trim(), at: reviewAt(review), text: short([result.summary ?? '', ...comments].filter(Boolean).join('\n'), Infinity), bot: who, ...wroteIt(review) });
  }
  // The runs of the bot that oversees the sessions, and their steps, stay here (overseers).
  // With none of them, the steps are read from the record's own runs, as the window reads them.
  const overseen = run => oversees(botOfKey(run?.role)), all = task.runs ?? [], others = all.filter(run => !overseen(run)), stepRuns = others.length === all.length ? all : others;
  // Each run of the model and its bots, the one in progress too, with what it did. A turn the
  // owner stopped is among them (task.stops, lib/runner.mjs), once: a run kept as a stop too is
  // the run (stoppedTurns). A run that ended is sent as it ended: a call it left running was cut there.
  const ended = run => Date.parse(run.at ?? '') || 0;
  const own = [...all, ...stoppedTurns(task).map(run => ({ ...run, stopped: true }))].filter(run => typeof run.logFile === 'string' && path.dirname(run.logFile) === dir && !run.standup && !overseen(run) && (run.role === 'lead' || String(run.role).startsWith('bot:'))).sort((a, b) => ended(a) - ended(b));
  const value = { key, dir, reviews, stepRuns, own, logs: new Set(own.map(run => run.logFile)) };
  if (key !== null) { for (const list of [reviews, stepRuns, own]) { Object.freeze(list); for (const item of list) Object.freeze(item); } histories.set(task, value); }
  return value;
}
// What a look reads of a session and makes of it, the same for every row that follows it
// (hostView): its record, its whole chat, its state but for what is each row's own, the reviews
// of its bots, its steps and runs, what waits for the owner's yes, its Task and what waits to
// run. { gone } where it reads as no session. root: its project's folder.
function sessionLook(repo, taskId, root, now, oversees) {
  // Read as the list reads it (viewTask): parsed again only once its files change, and frozen.
  // A long session's record runs to megabytes, and a busy one is looked at every tick.
  const task = viewTask(repo, taskId) ?? readTask(repo, taskId), plan = currentTask(repo, taskId);
  if (oversees(task.botChat)) return { gone: { state: 'gone', error: OVERSEEN_CHAT(task.botChat) } };
  const reply = task.state === 'needs_input' ? task.reply?.outcome === 'needs_input' ? task.reply : task.result : null;
  // What the bot that oversees the sessions said here stays here (overseers); a note it sent goes, as its.
  const every = chatOf(repo, task, oversees);
  // model: the model a message goes to now, named as this computer's own message box names it:
  // the one of the turn that works, else the one its next turn starts on. With Auto model on
  // (lib/auto-model.mjs) it is Auto model, as the box here says: ELU picks the model of each step.
  const model = (() => { try { if (autoOn(task)) return AUTO_NAME; const choice = sessionModel(repo, task, { turn: ['running', 'preparing'].includes(task.state) }); return choice ? short(modelLabel(choice, reportedModels([task])), 40) : null; } catch { return null; } })();
  // talks: the working bot a message with no @name from the viewer goes to (deliver; lib/bots.mjs
  // sessionWorker), such as @lead in a session written to it, or null for its model. Its presence
  // says this computer routes such a message; an older one sends none.
  const talks = (() => { try { return sessionWorker(task, { waiting: pendingRequests(root) }); } catch { return null; } })();
  const state = { state: task.state, title: short(taskTitle(task), 80), mode: task.permissions ?? null, place: task.place?.kind ?? 'worktree', bots: sessionBots(task), activeRole: oversees(botOfKey(task.activeRole)) ? null : task.activeRole ?? null, ...(model ? { model } : {}), talks,
    error: task.error?.message ? short(remoteError(task), 400) : null, question: reply?.question ? short(reply.question, 2000) : null, choices: Array.isArray(reply?.choices) ? reply.choices.slice(0, 8).map(choice => short(choice, 200)) : [],
    // finished: all of its work is committed (lib/task-head.mjs); the viewer lists it as done.
    ...(finished(task) ? { finished: true } : {}) };
  // held: the owner's messages that wait while this turn works: on its input for its next step
  // (lib/runner.mjs inboxFeed), or for the turn to end. The viewer's Enter sends them now
  // (elu.remote.stop, now). during: a message that went to the turn while it worked.
  let held = 0;
  try { if (['running', 'preparing'].includes(task.state)) held = pendingRequests(root).filter(item => item.state === 'queued' && String(item.continuationTaskId) === String(task.id) && typedRequest(item)).length; } catch { held = 0; }
  // waits: what the next message to it waits for before its turn starts (lib/waiting.mjs), such
  // as a free slot here, while it does not work. The viewer says it in this computer's own words.
  if (!held) { try { const waits = sessionWait(pendingRequests(root), task.id, now); if (waits) state.waits = waits; } catch { /* Said at the next look. */ } }
  if (held) state.held = held;
  // ended: how it ended, when the board here has it in Done with its Task open (endedAs). The
  // viewer's chat says it in the Task block, as this computer's does. An older viewer reads none.
  try { const ended = endedAs(readBoard(repo), task, { plan, requests: pendingRequests(root) }); if (ended) state.ended = ended; } catch { /* Said at the next look. */ }
  // blocked: the Blocked lines this computer's window shows under its last turn (lib/blocked.mjs),
  // each with the words of what only this computer can do (there). An older viewer reads none.
  try { const blocked = blockedRows(task).map(line => ({ text: short(line.text, BLOCKED_TEXT), ...(line.there ? { there: line.there } : {}) })); if (blocked.length) state.blocked = blocked; } catch { /* Said at the next look. */ }
  // The reviews of its bots, the runs its steps are read from and its own runs, as its history makes them (lookHistory).
  const dir = taskDir(repo, task.id), { reviews, stepRuns, own, logs } = lookHistory(task, dir, oversees);
  // The runs of the bot that oversees the sessions, and their steps, stay here (overseers).
  const working = oversees(botOfKey(task.activeRole));
  const steps = activity(repo, [{ ...task, runs: stepRuns, ...(working ? { activeLog: null } : {}) }], 80).filter(item => String(item.taskId) === String(task.id)).map(item => ({ at: item.at ?? null, text: short(item.text, STEP_MAX) }));
  // Only the newest RUNS_KEPT are sent, so only theirs are read: a long session has thousands.
  const runs = own.slice(-RUNS_KEPT).map(run => ({ run: runKey(run.logFile), role: short(run.role, 40), startedAt: run.startedAt ?? null, at: run.at ?? null, ...(run.stopped ? { stopped: true } : {}), steps: endedSteps(runSteps(run.logFile, { cwd: task.worktree }), Date.parse(run.at ?? '')) }));
  // silent: the run in progress prints only when it ends (lib/runner.mjs activeSilent), named by its program.
  const silent = task.activeSilent?.log && task.activeSilent.log === task.activeLog ? short(task.activeSilent.name ?? '', 40) || 'This program' : null;
  if (task.state === 'running' && !working && task.activeLog && path.dirname(task.activeLog) === dir && !logs.has(task.activeLog)) runs.push({ run: runKey(task.activeLog), role: short(task.activeRole ?? 'lead', 40), startedAt: task.activeSince ?? null, at: null, ...(silent ? { silent } : {}), steps: runSteps(task.activeLog, { cwd: task.worktree }) });
  // always: the rule a would keep on this computer, in words, where a is offered (lib/permission-rules.mjs).
  const approvals = (() => { try { return pendingApprovals({ taskId: String(task.id) }).filter(item => (!item.root || item.root === root) && !overseenAsk(oversees, item)).map(item => { const kept = keepOffer(item, task.origin)?.summary; return { id: item.id, role: item.role ?? 'lead', summary: short(item.summary, 200), at: item.at, ...(kept ? { always: short(kept, 200) } : {}) }; }); } catch { return []; } })();
  // Its artifacts go with it, with their newest data, for the viewer's Artifacts tab (read only there).
  let shared = plan ? sharedTask(plan) : null;
  if (shared?.artifacts) { try { shared = { ...shared, artifacts: sharedArtifacts(artifactRows(plan, readStore(repo, taskId))) }; } catch { /* Sent without their data. */ } }
  // While its turn works, where its row in Sessions here counts from, as the list says it
  // (summary): the start of the turn. At rest the list alone says it, so a new message is one event.
  const since = ['running', 'preparing'].includes(task.state) ? { since: rowSince(task) } : {};
  return { task, every, state, reviews, since, steps, runs: runs.slice(-RUNS_KEPT), approvals, plan: shared, waiting: heldMessages(root, task, now, oversees) };
}
// The owner's name for a session one of his own computers started here, the effort of its model
// and the models of its bots, set once the session is here, as /rename and /agent change set
// them, and then let go: what cannot be set (a bot no longer in it) is left as it is.
// The conductor queues a start with no effort and no bot models, so a session reads them from here on.
function applyStart(repo, id, row) {
  const { apply } = row; delete row.apply;
  if (typeof apply.title === 'string') { try { setTitle(repo, id, apply.title); } catch { /* It keeps the name it has. */ } }
  if (typeof apply.effort === 'string') { try { changeSettings(repo, id, task => { task.leadEffort = apply.effort; }); } catch { /* It runs at its model's own effort. */ } }
  for (const [bot, to] of Object.entries(isObject(apply.botModels) ? apply.botModels : {})) { try { changeAgent(repo, id, { bot, to }); } catch { /* That bot runs as it is saved. */ } }
}
// The owner's messages to a session here that have not run yet, oldest first, as its chat
// shows them on this computer, so the computer they were sent from never shows nothing:
// state turn (it works), starting, queued (with the conductor's reason, such as no free slot),
// stuck (no conductor runs to take it) or blocked (with why). One sent while it works also
// says what its running turn does with it (takes): step (the turn reads it at its next step),
// command (it is on the turn's input behind a running command), now (being sent now), fixed
// (the turn has it), beside (the turn takes no message, so it is answered beside the turn,
// lib/message-aside.mjs), soon (the turn has not said yet whether it takes messages) or end
// (it starts when the turn ends); stops when sending it now
// stops the running command; and aside, the answer beside the turn as its request keeps it.
// A blocked one he moved on from, with a newer message to the session, is spent and not shown,
// as on this computer (supersededRequests). Each project's requests are read once a look
// (hostTick), however many sessions of it are followed. A note of the bot that oversees the
// sessions is not his: it says whose it is (from, overseer), as its chat here shows it. What
// that bot answered beside a turn stays here (overseers), as its replies do.
const queues = new Map();
// What a message or a start that waits for the owner's yes here says there.
const waitsHere = () => { let box = null; try { box = peerBox(); } catch { box = null; } return WAITS_YES(hereName({ mine: true, box })); };
function heldMessages(root, task, now, oversees = overseers()) {
  if (!queues.has(root)) { let all = []; try { all = pendingRequests(root); } catch { all = []; } queues.set(root, all); }
  const rows = queues.get(root), own = rows.filter(row => String(row.continuationTaskId) === String(task.id) && !row.origin && !row.standupFor && !row.scheduled && ['queued', 'starting', 'blocked', 'waiting'].includes(row.state));
  if (!own.length) return [];
  const spent = new Set(supersededRequests(rows, [task])), mine = own.filter(row => !spent.has(row.id));
  const working = ['running', 'preparing'].includes(task.state);
  let conducted = true; try { conducted = working || conductorStatus(now).running; } catch { conducted = true; }
  // The running turn reads only what is at the front of the session's queue (typedFront): one
  // sent after a message that changes the session's choices (a /model with words) waits for the turn to end.
  const front = new Set(typedFront(rows, task.id, botOfKey(task.activeRole ?? '') ?? null).map(row => row.id));
  return mine.map(row => {
    const text = `${row.bot ? `@${row.bot} ` : ''}${row.goal ?? ''}`, state = row.state === 'waiting' ? 'blocked' : row.state !== 'queued' ? row.state : working ? 'turn' : !conducted && now - time(row.queuedAt ?? row.createdAt) > STUCK_MS ? 'stuck' : 'queued';
    // Once its turn is over, what the request says of that turn (after an answer beside it) no longer holds.
    const reason = row.state === 'waiting' ? waitsHere() : state === 'blocked' || state === 'queued' && row.reason && row.reason !== 'Waiting to start.' && !isObject(row.aside) ? short(row.reason, 300) : null;
    const speaker = task.state === 'running' && typedRequest(row) && !row.back && (row.bot ?? null) === (botOfKey(task.activeRole ?? '') ?? null);
    const mine = typedRequest(row) && !row.back && (row.bot ?? null) === (botOfKey(task.activeRole ?? '') ?? null);
    // A new goal of his (goalChange) is never answered beside a turn: it waits for that turn to end.
    const takes = state !== 'turn' ? null : speaker && task.activeInbox === true && front.has(row.id) ? row.turn ? row.now ? 'now' : row.fixed ? 'fixed' : 'command' : 'step' : speaker && task.activeDeaf === true ? row.goalChange ? 'end' : 'beside' : mine && task.activeInbox !== true && task.activeDeaf !== true ? 'soon' : 'end';
    const aside = takes && !oversees(row.bot) && isObject(row.aside) && ASIDE_STATES.includes(row.aside.state) ? { state: row.aside.state, ...(row.aside.state === 'answered' ? { text: short(row.aside.text, Infinity), who: short(row.aside.who ?? '', 80), at: stamp(row.aside.at) } : {}), ...(row.aside.state === 'failed' ? { error: short(row.aside.error ?? '', 300) } : {}) } : null;
    // yes: it waits for the owner's yes here. computer: the one on the shared project that sent
    // it, by its key, so no other computer reads it as its own. Both are new after 0.1.33.
    return { at: typeof row.createdAt === 'string' ? row.createdAt : null, text: short(text, Infinity), state, ...(reason ? { reason } : {}), ...(row.state === 'waiting' ? { yes: true } : {}), ...(HEX64.test(row.computer ?? '') ? { computer: row.computer } : {}), ...(typeof row.overseer === 'string' && BOT_NAME.test(row.overseer) ? { from: `@${row.overseer}`, overseer: true } : {}), ...(takes ? { takes } : {}), ...(takes === 'now' && row.reason ? { reason: short(row.reason, 300) } : {}), ...(takes && task.activeNowStops === true ? { stops: true } : {}), ...(aside ? { aside } : {}), ...ownerMark(row) };
  });
}
// A run goes by its log's name, never its path on this computer.
const runKey = file => hash(path.basename(file)).slice(0, 16);
// One step as it goes to the viewer. since: when a call that still runs started, by this
// computer's clock; the viewer counts on from it. under: a helper's step, the place in the run
// of the call that started that helper (an ELU before 0.1.26 neither sends nor reads it).
const wireStep = step => ({ kind: step.kind, text: short(step.text, Infinity), ...(step.status ? { status: step.status } : {}), ...(step.note ? { note: short(step.note, 40) } : {}), ...(step.sub ? { sub: true, ...(Number.isSafeInteger(step.under) ? { under: step.under } : {}) } : {}),
  ...(step.entries ? { entries: step.entries.slice(0, PLAN_MAX).map(entry => ({ text: short(entry.text, 400), state: entry.state })) } : {}),
  ...(Number.isFinite(step.since) ? { since: Math.round(step.since) } : {}), ...(Number.isFinite(step.seconds) ? { seconds: step.seconds } : {}),
  ...(Number.isFinite(step.tokens) ? { tokens: step.tokens, ...(step.live ? { live: true } : {}) } : {}),
  ...(step.kind === 'background' ? { count: step.count, ...(step.tasks ? { tasks: true } : {}) } : {}) });
// The counts in a line, for a computer on an ELU that shows only this line: the files and
// the lines of every branch, as the Changes view counts them.
function diffSummary(text) {
  const changes = sessionChanges(text), files = changes.files.length;
  return files ? `${files} file${files === 1 ? '' : 's'} · +${changes.added} −${changes.removed}` : 'No changes';
}
const keyOf = value => hash(JSON.stringify(value)).slice(0, 24);
const NONE_HELD = keyOf([]);
// An entry's key leaves out the model and effort that wrote it and its place in the chat, so
// an entry sent by an older ELU, which had none of them, is not sent again. It leaves out that
// it was answered beside a turn too, which stops being so when that turn ends: the row is the same one.
// The computer a message of the owner's kind was typed on (computer): the one that sent it, else
// this one. An older viewer reads none, and an entry of the agent, a bot or a shell has none.
const typedOn = (entry, here) => entry.lead || entry.bot || entry.shell || !/^You(?: |$)/.test(entry.role ?? '') ? {} : HEX64.test(entry.computer ?? '') ? { computer: entry.computer } : HEX64.test(here ?? '') ? { computer: here } : {};
// A frozen entry (a review a look keeps, sessionLook) is keyed once: a long session has hundreds.
const entryKeys = new WeakMap();
const entryKey = item => {
  const kept = entryKeys.get(item); if (kept !== undefined) return kept;
  const { model: _model, effort: _effort, n: _n, beside: _beside, ...keyed } = item, key = keyOf(keyed);
  if (Object.isFrozen(item)) entryKeys.set(item, key);
  return key;
};
// The question a reply ended on and its choices (lib/projects.mjs), apart from its text, so the
// viewer shows them under the reply once he answered, and only once while the session still
// asks it (its state says the question then). An ELU up to 0.1.65 there reads neither. With
// them in its key, an entry sent before without them goes once more, and the viewer takes them.
const askedOn = entry => {
  const question = typeof entry?.question === 'string' && entry.question.trim() ? short(entry.question, 2000) : '', choices = Array.isArray(entry?.choices) ? entry.choices.filter(choice => typeof choice === 'string' && choice.trim()).slice(0, 8).map(choice => short(choice, 200)) : [];
  return { ...(question ? { question } : {}), ...(choices.length ? { choices } : {}) };
};
// What waits to run, as events. First the list a viewer on ELU 0.1.28 or earlier reads, as it
// always went: at most OLDER_HELD of them, OLDER_TEXT of each. Where that leaves anything out,
// it is marked held and the whole list follows in held events (held+ for each CHUNK after the
// first), which such a viewer passes over.
function heldEvents(list) {
  const older = list.slice(0, OLDER_HELD).map(item => ({ ...item, text: item.text.length > OLDER_TEXT ? `${item.text.slice(0, OLDER_TEXT)}…` : item.text, ...(typeof item.aside?.text === 'string' ? { aside: { ...item.aside, text: item.aside.text.slice(0, OLDER_TEXT) } } : {}) }));
  if (keyOf(older) === keyOf(list)) return [{ type: 'waiting', list }];
  return [{ type: 'waiting', list: older, held: true }, ...spread('held', { list: JSON.stringify(list) }, 'list')];
}
// The events that tell what changed since the last look.
function diffView(row, view) {
  const seen = row.seen ??= {}, events = [];
  const digest = value => keyOf(value ?? null);
  if (digest(view.state) !== seen.state) { seen.state = digest(view.state); events.push({ type: 'state', ...view.state }); }
  // The viewer paged up past what it holds (elu.remote.older): the entries before the place
  // row.resend go out, whether or not they went once. It keeps the ones it lacks.
  if (Number.isSafeInteger(row.resend) && view.entries) {
    const again = new Set(view.entries.filter(item => item.n < row.resend).map(entryKey));
    seen.entries = (seen.entries ?? []).filter(key => !again.has(key)); delete row.resend;
  }
  for (const [kind, items] of [['entry', view.entries ?? []], ['step', view.steps ?? []]]) {
    const field = kind === 'entry' ? 'entries' : 'steps', known = new Set(seen[field] ?? []);
    for (const item of items) { const key = kind === 'entry' ? entryKey(item) : keyOf(item); if (known.has(key)) continue; known.add(key); events.push(...(kind === 'entry' ? spread('entry', item, 'text') : [{ type: kind, ...item }])); }
    // Every entry in view stays known, however far the viewer paged up, so none is sent twice.
    seen[field] = [...known].slice(-Math.max(SEEN_KEPT, items.length + 200));
  }
  // A run is sent with its first step and again when it ends; each step once, and again
  // whenever it changes (a tool call that finished, a thought still arriving). One run, one
  // mark: a second run of the same key in a view is not sent. Two that shared a mark (a run
  // kept as a stop too, lib/run-activity.mjs stoppedTurns) each undid what the other sent, and
  // every look sent a run again and wrote its row again, whole.
  if (view.runs) {
    const marks = seen.runs ?? {}, kept = {};
    for (const run of view.runs) {
      if (Object.hasOwn(kept, run.run)) continue;
      const mark = marks[run.run] ?? { meta: null, steps: [] }, meta = { run: run.run, role: run.role, startedAt: run.startedAt, at: run.at, count: run.steps.length, ...(run.stopped ? { stopped: true } : {}), ...(run.silent ? { silent: run.silent } : {}) };
      const changed = run.steps.map(wireStep).flatMap((step, n) => { const key = keyOf(step); if (mark.steps[n] === key) return []; mark.steps[n] = key; return [{ type: 'act', run: run.run, n, ...step }]; });
      mark.steps.length = run.steps.length;
      if (changed.length || digest(meta) !== mark.meta) { mark.meta = digest(meta); events.push({ type: 'run', ...meta }, ...changed); }
      kept[run.run] = mark;
    }
    seen.runs = kept;
  }
  if (view.approvals && digest(view.approvals) !== seen.approvals) { seen.approvals = digest(view.approvals); events.push({ type: 'approvals', list: view.approvals }); }
  if (view.entries && digest(view.plan) !== seen.plan) { seen.plan = digest(view.plan); events.push({ type: 'plan', plan: view.plan }); }
  if (view.diff && digest(view.diff) !== seen.diff) { seen.diff = digest(view.diff); events.push(...spread('diff', view.diff, 'patch')); }
  // What waits to run is said when it changes; a session with none says nothing until it has had one.
  if (view.waiting && digest(view.waiting) !== (seen.waiting ?? NONE_HELD)) { seen.waiting = digest(view.waiting); events.push(...heldEvents(view.waiting)); }
  // A run that waits to start: its message, whole.
  if (view.message && digest(view.message) !== seen.message) { seen.message = digest(view.message); events.push(...spread('message', view.message, 'text')); }
  return events;
}
// Each tick: every session hosted here is looked at, what changed becomes events, and the
// computer that started it gets them at once when it is connected. One that is not catches
// up when it next connects (elu.remote.since).
const views = new Map(), looked = new Map();
// The diffs read in the last DIFF_MS, by project and session number, each with the mark it was
// read at (hostView). A session can be followed by two ids, and reading a long one takes Git a while.
const diffsRead = new Map();
// A session quiet for 10 minutes is looked at every 30 s; a message to it wakes it at once (wake).
const QUIET_MS = 600000, QUIET_LOOK_MS = 30000;
// For 30 s after that it is looked at every time: what a message to it waits for is noted a
// moment after the message is saved (lib/conductor.mjs), and is said where it was sent from.
const woke = new Map();
export const wake = id => { looked.delete(id); stamps.delete(id); woke.set(id, null); };
// A look (hostView) reads the session's record and chat, its Task and artifacts, the waiting
// requests, board and activity of its project, the approvals and the bots, and runs Git for its
// diff. On 2026-12-03 a computer that followed 104 sessions, nearly all at rest, read 18 MB in
// 45 s and ran Git 50 times with nothing changed, as each was looked at again every 30 s. A row
// is now looked at again only once something a look reads changed since its last look
// (lookStamp): one made of the same things would make no event and change nothing in the row.
// While its turn works, its diff is read again when it is due (DIFF_MS) only if the session or
// its repository changed since it was read (gitStamp). One that says how long something has
// waited (a message to it, an approval, lib/waiting.mjs) is looked at every time (live). And a
// row is looked at whole every REFRESH_MS, at most REFRESHES of them a tick, for what changes no
// file named here: a vendor's program installed, a session that goes quiet for 14 days.
// stamps: row id → { stamp, at: its last look, live, diffAt, diffSize, diffInputs: its work and
// repository when its diff was last read }. diffAt and diffSize are kept here, so a row is not written
// again only because its diff was read (rowText).
const stamps = new Map(), REFRESH_MS = 1800000, REFRESHES = 4;
// A file that is not there is asked without an error: most of the files a look may read are not.
const sig = file => { try { const stat = fs.lstatSync(file, { throwIfNoEntry: false }); return stat ? `${stat.ino}:${stat.size}:${stat.mtimeMs}` : '-'; } catch { return '?'; } };
// viewTask gives the same frozen record until one of its files changes: each such record is
// one number here, never given again.
const records = new WeakMap(); let recordsMade = 0;
const recordMark = task => { if (!records.has(task)) records.set(task, ++recordsMade); return records.get(task); };
// The logs a record's runs still write: the turn's at work, and a run with no end yet.
const openLogs = new WeakMap();
function logsOpen(task) {
  if (openLogs.has(task)) return openLogs.get(task);
  const value = [...new Set([task.activeLog, ...(task.runs ?? []).filter(run => (run?.at ?? null) === null).map(run => run.logFile)])].filter(file => typeof file === 'string');
  openLogs.set(task, value); return value;
}
// What every look of a tick reads that no one session owns: this computer's key, the approvals,
// and the files of the personal folder a look reads: the projects, the bots and the ones that
// oversee (overseers, read only when a tick looks at a session), the models, Auto model's
// settings, the Claude catalog, the board's checks.
const SHARED_FILES = ['projects.json', 'bots.json', 'overseeing-bots.json', 'vendor-models.json', 'auto-model.json', 'claude-catalog.json', 'kanban-checks.json'];
function tickStamp(here) {
  const dir = personalDirectory();
  return [here ?? '', approvalsStamp(), ...SHARED_FILES.map(name => sig(path.join(dir, name)))].join('|');
}
// What a look reads of the session's project: its waiting requests and its board; and the
// newest event of each of its sessions, as only a session's own is compared (newestEvents).
// Its state folder is checked for links here, once a tick, for every record read in it.
function projectStamp(repo) {
  noSymlinks(repo.state);
  return { stamp: [requestsStamp(repo.root), sig(path.join(repo.state, 'kanban.json'))].join('|'), events: newestEvents(repo, { checked: true }) };
}
// The files beside a session's record a look reads, found once for each session: its folder
// is checked for links then, and each check only stats them. Those its chat is read from
// (chatFiles, and the answers given beside its turns, listed as asideFiles lists them, but the
// ones its record took in), its artifacts and its model's policy. Its Task and keep going are
// read with its record (viewTask).
const besideFiles = new Map();
function filesBeside(repo, id) {
  const key = `${repo.state}\0${id}`;
  if (!besideFiles.has(key)) { const dir = taskDir(repo, id); besideFiles.set(key, { aside: path.join(dir, 'aside'), files: [...chatFiles(repo, id), storeFile(repo, id), path.join(dir, 'policy.yaml')] }); }
  return besideFiles.get(key);
}
// An answer given beside a turn that its record has taken in (foldAsides: its rows in the chat,
// its runs, and folded in its own file) is read from the record from then on and never written
// again: only the others are stamped. A long session has hundreds, its whole history. One the
// record does not name is known by its file, read once (folded: name of the aside folder → names).
const foldedAsides = new WeakMap(), folded = new Map();
function takenIn(task) {
  if (!foldedAsides.has(task)) foldedAsides.set(task, new Set([...task.messages ?? [], ...task.runs ?? []].flatMap(row => typeof row?.aside === 'string' ? [row.aside] : [])));
  return foldedAsides.get(task);
}
const foldedFile = file => { try { return readJson(file)?.folded === true; } catch { return false; } };
function besideStamp(repo, task) {
  const { aside, files } = filesBeside(repo, task.id);
  let answers = ['-'];
  try {
    if (fs.lstatSync(aside, { throwIfNoEntry: false })) {
      const taken = takenIn(task), known = folded.get(aside) ?? new Set(); folded.set(aside, known);
      answers = fs.readdirSync(aside).filter(name => !taken.has(name) && !known.has(name)).flatMap(name => {
        const file = path.join(aside, name, 'answer.json'), mark = sig(file);
        if (mark !== '-' && foldedFile(file)) { known.add(name); return []; }
        return [`${name}=${mark}`];
      });
    }
  } catch { answers = ['?']; }
  return [...answers, '|', ...files.map(sig)].join(',');
}
// What a look at this row would be made from, with the record it read, or null where it is
// looked at every time: a session not started yet, one whose start sets something on it
// (apply), one its viewer paged up in (resend), or one whose record cannot be read. work: what
// of it its diff is read from (the record, the logs still written, the pull requests known),
// which with its repository (gitStamp) says whether a diff read before still holds.
// tick: { shared, project(repo) }, read once a tick.
function lookStamp(row, tick) {
  if (!row.taskId || row.apply !== undefined || row.resend !== undefined) return null;
  const repo = repoOf(row.root); if (!repo) return null;
  const project = tick.project(repo), task = viewTask(repo, row.taskId, { checked: true });
  if (!task || !Object.isFrozen(task)) return null;
  const work = [recordMark(task), task.kind === 'conversation' ? 0 : pullsStamp(task.worktree), ...logsOpen(task).map(sig)].join('\0');
  const stamp = [tick.shared, project.stamp, hostCache.get(row.id)?.key ?? '-', besideStamp(repo, task), project.events.get(String(task.id)) ?? '-', work].join('\0');
  return { stamp, task, work };
}
// The repository a working session's diff is read from, as Git keeps it: the HEAD and index of
// its folder (a worktree's are in the folder its .git file names) and of its project's.
function gitStamp(task) {
  const parts = [];
  for (const folder of [task.worktree, task.repository]) {
    if (typeof folder !== 'string' || !folder) { parts.push('-'); continue; }
    let dir = path.join(folder, '.git');
    try { if (fs.lstatSync(dir).isFile()) dir = path.resolve(folder, /^gitdir: (.+)$/m.exec(fs.readFileSync(dir, 'utf8'))?.[1]?.trim() ?? '.'); } catch { parts.push('-'); continue; }
    parts.push(sig(path.join(dir, 'HEAD')), sig(path.join(dir, 'index')));
  }
  return parts.join('|');
}
// Whether a look would read the diff of a session whose turn works again: DIFF_MS since it was
// last read, longer for a long one (hostView).
const diffDue = (row, task, now) => task.state === 'running' && task.kind !== 'conversation' && now - (row.diffAt ?? 0) > Math.max(DIFF_MS, (row.diffSize ?? 0) / DIFF_RATE);
// What a row holds that is worth writing: all of it but when its diff was last read and how
// long that was, which stamps keeps.
const rowText = row => JSON.stringify({ ...row, diffAt: undefined, diffSize: undefined });
// Whether a session followed from another computer still waits here, with nothing new: to start,
// or for an answer, a Task's approval or an approval (each is listed however old it is).
function stillWaits(row) {
  let found = null; try { found = taskOf(row); } catch { return false; }
  if (!found.taskId) return Boolean(found.request);
  let task = null; try { const repo = repoOf(row.root); task = repo ? readTask(repo, found.taskId) : null; } catch { task = null; }
  if (!task) return false;
  if (task.state === 'needs_input' || task.plan?.state === 'proposed') return true;
  try { return ['running', 'preparing'].includes(task.state) && pendingApprovals({ taskId: String(task.id) }).some(item => !item.root || item.root === row.root); } catch { return false; }
}
// The watches of sessions that computer started here (or handed off here, startedRow), which a
// build there before 0.1.66 made as a second row, by their place, when it opened one it did not
// find by that place. One on a build that follows them by their start id (started in its hello)
// asks only for that row, so the second goes: the session is looked at and sent once.
function watchedTwice(ctx, rows) {
  const at = row => `${row.machine}\0${row.root}\0${row.taskId}`, own = new Set(rows.filter(row => !row.watched && row.taskId).map(at));
  return new Set(rows.filter(row => row.watched && !row.queued && row.taskId && own.has(at(row)) && ctx.session?.(row.machine)?.remoteHello?.started === 1).map(row => row.id));
}
// The row here of a session that computer (key) started here, or handed off here to an earlier
// build: its id, kept another week. One let go after a week with nothing new is made again under
// the id that computer started it by, which the session's record keeps. null: there is none.
function startedRow(key, root, task) {
  const taskId = String(task.id), now = new Date().toISOString();
  const kept = hosted().find(row => row.machine === key && row.root === root && !row.watched && String(row.taskId ?? taskOf(row).taskId ?? '') === taskId);
  if (kept) { saveHosted({ ...kept, keptAt: now }); return kept.id; }
  const origin = task.origin;
  if (origin?.mine !== true || origin.machine !== key || !ID.test(origin.remoteId ?? '')) return null;
  const taken = readRow(hostFile(origin.remoteId));
  if (taken) return taken.machine === key ? taken.id : null;
  saveHosted({ id: origin.remoteId, machine: key, root, requestId: null, taskId, text: short(task.goal, 400), createdAt: now, updatedAt: now, seq: 0, first: 1, seen: {} });
  return origin.remoteId;
}
// A message handed off to this computer from another one is that computer's message in its
// Chats thread, whoever owns it: it is answered there, and listed here like any session of a
// shared project. Rows an earlier build made for one (handoff) are followed as they were.
export function hostTick(ctx, now = Date.now()) {
  tickRepos = new Map();
  try { tickHosted(ctx, now); } finally { tickRepos = null; }
}
function tickHosted(ctx, now) {
  const out = new Map(), looks = new Map(), here = ctx.me?.key ?? null; queues.clear();
  let oversees = null; const seers = () => oversees ??= overseers();
  for (const [key, kept] of diffsRead) if (now - kept.at >= DIFF_MS) diffsRead.delete(key);
  const rows = hosted(), twice = watchedTwice(ctx, rows), projects = new Map(), ids = new Set(rows.map(row => row.id));
  for (const id of stamps.keys()) if (!ids.has(id)) stamps.delete(id);
  const tick = { shared: tickStamp(here), project: repo => { if (!projects.has(repo.root)) projects.set(repo.root, projectStamp(repo)); return projects.get(repo.root); } };
  let refreshes = 0;
  for (let row of rows) {
    // A row is let go after a week with nothing new, unless it is a session that computer started
    // here that still waits (stillWaits): that computer has no other id to reach it by. keptAt:
    // when it was last kept so. A second row of a session that computer follows by its start id goes now.
    if (twice.has(row.id) || now - Math.max(Date.parse(row.updatedAt ?? row.createdAt), time(row.keptAt)) > KEPT_MS) {
      if (!twice.has(row.id) && !row.watched && stillWaits(row)) { row = { ...row, keptAt: new Date(now).toISOString() }; try { saveHosted(row); } catch (error) { ctx.log?.(`remote ${row.id.slice(0, 8)}: ${error.message}`); continue; } }
      else { try { for (const ext of ['json', 'jsonl']) fs.rmSync(hostFile(row.id, ext), { force: true }); } catch (error) { ctx.log?.(`remote ${row.id.slice(0, 8)}: ${error.message}`); } views.delete(row.id); looked.delete(row.id); stamps.delete(row.id); continue; }
    }
    if (woke.has(row.id)) { if (woke.get(row.id) === null) woke.set(row.id, now); else if (now - woke.get(row.id) > QUIET_LOOK_MS) woke.delete(row.id); }
    if (!woke.has(row.id) && now - Date.parse(row.updatedAt ?? row.createdAt) > QUIET_MS && now - (looked.get(row.id) ?? 0) < QUIET_LOOK_MS) continue;
    looked.set(row.id, now);
    // Nothing a look reads changed since the last one (lookStamp), and its diff is not owed.
    const kept = stamps.get(row.id); let found = null;
    try { found = lookStamp(row, tick); } catch { found = null; }
    // A diff due again whose work and repository are as they were when it was read still holds.
    const diffAt = Math.max(row.diffAt ?? 0, kept?.diffAt ?? 0), diffSize = kept?.diffSize ?? row.diffSize;
    const due = Boolean(found) && diffDue({ diffAt, diffSize }, found.task, now), inputs = due ? `${found.work}\0${gitStamp(found.task)}` : null, holds = due && inputs === kept?.diffInputs;
    if (found && kept && !kept.live && kept.stamp === found.stamp) {
      const refresh = (!due || holds) && now - kept.at >= REFRESH_MS && refreshes < REFRESHES;
      if ((!due || holds) && !refresh) continue;
      if (refresh) refreshes++;
    }
    // A look changes the row it saves: it works on a copy of its own (hosted shares its rows).
    row = structuredClone(row);
    if (diffAt) row.diffAt = diffAt;
    if (diffSize !== undefined) row.diffSize = diffSize;
    // What the look changes in the row is written (rowText): its session's number once it started,
    // what a start set on it once it is there (applyStart, let go for good), its diff's mark.
    const before = rowText(row);
    let view; try { view = hostView(row, now, views.get(row.id), here, seers(), looks, { holds }); } catch (error) { ctx.log?.(`remote ${row.id.slice(0, 8)}: ${error.message}`); stamps.delete(row.id); try { if (rowText(row) !== before) saveHosted(row); } catch { /* Written at its next look. */ } continue; }
    // Only the diff is compared with the next look: the chat is not held here between looks.
    views.set(row.id, { diff: view.diff ?? null });
    const read = (row.diffAt ?? 0) !== diffAt;
    stamps.set(row.id, { stamp: found?.stamp ?? null, at: now, live: Boolean(view.waiting?.length || view.approvals?.length || view.state?.waits || view.state?.held), diffAt: row.diffAt, diffSize: row.diffSize,
      diffInputs: read && found ? inputs ?? `${found.work}\0${gitStamp(found.task)}` : kept?.diffInputs ?? null });
    // A message that waits with no conductor running starts one, as a teammate's does (replies.mjs).
    if (view.waiting?.some(item => item.state === 'stuck') && now - (ctx.kickedAt ?? 0) > KICK_MS) { ctx.kickedAt = now; ctx.kick?.(); }
    // A row whose files cannot be written is said, and the other rows, catch-ups and lists go on.
    // It is written only when what it holds changed (rowText).
    try {
      unkept(row);
      const events = appendEvents(row, diffView(row, view));
      if (events.length) row.updatedAt = new Date(now).toISOString();
      if (rowText(row) !== before) saveHosted(row);
      if (events.length) out.set(row.machine, [...out.get(row.machine) ?? [], { id: row.id, events, last: row.seq, root: row.root }]);
    } catch (error) { ctx.log?.(`remote ${row.id.slice(0, 8)}: ${error.message}`); stamps.delete(row.id); }
  }
  for (const [key, all] of out) {
    const session = ctx.session(key);
    if (!session || session.remoteHello?.remote !== 1) continue;
    // Every computer is sent the sessions of the projects shared with it, and no other.
    const roots = session.admitted && commonTeams(ctx.me.key, key).length ? toldTo(ctx, key) : new Map(), items = all.filter(item => roots.has(item.root));
    if (items.length) session.notify('elu.remote.events', { items: batch(items) });
  }
}
// The size of an event on the link, and the events that fit one notification or answer: at
// least the first, then those that keep it within BATCH_BYTES.
const bytesOf = event => Buffer.byteLength(JSON.stringify(event));
// One notification stays well under the frame limit. What it does not hold is not sent after
// it: each session says its newest seq (last), and the viewer asks for what it lacks.
function batch(items) {
  let size = 0;
  return items.map(item => {
    const events = [];
    for (const event of item.events) { const length = bytesOf(event); if (size && size + length > BATCH_BYTES) break; events.push(event); size += length; }
    if (events.length < item.events.length) size = Infinity;
    return { id: item.id, events, last: item.last };
  });
}
// The message of a request from my other computer: in the request, or sent ahead of it in
// pieces and named by it (texts.mjs). { text, drop() }: drop() once the message was taken.
function messageOf(params, session) {
  return isObject(params?.longText) ? stagedText(session.key, params.longText) : { text: params?.text, drop() {} };
}
// A model another computer names for one agent, { vendor, model, effort }, as this computer
// saves it, or a refusal: the effort is one that model takes here (lib/bot-models.mjs).
function checkAgentModel(value, { bot = false } = {}) {
  if (!isObject(value) || typeof value.vendor !== 'string' || !CAPS[value.vendor]) refuse('A model names its vendor.');
  const model = value.model == null || value.model === '' ? null : typeof value.model === 'string' ? value.model.trim() : refuse('A model name is text.');
  const problem = bot ? botModelProblem(value.vendor, model) : null; if (problem) refuse(problem);
  const chosen = bot ? { vendor: value.vendor, model } : checkModel({ vendor: value.vendor, model });
  if (value.effort != null && (typeof value.effort !== 'string' || !modelEfforts(chosen.vendor, chosen.model).includes(value.effort))) refuse(effortProblem(chosen.vendor, chosen.model));
  return { ...chosen, effort: value.effort ?? null };
}
// What only the owner's own computers add to a start (START_FIELDS in remote-methods.mjs, and
// the effort inside its model): his name for the session, the effort of its model, the models
// of its bots, and more folders of this computer for it to read. A mandate's label an older
// computer sends is left out. From any other computer each is refused, as Full access is
// capped (cappedMode): it starts as one from that computer always did. bots: the start's bots.
function startExtras(params, key, model, bots, permissions) {
  const effort = isObject(params.model) && params.model.effort != null ? params.model.effort : null;
  if ((START_FIELDS.some(name => params[name] != null) || effort != null) && !isMyComputer(key)) refuse(NOT_MY_COMPUTER);
  if (effort != null) checkAgentModel({ ...params.model, model: model?.model ?? null });
  let title = null;
  if (params.title != null) {
    if (typeof params.title !== 'string' || !params.title.trim() || params.title.length > TITLE_MAX) refuse(`A session name is one line of up to ${TITLE_MAX} characters.`);
    title = params.title.replace(/\s+/g, ' ').trim(); const problem = nameProblem(title); if (problem) refuse(problem);
  }
  const botModels = {};
  if (params.botModels != null) {
    if (!isObject(params.botModels) || Object.keys(params.botModels).length > CHAT_BOTS_MAX) refuse('Bot models are one for each bot of the session.');
    for (const [name, value] of Object.entries(params.botModels)) {
      if (!bots.includes(name)) refuse(`@${String(name).slice(0, 30)} is not one of this session's bots.`);
      const chosen = checkAgentModel(value, { bot: true });
      botModels[name] = { vendor: chosen.vendor, ...(chosen.model ? { model: chosen.model } : {}), ...(chosen.effort ? { effort: chosen.effort } : {}) };
    }
  }
  // Folders of this computer, as /permissions folders adds them here: checked here, for the mode it starts in.
  let folders = [];
  if (params.folders != null) {
    if (!Array.isArray(params.folders) || params.folders.length > 20 || params.folders.some(dir => typeof dir !== 'string' || !FOLDER.test(dir))) refuse('Folders are a list of whole paths on that computer.');
    folders = checkFolders(params.folders, { mode: permissions });
  }
  return { title, effort, botModels, folders };
}
// What a start of the owner's own computer sets on the session once it is there (applyStart):
// his name for it, the effort of its model and its bots' models. null when there is nothing.
const startApply = wanted => wanted.title || wanted.effort || Object.keys(wanted.botModels).length ? { ...(wanted.title ? { title: wanted.title } : {}), ...(wanted.effort ? { effort: wanted.effort } : {}), ...(Object.keys(wanted.botModels).length ? { botModels: wanted.botModels } : {}) } : null;
// The model a start is queued with: its effort goes with it, for a conductor that keeps one.
// The owner's name for it and its bots' models go on the request too, so
// its first turn already runs with them (lib/conductor.mjs enqueue); apply sets them again once
// the session is here, for a conductor that started it without them.
const startModel = wanted => ({ ...(wanted.model ? { model: { ...wanted.model, ...(wanted.effort ? { effort: wanted.effort } : {}) } } : {}), ...(wanted.title ? { title: wanted.title } : {}), ...(Object.keys(wanted.botModels ?? {}).length ? { botModels: wanted.botModels } : {}) });
// What the hosted row of such a start keeps: what is set once the session is there (apply).
const startKept = wanted => { const apply = startApply(wanted); return apply ? { apply } : {}; };
// text: false for a start whose message comes with its files (startWithFiles), read once they are in.
// key: the computer that asks (startExtras).
function checkStart(params, { text = true, key = null } = {}) {
  if (!isObject(params) || !ID.test(params.id ?? '')) refuse('A session needs an id.');
  if (text && (typeof params.text !== 'string' || !params.text.trim())) refuse('Write the message first.');
  const permissions = checkMode(params.permissions), place = checkPlace(params.place ?? null, { mode: permissions });
  const model = params.model == null ? null : checkModel(params.model);
  if (!Array.isArray(params.bots ?? []) || (params.bots ?? []).length > CHAT_BOTS_MAX || (params.bots ?? []).some(name => typeof name !== 'string' || !BOT_NAME.test(name))) refuse('Bots are a list of up to five names.');
  // The helpers are this computer's bots of those names. One it does not have is said plainly.
  for (const name of params.bots ?? []) if (!getBot(name)) refuse(`@${name} is not a bot on this computer. Make it there, or start without it.`);
  // The bot that oversees the sessions is put in a session by the owner here alone: its turns
  // there would read every session and fact here on that computer's words (overseers).
  const overseeing = (params.bots ?? []).find(overseers()); if (overseeing) refuse(ONLY_OWNER(overseeing));
  // botsPicked: the bots are the owner's choice, as every start of this build says. An earlier
  // build put @reviewer in each new session by itself: @reviewer alone from it is that default.
  const bots = params.botsPicked !== true && oldDefaultBots(params.bots) ? [] : [...new Set(params.bots ?? [])];
  return { id: params.id, text: text ? params.text.trim() : null, permissions, place, model, bots, ...startExtras(params, key, model, bots, permissions) };
}
// ---- Host: the sessions of each shared project here, for the other computers on it ----
// A computer on the project sees each of its sessions here, whoever started it: the owner by
// hand, a schedule, a bot, a teammate's message, or another computer. It lists them
// (elu.remote.list) and watches one (elu.remote.watch). A watched session is read, continued,
// stopped and answered as one started from there (elu.remote.since and the rest), under the
// project's access rules here (needAct).
const REF = /^[0-9a-f]{16}:[1-9][0-9]{0,9}$/, PROJECT = /^[0-9a-f]{16}$/;
// A run here that waits to start and has no session yet, such as a schedule's run that waits
// for a free slot, is listed by its request (QREF): r and a hash of the request's id. An ELU
// from before this reads no such row and lists nothing for it.
const QREF = /^[0-9a-f]{16}:r[0-9a-f]{16}$/;
const requestRef = (project, id) => `${project}:r${hash(`request\0${id}`).slice(0, 16)}`;
export const projectKey = root => hash(`project\0${root}`).slice(0, 16);
// The id both machines give a watched session: from the viewer's key, the host's key and the session.
export function watchId(viewer, host, ref) {
  const h = hash(`watch\0${viewer}\0${host}\0${ref}`);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
// What a run that waits to start is called: a schedule's run takes the name the owner gave its
// latest run (title, lib/schedules.mjs), and anything else the first line of its message (text),
// or for a message that is only a dropped file, that file's name (messageTitle, lib/state.mjs).
const runTitle = (request, text = request?.goal) => request?.scheduleId && typeof request.title === 'string' && request.title ? request.title : messageTitle(String(text ?? '')).trim();
// A computer asks for the list every LIST_MS on its 2 s tick, so about every 4 s, and for each
// page of a long one 2 s apart: one read of the sessions here answers its next ask too. Up to
// 0.1.65 it was kept 2 s, so every ask read them all again: 44 ms each with 158 sessions, for
// lists that mostly sent nothing (2026-12-02).
const LIST_PAGE = 100, LIST_CACHE_MS = 5000, GONE_KEPT_MS = 600000, REPO_MS = 60000, SINCE_BOOT = Date.now();
const time = value => { const at = Date.parse(value ?? ''); return Number.isFinite(at) ? at : 0; };
const repoIds = new Map();
function repoIdOf(root, now) {
  const known = repoIds.get(root);
  if (known && now - known.at < REPO_MS) return known.id;
  let id = null; try { id = repoId(root); } catch { id = null; }
  repoIds.set(root, { id, at: now }); return id;
}
// When each session last changed, as this daemon saw it, and the ones that left: a viewer's
// since cursor reads only those.
const changed = new Map(), left = new Map();
let listed = null;
// own(peer, root, id): whether a handoff from peer was followed there by an earlier build.
// adopted: the hosted rows of those handoffs, by computer, root and task.
// A session such a handoff started carries the id that computer follows it by, so it is one
// session there: its hosted row's, or else the one its handoff record kept (origin.a2aTaskId).
function handoffId(origin) {
  let record = null; try { record = typeof origin.a2aTaskId === 'string' ? getRecord(origin.a2aTaskId) : null; } catch { record = null; }
  return record?.kind === 'handoff' && record.peer === origin.peer && ID.test(record.remoteId ?? '') ? record.remoteId : undefined;
}
function summary(root, project, task, approvals, timed, own = () => false, adopted = new Map(), held = null) {
  // A standup it answered (lib/standup.mjs) is not activity here either.
  const last = Math.max(time(task.activeSince), lastActivity(task));
  const asked = ['running', 'preparing'].includes(task.state) ? approvals.filter(item => String(item.taskId) === String(task.id) && (!item.root || item.root === root)) : [];
  const reply = task.state === 'needs_input' ? task.reply?.outcome === 'needs_input' ? task.reply : task.result : null, origin = task.origin;
  // A handoff an earlier build followed as the owner's (adopted) keeps its place there.
  const handoff = origin?.mine !== true && origin?.kind === 'handoff' && HEX64.test(origin.peer ?? '') && adopted.size > 0 && own(origin.peer, root, task.id);
  // A schedule's run names its schedule from its start (scheduleId); one an earlier version
  // started is known only once the schedule has kept its number (lastTaskId). One the bot that
  // oversees the sessions started (overseer) is that bot's, as Sessions here shows it.
  const started = typeof task.overseer === 'string' && task.overseer ? task.overseer : null;
  const by = origin?.mine === true || handoff ? 'mine' : origin ? 'teammate' : task.botChat || started ? 'bot' : typeof task.scheduleId === 'string' || timed.some(row => row.root === root && String(row.lastTaskId) === String(task.id)) ? 'schedule' : 'you';
  // A schedule's run whose schedule is still there has the schedule's mark (timed), as its row
  // here has, grey while that schedule is paused (timedPaused); once the schedule is deleted it
  // has none. A build from before 0.1.31 sends neither.
  const job = by === 'schedule' ? timedWire(runSchedule(root, task, timed)) : {};
  // named: somebody chose its name (the owner, its Task, the model), which /rename there opens with.
  return { ref: `${project}:${task.id}`, project, title: short(taskTitle(task), 80), ...(task.titleBy ? { named: true } : {}), state: task.state, at: new Date(last || Date.now()).toISOString(), createdAt: typeof task.createdAt === 'string' ? task.createdAt : null,
    question: reply?.question ? short(firstLine(reply.question), 200) : null, error: task.error?.message ? short(remoteError(task), 300) : null, ...(finished(task) ? { finished: true } : {}), plan: task.plan?.state === 'proposed' ? { state: 'proposed', title: short(task.plan.title, 80) } : null,
    approvals: asked.slice(0, 10).map(item => { const kept = keepOffer(item, origin)?.summary; return { id: item.id, role: item.role ?? 'lead', summary: short(item.summary, 200), at: item.at, ...(kept ? { always: short(kept, 200) } : {}) }; }), by, ...job, who: by === 'teammate' ? short(origin.name, 40) : by === 'mine' ? short(origin.name, 40) || null : by === 'bot' ? short(task.botChat || started, 30) : null,
    ...(origin?.mine === true ? { from: origin.machine, remoteId: origin.remoteId } : handoff ? { from: origin.peer, remoteId: adopted.get(`${origin.peer}\0${root}\0${task.id}`) ?? handoffId(origin) } : {}),
    // jobs: its long jobs that run now (lib/jobs.mjs), so its row there is at work as it is here.
    // kept: ELU stopped starting it by itself (lib/keep-going.mjs), so it waits for the owner there too.
    ...(jobsWire(task.jobs).length ? { jobs: jobsWire(task.jobs) } : {}), ...(task.keepStopped ? { kept: true } : {}),
    // unreviewed: a bot could not review its work (lib/pull-reviews.mjs), so the Orchestrator's wake there tells of it too.
    ...(unreviewedLines(task).length ? { unreviewed: unreviewedLines(task).slice(0, 4).map(line => short(line, 300)) } : {}),
    // parent: the session of the owner's that started it (a sub session, lib/board.mjs), so its row there is under that one too.
    ...(typeof task.parent === 'string' && /^[1-9][0-9]{0,9}$/.test(task.parent) && task.parent !== String(task.id) ? { parent: `${project}:${task.parent}` } : {}),
    // since: where its row in Sessions here counts from (rowSince), so its row there shows the same time. held: the message of the owner's its row here shows.
    since: rowSince(task, { approval: asked[0], request: held }) };
}
// What a session's row says of the schedule that runs it: that it is there (timed), and that
// it does not run on its own now (timedPaused: paused, or a one-time one that has run).
const timedWire = schedule => ({ timed: Boolean(schedule), ...(schedule && !schedule.enabled ? { timedPaused: true } : {}) });
// Every session on this computer, newest first, read at most every LIST_CACHE_MS.
function hostSessions(now = Date.now()) {
  if (listed && now - listed.at < LIST_CACHE_MS && now >= listed.at) return listed;
  let approvals = [], timed = [];
  // The chat of the bot that oversees the sessions, a start of one that waits, and what it asks are not listed (overseers).
  const oversees = overseers();
  try { approvals = pendingApprovals().filter(item => !overseenAsk(oversees, item)); } catch { /* None can be read. */ }
  try { timed = listSchedules(); } catch { /* None can be read. */ }
  const projects = [], sessions = [];
  // A handoff an earlier build followed already has an id there: sent with it, so it is one session there.
  // So does a run that computer followed while it waited to start (a watched request, queued): the session it started is that one.
  const rows = hosted(), adopted = new Map(rows.filter(row => row.handoff && row.taskId).map(row => [`${row.machine}\0${row.root}\0${row.taskId}`, row.id]));
  const followed = new Map(rows.filter(row => row.queued && row.taskId).map(row => [`${row.root}\0${row.taskId}`, row])), waiting = rows.filter(row => row.queued && !row.taskId);
  for (const repo of registeredProjects()) {
    let snap; try { snap = projectSnapshot(repo); } catch { continue; }
    const id = projectKey(repo.root);
    projects.push({ id, name: short(snap.name, 60), repoId: repoIdOf(repo.root, now), home: path.resolve(repo.root) === path.resolve(os.homedir()) });
    // A teammate's question is answered in its Chats thread there, not as a session. An
    // archived one is listed as archived for the week after its last activity, as any other,
    // and only to a computer that asks for archived sessions (elu.remote.list).
    const kept = [], held = heldBySession(snap.queue);
    // One that started since its watch last looked is known by its request.
    for (const row of waiting) { const request = row.root === repo.root ? snap.queue?.find(value => value.id === row.requestId && value.taskId) : null; if (request) followed.set(`${repo.root}\0${request.taskId}`, row); }
    // standup: false marks one a standup would not ask here (lib/standup.mjs), so the asker leaves it out.
    let board = null; try { board = readBoard(repo); } catch { board = null; }
    for (const task of snap.tasks) {
      if (['ask', 'review'].includes(task.origin?.kind) || oversees(task.botChat)) continue;
      // One the owner checked Done is in Done, not archived: it stays out of the list, as out of Sessions here.
      const closed = snap.closed?.includes(task.id) === true, archived = closed && (snap.archived ?? snap.closed).includes(task.id);
      if (closed && !archived) continue;
      // Only what a viewer shows: what works or waits now, and what changed in the last week. One older leaves the list (gone).
      const row = summary(repo.root, id, task, approvals, timed, (peer, root, taskId) => adopted.has(`${peer}\0${root}\0${taskId}`), adopted, held.get(String(task.id))?.[0] ?? null), watcher = !row.from && followed.get(`${repo.root}\0${task.id}`);
      if (watcher) Object.assign(row, { from: watcher.machine, remoteId: watcher.id });
      if (archived) row.archived = true;
      // check: it waits for the owner's check (lib/owner-check.mjs), which that computer can give.
      else if (board && waitsCheck(task) && sessionPlace(board, task, now) === 'needs') row.check = true;
      if (archived ? now - time(row.at) < KEPT_MS : ['starting', 'preparing', 'running', 'needs_input'].includes(row.state) || row.plan || row.approvals.length || now - time(row.at) < KEPT_MS) kept.push([task, row]);
    }
    // What waits to start here with no session yet, as Queued lists it here: a schedule's run
    // that waits for a free slot, a bot's chat, a teammate's handoff. Each says what it waits
    // for (lib/waiting.mjs) and its message, so my other computer shows it as this one does.
    // A teammate's question is answered in its Chats thread, and a message to a session is
    // that session's. A standup never asks it.
    for (const request of snap.queue ?? []) {
      if (!['queued', 'starting'].includes(request.state) || request.taskId || request.continuationTaskId != null || request.standupFor || ['ask', 'review'].includes(request.origin?.kind) || oversees(request.bot)) continue;
      const at = new Date(time(request.queuedAt ?? request.createdAt) || now).toISOString(), waits = request.state === 'queued' ? waitOf(request, now) : null, from = request.mine ?? null;
      // A session the bot that oversees the sessions is about to start (overseer) is that bot's.
      const theirs = Boolean(request.origin), started = typeof request.overseer === 'string' && request.overseer ? request.overseer : null;
      const by = from ? 'mine' : theirs ? 'teammate' : request.botChat || started ? 'bot' : request.scheduleId ? 'schedule' : 'you', text = String(request.goal ?? '');
      const job = by === 'schedule' ? timedWire(timed.find(row => row.id === request.scheduleId)) : {};
      sessions.push({ ref: requestRef(id, request.id), project: id, title: short(runTitle(request), 80), text: short(text.length > LISTED_TEXT ? `${text.slice(0, LISTED_TEXT)}…` : text, LISTED_TEXT + 1), state: 'starting', at, createdAt: typeof request.createdAt === 'string' ? request.createdAt : at,
        question: null, error: null, plan: null, approvals: [], by, ...job, who: by === 'teammate' ? short(request.origin.name, 40) : by === 'mine' ? short(from.name, 40) || null : by === 'bot' ? short(started ?? request.bot ?? '', 30) || null : null, repoId: null, standup: false, since: { at }, ...(waits ? { waits } : {}),
        ...(from && HEX64.test(from.machine ?? '') && ID.test(from.remoteId ?? '') ? { from: from.machine, remoteId: from.remoteId } : {}) });
    }
    // The repository each works in, as the Kanban puts it on a board (lib/kanban-repos.mjs), so
    // a viewer shows it under a project of its own that holds that repository. Read from caches
    // kept a minute, as the daemon's boards read them; the clones a project folder holds (kept
    // ten minutes) are looked for only when a session has no repository of its own. The main
    // repository such a session goes with is picked from every session of the project, archived
    // and older ones too, as the Kanban picks it.
    let folders = new Map();
    try {
      const tasks = kept.map(([task]) => task), loose = tasks.some(task => !ownFolder(repo, task, now)), clones = loose ? clonesIn(repo, now) : [];
      folders = sessionFolders(repo, clones.length > 1 ? withNewestOwned(repo, tasks, snap.tasks, now) : tasks, { clones, now });
    } catch { folders = new Map(); }
    for (const [task, row] of kept) { let found = null; try { found = folderRemote(folders.get(task.id) ?? null, now)?.repoId ?? null; } catch { found = null; } sessions.push({ ...row, repoId: found, ...(board && !standupOpen(board, task, now) ? { standup: false } : {}) }); }
  }
  sessions.sort((a, b) => b.at.localeCompare(a.at) || a.ref.localeCompare(b.ref));
  const seen = new Set();
  for (const row of sessions) { seen.add(row.ref); const digest = keyOf(row); if (changed.get(row.ref)?.digest !== digest) { changed.set(row.ref, { digest, at: now }); left.delete(row.ref); } }
  for (const ref of [...changed.keys()]) if (!seen.has(ref)) { changed.delete(ref); left.set(ref, now); }
  for (const [ref, at] of left) if (now - at > GONE_KEPT_MS) left.delete(ref);
  // What its agents spent is not worked out here: no computer is sent it (elu.remote.list). Up to
  // 0.1.61 each list read it anyway, from every run's log of the week, for nothing: 3 s of the
  // daemon's time every 3 s on a computer with one long session, while another was connected (2026-11-28).
  listed = { at: now, projects, sessions };
  return listed;
}
// The next list is read from the files again (tests, and a session this daemon just changed).
export const relist = () => { listed = null; };
// What a viewer is sent of one: the origin of a session started from it, and from no other machine.
// A session another computer started here is that computer's own there (mine, with its id), and
// to every other computer it is one started from that computer, by its name (teammate, who).
const wireRow = (row, key) => { const { from, remoteId, ...rest } = row; return from === key ? { ...rest, remoteId, who: null } : rest.by === 'mine' ? { ...rest, by: 'teammate' } : rest; };
const later = (row, after) => row.at < after.at || (row.at === after.at && row.ref > after.ref);
// A message for a hosted session, as typed here: @name first writes to that bot of this computer.
// waits: the project here is Manual (needAct): the message waits for the owner's yes here, as
// one of his own that did not run waits (r on it).
// The message is a member's request, whoever owns that computer (computer): it starts by itself,
// so it waits for a slot once /slots here is full, its turn is told the project's rules
// (lib/runner.mjs teammateRulesPart), and it goes as it was written, naming no file here for the
// session to read that it could not read already.
// routing, what that computer says of a message with no @name, as it shows the session's
// talks: toSession, it goes to the working bot the session is written to (lib/bots.mjs
// sessionWorker), such as @lead, as one typed here does, else to its model as before (a bot
// that only answers, such as @reviewer, is not one); toModel, he wrote it to @model, so it goes
// to the model and is kept as written to it. An older ELU there says neither: its message goes
// to the model, as before. Where it goes is settled when it comes, so one that waits for the
// yes goes there once the owner says it. model: the model it names (/model NAME message there)
// while a turn works here on another: one that goes to the model then waits for that turn to
// end and starts the next one, on that model, as one typed here does. Returns { to, request }:
// the bot it went to, or null, and the request it is.
// The bot that oversees the sessions is written to by the owner here alone, in its chat or in a
// session (overseers): what it would answer holds every session and fact of this computer.
function deliver(ctx, row, taskId, text, waits = false, options = {}) {
  const { body, fields, to } = routed(row, taskId, text, waits, options);
  wake(row.id); const request = enqueue(row.root, body, fields); ctx.kick?.(); ctx.soon?.();
  return { to: to ?? null, request };
}
// Whether a message a running turn that takes messages would read (takes turn) waits instead
// for that turn to end: the turn reads only the front of the session's queue (typedFront), and
// this one waits behind another, such as a /model with words, or is for a bot that does not
// work now. It is said with ends, which an ELU up to 0.1.65 there does not read: it says the
// turn reads it, as it did. task: the session's record; request: the message, as saved.
function behindTurn(root, task, request) {
  if (!task || !request?.id) return false;
  let rows; try { rows = pendingRequests(root); } catch { return false; }
  const saved = rows.find(item => item.id === request.id);
  return saved?.state === 'queued' && !typedFront(rows, task.id, botOfKey(task.activeRole ?? '') ?? null).some(item => item.id === saved.id);
}
// Where such a message goes (deliver): its words, the request it is, and the bot it goes to.
function routed(row, taskId, text, waits = false, { toModel = false, toSession = false, model = null } = {}) {
  const match = toModel ? null : /^@([A-Za-z][A-Za-z0-9-]{0,29})(?:\s+([\s\S]*))?$/.exec(text.trim()), bot = match && getBot(match[1].toLowerCase());
  const oversees = overseers();
  if (bot && oversees(bot.name)) refuse(ONLY_OWNER(bot.name));
  { let chat = null; try { chat = readTask(repoOf(row.root), taskId)?.botChat ?? null; } catch { chat = null; } if (oversees(chat)) refuse(ONLY_OWNER(chat)); }
  if (bot && !(match[2] ?? '').trim()) refuse(`Write your message after @${bot.name}.`);
  let talks = null;
  if (!bot && !toModel && toSession) { try { talks = sessionWorker(readTask(repoOf(row.root), taskId), { waiting: pendingRequests(row.root) }); } catch { talks = null; } }
  const to = bot?.name ?? talks;
  if (oversees(to)) refuse(ONLY_OWNER(to));
  return { body: bot ? match[2].trim() : text.trim(), to, fields: { continuationTaskId: String(taskId), priority: 0, computer: row.machine, ...(waits ? { state: 'waiting' } : {}), ...(to ? { bot: to } : toModel ? { toModel: true } : {}), ...(model && !to ? { model } : {}) } };
}
// A note the bot that oversees the owner's sessions on another computer of the project sent
// one of the sessions here (overseer: its name there; answers: the question it answers, as
// that computer listed it). It goes in as a note of the bot that oversees the sessions here, the
// same bot by name when it is here, so it reads as that bot's and never as the owner's words:
// it approves nothing and answers no permission. The rules that bot keeps for a session of
// its own computer hold here too (noteRules): none to a session a teammate started, one the
// owner stopped, archived or moved to Done, a Standup, a bot's chat, or one whose Task waits
// for his approval. An answer goes in only while the session still asks that question. In a
// project here that takes its work by hand, it waits for the owner's yes, as a message does.
async function overseerNote(ctx, row, taskId, message, params, auto) {
  const wanted = typeof params.overseer === 'string' ? params.overseer.replace(/^@/, '') : '';
  if (!BOT_NAME.test(wanted)) refuse('Name the bot that oversees the sessions.');
  const here = listBots().filter(botOversees), bot = here.find(item => item.name === wanted) ?? here[0];
  if (!bot) refuse(`${hereAt(ctx)} has no bot that oversees the sessions, so a note would read there as the owner's own words. Nothing was sent.`);
  const repo = repoOf(row.root); if (!repo) refuse(NOT_HERE);
  let task = null; try { task = readTask(repo, String(taskId)); } catch { task = null; }
  if (!task) refuse(NOT_HERE);
  const { noteRules, questionOf, questionMark } = await import('../orchestrator-actions.mjs'), label = `${projectName(row.root)} #${taskId}`;
  noteRules({ repo, task, id: String(taskId), label });
  let asks;
  if (params.answers !== undefined) {
    const question = questionOf(task);
    if (!question) refuse(`${label} asks no question now. Nothing was sent.`);
    if (typeof params.answers !== 'string' || short(params.answers, 200) !== short(short(firstLine(question), 200), 200)) refuse(`${label} asks another question now. Nothing was sent.`);
    asks = questionMark(task);
  }
  // It goes to who works there: the bot the session works with, else its model.
  let worker = null; try { worker = sessionWorker(task, { waiting: pendingRequests(row.root) }); } catch { worker = null; }
  if (overseers()(worker)) worker = null;
  const text = message.text.trim();
  wake(row.id);
  const request = enqueue(row.root, text, { continuationTaskId: String(taskId), priority: 1, overseer: bot.name, ...(asks ? { asks } : {}), ...(worker ? { bot: worker } : {}), ...(auto ? {} : { state: 'waiting' }) });
  // One saved without the mark would read as the owner's own message: it is taken back.
  if (request?.overseer !== bot.name || (asks && request.asks !== asks)) { try { if (request?.id) removeRequest(row.root, request.id); } catch { /* It stays for the owner to see in the queue. */ } refuse(`${hereAt(ctx)} could not mark the note as @${bot.name}'s, so nothing was sent.`); }
  message.drop(); ctx.kick?.(); ctx.soon?.();
  return { id: row.id, overseer: bot.name, ...(auto ? {} : { waits: true }) };
}
// The owner's word, sent for him by the bot that oversees his sessions on another computer of his,
// at Full there (asOwner: { bot }, lib/peer/remote-methods.mjs). It is his own message here, with
// the mark of who sent it for him ({ bot, computer }, the computer being that one), only when that
// computer is his here (isMyComputer: paired with this one as his, or marked here) and the
// session is his: one a teammate started, or one a teammate's computer started here, is never
// his. Anything else goes as that bot's note (overseerNote), with its rules, and the answer says
// why (asOwner: false, why). An answer goes in only while the session still asks that question.
// A conductor here that does not keep the mark would save it as a plain message of that
// computer: it is taken back and goes as a note. enqueue: ctx.enqueue, for a test.
const sameMark = (row, mark) => isObject(row) && row.bot === mark.bot && (row.computer ?? null) === mark.computer;
const UNKEPT = at => `${at} could not keep the owner's mark on it, so it went as a note.`;
async function ownerWord(ctx, row, taskId, message, params, auto, session) {
  const mark = asOwnerMark({ bot: params.asOwner?.bot, computer: session.key });
  if (!mark) refuse("The owner's word names the bot that sends it.");
  const note = async why => ({ ...await overseerNote(ctx, row, taskId, message, { ...params, overseer: typeof params.overseer === 'string' ? params.overseer : mark.bot }, auto), asOwner: false, why });
  if (!isMyComputer(session.key)) return note(NOT_MY_COMPUTER);
  const repo = repoOf(row.root); if (!repo) refuse(NOT_HERE);
  let task = null; try { task = readTask(repo, String(taskId)); } catch { task = null; }
  if (!task) refuse(NOT_HERE);
  const theirs = isObject(task.origin) && !(task.origin.mine === true && isMyComputer(task.origin.machine));
  if (theirs) return note("That session is a teammate's, so it went as a note.");
  const label = `${projectName(row.root)} #${taskId}`;
  if (params.answers !== undefined) {
    const { questionOf } = await import('../orchestrator-actions.mjs'), question = questionOf(task);
    if (!question) refuse(`${label} asks no question now. Nothing was sent.`);
    if (typeof params.answers !== 'string' || short(params.answers, 200) !== short(short(firstLine(question), 200), 200)) refuse(`${label} asks another question now. Nothing was sent.`);
  }
  let working = false, takes = 'soon';
  if (['running', 'preparing'].includes(task.state)) { working = true; if (task.state === 'running') takes = task.activeInbox === true ? 'turn' : task.activeDeaf === true ? 'beside' : 'soon'; }
  const { body, fields, to } = routed(row, taskId, message.text, !auto, { toSession: true });
  wake(row.id);
  const request = (ctx.enqueue ?? enqueue)(row.root, body, { ...fields, asOwner: mark });
  if (!sameMark(request?.asOwner, mark)) { try { if (request?.id) removeRequest(row.root, request.id); } catch { /* It stays for the owner to see in the queue. */ } return note(UNKEPT(hereAt(ctx))); }
  message.drop(); ctx.kick?.(); ctx.soon?.();
  const ends = takes === 'turn' && behindTurn(row.root, task, request);
  return { id: row.id, asOwner: true, ...(to ? { bot: to } : {}), ...(!auto ? { waits: true } : working ? { working: true, takes, ...(ends ? { ends: true } : {}) } : {}) };
}
// What a message from that computer says of where it goes (deliver).
const routing = params => params?.toModel === true ? { toModel: true } : params?.toSession === true ? { toSession: true } : {};
// Sends whose files are in, by sender and send, for a last piece sent again.
const landed = new Map(), LANDED_MS = 10 * 60000;
// A folder of its own in a session's inbox for one send, named by when it came and from which computer.
function sendFolder(inbox, from) {
  let dir = path.join(inbox, `${new Date().toISOString().replace(/[:.]/g, '-')}-${from.slice(1).toLowerCase().replace(/[^a-z0-9-]+/g, '-').slice(0, 32) || 'computer'}`);
  for (let n = 2; fs.existsSync(dir); n++) dir = dir.replace(/(-\d+)?$/, `-${n}`);
  return dir;
}
// ---- Host: what only the owner's own computers read and change here ----
// (REMOTE_METHODS in remote-methods.mjs: elu.remote.settings, .log and .agents.) What the bot
// that oversees the sessions does stays here (overseers), from these as from every other read.
const OVERSEEN_RUNS = name => `What @${name} does stays on that computer.`;
// A step's or an agent's words as they leave this computer: one line of the log at most
// LOG_TEXT characters, with what reads as a secret (lib/peer/secrets.mjs) cut out from where it
// starts to the end of its line, and a private key, or a secret still found after that, withheld whole.
const LOG_TEXT = 4000;
function withoutSecrets(text, max = LOG_TEXT) {
  let value = short(text, max);
  const found = scanSecrets(value);
  if (!found.length) return { text: value };
  if (found.some(item => item.kind === 'private-key')) return { text: '[withheld: it holds a private key]', withheld: true };
  for (const { index } of [...found].sort((a, b) => b.index - a.index)) { const end = value.indexOf('\n', index); value = `${value.slice(0, index)}[secret]${end < 0 ? '' : value.slice(end)}`; }
  return scanSecrets(value).length ? { text: '[withheld: it may hold a secret]', withheld: true } : { text: value, withheld: true };
}
// The newest of rows that fit one answer on the link (BATCH_BYTES, well under a frame), oldest
// first, and whether older ones were left out for it.
function newestThatFit(rows) {
  const kept = []; let size = 0;
  for (let at = rows.length - 1; at >= 0; at--) { const length = Buffer.byteLength(JSON.stringify(rows[at])); if (kept.length && size + length > BATCH_BYTES) break; kept.unshift(rows[at]); size += length; }
  return { kept, cut: kept.length < rows.length };
}
const ROLE = value => value === 'lead' || (typeof value === 'string' && value.startsWith('bot:') && BOT_NAME.test(value.slice(4)));
const rowsAsked = value => value == null ? LOG_ROWS_DEFAULT : Number.isSafeInteger(value) && value >= 1 && value <= LOG_ROWS_MAX ? value : refuse(`Ask for 1 to ${LOG_ROWS_MAX} rows.`);
// A step of a run's log (lib/run-activity.mjs runSteps) as it goes.
const logRow = step => { const { text, withheld } = withoutSecrets(step?.text); return { kind: short(step?.kind, 20), text, ...(withheld ? { withheld: true } : {}), ...(typeof step?.status === 'string' ? { status: short(step.status, 12) } : {}), ...(step?.sub ? { sub: true } : {}), ...(typeof step?.note === 'string' ? { note: short(step.note, 40) } : {}), ...(Number.isFinite(step?.seconds) ? { seconds: step.seconds } : {}) }; };
// The last rows of the active run of the session, else of its last run: of the role asked, or of any.
function sessionLog(repo, task, { rows, role }) {
  const oversees = overseers(), overseen = key => oversees(botOfKey(key));
  if (role && overseen(role)) refuse(OVERSEEN_RUNS(botOfKey(role)));
  const dir = taskDir(repo, task.id), at = run => Date.parse(run.at ?? '') || 0;
  const ours = run => isObject(run) && typeof run.logFile === 'string' && path.dirname(run.logFile) === dir && !run.standup && ROLE(run.role) && !overseen(run.role) && (!role || run.role === role);
  const active = ['running', 'preparing'].includes(task.state) && typeof task.activeLog === 'string' && path.dirname(task.activeLog) === dir && !overseen(task.activeRole) && (!role || (task.activeRole ?? 'lead') === role);
  const last = (task.runs ?? []).filter(ours).sort((a, b) => at(a) - at(b)).at(-1) ?? null;
  const run = active ? { role: task.activeRole ?? 'lead', logFile: task.activeLog, startedAt: task.activeSince ?? null, at: null, active: true } : last;
  if (!run) return { run: null, rows: [], more: false };
  const steps = runSteps(run.logFile, { cwd: task.worktree }), { kept, cut } = newestThatFit(steps.slice(-rows).map(logRow));
  return { run: { role: short(run.role, 40), active: run.active === true, startedAt: stamp(run.startedAt), at: stamp(run.at), ...wroteIt(run) }, rows: kept, more: cut || steps.length > rows };
}
// The agents of the session (lib/session-agents.mjs), but for the bot that oversees the sessions
// and what it started: each row as it goes, without the file its thread is read from.
function sessionAgentRows(repo, task) {
  const oversees = overseers(), all = (sessionAgents(repo, task) ?? []).filter(row => isObject(row) && typeof row.id === 'string'), hidden = new Set();
  for (let more = true; more;) { more = false; for (const row of all) if (!hidden.has(row.id) && (oversees(botOfKey(row.id)) || hidden.has(row.parent))) { hidden.add(row.id); more = true; } }
  return all.filter(row => !hidden.has(row.id));
}
const agentRow = row => ({ id: short(row.id, 200), kind: AGENT_KINDS.includes(row.kind) ? row.kind : 'coder', name: short(row.name, 80), parent: typeof row.parent === 'string' ? short(row.parent, 200) : null,
  vendor: typeof row.vendor === 'string' ? short(row.vendor, 20) : null, model: typeof row.model === 'string' ? short(row.model, 80) : null, effort: typeof row.effort === 'string' ? short(row.effort, 12) : null,
  state: AGENT_STATES.includes(row.state) ? row.state : 'done', since: stamp(row.since), spend: Number.isFinite(row.spend) && row.spend >= 0 ? row.spend : null, summary: withoutSecrets(row.summary, SUMMARY_MAX).text });
const ENTRY_KINDS = ['message', 'step', 'result', 'note'];
const agentEntry = entry => ({ at: stamp(entry?.at), kind: ENTRY_KINDS.includes(entry?.kind) ? entry.kind : 'note', ...withoutSecrets(entry?.text), ...(typeof entry?.tool === 'string' ? { tool: short(entry.tool, 80) } : {}) });
// A change of the session's model or of one of its bots, as its chat says it (changeLine):
// who, and the model and effort before and after.
function agentLine(who, from, to, known) {
  const model = from.vendor !== to.vendor || (from.model ?? null) !== (to.model ?? null) ? [modelLabel(from, known), modelLabel(to, known)] : null;
  const effort = (from.effort ?? null) !== (to.effort ?? null) ? [from.effort ?? 'default', to.effort ?? 'default'] : null;
  return later => changeLine({ who, model, effort, later });
}
// The parts of a settings change (SETTINGS_PARTS), each checked before any is saved: access, the
// session's model and its effort, the bots to add and to take out, and the model of each bot.
function checkSettings(params, task) {
  if (!isObject(params) || !SETTINGS_PARTS.some(part => params[part] != null)) refuse('Say what to change: access, model, bots or botModels.');
  const oversees = overseers(), access = params.access == null ? null : checkMode(params.access);
  if (params.model != null && isAutoWord(params.model?.model)) refuse(AUTO_LINES.otherComputer);
  const model = params.model == null ? null : checkAgentModel(params.model);
  let bots = null;
  if (params.bots != null) {
    const names = value => Array.isArray(value ?? []) && (value ?? []).length <= CHAT_BOTS_MAX && (value ?? []).every(name => typeof name === 'string' && BOT_NAME.test(name)) ? value ?? [] : refuse('Bots are a list of up to five names.');
    if (!isObject(params.bots)) refuse('Say the bots to add and to take out.');
    const add = names(params.bots.add), remove = names(params.bots.remove);
    for (const name of add) { if (oversees(name)) refuse(ONLY_OWNER(name)); if (!getBot(name)) refuse(`@${name} is not a bot on this computer. Make it there first.`); }
    bots = [...new Set([...sessionBots(task).filter(name => !remove.includes(name)), ...add])];
    if (bots.length > CHAT_BOTS_MAX) refuse(`A session has up to ${CHAT_BOTS_MAX} bots.`);
  }
  const has = bots ?? sessionBots(task), botModels = [];
  if (params.botModels != null) {
    if (!isObject(params.botModels) || Object.keys(params.botModels).length > CHAT_BOTS_MAX) refuse('Bot models are one for each bot of the session.');
    for (const [name, value] of Object.entries(params.botModels)) {
      if (oversees(name)) refuse(ONLY_OWNER(name));
      if (!has.includes(name)) refuse(`@${String(name).slice(0, 30)} is not in this session.`);
      botModels.push([name, checkAgentModel(value, { bot: true })]);
    }
  }
  return { access, model, bots, botModels };
}
export function hostMethods(ctx) {
  // The lessons run of a clean-up asked from a computer of mine, by that computer's key: one at a time, stopped on request.
  const cleaning = new Map();
  // The projects each teammate's computer was last told of: a change lists everything again.
  // fullPaging: the computers whose list now goes a page at a time from a full first page: every
  // page after it is full too, whatever cursor an older build there still sends with it.
  const seenBy = new Map(), fullPaging = new Set();
  // A run listed while it waits to start (QREF) is watched by its request: its row says what
  // it waits for until its session starts, and is that session from then on (taskOf). What the
  // owner types there goes with its message and starts it (elu.remote.send), and /stop there
  // cancels it (elu.remote.stop).
  function watchRequest(ref, session, roots = null) {
    const repo = registeredProjects().find(row => projectKey(row.root) === ref.split(':')[0]);
    if (repo) seenRoot(roots, repo.root);
    let request = null; try { request = repo ? pendingRequests(repo.root).find(row => requestRef(projectKey(repo.root), row.id) === ref && ['queued', 'starting', 'running'].includes(row.state)) : null; } catch { request = null; }
    // A start of a chat of the bot that oversees the sessions reads as none (overseers).
    if (!request || overseers()(request.bot)) refuse('That session is not on this computer.');
    const id = watchId(session.key, ctx.me.key, ref), existing = readRow(hostFile(id)), now = new Date().toISOString();
    if (existing && existing.machine !== session.key) refuse('That session id is taken.');
    saveHosted(existing ? { ...existing, updatedAt: now } : { id, machine: session.key, root: repo.root, requestId: request.id, taskId: request.taskId ? String(request.taskId) : null, ref, watched: true, queued: true, text: short(request.goal, 400), createdAt: now, updatedAt: now, seq: 0, first: 1, seen: {} });
    wake(id); ctx.soon?.();
    return { id, project: projectName(repo.root), title: short(runTitle(request), 80) };
  }
  // A message to a session there that has not started: it goes after the message it waits
  // with, as one typed here into that run goes (lib/terminal.mjs). It starts no sooner for it:
  // the run waits for its slot as it did. A teammate's message, and a message to a session,
  // stay theirs. A run that is not that computer's own (a schedule's, the owner's) keeps the
  // key of the computer whose words it took, so its turn is told the project's rules for it
  // (addToRequest). One for another bot than the run's own cannot go with it.
  function addToWaiting(row, request, params, session) {
    const later = 'This session has not started yet. Send this once it has.';
    if (request?.state === 'starting') refuse('This session is still starting. Send this again in a moment.');
    if (params?.model === true || request?.state !== 'queued' || request.continuationTaskId != null || request.origin) refuse(later);
    const message = messageOf(params, session);
    if (typeof message.text !== 'string' || !message.text.trim()) refuse('Write the message first.');
    const match = /^@([A-Za-z][A-Za-z0-9-]{0,29})(?:\s+([\s\S]*))?$/.exec(message.text.trim()), bot = match && getBot(match[1].toLowerCase());
    // One to the bot that oversees the sessions, or to a start of its chat, is refused as deliver refuses it.
    const oversees = overseers(), named = [bot?.name, request.bot].find(oversees);
    if (named) refuse(ONLY_OWNER(named));
    if (bot && !(match[2] ?? '').trim()) refuse(`Write your message after @${bot.name}.`);
    if (bot && bot.name !== (request.bot ?? null)) refuse(later);
    const joined = addToRequest(row.root, request.id, bot ? match[2].trim() : message.text.trim(), { computer: session.key });
    if (!joined) refuse('This session is still starting. Send this again in a moment.');
    message.drop(); wake(row.id); ctx.kick?.(); ctx.soon?.();
    return { id: row.id, added: true };
  }
  // Where a session from another computer starts here (startRepo), and how: Auto queues it; Manual
  // saves it to wait for the owner's yes here (r on its row in Sessions, lib/board.mjs). Its
  // origin says the computer it came from.
  const startsIn = (folder, session) => { const repo = startRepo(ctx, session, folder); return { repo, auto: handling(ctx, session.key, repo.root).auto }; };
  const started = (from, auto) => auto ? `${from} started a session here` : `${from} asks to start a session here: r on it in Sessions starts it`;
  // Files of a teammate's computer never land in a project that takes its work by hand here: the
  // owner's own computers' may, and wait with their session for his yes (r on it in Sessions).
  const byHandFiles = (session, auto) => { if (!auto && !isMyComputer(session.key)) refuse(FILES_BY_HAND); };
  const mineOf = (session, id) => ({ machine: session.key, name: short(ctx.name?.(session.key) ?? session.key.slice(0, 8), 64).replace(/["<>\t\n]/g, '').trim() || session.key.slice(0, 8), remoteId: id });
  // A new session from my other computer with files from there, as a picture dropped in its
  // message (startFiles in the hello, ELU 0.1.30 and later). The files come in pieces as for a
  // session (elu.remote.files), each with start: what elu.remote.start takes but the message,
  // which comes with the last. They land in an inbox of the new session's own, one of its
  // folders from its first turn, and its first message names where each landed.
  function startWithFiles(params, session) {
    const known = landed.get(`${session.key}:${params.send}`);
    // The last piece sent again, its answer lost: the session started already.
    if (known && params.last === true) return known;
    if (params.last === true && typeof params.text !== 'string' && !isObject(params.longText)) refuse('Write the message as text.');
    const wanted = checkStart({ ...params.start, id: params.id }, { text: false, key: session.key });
    if (readRow(hostFile(wanted.id))) refuse('That session id is taken.');
    // Where they would land is checked before the first piece is taken, and again once all are in.
    // So is whether they may: a teammate's computer sends files only to a project that is Auto
    // here (byHandFiles), as none waits here for the owner's yes.
    if (params.seq === 0) { byHandFiles(session, startsIn(params.start.folder, session).auto); checkInbox(); }
    const message = params.last === true ? messageOf(params, session) : null;
    const piece = takePiece(session.key, params);
    if (!piece.done) return { ok: true };
    const from = called(ctx, session.key);
    let repo, inbox, auto;
    try { ({ repo, auto } = startsIn(params.start.folder, session)); byHandFiles(session, auto); inbox = path.join(checkInbox(), `${projectKey(repo.root)}-${wanted.id}`); mkdir(inbox); }
    catch (error) { fs.rmSync(piece.file, { force: true }); throw error; }
    const dir = sendFolder(inbox, from), got = landFiles(piece.file, piece.size, dir);
    const text = [landedText(message.text, got.items, dir).trim(), filesLine(from, got.count, got.bytes, dir)].filter(Boolean).join('\n\n');
    let request;
    try { request = enqueue(repo.root, text, { priority: 0, computer: session.key, state: auto ? 'queued' : 'waiting', permissions: cappedMode(wanted.permissions, session.key), place: wanted.place, folders: [inbox, ...wanted.folders], bots: wanted.bots, ...startModel(wanted), mine: mineOf(session, wanted.id) }); }
    catch (error) { fs.rmSync(inbox, { recursive: true, force: true }); throw error; }
    message.drop();
    const now = new Date().toISOString();
    saveHosted({ id: wanted.id, machine: session.key, root: repo.root, requestId: request.id, taskId: null, text: short(text, 400), createdAt: now, updatedAt: now, seq: 0, first: 1, seen: {}, ...startKept(wanted) });
    ctx.event?.(started(from, auto)); ctx.kick?.(); ctx.soon?.();
    const result = { id: wanted.id, project: projectName(repo.root), projectId: projectKey(repo.root), files: got.count, bytes: got.bytes, ...(auto ? {} : { waits: true }) };
    landed.set(`${session.key}:${params.send}`, result); setTimeout(() => landed.delete(`${session.key}:${params.send}`), LANDED_MS).unref?.();
    return result;
  }
  // The session a rename or an archive from my other computer is about: by its place here
  // (ref), else by the id of a session that computer follows (hostedFor). One that has not
  // started yet has nothing to rename or archive.
  function sessionHere(session, params) {
    const found = sessionAt(session, params);
    needAct(ctx, session, found.repo.root);
    return found;
  }
  // A computer on no project with this one is refused before anything here is looked up. The
  // chat of the bot that oversees the sessions reads as no session (overseers).
  function sessionAt(session, params) {
    const roots = needSee(ctx, session);
    if (isObject(params) && QREF.test(params.ref ?? '')) refuse(NOT_STARTED);
    if (isObject(params) && params.ref != null) {
      if (!REF.test(params.ref)) refuse('Choose a session.');
      const [project, taskId] = params.ref.split(':'), repo = registeredProjects().find(row => projectKey(row.root) === project);
      if (repo) seenRoot(roots, repo.root);
      let task = null; try { task = repo ? readTask(repo, taskId) : null; } catch { task = null; }
      if (!task || ['ask', 'review'].includes(task.origin?.kind) || overseers()(task.botChat)) refuse('That session is not on this computer.');
      return { repo, task };
    }
    const row = hostedFor(session, params?.id), { taskId } = taskOf(row), repo = repoOf(row.root);
    if (!taskId || !repo) refuse(NOT_STARTED);
    const task = readTask(repo, taskId);
    if (overseers()(task.botChat)) refuse(NOT_HERE);
    return { repo, task };
  }
  // What changed is listed at once, and every computer that follows the session is sent it.
  function edited(repo, task) {
    relist();
    for (const row of hosted()) if (row.root === repo.root && String(row.taskId) === String(task.id)) wake(row.id);
    ctx.soon?.();
  }
  return {
    // Every session here, a page at a time. since: the cursor of an earlier answer, for only
    // what changed after it; one from before this daemon started, or older than it remembers
    // what left, lists everything again (full).
    'elu.remote.list': (params, session) => {
      const p = isObject(params) ? params : {}, limit = Number.isSafeInteger(p.limit) && p.limit > 0 ? Math.min(p.limit, LIST_PAGE) : LIST_PAGE;
      // slots: the projects of our teams that computer has (0.1.31 on): it is told only those.
      if (session?.admitted && Array.isArray(p.slots)) keepSlots(session.key, cleanSlots(p.slots));
      const roots = needSee(ctx, session);
      const listedHere = hostSessions(), { at } = listedHere;
      // teams: the slots of the teams each project here is a project of, of those we are both on,
      // so that computer shows its sessions with its own folder of it. A teammate's computer is
      // told only the projects it has too and their sessions; when that changes, everything again (full).
      const teamsOf = new Map([...roots].map(([root, ids]) => [projectKey(root), ids]));
      const shown = new Set([...roots.keys()].map(projectKey)), seenNow = [...shown].sort().join(',');
      const projects = listedHere.projects.filter(row => shown.has(row.id)).map(row => teamsOf.has(row.id) ? { ...row, teams: teamsOf.get(row.id) } : row);
      const sessions = listedHere.sessions.filter(row => shown.has(row.project));
      // This computer's top agents are its own: they cover every project here, shared or not, and are not sent.
      const before = seenBy.get(session.key); seenBy.set(session.key, seenNow);
      let since = Number.isSafeInteger(p.since) && p.since >= 0 ? p.since : null;
      const paging = typeof p.after === 'string' && fullPaging.has(session.key);
      const full = since === null || since < SINCE_BOOT || at - since > GONE_KEPT_MS || before !== seenNow || paging;
      if (full) since = null;
      let rows = full ? sessions : sessions.filter(row => (changed.get(row.ref)?.at ?? 0) > since);
      // Archived sessions stay on their own computer: none is listed to another, and one archived
      // since its cursor left its list (each computer's /archived lists its own).
      const hidden = rows.filter(row => row.archived);
      if (hidden.length) rows = rows.filter(row => !row.archived);
      const after = typeof p.after === 'string' && /^[^|]{1,40}\|[0-9a-f]{16}:(?:[0-9]{1,10}|r[0-9a-f]{16})$/.test(p.after) ? { at: p.after.split('|')[0], ref: p.after.split('|')[1] } : null;
      if (after) rows = rows.filter(row => later(row, after));
      const page = rows.slice(0, limit);
      if (full && rows.length > limit) fullPaging.add(session.key); else fullPaging.delete(session.key);
      // mineByPeer: each row's by was decided from the key its message came from, so the viewer
      // reads none of them as its own by name (cleanListed).
      return { full, cursor: at, projects, sessions: page.map(row => wireRow(row, session.key)), gone: full ? [] : [...[...left].filter(([, when]) => when > since).map(([ref]) => ref), ...hidden.map(row => row.ref)].slice(0, 1000),
        next: rows.length > limit ? `${page.at(-1).at}|${page.at(-1).ref}` : null, mineByPeer: true };
    },
    // Watch one of them: from now on it sends its events as a session started from there does.
    'elu.remote.watch': (params, session) => {
      const roots = needSee(ctx, session);
      if (isObject(params) && QREF.test(params.ref ?? '')) return watchRequest(params.ref, session, roots);
      if (!isObject(params) || !REF.test(params.ref ?? '')) refuse('Choose a session.');
      const [project, taskId] = params.ref.split(':'), repo = registeredProjects().find(row => projectKey(row.root) === project);
      if (repo) seenRoot(roots, repo.root);
      else refuse(NOT_HERE);
      let task = null; try { task = repo ? readTask(repo, taskId) : null; } catch { task = null; }
      // Nor is the chat of the bot that oversees the sessions (overseers).
      if (!task || ['ask', 'review'].includes(task.origin?.kind) || overseers()(task.botChat)) refuse('That session is not on this computer.');
      // An archived one is not another computer's to open: it stays on this computer.
      { let board = null; try { board = readBoard(repo); } catch { board = null; } if (board && sessionArchived(board, task)) refuse(NOT_HERE); }
      // started (0.1.66 on): that computer takes a session it started here by the id it started it
      // by, so its own is that row, not a second one; kept another week, or made again once let go.
      if (params.started === true) { const own = startedRow(session.key, repo.root, task); if (own) { wake(own); ctx.soon?.(); return { id: own, project: projectName(repo.root), title: short(taskTitle(task), 80) }; } }
      const id = watchId(session.key, ctx.me.key, params.ref), existing = readRow(hostFile(id)), now = new Date().toISOString();
      if (existing && existing.machine !== session.key) refuse('That session id is taken.');
      // Watched again, it is kept another week from now.
      saveHosted(existing ? { ...existing, updatedAt: now } : { id, machine: session.key, root: repo.root, requestId: null, taskId: String(task.id), ref: params.ref, watched: true, text: short(task.goal, 400), createdAt: now, updatedAt: now, seq: 0, first: 1, seen: {} });
      wake(id); ctx.soon?.();
      return { id, project: projectName(repo.root), title: short(taskTitle(task), 80) };
    },
    // Where a session from another computer would run here, and, while several projects here are
    // shared with it and no team setting decides, the ones it may pick (pick).
    'elu.remote.folders': (params, session) => {
      const where = whereFor(ctx, session);
      const pick = !where.team && where.repos.length > 1;
      return { pick, root: where.repo?.root ?? null, project: where.repo ? short(projectName(where.repo.root), 60) : null, folders: pick ? folderChoices(where.repos) : [] };
    },
    // A session from another computer, in a project shared with it, as if typed here (Auto), or
    // waiting for the owner's yes here (Manual). folder: the one picked there, from elu.remote.folders.
    'elu.remote.start': (params, session) => {
      needSee(ctx, session);
      // Asked again (its answer was lost), the session it started is named, whatever became of its text.
      const known = isObject(params) && ID.test(params.id ?? '') ? readRow(hostFile(params.id)) : null;
      if (known) { if (known.machine !== session.key) refuse('That session id is taken.'); return { id: known.id, project: projectName(known.root), projectId: projectKey(known.root) }; }
      const message = messageOf(params, session), wanted = checkStart({ ...params, text: message.text }, { key: session.key });
      const { repo, auto } = startsIn(params.folder, session);
      const request = enqueue(repo.root, wanted.text, { priority: 0, computer: session.key, state: auto ? 'queued' : 'waiting', permissions: cappedMode(wanted.permissions, session.key), place: wanted.place, folders: wanted.folders, bots: wanted.bots, ...startModel(wanted), mine: mineOf(session, wanted.id) });
      message.drop();
      const now = new Date().toISOString();
      saveHosted({ id: wanted.id, machine: session.key, root: repo.root, requestId: request.id, taskId: null, text: short(wanted.text, 400), createdAt: now, updatedAt: now, seq: 0, first: 1, seen: {}, ...startKept(wanted) });
      ctx.event?.(started(called(ctx, session.key), auto)); ctx.kick?.(); ctx.soon?.();
      // projectId: the project's id here, as elu.remote.list names it, so that computer says the
      // project by the name it has there (this folder's own name means nothing to it).
      return { id: wanted.id, project: projectName(repo.root), projectId: projectKey(repo.root), ...(auto ? {} : { waits: true }) };
    },
    // A message typed into it there continues it here, as a message typed here would. With
    // model: true (/model NAME there) its first words name a model as this computer knows its
    // own: the session runs on it from this message on, and with no words after the name only
    // the model changes. The answer names the model as it is shown here. While a turn works
    // here the model starts with the next one (later), and so do words after the name that go
    // to the model: the turn that works never reads them.
    'elu.remote.send': (params, session) => {
      const roots = needSee(ctx, session), row = hostedFor(session, params?.id); seenRoot(roots, row.root);
      const { taskId, request } = taskOf(row), { auto } = handling(ctx, session.key, row.root);
      // A note of the bot that oversees the sessions, or the owner's word it sends, goes only to a session that has started.
      if (!taskId && (params.overseer !== undefined || params.asOwner !== undefined)) refuse(NOT_STARTED);
      if (!taskId) { if (!auto) refuse(NOT_YET); return addToWaiting(row, request, params, session); }
      const message = messageOf(params, session);
      if (typeof message.text !== 'string' || !message.text.trim()) refuse('Write the message first.');
      // The owner's word that bot sends for him from one of his own computers (asOwner): his here, else its note.
      if (params.asOwner !== undefined) return ownerWord(ctx, row, taskId, message, params, auto, session);
      // A note of the bot that oversees the owner's sessions on that computer (overseer): never his words here.
      if (params.overseer !== undefined) return overseerNote(ctx, row, taskId, message, params, auto);
      // working: it is in a turn now; the sender is told at once, with what that turn does with
      // the message (takes): turn (it reads it at its next step), beside (it takes none, so the
      // message is answered beside it, lib/message-aside.mjs) or soon (the turn is starting).
      // ends: one the turn would read waits for it to end instead (behindTurn).
      let working = false, takes = 'soon', task = null;
      try { task = readTask(repoOf(row.root), taskId); working = ['running', 'preparing'].includes(task.state); if (task.state === 'running') takes = task.activeInbox === true ? 'turn' : task.activeDeaf === true ? 'beside' : 'soon'; } catch { working = false; }
      const told = request => ({ working: true, takes, ...(takes === 'turn' && behindTurn(row.root, task, request) ? { ends: true } : {}) });
      // bot: the bot it went to, for the line that says it went (an older ELU there reads none).
      if (params.model !== true) { const { to, request } = deliver(ctx, row, taskId, message.text, !auto, routing(params)); message.drop(); return { id: row.id, ...(to ? { bot: to } : {}), ...(!auto ? { waits: true } : working ? told(request) : {}) }; }
      if (!auto) refuse(byHand(row.root));
      const repo = repoOf(row.root); if (!repo) refuse('That session is not on this computer.');
      // The models the project's sessions reported, read once for the message: every session's
      // record is read for it, and a name is looked for once for each model there is.
      let reported = null;
      const label = choice => modelLabel(choice, reported ??= reportedModels(tasks(repo)));
      // The word auto is Auto model (lib/auto-model.mjs), no model's name: it is turned on at
      // the computer that runs the session, never from another one.
      if (isAutoWord(message.text.trim().split(/\s+/)[0])) refuse(AUTO_LINES.otherComputer);
      const take = () => {
        let named; try { named = modelWords(message.text.trim().split(/\s+/), { label }); } catch (error) { refuse(error.message); }
        let text = message.text.trimStart(); for (let word = 0; word < named.count; word += 1) text = text.replace(/^\S+\s*/, '');
        const next = modelWaiting(repo, setSessionModel(repo, taskId, named.choice));
        // A model he picks from his other computer wins over Auto model as one picked here does: it is off, and the chat says so.
        pickedOverAuto(repo, taskId, label(named.choice));
        const { to, request } = text.trim() ? deliver(ctx, row, taskId, text, false, { ...routing(params), ...(next ? { model: named.choice } : {}) }) : { to: null, request: null };
        message.drop();
        return { id: row.id, model: label(named.choice), sent: Boolean(text.trim()), ...(to ? { bot: to } : {}), ...(next && !to ? { later: true } : working && text.trim() ? told(request) : {}) };
      };
      // A name no list here has yet may be one a vendor's own list names: each list is read
      // beside this program (lib/bot-models.mjs), which is never held for it, and the name is
      // looked for once more.
      try { return take(); } catch (error) {
        if (!/^No model named /.test(error.message)) throw error;
        return readAllModels().then(fresh => { if (!fresh) throw error; return take(); }, () => { throw error; });
      }
    },
    // Files from another computer for this session, in pieces, with the message they go with
    // on the last piece. They land in the session's inbox, which the session may read in every
    // mode, and the message continues the session as one typed here, each path it named
    // pointing where that file or folder landed. A session that answers another computer's
    // message in its thread there takes none: what it reads would reach that computer. Files
    // go in Auto only; a new session with files from one of the owner's own computers waits for
    // his yes in Manual, and one from a teammate's computer is refused there (byHandFiles).
    'elu.remote.files': (params, session) => {
      needSee(ctx, session);
      if (isObject(params?.start)) return startWithFiles(params, session);
      needSee(ctx, session); const row = hostedFor(session, params?.id); needAct(ctx, session, row.root);
      if (params.last === true && typeof params.text !== 'string' && !isObject(params.longText)) refuse('Write the message as text.');
      const known = landed.get(`${session.key}:${params.send}`);
      // The last piece sent again, its answer lost: the files are in already.
      if (known && params.last === true) return known;
      const { taskId } = taskOf(row), repo = repoOf(row.root);
      if (!taskId || !repo) refuse('This session has not started yet. Send the files once it has.');
      let task = null; try { task = readTask(repo, taskId); } catch { task = null; }
      if (!task || task.origin?.peer && task.origin.peer !== session.key) refuse(NOT_OWN_SESSION);
      // Where they would land is checked before the first piece is taken, and again once all are in.
      if (params.seq === 0) checkInbox();
      // A long message with them is read before the last piece is taken, so one that is not here is said first.
      const message = params.last === true ? messageOf(params, session) : null;
      const piece = takePiece(session.key, params);
      if (!piece.done) return { ok: true };
      let root; try { root = checkInbox(); } catch (error) { fs.rmSync(piece.file, { force: true }); throw error; }
      const from = called(ctx, session.key), inbox = path.join(root, `${projectKey(row.root)}-${taskId}`), dir = sendFolder(inbox, from);
      // The session may read its inbox from its next turn on, in every mode, as a folder added with /permissions folders.
      try { mkdir(inbox); addFolder(repo, taskId, inbox); }
      catch (error) { fs.rmSync(piece.file, { force: true }); refuse(`The files could not be given to this session: ${error.message}`); }
      const got = landFiles(piece.file, piece.size, dir);
      const text = [landedText(message.text, got.items, dir).trim(), filesLine(from, got.count, got.bytes, dir)].filter(Boolean).join('\n\n');
      deliver(ctx, row, taskId, text, false, routing(params)); message.drop();
      ctx.event?.(`${from} sent ${got.count === 1 ? '1 file' : `${got.count} files`} to a session here`);
      const result = { id: row.id, files: got.count, bytes: got.bytes, dir };
      landed.set(`${session.key}:${params.send}`, result); setTimeout(() => landed.delete(`${session.key}:${params.send}`), LANDED_MS).unref?.();
      return result;
    },
    // What a computer started here itself it may always stop or cancel; any other session of a
    // shared project, under the project's access rules (needAct).
    'elu.remote.stop': (params, session) => {
      const roots = needSee(ctx, session), row = hostedFor(session, params?.id); seenRoot(roots, row.root);
      if (row.watched) needAct(ctx, session, row.root);
      const { taskId, request } = taskOf(row);
      // A teammate's message that waits here is theirs: it is cancelled here, where its thread is told.
      if (!taskId && row.queued && request?.origin) refuse("A teammate's message is cancelled on the computer it was sent to.");
      if (!taskId) { if (request && ['queued', 'blocked', 'waiting'].includes(request.state)) removeRequest(row.root, request.id); ctx.soon?.(); return { stopping: Boolean(request) }; }
      const repo = repoOf(row.root), task = repo ? readTask(repo, taskId) : null;
      if (task && !['running', 'preparing'].includes(task.state) && params?.now !== true) {
        // No turn runs and its long jobs do (lib/jobs.mjs): the stop ends them here, as /stop here
        // does, and its chat says so. jobs: the names of those it ended.
        const ended = sessionJobsNow(row.root, taskId, { fresh: true }).some(job => job.state === 'running') ? stopLongWork(row.root, String(taskId)) : [];
        if (ended.length) { wake(row.id); ctx.soon?.(); return { stopping: true, jobs: ended.map(job => job.name) }; }
      }
      if (!task || !['running', 'preparing'].includes(task.state)) refuse('That session is not running.');
      // now: the viewer sends what waits there now. A turn that takes its messages and can be
      // told to take one now is told, and goes on (lib/runner.mjs inboxFeed); any other stops.
      if (params?.now === true && task.state === 'running' && task.activeSendNow === true) {
        const bot = botOfKey(task.activeRole ?? '') ?? null, rows = pendingRequests(row.root), waiting = rows.filter(item => item.state === 'queued' && String(item.continuationTaskId) === String(task.id) && typedRequest(item));
        const front = new Set(typedFront(rows, task.id, bot).filter(item => !item.back).map(item => item.id));
        if (waiting.length && waiting.every(item => front.has(item.id))) { wake(row.id); return { stopping: false, now: sendTypedNow(row.root, String(task.id), bot) }; }
      }
      wake(row.id); sendCommand({ type: 'stop', root: row.root, taskId: String(taskId) }); ctx.kick?.();
      return { stopping: true };
    },
    // A session here renamed from my other computer, as /rename and e rename it here
    // (setTitle): the same rule for a name, and an empty one takes the owner's name away.
    // title: the name it chose, or null; titleBy: who chose it; shown: what lists show.
    'elu.remote.rename': (params, session) => {
      needSee(ctx, session); if (typeof params?.title !== 'string') refuse('Write the new name.');
      const { repo, task } = sessionHere(session, params), saved = setTitle(repo, String(task.id), params.title);
      edited(repo, saved);
      return { title: saved.title ?? null, titleBy: saved.titleBy ?? null, shown: short(taskTitle(saved), 80) };
    },
    // A session here checked from my other computer, as /done and ⇧→ on its Kanban card check
    // it here (lib/owner-check.mjs): with no answer, what the check shows; with one (done, goal
    // or copy, with the new goal he typed), that answer, as his. Only the owner answers a check,
    // so an answer comes only from one of his own computers (needMine): a teammate's computer
    // would set the goal as his typed words, with no teammate rules, or start a copy in the
    // session's own mode, Full access too.
    'elu.remote.check': (params, session) => {
      if (params?.answer != null) { needSee(ctx, session); needMine(session); }
      // look: the session's Task as its header's Task shows it, at any time (lib/owner-check.mjs
      // taskView). It only shows it, so a teammate's computer may ask it of a shared project.
      const looks = params?.answer == null && params?.look === true;
      const { repo, task } = looks ? sessionAt(session, params) : sessionHere(session, params);
      seenRoot(needSee(ctx, session), repo.root);
      if (looks) {
        let approvals = []; try { const oversees = overseers(); approvals = pendingApprovals({ taskId: String(task.id) }).filter(item => (!item.root || item.root === repo.root) && !overseenAsk(oversees, item)); } catch { approvals = []; }
        return taskView(repo, task, { approvals, decisions: isMyComputer(session?.key) });
      }
      if (params?.answer == null) return checkView(repo, task);
      // A copy starts with the session's bots and that computer's goal: never with the bot that oversees the sessions (overseers).
      if (params.answer === 'copy') { const overseeing = sessionBots(task).find(overseers()); if (overseeing) refuse(ONLY_OWNER(overseeing)); }
      // The new goal or message, whole: in the request, or in elu.text.put pieces ahead of it (longText).
      const message = messageOf(params, session);
      if (message.text != null && typeof message.text !== 'string') refuse('Write the new goal as text.');
      // away: what he typed there picks no step of Auto model here (lib/auto-model.mjs ownerWords).
      const result = answerCheck(repo, repo.project ?? repo.root, task, params.answer, message.text ?? '', { away: true });
      message.drop(); edited(repo, task); ctx.kick?.();
      return { ...result, shown: short(taskTitle(task), 80) };
    },
    // A session here archived from my other computer, or brought back (archived: false), as
    // /archive, c and u do here: one at work is not archived, and the owner's messages to it
    // that did not run go with it. A new message brings it back, as here.
    'elu.remote.archive': (params, session) => {
      const { repo, task } = sessionHere(session, params), id = String(task.id), shown = short(taskTitle(task), 80);
      if (params?.archived === false) { reopenSession(repo, id); edited(repo, task); return { archived: false, shown }; }
      if (['running', 'preparing'].includes(task.state)) refuse(`"${firstWords(taskTitle(task), 40)}" is running. Stop it first with /stop.`);
      closeSession(repo, id);
      try { for (const request of heldBySession(pendingRequests(repo.root)).get(id) ?? []) if (!request.origin) removeRequest(repo.root, request.id); } catch { /* What did not run stays, as it was. */ }
      edited(repo, task);
      return { archived: true, shown };
    },
    // Archived sessions here deleted for good from my other computer, as x deletes them here
    // (lib/session-delete.mjs), by their place here (refs). check: only what each would lose
    // that is on no remote. learn: first the lessons run here, on the project's model, saved to
    // its context as here (projects.mjs learnArchived); when that does not work, nothing is
    // deleted. The run stops when that computer asks (stop) or its connection closes. keep:
    // work on no remote stays in its folder and on its branch. seen: the work on no remote of
    // each that the owner was told of there; one that holds more by now is not deleted, and
    // says so, so he is asked again. A computer from before sends none: the work as it is when
    // this arrives counts as told.
    'elu.remote.delete': (params, session) => {
      needSee(ctx, session);
      if (params?.stop === true) { const run = cleaning.get(session.key); run?.abort(); return { stopping: Boolean(run) }; }
      const refs = Array.isArray(params?.refs) ? params.refs : [];
      if (!refs.length || !refs.every(ref => typeof ref === 'string' && REF.test(ref))) refuse('Choose a session.');
      const found = [...new Set(refs)].map(ref => { const { repo, task } = sessionHere(session, { ref }); return { ref, repo, task, shown: short(taskTitle(task), 80) }; });
      for (const row of found) {
        const named = `"${firstWords(taskTitle(row.task), 40)}"`;
        if (['running', 'preparing'].includes(row.task.state)) refuse(`${named} is running. Stop it first with /stop.`);
        let board = null; try { board = readBoard(row.repo); } catch { board = null; }
        if (!board || !sessionArchived(board, row.task)) refuse(board && sessionClosed(board, row.task) ? `${named} is in Done, not archived.` : `${named} is not archived. Archive it first.`);
      }
      if (params.check === true) return { sessions: found.map(row => ({ ref: row.ref, shown: row.shown, ...unpushedWork(row.repo, row.task) })) };
      // Work on no remote as it is now, before the lessons run: more of it after, which nobody
      // was asked about, is kept (deleteSession, seen). One that holds more now than the owner
      // was told of is not deleted; one that holds less is measured from what it holds now.
      const count = value => Number.isSafeInteger(value) && value >= 0;
      const told = new Map((Array.isArray(params.seen) ? params.seen : []).filter(row => isObject(row) && typeof row.ref === 'string' && count(row.commits) && count(row.edits)).map(row => [row.ref, { commits: row.commits, edits: row.edits }]));
      const seen = new Map(), refused = [];
      if (params.keep !== true) for (const row of found) {
        const now = unpushedWork(row.repo, row.task), was = told.get(row.ref);
        if (was && (now.commits > was.commits || now.edits > was.edits)) refused.push({ ref: row.ref, line: `"${firstWords(row.shown, 40)}": It now has ${unpushedText(now)}. Clean it up again to be asked about it.` });
        else seen.set(row.ref, now);
      }
      const going = found.filter(row => !refused.some(item => item.ref === row.ref));
      const remove = (lines = []) => {
        const deleted = [], failed = refused.map(item => item.line);
        for (const row of going) {
          try { const result = deleteSession(row.repo, String(row.task.id), { keep: params.keep === true, seen: seen.get(row.ref) ?? null }); deleted.push({ ref: row.ref, shown: row.shown, ...(result.kept ? { kept: { branch: short(result.kept.branch ?? '', 200) || null } } : {}) }); }
          catch (error) { failed.push(`"${firstWords(row.shown, 40)}": ${firstLine(error?.message)}`); }
        }
        // What watched a deleted session here goes with it.
        const gone = new Set(found.filter(row => deleted.some(item => item.ref === row.ref)).map(row => `${row.repo.root}\0${row.task.id}`));
        for (const row of hosted()) if (gone.has(`${row.root}\0${row.taskId}`)) for (const ext of ['json', 'jsonl']) fs.rmSync(hostFile(row.id, ext), { force: true });
        relist(); ctx.soon?.();
        return { lines, deleted, failed };
      };
      // One that holds more than he was told of is not read for lessons either.
      if (params.learn !== true || !going.length) return remove();
      if (cleaning.has(session.key)) refuse('A clean-up from that computer is still reading its sessions.');
      const stopper = new AbortController(), closed = () => stopper.abort();
      cleaning.set(session.key, stopper); session.once?.('close', closed);
      return (async () => {
        const lines = [];
        try { for (const root of new Set(going.map(row => row.repo.root))) { const part = going.filter(row => row.repo.root === root); lines.push(...await learnArchived(part[0].repo, part.map(row => String(row.task.id)), { signal: stopper.signal })); } }
        catch (error) { refuse(stopper.signal.aborted ? 'Stopped before the lessons were saved.' : firstLine(error?.message) || 'The lessons run did not work.'); }
        finally { cleaning.delete(session.key); session.off?.('close', closed); }
        return remove(lines);
      })();
    },
    // An action the session waits on there. The first answer wins, here or there.
    // always ('project' or 'all'): a was pressed there. The rule is kept on this computer,
    // where the session runs and its relay reads the rules, made here from the request itself.
    // A refresh script to keep is allowed here only, where the question shows it whole.
    'elu.remote.answer': (params, session) => {
      needSee(ctx, session); const row = hostedFor(session, params?.id); needAct(ctx, session, row.root);
      const { taskId } = taskOf(row);
      if (!['allow', 'deny'].includes(params.decision)) refuse('Answer allow or deny.');
      if (params.always != null && (!['project', 'all'].includes(params.always) || params.decision !== 'allow')) refuse('Keep the rule for this project or all your projects.');
      // A rule for every project here reaches projects that computer does not share: only this
      // computer keeps one. For the shared project it may, as it may start sessions in it.
      if (params.always === 'all') refuse(`Keep the rule for this project. A rule for all projects is kept on ${hereAt(ctx)} itself.`);
      if (typeof params.approval !== 'string' || !taskId) refuse('That approval was already answered.');
      // What the bot that oversees the sessions asks is answered here alone: from there it reads as answered (overseers).
      const oversees = overseers(), waiting = pendingApprovals({ taskId: String(taskId) }).find(item => item.id === params.approval && (!item.root || item.root === row.root) && !overseenAsk(oversees, item));
      if (!waiting) return { answered: false };
      if (waiting.tool === SCRIPT_TOOL && params.decision === 'allow') refuse('A refresh script is allowed on the computer it runs on, where it shows whole. n declines it from here.');
      wake(row.id);
      if (params.always) {
        const repo = repoOf(row.root), task = repo ? readTask(repo, taskId) : null;
        const sessionOf = item => { try { const at = repoOf(item.root); return at && item.taskId ? readTask(at, item.taskId) : null; } catch { return null; } };
        const kept = keepRule(waiting, task?.origin, params.always, { sessionOf }); ctx.soon?.();
        return { answered: kept.answered, kept: kept.summary };
      }
      const answered = answerApproval(waiting.id, params.decision); ctx.soon?.();
      return { answered };
    },
    // The session's Task: approved, its work starts; rejected, nothing changes.
    'elu.remote.task': (params, session) => {
      needSee(ctx, session); const row = hostedFor(session, params?.id); needAct(ctx, session, row.root);
      const { taskId } = taskOf(row), repo = repoOf(row.root);
      if (!['approve', 'reject'].includes(params.decision)) refuse('Approve or reject the Task.');
      if (!taskId || !repo) refuse('No Task waits for your approval in this session.');
      const task = readTask(repo, taskId);
      if (['running', 'preparing'].includes(task.state)) refuse('This session is working. Answer its Task when it stops.');
      if (!waitingTask(sessionTasks(repo, taskId))) return { answered: false };
      wake(row.id); if (params.decision === 'reject') { rejectTask(repo, taskId); ctx.soon?.(); return { answered: true }; }
      const plan = approveTask(repo, taskId);
      wake(row.id); enqueue(row.root, `Approved the Task: ${plan.title}`, { continuationTaskId: String(taskId), priority: 0, approved: true, computer: session.key }); ctx.kick?.(); ctx.soon?.();
      return { answered: true };
    },
    // The session's settings, from one of the owner's own computers alone (needMine): its access
    // (Full access too: the owner chose it there), its model and the effort of it, the bots in it,
    // and the model of each, as /permissions, /model, /bots and /agent change set them here, from
    // its next turn. Under the project's access rules here (needAct), as a rename is. Every part
    // is checked before any is saved; the answer says what each is now.
    [REMOTE_METHODS.settings]: (params, session) => {
      needSee(ctx, session); needMine(session);
      const { repo, task } = sessionHere(session, params), id = String(task.id), wanted = checkSettings(params, task);
      const known = reportedModels([task]), lines = []; let later = false;
      const changed = result => { later ||= result.later === true; if (result.line) lines.push(short(result.line, 300)); };
      // The model first: one this session cannot take (its saved policy) refuses the change before the rest is kept.
      if (wanted.model) {
        let from = null; try { from = sessionModel(repo, readTask(repo, id)); } catch { from = null; }
        const was = { ...(from ?? wanted.model), effort: task.leadEffort ?? null };
        changed(changeAgent(repo, id, { to: wanted.model, line: agentLine(modelLabel(was, known), was, wanted.model, known) }));
      }
      if (wanted.bots) setBots(repo, id, wanted.bots);
      for (const [bot, to] of wanted.botModels) {
        const saved = getBot(bot), was = saved ? sessionBot(readTask(repo, id), saved) : to;
        changed(changeAgent(repo, id, { bot, to, line: agentLine(`@${bot}`, { vendor: was.vendor, model: was.model ?? null, effort: was.effort ?? null }, to, known) }));
      }
      if (wanted.access) setPermissions(repo, id, wanted.access);
      const saved = readTask(repo, id); edited(repo, saved);
      let model = null; try { const choice = sessionModel(repo, saved); model = choice ? short(modelLabel(choice, known), 40) : null; } catch { model = null; }
      return { access: saved.permissions ?? null, model, effort: saved.leadEffort ?? null, bots: sessionBots(saved), ...(later ? { later: true } : {}), lines };
    },
    // The last rows of the session's active run, else of its last one (rows, at most
    // LOG_ROWS_MAX; role: 'lead' or 'bot:<name>'): its messages, tool calls and results, with what
    // reads as a secret cut out. To one of the owner's own computers alone (needMine).
    [REMOTE_METHODS.log]: (params, session) => {
      needSee(ctx, session); needMine(session);
      const rows = rowsAsked(params?.rows), role = params?.role == null ? null : ROLE(params.role) ? params.role : refuse('Name the run by its role: lead or bot:<name>.');
      const { repo, task } = sessionAt(session, params);
      return sessionLog(repo, task, { rows, role });
    },
    // The session's agents as its Agents tab lists them (lib/session-agents.mjs), or the thread of
    // one of them (agent: its id; rows: how many of its newest entries). To one of the owner's own
    // computers alone (needMine).
    [REMOTE_METHODS.agents]: (params, session) => {
      needSee(ctx, session); needMine(session);
      const { repo, task } = sessionAt(session, params), rows = sessionAgentRows(repo, task);
      // At most 200 rows of a few hundred bytes each: well within one answer.
      if (params?.agent == null) return { agents: rows.slice(0, 200).map(agentRow) };
      if (typeof params.agent !== 'string' || !rows.some(row => row.id === params.agent)) refuse('That agent is not in this session.');
      const count = rowsAsked(params.rows), thread = agentThread(repo, task, params.agent, { rows: count });
      const { kept, cut } = newestThatFit((Array.isArray(thread) ? thread : []).filter(isObject).slice(-count).map(agentEntry));
      return { agent: params.agent, entries: kept, ...(cut ? { more: true } : {}) };
    },
    // The owner's decisions for the session and what its Task's goal gets (lib/owner-decisions.mjs
    // updateTask), changed for him by the bot that oversees his sessions on one of his own
    // computers (needMine). Never in a session a teammate, or a teammate's computer, started here.
    [REMOTE_METHODS.decisions]: (params, session) => {
      needSee(ctx, session); needMine(session);
      const { repo, task } = sessionHere(session, params);
      if (isObject(task.origin) && !(task.origin.mine === true && isMyComputer(task.origin.machine))) refuse("That session is a teammate's: only its owner changes its task.");
      if (task.botChat || task.standup) refuse('That session is a bot\'s own chat or a Standup: its task is not changed from another computer.');
      if (!BOT_NAME.test(params?.by ?? '')) refuse('Name the bot that updates the task.');
      const done = updateOwnerTask(repo, String(task.id), params?.change, { by: params.by });
      ctx.soon?.();
      return { decisions: done.decisions, line: done.line, ...(done.goal ? { goal: true } : {}) };
    },
    // A shared project's Kanban here, read and changed from another computer with this computer's
    // own code (remote-board.mjs): read by any computer on it, changed under its access rules.
    'elu.remote.board': (params, session) => boardOf(boardRepo(ctx, session, params), params.project),
    'elu.remote.boardAct': (params, session) => { const repo = boardRepo(ctx, session, params); needAct(ctx, session, repo.root); const done = boardAct(repo, params, { kick: () => { ctx.kick?.(); ctx.soon?.(); } }); relist(); ctx.soon?.(); return done; },
    // A standup of another computer (lib/peer/standup.mjs): the sessions here it names are
    // asked, each in its own read-only answer turn; their answers are read back, or waiting stops.
    // Only sessions of the projects shared with it, in Auto (standup.mjs, standupRoots).
    // The chat of the bot that oversees the sessions is asked nothing: it reads as a session that is gone (overseers).
    'elu.remote.standup': (params, session) => {
      needSee(ctx, session);
      const oversees = overseers(), repos = registeredProjects(), refs = isObject(params) && Array.isArray(params.refs) ? params.refs : [];
      const chat = ref => { if (typeof ref !== 'string' || !REF.test(ref)) return false; const [project, id] = ref.split(':'), repo = repos.find(row => projectKey(row.root) === project); try { return Boolean(repo) && oversees(readTask(repo, id).botChat); } catch { return false; } };
      const left = refs.filter(chat), asked = left.length ? { ...params, refs: refs.filter(ref => !left.includes(ref)) } : params;
      const out = hostStandup(asked, session.key, { projectKey, kick: () => { ctx.kick?.(); ctx.soon?.(); }, allowed: root => { try { needAct(ctx, session, root); return true; } catch { return false; } } });
      return left.length && isObject(out) ? { ...out, skipped: [...(out.skipped ?? []), ...left.map(ref => ({ ref, why: 'gone' }))] } : out;
    },
    'elu.remote.standupRead': (params, session) => { needSee(ctx, session); return hostStandupRead(params, session.key); },
    'elu.remote.standupStop': (params, session) => { needSee(ctx, session); return hostStandupStop(params, session.key); },
    // More of the chat: the viewer's owner paged up to the oldest entry it holds, the one at
    // the place before. The next look sends the entries from the place from up to that one,
    // and every look after it starts there.
    // places: the viewer followed this session from before entries said their place (an ELU
    // up to 0.1.19 on either side then): the entries of the next look go out again, with it.
    'elu.remote.older': (params, session) => {
      const roots = needSee(ctx, session);
      const row = hostedFor(session, params?.id); seenRoot(roots, row.root);
      if (params.places === true) { row.resend = Number.MAX_SAFE_INTEGER; saveHosted(row); wake(row.id); ctx.soon?.(); return { from: row.from ?? null }; }
      if (!Number.isSafeInteger(params.from) || params.from < 1 || !Number.isSafeInteger(params.before) || params.before <= params.from) refuse('Say which entries to show.');
      row.from = Math.min(row.from ?? Infinity, params.from); row.resend = params.before; saveHosted(row);
      wake(row.id); ctx.soon?.();
      return { from: row.from };
    },
    // Catch-up: the events after a seq, as many as fit; more says there are others.
    'elu.remote.since': (params, session) => {
      const roots = needSee(ctx, session);
      const row = hostedFor(session, params?.id); seenRoot(roots, row.root);
      const after = Number.isSafeInteger(params.after) && params.after >= 0 ? params.after : 0;
      const events = []; let size = 0, more = false;
      for (const event of eventsAfter(row, after)) { const length = bytesOf(event); if (events.length && size + length > BATCH_BYTES) { more = true; break; } events.push(event); size += length; }
      return { id: row.id, events, more, last: row.seq, first: row.first ?? 1 };
    },
  };
}

// ---- Viewer: the machine the owner started the session from ----

// Every view, as the daemon reads them each tick and on each list of a computer, and as the
// app reads them about twice a second. A busy session's view runs to megabytes: on 2026-11-26,
// 69 views (11 MB) took 45 ms a read, and the app lagged; on 2026-12-02, 112 views (18.6 MB)
// were read by the daemon several times every 2 s with nothing changed. A view is parsed again
// only when its file changed: each save is a new file (atomic), so its inode changes, and a save
// here forgets what was read of it. The rows are shared between reads, so a reader never changes
// them. The daemon keeps only what it decides by (viewHead): a view's chat, steps and diff are
// read again where they are changed (readRow).
const viewCache = new Map(), headCache = new Map();
const BODY = ['entries', 'steps', 'runs', 'diff', 'partialDiff', 'partial', 'partialHeld', 'partialMessage', 'waiting', 'plan', 'approvals'];
const viewHead = row => { if (!row) return row; const head = { ...row }; for (const key of BODY) delete head[key]; return head; };
function viewRows(cache, shape) {
  const seen = new Set(), rows = [];
  for (const id of list(peerFile('remote', 'view'))) {
    const file = viewFile(id); seen.add(file);
    let stat; try { stat = fs.lstatSync(file); } catch { cache.delete(file); continue; }
    const key = `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
    let kept = cache.get(file);
    if (kept?.key !== key) { kept = { key, row: shape(readRow(file)) }; cache.set(file, kept); }
    rows.push(kept.row);
  }
  for (const file of cache.keys()) if (!seen.has(file)) cache.delete(file);
  return rows.filter(row => row && ID.test(row.id ?? '') && HEX64.test(row.machine ?? ''));
}
const viewed = () => viewRows(headCache, viewHead);
const viewedForReads = () => {
  const rows = viewRows(viewCache, withPatch);
  for (const file of patchCache.keys()) if (!viewCache.has(file.replace(/\.patch\.json$/, '.json'))) patchCache.delete(file);
  return rows;
};
// A view's diff is kept beside it (<id>.patch.json), written only when a new one has come: the
// view itself, rewritten on every event, then holds only its summary (apart). A view saved by
// ELU 0.1.65 or earlier holds its diff whole, and is read as it is until its next save.
const viewPatch = id => peerFile('remote', 'view', `${id}.patch.json`);
const patchCache = new Map();
function withPatch(row) {
  if (row?.diff?.apart !== true || !ID.test(row.id ?? '')) return row;
  const file = viewPatch(row.id);
  let patch = '';
  try {
    noSymlinks(file); const stat = fs.lstatSync(file), key = `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
    let kept = patchCache.get(file);
    if (kept?.key !== key) { const value = JSON.parse(fs.readFileSync(file, 'utf8')); kept = { key, patch: typeof value === 'string' ? value : '' }; patchCache.set(file, kept); }
    patch = kept.patch;
  } catch { patchCache.delete(file); }
  return { ...row, diff: { summary: row.diff.summary, patch } };
}
const forgetView = id => { viewCache.delete(viewFile(id)); headCache.delete(viewFile(id)); };
// Written compact: a view is written on every event, and indenting it made it a third larger.
const saveView = row => {
  mkdir(peerFile('remote', 'view'));
  let out = row;
  if (typeof row.diff?.patch === 'string') { atomic(viewPatch(row.id), JSON.stringify(row.diff.patch)); out = { ...row, diff: { summary: row.diff.summary, apart: true } }; }
  else if (!row.diff) fs.rmSync(viewPatch(row.id), { force: true });
  atomic(viewFile(row.id), `${JSON.stringify(out)}\n`);
  forgetView(row.id);
};
const dropView = id => { fs.rmSync(viewFile(id), { force: true }); fs.rmSync(viewPatch(id), { force: true }); forgetView(id); };
const cleanEntry = event => ({ ...(Number.isSafeInteger(event.n) && event.n > 0 ? { n: event.n } : {}), role: short(event.role, 80), at: typeof event.at === 'string' ? event.at : null, text: short(event.text, Infinity), ...(event.lead === true ? { lead: true } : {}), ...(typeof event.bot === 'string' && BOT_NAME.test(event.bot) ? { bot: event.bot } : {}), ...(event.failed === true ? { failed: true } : {}), ...(event.quiet === true ? { quiet: true } : {}), ...(event.shell === true ? { shell: true } : {}), ...(event.during === true ? { during: true } : {}), ...(event.line === true ? { line: true, ...(event.via === true ? { via: true } : {}) } : {}), ...(event.update === true ? { update: true } : {}), ...(event.beside === true ? { beside: true } : {}), ...(HEX64.test(event.computer ?? '') ? { computer: event.computer } : {}), ...entryModel(event), ...(event.during === true ? readMarks(event) : {}), ...(event.whileWorking === true ? { whileWorking: true } : {}), ...askedOn(event), ...ownerMark(event) });
// The model and effort that wrote an entry, from a computer whose ELU sends them; one that
// does not read as a model name or an effort is left out.
const entryModel = event => ({ ...(typeof event.model === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/@[\]-]{0,79}$/.test(event.model) ? { model: event.model } : {}), ...(typeof event.effort === 'string' && /^[a-z]{1,12}$/.test(event.effort) ? { effort: event.effort } : {}) });
const STATES = ['starting', 'preparing', 'running', 'needs_input', 'answered', 'ready', 'unverified', 'blocked', 'stopped', 'gone'];
// An entry joins the ones kept: the newest ENTRIES_KEPT. Once the owner paged up (row.paged)
// none is let go, so what he loaded stays while the chat goes on; earlier entries then arrive
// after later ones, so they are put in time order, and one already here is not kept twice.
// The place of the oldest entry held, 1 when it is the first of the chat or says no place.
export const firstPlace = row => (row?.entries ?? []).reduce((least, entry) => Number.isSafeInteger(entry.n) && entry.n < least ? entry.n : least, Infinity);
function keepEntry(row, entry) {
  // One held without a time is the same entry when it comes again with one (a review from before 0.1.20).
  const held = row.entries ?? [], same = held.findIndex(item => (item.at === entry.at || !item.at) && item.role === entry.role && item.text === entry.text);
  // Sent again, an entry is kept once, and takes the place and the time it now says, and what
  // the turn that took it did with it since (readMarks: answered, or carried on).
  // So does the question it ended on, which an entry sent before it was sent lacks (askedOn).
  const marks = item => JSON.stringify(readMarks(item)), asked = item => JSON.stringify(askedOn(item));
  if (same >= 0) { if (entry.n && held[same].n !== entry.n || entry.at && !held[same].at || entry.computer && held[same].computer !== entry.computer || marks(entry) !== marks(held[same]) || asked(entry) !== asked(held[same])) row.entries = held.map((item, index) => index === same ? entry : item); return; }
  // One sent again after later ones (refill) goes in its place, so the oldest are the ones let go.
  const after = Number.isSafeInteger(entry.n) ? held.findIndex(item => Number.isSafeInteger(item.n) && item.n > entry.n) : -1;
  row.entries = row.paged ? inTimeOrder([...held, entry]) : (after < 0 ? [...held, entry] : [...held.slice(0, after), entry, ...held.slice(after)]).slice(-ENTRIES_KEPT);
}
// The place of the newest entry held, 0 when none says one.
const lastPlace = row => (row?.entries ?? []).reduce((most, entry) => Number.isSafeInteger(entry.n) && entry.n > most ? entry.n : most, 0);
// A session whose work is all committed has finished, and its computer says so (finished). A
// computer on a version up to 0.1.20 stopped such a session for its own commit and sent that
// refusal as its error: here it reads as finished too, never as one to send again. Any other
// error is kept as it came.
const ownCommitRow = row => ownCommitStop(row?.error) ? { ...row, state: 'unverified', error: null, finished: true } : row;
// Where a session's row counts from on its own computer (rowSince, lib/kanban.mjs), as it sent it.
const cleanSince = value => isObject(value) && time(value.at) ? { ...(value.run === true ? { run: true } : {}), at: new Date(time(value.at)).toISOString() } : null;
// A Blocked line as that computer sent it: text, and the words in it of what is done there
// (there), kept only when they are part of the line.
const BLOCKED_TEXT = 400;
const cleanBlocked = value => (Array.isArray(value) ? value : []).filter(item => isObject(item) && typeof item.text === 'string').slice(0, 3).map(item => {
  const text = short(item.text, BLOCKED_TEXT), there = typeof item.there === 'string' ? short(item.there, 40) : '';
  return { text, ...(there.trim() && text.includes(there) ? { there } : {}) };
}).filter(item => item.text.trim());
// What waits to run there, every one whole, each field checked.
// A note of the bot that oversees the sessions there says so (overseer), with the bot's name (from).
const heldList = list => (Array.isArray(list) ? list : []).filter(isObject).map(item => ({ at: typeof item.at === 'string' ? item.at : null, text: short(item.text, Infinity), state: HELD.includes(item.state) ? item.state : 'queued', ...(item.reason ? { reason: short(item.reason, 300) } : {}), ...(item.yes === true ? { yes: true } : {}), ...(HEX64.test(item.computer ?? '') ? { computer: item.computer } : {}),
  ...(item.overseer === true && typeof item.from === 'string' && BOT_NAME.test(item.from.slice(1)) && item.from.startsWith('@') ? { from: item.from, overseer: true } : {}), ...(TAKES.includes(item.takes) ? { takes: item.takes } : {}), ...(item.stops === true ? { stops: true } : {}),
  ...(isObject(item.aside) && ASIDE_STATES.includes(item.aside.state) ? { aside: { state: item.aside.state, ...(item.aside.state === 'answered' ? { text: short(item.aside.text, Infinity), who: short(item.aside.who ?? '', 80), at: stamp(item.aside.at) } : {}), ...(item.aside.state === 'failed' ? { error: short(item.aside.error ?? '', 300) } : {}) } } : {}), ...ownerMark(item) }));
// One event folded into the session as the viewer keeps it. Every field is checked: the
// other side is my own computer, but what it sends is a model's output.
function apply(row, event) {
  switch (event.type) {
    case 'state':
      // What waits there: how many messages for the working turn (held), or what the next one waits for before it starts (waits).
      { const held = Number.isInteger(event.held) && event.held > 0 ? Math.min(event.held, 999) : 0, waits = cleanWait(event.waits); if (held) row.held = held; else delete row.held; if (waits) row.waits = waits; else delete row.waits; }
      // It has not started there because it waits for a yes on that computer (yes).
      if (event.yes === true) row.yes = true; else delete row.yes;
      Object.assign(row, { state: STATES.includes(event.state) ? event.state : 'stopped', title: short(event.title ?? row.title, 80), mode: ['ask', 'auto', 'full'].includes(event.mode) ? event.mode : null, place: ['worktree', 'branch', 'here'].includes(event.place) ? event.place : 'worktree',
        bots: Array.isArray(event.bots) ? event.bots.filter(name => typeof name === 'string' && BOT_NAME.test(name)).slice(0, CHAT_BOTS_MAX) : [], activeRole: typeof event.activeRole === 'string' ? short(event.activeRole, 40) : null,
        error: event.error ? short(event.error, 400) : null, question: event.question ? short(event.question, 2000) : null, choices: Array.isArray(event.choices) ? event.choices.slice(0, 8).map(choice => short(choice, 200)) : [],
      });
      if (event.finished === true) row.finished = true; else delete row.finished;
      // How it ended, when its board there has it in Done with its Task open; none from an older computer.
      if (typeof event.ended === 'string' && event.ended.trim()) row.ended = short(event.ended, 40); else delete row.ended;
      Object.assign(row, ownCommitRow(row));
      if (typeof event.model === 'string' && event.model) row.model = short(event.model, 40); else delete row.model;
      // Who a message with no @name goes to there: a bot's name, or null for its model; none from an older computer.
      if (typeof event.talks === 'string' && BOT_NAME.test(event.talks)) row.talks = event.talks; else if (event.talks === null) row.talks = null; else delete row.talks;
      if (cleanSince(event.since)) row.since = cleanSince(event.since); else delete row.since;
      // How many of its newest rows marked beside were answered beside the turn that works there now.
      if (Number.isSafeInteger(event.beside) && event.beside > 0) row.beside = Math.min(event.beside, ENTRIES_KEPT); else delete row.beside;
      // The Blocked lines its window shows there, at most three; none from an older computer.
      { const blocked = cleanBlocked(event.blocked); if (blocked.length) row.blocked = blocked; else delete row.blocked; }
      break;
    // An entry or a diff longer than one event carries arrives in several (entry+, diff+): it
    // is kept apart until its last one is here, and only then shown, whole.
    case 'entry':
      delete row.partial;
      if (event.more === true) row.partial = { ...event, text: String(event.text ?? '') };
      else keepEntry(row, cleanEntry(event));
      break;
    case 'entry+':
      if (!row.partial) break;
      row.partial.text += String(event.text ?? '');
      if (event.more !== true) { keepEntry(row, cleanEntry(row.partial)); delete row.partial; }
      break;
    case 'step': row.steps = [...row.steps ?? [], { at: typeof event.at === 'string' ? event.at : null, text: short(event.text, STEP_MAX) }].slice(-STEPS_KEPT); break;
    // A run of the model or a bot there, and each of its steps by its place in the run.
    case 'run': {
      const run = runOf(row, event.run); if (!run) break;
      Object.assign(run, { role: event.role === 'lead' || (typeof event.role === 'string' && event.role.startsWith('bot:') && BOT_NAME.test(event.role.slice(4))) ? event.role : run.role, startedAt: stamp(event.startedAt), at: stamp(event.at), ...(event.stopped === true ? { stopped: true } : {}) });
      // Each run event says all of it: one that came as stopped and then as the run that ended
      // by itself (a run kept as a stop too, sent by ELU up to 0.1.66) is that run.
      if (event.stopped !== true) delete run.stopped;
      if (Number.isSafeInteger(event.count) && event.count >= 0 && event.count < run.steps.length) run.steps.length = event.count;
      // A run there that prints only when it ends, while it works: the name of its program.
      if (typeof event.silent === 'string' && event.silent.trim() && !run.at) run.silent = short(event.silent, 40); else delete run.silent;
      break;
    }
    case 'act': {
      const run = runOf(row, event.run), step = cleanStep(event); if (!run || !step || !Number.isSafeInteger(event.n) || event.n < 0 || event.n > run.steps.length) break;
      run.steps[event.n] = step; break;
    }
    case 'approvals': row.approvals = (Array.isArray(event.list) ? event.list : []).slice(0, 10).filter(item => isObject(item) && /^[A-Za-z0-9_-]{1,160}$/.test(item.id ?? '')).map(item => ({ id: item.id, role: short(item.role ?? 'lead', 40), summary: short(item.summary, 200), at: typeof item.at === 'string' ? item.at : null, ...(typeof item.always === 'string' && item.always.trim() ? { always: short(item.always, 200) } : {}) })); break;
    case 'plan': row.plan = isObject(event.plan) ? cleanPlan(event.plan) : null; break;
    // What waits to run there: the list in one event from a computer on ELU 0.1.28 or earlier;
    // from a newer one, whole in held events (held marks the list that is only for an older viewer).
    case 'waiting': if (event.held !== true) row.waiting = heldList(event.list); break;
    case 'held':
    case 'held+':
      if (event.type === 'held') row.partialHeld = '';
      else if (typeof row.partialHeld !== 'string') break;
      row.partialHeld += String(event.list ?? '');
      if (event.more !== true) { let list = null; try { list = JSON.parse(row.partialHeld); } catch { list = null; } delete row.partialHeld; if (Array.isArray(list)) row.waiting = heldList(list); }
      break;
    // A run that waits to start there: its message, whole, in as many events as it takes.
    case 'message':
    case 'message+':
      if (event.type === 'message') row.partialMessage = '';
      else if (typeof row.partialMessage !== 'string') break;
      row.partialMessage += String(event.text ?? '');
      if (event.more !== true) { if (row.queued) row.text = short(row.partialMessage, Infinity); delete row.partialMessage; }
      break;
    case 'diff':
      delete row.partialDiff;
      if (event.more === true) row.partialDiff = { summary: event.summary, patch: String(event.patch ?? '') };
      else row.diff = { summary: short(event.summary, 80), patch: short(event.patch, Infinity) };
      break;
    case 'diff+':
      if (!row.partialDiff) break;
      row.partialDiff.patch += String(event.patch ?? '');
      if (event.more !== true) { row.diff = { summary: short(row.partialDiff.summary, 80), patch: short(row.partialDiff.patch, Infinity) }; delete row.partialDiff; }
      break;
    default: break;
  }
}
// The Task of a session there. Its goal and objectives may be the owner's own words (his
// check's new goal, lib/owner-check.mjs), so they, the description that carries them and every
// objective come whole; met marks any of them.
function cleanPlan(plan) {
  const words = (value, max) => short(value ?? '', max), objectives = (Array.isArray(plan.objectives) ? plan.objectives : []).map(text => words(text, Infinity));
  return { title: words(plan.title, 80), description: words(plan.description, Infinity), goal: words(plan.goal, Infinity), objectives,
    priority: words(plan.priority, 10), severity: words(plan.severity, 10), state: ['proposed', 'approved', 'rejected', 'done'].includes(plan.state) ? plan.state : 'proposed',
    // Who let its work start when the owner's own yes did not: a schedule, a handoff, or the session's mode.
    ...(['schedule', 'handoff'].includes(plan.startedBy) ? { startedBy: plan.startedBy } : {}), ...(approvesTasks(plan.approvedBy) ? { approvedBy: plan.approvedBy } : {}),
    subtasks: (Array.isArray(plan.subtasks) ? plan.subtasks : []).slice(0, 30).map(step => ({ text: words(step?.text, 200), state: ['todo', 'doing', 'done'].includes(step?.state) ? step.state : 'todo' })),
    met: [...new Set((Array.isArray(plan.met) ? plan.met : []).filter(n => Number.isInteger(n) && n >= 1 && n <= objectives.length))], proposedAt: stamp(plan.proposedAt), rejectedAt: stamp(plan.rejectedAt),
    // From a build before success criteria and estimates: none, read as not set.
    approvedAt: stamp(plan.approvedAt), doneAt: stamp(plan.doneAt), criteria: (Array.isArray(plan.criteria) ? plan.criteria : []).slice(0, 8).map(text => words(text, 200)).filter(Boolean),
    estimateMinutes: readMinutes(plan.estimateMinutes), etaMinutes: readMinutes(plan.etaMinutes, { zero: true }), etaAt: stamp(plan.etaAt),
    // From a build before artifacts: none.
    ...(Array.isArray(plan.artifacts) && plan.artifacts.length ? { artifacts: readSharedArtifacts(plan.artifacts) } : {}) };
}
const stamp = value => typeof value === 'string' && value.length <= 40 ? value : null;
// The run a run or act event names, made when it is new; the newest RUNS_KEPT are kept.
function runOf(row, id) {
  if (typeof id !== 'string' || !/^[0-9a-f]{16}$/.test(id)) return null;
  row.runs = Array.isArray(row.runs) ? row.runs : [];
  let run = row.runs.find(item => item.run === id);
  if (!run) { run = { run: id, role: 'lead', startedAt: null, at: null, steps: [] }; row.runs = [...row.runs, run].slice(-RUNS_KEPT); }
  return run;
}
const STEP_KINDS = ['thinking', 'tool', 'text', 'plan', 'background'], STEP_STATES = ['running', 'ok', 'failed', 'stopped'], PLAN_STATES = ['todo', 'doing', 'done'];
const count = value => Number.isSafeInteger(value) && value >= 0;
function cleanStep(event) {
  if (!STEP_KINDS.includes(event.kind)) return null;
  return { kind: event.kind, text: short(event.text, Infinity), ...(STEP_STATES.includes(event.status) ? { status: event.status } : {}), ...(event.note ? { note: short(event.note, 40) } : {}), ...(event.sub === true ? { sub: true, ...(count(event.under) ? { under: event.under } : {}) } : {}),
    ...(event.kind === 'plan' ? { entries: (Array.isArray(event.entries) ? event.entries : []).slice(0, PLAN_MAX).filter(isObject).map(entry => ({ text: short(entry.text, 400), state: PLAN_STATES.includes(entry.state) ? entry.state : 'todo' })) } : {}),
    ...(count(event.since) ? { since: event.since } : {}), ...(count(event.seconds) ? { seconds: event.seconds } : {}),
    ...(count(event.tokens) ? { tokens: event.tokens, ...(event.live === true ? { live: true } : {}) } : {}),
    ...(event.kind === 'background' ? { count: count(event.count) && event.count > 0 ? event.count : 1, ...(event.tasks === true ? { tasks: true } : {}) } : {}) };
}
// Events in seq order. A gap means some were missed: the rest waits for a catch-up.
// over: a watch made again (rewatch), whose events start over: what the view showed stays
// until its first event comes, and then gives way to what that computer sends.
function take(row, events, { first = null } = {}) {
  let changed = false;
  // The older events are gone there: what was half here is dropped with them. The entries among
  // them are asked for again (refill): from the one after the newest held here.
  if (Number.isSafeInteger(first) && first > row.seq + 1) {
    if (!row.over) row.refill = Math.min(row.refill ?? Infinity, lastPlace(row) + 1);
    row.seq = first - 1; delete row.partial; delete row.partialDiff; delete row.partialHeld; delete row.partialMessage; changed = true;
  }
  for (const event of [...events].filter(isObject).sort((a, b) => a.seq - b.seq)) {
    if (!Number.isSafeInteger(event.seq) || event.seq <= row.seq) continue;
    if (event.seq !== row.seq + 1) { row.behind = true; break; }
    if (row.over) delete row.waiting;
    if (row.over) { Object.assign(row, { entries: [], steps: [], approvals: [], plan: null, diff: null }); delete row.over; }
    apply(row, event); row.seq = event.seq; row.lastAt = typeof event.at === 'string' ? event.at : row.lastAt; changed = true;
  }
  return changed;
}
export function viewMethods(ctx) {
  return {
    // An ELU from 0.1.26 to 0.1.33 says on each connection whether it marks this computer as its
    // own. Nothing is marked any more: what it says is taken, kept nowhere, and grants nothing.
    'elu.mine': () => null,
    'elu.remote.events': (params, session) => {
      if (!session?.admitted || !sees(ctx, session.key)) refuse(NOT_MINE);
      // A computer sends the events of the sessions of a shared project this one follows, and no
      // other. A handoff it followed for an earlier build of this one keeps its row here.
      for (const item of Array.isArray(params?.items) ? params.items.slice(0, 64) : []) {
        if (!isObject(item) || !ID.test(item.id ?? '')) continue;
        // One with no row here is taken only when that computer listed it here (a session of a
        // shared project): a watch whose view here was let go while that computer still sends
        // its events keeps the place its computer listed, so it stays the one session listed
        // there. Any other id, such as a session handed off there, is not followed from here.
        const existing = readRow(viewFile(item.id)), listed = existing ? null : listedAs(session.key, item.id);
        if (!existing && !listed) continue;
        // A second watch of one started from here (an ELU here before 0.1.66 made it): the session is followed by the id it was started by.
        if (!existing && listed.remoteId && listed.remoteId !== item.id && readRow(viewFile(listed.remoteId))?.machine === session.key) continue;
        const row = existing ?? (list(peerFile('remote', 'view')).length < VIEWS_MAX ? { id: item.id, machine: session.key, createdAt: listed?.createdAt ?? new Date().toISOString(), seq: 0, state: listed?.state ?? 'starting', title: listed?.title || 'Your handoff', text: '', project: listed?.project ?? null, entries: [], steps: [], approvals: [], plan: null, diff: null, bots: [], mode: null, ...(listed ? { ref: listed.ref } : { handoff: true }), behind: true } : null);
        if (!row || row.machine !== session.key) continue;
        const was = existing ? row.behind === true : null;
        const changed = take(row, Array.isArray(item.events) ? item.events.slice(0, 2000) : []);
        // The notification did not hold everything that computer has for it: the rest is asked for.
        if (Number.isSafeInteger(item.last) && item.last > row.seq) row.behind = true;
        // A view already behind that nothing new reached is not written again.
        if (changed || (row.behind === true) !== was) saveView(row);
      }
      return null;
    },
  };
}
// A teammate's computer this one sees the shared projects of: on a team with it, and on a
// build that shows them (its hello says shared). One from before shows what it showed.
const seesShared = (ctx, key, session = ctx.session(key)) => session?.remoteHello?.shared === 1 && commonTeams(ctx.me.key, key).length > 0;
const sees = (ctx, key) => seesShared(ctx, key);
// On every connection with another computer: sessions started on that machine catch up from the
// last event this one has. Nothing is said about whose it is (elu.mine): an ELU from before keeps
// what it last heard.
export function remoteConnected(ctx, session) {
  // A build from before this knows nothing of it: it is told nothing.
  if (session.remoteHello?.remote !== 1) return;
  // Its sessions are listed again at once, all of them.
  ctx?.listedAt?.delete(session.key); ctx?.paging?.delete(session.key);
  const kept = readRow(machineFile(session.key)); if (kept && (kept.fullAt || kept.older)) saveMachine({ ...kept, fullAt: 0, olderAt: 0 });
  // Each of its views asks once for what it may have missed (recheck, in catchUp). That is kept
  // here, not written into every view: a reconnect, as after every sleep, wrote each one twice.
  const recheck = ctx ? ctx.recheck ??= new Set() : null;
  for (const row of viewed()) {
    if (row.machine !== session.key || row.behind) continue;
    if (recheck) recheck.add(row.id);
    else { const now = readRow(viewFile(row.id)); if (now) saveView({ ...now, behind: true }); }
  }
}
// What this machine asks a computer of mine on its own (lists, catch-ups) and the watches the
// cursor makes all count against one budget per computer: a connection takes 20 requests in
// 10 s (more closes it). These use at most 8, and with watches at most 14, so status, Tasks and
// what the owner types always fit.
const BUDGET = 8, BUDGET_WATCH = 14, BUDGET_MS = 10000;
const used = (ctx, key, now = Date.now()) => { const sent = ctx.sent ??= new Map(), times = (sent.get(key) ?? []).filter(at => Math.abs(now - at) < BUDGET_MS); sent.set(key, times); return times; };
export function spend(ctx, key, { max = BUDGET, now = Date.now() } = {}) {
  const times = used(ctx, key, now);
  if (times.length >= max) return false;
  times.push(now); return true;
}
// A session started here while its computer was offline (unsent) goes once that computer is
// connected, as it would have then: started there by its id, which a start sent again names
// (elu.remote.start). One that computer refuses keeps the reason here, in place of a session.
// One that could not go for now (busy, no answer in time) goes again a few seconds later.
// Returns when each that went is answered; it never fails.
const UNSENT_RETRY_MS = 5000;
function sendUnsent(ctx, rows, now) {
  ctx.unsending ??= new Set();
  const sends = [];
  for (const row of rows) {
    if (!isObject(row.unsent) || ctx.unsending.has(row.id) || now - (row.unsent.triedAt ?? 0) < UNSENT_RETRY_MS) continue;
    const session = ctx.session(row.machine);
    if (!session || !commonTeams(ctx.me.key, row.machine).length) continue;
    ctx.unsending.add(row.id);
    const failed = error => { const kept = readRow(viewFile(row.id)); if (!kept?.unsent) return; const { unsent: _unsent, ...rest } = kept; saveView({ ...rest, state: 'blocked', error: short(error, 400) }); };
    sends.push((async () => {
      // A build there from before sessions from other computers cannot take it until it updates.
      if (session.remoteHello?.remote !== 1) return failed(UPDATE(called(ctx, row.machine)));
      const { at: _at, triedAt: _tried, ...start } = row.unsent;
      // One with what only the owner's own computers add waits for nothing more: a build there that does not take it is said now.
      if (newStart(start) && !(session.remoteHello?.full >= 1)) return failed(NEEDS_NEWER(called(ctx, row.machine)));
      const result = await ask(ctx, row.machine, 'elu.remote.start', { id: row.id, ...await carried(ctx, row.machine, row.text ?? ''), ...start });
      const kept = readRow(viewFile(row.id)); if (!kept?.unsent) return;
      const { unsent: _unsent, ...rest } = kept;
      saveView({ ...rest, project: short(result?.project, 60) || null, behind: true });
      ctx.event?.(`Your message went to ${called(ctx, row.machine)} now that it is connected`);
    })().catch(error => {
      const busy = !error.details?.rpc || error.details.rpc.code === -32000;
      if (!busy) return failed(error.message);
      const kept = readRow(viewFile(row.id)); if (kept?.unsent) saveView({ ...kept, unsent: { ...kept.unsent, triedAt: Date.now() } });
    }).catch(error => ctx.log?.(`unsent ${row.id.slice(0, 8)}: ${error.message}`)).finally(() => ctx.unsending.delete(row.id)));
  }
  return sends.length ? Promise.all(sends) : null;
}
// Each tick: what waited for its computer to connect, then catch-up.
export function viewTick(ctx, now = Date.now()) {
  const rows = viewed();
  let sending = null; try { sending = sendUnsent(ctx, rows, now); } catch (error) { ctx.log?.(`unsent: ${error.message}`); }
  const caught = catchUp(ctx, rows, now);
  return sending && caught ? Promise.all([sending, caught]) : sending ?? caught;
}
// A session started from here that its computer no longer has.
const goneThere = id => { const now = readRow(viewFile(id)); if (now) { now.behind = false; now.state = 'gone'; now.error = 'That computer no longer has this session.'; saveView(now); } };
// Catch-up for sessions that missed events: a few at a time, within the budget.
function catchUp(ctx, rows, now) {
  if (ctx.catching) return;
  const due = [];
  for (const row of rows) {
    if (due.length >= 3) break;
    // One not sent yet has nothing there to catch up with.
    if (!(row.behind || ctx.recheck?.has(row.id) || Number.isSafeInteger(row.refill)) || row.unsent) continue;
    const session = ctx.session(row.machine);
    if (session && session.remoteHello?.remote === 1 && sees(ctx, row.machine) && spend(ctx, row.machine, { now })) due.push(row);
  }
  if (!due.length) return;
  ctx.catching = true;
  return Promise.all(due.map(async row => {
    try {
      let held = row;
      const asked = row.behind || ctx.recheck?.has(row.id) === true;
      if (asked) {
        const result = await ctx.session(row.machine)?.request('elu.remote.since', { id: row.id, after: row.seq });
        ctx.recheck?.delete(row.id);
        // One let go here meanwhile stays let go. One nothing new came for is not written again.
        const now = held = readRow(viewFile(row.id)); if (!now) return;
        const was = now.behind === true;
        now.behind = false;
        const changed = take(now, Array.isArray(result?.events) ? result.events : [], { first: Number.isSafeInteger(result?.first) ? result.first : null });
        if (result?.more === true || now.behind) now.behind = true;
        if (changed || was !== now.behind) saveView(now);
      }
      if (Number.isSafeInteger(held.refill) && !held.behind) await refill(ctx, row, held.refill, asked, now);
    } catch (error) {
      ctx.log?.(`catch-up ${row.id.slice(0, 8)}: ${error.message}`);
      // A session the other side no longer has stops asking. A watch that computer let go, of
      // a session it still lists, is made again in place (rewatch). One it no longer lists
      // either (a week with nothing new there) is let go here too: opened again, it is watched again.
      if (/not on this computer/.test(error.message)) {
        ctx.recheck?.delete(row.id);
        const now = readRow(viewFile(row.id));
        const listed = now ? listedAs(now.machine, now.id) : null;
        if (now?.ref && listed?.ref === now.ref) await rewatch(ctx, now).catch(failed => ctx.log?.(`watch ${row.id.slice(0, 8)}: ${failed.message}`));
        else if (now?.ref) dropView(row.id);
        // One started from here that its computer still lists (a week there with nothing new, on
        // an ELU before 0.1.66, let its row go) is followed again by its listed place.
        else if (now && listed?.ref) await rewatch(ctx, now, listed.ref).catch(failed => { ctx.log?.(`watch ${row.id.slice(0, 8)}: ${failed.message}`); goneThere(now.id); });
        else if (now) goneThere(now.id);
      }
    }
  })).finally(() => { ctx.catching = false; });
}
// Its computer let go of events this one never had (take). Once caught up, the entries from the
// one after the newest held here (from) are asked for again, as a page up asks for older ones
// (elu.remote.older): they come with the next look there, each kept once, in its place
// (keepEntry). Unless that one is here already: then none was lost. One that held no entry with
// a place asks for the newest ones again. charged: the catch-up spent its request already, so
// this one waits for room in the budget.
async function refill(ctx, row, from, charged, now) {
  const kept = readRow(viewFile(row.id)), session = ctx.session(row.machine);
  if (!kept || kept.refill !== from) return;
  if ((kept.entries ?? []).some(entry => entry.n === from)) { delete kept.refill; saveView(kept); return; }
  if (!session || charged && !spend(ctx, row.machine, { now })) return;
  try { await session.request('elu.remote.older', from > 1 ? { id: row.id, from, before: Number.MAX_SAFE_INTEGER } : { id: row.id, places: true }); }
  catch (error) { if (!error.details?.rpc || error.details.rpc.code === -32000) throw error; }
  const after = readRow(viewFile(row.id)); if (after?.refill === from) { delete after.refill; saveView(after); }
}
// Every session on each computer of mine, as it last listed them (elu.remote.list), one
// file per computer: peer/remote/machines/<key>.json. A computer is asked for everything when
// it connects, then every few seconds for what changed since its last answer. A list of many
// pages takes one page a tick. One on a build that cannot list is marked older, and asked
// again in ten minutes.
const LIST_MS = 3000, PAGING_MS = 60000, OLDER_MS = 600000, PAGES = 10, LISTED_MAX = 1000, STALE_MS = 120000;
const machineFile = key => peerFile('remote', 'machines', `${key}.json`);
const saveMachine = row => { mkdir(peerFile('remote', 'machines')); atomic(machineFile(row.key), row); };
const BY = ['you', 'schedule', 'bot', 'teammate', 'mine'];
// What another computer says about one session: it comes from models and people, so every field
// is checked. mine: a session this computer started there; any other started from a computer
// is listed by its name (who).
function cleanListed(me, key, row) {
  if (!isObject(row) || !(REF.test(row.ref ?? '') || QREF.test(row.ref ?? '')) || !PROJECT.test(row.project ?? '') || row.ref.split(':')[0] !== row.project) return null;
  // A run there that waits to start, with no session yet (QREF): what it waits for, and its message.
  const queued = QREF.test(row.ref), waits = queued ? cleanWait(row.waits) : null;
  const extra = queued ? { queued: true, text: short(row.text, LISTED_TEXT + 1), ...(waits ? { waits } : {}) } : {};
  const at = time(row.at) ? new Date(time(row.at)).toISOString() : null, who = row.who ? short(row.who, 40).replace(/[\s@]+/g, '') || null : null;
  const by = BY.includes(row.by) ? row.by : 'you', mine = false;
  return ownCommitRow({ id: watchId(me, key, row.ref), ref: row.ref, project: row.project, title: short(row.title, 80), state: STATES.includes(row.state) ? row.state : 'stopped', ...(row.finished === true ? { finished: true } : {}), at, createdAt: time(row.createdAt) ? new Date(time(row.createdAt)).toISOString() : at,
    question: row.question ? short(row.question, 200) : null, error: row.error ? short(row.error, 300) : null, plan: isObject(row.plan) && row.plan.state === 'proposed' ? { state: 'proposed', title: short(row.plan.title, 80) } : null,
    approvals: (Array.isArray(row.approvals) ? row.approvals : []).slice(0, 10).filter(item => isObject(item) && /^[A-Za-z0-9_-]{1,160}$/.test(item.id ?? '')).map(item => ({ id: item.id, role: short(item.role ?? 'lead', 40), summary: short(item.summary, 200), at: typeof item.at === 'string' ? item.at : null, ...(typeof item.always === 'string' && item.always.trim() ? { always: short(item.always, 200) } : {}) })),
    by: mine ? 'mine' : by, ...(by === 'schedule' && typeof row.timed === 'boolean' ? { timed: row.timed, ...(row.timed && row.timedPaused === true ? { timedPaused: true } : {}) } : {}), who: mine ? null : who, repoId: HEX64.test(row.repoId ?? '') ? row.repoId : null, ...(ID.test(row.remoteId ?? '') ? { remoteId: row.remoteId } : {}), ...(row.standup === false || queued ? { standup: false } : {}), ...(cleanSince(row.since) ? { since: cleanSince(row.since) } : {}),
    ...(row.archived === true && !queued ? { archived: true } : {}), ...(row.named === true && !queued ? { named: true } : {}), ...(row.check === true && row.archived !== true && !queued ? { check: true } : {}),
    ...(row.archived !== true && !queued && cleanJobsWire(row.jobs).length ? { jobs: cleanJobsWire(row.jobs) } : {}), ...(row.kept === true && row.archived !== true && !queued ? { kept: true } : {}),
    ...(Array.isArray(row.unreviewed) && row.archived !== true && !queued ? (lines => lines.length ? { unreviewed: lines } : {})(row.unreviewed.filter(line => typeof line === 'string' && line.trim()).slice(0, 4).map(line => short(line, 300))) : {}),
    // parent: the session there that started it (a sub session), in its own project. A build before it sends none.
    ...(!queued && REF.test(row.parent ?? '') && row.parent.split(':')[0] === row.project && row.parent !== row.ref ? { parent: row.parent } : {}), ...extra });
}
// teams: the slots of the teams it is a project of there, of those both computers are on
// (project-share.mjs): a team's id for its first project, "<team id>:<id>" for another.
const slots = row => Array.isArray(row.teams) ? row.teams.filter(id => typeof id === 'string' && SLOT.test(id)).slice(0, 64) : [];
const cleanProject = row => isObject(row) && PROJECT.test(row.id ?? '') ? { id: row.id, name: short(row.name, 60) || row.id.slice(0, 6), repoId: HEX64.test(row.repoId ?? '') ? row.repoId : null, home: row.home === true,
  ...(slots(row).length ? { teams: slots(row) } : {}) } : null;
// One page of one computer's list. The pages of one list are kept in ctx.paging until the
// last: a full answer then replaces what is kept; any other is merged.
async function listOne(ctx, key, kept, now) {
  const session = ctx.session(key);
  const state = ctx.paging.get(key) ?? { full: !Number.isSafeInteger(kept.cursor) || !kept.fullAt, since: kept.cursor, after: null, pages: 0, whole: false, cursor: null, projects: kept.projects ?? [], got: [], gone: [] };
  state.at = now;
  // dayStart: the start of today here, so its top agents today are of this computer's day.
  const dayStart = new Date(now); dayStart.setHours(0, 0, 0, 0);
  // Archived sessions stay on their own computer: none is asked for (each computer's /archived lists its own).
  // slots: the projects of our teams this computer has, so a teammate's tells only those (toldRoots).
  let slots = []; try { slots = slotsWith(ctx.me.key, key); } catch { slots = []; }
  const result = await session.request('elu.remote.list', { since: state.full ? null : state.since, after: state.after, limit: 100, dayStart: dayStart.getTime(), slots });
  if (!isObject(result)) { ctx.paging.delete(key); return; }
  if (state.pages === 0) { state.whole = result.full === true || state.full; state.cursor = Number.isSafeInteger(result.cursor) ? result.cursor : null; }
  // A full first page is the start of a full list: its later pages are asked for in full too,
  // else they hold only what changed since the old cursor and the rest is lost with the old list.
  if (state.whole) state.full = true;
  if (Array.isArray(result.projects)) state.projects = result.projects.slice(0, 200).map(cleanProject).filter(Boolean);
  // Its top agents, on every page; a build from before it sent them sends none (null).
  state.topAgents = cleanTopAgents(result.topAgents, ref => watchId(ctx.me.key, key, ref));
  // Only the projects of a team both computers are on, and their sessions: an ELU from before
  // this lists every project to a computer it marks as its own, and those stay there.
  let teamIds = new Set(); try { teamIds = new Set(commonTeams(ctx.me.key, key)); } catch { teamIds = new Set(); }
  state.projects = state.projects.filter(row => (row.teams ?? []).some(slot => teamIds.has(teamOf(slot))));
  const known = new Set(state.projects.map(row => row.id));
  state.got.push(...(Array.isArray(result.sessions) ? result.sessions.slice(0, 100) : []).map(row => cleanListed(ctx.me.key, key, row)).filter(row => row && known.has(row.project) && row.archived !== true));
  state.gone.push(...(Array.isArray(result.gone) ? result.gone.filter(ref => REF.test(ref ?? '') || QREF.test(ref ?? '')).slice(0, 1000) : []));
  state.pages++; state.after = typeof result.next === 'string' && result.next.length <= 80 ? result.next : null;
  if (state.after && state.pages < PAGES) { ctx.paging.set(key, state); return; }
  ctx.paging.delete(key);
  const now2 = readRow(machineFile(key)) ?? kept, mine = new Map(state.whole ? [] : (now2.sessions ?? []).map(row => [row.ref, row]));
  for (const ref of state.gone) mine.delete(ref);
  for (const row of state.got) mine.set(row.ref, row);
  // One of my computers' sessions archived from here stays kept, marked archived, so it can be brought
  // back from here too: its list never sends it again, and every list here leaves archived ones out.
  if (isMyComputer(key)) for (const row of now2.sessions ?? []) if (row?.archived === true && typeof row.ref === 'string' && !mine.has(row.ref)) mine.set(row.ref, row);
  const sessions = [...mine.values()].sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, LISTED_MAX);
  // edit: its hello says it renames, archives and unarchives its sessions from here; check: that it takes the owner's check of one; board: that it sends its Kanban boards.
  // theirs: listed for the projects it shares (seesShared), as every computer is now; an ELU from before reads it so.
  saveMachine({ key, listedAt: new Date(now).toISOString(), cursor: state.cursor, fullAt: state.whole ? now : kept.fullAt ?? 0, older: false, error: null, theirs: true, projects: state.projects, sessions, standup: session.remoteHello?.standup === 1, edit: session.remoteHello?.edit === 1, clean: session.remoteHello?.clean === 1, check: session.remoteHello?.check === 1, board: session.remoteHello?.board === 1, topAgents: state.topAgents ?? null });
  placeListed(key, sessions, state.projects);
  listedAhead(key, sessions, now);
}
// One session as a computer of mine last listed it, by the id both machines give it or the
// one a handoff from here has (remoteId), with its project's name:
// { ref, project, title, state, createdAt }, or null.
function listedAs(key, id) {
  const kept = readRow(machineFile(key)), row = (kept?.sessions ?? []).find(item => item.id === id || item.remoteId === id);
  if (!row?.ref) return null;
  const project = (kept.projects ?? []).find(item => item.id === row.project)?.name ?? null;
  return { ref: row.ref, project, title: row.title ?? null, state: row.state ?? null, createdAt: row.createdAt ?? null, remoteId: ID.test(row.remoteId ?? '') ? row.remoteId : null };
}
// A view here with no place there whose id is a listed session's (a watch its events made
// again here, or a handoff from here, by its remoteId) takes that place: commands, catch-ups
// and Sessions then treat it as that session.
function placeListed(key, sessions, projects) {
  const byId = new Map(sessions.map(row => [row.id, row])), byRemote = new Map(sessions.filter(row => row.remoteId).map(row => [row.remoteId, row]));
  const views = viewed(), held = new Set(views.filter(row => row.machine === key).map(row => row.id));
  for (const row of views) {
    // A second watch of one started from here, which an ELU here before 0.1.66 made by its place:
    // the view under the id it was started by is the session, and this one goes.
    const twice = row.machine === key && row.ref ? byId.get(row.id) : null;
    if (twice?.remoteId && twice.remoteId !== row.id && twice.ref === row.ref && held.has(twice.remoteId)) { dropView(row.id); continue; }
    const item = row.machine === key && !row.ref ? byId.get(row.id) ?? (row.handoff ? byRemote.get(row.id) : null) : null;
    if (!item?.ref) continue;
    const now = readRow(viewFile(row.id)); if (!now || now.ref) continue;
    now.ref = item.ref; now.project ??= projects.find(project => project.id === item.project)?.name ?? null; delete now.handoff;
    saveView(now);
  }
}
// A view whose listing shows a change more than 2 minutes after its last event has events on
// their way (a session quiet there for 10 minutes is looked at every 30 s, and listed every 3 s,
// so the listing often shows its next change first), missed events it never saw a gap for (a
// notification lost on the way, refused, or cut from its batch), or its watch there was let go
// (a week with nothing new), so that computer sends it nothing more.
// Either way the view is kept and catches up (viewTick): the events it missed, or, of a watch
// let go, the whole session again from the watch made again in place. checkedAt: the listed
// change that asked last, so one change asks once, also when it sent no event.
function listedAhead(key, sessions, now) {
  const at = new Map(sessions.map(row => [row.ref, time(row.at)]));
  for (const row of viewed()) {
    if (row.machine !== key || !row.ref || row.behind || !at.has(row.ref)) continue;
    const listed = at.get(row.ref);
    if (!(listed > Math.max(time(row.lastAt), time(row.watchedAt)) + STALE_MS && listed > time(row.checkedAt) && now - time(row.watchedAt) > STALE_MS)) continue;
    const kept = readRow(viewFile(row.id)); if (!kept || kept.behind) continue;
    saveView({ ...kept, behind: true, checkedAt: new Date(listed).toISOString() });
  }
}
export function listTick(ctx, now = Date.now()) {
  ctx.listing ??= new Set(); ctx.listedAt ??= new Map(); ctx.paging ??= new Map();
  const due = [];
  // Every computer on a team with this one, the same whoever owns it.
  const keys = new Set();
  for (const team of teams()) if (team.members.some(member => member.key === ctx.me.key && !member.removed)) for (const member of team.members) if (!member.removed && member.key !== ctx.me.key) keys.add(member.key);
  for (const key of keys) {
    if (ctx.listing.has(key)) continue;
    const session = ctx.session(key), kept = readRow(machineFile(key)) ?? { key };
    if (!session) continue;
    // A build from before sessions on other computers, or from before shared projects (which
    // listed only to a computer it called its own): it lists nothing here until it updates.
    if (session.remoteHello?.remote !== 1 || !seesShared(ctx, key, session)) { if (!kept.older) saveMachine({ ...kept, key, older: true, olderAt: now }); continue; }
    if (kept.older && now - (kept.olderAt ?? 0) < OLDER_MS) continue;
    // The next page of a list goes at the next tick; a new list every few seconds. One left half done for a minute starts again.
    const paging = ctx.paging.get(key);
    if (paging && Math.abs(now - paging.at) > PAGING_MS) ctx.paging.delete(key);
    if (!ctx.paging.has(key) && now - (ctx.listedAt.get(key) ?? 0) < LIST_MS) continue;
    if (!spend(ctx, key, { now })) continue;
    ctx.listedAt.set(key, now); ctx.listing.add(key); due.push([key, kept]);
  }
  return Promise.all(due.map(async ([key, kept]) => {
    try { await listOne(ctx, key, kept, now); }
    catch (error) {
      // A build that has sessions on other computers, but no list: it needs an update to show them here.
      // Any other failure asks for the same page again at a later tick.
      if (error.details?.rpc?.code === -32601) { ctx.paging.delete(key); saveMachine({ ...(readRow(machineFile(key)) ?? kept), key, older: true, olderAt: now }); }
      else ctx.log?.(`list ${key.slice(0, 8)}: ${error.message}`);
    } finally { ctx.listing.delete(key); }
  }));
}
// The view of a session of a computer of mine that this one did not start: watched there
// first, then caught up here as a session started from here is.
// cursor: a watch the cursor made, which waits when that computer was asked too much just now.
async function watched(ctx, key, ref, { cursor = false } = {}) {
  if (!HEX64.test(key ?? '') || !(REF.test(ref ?? '') || QREF.test(ref ?? ''))) refuse('Choose a session.');
  const id = watchId(ctx.me.key, key, ref), listedRow = (readRow(machineFile(key))?.sessions ?? []).find(row => row.ref === ref);
  // One started from here (or handed off from here) is followed by the id it was started by,
  // which its listing carries (remoteId): that view is the session, and nothing is watched again.
  const startedAs = ID.test(listedRow?.remoteId ?? '') ? listedRow.remoteId : null;
  for (const known of [id, startedAs]) { const existing = known ? readRow(viewFile(known)) : null; if (existing && existing.machine === key) return existing; }
  if (cursor && ctx.session(key) && used(ctx, key).length >= BUDGET_WATCH) refuse(`${called(ctx, key)} is busy. It opens in a moment.`);
  // started: a computer on 0.1.66 or later answers for one started from here with that id.
  const result = await ask(ctx, key, 'elu.remote.watch', { ref, started: true });
  if (result?.id !== id && !(startedAs && result?.id === startedAs)) refuse(`${called(ctx, key)} answered for another session.`);
  // A run that waits to start there keeps its message and what it waits for, as listed, until its events say more.
  const queued = QREF.test(ref) ? { queued: true, text: listedRow?.text ?? '', ...(listedRow?.waits ? { waits: listedRow.waits } : {}) } : {};
  const row = { id: result.id, machine: key, ref, createdAt: listedRow?.createdAt ?? new Date().toISOString(), watchedAt: new Date().toISOString(), seq: 0, state: listedRow?.state ?? 'stopped', title: short(result.title, 80) || listedRow?.title || 'Session', project: short(result.project, 60) || null, entries: [], steps: [], approvals: listedRow?.approvals ?? [], plan: null, diff: null, bots: [], mode: null, behind: true, ...queued };
  saveView(row);
  return row;
}
// A watch that computer let go (a week with nothing new there) is made again in place, under
// the same id: its events start over there, so the view here starts over too (over, in take),
// with its place, title and project kept, and catches up from its first event. That computer
// answering "not on this computer" to the watch itself means the session is gone there: only
// then does its view here go.
// ref: where its computer lists it, for one started from here (which has no place of its own):
// a computer on 0.1.66 or later makes its row there again under the id it was started by. A
// watch that computer answers with another id of this session (the one it was started by from
// here, or the one both machines give it) moves to that id: a view here already under it is
// the session, and this one goes.
async function rewatch(ctx, row, ref = row.ref) {
  let result;
  try { result = await ask(ctx, row.machine, 'elu.remote.watch', { ref, started: true }); }
  catch (error) { if (row.ref && /not on this computer/.test(error.message)) dropView(row.id); throw error; }
  const kept = readRow(viewFile(row.id)) ?? row;
  let id = row.id;
  if (result?.id !== row.id) {
    const startedAs = (readRow(machineFile(row.machine))?.sessions ?? []).find(item => item.ref === ref)?.remoteId;
    if (!ID.test(result?.id ?? '') || result.id !== watchId(ctx.me.key, row.machine, ref) && result.id !== startedAs) refuse(`${called(ctx, row.machine)} answered for another session.`);
    const other = readRow(viewFile(result.id));
    if (other && other.machine === row.machine) { dropView(row.id); return other; }
    id = result.id;
  }
  const { handoff: _handoff, ...rest } = kept;
  const again = { ...(id === row.id ? kept : { ...withPatch(rest), id, ref }), watchedAt: new Date().toISOString(), seq: 0, title: short(result.title, 80) || kept.title || 'Session', project: short(result.project, 60) || kept.project || null, behind: true, over: true };
  saveView(again);
  if (id !== row.id) dropView(row.id);
  return again;
}
// The session a command is about: one this machine has a view of, by id, or one of a computer of mine by its ref.
const target = (ctx, command) => command.ref != null ? watched(ctx, command.to, command.ref) : viewOf(command.id);
// A command about one session, sent to its computer. A watch that computer let go is made
// again once, in place (rewatch), and the command sent again: "not on this computer" then
// means it really is gone. One started from here goes by the place its computer lists it at.
async function onSession(ctx, command, method, params = {}) {
  const row = await target(ctx, command);
  try { return { row, result: await ask(ctx, row.machine, method, { id: row.id, ...params }) }; }
  catch (error) {
    const ref = row.ref ?? (row.unsent ? null : listedAs(row.machine, row.id)?.ref);
    if (!ref || !/not on this computer/.test(error.message)) throw error;
    const again = await rewatch(ctx, row, ref);
    return { row: again, result: await ask(ctx, again.machine, method, { id: again.id, ...params }) };
  }
}
// What a start adds that only the owner's own computers send and take (startExtras): his name
// for the session, the effort of its model, its bots' models and folders.
const newStart = start => isObject(start) && (START_FIELDS.some(name => start[name] != null) || isObject(start.model) && start.model.effort != null);
const OWN_METHODS = Object.values(REMOTE_METHODS);
// What this computer sends only to a computer the owner marked here as his own (isMyComputer):
// the owner's word, a start with more than a teammate's computer may ask, a change of a
// session's settings, and a read of its log and its agents. The other computer marks this one
// for itself, and refuses them unless it did.
export const NOT_MARKED = name => `${name} is not one of your computers here: it is not paired with this one as yours, or you said it is not. /computers mine ${name.replace(/^@/, '')} makes it yours here.`;
// A request to my other computer about one of its sessions. A build that does not know the
// method answers Method not found: it needs an update, which is said, and nothing else is tried.
// What another computer on a shared project answers: it decides by its project's access rules.
async function ask(ctx, key, method, params, options) {
  const session = ctx.session(key), name = called(ctx, key);
  if (!commonTeams(ctx.me.key, key).length) refuse(`${name} shares no project with this computer.`);
  if (!session) refuse(`${name} is offline. Try again once it is on.`);
  // A build from before sessions on other computers: it needs an update first.
  if (session.remoteHello?.remote !== 1) refuse(UPDATE(name));
  // A model's name goes with a message only to a computer whose hello says it reads one: nothing is sent to an older one.
  if (method === 'elu.remote.send' && params?.model && session.remoteHello?.model !== 1) refuse(MODEL_UPDATE(name));
  // A note of the bot that oversees the sessions goes only to a computer whose hello says it keeps that bot's mark: an older one would read it as the owner's own words.
  if (method === 'elu.remote.send' && params?.overseer !== undefined && session.remoteHello?.oversee !== 1) refuse(OVERSEE_UPDATE(name));
  // A rename or an archive goes only to a computer whose hello says it does them (ELU 0.1.26 and later).
  const edit = method === 'elu.remote.rename' ? 'rename' : method === 'elu.remote.archive' ? params?.archived === false ? 'unarchive' : 'archive' : method === 'elu.remote.delete' ? 'delete' : method === 'elu.remote.check' ? 'check' : null;
  // Deleting archived sessions there needs a hello that says it deletes them (clean); checking one, one that says check.
  if (edit && session.remoteHello?.[edit === 'delete' ? 'clean' : edit === 'check' ? 'check' : 'edit'] !== 1) refuse(EDIT_UPDATE(name, edit));
  // A start with what only the owner's own computers add (startExtras) goes only to a computer
  // whose hello says it takes them (full): an older one would start it without them.
  if ((method === 'elu.remote.start' && newStart(params) || method === 'elu.remote.files' && newStart(params?.start)) && !(session.remoteHello?.full >= 1)) refuse(NEEDS_NEWER(name));
  // What the owner does is never held back, but it counts: the lists and catch-ups wait for it.
  used(ctx, key).push(Date.now());
  try { return await session.request(method, params, options); }
  catch (error) {
    if (error.details?.rpc?.code === -32601) refuse(OWN_METHODS.includes(method) ? NEEDS_NEWER(name) : method === 'elu.remote.files' ? FILES_UPDATE(name) : method === 'elu.text.put' ? LONG_UPDATE(name) : edit ? EDIT_UPDATE(name, edit) : UPDATE(name));
    // An ELU from before this takes these only from a computer it marks as its own.
    if (error.message === 'Only your own computers can do this.') refuse(OLDER_HOST(name));
    throw new EluCodeError(`${name}: ${error.message}`, error.details);
  }
}
// The pieces of one send, paced within what this machine asks that computer on its own: a
// piece waits while the lists, catch-ups and watches of the last 10 s used their share, and
// one the other side found too many at once is sent again shortly.
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function piece(ctx, key, method, params) {
  for (let tries = 0; ; tries++) {
    for (let waited = 0; used(ctx, key).length >= BUDGET_WATCH && waited < 30000; waited += 250) await pause(250);
    try { return await ask(ctx, key, method, params, { timeoutMs: 60000 }); }
    catch (error) {
      const busy = error.details?.rpc?.code === -32000 || /Too many requests|still on their way/.test(error.message) || error.details?.timeout === true;
      if (busy && tries < 8) { await pause(1000 * (tries + 1)); continue; }
      throw error;
    }
  }
}
// A message as its request carries it: { text }, or for one too long for one line on the link
// { longText: { id, size, sha256 } } once its pieces are there (elu.text.put, texts.mjs). It is
// never cut to fit: a computer that cannot take the pieces is said to need an update.
async function carried(ctx, key, text) {
  if (!longText(text)) return { text };
  const bytes = Buffer.from(text, 'utf8'), id = crypto.randomUUID(), sha256 = hash(bytes), count = Math.ceil(bytes.length / PIECE);
  for (let seq = 0; seq < count; seq++) await piece(ctx, key, 'elu.text.put', { id, seq, last: seq === count - 1, size: bytes.length, sha256, data: bytes.subarray(seq * PIECE, (seq + 1) * PIECE).toString('base64') });
  return { longText: { id, size: bytes.length, sha256 } };
}
// start: the settings of a new session these files start there (startThere).
async function sendFiles(ctx, row, staged, text, typed = false, { start = null, routed = {} } = {}) {
  const key = row.machine, session = ctx.session(key), name = called(ctx, key);
  // A computer of mine on a build from before files says so in its hello: nothing is sent to it.
  if (session && session.remoteHello?.remote === 1 && session.remoteHello?.files !== 1) refuse(FILES_UPDATE(name));
  const send = crypto.randomUUID(), last = Math.max(0, Math.ceil(staged.total / PIECE) - 1);
  let seq = 0, result = null;
  for (const data of pieces(staged)) {
    // The message goes on the last piece; a long one is sent ahead of it, once the files are there.
    result = await piece(ctx, key, 'elu.remote.files', { id: row.id, send, seq, last: seq === last, size: staged.total, data: data.toString('base64'), ...(start ? { start } : {}), ...(seq === last ? { ...await carried(ctx, key, text), ...(typed ? { typed: true } : {}), ...routed } : {}) });
    seq++;
  }
  return result;
}
const viewOf = id => { const row = ID.test(id ?? '') ? readRow(viewFile(id)) : null; if (!row) refuse('That session is gone.'); return row; };
// A rename or an archive of one session of a computer of mine (to): by its place there (ref),
// else, for one started from here that it has not listed yet, by the id both machines give it.
// Nothing is watched for it. What that computer answers is written here at once, in its list
// and in the chat followed here, so Sessions shows it before the next listing.
function placeThere(command) {
  const known = ID.test(command.id ?? '') ? readRow(viewFile(command.id)) : null;
  const key = HEX64.test(command.to ?? '') ? command.to : known?.machine, ref = command.ref != null ? command.ref : known?.ref ?? null;
  if (!HEX64.test(key ?? '')) refuse('Choose a session.');
  // One kept here until that computer connects, or that waits to start there, has nothing there yet.
  if (known?.unsent || QREF.test(ref ?? '')) refuse(NOT_STARTED);
  if (ref != null && !REF.test(ref)) refuse('Choose a session.');
  if (ref == null && !known) refuse('That session is gone.');
  return { known, key, ref, where: ref != null ? { ref } : { id: known.id } };
}
async function editThere(ctx, command) {
  const { known, key, ref, where } = placeThere(command);
  if (command.type === 'remoteRename') {
    if (typeof command.title !== 'string' || command.title.length > 4000) refuse('Write the new name.');
    const result = await ask(ctx, key, 'elu.remote.rename', { ...where, title: command.title });
    const title = typeof result?.title === 'string' ? short(result.title, 80) || null : null, shown = short(result?.shown, 80) || title || null;
    noteEdit(ctx, key, ref, known?.id, row => ({ ...row, ...(shown ? { title: shown } : {}), named: Boolean(title) }));
    return { title, titleBy: ['owner', 'task', 'model'].includes(result?.titleBy) ? result.titleBy : null, shown };
  }
  const archived = command.archived !== false, result = await ask(ctx, key, 'elu.remote.archive', { ...where, archived });
  const shown = short(result?.shown, 80) || null;
  noteEdit(ctx, key, ref, known?.id, row => ({ ...row, archived }));
  viewArchived(key, known?.id ?? (ref ? watchId(ctx.me.key, key, ref) : null), archived);
  return { archived, shown };
}
// The chat of a session there that this computer follows is marked archived with it, and when
// (archivedAt), so the lists here leave it out at once and do not show it again as it was
// (lib/terminal-remote.mjs each): its events, catch-ups and that computer's next list do not
// say it was archived. Brought back, the mark goes.
function viewArchived(key, id, archived) {
  const view = id ? readRow(viewFile(id)) : null;
  if (!view || view.machine !== key) return;
  const { archived: _was, archivedAt: _at, ...rest } = view;
  saveView(archived ? { ...rest, archived: true, archivedAt: new Date().toISOString() } : rest);
}
// The owner's check of one session of a computer of mine (lib/owner-check.mjs), by its place
// there as a rename finds it: with no answer, what the check shows there; with one, that answer
// (done, goal or copy, with text: the new goal he typed, whole, as carried sends a message).
// A computer on ELU 0.1.28 or earlier refuses one over OLDER_GOAL characters: one that long is
// not sent to it, and he is told to update it. Every field that comes back is checked, and
// shown whole.
const OLDER_GOAL = 4000;
async function checkThere(ctx, command) {
  const { known, key, ref, where } = placeThere(command);
  if (command.answer != null && !['done', 'goal', 'copy'].includes(command.answer)) refuse('Choose done, goal or copy.');
  if (command.text != null && typeof command.text !== 'string') refuse('Write the new goal as text.');
  const hello = ctx.session(key)?.remoteHello;
  if (command.answer && (command.text ?? '').length > OLDER_GOAL && hello?.remote === 1 && hello.whole !== 1) refuse(LONG_UPDATE(called(ctx, key)));
  // look: the session's Task at any time, as its header's Task shows it, never the check itself.
  const look = command.look === true && !command.answer;
  const result = await ask(ctx, key, 'elu.remote.check', { ...where, ...(command.answer ? { answer: command.answer, ...await carried(ctx, key, command.text ?? '') } : look ? { look: true } : {}) });
  if (!isObject(result)) refuse('That computer did not answer.');
  if (!command.answer) {
    // checklist: what that computer's own records say of the session's work (lib/checklist.mjs).
    // working: it works there, and that computer takes a new goal for it now (ELU 0.1.31 and later).
    const view = { title: short(result.title, 80), ...(look ? { waits: result.waits === true, ...(result.proposed === true ? { proposed: true } : {}) } : { ended: short(result.ended, 40) }), ...(result.working === true ? { working: true } : {}), checklist: cleanChecklist(result.checklist) };
    const objectivesOf = list => list.filter(isObject).map(row => ({ text: short(row.text, Infinity), met: row.met === true, evidence: typeof row.evidence === 'string' && row.evidence.trim() ? short(row.evidence, Infinity) : null }));
    const objectives = Array.isArray(result.objectives) ? objectivesOf(result.objectives) : null;
    // artifacts: what its Task asked to see (ELU 0.1.33 and later), and whether each has its refresh script there.
    const watched = Array.isArray(result.artifacts) ? { artifacts: readSharedArtifacts(result.artifacts).map(row => ({ title: row.title, shows: row.shows, every: row.every, script: Boolean(result.artifacts.find(item => isObject(item) && item.title === row.title)?.script) })) } : {};
    // decisions: the owner's standing decisions for the session there (ELU 0.1.49 and later).
    const decided = look && Array.isArray(result.decisions) ? result.decisions.filter(text => typeof text === 'string').slice(0, 40).map(text => short(text, 500)).filter(Boolean) : [];
    // goals: the goals I replaced there, oldest first, each as it was until I set the next (ELU 0.1.66 and later).
    const goals = look && Array.isArray(result.goals) ? result.goals.filter(row => isObject(row) && typeof row.goal === 'string' && Array.isArray(row.objectives) && typeof row.until === 'string' && row.until.length <= 40 && Number.isFinite(Date.parse(row.until))).slice(-20).map(row => ({ goal: short(row.goal, Infinity), objectives: objectivesOf(row.objectives), until: row.until, ...(row.own === true ? { own: true } : {}) })) : [];
    if (look) return { ...view, goal: short(result.goal, Infinity), objectives, ...watched, ...(decided.length ? { decisions: decided } : {}), ...(goals.length ? { goals } : {}) };
    if (!objectives) return { ...view, first: short(result.first, Infinity) };
    return { ...view, goal: short(result.goal, Infinity), objectives, ...watched };
  }
  noteEdit(ctx, key, ref, known?.id, row => { const { check: _was, ...rest } = row; return rest; });
  // working, takes: a new goal went to a session at work there, and when its turn is told (ELU 0.1.31 and later).
  const told = result.working === true ? { working: true, ...(['turn', 'end', 'soon'].includes(result.takes) ? { takes: result.takes } : {}) } : {};
  return { answer: command.answer, shown: short(result.shown, 80) || null, ...(typeof result.branch === 'string' ? { branch: short(result.branch, 120) } : {}), ...told };
}
// The longest a request may wait (setTimeout's limit): a lessons run takes as long as the
// model does, and it ends with the connection all the same.
const LONGEST = 2 ** 31 - 1;
// Archived sessions of a computer of mine deleted for good there (elu.remote.delete), by their
// place there (refs). check: what each would lose; stop: its lessons run there stops. What is
// deleted there leaves this computer's list of it at once, and so does its chat followed here.
async function cleanThere(ctx, command) {
  const key = command.to;
  if (!HEX64.test(key ?? '')) refuse('Choose a session.');
  if (command.stop === true) return ask(ctx, key, 'elu.remote.delete', { stop: true });
  const refs = Array.isArray(command.refs) ? command.refs : [];
  if (!refs.length || !refs.every(ref => typeof ref === 'string' && REF.test(ref))) refuse('Choose a session.');
  if (command.check === true) {
    const result = await ask(ctx, key, 'elu.remote.delete', { refs, check: true });
    return { sessions: (Array.isArray(result?.sessions) ? result.sessions : []).filter(row => isObject(row) && REF.test(row.ref ?? '')).map(row => ({ ref: row.ref, shown: short(row.shown, 80), commits: Number.isSafeInteger(row.commits) && row.commits > 0 ? row.commits : 0, edits: Number.isSafeInteger(row.edits) && row.edits > 0 ? row.edits : 0 })) };
  }
  // seen: what the check said each would lose, as the owner was told it; that computer deletes
  // no more than that without asking him again.
  const count = value => Number.isSafeInteger(value) && value >= 0;
  const seen = Array.isArray(command.seen) ? command.seen.filter(row => isObject(row) && refs.includes(row.ref) && count(row.commits) && count(row.edits)).map(row => ({ ref: row.ref, commits: row.commits, edits: row.edits })) : [];
  const learn = command.learn === true, result = await ask(ctx, key, 'elu.remote.delete', { refs, keep: command.keep === true, learn, ...(seen.length ? { seen } : {}) }, { timeoutMs: learn ? LONGEST : 60000 });
  const deleted = (Array.isArray(result?.deleted) ? result.deleted : []).filter(row => isObject(row) && refs.includes(row.ref)).map(row => ({ ref: row.ref, shown: short(row.shown, 80), ...(isObject(row.kept) ? { kept: { branch: short(row.kept.branch, 200) || null } } : {}) }));
  const gone = new Set(deleted.map(row => row.ref)), kept = readRow(machineFile(key));
  if (kept && (kept.sessions ?? []).some(row => gone.has(row.ref))) saveMachine({ ...kept, sessions: kept.sessions.filter(row => !gone.has(row.ref)) });
  for (const ref of gone) dropView(watchId(ctx.me.key, key, ref));
  const lines = value => (Array.isArray(value) ? value : []).filter(line => typeof line === 'string').map(line => short(line, 600));
  return { lines: lines(result?.lines), deleted, failed: lines(result?.failed) };
}
// change(row): the session as this computer now holds it, in its computer's list (by ref) and
// in the chat followed here (by id). named and archived are kept only when true, as listed.
function noteEdit(ctx, key, ref, id, change) {
  const tidy = row => { const out = change(row); for (const field of ['named', 'archived']) if (out[field] !== true) delete out[field]; return out; };
  const kept = ref ? readRow(machineFile(key)) : null;
  if (kept && (kept.sessions ?? []).some(row => row.ref === ref)) saveMachine({ ...kept, sessions: kept.sessions.map(row => row.ref === ref ? tidy(row) : row) });
  const view = readRow(viewFile(id ?? (ref ? watchId(ctx.me.key, key, ref) : '')));
  if (view && view.machine === key) { const { title } = tidy({ title: view.title }); saveView({ ...view, ...(title ? { title } : {}) }); }
}
// A new session on a computer of mine, as typed in the app here (typed). staged: files from
// here that go with its message (sendFiles with start), as a dropped picture. A computer that
// cannot take them with a new session (noFiles) is not sent anything: offline, as files cannot
// be kept here until it connects, or older, as a build there from before startFiles takes
// files only into a session that has started. The app asks whether the text goes alone.
async function startThere(ctx, command, staged) {
  const id = crypto.randomUUID(), now = new Date().toISOString(), typed = command.typed === true ? { typed: true } : {};
  const row = { id, machine: command.to, createdAt: now, seq: 0, state: 'starting', title: short(messageTitle(command.text).trim(), 80), text: short(command.text, Infinity), project: null, entries: [], steps: [], approvals: [], plan: null, diff: null, bots: Array.isArray(command.bots) ? command.bots.filter(name => typeof name === 'string' && BOT_NAME.test(name)) : [], mode: command.permissions ?? null };
  // Checked here first, so a refusal leaves no row behind. folder: the one the owner picked
  // from remoteFolders; with none, the start is what an older build there expects.
  if (command.folder != null && !FOLDER.test(command.folder)) refuse(PICK_LISTED);
  // title, botModels, folders and the effort in model: what only the owner's own computers send
  // (startExtras), and only to one that is his here.
  const extras = Object.fromEntries(START_FIELDS.filter(name => command[name] != null).map(name => [name, command[name]]));
  const start = { permissions: command.permissions, place: command.place ?? null, model: command.model ?? null, bots: command.bots ?? [], botsPicked: true, ...(command.folder != null ? { folder: command.folder } : {}), ...extras };
  if (newStart(start) && !isMyComputer(command.to)) refuse(NOT_MARKED(called(ctx, command.to)));
  if (typeof command.title === 'string' && command.title.trim()) row.title = short(command.title.trim(), 80);
  const session = ctx.session(command.to);
  // A computer on a project with this one that is offline gets it as soon as it connects
  // (sendUnsent), as a message to it in Chats does: the session is kept here until then (unsent).
  if (!session && commonTeams(ctx.me.key, command.to).length) {
    if (staged) return { noFiles: 'offline' };
    saveView({ ...row, unsent: { ...start, ...typed, at: now } }); return { id, project: null, unsent: true };
  }
  if (staged && session?.remoteHello?.remote === 1 && session.remoteHello.startFiles !== 1) return { noFiles: 'older' };
  const result = staged ? await sendFiles(ctx, { machine: command.to, id }, staged, command.text, command.typed === true, { start })
    : await ask(ctx, command.to, 'elu.remote.start', { id, ...await carried(ctx, command.to, command.text), ...start, ...typed });
  row.project = short(result?.project, 60) || null;
  // projectId: which of that computer's listed projects it runs in, so this one names it as
  // it knows it while the session is not listed yet (it waits for a yes there).
  if (PROJECT.test(result?.projectId ?? '')) row.projectId = result.projectId;
  // What it sent before this row existed is caught up at once.
  saveView({ ...row, behind: true });
  // waits: the project there takes its work by hand, so it waits for a yes on that computer.
  return { id, project: row.project, ...(PROJECT.test(result?.projectId ?? '') ? { projectId: result.projectId } : {}), ...(result?.waits === true ? { waits: true } : {}), ...(staged ? { files: Number.isSafeInteger(result?.files) ? result.files : staged.count } : {}) };
}
// A session's settings (remoteSettings: access, model, bots { add, remove }, botModels), the last
// rows of its log (remoteLog: rows, role) or its agents (remoteAgents; agent: one's thread, rows)
// on a computer of mine, asked there (REMOTE_METHODS). Only to one the owner marked here as his;
// that computer refuses them unless it marked this one. What comes back is checked, field by field.
async function ownThere(ctx, command) {
  const { key, ref, known, where } = placeThere(command), name = called(ctx, key);
  if (!isMyComputer(key)) refuse(NOT_MARKED(name));
  // The owner's decisions for the session and its Task's goal (lib/owner-decisions.mjs), changed
  // there for him by the bot that oversees his sessions here: only on an ELU that takes them.
  if (command.type === 'remoteDecisions') {
    if (!(ctx.session(key)?.remoteHello?.full >= OWNER_WORD_FULL)) refuse(NEEDS_NEWER(name));
    if (!BOT_NAME.test(command.by ?? '')) refuse('Name the bot that updates the task.');
    const change = checkDecisionChange(command.change);
    const result = await ask(ctx, key, REMOTE_METHODS.decisions, { ...where, change, by: command.by });
    return { decisions: (Array.isArray(result?.decisions) ? result.decisions : []).filter(row => typeof row === 'string').slice(0, 40).map(row => short(row, 500)), line: short(result?.line, 600) || null, ...(result?.goal === true ? { goal: true } : {}) };
  }
  if (command.type === 'remoteSettings') {
    const parts = Object.fromEntries(SETTINGS_PARTS.filter(part => command[part] != null).map(part => [part, command[part]]));
    if (!Object.keys(parts).length) refuse('Say what to change: access, model, bots or botModels.');
    const result = await ask(ctx, key, REMOTE_METHODS.settings, { ...where, ...parts });
    const bots = Array.isArray(result?.bots) ? result.bots.filter(bot => typeof bot === 'string' && BOT_NAME.test(bot)).slice(0, CHAT_BOTS_MAX) : [];
    const mode = MODES.includes(result?.access) ? result.access : null;
    // What the session is now shows here at once, before its next events.
    if (parts.access || parts.bots) { const view = readRow(viewFile(known?.id ?? (ref ? watchId(ctx.me.key, key, ref) : ''))); if (view && view.machine === key) saveView({ ...view, ...(mode ? { mode } : {}), ...(parts.bots ? { bots } : {}) }); }
    return { access: mode, model: short(result?.model, 40) || null, effort: typeof result?.effort === 'string' && /^[a-z]{1,12}$/.test(result.effort) ? result.effort : null, bots, ...(result?.later === true ? { later: true } : {}), lines: (Array.isArray(result?.lines) ? result.lines : []).filter(line => typeof line === 'string').slice(0, 10).map(line => short(line, 300)) };
  }
  const count = command.rows == null ? {} : { rows: command.rows };
  if (command.type === 'remoteLog') {
    const result = await ask(ctx, key, REMOTE_METHODS.log, { ...where, ...count, ...(command.role != null ? { role: command.role } : {}) });
    const run = isObject(result?.run) ? { role: ROLE(result.run.role) ? result.run.role : 'lead', active: result.run.active === true, startedAt: stamp(result.run.startedAt), at: stamp(result.run.at), ...entryModel(result.run) } : null;
    return { run, rows: (Array.isArray(result?.rows) ? result.rows : []).filter(isObject).slice(-LOG_ROWS_MAX).map(logRow), more: result?.more === true };
  }
  const result = await ask(ctx, key, REMOTE_METHODS.agents, { ...where, ...count, ...(command.agent != null ? { agent: command.agent } : {}) });
  // { agents } for the rows, { agent, entries } for one agent's thread, as the Agents tab and the
  // Orchestrator's session_agents read them (lib/session-agents.mjs agentThread entries).
  if (command.agent != null) return { agent: short(result?.agent, 200) || null, entries: (Array.isArray(result?.entries) ? result.entries : []).filter(isObject).slice(-LOG_ROWS_MAX).map(agentEntry), ...(result?.more === true ? { more: true } : {}) };
  return { agents: (Array.isArray(result?.agents) ? result.agents : []).filter(row => isObject(row) && typeof row.id === 'string').slice(0, 200).map(agentRow) };
}
// The daemon's commands for /mine and for sessions on my other computers.
export async function remoteCommand(ctx, command) {
  switch (command.type) {
    // An app from before this sends /mine here: nothing is marked any more.
    case 'mine': case 'unmine': refuse(NO_MINE);
    case 'remoteStart': {
      if (!HEX64.test(command.to ?? '')) refuse('Choose a computer.');
      if (typeof command.text !== 'string' || !command.text.trim()) refuse('Write the message first.');
      // files: staged by the app (files.mjs), as a picture dropped in the message; they go with it.
      const staged = command.files == null ? null : stagedFiles(command.files);
      try { return await startThere(ctx, command, staged); } finally { if (staged) dropOutgoingFiles(staged.set); }
    }
    // Where a new session would run on that computer, and the folders the owner may pick from
    // (elu.remote.folders). A build from before the choice is not asked: it starts as it did.
    case 'remoteFolders': {
      if (!HEX64.test(command.to ?? '')) refuse('Choose a computer.');
      const session = ctx.session(command.to);
      if (session?.remoteHello?.remote === 1 && session.remoteHello.folders !== 1) return { pick: false, root: null, project: null, folders: [], older: true };
      const result = await ask(ctx, command.to, 'elu.remote.folders', {});
      const root = FOLDER.test(result?.root ?? '') ? result.root : null;
      const folders = (Array.isArray(result?.folders) ? result.folders : []).filter(row => isObject(row) && FOLDER.test(row.path ?? '')).map(row => ({ path: row.path, label: short(row.label, 200) || row.path, name: short(row.name, 60), project: row.project === true }));
      return { pick: result?.pick === true && folders.length > 0, root, project: short(result?.project, 60) || null, folders };
    }
    case 'remoteWatch': { const row = await watched(ctx, command.to, command.ref, { cursor: command.cursor === true }); return { id: row.id }; }
    // model: true when the text starts with a model's name; that computer says which model it took it for.
    // typed: true when the owner typed it in the app here; it is said there with the message (deliver).
    case 'remoteSend': {
      if (typeof command.text !== 'string' || !command.text.trim()) refuse('Write the message first.');
      // A long message goes ahead in pieces to the session's computer, which the request then names.
      const at = await target(ctx, command);
      // The owner's word that bot sends for him at Full (asOwner: { bot }).
      const owner = command.asOwner != null ? asOwnerMark({ bot: command.asOwner?.bot }) : null;
      if (command.asOwner != null && !owner) refuse("The owner's word names the bot that sends it.");
      // A note of the bot that oversees the sessions goes only to a session that runs there, and as that bot's (overseerNote there).
      const overseer = typeof command.overseer === 'string' || owner ? { overseer: typeof command.overseer === 'string' ? command.overseer : owner.bot, ...(typeof command.answers === 'string' ? { answers: command.answers } : {}) } : null;
      if (overseer && (at.unsent || command.model === true || command.typed === true)) refuse('A note of the bot that oversees the sessions goes alone, to a session that runs there.');
      // The owner's word goes only to a computer that is his here (paired or marked), on an ELU that
      // keeps its mark with no mandate (full 2 in its hello, OWNER_WORD_FULL). To any other it goes as the bot's note, as it always did, and
      // the answer says why (asOwner: false, why). That computer says the same when it does not
      // take it as his (ownerWord there).
      if (overseer) {
        const name = called(ctx, at.machine), why = !owner ? null : !isMyComputer(at.machine) ? NOT_MARKED(name) : !(ctx.session(at.machine)?.remoteHello?.full >= OWNER_WORD_FULL) ? NEEDS_NEWER(name) : null;
        const { row, result } = await onSession(ctx, command, 'elu.remote.send', { ...await carried(ctx, at.machine, command.text), ...overseer, ...(owner && !why ? { asOwner: { bot: owner.bot } } : {}) });
        const spoke = Boolean(owner) && !why && result?.asOwner === true;
        const told = owner ? { asOwner: spoke, ...(spoke ? {} : { why: why ?? `${name}: ${short(result?.why, 300) || NOT_MY_COMPUTER}` }) } : {};
        return { id: row.id, overseer: !spoke && BOT_NAME.test(result?.overseer ?? '') ? result.overseer : null, ...(result?.waits === true ? { waits: true } : {}), ...told,
          ...(spoke && typeof result?.bot === 'string' && BOT_NAME.test(result.bot) ? { bot: result.bot } : {}), ...(spoke && result?.working === true ? { working: true, ...(['turn', 'beside', 'soon'].includes(result.takes) ? { takes: result.takes, ...(result.takes === 'turn' && result.ends === true ? { ends: true } : {}) } : {}) } : {}) };
      }
      // One not sent yet, its computer offline: this goes with its message, as soon as it connects.
      if (at.unsent && command.model !== true) { const kept = readRow(viewFile(at.id)); if (kept?.unsent) { saveView({ ...kept, text: `${kept.text ?? ''}\n\n${command.text.trim()}` }); return { id: kept.id, added: true, unsent: true }; } }
      // toModel, toSession: where the app says a message with no @name goes there (deliver).
      const { row, result } = await onSession(ctx, command, 'elu.remote.send', { ...await carried(ctx, at.machine, command.text), ...(command.model === true ? { model: true } : {}), ...(command.typed === true ? { typed: true } : {}), ...routing(command) });
      // added: it went with the message of a run that had not started there; starts: that run starts now.
      // waits: it waits there for a yes on that computer. bot: the bot of that computer it went to.
      return { id: row.id, ...(result?.waits === true ? { waits: true } : {}), ...(command.model === true ? { model: short(result?.model, 60) || 'that model', sent: result?.sent === true, ...(result?.later === true ? { later: true } : {}) } : {}), ...(typeof result?.bot === 'string' && BOT_NAME.test(result.bot) ? { bot: result.bot } : {}), ...(result?.working === true ? { working: true, ...(['turn', 'beside', 'soon'].includes(result.takes) ? { takes: result.takes, ...(result.takes === 'turn' && result.ends === true ? { ends: true } : {}) } : {}) } : {}), ...(result?.added === true ? { added: true, ...(result.starts === true ? { starts: true } : {}) } : {}) };
    }
    // Files staged by the app or a session's tool (files.mjs), with a message or none.
    case 'remoteFiles': {
      const text = typeof command.text === 'string' ? command.text : '';
      const staged = stagedFiles(command.files);
      try {
        let row = await target(ctx, command), result;
        try { result = await sendFiles(ctx, row, staged, text, command.typed === true, { routed: routing(command) }); }
        catch (error) {
          // A watch that computer let go is made again once, in place, as for any command.
          const ref = row.ref ?? (row.unsent ? null : listedAs(row.machine, row.id)?.ref);
          if (!ref || !/not on this computer/.test(error.message)) throw error;
          row = await rewatch(ctx, row, ref);
          result = await sendFiles(ctx, row, staged, text, command.typed === true, { routed: routing(command) });
        }
        return { id: row.id, files: Number.isSafeInteger(result?.files) ? result.files : staged.count, bytes: Number.isSafeInteger(result?.bytes) ? result.bytes : staged.bytes, ...(result?.waits === true ? { waits: true } : {}) };
      } finally { dropOutgoingFiles(staged.set); }
    }
    case 'remoteStop': {
      // One not sent yet is never sent: it leaves this list, and nothing reaches its computer.
      const kept = command.id != null && command.ref == null && ID.test(command.id) ? readRow(viewFile(command.id)) : null;
      if (kept?.unsent) { dropView(kept.id); return { stopping: false, cancelled: true }; }
      return (await onSession(ctx, command, 'elu.remote.stop', command.now === true ? { now: true } : {})).result;
    }
    case 'remoteAnswer': {
      const always = ['project', 'all'].includes(command.always) ? command.always : null;
      const { row, result } = await onSession(ctx, command, 'elu.remote.answer', { approval: command.approval, decision: command.decision, ...(always ? { always } : {}) });
      // Gone from Needs you at once; the next events say what the session does with it.
      const now = readRow(viewFile(row.id)); if (now) { now.approvals = (now.approvals ?? []).filter(item => item.id !== command.approval); saveView(now); }
      return { answered: result?.answered === true, ...(always && typeof result?.kept === 'string' ? { kept: short(result.kept, 200) } : {}) };
    }
    case 'remoteTask': {
      const { result } = await onSession(ctx, command, 'elu.remote.task', { decision: command.decision });
      return { answered: result?.answered === true };
    }
    // A standup's question, its answers and its stop (lib/standup-round.mjs). A computer that is
    // not connected, or whose hello does not say it can answer one, is never sent it.
    case 'remoteStandup': case 'remoteStandupRead': case 'remoteStandupStop': {
      if (!HEX64.test(command.to ?? '')) refuse('Choose a computer.');
      const session = ctx.session(command.to);
      if (!session) return { offline: true };
      if (session.remoteHello?.remote !== 1 || session.remoteHello?.standup !== 1) return { older: true };
      const method = { remoteStandup: 'elu.remote.standup', remoteStandupRead: 'elu.remote.standupRead', remoteStandupStop: 'elu.remote.standupStop' }[command.type];
      // A read takes every update whole, the parts of a long one joined (readWhole in standup.mjs).
      if (command.type === 'remoteStandupRead') return readWhole(params => ask(ctx, command.to, method, params), { key: command.to, round: command.round, id: 'ref', only: Array.isArray(command.refs) ? command.refs : null });
      return ask(ctx, command.to, method, { round: command.round, ...(Array.isArray(command.refs) ? { refs: command.refs } : {}), ...(command.type === 'remoteStandup' && typeof command.question === 'string' ? { question: command.question } : {}) });
    }
    // The owner paged up to the oldest entry kept here: its computer is asked for a page of
    // the ones before it. This machine lets none go from now on, set before they arrive.
    case 'remoteOlder': {
      const held = viewOf(command.id), before = firstPlace(held);
      // Entries from before they said their place: its computer is asked to say them, once it can.
      if (!Number.isFinite(before) && (held.entries ?? []).length >= FIRST_LOOK) { await onSession(ctx, command, 'elu.remote.older', { places: true }); return { places: true }; }
      if (!Number.isFinite(before) || before <= 1) return { from: null };
      const from = Math.max(1, before - OLDER_PAGE);
      saveView({ ...held, paged: true });
      await onSession(ctx, command, 'elu.remote.older', { from, before });
      return { from };
    }
    // Takes it out of this machine's Sessions. It keeps running, and stays, on the other computer.
    case 'remoteForget': { const row = viewOf(command.id); dropView(row.id); return { id: row.id }; }
    // /rename, /archive, e, c and u on a session of my other computer: done there, by that
    // computer's own code (elu.remote.rename, elu.remote.archive), and shown here at once.
    case 'remoteRename': case 'remoteArchive': return editThere(ctx, command);
    // The owner's check of a session there, from its row or its chat followed here.
    case 'remoteCheck': return checkThere(ctx, command);
    // x on archived sessions of my other computer: deleted there, by that computer's own code.
    case 'remoteClean': return cleanThere(ctx, command);
    // A session's settings, its log and its agents on a computer of mine (REMOTE_METHODS), by its
    // place there (to and ref) or the id both machines give it (id), as a rename finds it.
    case 'remoteSettings': case 'remoteLog': case 'remoteAgents': case 'remoteDecisions': return ownThere(ctx, command);
    // Kanban on a project of my other computer: its board, read there, and what the owner does to
    // it, done there. One on a build from before this is not asked: older.
    case 'remoteBoard': case 'remoteBoardAct': {
      if (!HEX64.test(command.to ?? '') || !PROJECT.test(command.project ?? '')) refuse('Choose a project.');
      const session = ctx.session(command.to);
      if (!session) return { offline: true };
      if (session.remoteHello?.remote !== 1 || session.remoteHello?.board !== 1) return { older: true };
      if (command.type === 'remoteBoard') return cleanBoard(await ask(ctx, command.to, 'elu.remote.board', { project: command.project })) ?? refuse(`${called(ctx, command.to)} sent no board.`);
      const act = await ask(ctx, command.to, 'elu.remote.boardAct', { project: command.project, act: command.act, ...(typeof command.key === 'string' ? { key: command.key } : {}), ...(typeof command.text === 'string' ? { text: command.text } : {}) });
      return { said: short(act?.said, 200) || 'Done.' };
    }
    default: refuse('Unknown peer command.');
  }
}
export const REMOTE_COMMANDS = ['mine', 'unmine', 'remoteStart', 'remoteFolders', 'remoteWatch', 'remoteSend', 'remoteFiles', 'remoteStop', 'remoteAnswer', 'remoteTask', 'remoteOlder', 'remoteForget', 'remoteStandup', 'remoteStandupRead', 'remoteStandupStop', 'remoteRename', 'remoteArchive', 'remoteClean', 'remoteCheck', 'remoteBoard', 'remoteBoardAct', ...NEW_REMOTE_COMMANDS];

// ---- Reads for the app and the CLI (files only) ----

// The sessions started from here on my other computers, newest first.
export function remoteSessions() {
  return viewedForReads().map(ownCommitRow).sort((a, b) => String(b.lastAt ?? b.createdAt).localeCompare(String(a.lastAt ?? a.createdAt)));
}
// Each computer of mine as it last listed its sessions: {key, listedAt, older, projects, sessions, topAgents}.
export function remoteMachines() {
  return list(peerFile('remote', 'machines'), HEX64).map(key => readRow(machineFile(key))).filter(row => row && HEX64.test(row.key ?? '')).map(row => Array.isArray(row.sessions) ? { ...row, sessions: row.sessions.map(ownCommitRow) } : row);
}

