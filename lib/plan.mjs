import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { atomic, dataBlock, isObject, noSymlinks, readJson, readRecord, refuse } from './util.mjs';
import { taskDir, titleFromTask, waitLock } from './state.mjs';
import { ARTIFACT_FIELD, ARTIFACT_LIMITS, ARTIFACT_RULES, artifactKey, artifactLine, checkArtifacts, promptArtifacts, readArtifactLine, readStore, taskArtifacts } from './artifacts.mjs';

// A session's Task: what its owner agrees to before the work starts. A request that
// changes files, or needs planning, comes back from the model as a proposed Task: a
// title, a description, the goal, the objectives that say when it is done, a priority and
// a severity, the success criteria that show it is done, and the model's estimate of the
// minutes the work takes. The owner approves or rejects it, and ELU starts an editing
// turn only for an approved Task. After approval the model splits the work into subtasks and
// changes them as it likes; the goal and the objectives are the owner's, and change only
// through a new proposal. So do its artifacts: what the owner asked to see while the work goes
// on (lib/artifacts.mjs), which every turn is given with the Task.
// In a session with Approve for me or Full access the mode approves the Task (approvesTasks):
// it is written and shown as any other, nobody waits, and the work goes on. That holds for the
// owner's own turn, a schedule's and a teammate's message he works on as his own alike.
// Tasks are kept in plan.json beside the session record, written whole under a lock of
// their own. A turn holds the session record for its whole length and writes it back at
// its end, so an approval kept there would be overwritten; here it never is.

export const PRIORITIES = Object.freeze(['urgent', 'high', 'medium', 'low']);
export const SEVERITIES = Object.freeze(['critical', 'high', 'medium', 'low']);
export const TASK_LIMITS = Object.freeze({ title: 80, description: 2000, goal: 500, objective: 300, objectives: 8, criterion: 200, criteria: 8, minutes: 10080, subtask: 200, subtasks: 30, kept: 20, evidence: 200 });
const STATES = ['proposed', 'approved', 'rejected', 'done'], STEPS = ['todo', 'doing', 'done'];
// Control characters, and the marks that reorder or hide text on a screen.
const CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/;
// Where a session's Tasks are kept.
export const planFile = (repo, id) => path.join(taskDir(repo, id), 'plan.json');
const file = planFile;
const stored = row => isObject(row) && typeof row.id === 'string' && typeof row.title === 'string' && STATES.includes(row.state) && Array.isArray(row.objectives) && Array.isArray(row.subtasks) && Array.isArray(row.met);

// Every Task of a session, oldest first. An unreadable file reads as none, so it never
// stops a turn; with none, the next request is planned again.
export function sessionTasks(repo, id) {
  try {
    const target = file(repo, id); noSymlinks(target);
    if (!fs.existsSync(target)) return [];
    const value = readJson(target);
    return Array.isArray(value?.tasks) ? value.tasks.filter(stored) : [];
  } catch { return []; }
}
// The Task a session shows: its newest one.
export const currentTask = (repo, id) => sessionTasks(repo, id).at(-1) ?? null;
// The Task whose work is going on: the newest approved one.
export const openTask = rows => rows.findLast(row => row.state === 'approved') ?? null;
// The Task the session's work was agreed under: the open one, or else the newest when it is
// done (a finished Task opens again for more work inside its goal, reopenTask).
export const agreedTask = rows => openTask(rows) ?? (rows.at(-1)?.state === 'done' ? rows.at(-1) : null);
// The Task that waits for the owner: only ever the newest.
export const waitingTask = rows => rows.at(-1)?.state === 'proposed' ? rows.at(-1) : null;
// A file that cannot be read is set aside, never written over (readRecord).
function change(repo, id, edit) {
  const release = waitLock(repo, `plan-${id}`, 200);
  try {
    const saved = readRecord(file(repo, id), value => Array.isArray(value?.tasks)).value, rows = saved ? saved.tasks.filter(stored) : [], result = edit(rows);
    atomic(file(repo, id), { version: 1, tasks: rows.slice(-TASK_LIMITS.kept) }, { sync: true }); return result;
  } finally { release(); }
}

// A Task is the model's text, so it is checked like any other: plain text of a stated
// length, a priority and a severity from the lists. Markup is shown as typed, never run.
function words(value, max, label, { lines = false } = {}) {
  if (typeof value !== 'string') refuse(`The Task needs ${label}.`);
  const text = lines ? value.replace(/\r\n?/g, '\n').replace(/\t/g, ' ').split('\n').map(row => row.trimEnd()).join('\n').replace(/\n{3,}/g, '\n\n').trim() : value.replace(/\s+/g, ' ').trim();
  if (!text) refuse(`The Task needs ${label}.`);
  if (CONTROL.test(text)) refuse(`The Task's text holds control characters. Write ${label} as plain text.`);
  if (text.length > max) refuse(`Write ${label} in at most ${max} characters.`);
  return text;
}
// Minutes of work, as the model estimates them: a whole number up to a week, else none.
export const readMinutes = (value, { zero = false } = {}) => Number.isInteger(value) && value >= (zero ? 0 : 1) && value <= TASK_LIMITS.minutes ? value : null;
// The fields that hold the owner's own words when he writes the goal (his check, lib/owner-check.mjs)
// or his request is the Task (requestTask): no length or count of ours limits them. The model's
// proposal keeps TASK_LIMITS.
const OWNER_WORDS = ['description', 'goal', 'objective', 'objectives'];
// owner: the goal and the objectives are his, as his check's copy carries them, with the
// description that tells what the session before did: each whole, as many as he wrote.
export function checkProposal(raw, { owner = false } = {}) {
  const most = key => owner && OWNER_WORDS.includes(key) ? Infinity : TASK_LIMITS[key];
  if (!isObject(raw)) refuse('The Task is an object with a title, a description, a goal, objectives, a priority and a severity.');
  if (!Array.isArray(raw.objectives) || raw.objectives.length < 1 || raw.objectives.length > most('objectives')) refuse(`A Task has 1 to ${TASK_LIMITS.objectives} objectives.`);
  if (!PRIORITIES.includes(raw.priority)) refuse(`A Task's priority is one of: ${PRIORITIES.join(', ')}.`);
  if (!SEVERITIES.includes(raw.severity)) refuse(`A Task's severity is one of: ${SEVERITIES.join(', ')}.`);
  // The success criteria and the estimate are asked for, never required: a Task without them reads as not set.
  const criteria = Array.isArray(raw.criteria) ? raw.criteria.filter(row => typeof row !== 'string' || row.trim()) : [];
  if (criteria.length > TASK_LIMITS.criteria) refuse(`A Task has at most ${TASK_LIMITS.criteria} success criteria.`);
  return {
    title: words(raw.title, TASK_LIMITS.title, 'a title of one line'), description: words(raw.description, most('description'), 'a description', { lines: true }), goal: words(raw.goal, most('goal'), 'a goal'),
    objectives: raw.objectives.map(row => words(row, most('objective'), 'each objective as one line')), priority: raw.priority, severity: raw.severity,
    criteria: criteria.map(row => words(row, TASK_LIMITS.criterion, 'each success criterion as one line')), estimateMinutes: readMinutes(raw.estimateMinutes),
    artifacts: checkArtifacts(raw.artifacts, { owner }),
  };
}
// How many objectives the model may mark met and give evidence for: as many as a proposal may
// have, or the open Task's own number when the owner's goal gave it more (setGoal).
const marked = open => Math.max(TASK_LIMITS.objectives, Array.isArray(open?.objectives) ? open.objectives.length : 0);
// The model's line of evidence for an objective, by its number: [[number, line]], or null for
// none. A row that does not read is left out, never refused. most: the highest number (marked).
function readEvidence(value, most = TASK_LIMITS.objectives) {
  if (!Array.isArray(value)) return null;
  const rows = value.flatMap(row => { const text = typeof row?.evidence === 'string' ? row.evidence.replace(/\s+/g, ' ').trim().slice(0, TASK_LIMITS.evidence) : ''; return Number.isInteger(row?.objective) && row.objective >= 1 && row.objective <= most && text && !CONTROL.test(text) ? [[row.objective, text]] : []; });
  return rows.length ? rows : null;
}
// Subtasks are the model's own business: a row that does not read is left out, never refused.
function readSubtasks(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, TASK_LIMITS.subtasks).flatMap(row => { const text = typeof row?.text === 'string' ? row.text.replace(/\s+/g, ' ').trim().slice(0, TASK_LIMITS.subtask) : ''; return text && !CONTROL.test(text) ? [{ text, state: STEPS.includes(row.state) ? row.state : 'todo' }] : []; })
    .map((row, index) => ({ id: `s${index + 1}`, ...row }));
}

