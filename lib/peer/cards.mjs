import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { atomic, hash, homeOrAbove, isObject, mkdir, noSymlinks, readJson } from '../util.mjs';
import { firstWords, messageTitle, readTask, sessionGoal } from '../state.mjs';
import { redact } from '../publish.mjs';
import { boardNow, lastActivity, sessionDetail, sessionPlace, waitsCheck } from '../kanban.mjs';
import { standupOpen } from '../standup.mjs';
import { openTask, sessionTasks, sharedTask } from '../plan.mjs';
import { folderRemote, sessionFolders } from '../kanban-repos.mjs';
import { registeredProjects } from '../projects.mjs';
import { nearbyRepositories } from '../workspace.mjs';
import { peerFile } from './paths.mjs';
import { sanitize } from './peerdata.mjs';
import { redactPaths, scanSecrets } from './secrets.mjs';
import { teams } from './roster.mjs';
import { usesSavedRules } from '../permission-rules.mjs';
import { boardOff, shares, sharedWith } from './shares.mjs';
import { cleanBox } from './status.mjs';
import { cleanTold, firstCommit } from './plans.mjs';
import { FRAME_MAX } from './transport.mjs';
import { overseers } from './remote.mjs';

// Every session on the Kanban of everyone on the team who has the same repository
// (docs/peer-network.md, "Kanban"). Each machine tells its teammates about each session it
// runs in a repository they also have: its title, its column, who started it, and when it
// last moved. Nothing else: no chat, no file, no diff, no path. It needs no /share; /share
// off in a project keeps that project's sessions to itself, and its board to its own. Every
// computer is told the same, whoever owns it.
//
// Who has which repository is proven, never just named. Each machine sends each teammate one
// proof per repository it has: sha256 of both machines' keys, the repository's id and its
// first commit. Only someone with a clone of that repository can make the proof that matches,
// and it is good for that pair alone, so it cannot be passed on. A card goes only to a
// teammate whose proof matches this machine's clone, and is taken only from one whose proof
// matches the receiver's: a repository the other side does not have is never sent or kept.
// Every session goes, and every card a teammate tells is kept and shown. A list too long for
// one message goes in parts (lib/peer/lists.mjs); only a build from before parts is sent the
// one message it reads, which leaves the oldest out (fitCards).
export const REPOS_MAX = 200;           // repositories proven to one teammate
export const TITLE_MAX = 80, NAME_MAX = 40;
export const BYTES_MAX = FRAME_MAX - 64 * 1024; // one elu.cards message, within a peer frame
export const KEEP_MS = 48 * 3600000;    // a teammate's cards stay this long after they were last connected
const HEX64 = /^[0-9a-f]{64}$/, CARD_ID = /^[0-9a-f]{16}$/, PLAN_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/, REMOTE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/, REF = /^[0-9a-f]{16}:[1-9][0-9]{0,9}$/;
export const FIRST_MAX = 400;           // characters of a session's first message told to my other computer
const COLUMNS = ['progress', 'needs', 'done'];
// One line of untrusted text: no control characters, escapes or invisible characters, one
// space for each run of white space, cut to max.
const line = (value, max) => typeof value === 'string' ? sanitize(value, max * 8).replace(/\s+/g, ' ').trim().slice(0, max).trimEnd() : '';
const when = value => { const at = typeof value === 'string' && value.length <= 40 ? Date.parse(value) : NaN; return Number.isFinite(at) ? new Date(at).toISOString() : null; };
const prose = (value, max) => typeof value === 'string' ? sanitize(value, max * 8).replace(/\r\n?/g, '\n').replace(/\t/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, max).trimEnd() : '';

// The proof that `from` has a clone of repoId whose first commit is commit, for `to` alone.
export const repoProof = (from, to, repoId, commit) => hash(`elu-board-repo\0${from}\0${to}\0${repoId}\0${commit}`);
export function cleanProofs(value) {
  return Array.isArray(value) ? [...new Set(value.slice(0, REPOS_MAX).filter(row => typeof row === 'string' && HEX64.test(row)))] : [];
}

