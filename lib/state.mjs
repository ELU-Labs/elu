import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { atomic, execute, mkdir, readJson, noSymlinks, refuse } from './util.mjs';
import { namesProcess, processRecord, sameProcess } from './process.mjs';
import { checkPlace } from './modes.mjs';
import { sanitize } from './peer/peerdata.mjs';
import { head } from './width.mjs';
import { PICTURE_PATHS } from './pictures.mjs';
import { readFields, readFrom, readSession, writeSession } from './session-store.mjs';

export function event(repo, type, data = {}) {
  mkdir(repo.state);
  const file = path.join(repo.state, 'events.jsonl'); noSymlinks(file);
  fs.appendFileSync(file, `${JSON.stringify({ id: crypto.randomUUID(), at: new Date().toISOString(), type, ...data })}\n`, { mode: 0o600 });
}
// The project's sessions. A folder whose record cannot be read is left out of the list, never
// the list with it: a late write that brought back a deleted session's folder with no record in
// it once stopped every new session and every approved edit of its project. readTask still
// refuses that one record.
export function tasks(repo) {
  const folder = path.join(repo.state, 'tasks'); noSymlinks(folder);
  if (!fs.existsSync(folder)) return [];
  return fs.readdirSync(folder).filter((id) => /^[1-9][0-9]*$/.test(id)).flatMap((id) => { try { return [readTask(repo, id)]; } catch { return []; } }).sort((a, b) => Number(a.id) - Number(b.id));
}
// The highest number a session of the project has, from its folders' names: no record is read.
export function topTaskId(repo) {
  const folder = path.join(repo.state, 'tasks'); noSymlinks(folder);
  if (!fs.existsSync(folder)) return 0;
  return fs.readdirSync(folder).reduce((most, id) => /^[1-9][0-9]*$/.test(id) ? Math.max(most, Number(id)) : most, 0);
}
export function taskDir(repo, id) {
  if (!/^[1-9][0-9]*$/.test(String(id))) refuse('Task ID must be a positive integer.');
  const dir = path.join(repo.state, 'tasks', String(id)); noSymlinks(dir); return dir;
}
// Sessions deleted for good (lib/session-delete.mjs): the highest number one had (upTo), so
// a new session never takes the number of one that is gone, and what each spent, for Usage.
// A file that cannot be read reads as none; a deletion refuses to write over it (strict).
export const removedFile = repo => path.join(repo.state, 'removed-sessions.json');
// The list keeps a row for every run of every deleted session, and every snapshot of the project
// reads it (twice a draw): it is parsed again only once the file is another (it is always written
// whole under a new name), and the parsed list is frozen, as every caller shares it.
const removedRead = new Map();
const deepFreeze = value => { if (value && typeof value === 'object' && !Object.isFrozen(value)) { Object.freeze(value); for (const item of Object.values(value)) deepFreeze(item); } return value; };
export function readRemoved(repo, { strict = false } = {}) {
  const file = removedFile(repo);
  try {
    noSymlinks(file);
    let stat; try { stat = fs.statSync(file); } catch (error) { if (error.code !== 'ENOENT') throw error; removedRead.delete(file); return { upTo: 0, sessions: [] }; }
    const sig = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`, hit = removedRead.get(file);
    if (hit?.sig === sig) return hit.value;
    const value = readJson(file);
    if (!value || typeof value !== 'object' || Array.isArray(value)) refuse('The list of deleted sessions could not be read.');
    const kept = deepFreeze({ upTo: Number.isSafeInteger(value.upTo) && value.upTo > 0 ? value.upTo : 0, sessions: Array.isArray(value.sessions) ? value.sessions.filter(row => row && typeof row === 'object' && /^[1-9][0-9]*$/.test(String(row.id))) : [] });
    removedRead.set(file, { sig, value: kept });
    return kept;
  } catch { removedRead.delete(file); if (strict) refuse('The list of deleted sessions could not be read.'); return { upTo: 0, sessions: [] }; }
}
export const removedUpTo = repo => readRemoved(repo).upTo;
// A session's records stay with its project. Its edit can run in another repository the
// lead found; there, its folder and branch carry a project mark, so two projects editing
// one repository never collide. A repo object for such an edit has `project` set.
const worktreesOf = root => path.join(path.dirname(root), `${path.basename(root)}.elu-code`);
export const projectMark = root => crypto.createHash('sha256').update(root).digest('hex').slice(0, 6);
// place: a new worktree (default), a worktree with a named branch checked
// out, or `here`, the real checkout itself, whose branch is whatever is checked out.
export function taskPlace(repo, id, repository = null, place = null) {
  const project = repo.project ?? repo.root, kind = place?.kind ?? 'worktree';
  if (kind === 'here') return { worktree: repository ?? repo.root, branch: null };
  const own = !repository || repository === project, name = own ? String(id) : `${id}-${projectMark(project)}`;
  const worktree = path.join(own ? project === repo.root ? repo.worktrees : worktreesOf(project) : worktreesOf(repository), name);
  return { worktree, branch: kind === 'branch' ? place.branch : `feat/task-${name}` };
}
const BRANCH = /^[A-Za-z0-9._/-]{1,200}$/;
// What the owner sets for a session: its mode, spending limit, folders and bots. A turn
// holds the session for its whole length and writes its own copy of the record back at
// each step, so a setting changed meanwhile is kept in a small file beside the record.
// Every read lays that file over the record, and the next save takes it into the record
// and into the saver's own copy: the turn's, at the latest when it ends. null takes a
// value away.
// homeAllowed: the owner let a teammate's session run in his home folder (lib/util.mjs HOME_QUESTION).
// botsPicked: the bots are the owner's own choice (sessionBots in lib/bots.mjs).
// nextModel, leadEffort, botModels, agentChanges: the session's agents as the owner changed
// them (lib/agent-change.mjs): the model its next turn starts on, the effort of its model,
// each bot's own model in this session, and the chat's line for each change.
// auto, autoEffort: Auto model for this session (lib/auto-model.mjs): that ELU picks the model
// for each step, and the effort its plans and edits then run with. That effort is kept apart
// from leadEffort, which stays the owner's own and returns when Auto model is off.
// ownerDecisions, decisionChanges: the owner's standing decisions for the session and the chat's
// line for each change of them (lib/owner-decisions.mjs).
const SETTINGS = ['permissions', 'permissionChanges', 'budgetUsd', 'folders', 'bots', 'botsPicked', 'homeAllowed', 'nextModel', 'leadEffort', 'botModels', 'agentChanges', 'auto', 'autoEffort', 'ownerDecisions', 'decisionChanges'];
// A session's record is kept as task.json and a file of lines for each of its long lists
// (lib/session-store.mjs): a save writes what changed, under the session's write lock, and a
// read reads only what was added since this process last read it.
// A record an earlier ELU saved whole is written in lines by a save only while no other
// process holds the session: an earlier ELU's turn would save it whole again.
function convertible(repo, id) {
  let holder; try { holder = readJson(path.join(repo.state, `task-${id}.lock`)); } catch (error) { return error.code === 'ENOENT'; }
  const same = sameProcess(holder);
  return holder?.pid === process.pid ? same === true : same === false;
}
function saveRecord(repo, id, task) {
  const dir = taskDir(repo, id); mkdir(dir);
  writeSession(dir, task, { lock: () => waitLock(repo, `record-${id}`), convert: () => convertible(repo, id) });
}
export const settingsFile = (repo, id) => path.join(taskDir(repo, id), 'settings.json');
function waitingSettings(repo, id) {
  const file = settingsFile(repo, id); noSymlinks(file);
  if (!fs.existsSync(file)) return null;
  try { const value = readJson(file); return value && typeof value === 'object' && !Array.isArray(value) ? value : null; } catch { return null; }
}
function laySettings(task, waiting) {
  for (const key of SETTINGS) if (waiting && Object.hasOwn(waiting, key)) { if (waiting[key] === null) delete task[key]; else task[key] = waiting[key]; }
  // Auto model turned off while a turn held the session: which conversation each model had
  // goes with it, as it does when no turn holds it (lib/auto-model.mjs setSessionAuto).
  if (waiting && Object.hasOwn(waiting, 'auto') && waiting.auto === null) delete task.autoSessions;
  return task;
}
// Changes a session's settings whether or not a turn holds it; no caller waits for a turn.
// change gets the session as it reads now and alters its settings. Returns the session as
// it reads after.
export function changeSettings(repo, taskId, change) {
  const release = waitLock(repo, `settings-${taskId}`);
  try {
    const task = readTask(repo, taskId), was = SETTINGS.map(key => JSON.stringify(task[key]));
    change(task);
    const changed = SETTINGS.filter((key, index) => JSON.stringify(task[key]) !== was[index]);
    if (!changed.length) return task;
    let turn = null;
    try { turn = lock(repo, `task-${taskId}`); } catch (error) { if (!error.message.includes('holds this lock')) throw error; }
    const file = settingsFile(repo, taskId); noSymlinks(file);
    if (!turn) { atomic(file, { ...waitingSettings(repo, taskId), ...Object.fromEntries(changed.map(key => [key, task[key] ?? null])) }); return task; }
    try { saveRecord(repo, taskId, task); fs.rmSync(file, { force: true }); } finally { turn(); }
    return task;
  } finally { release(); }
}
// A record is read with what is kept beside it laid over it: the name, then the settings.
// view: for a reader that changes nothing, such as a view that freezes it (lib/projects.mjs):
// its lists hold the items as kept, frozen, with no copy made of them.
export function readTask(repo, id, { view = false } = {}) { return ownCommit(laySettings(named(repo, record(repo, id, { view })), waitingSettings(repo, id))); }
// Up to 0.1.20 the check after a turn refused a HEAD it had not recorded, so a session whose
// agent committed its own work was kept as not verified, with that as its error, and asked for
// continue for ever. Such a record reads as what it is: finished, with its answer, no error,
// and its work committed (unread: lib/task-head.mjs reads the commit when the app next looks).
// Nothing runs for that. The same reason in a line from another computer: ownCommitStop.
const OWN_COMMIT = /\bHEAD changed outside ELU\b/;
export const ownCommitStop = text => typeof text === 'string' && OWN_COMMIT.test(text);
function ownCommit(task) {
  if (task.kind === 'conversation' || !['unverified', 'blocked'].includes(task.state) || !(ownCommitStop(task.error?.detail) || ownCommitStop(task.error?.message))) return task;
  return Object.assign(task, { state: 'unverified', error: null, committed: { ...task.committed, unread: true } });
}
// A project folder that was renamed or moved takes its .git along, and ELU's records in it, but
// each record still names the folder it was made in, and was refused: the whole project read as
// "Invalid task record." A record whose place was the project's folder itself, or its own
// workspace beside it, reads as at that place under the folder it is in now (and is saved so at
// its next save): what it named before is never used. Only the project's own checkout does this,
// and only when the folder named is not this repository's: a linked worktree of the repository
// shares the records, and reads them as they are.
const WORKSPACES = '.elu-code';
function moved(repo, task, id) {
  if (!repo.common || repo.project && repo.project !== repo.root || task.repository !== undefined || typeof task.worktree !== 'string' || !path.isAbsolute(task.worktree)) return;
  let place = null;
  if (task.kind !== 'conversation' && task.place !== undefined) { try { place = checkPlace(task.place, { mode: 'full' }); } catch { return; } }
  const inPlace = task.kind === 'conversation' || place?.kind === 'here', folder = path.dirname(task.worktree), named = path.basename(folder);
  const was = inPlace ? task.worktree : path.basename(task.worktree) === String(id) && named.endsWith(WORKSPACES) && named.length > WORKSPACES.length ? path.join(path.dirname(folder), named.slice(0, -WORKSPACES.length)) : null;
  if (!was || was === repo.root || path.join(repo.root, '.git') !== repo.common) return;
  try { if (fs.realpathSync(path.join(was, '.git')) === repo.common) return; } catch { /* That folder is gone, or is not this repository. */ }
  const from = task.worktree, guards = task.hooksDirectory;
  task.worktree = inPlace ? repo.root : taskPlace(repo, id, null, place).worktree;
  // Its push guards were kept in the project's .git, which moved with it.
  if (guards === path.join(was, '.git', 'elu-code', 'tasks', String(id), 'hooks')) task.hooksDirectory = path.join(repo.state, 'tasks', String(id), 'hooks');
  if (!inPlace && bring(repo, from, task.worktree)) keepPlace(repo, id, { worktree: from, hooksDirectory: guards }, task);
}
// A workspace that was brought beside its project is named so in its record at once, while no
// turn holds the session (one that does saves it so): a project renamed back then has it
// brought back too. Only those two fields change, and only while they still read as before.
function keepPlace(repo, id, before, task) {
  let release; try { release = lock(repo, `task-${id}`); } catch { return; }
  try {
    const saved = readSession(taskDir(repo, id));
    if (saved.worktree !== before.worktree || saved.hooksDirectory !== before.hooksDirectory) return;
    saved.worktree = task.worktree; if (task.hooksDirectory !== undefined) saved.hooksDirectory = task.hooksDirectory;
    saveRecord(repo, id, saved);
  } catch { /* Saved so at its next save. */ } finally { release(); }
}
// An editing session's workspace stays where it was made when its project folder alone is
// renamed or moved, and the Git link in it names the project's .git where that was: Git could
// not work in it, and the session's record names it beside the project now. It is moved there
// (on another disk, copied whole first), and Git's links between the two are mended, once, by
// the first look at the record. A project moved with its workspaces beside it has only its
// links mended. Only a workspace this repository has as its own, whose link names a .git that
// is gone, is touched: a copy of a project leaves the original's workspaces to it. One that
// cannot be moved stays where it is, as it was. true once it was brought or mended.
function bring(repo, from, to) {
  try {
    if (!fs.existsSync(to)) {
      if (!fs.lstatSync(from).isDirectory() || !gitAt(repo, from)) return false;
      mkdir(path.dirname(to));
      try { fs.renameSync(from, to); }
      catch (error) {
        if (error.code !== 'EXDEV') throw error;
        const part = `${to}.moving-${process.pid}`;
        try { fs.cpSync(from, part, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true, errorOnExist: true, force: false }); fs.renameSync(part, to); }
        catch (copy) { fs.rmSync(part, { recursive: true, force: true }); throw copy; }
        fs.rmSync(from, { recursive: true, force: true });
      }
    } else if (!gitAt(repo, to, { moved: true })) return false;
    return execute('git', ['--no-pager', '-C', repo.root, 'worktree', 'repair', to], { allowFailure: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' } }).status === 0;
  } catch { return false; /* Left where it is. */ }
}
// Whether folder is a workspace of this repository whose Git link names a .git that is gone:
// Git's own record of it here names that folder (or, moved: a folder that is gone, where it was).
function gitAt(repo, folder, { moved = false } = {}) {
  try {
    const dot = path.join(folder, '.git');
    if (!fs.lstatSync(dot).isFile()) return false;
    const named = /^gitdir: (.+)$/m.exec(fs.readFileSync(dot, 'utf8'))?.[1].trim();
    if (!named || fs.existsSync(path.resolve(folder, named))) return false;
    const admin = path.join(repo.common, 'worktrees', path.basename(named)), back = path.resolve(admin, fs.readFileSync(path.join(admin, 'gitdir'), 'utf8').trim());
    return moved ? !fs.existsSync(back) : fs.realpathSync(back) === fs.realpathSync(dot);
  } catch { return false; }
}
// The logs of a session's runs are kept beside its record, and the record names each by its
// whole path. A project folder that was renamed or moved took them along with the record, so a
// log named in a session's folder of ELU's records anywhere else reads as the one of that name
// beside the record now: the chat, the Agents tab and what each run spent read them again.
// A long session has many thousands of runs: whether one of its runs or stops names a log
// elsewhere is looked at once for each state its record is read in, in the items as kept, and
// those lists are touched only when one does (a record's lists are copied when first read).
const logsElsewhere = new WeakMap();
function logsHere(repo, task, id) {
  const dir = path.join(repo.state, 'tasks', String(id)), inside = `${dir}${path.sep}`, tail = `${path.sep}${path.join(path.basename(repo.state), 'tasks', String(id))}`;
  const here = file => typeof file !== 'string' || file.startsWith(inside) || !path.isAbsolute(file) || !path.dirname(file).endsWith(tail) ? file : path.join(dir, path.basename(file));
  // Only what reads elsewhere is changed. A view's items are the kept ones, frozen: one of them
  // that changes is replaced in its list by a copy.
  const mend = (row, key) => { const now = here(row[key]); if (now === row[key]) return row; if (Object.isFrozen(row)) return { ...row, [key]: now }; row[key] = now; return row; };
  const from = readFrom(task), lists = ['runs', 'stops'];
  let elsewhere = from ? logsElsewhere.get(from.version) : true;
  if (elsewhere === undefined) logsElsewhere.set(from.version, elsewhere = lists.some(key => from.items(key)?.some(row => row && typeof row.logFile === 'string' && here(row.logFile) !== row.logFile) ?? false));
  for (const rows of [...elsewhere ? lists.map(key => task[key]) : [], task.evidence?.results]) if (Array.isArray(rows)) rows.forEach((row, at) => { if (row && typeof row.logFile === 'string') { const next = mend(row, 'logFile'); if (next !== row) rows[at] = next; } });
  if (typeof task.activeLog === 'string') mend(task, 'activeLog');
  if (task.error && typeof task.error.logFile === 'string') mend(task.error, 'logFile');
  if (task.activeSilent && typeof task.activeSilent.log === 'string') mend(task.activeSilent, 'log');
  if (task.interrupted && typeof task.interrupted === 'object') for (const row of Object.values(task.interrupted)) if (row && typeof row.log === 'string') mend(row, 'log');
}
// fields: the record without its lists, for a reader that needs none of them.
function record(repo, id, { view = false, fields = false } = {}) {
  const dir = taskDir(repo, id), task = fields ? readFields(dir) : readSession(dir, { view });
  moved(repo, task, id);
  logsHere(repo, task, id);
  if (task.kind === 'conversation') {
    if (task.id !== String(id) || task.worktree !== (repo.project ?? repo.root) || task.base !== null || task.branch !== null) refuse('Invalid conversation record.');
    return task;
  }
  if (task.repository !== undefined && (typeof task.repository !== 'string' || !path.isAbsolute(task.repository))) refuse('Invalid task record.');
  let place = null;
  if (task.place !== undefined) { try { place = checkPlace(task.place, { mode: 'full' }); } catch { refuse('Invalid task record.'); } }
  const expected = taskPlace(repo, id, task.repository, place);
  const branchOk = place?.kind === 'here' ? task.branch === null || typeof task.branch === 'string' && BRANCH.test(task.branch) : task.branch === expected.branch;
  if (task.id !== String(id) || task.worktree !== expected.worktree || !branchOk || !/^[0-9a-f]{40,64}$/.test(task.base ?? '')) refuse('Invalid task record.');
  return task;
}
export function saveTask(repo, task) {
  const waiting = settingsFile(repo, task.id); noSymlinks(waiting);
  if (!fs.existsSync(waiting)) { saveRecord(repo, task.id, task); return; }
  const release = waitLock(repo, `settings-${task.id}`);
  try { laySettings(task, waitingSettings(repo, task.id)); saveRecord(repo, task.id, task); fs.rmSync(waiting, { force: true }); } finally { release(); }
}
// A session's name in lists and titles: the one the owner gave it, else the title of its
// approved Task, else the short one the model chose in its first reply, else the first
// words of what was asked. The name is kept beside the record, in a file of its own, with
// who chose it. A running turn holds the record and its lock until it ends, and saves the
// record as it goes: a name in its own file is saved at once, and those saves never undo it.
// A schedule's run is named only by the owner, or by its message (named).
export const TITLE_MAX = 60;
export const MODEL_TITLE_MAX = 40;
export const nameFile = (repo, id) => path.join(taskDir(repo, id), 'name.json');
// What the name file holds, or null when there is none. A file that cannot be read counts as none.
function savedName(repo, id) {
  try { const value = readJson(nameFile(repo, id)); return value && typeof value === 'object' && !Array.isArray(value) ? value : null; } catch { return null; }
}
// A name that was saved: the owner's, read back. Older versions took up to 120 characters.
const kept = value => { const name = typeof value === 'string' ? oneLine(value) : ''; return name && name.length <= 120 && !/[\x00-\x1f\x7f]/.test(name) ? name : null; };
// Puts the saved name on a record that was just read: title, and titleBy for who chose it,
// owner, task or model. Without a name file the record keeps the name older versions saved
// in it, which the owner chose. A session a schedule's run started (scheduleId) keeps the
// schedule's wording: only the owner's name shows over it, never a Task's title or the model's.
function named(repo, task) {
  const name = savedName(repo, task.id);
  if (!name) return task;
  const timed = typeof task.scheduleId === 'string', owner = kept(name.owner), plan = owner || timed ? null : planTitle(name.task), model = owner || plan || timed ? null : modelTitle(name.model), title = owner ?? plan ?? model;
  delete task.title; delete task.titleBy;
  if (title) { task.title = title; task.titleBy = owner ? 'owner' : plan ? 'task' : 'model'; }
  return task;
}
// What the name file holds, to change one part of it. A name older versions saved in the
// record is carried over as the owner's; a copy a turn saved there of a name that someone
// else chose is not.
function nameParts(repo, id) {
  const saved = record(repo, id, { fields: true }), before = saved.titleBy && saved.titleBy !== 'owner' ? null : kept(saved.title);
  return savedName(repo, id) ?? (before ? { owner: before } : {});
}
const UNSEEN = /[\x00-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/;
const oneLine = value => String(value ?? '').replace(/\s+/g, ' ').trim();
// The start of a text as one line, read a piece at a time and no further than width needs: a
// title is drawn on every tick, and a message of any length must cost it the same. It reads
// on while what it has fits in a few columns more than the width: columns and not length,
// since a wide character takes two and a mark none, and a few more so that the character a
// piece ends in the middle of is never one the cut looks at.
// The first piece is about what the width needs, and each after it twice the one before, up to
// 4096 characters: a first piece of 4096 cost a title of 60 columns most of a tenth of a millisecond.
function lineStart(value, width) {
  const text = String(value ?? ''); let out = '', at = 0;
  for (let size = Math.max(64, width * 2); at < text.length && head(out, width + 4).length === out.length; at += size, size = Math.min(size * 2, 4096)) out = (out + text.slice(at, at + size)).replace(/\s+/g, ' ').trimStart();
  return at >= text.length ? out.trim() : out;
}
// The first line of a text that has words in it, found without splitting the rest of it.
export function firstLine(value) {
  const text = String(value ?? ''), at = text.search(/\S/);
  if (at < 0) return '';
  const end = text.indexOf('\n', at);
  return text.slice(text.lastIndexOf('\n', at) + 1, end < 0 ? text.length : end);
}
// The names of the files a line names when it names nothing else, as a terminal pastes a
// dropped file: its path in quotes, or bare with its spaces escaped. null for a line with other
// words in it. A picture ELU copied for the session to read (lib/pictures.mjs) goes by its
// copy's name, without the mark that keeps copies apart. Only a short line that starts with a
// path is looked at: a title is drawn on every tick.
function droppedFiles(line) {
  if (line.length > 4096 || !/^\s*['"~/]/.test(line)) return null;
  const names = [];
  const rest = line.replace(PICTURE_PATHS, (whole, single, double, bare) => {
    const written = single ?? (double != null ? double.replace(/\\(["\\$`])/g, '$1') : bare.replace(/\\(.)/g, '$1').replace(/[.,;:!?)\]]+$/, ''));
    let name = path.basename(written);
    if (path.basename(path.dirname(written)) === 'elu-code-pictures') name = name.replace(/^[0-9a-f]{8}-/, '');
    if (name && !names.includes(name)) names.push(name);
    return ' ';
  });
  return names.length && !/[\p{L}\p{N}]/u.test(rest) ? names : null;
}
// The words of a line that starts with dropped files and goes on, as when the owner drops a
// picture and then types, else null. A bare /word is a command's name, not a file
// (startsWithPath, lib/terminal-commands.mjs).
const LEADING_FILE = new RegExp(`\\s*(?:${PICTURE_PATHS.source})(?=\\s|$)`, 'y');
function wordsAfterFiles(line) {
  if (line.length > 4096 || !/^\s*['"~/]/.test(line)) return null;
  let at = 0;
  for (LEADING_FILE.lastIndex = 0; ;) {
    const found = LEADING_FILE.exec(line), bare = found?.[3];
    if (!found || bare != null && bare.indexOf('/', 1) < 0) break;
    at = LEADING_FILE.lastIndex;
  }
  const rest = line.slice(at).replace(/^[\s\-–—:,;.!?]+/, '').trim();
  return at > 0 && /[\p{L}\p{N}]/u.test(rest) ? rest : null;
}
// ELU's note of the files that came with a message from my other computer (filesLine, lib/peer/files.mjs).
const FILES_NOTE = /^\s*Files from @\S+: [\d,]+ files? \(/;
// What a session or a request is named after until someone names it: the first line of its
// message. Dropped files at its start give way to the owner's words after them, on that line or
// the next; a message of nothing but dropped files, as one that is only a picture, gives the
// names of the files. On my other computer the path is the inbox the file landed in, and the
// note after it is ELU's. names: false, for a reader told no name of the owner's files (a
// teammate's card, lib/peer/cards.mjs), keeps such a message's first line.
export function messageTitle(value, { names: told = true } = {}) {
  const line = firstLine(value);
  if (!droppedFiles(line)) return wordsAfterFiles(line) ?? line;
  const names = [];
  for (const row of String(value).slice(0, 8192).split('\n')) {
    if (!row.trim() || FILES_NOTE.test(row)) continue;
    const files = droppedFiles(row);
    if (!files) return wordsAfterFiles(row) ?? row;
    for (const name of files) if (!names.includes(name)) names.push(name);
  }
  return told ? names.join(', ') : line;
}
// The first words of a request, in one row: cut at a word boundary, with … for the rest.
export function firstWords(value, width) {
  const text = lineStart(value, width);
  // All of it fits in the width, counted in columns and no further than the width.
  if (head(text, width).length === text.length) return text;
  // A cut that falls right after a word keeps that word.
  const cut = head(text, width - 1), space = cut.lastIndexOf(' '), whole = /[\s,;:.!?]/.test(text[cut.length]);
  return `${(whole || space <= 0 ? cut : cut.slice(0, space)).replace(/[\s,;:.!?-]+$/, '')}…`;
}
// A name the model gave is untrusted text. It is taken only as 2 to 6 plain words on one
// line, of up to MODEL_TITLE_MAX characters: no control or invisible characters, no markup,
// no address, no file path. A word with a slash is two plain words joined by it, as in
// read/write. Anything else is not a name: null, and the session keeps the one it shows.
export function modelTitle(value) {
  if (typeof value !== 'string' || UNSEEN.test(value.trim())) return null;
  const name = value.trim().replace(/^["'“”‘’]+|["'“”‘’.]+$/g, '').replace(/ +/g, ' ').trim(), words = name ? name.split(' ') : [];
  if (name.length > MODEL_TITLE_MAX || words.length > 6 || !/[\p{L}\p{N}]/u.test(name)) return null;
  // One word is a name only in a script that writes without spaces.
  if (words.length < 2 && /^[\x20-\u024f]*$/.test(name)) return null;
  if (/[<>{}[\]`*|\\~]|^#|:\/\//.test(name)) return null;
  if (words.some(word => word.includes('/') && !/^\p{L}+\/\p{L}+$/u.test(word))) return null;
  return name;
}
// true when the session has a name that someone chose: the owner, an approved Task or the model.
export function hasTitle(repo, taskId) { return Boolean(readTask(repo, taskId).title); }
// Saves the name the model chose, once. It never replaces the owner's name, which stays
// the one that shows, nor an earlier name of its own. false when it is not a name or the
// session has one from the model already.
export function suggestTitle(repo, taskId, value) {
  const name = modelTitle(value);
  if (!name) return false;
  const release = waitLock(repo, `name-${taskId}`);
  try {
    const saved = nameParts(repo, taskId);
    if (modelTitle(saved.model)) return false;
    atomic(nameFile(repo, taskId), { ...saved, model: name }); return true;
  } finally { release(); }
}
// A Task's title as a session name: one line, cut at a word to TITLE_MAX. null when it is
// empty or holds a control or invisible character.
function planTitle(value) { const name = typeof value === 'string' ? firstWords(value, TITLE_MAX) : ''; return name && !UNSEEN.test(name) ? name : null; }
// Names a session after its approved Task, whatever the session is doing. It replaces the
// title of an earlier Task and shows in place of the model's short name, and never in place
// of a name the owner set: that one stays until the owner takes it away. An empty title
// takes the Task's away again. false, and nothing changes, when the title is not plain text.
export function titleFromTask(repo, taskId, title) {
  const name = planTitle(title);
  if (!name && String(title ?? '').trim()) return false;
  const release = waitLock(repo, `name-${taskId}`);
  try {
    const saved = nameParts(repo, taskId); delete saved.task;
    atomic(nameFile(repo, taskId), name ? { ...saved, task: name } : saved); return true;
  } finally { release(); }
}
// Why a typed name is not taken, or null.
export function nameProblem(value) {
  const name = oneLine(value), rule = `A session name is one line of up to ${TITLE_MAX} characters.`;
  return /[\x00-\x1f\x7f]/.test(name) ? rule : name.length > TITLE_MAX ? `${rule} This one is ${name.length}.` : null;
}
export function taskTitle(task) {
  const name = typeof task?.title === 'string' ? task.title.trim() : '';
  return name || firstWords(messageTitle(sessionGoal(task)), TITLE_MAX);
}
// A teammate's own words, for a chat message or a request their message started: the text
// they sent (its peer data), cleaned for the screen, or null for anything else. The sentence
// ELU wrote for the model, the message's text or the request's goal, stays in its prompt.
// A message that came with pictures keeps their words apart (words), since its context also
// holds ELU's note on where the pictures were saved.
// They show whole, whatever their length: the chat pages. Cleaning is a pass over all of the
// text and the lists ask on every draw, so a long one is cleaned once.
const cleaned = new Map();
export function teammateText(row) {
  const text = typeof row?.words === 'string' ? row.words : row?.context;
  if (!(row?.peer || row?.origin?.peer) || typeof text !== 'string') return null;
  if (text.length < 4000) return sanitize(text, Infinity).trim() || null;
  if (!cleaned.has(text)) { if (cleaned.size >= 40) cleaned.delete(cleaned.keys().next().value); cleaned.set(text, sanitize(text, Infinity).trim() || null); }
  return cleaned.get(text);
}
// What a session reads as in lists: its goal, or for one a teammate's message started, their words.
export function sessionGoal(task) {
  const first = task?.origin?.peer ? (task.messages ?? []).find(row => teammateText(row)) : null;
  return first ? teammateText(first) : String(task?.goal ?? '');
}
// The same for a saved request.
export const requestGoal = request => teammateText(request) ?? String(request?.goal ?? '');
// What a saved request is called until its session starts, wherever it is listed (Sessions, its
// title, Kanban, elu sessions): a schedule's run the name the owner gave its latest run (title,
// lib/schedules.mjs), which its session takes when it starts, so it reads the same before and
// after; anything else the first line of its message (messageTitle). My other computer calls it
// the same (runTitle, lib/peer/remote.mjs).
export const requestTitle = request => request?.scheduleId && typeof request.title === 'string' && request.title ? request.title : messageTitle(requestGoal(request)).trim();
// Renames a session, whatever it is doing. An empty name takes the owner's name away again.
export function setTitle(repo, taskId, title) {
  const name = oneLine(title), problem = nameProblem(name);
  if (problem) refuse(problem);
  record(repo, taskId, { fields: true });
  const release = waitLock(repo, `name-${taskId}`);
  try { atomic(nameFile(repo, taskId), { ...savedName(repo, taskId), owner: name || null }); } finally { release(); }
  return readTask(repo, taskId);
}
// A lock is written whole under another name and then linked to its own, so a process that
// finds it never reads half of one, and the first to link wins.
const NO_LINKS = ['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'], HALF_AGE_MS = 5000, GONE = Symbol('gone'), HALF = Symbol('half');
function claim(file, text) {
  const draft = `${file}.${process.pid}.tmp`;
  fs.rmSync(draft, { force: true });
  fs.writeFileSync(draft, text, { flag: 'wx', mode: 0o600 });
  try { fs.linkSync(draft, file); }
  catch (error) {
    if (!NO_LINKS.includes(error.code)) throw error;
    // A file system without hard links: written in place, as before.
    fs.writeFileSync(file, text, { flag: 'wx', mode: 0o600 });
  } finally { fs.rmSync(draft, { force: true }); }
}
// Who holds the lock that was found, and the text it was read from: only that text is ever
// removed. It may be released between the two looks, and where there are no hard links it may
// be half written: by its holder now, or by one that died, whose half is removed once it is old.
function holder(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return GONE; throw error; }
  try { return { text, record: JSON.parse(text) }; }
  catch {
    try { if (Date.now() - fs.statSync(file).mtimeMs < HALF_AGE_MS) return HALF; } catch { return GONE; }
    fs.rmSync(file, { force: true }); return GONE;
  }
}
// Whether the holder a lock names has ended: false while it runs, and while that cannot be told
// (ps could not start), since taking a live holder's lock gives two processes the same lock. A
// lock written while ps could not start names only its number: it has ended once no process has
// that number, so it is never held for ever.
// A holder whose number no process has now has ended, and ps is not asked who it was.
function ended(previous) {
  const pid = previous?.pid;
  if (Number.isInteger(pid) && pid >= 2) { try { process.kill(pid, 0); } catch (error) { if (error.code === 'ESRCH') return true; } }
  return namesProcess(previous) && sameProcess(previous) === false;
}
// Removes the lock of a holder that has ended, if it is still that one's. The look and the
// removal are made while holding a second lock beside it, so two processes that both found the
// same ended holder never both remove it, the second one then removing the lock the first had
// just taken. A second lock left by a process that died holding it goes once it is old.
// true when it removed the lock.
function breakEnded(file, seen) {
  const beside = `${file}.break`;
  try { claim(beside, JSON.stringify(processRecord())); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    try { if (Date.now() - fs.statSync(beside).mtimeMs >= HALF_AGE_MS) fs.rmSync(beside, { force: true }); } catch { /* Gone already. */ }
    return false;
  }
  try { if (fs.readFileSync(file, 'utf8') !== seen) return false; fs.rmSync(file, { force: true }); return true; }
  catch (error) { if (error.code !== 'ENOENT') throw error; return false; }
  finally { fs.rmSync(beside, { force: true }); }
}
// more: what else the lock says about its holder (a window's version).
export function lock(repo, name = 'allocate', more = {}) {
  mkdir(repo.state);
  const file = path.join(repo.state, `${name}.lock`); noSymlinks(file);
  const text = JSON.stringify({ ...processRecord(), ...more });
  let stale = 0;
  // A lock that was released, or removed as half written, between the two looks is tried for again.
  for (let look = 0; stale < 2 && look < 50; look++) {
    try { claim(file, text); return releaser(file, text); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    const previous = holder(file);
    if (previous === GONE) continue;
    if (previous === HALF || !ended(previous.record)) refuse('Another ELU command holds this lock.');
    if (breakEnded(file, previous.text)) stale++;
  }
  refuse(stale ? 'Could not take the repository lock.' : 'Another ELU command holds this lock.');
}
// Releasing removes the lock only while it is still this one's: one that is gone, or that
// another process holds now, is left as it is.
const releaser = (file, text) => () => {
  noSymlinks(file);
  try { if (fs.readFileSync(file, 'utf8') === text) fs.unlinkSync(file); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
};
// Waits for a lock another process holds, blocking this thread between looks. One this process
// holds (waitLockAsync, across an await) is never waited for: it cannot be let go while the
// thread waits, so the wait would only freeze the process and fail.
const ownLock = (repo, name) => { try { const found = holder(path.join(repo.state, `${name}.lock`))?.record; return found?.pid === process.pid && sameProcess(found) === true; } catch { return false; } };
export function waitLock(repo, name, attempts = 60) {
  for (let attempt = 0; ; attempt++) {
    try { return lock(repo, name); }
    catch (error) { if (attempt >= attempts || !error.message.includes('holds this lock') || ownLock(repo, name)) throw error; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10); }
  }
}
// The same without blocking the thread, for a lock held across an await: up to ms
// milliseconds for another process, looking again more slowly as it waits. Another holder in
// this process is waited for in turn, however long it holds the lock: it ends on its own.
const turns = new Map();
export async function waitLockAsync(repo, name, ms = 600) {
  const key = path.join(repo.state, `${name}.lock`), before = turns.get(key);
  let done; const mine = new Promise(resolve => { done = resolve; });
  turns.set(key, mine);
  const leave = () => { done(); if (turns.get(key) === mine) turns.delete(key); };
  await before;
  for (let pause = 10, until = Date.now() + ms; ; pause = Math.min(pause * 2, 200)) {
    try { const release = lock(repo, name); return () => { try { release(); } finally { leave(); } }; }
    catch (error) { if (Date.now() >= until || !error.message.includes('holds this lock')) { leave(); throw error; } }
    await new Promise(resolve => setTimeout(resolve, pause));
  }
}