// The fields a reply carries, added to the schema every vendor is already given. Only
// constructs the result schema already uses: a list of objects, strings, enums.
// propose: the reply may hold a Task (a list of one, or empty). progress: it reports
// subtasks, the objectives that are met and a line of evidence for each it can show.
// mayApprove: it says whether the owner's message approves the Task that waits (approved).
// open: the Task the work goes on under, whose objectives the progress marks (marked).
// listens: the turn may be told a new goal of the owner's while it works (lib/runner.mjs
// inboxFeed), with as many objectives as he wrote: the marks have no number of ours then.
const TASK_SCHEMA = () => ({ type: 'object', additionalProperties: false, properties: {
  title: { type: 'string', maxLength: TASK_LIMITS.title }, description: { type: 'string', maxLength: TASK_LIMITS.description }, goal: { type: 'string', maxLength: TASK_LIMITS.goal },
  objectives: { type: 'array', maxItems: TASK_LIMITS.objectives, items: { type: 'string', maxLength: TASK_LIMITS.objective } }, priority: { type: 'string', enum: [...PRIORITIES] }, severity: { type: 'string', enum: [...SEVERITIES] },
  criteria: { type: 'array', maxItems: TASK_LIMITS.criteria, items: { type: 'string', maxLength: TASK_LIMITS.criterion } }, estimateMinutes: { type: 'integer' },
  artifacts: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { title: { type: 'string', maxLength: ARTIFACT_LIMITS.title }, shows: { type: 'string', maxLength: ARTIFACT_LIMITS.shows }, everyMinutes: { type: ['integer', 'null'] } }, required: ['title', 'shows', 'everyMinutes'] } },
}, required: ['title', 'description', 'goal', 'objectives', 'priority', 'severity', 'criteria', 'estimateMinutes', 'artifacts'] });
export function planSchema(schema, { propose = false, progress = false, mayApprove = false, open = null, listens = false } = {}) {
  if (propose) { schema.properties.task = { type: 'array', maxItems: 1, items: TASK_SCHEMA() }; schema.required.push('task'); }
  if (mayApprove) { schema.properties.approved = { type: 'boolean' }; schema.required.push('approved'); }
  if (progress) {
    const most = listens ? {} : { maxItems: marked(open) };
    schema.properties.subtasks = { type: 'array', maxItems: TASK_LIMITS.subtasks, items: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', maxLength: TASK_LIMITS.subtask }, state: { type: 'string', enum: [...STEPS] } }, required: ['text', 'state'] } };
    schema.properties.objectivesMet = { type: 'array', ...most, items: { type: 'integer' } };
    schema.properties.etaMinutes = { type: ['integer', 'null'] };
    schema.properties.objectivesEvidence = { type: 'array', ...most, items: { type: 'object', additionalProperties: false, properties: { objective: { type: 'integer' }, evidence: { type: 'string', maxLength: TASK_LIMITS.evidence } }, required: ['objective', 'evidence'] } };
    schema.required.push('subtasks', 'objectivesMet', 'etaMinutes', 'objectivesEvidence');
  }
  return schema;
}
// Takes the Task fields off a reply before the result's own check, which accepts no other
// key. strict: a Task that does not read is refused, so the model is asked for it once
// more; the second time it is left out and the reply is kept as a plain answer.
// told: the new goal the turn took while it worked ({ id, revision, objectives }, lib/runner.mjs
// inboxFeed): its marks reach every objective of that goal.
export function readPlanReply(value, { propose = false, progress = false, mayApprove = false, strict = true, open = null, told = null } = {}) {
  if (!isObject(value)) return { rest: value, reply: null };
  const { task, subtasks, objectivesMet, etaMinutes, objectivesEvidence, approved, ...rest } = value, reply = {};
  if (mayApprove && approved === true) reply.approved = true;
  const given = Array.isArray(task) ? task : task == null ? [] : [task];
  if (propose && given.length) {
    try { if (given.length > 1) refuse('Return one Task at most.'); reply.proposal = checkProposal(given[0]); }
    catch (error) { if (strict) throw error; reply.unread = true; }
  }
  if (progress) {
    const most = Math.max(marked(open), Number.isSafeInteger(told?.objectives) ? told.objectives : 0), steps = readSubtasks(subtasks), met = Array.isArray(objectivesMet) ? [...new Set(objectivesMet.filter(row => Number.isInteger(row) && row >= 1 && row <= most))].sort((a, b) => a - b) : [];
    if (steps.length) reply.subtasks = steps;
    if (met.length) reply.met = met;
    const eta = readMinutes(etaMinutes, { zero: true });
    if (eta !== null) reply.eta = eta;
    const evidence = readEvidence(objectivesEvidence, most);
    if (evidence) reply.evidence = evidence;
  }
  return { rest, reply: Object.keys(reply).length ? reply : null };
}

const newId = () => `t-${crypto.randomBytes(4).toString('hex')}`;
// The modes that approve a Task for the owner: Approve for me decides approvals for him, and
// Full access asks him nothing.
export const approvesTasks = mode => mode === 'auto' || mode === 'full';
// Records what the model proposed. A Task that already waits is replaced by this one as
// its next revision. startedBy says who started the work: the owner, who approves it first;
// a schedule, which has nobody to approve; or a teammate's handoff the owner chose to work
// on. The last two are recorded as approved at once, and a Task that waits for the owner
// stays the one on the card.
// edit: what approval starts ({ intent, repository, bot, request }); it stays on this machine.
// approvedBy: the session's mode that approves the Task for him (approvesTasks), whoever started
// the turn. It is recorded as approved at once and says by which mode; a Task that waited becomes this one.
// A Task approved at once with the goal and objectives of the one agreed (a revision of what it
// shows, its artifacts, say) changes that one in place: what was marked met, its evidence and its
// ETA stay, and a finished one opens again for the work.
export function proposeTask(repo, id, fields, { by = 'lead', startedBy = 'owner', edit = null, approvedBy = null } = {}) {
  const now = new Date().toISOString();
  return nameSession(repo, id, change(repo, id, rows => {
    const waiting = waitingTask(rows), agreed = agreedTask(rows);
    if (!waiting && agreed && (startedBy !== 'owner' || approvesTasks(approvedBy)) && sameGoal(agreed, { goal: fields.goal, objectives: fields.objectives })) {
      if (agreed.state === 'done') { Object.assign(agreed, { state: 'approved', doneAt: null }); delete agreed.checkedAt; }
      return Object.assign(agreed, fields, { by, revisedAt: now });
    }
    const blank = { id: newId(), session: String(id), revision: 1, ...fields, state: 'proposed', startedBy, by, proposedAt: now, approvedAt: null, rejectedAt: null, doneAt: null, subtasks: [], met: [], edit };
    if (startedBy !== 'owner' && !approvesTasks(approvedBy)) {
      const task = { ...blank, state: 'approved', approvedAt: now, edit: null };
      rows.splice(waiting ? rows.length - 1 : rows.length, 0, task); return task;
    }
    if (approvesTasks(approvedBy)) {
      const approved = { state: 'approved', approvedAt: now, approvedBy, edit: null };
      if (waiting) return Object.assign(waiting, fields, { revision: waiting.revision + 1, by, proposedAt: now }, approved);
      rows.push({ ...blank, ...approved }); return rows.at(-1);
    }
    if (waiting) return Object.assign(waiting, fields, { revision: waiting.revision + 1, by, proposedAt: now, edit });
    rows.push(blank); return blank;
  }));
}
// A session is named after its approved Task, unless the owner named it (lib/state.mjs).
// The name is cosmetic: a session that cannot take it keeps the name it shows.
function nameSession(repo, id, task) {
  if (task.state === 'approved') { try { titleFromTask(repo, id, task.title); } catch { /* The session keeps the name it shows. */ } }
  return task;
}
// by: the mode that approves it for the owner (approvesTasks), when he did not do it himself.
// A revision with the goal and objectives of the Task agreed before it keeps what that one had
// marked met, its evidence, its ETA and its steps: only what else it changes (its artifacts, say) is new.
export function approveTask(repo, id, { by = null } = {}) {
  return nameSession(repo, id, change(repo, id, rows => {
    const waiting = waitingTask(rows) ?? refuse('No Task waits for your approval in this session.'), before = agreedTask(rows.slice(0, -1));
    const kept = before && sameGoal(before, { goal: waiting.goal, objectives: waiting.objectives }) ? Object.fromEntries(['met', 'evidence', 'etaMinutes', 'etaAt', 'subtasks', 'todo'].filter(key => before[key] !== undefined).map(key => [key, structuredClone(before[key])])) : {};
    return Object.assign(waiting, kept, { state: 'approved', approvedAt: new Date().toISOString(), ...(approvesTasks(by) ? { approvedBy: by } : {}) });
  }));
}
export function rejectTask(repo, id) {
  return change(repo, id, rows => Object.assign(waitingTask(rows) ?? refuse('No Task waits for your approval in this session.'), { state: 'rejected', rejectedAt: new Date().toISOString() }));
}
// What may leave this machine or be shown to someone else: the Task and its progress,
// never edit, which names a repository path and the owner's own message. A Task from before
// success criteria and estimates carries none: no criteria, and no estimate.
// evidence: the model's line for each objective, '' where it gave none. checkedAt: when the owner
// checked the session and moved it to Done, which made its Task done (markChecked).
export const sharedTask = task => task ? { id: task.id, session: task.session, revision: task.revision, title: task.title, description: task.description, goal: task.goal, objectives: [...task.objectives], priority: task.priority, severity: task.severity,
  state: task.state, startedBy: task.startedBy, ...(approvesTasks(task.approvedBy) ? { approvedBy: task.approvedBy } : {}), by: task.by, proposedAt: task.proposedAt, approvedAt: task.approvedAt, rejectedAt: task.rejectedAt, doneAt: task.doneAt, subtasks: task.subtasks.map(({ id, text, state }) => ({ id, text, state })), met: [...task.met],
  criteria: Array.isArray(task.criteria) ? [...task.criteria] : [], estimateMinutes: readMinutes(task.estimateMinutes), etaMinutes: readMinutes(task.etaMinutes, { zero: true }), etaAt: typeof task.etaAt === 'string' ? task.etaAt : null,
  ...(Array.isArray(task.evidence) && task.evidence.some(Boolean) ? { evidence: task.objectives.map((_, index) => typeof task.evidence[index] === 'string' ? task.evidence[index] : '') } : {}), ...(typeof task.checkedAt === 'string' ? { checkedAt: task.checkedAt } : {}),
  ...(taskArtifacts(task).length ? { artifacts: taskArtifacts(task) } : {}) } : null;
// When the work is expected to be done, in ms, or null when nobody estimated it. The model's
// last revision (etaMinutes from etaAt) wins over its first estimate, which counts from approval,
// else from the proposal. Takes a Task as it is kept, shared or told.
export function taskEta(task) {
  const from = value => { const at = Date.parse(value ?? ''); return Number.isFinite(at) ? at : null; };
  const revised = readMinutes(task?.etaMinutes, { zero: true }), revisedAt = from(task?.etaAt);
  if (revised !== null && revisedAt !== null) return revisedAt + revised * 60000;
  const estimate = readMinutes(task?.estimateMinutes), start = from(task?.approvedAt) ?? from(task?.proposedAt);
  return estimate !== null && start !== null ? start + estimate * 60000 : null;
}
// The approved Task whose work has not started yet, or null.
export function taskToStart(repo, id) {
  const task = openTask(sessionTasks(repo, id));
  return task?.edit && task.edit.started !== true ? task : null;
}
// The approved Task whose work has started and is not done yet, or null. An approved request
// that starts again (the conductor's retry, or r on it) goes on with that work.
export function taskStarted(repo, id) {
  const task = openTask(sessionTasks(repo, id));
  return task?.edit?.started === true ? task : null;
}
export function markStarted(repo, id) {
  return change(repo, id, rows => { const task = openTask(rows); if (task?.edit) task.edit.started = true; return task; });
}
// What the model reports while it works. The goal and the objectives are not among the
// fields a report can carry. eta: the minutes it now thinks are left, kept with when it said so.
// todo: the steps of the model's own list as its vendor numbers them, and the vendor session
// that holds them ({ session, steps }), for the next turn of that session (liveTodos). It
// stays on this machine.
// evidence: [[objective number, line]], the model's line that shows where each stands.
// known: the Task as the turn that reports was given it ({ id, revision }, knownTask). When the
// owner gave that Task a new goal since (setGoal), what the turn marks was met for the goal
// before: its marks and their evidence are left out, and the Task is judged by the new
// objectives alone. A turn that was given the newest goal was told of it: realign goes.
export function reportProgress(repo, id, { subtasks, met, eta = null, todo = null, evidence = null, known = null } = {}) {
  const told = Boolean(known) && openTask(sessionTasks(repo, id))?.realign === true;
  if (!subtasks && !met && eta === null && !evidence && !told) return null;
  return change(repo, id, rows => {
    const task = openTask(rows); if (!task) return null;
    const same = Boolean(known) && task.id === known.id;
    if (same && (task.revision ?? 1) !== (known.revision ?? 1)) { met = null; evidence = null; }
    else if (same) delete task.realign;
    if (subtasks) task.subtasks = subtasks;
    if (todo) task.todo = todo;
    if (met) task.met = met.filter(row => row <= task.objectives.length);
    if (evidence) { const lines = task.objectives.map((_, index) => typeof task.evidence?.[index] === 'string' ? task.evidence[index] : ''); for (const [number, line] of evidence) if (number <= lines.length) lines[number - 1] = line; task.evidence = lines; }
    if (eta !== null) Object.assign(task, { etaMinutes: eta, etaAt: new Date().toISOString() });
    return task;
  });
}
// The steps the open Task's list held when one of these vendor sessions last ran, or null.
export function keptTodos(repo, id, sessions) {
  const kept = openTask(sessionTasks(repo, id))?.todo;
  return kept && sessions.includes(kept.session) && Array.isArray(kept.steps) ? kept.steps : null;
}
// The Task a turn was given, as reportProgress compares it: the one it started with, or the one
// a new goal it took while it worked made (told, lib/runner.mjs inboxFeed). null with none.
export const knownTask = plan => plan?.told ?? (plan?.open ? { id: plan.open.id, revision: plan.open.revision ?? 1 } : null);
// What the owner typed for a new goal: its first line, and an objective on each line after it
// (a leading -, * or number is left out). null when he typed nothing. However long, with as
// many objectives as he wrote: no number of ours refuses his words.
// A line that starts with Artifact: names what he wants to see (lib/artifacts.mjs readArtifactLine):
// with one, artifacts is the list he wrote ("Artifact: none" for none); with none, the Task keeps its own.
// known: the Task's artifacts now, so a line the New goal box wrote for one reads back as that one.
// task: the session's Task, for a text that is only Artifact: lines, as the empty Artifacts tab says
// to write one. Its goal and objectives are then the Task's own (kept), and the lines add to what
// it shows: one that names an artifact it has changes that one, and "Artifact: none" removes them.
export function readGoal(text, known = [], task = null) {
  const all = String(text ?? '').replace(/\r\n?/g, '\n').split('\n').map(row => row.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '').trim()).filter(Boolean);
  const shown = all.filter(artifactLine), lines = all.filter(row => !artifactLine(row));
  if (!lines.length && !(shown.length && task)) return null;
  const read = shown.map(row => readArtifactLine(row, known)), artifacts = read.filter(row => !row.none && row.title);
  if (lines.length) return { goal: lines[0], objectives: lines.slice(1), ...(shown.length ? { artifacts } : {}) };
  const has = read.some(row => row.none) ? [] : taskArtifacts(task), named = row => other => artifactKey(other.title) === artifactKey(row.title);
  return { goal: task.goal, objectives: [...task.objectives], kept: true, artifacts: [...has.map(row => artifacts.find(named(row)) ?? row), ...artifacts.filter(row => !has.some(named(row)))] };
}
// Whether a new goal as he typed it (readGoal) is the goal and objectives the Task has now, as
// setGoal would write them: then it changes nothing.
export function sameGoal(task, asked) {
  if (!task || !asked || !Array.isArray(task.objectives)) return false;
  const one = value => String(value ?? '').replace(/\s+/g, ' ').trim(), list = asked.objectives.length ? asked.objectives : [asked.goal];
  const kept = !asked.artifacts || JSON.stringify(taskArtifacts(task).map(row => [artifactKey(row.title), one(row.shows), row.every])) === JSON.stringify(asked.artifacts.map(row => [artifactKey(row.title), one(row.shows), row.every]));
  return kept && one(task.goal) === one(asked.goal) && task.objectives.length === list.length && task.objectives.every((row, index) => one(row) === one(list[index]));
}
// The owner's new goal for a session's Task, from his check (lib/owner-check.mjs) or a message
// of his (elu sessions goal), also while the session works: the goal and its objectives change
// at once, and the Task keeps what they were in goals, oldest first. He set it, so it is
// approved and its work goes on; what was met was met for the earlier goal. objectives: none
// takes the goal as its one objective. His words are kept whole, as many objectives as he
// wrote: no length or count of ours limits them. realign: he gave it while a turn worked, and
// no turn was told of it yet. That turn takes it as a message if it can (lib/runner.mjs
// inboxFeed); else the next turn that is given the Task is told to align its work with it
// (planPrompt). The report of a turn that was told clears it.
// artifacts: what he wants to see, when his text named it (readGoal); else the Task keeps its own.
export function setGoal(repo, id, { goal, objectives = [], artifacts }, { realign = false } = {}) {
  const text = words(goal, Infinity, 'a goal'), list = (objectives.length ? objectives : [text]).map(row => words(row, Infinity, 'each objective as one line'));
  const shown = artifacts === undefined ? undefined : checkArtifacts(artifacts, { owner: true });
  return change(repo, id, rows => {
    const task = rows.findLast(row => ['approved', 'done'].includes(row.state)) ?? refuse('This session has no Task.');
    const now = new Date().toISOString(), was = { at: now, goal: task.goal, objectives: [...task.objectives], met: [...task.met], state: task.state, ...(Array.isArray(task.evidence) ? { evidence: [...task.evidence] } : {}) };
    task.goals = [...(Array.isArray(task.goals) ? task.goals : []), was].slice(-TASK_LIMITS.kept);
    Object.assign(task, { goal: text, objectives: list, met: [], state: 'approved', doneAt: null, goalAt: now, revision: (task.revision ?? 1) + 1 }, shown === undefined ? {} : { artifacts: shown });
    for (const key of ['evidence', 'checkedAt', 'resultTold', 'stoppedTold', 'etaMinutes', 'etaAt', 'realign']) delete task[key];
    if (realign) task.realign = true;
    return task;
  });
}
// Whether a new goal as he typed it (readGoal) only changes what he watches: its goal and
// objectives are the Task's already and its Artifact: lines differ (setArtifacts).
export const onlyArtifacts = (task, asked) => Boolean(asked?.artifacts) && sameGoal(task, { ...asked, artifacts: undefined }) && !sameGoal(task, asked);
// His Artifact: lines with the goal and objectives the Task has: only its artifacts change. It
// keeps its revision, what was met, its evidence and its ETA, and no turn is told of a new goal.
export function setArtifacts(repo, id, artifacts) {
  const shown = checkArtifacts(artifacts, { owner: true });
  return change(repo, id, rows => Object.assign(rows.findLast(row => ['approved', 'done'].includes(row.state)) ?? refuse('This session has no Task.'), { artifacts: shown }));
}
// The owner checked the session and moved it to Done (lib/owner-check.mjs): his check is what
// makes its newest Task done, and it says when. null when it has none.
export function markChecked(repo, id, at = new Date().toISOString()) {
  if (!sessionTasks(repo, id).some(row => row.state !== 'rejected')) return null;
  return change(repo, id, rows => { const task = rows.findLast(row => row.state !== 'rejected'); if (task) { if (task.state === 'approved') Object.assign(task, { state: 'done', doneAt: at }); task.checkedAt = at; } return task ?? null; });
}
// A finished Task opens again when the owner sends more work inside its goal, or moves its
// session back out of Done.
export function reopenTask(repo, id) {
  return change(repo, id, rows => { const task = rows.at(-1); if (task?.state === 'done') { Object.assign(task, { state: 'approved', doneAt: null }); delete task.checkedAt; } return task ?? null; });
}
// The model reports every objective met, and the turn that did the work has ended: the Task
// stays approved and waits for the owner's check, which alone makes it done (markChecked).
// Returns it then, else null. Nothing is written.
export function finishTask(repo, id) {
  const open = openTask(sessionTasks(repo, id));
  return open && open.met.length >= open.objectives.length ? open : null;
}