// One card as it travels and as it is kept: only these fields, each within its limit.
// remote: the session's id on the computer that started it, sent only to that computer.
// own: whether the session is its owner's, sent only to a computer of his (cardsFor).
// mine: from a computer of mine, which may also say the session's place there (ref), its Task
// (task, waiting for approval too), its first message while it has none (first) and, while it
// waits for his check, how it ended (check). A teammate's card never keeps them.
export function cleanCard(value, { mine = false } = {}) {
  if (!isObject(value) || !HEX64.test(value.repoId ?? '') || !CARD_ID.test(value.id ?? '') || !COLUMNS.includes(value.column)) return null;
  const title = line(value.title, TITLE_MAX), at = when(value.at); if (!title || !at) return null;
  const task = mine ? cleanTold(value.task, ['proposed', 'approved', 'done']) : null, first = mine ? prose(value.first, FIRST_MAX) : '';
  return { repoId: value.repoId, id: value.id, title, column: value.column, by: line(value.by, NAME_MAX) || null, at,
    ...(typeof value.plan === 'string' && PLAN_ID.test(value.plan) ? { plan: value.plan } : {}), ...(typeof value.remote === 'string' && REMOTE_ID.test(value.remote) ? { remote: value.remote } : {}),
    ...(typeof value.standup === 'boolean' ? { standup: value.standup } : {}), ...(typeof value.own === 'boolean' ? { own: value.own } : {}),
    ...(mine && typeof value.ref === 'string' && REF.test(value.ref) ? { ref: value.ref } : {}), ...(task ? { task } : {}), ...(first ? { first } : {}),
    ...(mine && value.column === 'needs' && line(value.check, NAME_MAX) ? { check: line(value.check, NAME_MAX) } : {}) };
}
export function cleanCards(value, options = {}) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  return value.flatMap(row => { const card = cleanCard(row, options), key = card && `${card.repoId}/${card.id}`; if (!card || seen.has(key)) return []; seen.add(key); return [card]; });
}
// What a build from before lists in parts reads, one message: a card's Task goes with it
// while there is room, the oldest cards' first; then the oldest cards are left out.
export function fitCards(rows) {
  const out = rows.slice(), sizeOf = card => Buffer.byteLength(JSON.stringify(card)), sizes = out.map(sizeOf);
  let size = 2 + Math.max(0, out.length - 1) + sizes.reduce((sum, n) => sum + n, 0);
  for (let index = out.length - 1; index >= 0 && size > BYTES_MAX; index--) if (out[index].task) { const { task, ...rest } = out[index]; out[index] = rest; const next = sizeOf(rest); size -= sizes[index] - next; sizes[index] = next; }
  while (out.length && size > BYTES_MAX) { out.pop(); size -= sizes.pop() + (out.length ? 1 : 0); }
  return out;
}

