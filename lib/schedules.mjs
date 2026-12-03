import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { atomic, cleanPath, mkdir, noSymlinks, onDiskPath, readJson, refuse, systemTempNames } from './util.mjs';
import { isInstalled, BY_HAND } from './install.mjs';
import { nameProblem, waitLock } from './state.mjs';
import { personalDirectory } from './usage.mjs';
import { enqueue, startConductor } from './conductor.mjs';
import { pendingRequests, projectFolder } from './workspace.mjs';
import { projectSnapshot } from './projects.mjs';
import { closeSession, readBoard, sessionClosed } from './kanban.mjs';
import { published } from './task-head.mjs';
import { git, notesSpec } from './git.mjs';
import { sessionWork } from './session-work.mjs';
import { MODES, capMode, checkMode, checkPlace, defaultMode } from './modes.mjs';
import { botScheduled, chatBots, getBot, oldDefaultBots } from './bots.mjs';
import { checkModel } from './models.mjs';
import { unitArgument, unitEnvironment } from './unit-file.mjs';

// Schedules send a message to a project's lead at set times. Each run is a queued
// request, like a message typed in Tasks, so it ends at "ready" and nothing is pushed.
// A login item checks every minute, so runs happen while the computer is awake even
// with ELU closed. Times are the computer's local time. Each run is a new session named
// with the schedule's wording, and it archives the schedule's earlier runs (archiveRuns),
// so Sessions lists one run of each schedule.

const FULL_DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MIN_EVERY = 15, MAX_EVERY = 7 * 24 * 60;
// A one-time run is at most a year away: further than that it is a typo, and past year 275760 a date cannot be written at all.
const MAX_ONCE = 366 * 24 * 60, FAR = 'Choose a time within a year.';
export const WHEN_HELP = 'Examples:  in 30m   daily 9:00   weekdays 9am   mon,thu 14:30   every 2h   tomorrow 15:00   2026-12-01 9:00';
// What /schedule takes before the message, said when it cannot read one.
export const WHEN_FORMS = 'Start with when it runs, such as in 30m, every 2h, daily 9:00, weekdays 9am or tomorrow 15:00, then your message.';
const ONE_UNIT = 'Use one unit for the time, such as in 90m, then your message.';
export const NO_BRANCH = 'A branch is checked out in one place at a time, so a repeating schedule runs in a new worktree. Set Runs in to New worktree, or schedule it once.';
export const NO_HERE = 'A schedule never runs in your checkout as it is. Set Runs in to New worktree or a branch.';
// Said before a schedule with Full access is saved, and asked once (lib/terminal.mjs).
export const FULL_SCHEDULE = 'Each run has Full access with nobody watching: it reads anything, runs any command and uses the internet without asking, push, tags, merges, publishing and deploys included.';
// Full access only for a mode the owner picked for this schedule himself.
const NOT_PICKED = 'A schedule gets Full access only when you pick it for that schedule.';
// Auto model (lib/auto-model.mjs) picks a model for what the owner types, and nobody types a
// schedule's run: each run starts on one model, with Auto model off.
export const NO_AUTO = 'A schedule runs on one model. /model NAME picks it.';
const UNKNOWN_MODE = 'Its permissions cannot be read by this version of ELU, so it did not run.';

const file = () => path.join(personalDirectory(), 'schedules.json');
const pad = value => String(value).padStart(2, '0');
export const clockText = (hour, minute) => `${hour}:${pad(minute)}`;