// The session's newest Task when it is finished and its result was not sent to a teammate
// yet, marked as sent. A session a teammate's message started sends that result to their
// thread once, when the owner's check finished the Task (conductor tellChecked). ended: the
// teammate's own message did the work and its reply carries it, so a Task whose work ended
// counts as told too and his check sends nothing more.
export function tellResult(repo, id, { ended = false } = {}) {
  const finished = task => task?.state === 'done' || ended && task?.state === 'approved' && task.met.length >= task.objectives.length;
  const last = sessionTasks(repo, id).at(-1);
  if (!finished(last) || last.resultTold) return null;
  return change(repo, id, rows => { const task = rows.at(-1); if (!finished(task) || task.resultTold) return null; task.resultTold = new Date().toISOString(); return task; });
}

// The session's approved Task whose work stopped before it was done, when its teammate was
// not told that yet, marked as told: however often the work fails or is stopped, they hear it
// once for a Task. Its result still follows when the work is done (tellResult).
export function tellStopped(repo, id) {
  const open = openTask(sessionTasks(repo, id));
  if (!open || open.stoppedTold) return null;
  return change(repo, id, rows => { const task = openTask(rows); if (!task || task.stoppedTold) return null; task.stoppedTold = new Date().toISOString(); return task; });
}

// The same at the end of a turn, where a Task that cannot be closed never fails the turn.
export function closeTask(repo, id) { try { return finishTask(repo, id); } catch { return null; } }