// --- The repositories this machine has ---
// A project kept off the board (/share off), or shared from here with status off, has none.
const kept = root => { try { if (boardOff(root)) return true; const own = shares().find(row => row.root === root); return Boolean(own && !own.status); } catch { return true; } };
export const projectOff = kept;
// The clones a project holds: itself when it is one, else those in its folder (a parent folder,
// the home folder), found without opening hidden folders, at most 60, looked for again every 10 minutes.
const scans = new Map();
export function clonesIn(repo, now) {
  if (repo.common) return [repo.root];
  const saved = scans.get(repo.root); if (saved && now - saved.at < 600000 && now >= saved.at) return saved.list;
  let list = []; try { list = nearbyRepositories({ home: repo.root, depth: homeOrAbove(repo.root) ? 4 : 3, limit: 60, budgetMs: 1000 }); } catch { list = []; }
  scans.set(repo.root, { at: now, list }); return list;
}
// A file's change stamp, '-' for none. A file a session does not have is the usual case: it is
// asked without an error made for it.
const stampOf = file => { try { const stat = fs.statSync(file, { throwIfNoEntry: false }); return stat ? `${stat.mtimeMs}:${stat.size}` : '-'; } catch { return '-'; } };
// Session folders of a project that were active within two weeks (a session's own repository).
// stamps, when given, gets the stamp of every session's task.json looked at, so record() need not look again.
function recentSessions(repo, now, stamps = null) {
  const folder = path.join(repo.state, 'tasks'); noSymlinks(folder);
  if (!fs.existsSync(folder)) return [];
  return fs.readdirSync(folder).filter(id => /^[1-9][0-9]*$/.test(id)).flatMap(id => {
    try { const stat = fs.statSync(path.join(folder, id, 'task.json'), { throwIfNoEntry: false }); if (!stat) return []; stamps?.set(id, `${stat.mtimeMs}:${stat.size}`); return now - stat.mtimeMs < 15 * 86400000 ? [id] : []; } catch { return []; }
  });
}
// Each task record, read again only when its files changed, with the id of the Task a
// teammate's machine may also be told of (lib/peer/plans.mjs): the approved one, else the last finished.
// Its runs and messages are frozen, as every look shares them: when it last moved is then worked
// out once for it (lastActivity), not again on every look at thousands of finished sessions.
// stamped: its task.json's stamp, when recentSessions just looked at it.
const records = new Map();
function record(repo, id, stamped = null) {
  const dir = path.join(repo.state, 'tasks', id), stamp = [stamped ?? stampOf(path.join(dir, 'task.json')), ...['name.json', 'settings.json', 'plan.json'].map(name => stampOf(path.join(dir, name)))].join('|');
  const key = `${repo.state}\0${id}`, saved = records.get(key); if (saved?.stamp === stamp) return saved.task;
  // Its current Task goes with it as plan, as on the owner's own board (lib/projects.mjs), so a
  // proposed Task waiting for the owner puts the session in Needs you here too.
  // My other computer is told the Task the session shows: its newest, unless that was rejected.
  let task = null; try { task = readTask(repo, id); const rows = sessionTasks(repo, id), told = openTask(rows) ?? rows.findLast(row => row.state === 'done'), shown = rows.at(-1)?.state === 'rejected' ? told : rows.at(-1); if (task) task = { ...task, ...(rows.length ? { plan: rows.at(-1) } : {}), ...(told ? { toldTask: told.id } : {}), ...(shown ? { shownTask: shown } : {}) }; } catch { task = null; }
  for (const list of [task?.runs, task?.messages]) if (Array.isArray(list)) Object.freeze(list);
  if (records.size > 5000) records.clear();
  records.set(key, { stamp, task }); return task;
}
// A clone's repository as the board knows it: { repoId, name, commit }, or null.
function cloneOf(folder, now) {
  const found = folderRemote(folder, now); if (!found) return null;
  const commit = firstCommit(folder, now); return commit ? { ...found, commit } : null;
}
export const repoKey = (repoId, commit) => `${repoId}/${commit}`;
// Every repository this machine has, from its projects that are not kept off:
// Map(repoKey -> { repoId, name, commit, roots: [project roots] }). Two clones with the same
// origin but another first commit are two entries. A clone with no commit yet, no origin
// remote, or that is the home folder or above has none.
export function localRepos(now = Date.now()) {
  const out = new Map();
  const add = (folder, root) => {
    const found = cloneOf(folder, now); if (!found) return;
    const key = repoKey(found.repoId, found.commit), row = out.get(key) ?? { ...found, roots: [] };
    if (!row.roots.includes(root)) row.roots.push(root);
    out.set(key, row);
  };
  let repos = []; try { repos = registeredProjects(); } catch { repos = []; }
  for (const repo of repos) {
    if (kept(repo.root)) continue;
    for (const clone of clonesIn(repo, now)) add(clone, repo.root);
    let ids = []; try { ids = recentSessions(repo, now); } catch { ids = []; }
    const folders = new Set(sessionFolders(repo, ids.map(id => record(repo, id)).filter(Boolean), { clones: clonesIn(repo, now), now }).values());
    for (const folder of folders) if (folder) add(folder, repo.root);
  }
  return out;
}
// What the daemon wrote last: the same map, for the app, which never looks for clones itself.
const localFile = () => peerFile('repos.json');
export function saveLocalRepos(map) { atomic(localFile(), [...map.values()].slice(0, 1000)); }
export function savedLocalRepos() {
  try {
    const target = localFile(); noSymlinks(target); if (!fs.existsSync(target)) return new Map();
    const rows = readJson(target); if (!Array.isArray(rows)) return new Map();
    return new Map(rows.filter(row => isObject(row) && HEX64.test(row.repoId ?? '') && typeof row.commit === 'string' && Array.isArray(row.roots)).map(row => [repoKey(row.repoId, row.commit), { repoId: row.repoId, name: line(row.name, 60) || 'repository', commit: row.commit, roots: row.roots.filter(root => typeof root === 'string' && path.isAbsolute(root)) }]));
  } catch { return new Map(); }
}
// The clones each project not kept off holds, for the app's boards, which never looks for
// them itself: { root: [folders] }, written by the daemon to clones.json.
const clonesFile = () => peerFile('clones.json');
export function projectClones(now = Date.now()) {
  const out = {}; let repos = []; try { repos = registeredProjects(); } catch { repos = []; }
  for (const repo of repos) if (!kept(repo.root)) out[repo.root] = clonesIn(repo, now);
  return out;
}
export function saveProjectClones(value) { atomic(clonesFile(), value); }
export function savedProjectClones(root) {
  try {
    const target = clonesFile(); noSymlinks(target); if (typeof root !== 'string' || !fs.existsSync(target)) return [];
    const value = readJson(target), list = isObject(value) && Object.hasOwn(value, root) ? value[root] : null;
    return Array.isArray(list) ? list.filter(folder => typeof folder === 'string' && path.isAbsolute(folder)).slice(0, 60) : [];
  } catch { return []; }
}
// The proofs this machine sends teammate `to`.
export const proofsFor = (me, to, repos) => [...repos.values()].slice(0, REPOS_MAX).map(row => repoProof(me, to, row.repoId, row.commit));
// Whether teammate `key` proved it has this machine's clone (a localRepos entry).
export function teammateHas(key, me, row, proofs) {
  return Boolean(row) && proofs.includes(repoProof(key, me, row.repoId, row.commit));
}
// Whether they proved it for any of this machine's clones of repoId (only those of one project, with root).
export const provenFor = (key, me, repos, repoId, proofs, root = null) => [...repos.values()].some(row => row.repoId === repoId && (!root || row.roots.includes(root)) && teammateHas(key, me, row, proofs));