function parseTime(word) {
  const match = /^(\d{1,2})(?::(\d{2}))?(am|pm)?$/.exec(word ?? '');
  if (!match) return null;
  let hour = Number(match[1]); const minute = match[2] ? Number(match[2]) : 0, half = match[3];
  if (minute > 59) return null;
  if (half) { if (hour < 1 || hour > 12) return null; hour = hour % 12 + (half === 'pm' ? 12 : 0); }
  else if (hour > 23) return null;
  return { hour, minute };
}
function parseDays(word) {
  const days = new Set();
  for (const part of word.split(',').filter(Boolean)) {
    const range = part.split('-');
    const index = name => name.length >= 3 ? FULL_DAYS.findIndex(day => day.startsWith(name)) : -1;
    if (range.length === 2) {
      const from = index(range[0]), to = index(range[1]); if (from < 0 || to < 0) return null;
      for (let day = from; ; day = (day + 1) % 7) { days.add(day); if (day === to) break; }
    } else { const day = index(part); if (day < 0) return null; days.add(day); }
  }
  return days.size ? [...days].sort((a, b) => a - b) : null;
}
function duration(count, unit) {
  const value = Number(count);
  if (/^(m|min|mins|minute|minutes)$/.test(unit)) return value;
  if (/^(h|hr|hrs|hour|hours)$/.test(unit)) return value * 60;
  if (/^(d|day|days)$/.test(unit)) return value * 24 * 60;
  return null;
}
// Reads "daily 9:00", "weekdays 9am", "mon,thu 14:30", "every 2h", "in 30m",
// "tomorrow 15:00" or "2026-12-01 9:00". "now" or nothing means not scheduled.
export function parseWhen(text, now = new Date()) {
  const value = String(text ?? '').trim().toLowerCase().replace(/\s+(am|pm)\b/g, '$1').replace(/\b(at|on)\b/g, ' ').replace(/,\s+/g, ',').replace(/\s+/g, ' ').trim();
  if (!value || value === 'now') return null;
  const fail = () => refuse(`Could not read "${String(text).trim()}" as a time. ${WHEN_HELP}`);
  if (value === 'hourly') return describe({ kind: 'every', minutes: 60 });
  let match = /^every (\d+) ?([a-z]+)$/.exec(value);
  if (match) {
    const minutes = duration(match[1], match[2]); if (minutes === null) fail();
    if (minutes < MIN_EVERY || minutes > MAX_EVERY) refuse(`Choose every 15m to every 7d.`);
    return describe({ kind: 'every', minutes });
  }
  match = /^in (\d+) ?([a-z]+)$/.exec(value);
  if (match) {
    const minutes = duration(match[1], match[2]); if (minutes === null || minutes < 1) fail();
    if (minutes > MAX_ONCE) refuse(FAR);
    return describe({ kind: 'once', at: new Date(now.getTime() + minutes * 60000).toISOString() }, now);
  }
  const words = value.replace(/^(every|each) /, '').split(' ');
  const time = parseTime(words.at(-1)), head = words.slice(0, -1).join(' ');
  if (!time) { if (words.length === 1 && (parseDays(words[0]) || ['daily', 'day', 'weekdays', 'weekday', 'weekends', 'today', 'tomorrow'].includes(words[0]))) refuse(`Add a time, for example ${words[0]} 9:00.`); fail(); }
  if (!head || ['daily', 'day', 'everyday'].includes(head)) return describe({ kind: 'days', days: [0, 1, 2, 3, 4, 5, 6], ...time });
  if (['weekdays', 'weekday'].includes(head)) return describe({ kind: 'days', days: [1, 2, 3, 4, 5], ...time });
  if (['weekends', 'weekend'].includes(head)) return describe({ kind: 'days', days: [0, 6], ...time });
  const once = date => {
    if (date <= now) refuse('That time has passed. Choose a later one.');
    if (date - now > MAX_ONCE * 60000) refuse(FAR);
    return describe({ kind: 'once', at: date.toISOString() }, now);
  };
  if (head === 'today' || head === 'tomorrow') return once(new Date(now.getFullYear(), now.getMonth(), now.getDate() + (head === 'tomorrow' ? 1 : 0), time.hour, time.minute));
  match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(head);
  if (match) {
    const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), time.hour, time.minute);
    if (date.getMonth() !== Number(match[2]) - 1) fail();
    return once(date);
  }
  const days = parseDays(head.replace(/ /g, ',')); if (!days) fail();
  return describe({ kind: 'days', days, ...time });
}
// "/schedule in 1h check the build": the when is the longest start of the text that reads as
// one, and the rest is the message. Only the first few words are tried, since no when is longer.
export function splitWhen(text, now = new Date()) {
  const value = String(text ?? ''), words = [...value.matchAll(/\S+/g)].slice(0, 8);
  let reason = null;
  for (let count = words.length; count > 0; count--) {
    const end = words[count - 1].index + words[count - 1][0].length, head = value.slice(0, end), rest = value.slice(end).trim();
    // parseWhen drops at and on, so a start that ends in one would take it from the message (in 1h at least ...).
    if (/^(at|on)$/i.test(words[count - 1][0])) continue;
    // A bare number before a message is part of it (5 tests to fix), not a time of day: 9am and daily 9 are.
    if (rest && /^((at|on)\s+)*\d{1,2}$/i.test(head.trim())) continue;
    let when;
    try { when = parseWhen(head, now); }
    // A start that reads as a time but is refused (every 5m, a time that has passed) says why.
    catch (error) { if (!reason && !/^Could not read/.test(error.message)) reason = error.message; continue; }
    if (!when) continue;
    // in 1h 30m: only the first part would be read, and the rest would join the message.
    if (/^(in|every)\s+\d/i.test(head.trim()) && /^\d+\s?(m|mins?|minutes?|h|hrs?|hours?|d|days?)\b/i.test(rest)) refuse(ONE_UNIT);
    return { when, text: head.trim(), rest };
  }
  return refuse(reason ?? `Could not read when it runs. ${WHEN_FORMS}`);
}
function describe(spec, now = new Date()) {
  let label;
  if (spec.kind === 'every') label = spec.minutes % 1440 === 0 ? `every ${spec.minutes / 1440}d` : spec.minutes % 60 === 0 ? `every ${spec.minutes / 60}h` : `every ${spec.minutes}m`;
  else if (spec.kind === 'once') label = `once ${dateText(new Date(spec.at), now)}`;
  else {
    const key = spec.days.join(), at = clockText(spec.hour, spec.minute);
    label = key === '0,1,2,3,4,5,6' ? `daily ${at}` : key === '1,2,3,4,5' ? `weekdays ${at}` : key === '0,6' ? `weekends ${at}` : `every ${spec.days.map(day => DAY_NAMES[day]).join(', ')} ${at}`;
  }
  return { ...spec, label };
}
// "Tue Dec 1 9:00", with the year when it is not this year's: "Fri Jan 7 2028 6:50".
export function dateText(date, now = new Date()) { return `${DAY_NAMES[date.getDay()]} ${MONTHS[date.getMonth()]} ${date.getDate()}${date.getFullYear() === now.getFullYear() ? '' : ` ${date.getFullYear()}`} ${clockText(date.getHours(), date.getMinutes())}`; }
// The first run strictly after `after`, or null when a one-time run has passed.
export function nextRun(spec, after = new Date()) {
  if (spec.kind === 'every') return new Date(after.getTime() + spec.minutes * 60000);
  if (spec.kind === 'once') { const at = new Date(spec.at); return at > after ? at : null; }
  for (let offset = 0; offset <= 8; offset++) {
    const date = new Date(after.getFullYear(), after.getMonth(), after.getDate() + offset, spec.hour, spec.minute);
    if (date > after && spec.days.includes(date.getDay())) return date;
  }
  return null;
}
// "in 25m", "in 3h", "in 12d", "in 30w": at most 6 columns, the width of the Sessions clock column.
export function untilText(value, now = Date.now()) {
  const at = Date.parse(value); if (!Number.isFinite(at)) return '-';
  const minutes = Math.max(0, Math.round((at - now) / 60000)), days = Math.round(minutes / 1440);
  if (minutes < 60) return `in ${minutes}m`;
  if (minutes < 24 * 60) return `in ${Math.round(minutes / 60)}h`;
  if (days < 100) return `in ${days}d`;
  return days < 700 ? `in ${Math.round(days / 7)}w` : `in ${Math.round(days / 365)}y`;
}