// What one turn is told about Tasks and may return. first: the turn that answers a
// message; work: an editing turn, which reports progress and proposes nothing.
// covered: the session has a Task the owner approved, so work inside its goal may go on.
// unattended: what started the turn when its Task waits for nobody (schedule or handoff), else false.
// mode: the mode the turn runs in, given for every session the owner's mode decides (not a
// teammate's question). One that approves Tasks (approvesTasks) is kept in approves: a Task of
// this turn waits for nobody, and the turn is told so as his own turn in that mode is, also when
// a schedule or a handoff started it.
// owner: the owner wrote this turn's message, so when it approves the Task that waits, in any
// words, the reply may say so (mayApprove).
// store: the session's artifact data (lib/artifacts.mjs), when its Task has artifacts, so the
// turn is told which it filled and which have their refresh script.
export function turnPlan(repo, id, { work = false, unattended = false, mode = null, owner = false } = {}) {
  const rows = sessionTasks(repo, id), open = openTask(rows), store = rows.some(row => taskArtifacts(row).length) ? readStore(repo, id) : null;
  if (work) return open ? { propose: false, progress: true, work: true, open, store } : null;
  const agreed = agreedTask(rows), waiting = waitingTask(rows), approves = approvesTasks(mode) ? mode : null, mayApprove = owner === true && Boolean(waiting) && !approves && !unattended;
  return { propose: true, progress: Boolean(agreed) || Boolean(approves), waiting, open: agreed, covered: Boolean(agreed), unattended, approves, mayApprove, store };
}
// store: the session's artifact data, so each artifact says whether it was filled and has its script.
const shown = (task, store = null) => ({ title: task.title, description: task.description, goal: task.goal, objectives: task.objectives.map((text, index) => `${index + 1}. ${text}`), priority: task.priority, severity: task.severity, state: task.state, revision: task.revision, subtasks: task.subtasks.map(({ text, state }) => ({ text, state })), objectivesMet: task.met,
  criteria: Array.isArray(task.criteria) ? task.criteria : [], estimateMinutes: readMinutes(task.estimateMinutes), ...(readMinutes(task.etaMinutes, { zero: true }) !== null ? { etaMinutes: task.etaMinutes } : {}), ...(taskArtifacts(task).length ? { artifacts: promptArtifacts(task, store) } : {}) });