// --- This machine's sessions, as cards ---
// Who started a session: the teammate whose message started it, or the person of the computer
// on the project that started it here (origin.mine), whoever owns it; else the owner.
// A teammate's answer to the owner's own question continues the owner's work.
const startedBy = (task, owner) => task.origin?.kind === 'mine' ? line(task.origin.name, NAME_MAX) || 'teammate' : task.origin?.peer && task.origin.kind !== 'answer' ? line(task.origin.name, NAME_MAX) || 'teammate' : line(owner, NAME_MAX) || null;
// A title as it leaves this machine, from the first line of the whole text before it is cut:
// one with a secret in it is only "Session", and every absolute or ~/ path in it reads [path].
export function outgoingTitle(text) {
  const first = String(text ?? '').split('\n').find(row => row.trim()) ?? '';
  if (scanSecrets(first).length) return 'Session';
  return line(firstWords(redactPaths(redact(first, 4000)), TITLE_MAX), TITLE_MAX) || 'Session';
}
// A first message as it leaves this machine, as a title does: none with a secret in it, and every absolute or ~/ path in it reads [path].
const outgoingText = text => { const words = String(text ?? '').slice(0, FIRST_MAX * 4); return scanSecrets(words).length ? '' : prose(redactPaths(redact(words, FIRST_MAX * 4)), FIRST_MAX); };
// A session's title and first message as they leave, worked out once for each read of its record
// (record() gives the same one while its files are unchanged) and the same words and home folder
// (redactPaths writes it as ~): every look tells every session kept in Done again. The work is on
// the words alone, so new words, or a record read again, are always worked out anew.
const leaving = new WeakMap();
function leaves(task, kind, make, text) {
  let kept = leaving.get(task); if (!kept) leaving.set(task, kept = new Map());
  const key = `${kind}\0${os.homedir()}\0${text}`; if (kept.has(key)) return kept.get(key);
  const value = make(text); kept.set(key, value); return value;
}
// A card's id, from this machine's secret, the project and the session: the same every look.
const cardIds = new Map();
function cardId(secret, root, id) {
  const key = `${secret}\0${root}\0${id}`; let value = cardIds.get(key); if (value !== undefined) return value;
  if (cardIds.size > 20000) cardIds.clear();
  value = hash(key).slice(0, 16); cardIds.set(key, value); return value;
}
// A random secret of this machine's, kept in the peer folder, so a card's id stays the same
// here and says nothing to anyone else about the session or the folder it names.
const secrets = new Map();
function cardSecret() {
  const target = peerFile('card-secret'), saved = secrets.get(target); if (saved) return saved;
  const read = () => { try { noSymlinks(target); const value = fs.readFileSync(target, 'utf8').trim(); return HEX64.test(value) ? value : null; } catch { return null; } };
  let value = read();
  if (!value) {
    mkdir(path.dirname(target)); if (fs.existsSync(target)) fs.rmSync(target, { force: true });
    try { fs.writeFileSync(target, crypto.randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    value = read(); if (!value) throw new Error('The card secret could not be kept.');
  }
  secrets.set(target, value); return value;
}
// The ids of the teams where both this machine and key are members.
const teamIdsWith = (me, key) => { try { return teams().filter(team => [me, key].every(k => team.members.some(m => m.key === k && !m.removed))).map(team => team.id); } catch { return []; } };

// A session's place on this computer, as lib/peer/remote.mjs names it to my other computers: <project>:<session>.
const projectRefs = new Map();
const sessionRef = (root, id) => { let ref = projectRefs.get(root); if (ref === undefined) { if (projectRefs.size > 500) projectRefs.clear(); ref = hash(`project\0${root}`).slice(0, 16); projectRefs.set(root, ref); } return `${ref}:${id}`; };
// Every session of a project not kept off, in a repository this machine has, where its own
// board shows it: [{ repo (its localRepos key), card, mine, origin, own, details, root, taskId }]
// (mine: the key of my other computer that started it, which alone is told its id there). own: the
// owner's, from the key that started it, not a name: started here, from a computer of his, or by
// his own kind of session from a message of one (usesSavedRules), or his question a teammate
// answered. details: what only a computer of mine is told (cardsFor): the session's place here,
// its name where a dropped file's name gives it, and its Task or first message. Newest first, every finished one too.
// The chat of the bot that oversees the sessions is no card: what it holds stays on this computer (overseers in remote.mjs).
export function sessionCards({ owner, repos = localRepos(), now = Date.now() } = {}) {
  const out = [], oversees = overseers();
  // The secret is read once for every card of this look, and only once there is a card.
  let secret = null; const secretNow = () => secret ??= cardSecret();
  let projects = []; try { projects = registeredProjects(); } catch { projects = []; }
  for (const repo of projects) {
    if (kept(repo.root)) continue;
    // The board, parsed again only when its file changed (nothing here changes it).
    let board; try { board = boardNow(repo); } catch { continue; }
    const stamps = new Map();
    let ids = []; try { ids = recentSessions(repo, now, stamps); } catch { continue; }
    // A session moved to Done long ago is still Done there: those the board keeps in Done count too.
    const listed = new Set(ids);
    for (const id of board.done) if (/^[1-9][0-9]*$/.test(id) && !listed.has(id)) { listed.add(id); ids.push(id); }
    // Each session's repository (lib/kanban-repos.mjs): a conversation in a folder above its
    // clones goes with the project's main repository from its first message.
    const tasks = ids.map(id => record(repo, id, stamps.get(id))).filter(Boolean), folders = sessionFolders(repo, tasks, { clones: clonesIn(repo, now), now });
    for (const task of tasks) {
      if (oversees(task.botChat)) continue;
      const folder = folders.get(task.id), found = folder && cloneOf(folder, now), row = found && repos.get(repoKey(found.repoId, found.commit)); if (!row) continue;
      const column = sessionPlace(board, task, now); if (!column) continue;
      const linked = board.cards.find(card => card.taskId === task.id && card.column !== 'todo');
      // Named as here (messageTitle). A session started with only a dropped file goes by the
      // file's name on a computer of mine (details); a teammate is told no name of my files.
      const named = names => leaves(task, 'title', outgoingTitle, linked ? String(linked.text) : (typeof task.title === 'string' && task.title.trim()) || messageTitle(sessionGoal(task), { names }));
      const title = named(false), own = named(true);
      // A standup it answered (lib/standup.mjs) does not move it.
      const times = [lastActivity(task), Date.parse(board.closed?.[task.id] ?? '')].filter(value => Number.isFinite(value) && value > 0);
      const at = new Date(times.length ? Math.max(...times) : now).toISOString();
      // standup: whether a teammate's standup asks it (lib/standup.mjs), whatever column it is in.
      const card = cleanCard({ repoId: row.repoId, id: cardId(secretNow(), repo.root, task.id), title, column, by: startedBy(task, owner), at, plan: task.toldTask,
        remote: task.origin?.kind === 'mine' ? task.origin.remoteId : undefined, standup: standupOpen(board, task, now) });
      // origin: the teammate whose message started it, and the teams it came through.
      const origin = task.origin?.peer && task.origin.kind !== 'mine' ? { peer: task.origin.peer, teams: Array.isArray(task.origin.teams) && task.origin.teams.length ? task.origin.teams : null } : null;
      // root and taskId, for a teammate's standup (lib/peer/standup.mjs) to find the session by,
      // are not enumerable: what turns a row into JSON never carries the path.
      // check: how it ended, while it waits for the owner's check (lib/owner-check.mjs).
      const shown = task.shownTask ? sharedTask(task.shownTask) : null, first = shown ? '' : leaves(task, 'first', outgoingText, String(sessionGoal(task) ?? '').slice(0, FIRST_MAX * 4)), check = column === 'needs' && waitsCheck(task) ? line(sessionDetail(task), NAME_MAX) : '';
      const details = { ref: sessionRef(repo.root, task.id), ...(own !== title ? { title: own } : {}), ...(shown ? { task: shown } : first ? { first } : {}), ...(check ? { check } : {}) };
      if (card) out.push(Object.defineProperties({ repo: repoKey(row.repoId, row.commit), card, mine: task.origin?.kind === 'mine' && HEX64.test(task.origin.machine ?? '') ? task.origin.machine : null, origin, own: usesSavedRules(task.origin) || task.origin?.kind === 'answer', details }, { root: { value: repo.root }, taskId: { value: task.id } }));
    }
  }
  return out.sort((a, b) => b.card.at.localeCompare(a.card.at));
}
// The cards one teammate is told: only for repositories they proved they have; a session's
// id on my other computer only to that computer. A session a teammate's message started keeps
// to the teams that message came through: anyone else, on teamIds (the teams this machine
// shares with key) alone, sees only that a teammate started a session, not what or who.
// mine: kept for a caller from before; no computer is told the details (sessionCards) any more.
// How they travel is the daemon's (lib/peer/lists.mjs).
// A project shared from here with a team they are on (status on) needs no proof: sharing it
// is the owner's say, so a teammate who has no clone sees its sessions on the project's team
// board (shared.mjs). Only the sessions of the shared repository itself, not of another
// clone its folder holds.
export function cardsFor(key, me, rows, repos, proofs, teamIds = teamIdsWith(me, key), mine = false) {
  const known = new Map(), teamsOf = peer => known.get(peer) ?? known.set(peer, teamIdsWith(me, peer)).get(peer);
  const inTeam = origin => key === origin.peer || (origin.teams ?? teamsOf(origin.peer)).some(id => teamIds.includes(id));
  let open = new Map(); try { open = new Map(shares().filter(row => row.status && row.repoId && sharedWith(row, teamIds)).map(row => [row.root, row.repoId])); } catch { open = new Map(); }
  return rows.filter(row => teammateHas(key, me, repos.get(row.repo), proofs) || (teamIds.length > 0 && open.get(row.root) === row.card.repoId)).map(row => {
    const { remote, plan, ...rest } = row.card;
    // A withheld session says nothing more about itself, whether a standup asks it neither.
    if (row.origin && !inTeam(row.origin)) { const { standup: _unused, ...plainCard } = rest; return { ...plainCard, title: 'Session', by: 'teammate' }; }
    const card = row.mine === key || !remote ? row.card : { ...rest, ...(plan ? { plan } : {}) };
    return mine ? { ...card, ...(row.details ?? {}), own: row.own === true } : card;
  });
}

// --- What teammates told this machine ---
const proofFile = key => peerFile('board-repos', `${key}.json`);
const cardFile = key => peerFile('cards', `${key}.json`);
export function saveProofs(key, list, now = Date.now()) { if (HEX64.test(key ?? '')) atomic(proofFile(key), { at: new Date(now).toISOString(), proofs: cleanProofs(list) }); }
export function savedProofs(key) {
  try { if (!HEX64.test(key ?? '')) return []; const target = proofFile(key); noSymlinks(target); return fs.existsSync(target) ? cleanProofs(readJson(target)?.proofs) : []; }
  catch { return []; }
}
// Each message replaces what that teammate said before. Only cards of a repository this
// machine has and the teammate proved to have are kept; each field is checked on the way in.
// mine: kept for a caller from before; a card keeps no Task from any computer.
// shared: the repositories that teammate says it shares with a team both machines are on
// (shared.mjs), whose cards are kept without a clone here: they show on that project's team board only.
export function saveCards(key, me, list, { repos = savedLocalRepos(), proofs = savedProofs(key), now = Date.now(), mine = false, shared = new Set() } = {}) {
  if (!HEX64.test(key ?? '') || !HEX64.test(me ?? '')) return [];
  const cards = cleanCards(list, { mine }).filter(card => provenFor(key, me, repos, card.repoId, proofs) || shared.has(card.repoId));
  atomic(cardFile(key), { at: new Date(now).toISOString(), cards }); return cards;
}
export function savedCards(key, { mine = false } = {}) {
  try { if (!HEX64.test(key ?? '')) return null; const target = cardFile(key); noSymlinks(target); if (!fs.existsSync(target)) return null; const value = readJson(target); return { at: when(value?.at), cards: cleanCards(value?.cards, { mine }) }; }
  catch { return null; }
}
// A teammate who disconnects was heard from until now.
export function heardCards(key, now = Date.now()) {
  const saved = savedCards(key, { mine: true }); if (saved) atomic(cardFile(key), { at: new Date(now).toISOString(), cards: saved.cards });
}
// Drops what was kept for anyone no longer a teammate; cards also 48 hours after they were last connected.
export function pruneCards({ teammates = [], online = [], now = Date.now() } = {}) {
  for (const folder of [peerFile('board-repos'), peerFile('cards')]) {
    noSymlinks(folder); if (!fs.existsSync(folder)) continue;
    for (const name of fs.readdirSync(folder)) {
      const key = name.replace(/\.json$/, ''), target = path.join(folder, name);
      if (!name.endsWith('.json') || !HEX64.test(key) || !teammates.includes(key)) { fs.rmSync(target, { force: true }); continue; }
      if (folder.endsWith('cards') && !online.includes(key)) { const at = Date.parse(savedCards(key)?.at ?? ''); if (!Number.isFinite(at) || now - at > KEEP_MS) fs.rmSync(target, { force: true }); }
    }
  }
}

// Teammates' sessions for one of this machine's projects: { repos: [{repoId, name, at}],
// people: [{ peer, name, box, online, heardAt, sessions }] }: every computer the same, its
// cards by who started each, whoever owns it. Only from a computer on a team
// with this machine, only for a repository of this project (one of its clones, or one its
// sessions work in) that this machine has and they proved to have, and never in a project kept off.
export function teammateSessions(root, now = Date.now()) {
  const none = { repos: [], people: [] };
  let state = null; try { const target = peerFile('state.json'); noSymlinks(target); if (fs.existsSync(target)) state = readJson(target); } catch { state = null; }
  const me = state?.key; if (typeof me !== 'string' || !HEX64.test(me) || kept(root)) return none;
  const repos = savedLocalRepos(), here = [...repos.values()].filter(row => row.roots.includes(root));
  if (!here.length) return none;
  let all = []; try { all = teams(); } catch { return none; }
  const at = typeof state.at === 'number' ? state.at : Date.parse(state.at), live = state.running === true && now - at < 15000;
  const listed = new Map((Array.isArray(state.teams) ? state.teams : []).flatMap(team => Array.isArray(team?.members) ? team.members.filter(m => isObject(m) && typeof m.key === 'string').map(m => [m.key, m]) : []));
  const people = new Map();
  for (const team of all) if (team.members.some(m => m.key === me && !m.removed)) for (const m of team.members) if (!m.removed && m.key !== me && !people.has(m.key)) people.set(m.key, m);
  const out = [], used = new Map();
  for (const [key, member] of people) {
    const saved = savedCards(key), heard = Date.parse(saved?.at ?? ''); if (!saved || !Number.isFinite(heard)) continue;
    const online = live && listed.get(key)?.online === true;
    if (!online && now - heard > KEEP_MS) continue;
    const proofs = savedProofs(key), sessions = saved.cards.filter(card => provenFor(key, me, repos, card.repoId, proofs, root));
    if (!sessions.length) continue;
    for (const card of sessions) used.set(card.repoId, Math.max(used.get(card.repoId) ?? 0, Date.parse(card.at)));
    out.push({ peer: key, name: sanitize(member.name, 64).replace(/\s+/g, ' ').trim() || key.slice(0, 8), box: cleanBox(listed.get(key)?.box), online, heardAt: saved.at, sessions: sessions.map(({ own: _own, ...card }) => card) });
  }
  return { repos: [...used].map(([repoId, last]) => ({ repoId, name: here.find(row => row.repoId === repoId).name, at: new Date(last).toISOString() })), people: out.sort((a, b) => a.name.localeCompare(b.name)) };
}