function validWhen(spec) {
  if (spec?.kind === 'every') return Number.isInteger(spec.minutes) && spec.minutes >= MIN_EVERY && spec.minutes <= MAX_EVERY;
  if (spec?.kind === 'once') return Number.isFinite(Date.parse(spec.at));
  return spec?.kind === 'days' && Array.isArray(spec.days) && spec.days.length && spec.days.every(day => Number.isInteger(day) && day >= 0 && day <= 6) && Number.isInteger(spec.hour) && spec.hour >= 0 && spec.hour <= 23 && Number.isInteger(spec.minute) && spec.minute >= 0 && spec.minute <= 59;
}
function readAll() {
  const target = file(); noSymlinks(target);
  if (!fs.existsSync(target)) return [];
  const value = readJson(target);
  if (!Array.isArray(value?.schedules)) refuse('The schedule file could not be read.');
  return value.schedules.filter(row => typeof row?.id === 'string' && typeof row.root === 'string' && typeof row.goal === 'string' && validWhen(row.when));
}
let cache = { stamp: null, rows: [] };
// Read on every Tasks redraw, so a file that has not changed is not parsed again.
export function listSchedules() {
  let stamp = null; try { const stat = fs.statSync(file()); stamp = `${stat.mtimeMs}:${stat.size}`; } catch { return []; }
  if (stamp !== cache.stamp) { try { cache = { stamp, rows: readAll() }; } catch { cache = { stamp, rows: [] }; } }
  return cache.rows;
}
// The file is written only when the edit changed it: the app's look every 30 seconds (runDue)
// wrote it each time, and every window and daemon that watches it read it again.
function change(edit) {
  mkdir(personalDirectory());
  const release = waitLock({ state: personalDirectory() }, 'schedules', 200);
  try {
    const rows = readAll(), before = JSON.stringify(rows), result = edit(rows);
    if (JSON.stringify(rows) !== before || !fs.existsSync(file())) atomic(file(), { version: 1, schedules: rows });
    return result;
  } finally { release(); }
}
// permissions: the mode each run gets. Full access only when the owner picked it for this
// schedule himself (picked), since each run has nobody watching; the form asks him first.
// picked: the owner picked that mode himself. Without it each run gets no more than the
// default when it runs and never more than Approve for me, so a lower default reaches
// every later run.
// model: the model each run starts on, { vendor, model }; without one, the project's default at that time.
// auto: Auto model was asked for, which no schedule takes (NO_AUTO): it is refused, never dropped unsaid.
// bots: the bots each run starts with (runBots), the owner's own choice (botsPicked); without
// them, none. One an earlier build saved with @reviewer alone, its default, runs with none.
// place: where a one-time run works, when it is not a new worktree: { kind: 'branch', branch }.
// Worktrees stay after a run, and a branch is checked out in one, so a repeating schedule takes none.
// parent: the session a session's elu schedules add made it in (lib/session-commands.mjs subParent):
// each run is a sub session of that session, listed under it (lib/board.mjs).
export function saveSchedule({ root, project, goal, when, permissions, picked, model, bots, place, auto, parent }, now = new Date()) {
  if (typeof goal !== 'string' || !goal.trim()) refuse('Enter a task.');
  if (parent !== undefined && (typeof parent !== 'string' || !/^[1-9][0-9]{0,9}$/.test(parent))) refuse('A sub session names the session of yours that started it.');
  if (auto) refuse(NO_AUTO);
  if (!validWhen(when)) refuse(`Choose when it runs. ${WHEN_HELP}`);
  if (place?.kind === 'branch' && when.kind !== 'once') refuse(NO_BRANCH);
  const mode = permissions === undefined || permissions === null ? null : checkMode(permissions);
  if (picked !== undefined && typeof picked !== 'boolean') refuse('picked is true or false.');
  if (mode === 'full' && picked !== true) refuse(NOT_PICKED);
  if (place?.kind === 'here') refuse(NO_HERE);
  const kept = { ...(Array.isArray(bots) ? { bots: chatBots(bots), botsPicked: true } : {}), ...(place && place.kind !== 'worktree' ? { place: checkPlace(place, { mode }) } : {}) };
  const next = nextRun(when, now); if (!next) refuse('That time has passed. Choose a later one.');
  const row = { id: `schedule-${crypto.randomUUID().slice(0, 8)}`, root, project: project ?? path.basename(root), goal, when: describe(when, now), enabled: true, createdAt: now.toISOString(), nextRunAt: next.toISOString(), lastRunAt: null, lastRequestId: null, lastTaskId: null, runs: 0, note: null, permissions: mode, ...(picked && mode ? { picked: true } : {}), ...(model ? { model: checkModel(model) } : {}), ...kept, ...(parent ? { parent } : {}) };
  return change(rows => { if (rows.length >= 50) refuse('Keep at most 50 schedules.'); rows.push(row); return row; });
}
// A change made in a schedule's Schedule tab: when it runs, its message, the mode each run
// gets. The rules are saveSchedule's, and the next run uses what changed; a run that started
// already keeps what it started with. A new time moves the next run, and gives a one-time
// schedule that has run a run again; a paused one stays paused. picked: the owner picked the
// mode himself, which Full access needs.
export function changeSchedule(id, { when, goal, permissions, picked } = {}, now = new Date()) {
  return change(rows => {
    const row = rows.find(value => value.id === id); if (!row) refuse('That schedule no longer exists.');
    if (goal !== undefined) { if (typeof goal !== 'string' || !goal.trim()) refuse('Enter a task.'); row.goal = goal.trim(); }
    if (when !== undefined) {
      if (!validWhen(when)) refuse(`Choose when it runs. ${WHEN_HELP}`);
      if (row.place?.kind === 'branch' && when.kind !== 'once') refuse(NO_BRANCH);
      const next = nextRun(when, now); if (!next) refuse('That time has passed. Choose a later one.');
      if (!row.enabled && !row.nextRunAt) row.enabled = true;
      row.when = describe(when, now); row.nextRunAt = next.toISOString();
    }
    if (permissions !== undefined) {
      const mode = permissions === null ? null : checkMode(permissions);
      if (picked !== undefined && typeof picked !== 'boolean') refuse('picked is true or false.');
      if (mode === 'full' && picked !== true) refuse(NOT_PICKED);
      if (row.place) checkPlace(row.place, { mode });
      row.permissions = mode;
      if (picked && mode) row.picked = true; else delete row.picked;
    }
    row.note = null;
    return { ...row };
  });
}
// The schedule a session is a run of, while that schedule is there: the one it names
// (scheduleId, since 0.1.26), or for a run an earlier version started, the one that kept its
// number (lastTaskId). null for any other session, and for a run whose schedule was deleted.
export function runSchedule(root, task, schedules = listSchedules()) {
  if (!task || task.origin || task.botChat) return null;
  if (typeof task.scheduleId === 'string') return schedules.find(row => row.id === task.scheduleId) ?? null;
  return schedules.find(row => row.root === root && row.lastTaskId != null && String(row.lastTaskId) === String(task.id)) ?? null;
}
export function removeSchedule(id) {
  return change(rows => { const index = rows.findIndex(row => row.id === id); if (index < 0) refuse('That schedule no longer exists.'); rows.splice(index, 1); return rows.length; });
}
// Whether p does something to it: pauses one that is on, or resumes one that has a next run.
// A one-time schedule whose time has passed has none: a new time (When) runs it again.
export function pausable(row, now = new Date()) { return Boolean(row?.enabled) || Boolean(row?.when && nextRun(row.when, now)); }
export function pauseSchedule(id, paused, now = new Date()) {
  return change(rows => {
    const row = rows.find(value => value.id === id); if (!row) refuse('That schedule no longer exists.');
    if (!paused) { const next = nextRun(row.when, now); if (!next) refuse('That one-time run has passed. Change When to run it again, or delete it.'); row.nextRunAt = next.toISOString(); }
    row.enabled = !paused; row.note = null; return row;
  });
}
// The run's task number, once the conductor has started it. Requests are deleted two
// minutes after they finish, so the schedule keeps the number itself.
function settle(row) {
  if (!row.lastRequestId || row.lastTaskId) return;
  try { const request = pendingRequests(row.root).find(value => value.id === row.lastRequestId); if (request?.taskId) row.lastTaskId = String(request.taskId); } catch { /* Read next time. */ }
}
// The bots a run starts with, of those a schedule keeps. A bot with its own schedule would start
// it in every session a run makes, and those add up, so it is left out; so is one deleted since.
export function runBots(names) {
  return names.filter(name => { const bot = getBot(name); return Boolean(bot) && !botScheduled(bot); });
}
// The sessions this schedule's runs started, oldest first, with what is needed to archive
// them: the project's folder, its sessions and its saved requests. A run since 0.1.26 names
// its schedule on its record (scheduleId). Of the runs an earlier version started, only the
// last one the schedule kept the number of (lastTaskId, settled just before) is known for
// certain: the requests that named the others were deleted two minutes after they finished,
// and nothing else names a schedule. Nothing is guessed from a title or a time. null when the
// project cannot be read.
function runsOf(row, requests) {
  try {
    const repo = projectFolder(row.root), snapshot = projectSnapshot(repo), last = row.lastTaskId == null ? null : String(row.lastTaskId);
    const runs = snapshot.tasks.filter(task => task.scheduleId === row.id || task.scheduleId === undefined && task.id === last);
    return { repo, runs, requests };
  } catch { return null; }
}
// The name the owner gave the schedule's latest run himself (e on its row), which the next run takes.
export function ownerName(task) {
  const name = task?.titleBy === 'owner' && typeof task.title === 'string' ? task.title.replace(/\s+/g, ' ').trim() : '';
  return name && !nameProblem(name) ? name : null;
}
// A run that turned into an edit and changed nothing: its folder is at the commit it started
// from, with nothing changed there, and it committed on no branch. false when the folder
// cannot be read.
function noChange(task) {
  if (typeof task.base !== 'string' || typeof task.worktree !== 'string') return false;
  try {
    const work = sessionWork(task);
    if (work.parts[0].tip !== task.base || work.parts.some(part => part.commits > 0)) return false;
    const left = git(task.worktree, ['status', '--porcelain', '--', ...notesSpec(task)], { allowFailure: true });
    return left.status === 0 && !left.stdout.trim();
  } catch { return false; }
}
// What still works or needs the owner: a turn that runs or a question (needs_input), a message
// that waits to run in it or that he saved or that was blocked, a Task that waits for his yes,
// or edits finished and not yet pushed (ready, or committed or kept as not verified). It stays
// in the list. A run that failed or was stopped is archived: the next run is there, and so is
// one that ended ready with no change of its own, which has nothing to push.
function stillNeeded(task, requests) {
  if (['running', 'preparing', 'needs_input'].includes(task.state) || task.plan?.state === 'proposed') return true;
  if (requests.some(value => value.state !== 'done' && (String(value.continuationTaskId) === task.id || String(value.taskId) === task.id))) return true;
  return ['ready', 'unverified'].includes(task.state) && task.kind !== 'conversation' && !task.pr && !published(task) && task.committed?.pushed !== true && !noChange(task);
}
// Archives the schedule's earlier runs as c on a row does (lib/kanban.mjs closeSession): /archived
// lists them, u or a new message brings one back. Each run is archived once: the schedule keeps
// the newest run it has looked at (archivedThrough) and the runs it left because they still
// needed the owner (keptRuns), and archives those once they no longer do. So a run the owner
// brought back stays. One he archived himself, or brought back with a new message, is left as
// it is. An older version keeps both fields as they are, and a schedule with neither looks at
// every run that names it.
function archiveRuns(row, { repo, runs, requests }) {
  const through = Number(row.archivedThrough) || 0, waiting = new Set(Array.isArray(row.keptRuns) ? row.keptRuns.map(String) : []), board = readBoard(repo), kept = [];
  for (const task of runs) {
    if (!(Number(task.id) > through || waiting.has(task.id))) continue;
    if (board.archived.includes(task.id) || sessionClosed(board, task)) continue;
    if (stillNeeded(task, requests)) kept.push(task.id); else closeSession(repo, task.id);
  }
  if (runs.length) row.archivedThrough = String(Math.max(through, ...runs.map(task => Number(task.id))));
  if (kept.length) row.keptRuns = kept; else delete row.keptRuns;
}
// The mode a run of this schedule gets when it starts now; null is no mode, read only. A mode
// the owner did not pick goes no higher than the default now. A schedule saved before picks
// were kept has no mark, and counts as not picked. One saved with no mode runs as it always
// did, and so does Full access nobody picked, which no version saves: with no mode, read only.
// A mode this version does not know, written by a later one or by hand, is refused rather
// than read as something wider.
export function runMode(row) {
  if (row.permissions != null && !MODES.includes(row.permissions)) refuse(UNKNOWN_MODE);
  return row.permissions == null || row.permissions === 'full' && row.picked !== true ? null : row.picked === true ? row.permissions : capMode(row.permissions, defaultMode());
}
// typed: the owner runs it now with its key, so this run is his and waits for no slot
// (ownerTyped in lib/workspace.mjs). A run that comes due starts by itself.
function fire(row, at, typed = false) {
  if (!fs.existsSync(row.root)) { row.note = 'The project folder is missing.'; return false; }
  let requests = []; try { requests = pendingRequests(row.root); } catch { /* Treated as none. */ }
  const pending = requests.find(value => value.scheduleId === row.id && value.state !== 'done');
  if (pending) { row.note = `Skipped ${dateText(at)}: the last run is ${pending.state}.`; return false; }
  const mode = runMode(row), picked = row.picked === true;
  if (row.place?.kind === 'here') refuse(NO_HERE);
  // The earlier runs, read before this one is queued: the newest names this one when the owner renamed it.
  const earlier = runsOf(row, requests), name = ownerName(earlier?.runs.at(-1));
  // A schedule saved before bots and places were kept has neither, and runs as it did.
  const request = enqueue(row.root, row.goal, { priority: 1, scheduleId: row.id, ...(name ? { title: name } : {}), ...(typed ? { typed: true } : {}), ...(mode ? { permissions: mode, ...(picked ? { picked: true } : {}) } : {}), ...(row.model ? { model: row.model } : {}), ...(Array.isArray(row.bots) ? { bots: runBots(row.botsPicked !== true && oldDefaultBots(row.bots) ? [] : row.bots) } : {}), ...(row.place ? { place: row.place } : {}), ...(typeof row.parent === 'string' ? { parent: row.parent } : {}) });
  Object.assign(row, { lastRequestId: request.id, lastTaskId: null, lastRunAt: at.toISOString(), runs: row.runs + 1, note: null });
  // An archive that fails leaves the earlier runs in the list; the run goes all the same.
  if (earlier) { try { archiveRuns(row, earlier); } catch { /* Looked at again with the next run. */ } }
  return true;
}
// Queues every schedule that is due. A computer that slept through several runs gets
// one, then the next time is counted from now.
export function runDue(now = new Date(), { start = startConductor } = {}) {
  if (!fs.existsSync(file())) return 0;
  const fired = change(rows => {
    let count = 0;
    for (const row of rows) {
      settle(row);
      if (!row.enabled || !(Date.parse(row.nextRunAt) <= now.getTime())) continue;
      try { if (fire(row, now)) count++; } catch (error) { row.note = error.message; }
      const next = nextRun(row.when, now);
      if (row.when.kind === 'once' || !next) Object.assign(row, { enabled: false, nextRunAt: null }); else row.nextRunAt = next.toISOString();
    }
    return count;
  });
  if (fired) start();
  return fired;
}
export function runScheduleNow(id, now = new Date(), { start = startConductor } = {}) {
  const ok = change(rows => { const row = rows.find(value => value.id === id); if (!row) refuse('That schedule no longer exists.'); settle(row); if (!fire(row, now, true)) refuse(row.note); return true; });
  if (ok) start();
  return ok;
}