const FIELDS = `a title (one line), a description of the work, the goal, the objectives that say when it is done (one line each), a priority (urgent, high, medium or low), a severity (critical, high, medium or low), the success criteria in criteria (1 to ${TASK_LIMITS.criteria} short statements, one line each, that can be checked to know the work is done), in estimateMinutes your estimate of the minutes the work takes from approval to done, and ${ARTIFACT_FIELD}`;
// What a turn is told when the Task it is given has artifacts.
const watched = task => taskArtifacts(task).length ? [ARTIFACT_RULES] : [];
const PROGRESS = 'Break the work into subtasks as you see fit and change them freely; they need no approval. Put the list as it stands in subtasks, each todo, doing or done, or leave subtasks empty to keep the list as it is. In objectivesMet give the numbers of the objectives that are met now. In objectivesEvidence give, for each objective you can show, its number and one short line of what shows where it stands (a command you ran and what it printed, a file, a number), or leave it empty. The owner reads them when he checks the work. In etaMinutes give the minutes of work you think are left until it is done, or null to keep the last estimate.';
// The rule as every vendor's model is told it. What ELU enforces is the gate in
// ProjectController.ask: an editing turn starts only for an approved Task.
// A mode that approves Tasks (plan.approves) is never told to wait or that the owner must
// approve: the Task is written, recorded as approved by the mode, and the work goes on.
export const MODE_NAMES = Object.freeze({ auto: 'Approve for me', full: 'Full access' });
// What a turn is told of a new goal of the owner's that no turn was told of yet (setGoal realign).
export const GOAL_NEW = 'The owner gave this session a new goal: the Task below has his new goal and objectives, and they replace the ones before. Align the work with them: keep what still fits, change course where the goal changed, add what is new, and go on. objectivesMet and objectivesEvidence count these objectives now.';
// What every turn is told about the end of the work and about a bare "continue".
export const WHEN_DONE = 'When the work is done, say what you did and what it showed, and end with outcome done: do not ask what to do next and do not offer choices. When the owner writes continue, or the like, they mean the next piece of the goal: find what is still open or comes next for it and do that. Do not answer that nothing is left to do; when every objective is met, say so once and name what you would do next for the goal.';
export function planPrompt(plan) {
  if (!plan) return [];
  if (plan.work) return [`${MODE_NAMES[plan.open.approvedBy] ? `This session's ${MODE_NAMES[plan.open.approvedBy]} approved the Task below` : 'The owner approved the Task below'}, and this turn does its work. Meet every objective. ${PROGRESS} The goal and the objectives are the owner's: if one has to change, stop, return outcome needs_input and say what should change. ${WHEN_DONE}`, ...(plan.open.realign === true ? [GOAL_NEW] : []), ...watched(plan.open), dataBlock('Approved Task', shown(plan.open, plan.store))];
  const by = MODE_NAMES[plan.approves], asks = 'When you must ask the owner something before you can write the Task, ask it and leave task empty; the Task comes with a later reply. A question, an explanation or a greeting gets a plain answer and an empty task list.';
  const parts = [by
    ? `Work with a Task. When the owner asks for a change to code or files, or for work that needs planning, read what you need, then put one Task in task with ${FIELDS}, and say in the summary what you found and what you are doing. This session runs with ${by}, which approves the Task: it is recorded as approved by ${by}, nobody has to approve it, and the work goes on at once. Never tell the owner that a Task waits for approval and never ask them to approve one. Work that changes a repository's files goes on in the editing turn ELU starts right after this reply: set intent to edit. Work that changes no repository file, such as running commands, reading logs or operating a tool, do now, in this turn, and report it in subtasks and objectivesMet. ${asks}`
    : `Plan first. When the owner asks for a change to code or files, or for work that needs planning, change nothing in this turn: read what you need, then put one Task in task with ${FIELDS}, and say in the summary what you found and how you would do it. ${plan.unattended === 'handoff' ? 'The owner chose to work on this handoff from a teammate: the Task is recorded as started by handoff and the work goes on.' : plan.unattended ? 'A schedule started this turn and nobody is there to approve: the Task is recorded as started by schedule and the work goes on.' : 'The owner approves or rejects the Task, with a key or by saying so in a message, and the work starts only after they approve.'} ${asks}`];
  if (plan.waiting && by) parts.push(`The Task below was written before this session had ${by} and still waits. It needs no approval now. Unless the owner's message puts it off or drops it, go on with it: return the whole Task again in task, revised when their message asks for changes, and it is recorded as approved by ${by}.`, ...watched(plan.waiting), dataBlock('Task waiting', shown(plan.waiting, plan.store)));
  else if (plan.waiting && plan.mayApprove) parts.push('The Task below waits for the owner\'s approval. A plain approval in their message counts, in any words (yes go ahead, sounds good, do it): then set approved to true and leave task empty; ELU records the approval and starts the work at once, so do not start it yourself. When their message approves it and also asks for a change, return the whole Task in task, revised, and set approved to true. When it only asks for changes, return the whole Task again in task, revised, and leave approved false. When it only asks about it, answer, leave task empty and leave approved false: the Task stays as it is.', ...watched(plan.waiting), dataBlock('Task waiting for approval', shown(plan.waiting, plan.store)));
  else if (plan.waiting) parts.push('The Task below waits for the owner\'s approval. When their message asks for changes to it, return the whole Task again in task, revised. When it only asks about it, answer and leave task empty: the Task stays as it is. Only the owner approves it, with a key or a message of their own; do not start its work.', ...watched(plan.waiting), dataBlock('Task waiting for approval', shown(plan.waiting, plan.store)));
  else if (plan.open) parts.push(`${MODE_NAMES[plan.open.approvedBy] ? `This session's ${MODE_NAMES[plan.open.approvedBy]} approved the Task below` : 'The owner approved the Task below'}. Work inside its goal needs no new Task: leave task empty. A new piece of work needs a Task of its own in task. To change the goal or an objective, or what the owner asks to see while the work goes on (artifacts), return the whole revised Task in task; ${by ? `it is recorded as approved by ${by} again` : 'it needs the owner\'s approval again'}. ${PROGRESS}`, ...(plan.open.realign === true ? [GOAL_NEW] : []), ...watched(plan.open), dataBlock('Approved Task', shown(plan.open, plan.store)));
  // A turn that may do work itself, or goes on inside an approved Task, is told how the work ends.
  if (by || plan.open) parts.push(WHEN_DONE);
  return parts;
}
export const NEEDS_TASK = `A request that changes files needs a Task first. Change nothing, set intent to edit, and put one Task in task with ${FIELDS}.`;
const NO_TASK = 'No Task was read from this reply, so nothing was changed. Send your request again.';
const UNREAD_TASK = 'The Task did not change: ELU could not read the revised Task in this reply.';
const STILL_WAITS = 'The Task still waits for your approval, so nothing was changed.';
const asAnswer = (response, line) => { response.intent = 'answer'; delete response.repository; if (line) response.summary = `${response.summary}\n\n${line}`; };
// The Task ELU writes itself, from the owner's request as he wrote it, when a mode that approves
// Tasks got a reply that starts an edit with no Task it could read, twice. null when the
// request does not make one. His request is its description and its goal, whole (owner); the
// title is its first words.
function requestTask(message) {
  const text = String(message ?? '').replace(new RegExp(CONTROL.source, 'g'), ' ').trim(), line = text.replace(/\s+/g, ' ');
  const cut = (value, max) => value.length > max ? `${value.slice(0, max - 1).trimEnd()}…` : value;
  try { return checkProposal({ title: cut(line, TASK_LIMITS.title), description: text, goal: line, objectives: ['The request is done as the owner wrote it'], priority: 'medium', severity: 'medium', criteria: [], estimateMinutes: null }, { owner: true }); }
  catch { return null; }
}
// What a first turn's reply does to the session's Tasks. Returns held when the reply
// must not start an edit: a Task now waits for the owner, or none was read. The reply is
// then kept as an answer, so the session rests where an answer leaves it. Returns approved
// when the owner's message approved the Task that waited, in words of his own, and the reply
// said so: the caller starts its work as after y (ProjectController.ask).
// In a mode that approves Tasks (plan.approves) nothing is held: the Task of this reply is
// recorded as approved by the mode, one that waited is approved by it, and a reply that starts
// an edit with no Task gets one written from the request.
// message: the owner's request. by: who answered, lead or @name. bot: the working bot that would make the edit.
export function settleReply(repo, task, response, { plan, message, by = 'lead', bot = null } = {}) {
  const reply = response.plan ?? null; delete response.plan;
  // A revised Task the reply holds that could not be read changes nothing, and the reply says so.
  if (reply?.unread && response.outcome === 'done') response.summary = `${String(response.summary ?? '').trim()}\n\n${UNREAD_TASK}`.trim();
  const edit = response.intent === 'edit' && response.outcome === 'done', startedBy = plan.unattended === 'handoff' ? 'handoff' : plan.unattended ? 'schedule' : 'owner';
  // A reply that asks the owner something first proposes nothing yet: its Task comes with the answer.
  const proposal = response.outcome === 'done' ? reply?.proposal ?? null : null;
  // Every reply reports against the Task the turn was given (knownTask): what it marks for a goal the owner has since changed is left out.
  const report = () => { reportProgress(repo, task.id, { ...reply, known: knownTask(plan) }); };
  const begin = { intent: response.intent, repository: response.repository ?? null, bot, request: message, started: false };
  if (plan.mayApprove && reply?.approved && response.outcome === 'done' && waitingTask(sessionTasks(repo, task.id))) {
    report();
    if (proposal) proposeTask(repo, task.id, proposal, { by, edit: begin });
    approveTask(repo, task.id);
    if (edit) asAnswer(response);
    return 'approved';
  }
  if (proposal) {
    // The mode approves it, whoever started the turn: what the same reply reports is this Task's progress.
    if (plan.approves) { proposeTask(repo, task.id, proposal, { by, approvedBy: plan.approves, startedBy }); report(); return null; }
    if (plan.unattended) { report(); proposeTask(repo, task.id, proposal, { by, startedBy }); return null; }
    report();
    proposeTask(repo, task.id, proposal, { by, edit: begin });
    if (edit) asAnswer(response);
    return 'held';
  }
  report();
  if (!edit) return null;
  if (plan.waiting && plan.approves) { try { approveTask(repo, task.id, { by: plan.approves }); return null; } catch { /* It was answered since: the request makes its own below. */ } }
  else if (plan.waiting) { asAnswer(response, STILL_WAITS); return 'held'; }
  if (plan.covered) { reopenTask(repo, task.id); return null; }
  const own = plan.approves ? requestTask(message) : null;
  if (own) { proposeTask(repo, task.id, own, { by, approvedBy: plan.approves, startedBy }); return null; }
  asAnswer(response, NO_TASK); return 'held';
}
// The model's own to-do list as its vendor prints it while the turn runs. liveTodos() returns a
// reader: it takes a line and returns the subtasks the list now reads as, or null when the line
// changes nothing. A helper's list (parent_tool_use_id) is not the Task's.
// Claude Code (seen in 2.1.321 and 2.1.322) keeps the list with its Task tools, one step at a
// time. The call names no step number; the result line does, in tool_use_result, the tool's own
// answer: TaskCreate { task: { id, subject } }, TaskUpdate { success, taskId, statusChange },
// TaskList { tasks: [{ id, subject, status }] }, TaskGet { task }. So a step shows once Claude
// Code says it made or changed it, and a call it refused changes nothing. An older Claude Code
// sends the whole list in a TodoWrite call. Its system lines task_started, task_updated,
// task_notification and background_tasks_changed are about commands in the background, not steps.
// Codex prints a todo_list item, which marks a step done or not: its first open step shows as
// the one in hand. An ACP vendor (Antigravity, Grok Build) sends a plan update.
// seed: the steps an earlier turn of the same Claude Code session left (kept()), since Claude
// Code keeps its list with the session and a later turn changes a step by its number alone.
const TODO_STATES = { pending: 'todo', in_progress: 'doing', completed: 'done' };
const TASK_TOOLS = ['TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet'];
const resultText = content => typeof content === 'string' ? content : Array.isArray(content) ? content.map(part => typeof part?.text === 'string' ? part.text : '').join('\n') : '';
export function liveTodos(seed = null) {
  const steps = (Array.isArray(seed) ? seed : []).filter(step => typeof step?.id === 'string' && typeof step.text === 'string' && STEPS.includes(step.state)).map(({ id, text, state }) => ({ id, text, state }));
  const calls = new Map(), number = step => Number(step.id) || 0;
  const put = (id, text, state) => {
    const found = steps.find(step => step.id === id);
    if (found) { const was = `${found.state} ${found.text}`; if (typeof text === 'string' && text.trim()) found.text = text; if (state) found.state = state; return was !== `${found.state} ${found.text}`; }
    if (typeof text !== 'string' || !text.trim()) return false;
    const step = { id, text, state: state ?? 'todo' }, after = steps.findIndex(row => number(row) > number(step));
    steps.splice(after < 0 ? steps.length : after, 0, step); return true;
  };
  // What Claude Code answered a Task tool call with. Returns whether the list changed.
  const answered = ({ name, input }, said, text) => {
    if (name === 'TaskCreate') return put(String(said.task?.id ?? /Task #(\d+)/.exec(text)?.[1] ?? Math.max(0, ...steps.map(number)) + 1), said.task?.subject ?? input.subject, 'todo');
    if (name === 'TaskUpdate') {
      if (input.taskId == null || said.success === false || said.success === undefined && /not found/i.test(text)) return false;
      const id = String(input.taskId), to = said.statusChange?.to ?? input.status;
      if (to === 'deleted') { const at = steps.findIndex(step => step.id === id); if (at >= 0) steps.splice(at, 1); return at >= 0; }
      return put(id, input.subject, TODO_STATES[to]);
    }
    const listed = name === 'TaskList' ? Array.isArray(said.tasks) ? said.tasks : [...text.matchAll(/^#(\d+) \[(pending|in_progress|completed)\] (.+)$/gm)].map(([, id, status, subject]) => ({ id, status, subject })) : said.task ? [said.task] : [];
    let changed = false;
    for (const row of listed) if (row?.id != null && put(String(row.id), row.subject, TODO_STATES[row.status])) changed = true;
    // An open step the whole list no longer names is gone; a finished one may only have been cleared.
    if (name === 'TaskList' && (Array.isArray(said.tasks) || listed.length)) for (let at = steps.length - 1; at >= 0; at--) if (steps[at].state !== 'done' && !listed.some(row => String(row?.id) === steps[at].id)) { steps.splice(at, 1); changed = true; }
    return changed;
  };
  // A Task shows so many subtasks: past that the oldest finished steps are left out first.
  const shown = () => { let extra = steps.length - TASK_LIMITS.subtasks; return extra > 0 ? steps.filter(step => !(extra > 0 && step.state === 'done' && extra--)) : steps; };
  const read = row => {
    let list = null;
    const parts = !row?.parent_tool_use_id && Array.isArray(row?.message?.content) ? row.message.content : [];
    if (row?.type === 'assistant') for (const part of parts) {
      if (part?.type !== 'tool_use') continue;
      const input = isObject(part.input) ? part.input : {};
      if (part.name === 'TodoWrite' && Array.isArray(input.todos)) list = input.todos.map(todo => ({ text: todo?.content, state: TODO_STATES[todo?.status] ?? 'todo' }));
      else if (TASK_TOOLS.includes(part.name) && typeof part.id === 'string') calls.set(part.id, { name: part.name, input });
    } else if (row?.type === 'user') {
      const results = parts.filter(part => part?.type === 'tool_result');
      for (const part of results) {
        const call = calls.get(part.tool_use_id); if (!call) continue;
        calls.delete(part.tool_use_id);
        // tool_use_result is the answer of the one call this line carries.
        if (part.is_error !== true && answered(call, results.length === 1 && isObject(row.tool_use_result) ? row.tool_use_result : {}, resultText(part.content))) list = shown();
      }
    } else if (/^item\.(started|updated|completed)$/.test(row?.type ?? '') && row.item?.type === 'todo_list' && Array.isArray(row.item.items)) {
      const open = row.item.items.findIndex(item => item?.completed !== true);
      list = row.item.items.map((item, index) => ({ text: item?.text, state: item?.completed === true ? 'done' : index === open ? 'doing' : 'todo' }));
    } else if (row?.method === 'session/update' && row.params?.update?.sessionUpdate === 'plan' && Array.isArray(row.params.update.entries)) {
      list = row.params.update.entries.map(entry => ({ text: entry?.content, state: TODO_STATES[entry?.status] ?? 'todo' }));
    }
    const subtasks = list ? readSubtasks(list) : [];
    return subtasks.length ? subtasks : null;
  };
  // The steps as Claude Code numbers them, for the next turn of this session.
  read.kept = () => steps.map(({ id, text, state }) => ({ id, text, state }));
  return read;
}
// A headless run that prints its answer only when it ends (Antigravity and Grok Build outside
// ACP) has no list to read while it works. Told to keep the list in a file, it writes one:
// a JSON list of { text, state }. fileTodos(file) returns a reader that gives the subtasks the
// file now reads as, or null when it reads as before or does not read; a file half written
// reads on the next look.
const TODO_FILE_BYTES = 1 << 20;
export function fileTodos(file) {
  let last = null;
  return () => {
    let text;
    try { const stat = fs.lstatSync(file); if (!stat.isFile() || stat.size > TODO_FILE_BYTES) return null; text = fs.readFileSync(file, 'utf8'); } catch { return null; }
    if (text === last) return null;
    let list; try { list = JSON.parse(text); } catch { return null; }
    last = text;
    const rows = Array.isArray(list) ? list : Array.isArray(list?.subtasks) ? list.subtasks : [];
    const subtasks = readSubtasks(rows.map(row => ({ text: row?.text, state: TODO_STATES[row?.state] ?? row?.state })));
    return subtasks.length ? subtasks : null;
  };
}
// What an editing turn's reply reports. Returns the reply without the Task fields.
// plan: what the turn was given (turnPlan work), so its report is read against that Task (knownTask).
export function settleWork(repo, id, result, plan = null) {
  const reply = result?.plan ?? null;
  if (result) delete result.plan;
  try { reportProgress(repo, id, { ...reply, known: knownTask(plan) }); } catch { /* A report that cannot be kept never fails the work. */ }
  return result;
}
// The owner's own plain yes, typed instead of the key: a few words that all say go, such as
// yes, ok, I approve, go ahead, yes go ahead, do it, sounds good, approve it, continue. Anything else
// he types goes to the model, which is told that an approval in any words counts (planPrompt).
const YES = new Set(['y', 'yes', 'yep', 'yeah', 'yup', 'ok', 'okay', 'sure', 'approve', 'approved', 'accept', 'accepted', 'agreed', 'confirm', 'confirmed', 'go', 'proceed', 'continue', 'start', 'begin', 'ship', 'do', 'run', 'lgtm', 'good', 'great', 'perfect', 'fine']);
const WITH_YES = new Set(['i', 'it', 'this', 'that', 'the', 'task', 'plan', 'ahead', 'on', 'for', 'please', 'now', 'then', 'and', 'with', 'sounds', 'looks', 'all', 'thanks', 'thank', 'you', 'lets', 'just', 'so', 'well', 'right', 'is', 'its']);
export const saysYes = text => {
  const typed = String(text ?? '').trim();
  if (!typed || typed.includes('?') || !/^[\x20-\x7e’]*$/.test(typed)) return false;
  const words = typed.toLowerCase().replace(/[’']/g, '').replace(/[^a-z]+/g, ' ').replace(/ to me\b/, '').trim().split(' ').filter(Boolean);
  return words.length > 0 && words.length <= 8 && words.some(word => YES.has(word)) && words.every(word => YES.has(word) || WITH_YES.has(word));
};