// Login item: runs `elu schedule tick` every minute. run(bin, args) loads it;
// tests pass their own, and the real one refuses inside the test runner.
const LABEL = 'dev.elu-code.scheduler';
const xml = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const runDefault = (bin, args, { allowFailure = false } = {}) => {
  const result = spawnSync(bin, args, { encoding: 'utf8', timeout: 15000 });
  if (result.status !== 0 && !allowFailure) refuse(`${bin} could not load the scheduler: ${(result.stderr || result.error?.message || '').trim().slice(0, 200)}`);
};
// Run in a process group of its own, and waited for: it goes on when the process that started
// it is ended meanwhile, and the wait ends with that process.
const detachedDefault = (bin, args) => { spawnSync(bin, args, { detached: true, stdio: 'ignore', timeout: 15000 }); };
// One lock for whatever writes, loads or removes the login item, in every ELU process, so an
// install and a removal never cross. One that ended while it held the lock gives it up. It
// is kept with ELU's own files of the home the login item is for, where that folder is on
// disk: the home may be reached through a link, as one under /var is on a Mac.
const locked = ({ home, env }, work) => { const release = waitLock({ state: path.join(onDiskPath(env.XDG_CONFIG_HOME ?? path.join(home, '.config')), 'elu-code') }, 'login-item', 200); try { return work(); } finally { release(); } };
// The service file's kind, and what follows it since 0.1.20. systemd ends every process a
// service leaves behind when it ends, whatever its process group, unless told that only the
// main one is its to end: without that line the conductor a tick starts ends with the tick.
const ONESHOT = 'Type=oneshot\n', OUTLIVE = 'KillMode=process\n';
// Session folders (such as a terminal's own shims under the temp folder) vanish later.
function keptPath(value = '') {
  const temp = systemTempNames();
  return cleanPath(value).split(path.delimiter).filter(entry => entry && path.isAbsolute(entry) && !temp.some(root => entry.startsWith(root))).join(path.delimiter);
}
export function schedulerFiles({ platform = process.platform, home = os.homedir(), env = process.env } = {}) {
  // The system's folder for login items, as it is on disk: the owner's home or a folder in it may be a link.
  if (platform === 'darwin') return [path.join(onDiskPath(path.join(home, 'Library', 'LaunchAgents')), `${LABEL}.plist`)];
  if (platform === 'linux') { const dir = onDiskPath(path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'systemd', 'user')); return [path.join(dir, 'elu-code-scheduler.service'), path.join(dir, 'elu-code-scheduler.timer')]; }
  return [];
}
const guard = (...runners) => { if (process.env.NODE_TEST_CONTEXT && runners.some(run => run === runDefault || run === detachedDefault)) refuse('Tests must not install login items.'); };
export function installScheduler({ platform = process.platform, home = os.homedir(), env = process.env, run = runDefault, lasting = isInstalled({ env, home }) } = {}) {
  guard(run);
  const files = schedulerFiles({ platform, home, env });
  if (!files.length) return { installed: false, reason: 'Schedules run only while ELU is open on this system.' };
  // A login item names this copy's files, so it is written only by the installed command. A
  // copy a package runner fetched (npx and the like) sits in a cache that gets cleared.
  if (!lasting) return { installed: false, reason: `Schedules run only while ELU is open until it is installed: ${BY_HAND}` };
  const args = [process.execPath, fileURLToPath(new URL('../bin/elu-code.mjs', import.meta.url)), 'schedule', 'tick'];
  const keep = Object.fromEntries([['PATH', keptPath(env.PATH)], ...['HOME', 'XDG_CONFIG_HOME', 'LANG', 'USER', 'LOGNAME', 'SHELL'].map(name => [name, env[name]])].filter(([, value]) => value));
  let contents;
  if (platform === 'darwin') {
    const log = path.join(personalDirectory(), 'scheduler.log');
    contents = [`<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n  <key>Label</key><string>${LABEL}</string>\n  <key>ProgramArguments</key><array>${args.map(arg => `<string>${xml(arg)}</string>`).join('')}</array>\n  <key>StartInterval</key><integer>60</integer>\n  <key>RunAtLoad</key><true/>\n  <key>ProcessType</key><string>Background</string>\n  <key>EnvironmentVariables</key><dict>${Object.entries(keep).map(([key, value]) => `<key>${xml(key)}</key><string>${xml(value)}</string>`).join('')}</dict>\n  <key>StandardOutPath</key><string>${xml(log)}</string>\n  <key>StandardErrorPath</key><string>${xml(log)}</string>\n</dict>\n</plist>\n`];
  } else {
    contents = [`[Unit]\nDescription=ELU schedules\n\n[Service]\n${ONESHOT}${OUTLIVE}ExecStart=${args.map(unitArgument).join(' ')}\n${Object.entries(keep).map(([key, value]) => unitEnvironment(key, value)).join('\n')}\n`,
      `[Unit]\nDescription=Check ELU schedules every minute\n\n[Timer]\nOnCalendar=*-*-* *:*:00\nAccuracySec=10s\nPersistent=true\n\n[Install]\nWantedBy=timers.target\n`];
  }
  return locked({ home, env }, () => {
    const same = files.every((target, index) => { try { noSymlinks(target); return fs.readFileSync(target, 'utf8') === contents[index]; } catch { return false; } });
    if (same) return { installed: true, changed: false, files };
    for (const [index, target] of files.entries()) { mkdir(path.dirname(target)); atomic(target, contents[index]); }
    try {
      if (platform === 'darwin') {
        const domain = `gui/${process.getuid()}`;
        run('launchctl', ['bootout', domain, files[0]], { allowFailure: true });
        run('launchctl', ['bootstrap', domain, files[0]]);
      } else {
        run('systemctl', ['--user', 'daemon-reload']);
        run('systemctl', ['--user', 'enable', '--now', 'elu-code-scheduler.timer']);
      }
    // Files that could not be loaded are taken away: left there, the next ask would find them the same and load nothing.
    } catch (error) { for (const target of files) fs.rmSync(target, { force: true }); throw error; }
    return { installed: true, changed: true, files };
  });
}
// A service file from before 0.1.20 has no KillMode line. The login item's own run adds it and
// has systemd read the file again, before it starts anything: systemd then leaves what this
// very run starts as well. So after an update schedules run without ELU being opened first.
// (Opened, ELU writes the whole file again: installScheduler.) macOS needs no such line:
// launchd ends only what is left in the job's process group, and the conductor is started in
// a group of its own (startConductor), so the plist has no AbandonProcessGroup.
export function renewScheduler({ platform = process.platform, home = os.homedir(), env = process.env, run = runDefault } = {}) {
  if (platform !== 'linux') return false;
  const [service] = schedulerFiles({ platform, home, env });
  const stale = () => { try { noSymlinks(service); const text = fs.readFileSync(service, 'utf8'); return text.includes(ONESHOT) && !/^KillMode=/m.test(text) ? text : null; } catch { return null; } };
  if (!stale()) return false;
  guard(run);
  return locked({ home, env }, () => {
    const text = stale(); if (!text) return false;
    atomic(service, text.replace(ONESHOT, ONESHOT + OUTLIVE));
    run('systemctl', ['--user', 'daemon-reload']);
    return true;
  });
}
// own: the login item removes itself, from its own run (elu schedule tick). launchd ends the
// job that asks for its bootout, so on macOS the file goes first and the bootout comes last:
// by label, since the file is gone, from a process group of its own, which launchd leaves.
// It is waited for with the lock held, so nothing loads the login item again before the old
// one is out; when this run is the job, the wait ends with it. The caller does nothing after
// it. It is asked for with no file too, so a login item whose file went without it ends as well.
// On Linux the timer is disabled from within its service, which runs on to its end. A timer
// whose files went without a disable is still loaded and goes on starting the service: from
// its own run it is stopped, and the link that enabled it goes.
// wanted: whether a schedule is on, asked again once the lock is held. One saved since the
// caller looked keeps the login item.
export function uninstallScheduler({ platform = process.platform, home = os.homedir(), env = process.env, run = runDefault, own = false, detached = detachedDefault, wanted = null } = {}) {
  guard(run, own ? detached : null);
  return locked({ home, env }, () => {
    if (wanted?.()) return { removed: false };
    const all = schedulerFiles({ platform, home, env }), files = all.filter(target => { noSymlinks(target); return fs.existsSync(target); });
    if (own && platform === 'darwin') {
      for (const target of files) fs.rmSync(target, { force: true });
      detached('launchctl', ['bootout', `gui/${process.getuid()}/${LABEL}`]);
      return files.length ? { removed: true, files } : { removed: false };
    }
    if (!files.length) {
      if (own && platform === 'linux') {
        run('systemctl', ['--user', 'stop', 'elu-code-scheduler.timer'], { allowFailure: true });
        fs.rmSync(path.join(path.dirname(all[1]), 'timers.target.wants', 'elu-code-scheduler.timer'), { force: true });
      }
      return { removed: false };
    }
    try {
      if (platform === 'darwin') run('launchctl', ['bootout', `gui/${process.getuid()}`, files[0]], { allowFailure: true });
      else run('systemctl', ['--user', 'disable', '--now', 'elu-code-scheduler.timer'], { allowFailure: true });
    } catch { /* It may not be loaded; the files still go. */ }
    for (const target of files) fs.rmSync(target, { force: true });
    return { removed: true, files };
  });
}
