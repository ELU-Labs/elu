import { relativeTime, remote, peerName, threadWho, fitWords } from './terminal-visuals.mjs';
import { ownerName, pausable, runSchedule, untilText } from './schedules.mjs';
import { botWork, getBot } from './bots.mjs';
import { requestGoal, requestTitle, sessionGoal, taskTitle } from './state.mjs';
import { fromTeammate, lookMine } from './modes.mjs';
import { HOME_QUESTION } from './util.mjs';
import { budgetBlocks, stopLine } from './stop-line.mjs';
import { restartsOnOther, waitsForReset } from './claude-switch.mjs';
import { span, waitMark, waitOf, waitShort } from './waiting.mjs';
import { committedLine, finished, stateText, toldState } from './task-head.mjs';
import { heldBySession, lastActivity, rowSince } from './kanban.mjs';
import { startsAt, asksYes } from './workspace.mjs';
import { leastCost, moneyText, runSpends } from './agent-spend.mjs';
import { columns, cut, head, padEnd, padStart } from './width.mjs';
import { jobsLine, jobsShown } from './jobs.mjs';
import { STOPPED_LINE } from './elu-sent.mjs';
import { scopeBoard } from './project-scope.mjs';

// One row per agent run, waiting question, queued request, or recent result, of the active
// project (only, lib/project-scope.mjs), or across every project with All projects. Rows
// needing the owner come first, then live work, then the queue.
const FINISHED = ['answered', 'ready', 'unverified', 'blocked', 'stopped'];
const DAY = 24 * 60 * 60 * 1000;
const time = value => { const parsed = Date.parse(value); return Number.isFinite(parsed) ? parsed : 0; };
// How long a turn has worked, in the six columns the list gives it: 4m05, 5h12m, 2d03h, 55d.
const clock = ms => {
  const seconds = Math.max(0, Math.floor(ms / 1000)), hours = Math.floor(seconds / 3600), days = Math.floor(hours / 24), two = value => String(value).padStart(2, '0');
  return seconds < 3600 ? `${Math.floor(seconds / 60)}m${two(seconds % 60)}` : hours < 24 ? `${hours}h${two(Math.floor(seconds % 3600 / 60))}m` : days < 10 ? `${days}d${two(hours % 24)}h` : `${days}d`;
};
const firstLine = value => String(value ?? '').split('\n').find(line => line.trim())?.trim() ?? '';
// A row's time as text, from where it counts (rowSince, lib/kanban.mjs): a turn that works
// counts up, anything else says how long ago. For a session here and for one on another
// computer of the owner's.
export const rowTime = (since, now = Date.now()) => since.run ? clock(now - time(since.at)) : relativeTime(since.at, now);
// What a session's runs cost, each run's own cost once (runSpends), as text: $1.20, ≥$1.20 when
// a run reported none or may have cost more (atLeast), or -. A run ELU stopped at a limit with
// no cost reported counts what it had spent then, at least (leastCost), as /budget counts it. It
// is worked out when it is read, not for every session each time the list is built: a run
// recorded before 0.1.20 is read from its log for it.
const cost = task => ({
  toString() {
    const spends = runSpends(task), known = spends.map((spend, index) => leastCost(spend, task.runs[index])).filter(Number.isFinite);
    return known.length ? moneyText(known.reduce((sum, value) => sum + value, 0), spends.some(spend => !Number.isFinite(spend?.costUsd) || spend.atLeast)) : '-';
  },
  toJSON() { return this.toString(); },
});
// The newest thing a session did: its latest activity row that carries a step.
function latestStep(project, id) {
  for (let index = project.activity.length - 1; index >= 0; index--) {
    const row = project.activity[index];
    if (typeof row.step === 'string' && String(row.taskId) === String(id)) return firstLine(row.step);
  }
  return '';
}
function working(task) {
  if (task.state === 'preparing') return { agent: 'lead', label: 'preparing' };
  if (!task.activeRole) return { agent: 'checks', label: 'checks' };
  if (task.activeRole === 'lead') return { agent: 'lead', label: task.kind === 'conversation' ? 'answering' : 'editing' };
  // getBot is read only while a bot is at work, so a bot that oversees reads "overseeing".
  return botWork(task, { find: getBot }) ?? { agent: task.activeRole, label: 'reviewing' };
}
// goesOn: its message waits in the queue to go on by itself: for a Claude account to reset
// (waitsForReset), or at once on its other model of Auto model (other, restartsOnOther).
function outcome(task, { goesOn = false, other = false } = {}) {
  const checks = task.evidence?.results, passed = checks?.filter(row => ['passed', 'noted'].includes(row.status)).length;
  if (task.state === 'ready') return `checks ${checks ? `${passed}/${checks.length}` : '-'} · review ${task.reviewStatus ?? '-'}`;
  // A session that committed all of its own work has finished: its answer, or where the work is.
  if (task.state === 'unverified') return stopLine(task)?.text ?? (finished(task) ? firstLine((task.reply ?? task.result)?.summary) || committedLine(task) : 'edits not verified · /publish runs the checks first');
  if (task.state === 'answered') return firstLine((task.reply ?? task.result)?.summary) || firstLine(sessionGoal(task));
  // A session that stopped says why and the one thing to do, as its chat does.
  return stopLine(task, { goesOn, other })?.text ?? (firstLine(task.error?.message) || firstLine(sessionGoal(task)));
}
// Peer work that needs the owner sits with the questions in group 0. An incoming message
// (question, review or task) waits in the peer daemon's files and arrives through
// peerItems(); an older one may still be a saved request (state waiting, with an origin).
// Held replies and agent drafts live only with the daemon.
// Asks and reviews from a teammate; a handoff becomes a session of its own.
export const peerQuestion = origin => ['ask', 'review'].includes(origin?.kind);
const ORIGIN = { ask: ['ASK', 'Question'], review: ['REVIEW', 'Review their diff'], handoff: ['TASK', 'Task'] };
function incoming(project, request, item, now, called = peerName) {
  const who = called(request.origin.name, request.origin.peer), [label, lead] = ORIGIN[request.origin.kind] ?? ORIGIN.ask;
  // One that waits for the owner's y to run in his home folder says so.
  const text = request.reason === HOME_QUESTION ? HOME_QUESTION : request.origin.kind === 'review' ? '' : remote(request.context ?? item?.text, 400, { trusted: item?.trusted === true });
  return { kind: 'request', root: project.root, project: project.name, id: '', request, item, agent: who, label: `${label} ${who}`, group: 0, order: time(request.createdAt), now: text ? `${lead} · ${text}` : lead, text: text || lead, time: relativeTime(request.createdAt, now), cost: '-' };
}
// called: the @name a peer shows under (name, key), as boardRows has it.
function peerRow(item, online, now, called = peerName) {
  const who = item?.team && !item.peer ? threadWho(item) : called(item?.name, item?.peer), text = remote(item.text, 400, { trusted: item.trusted === true }), at = time(item.at);
  const base = { kind: 'peer', item, root: typeof item.root === 'string' ? item.root : '', project: remote(item.project, 40) || '-', id: '', agent: who, cost: '-', time: relativeTime(item.at, now) };
  if (item.kind === 'incoming') { const [label, lead] = ORIGIN[item.request ?? item.origin?.kind] ?? ORIGIN.ask; return { ...base, label: `${label} ${who}`, group: 0, order: at, now: text ? `${lead} · ${text}` : lead, text: text || lead }; }
  // A teammate's standup (lib/peer/standup.mjs) that waits for the owner: y asks his sessions, n declines.
  if (item.kind === 'standup') return { ...base, label: `STANDUP ${who}`, group: 0, order: at, now: `${who} ${text} · ${item.sessions} ${item.sessions === 1 ? 'session' : 'sessions'}`, text: `${who} ${text}` };
  if (item.kind === 'held') return { ...base, label: `${item.result ? 'RESULT' : 'REPLY'} ${who}`, group: 0, order: at, now: `${item.result ? 'Result' : 'Reply'} ready to send · ${text}`, text };
  if (item.kind === 'draft') return { ...base, label: `SEND ${who}?`, group: 0, order: at, now: `Your model wants to ask · ${text}`, text };
  if (item.kind === 'asked') return { ...base, label: 'asked', group: 2, order: 3e13 + at, now: item.team || online.has(item.peer) ? text : `${who} offline · will retry` };
  // An answer or a result the chat already went on with is in that session; its thread stays in Chats.
  if (item.kind === 'answer' && item.continued === true) return null;
  // A message of mine that failed on the teammate's computer says failed, with the reason that computer sent (lib/peer/failure.mjs); rejected is the owner there declining it.
  const ended = item.kind === 'rejected' && item.state === 'failed' ? 'failed' : item.kind;
  if (['answer', 'expired', 'rejected'].includes(item.kind) && now - at < DAY) return { ...base, label: ended, group: 3, order: -at, now: item.kind === 'answer' ? `${item.result ? 'Result' : 'Answer'} · ${text}` : text || `Ask ${ended}`, text: text || `Ask ${ended}` };
  return null;
}
export const peerDecision = row => row && (row.kind === 'peer' ? ['incoming', 'held', 'draft', 'standup'].includes(row.item.kind) : row.kind === 'request' && Boolean(row.request.origin) && row.request.state === 'waiting');
// An incoming message from a teammate: y accepts it, n declines.
export const peerIncoming = row => peerDecision(row) && (row.kind === 'request' || ['incoming', 'standup'].includes(row.item.kind));
// A live approval the lead waits on: its summary reads "Run: npm install".
// The row says "wants to run: npm install", and "wants to save the refresh script of …"; the
// bot that oversees asks with Send, Answer, Start, Add and Remove (lib/orchestrator-actions.mjs).
const wants = summary => String(summary ?? '').replace(/^(Run|Edit|Open|Search|Use|Save|Send|Answer|Start|Add|Remove)\b/, verb => verb.toLowerCase());
function approvalRow(approval, projects, now) {
  const root = typeof approval.root === 'string' ? approval.root : '', name = projects.find(project => project.root === root)?.name ?? (root ? root.split('/').filter(Boolean).at(-1) : null) ?? '-';
  const text = wants(approval.summary) || 'use a tool';
  return { kind: 'approval', root, project: name, id: approval.taskId ?? '', approval, agent: approval.role ?? 'lead', label: 'WANTS', group: 0, order: time(approval.at), now: text, text, time: relativeTime(approval.at, now), cost: '-' };
}
// A session started from here on another computer of the owner's (lib/peer/remote.mjs),
// as this machine last heard it. It is listed as a session is, and says where it runs:
// machine is that computer's name. Its approvals and its Task wait under Needs you here
// as they do there.
const LIVE = ['starting', 'preparing', 'running'];
export function remoteRow(view, machine, now = Date.now()) {
  const last = time(view.lastAt ?? view.createdAt), approval = view.approvals?.[0] ?? null, live = LIVE.includes(view.state);
  // The row counts from where that computer's own row counts (rowSince), which it sends with
  // its list and with the session's state, when that is for the state shown here. One on an
  // earlier version sends none: a turn that works then counts from the start of its run when
  // this machine follows it, and from when the session was made when it does not.
  const told = view.since && time(view.since.at) && (view.state === 'starting' || Boolean(view.since.run) === live) ? view.since : null;
  // One kept here until that computer connects (unsent) has no run: it counts from when it was written.
  const since = rowTime(told ?? (live && !view.unsent ? { run: true, at: (view.runs ?? []).findLast(run => !run.at && time(run.startedAt))?.startedAt ?? view.createdAt } : { at: new Date(last).toISOString() }), now);
  const base = { kind: 'remote', root: `remote:${view.machine}`, project: '-', id: view.id, remote: view, machine, agent: 'lead', cost: '-' };
  // Archived there: grouped as an archived session here is. Sessions lists none of another
  // computer's archived sessions: each computer's /archived lists its own (lib/terminal-remote.mjs).
  if (view.archived === true) return { ...base, label: 'archived', archived: true, group: 5, order: -last, now: view.error || view.title, time: since };
  if (approval) { const text = wants(approval.summary) || 'use a tool'; return { ...base, agent: !approval.role || approval.role === 'lead' ? 'lead' : approval.role.startsWith('bot:') ? `@${approval.role.slice(4)}` : approval.role, label: 'WANTS', approval, group: 0, order: time(approval.at), now: text, text, time: rowTime({ at: approval.at }, now) }; }
  if (view.plan?.state === 'proposed' && !live) return { ...base, label: 'TASK', group: 0, order: last, now: `Task to approve: ${view.plan.title}`, time: since };
  if (view.state === 'needs_input') return { ...base, label: 'WAITING YOU', group: 0, order: last, now: firstLine(view.question) || view.title, time: since };
  if (live) return { ...base, label: view.state === 'starting' ? 'starting' : 'working', group: 1, order: time(view.createdAt), now: firstLine(view.steps?.at(-1)?.text) || view.title, time: since };
  // Its turn ended and its long jobs still run there (lib/jobs.mjs): it is at work, as its row there says.
  if (jobsLine(view.jobs, now)) return { ...base, agent: '-', label: view.jobs.length === 1 ? '1 job running' : `${view.jobs.length} jobs running`, jobs: view.jobs.length, group: 1, order: time(view.createdAt), now: jobsLine(view.jobs, now), time: since };
  // ELU stopped starting it there by itself (lib/keep-going.mjs): it waits for him, and says why.
  if (view.kept === true) return { ...base, label: 'WAITING YOU', kept: true, group: 0, order: last, now: STOPPED_LINE, time: since };
  return { ...base, label: toldState(view), group: 3, order: -last, now: view.error || view.title, time: since };
}
// Finished work stays listed for `recent` ms (a day by default); peer threads for a day.
// approvals: pendingApprovals() rows, each waiting for y or n.
// archived: also list the sessions the owner archived, last, under their own heading.
// remote: remoteRow() rows, for sessions on the owner's other computers.
// called: the @name a peer shows under (name, key): the app's, which names another computer of the owner's as Sessions does.
// only: the active project's scope (projectScope): its own sessions, approvals, schedules and
// teammates' messages, and none of another project's. remote rows come for it already.
export function boardRows(projects, now = Date.now(), { items = [], online = new Set(), recent: window = DAY, schedules = [], approvals = [], archived = false, timed = {}, remote = [], called = peerName, only = null } = {}) {
  if (only) ({ projects, items, approvals, schedules } = scopeBoard(only, { projects, items, approvals, schedules }));
  // Finished ones stay as long as finished sessions here do.
  const rows = [...remote.filter(row => row?.kind === 'remote' && (row.group !== 3 || now + row.order < window))], matched = new Set();
  items = Array.isArray(items) ? items.filter(item => item && typeof item === 'object' && typeof item.id === 'string') : [];
  // A lead that waits for an allow or deny is not working. Its session's own row moves to
  // Needs you and says what it wants: the session is listed once, with no spinner, and
  // keeps its place under the cursor. An approval with no session row gets a row of its own.
  const pending = (Array.isArray(approvals) ? approvals : []).filter(approval => approval && typeof approval.id === 'string'), held = new Set(), mine = lookMine();
  for (const project of projects) {
    if (project.unavailable) continue;
    // A blocked or saved message to a session shows on that session's row, newest first: the
    // session is listed once. One the session's row does not show keeps a row of its own.
    const waitingFor = heldBySession(project.queue), folded = new Set();
    for (const task of project.tasks ?? []) {
      // A teammate's question is answered in its Chats thread, not as a session.
      if (peerQuestion(task.origin)) continue;
      // onSchedule: the schedule this session is a run of (runSchedule): its row has the
      // schedule's mark in front of its name, and its session a Schedule tab.
      const job = runSchedule(project.root, task, schedules), timedBy = job ? { onSchedule: job } : {};
      if (project.closed?.includes(task.id)) {
        // One the owner checked Done is in Done, not archived: listed nowhere here, as before.
        if (!archived || !(project.archived ?? project.closed).includes(task.id)) continue;
        const at = lastActivity(task);
        rows.push({ kind: 'task', root: project.root, project: project.name, id: task.id, task, cost: cost(task), ...timedBy, agent: '-', label: 'archived', archived: true, group: 5, order: -at, now: outcome(task), time: relativeTime(new Date(at).toISOString(), now) });
        continue;
      }
      // timed: the bots of this session that run on a schedule (botSchedulesShown), when it has any.
      const base = { kind: 'task', root: project.root, project: project.name, id: task.id, task, cost: cost(task), ...timedBy, ...(fromTeammate(task.origin, mine) ? { agent: called(task.origin.name, task.origin.peer ?? task.origin.machine) } : {}), ...(timed[project.root]?.[task.id] ? { timed: timed[project.root][task.id] } : {}) };
      // A standup it answered (lib/standup.mjs) leaves it where it was.
      const last = lastActivity(task);
      const asked = ['running', 'preparing'].includes(task.state) ? pending.filter(approval => String(approval.taskId) === String(task.id) && (!approval.root || approval.root === project.root)) : [];
      const waits = waitingFor.get(String(task.id)) ?? [], [request] = waits;
      for (const value of waits) folded.add(value.id);
      // The row's time, as this computer's list tells it to the owner's other computers.
      const age = rowTime(rowSince(task, { approval: asked[0], request }), now);
      if (asked.length) {
        for (const approval of asked) held.add(approval.id);
        const [approval] = asked, text = wants(approval.summary) || 'use a tool';
        // The age is how long the approval has waited, not how long the session has run.
        rows.push({ ...base, agent: approval.role ?? 'lead', label: 'WANTS', approval, group: 0, order: time(approval.at), now: text, text, time: age });
      } else if (['running', 'preparing'].includes(task.state)) {
        const since = time(task.activeSince) || time(task.createdAt);
        rows.push({ ...working(task), ...base, group: 1, order: since, now: latestStep(project, task.id) || firstLine(sessionGoal(task)), time: age });
      } else if (request) {
        // A message of yours that did not run waits for you, like a question.
        const text = request.state === 'blocked' ? `${firstLine(requestGoal(request))} — ${firstLine(request.reason)}` : firstLine(requestGoal(request));
        rows.push({ agent: request.origin ? called(request.origin.name, request.origin.peer) : '-', ...base, request, requests: waits, label: request.state === 'blocked' ? 'blocked' : 'saved', group: 0, order: time(request.createdAt), now: text, text, time: age });
      } else if (task.plan?.state === 'proposed') {
        // A Task that waits for the owner's yes (lib/plan.mjs) needs them like a question does.
        rows.push({ agent: 'lead', ...base, label: 'TASK', group: 0, order: last, now: `Task to approve: ${task.plan.title}`, time: age });
      } else if (task.state === 'needs_input') {
        const response = task.reply?.outcome === 'needs_input' ? task.reply : task.result;
        rows.push({ agent: 'lead', ...base, label: 'WAITING YOU', group: 0, order: last, now: firstLine(response?.question) || firstLine(sessionGoal(task)), time: age });
      } else if (jobsLine(task.jobs, now)) {
        // Its turn ended and its long jobs still run (lib/jobs.mjs): it is working, not idle and not waiting for him.
        // One that ended and waits a moment to be told is still the session's work.
        const running = jobsShown(task.jobs), ran = running[0]?.state === 'running' ? 'running' : 'ended';
        rows.push({ agent: '-', ...base, label: running.length === 1 ? `1 job ${ran}` : `${running.length} jobs ${ran}`, jobs: running.length, group: 1, order: Math.min(...running.map(job => time(job.startedAt) || now)), now: jobsLine(task.jobs, now), time: age });
      } else if (task.keepStopped) {
        // ELU stopped starting it by itself (lib/keep-going.mjs): it waits for him, and says why.
        rows.push({ agent: 'lead', ...base, label: 'WAITING YOU', kept: true, group: 0, order: last, now: task.keepStopped.text, time: age });
      } else if (FINISHED.includes(task.state) && now - last < window) {
        // One whose message waits in the queue for a Claude account to reset is waiting, not failed.
        // So is one of Auto model's whose message starts again at once on its other model (other).
        const other = restartsOnOther(task, project.queue), waiting = waitsForReset(task, project.queue) || other;
        rows.push({ agent: '-', ...base, label: waiting ? 'waiting' : task.state, group: 3, order: -last, now: outcome(task, { goesOn: waiting, other }), time: age, ...(waiting ? { waiting: true } : {}), ...(other ? { other: true } : {}) });
      }
    }
    for (const request of project.queue ?? []) {
      if (!['queued', 'starting', 'blocked', 'waiting'].includes(request.state) || folded.has(request.id)) continue;
      if (request.origin) { matched.add(request.id); if (request.state === 'waiting') { rows.push(incoming(project, request, items.find(item => item.requestId === request.id), now, called)); continue; } if (peerQuestion(request.origin)) continue; }
      const delay = time(startsAt(request)) - now;
      const label = request.state === 'queued' ? delay > 0 ? `retry ${span(delay)}` : 'queued' : request.state === 'waiting' ? 'saved' : request.state;
      // A schedule's run that waits to start shows the name it takes (lib/schedules.mjs), as its session will.
      const text = request.state === 'blocked' ? `${firstLine(requestGoal(request))} — ${firstLine(request.reason)}` : requestTitle(request);
      // A blocked or saved request waits for the owner, like a question.
      const owner = ['blocked', 'waiting'].includes(request.state), job = request.scheduleId ? schedules.find(row => row.id === request.scheduleId) : null;
      rows.push({ kind: 'request', root: project.root, project: project.name, id: request.continuationTaskId ?? '', request, ...(job ? { onSchedule: job } : {}), agent: request.origin ? called(request.origin.name, request.origin.peer) : '-', label, group: owner ? 0 : 2, order: owner ? time(request.createdAt) : (request.priority ?? 1) * 1e13 + time(request.queuedAt ?? request.createdAt), now: text, time: relativeTime(request.queuedAt ?? request.createdAt, now), cost: '-' });
    }
  }
  for (const approval of pending) if (!held.has(approval.id)) rows.push(approvalRow(approval, projects, now));
  for (const item of items) if (!(item.kind === 'incoming' && matched.has(item.requestId))) { const row = peerRow(item, online, now, called); if (row) rows.push(row); }
  const recent = rows.filter(row => row.group === 3).sort((a, b) => a.order - b.order).slice(0, 30);
  const listed = [...rows.filter(row => row.group !== 3), ...recent];
  // A schedule is listed by its run, where any session is, with the schedule's mark in front
  // of its name: each new run archives the one before, so that is one row. A schedule with no
  // run in the list (one that has not run yet, or whose run was archived, cleaned up or is
  // older than the list keeps) is one row of its own under Queued, by the name its next run
  // takes, with when that runs. Paused, it waits for nothing: it is under Recent, at its last
  // run (or when it was made), and says paused. A one-time schedule that ran and whose run is
  // gone has nothing more to do, and is not listed.
  const shown = new Set(listed.filter(row => row.onSchedule && !row.archived).map(row => row.onSchedule.id));
  for (const schedule of schedules) {
    const done = !schedule.enabled && !schedule.nextRunAt && schedule.when.kind === 'once' && (schedule.runs > 0 || Boolean(schedule.lastRunAt));
    if (shown.has(schedule.id) || done) continue;
    const own = projects.find(project => project.root === schedule.root), name = own?.name ?? schedule.project ?? '-';
    const runs = (own?.tasks ?? []).filter(task => runSchedule(schedule.root, task, [schedule]));
    const next = schedule.enabled ? time(schedule.nextRunAt) : 0, title = ownerName(runs.at(-1)) ?? firstLine(schedule.goal);
    listed.push({ kind: 'schedule', root: schedule.root, project: name, id: '', schedule, onSchedule: schedule, agent: 'lead', label: schedule.when.label, group: schedule.enabled ? 2 : 3, order: schedule.enabled ? 4e13 + next : -time(schedule.lastRunAt ?? schedule.createdAt),
      now: title, text: schedule.note ? `${title} — ${firstLine(schedule.note)}` : title, time: schedule.enabled ? untilText(schedule.nextRunAt, now) : 'paused' });
  }
  // A live approval blocks its lead right now, so it leads Needs you.
  const keyed = listed.sort((a, b) => a.group - b.group || Number(Boolean(b.approval)) - Number(Boolean(a.approval)) || a.order - b.order)
    .map(row => ({ ...row, key: `${row.root}\0${row.kind}\0${row.kind === 'task' ? row.id : row.kind === 'remote' ? row.keyId ?? row.id : row.kind === 'peer' ? row.item.id : row.kind === 'schedule' ? row.schedule.id : row.kind === 'approval' ? row.approval.id : row.request.id}` }));
  return withParents(keyed);
}
// A sub session (parent, lib/session-commands.mjs subParent) is listed under the session that
// started it, not on its own: its row names its parent's row (parentKey), and boardSections
// draws it there. So is a new one that waits to start, and a schedule a session made while it
// waits for its first run. One whose parent is not in the list (archived, cleaned up, older than
// the list keeps) is listed on its own, as any session is; an archived one is listed as archived.
const subOf = row => {
  if (row.archived) return null;
  const parent = row.kind === 'task' ? row.task?.parent : row.kind === 'request' && !row.request?.continuationTaskId ? row.request?.parent : row.kind === 'schedule' ? row.schedule?.parent : null;
  return typeof parent === 'string' && /^[1-9][0-9]{0,9}$/.test(parent) && !(row.kind === 'task' && row.id === parent) ? `${row.root}\0task\0${parent}` : null;
};
function withParents(rows) {
  const keys = new Set(rows.filter(row => row.kind === 'task' && !row.archived).map(row => row.key));
  return rows.map(row => { const parentKey = subOf(row); return parentKey && keys.has(parentKey) ? { ...row, parentKey } : row; });
}
const fit = (value, width) => padEnd(cut(value, width), width);
const SPINNER = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
// An incoming row reads "@name question", "@name review" or "@name task".
const PEER_VERB = { ask: ['?', 'question'], review: ['◇', 'review'], handoff: ['⇄', 'task'] };
// What a row shows first: an icon and tone for its state, and who does what. A session is
// known by its title; its number is never shown.
export function rowBadge(row, now = Date.now()) {
  // A row is short in the list: the session's model is not named, a bot or a reviewer is.
  const who = row.agent === 'lead' ? '' : `${row.agent} `;
  if (row.kind === 'remote') return remoteBadge(row, who, now);
  if (row.kind === 'archive') return { icon: '▫', tone: 'muted', title: 'archived' };
  if (row.approval) return { icon: '?', tone: 'orange', title: `${who}wants to` };
  if (row.kind === 'task') {
    const state = row.task.state;
    if (row.archived) return { icon: '▫', tone: 'muted', title: 'archived' };
    if (row.request) return row.request.state === 'blocked' ? { icon: '✗', tone: 'red', title: 'blocked' } : { icon: '!', tone: 'orange', title: 'saved' };
    if (row.group === 1) return { icon: SPINNER[Math.floor(now / 100) % SPINNER.length], tone: 'blue', title: row.jobs ? row.label : `${who}${row.label}` };
    if (row.kept) return { icon: '?', tone: 'orange', title: 'waits for you' };
    if (row.group === 0 && row.task.plan?.state === 'proposed') return { icon: '?', tone: 'orange', title: 'Task to approve' };
    if (state === 'needs_input') return { icon: '?', tone: 'orange', title: 'asks you' };
    if (state === 'ready') return { icon: '✓', tone: 'green', title: 'ready to publish' };
    if (state === 'answered') return { icon: '✓', tone: 'green', title: 'replied' };
    if (state === 'unverified') return finished(row.task) ? { icon: '✓', tone: 'green', title: 'committed' } : { icon: '!', tone: 'orange', title: 'not verified' };
    if (row.waiting) return { icon: '◷', tone: 'muted', title: 'waiting' };
    if (state === 'blocked') return { icon: '✗', tone: 'red', title: 'blocked' };
    return { icon: '■', tone: 'muted', title: stateText(row.task) };
  }
  // A schedule with no run in the list waits for its time, as a queued message waits for its turn.
  if (row.kind === 'schedule') return { icon: '·', tone: 'muted', title: row.label };
  if (row.kind === 'request') {
    if (row.group === 0 && row.request.origin && row.request.state === 'waiting') { const [icon, verb] = PEER_VERB[row.request.origin.kind] ?? PEER_VERB.ask; return { icon, tone: 'orange', title: `${row.agent} ${verb}` }; }
    const state = row.request.state, peer = row.agent !== '-' ? ` · ${row.agent}` : '';
    if (state === 'blocked') return { icon: '✗', tone: 'red', title: `blocked${peer}` };
    if (state === 'waiting') return { icon: '!', tone: 'orange', title: `saved${peer}` };
    if (state === 'starting') return { icon: '›', tone: 'blue', title: `starting${peer}` };
    return { icon: '·', tone: 'muted', title: `${row.label}${peer}` };
  }
  const kind = row.item.kind;
  if (kind === 'incoming') { const [icon, verb] = PEER_VERB[row.item.request ?? row.item.origin?.kind] ?? PEER_VERB.ask; return { icon, tone: 'orange', title: `${row.agent} ${verb}` }; }
  if (kind === 'standup') return { icon: '?', tone: 'orange', title: `${row.agent} asks for a standup` };
  if (kind === 'held') return { icon: '↩', tone: 'orange', title: `${row.item.result ? 'result for' : 'reply to'} ${row.agent}` };
  if (kind === 'draft') return { icon: '✎', tone: 'orange', title: `ask ${row.agent}?` };
  if (kind === 'asked') return { icon: '→', tone: 'blue', title: `asked ${row.agent}` };
  if (kind === 'answer') return { icon: '←', tone: 'green', title: row.item.result ? `result from ${row.agent}` : `${row.agent} answered` };
  // One that failed on the teammate's computer says failed; rejected is the owner there declining it.
  return { icon: '·', tone: 'muted', title: `ask ${kind === 'rejected' && row.item.state === 'failed' ? 'failed' : kind} · ${row.agent}` };
}
function remoteBadge(row, who, now) {
  const where = `on ${row.machine}`, state = row.remote.state;
  if (row.archived) return { icon: '▫', tone: 'muted', title: `${where} · archived` };
  if (row.approval) return { icon: '?', tone: 'orange', title: `${where} · ${who}wants to` };
  if (row.label === 'TASK') return { icon: '?', tone: 'orange', title: `${where} · Task to approve` };
  if (state === 'needs_input') return { icon: '?', tone: 'orange', title: `${where} · asks you` };
  if (row.kept) return { icon: '?', tone: 'orange', title: `${where} · waits for you` };
  // One that has not started there because it waits (lib/waiting.mjs) reads as a queued row, not as one at work.
  if (state === 'starting' && row.remote.waits) return { icon: '·', tone: 'muted', title: `${where} · queued` };
  // One kept here until that computer connects (unsent) is not at work either.
  if (state === 'starting' && row.remote.unsent) return { icon: '·', tone: 'muted', title: `${where} · not sent yet` };
  if (row.group === 1) return { icon: SPINNER[Math.floor(now / 100) % SPINNER.length], tone: 'blue', title: `${where} · ${row.label}` };
  if (row.remote.finished) return { icon: '✓', tone: 'green', title: `${where} · committed` };
  if (['ready', 'answered'].includes(state)) return { icon: '✓', tone: 'green', title: `${where} · ${toldState(row.remote)}` };
  // One that waits for a yes on that computer (yes, lib/peer/remote.mjs) waits: it did not fail.
  if (state === 'blocked' && row.remote.yes === true) return { icon: '◷', tone: 'muted', title: `${where} · waits for a yes` };
  if (['blocked', 'gone'].includes(state)) return { icon: '✗', tone: 'red', title: `${where} · ${toldState(row.remote)}` };
  return { icon: '■', tone: 'muted', title: `${where} · ${toldState(row.remote)}` };
}
// The Sessions bar, beside the open session. A session reads "Trim coupon codes"; any
// other row reads as its badge and its text.
// A session at rest with a bot on a schedule shows when that bot runs next, in place of its age.
const nextTimed = row => row.group === 3 ? (row.timed ?? []).filter(value => value.on && value.nextRunAt).map(value => value.nextRunAt).sort()[0] ?? null : null;
const ageText = (row, now = Date.now()) => nextTimed(row) ? untilText(nextTimed(row), now) : String(row.time ?? '').replace('just now', 'now').replace(/ ago$/, '');
// Cut at a word, as fitWords does. The bar is narrow, so a word that ends exactly at the edge
// stays, and a cut never ends on the dot between two parts.
const fitBar = (value, width) => {
  const text = String(value ?? '').replace(/\s/g, ' ').trimEnd(), start = width > 1 && columns(text) > width ? head(text, width - 1) : '';
  return (start && columns(start) === width - 1 && text[start.length] === ' ' ? `${start.trimEnd()}…` : fitWords(text, width)).replace(/ ·…$/, '…');
};
// The one thing to do about a session on another computer that stopped, in a few words:
// the last sentence of the line that computer sent (lib/peer/failure.mjs), without where
// (the row says it) and without sending the message again.
function remoteShort(error) {
  const last = String(error ?? '').trim().split(/(?<=[.!?])\s+/).at(-1)?.replace(/[.!?]+$/, '') ?? '';
  const short = last.replace(/^On @[\w.-]+: /, '').replace(/ on @[\w.-]+/g, '').replace(/,? (?:then|or) send it again$/i, '');
  return short.replace(/^[A-Z](?=[a-z])/, letter => letter.toLowerCase());
}
// A run whose program did not start says so in three words where the one thing to do does
// not fit (lib/stop-line.mjs CHECK, and the same said for another computer, lib/peer/failure.mjs).
const notStarted = text => { const command = /\bCheck that (\S+) runs in your terminal\b/.exec(String(text ?? ''))?.[1]; return command ? `${command} did not start` : null; };
// Its name and why, where both fit; else why first: a row that says only ✗ and its name says nothing.
// Narrower than the why itself (80 columns), the command's name goes, so what happened stays whole.
const startFailed = (name, why, room) => columns(`${name} · ${why}`) <= room ? `${name} · ${why}` : columns(why) < room ? `${why} · ${name}` : `did not start · ${name}`;
// room: how wide the title may be, when the row is drawn.
export function rowTitle(row, now = Date.now(), room = Infinity) {
  // A session that stopped and waits for the owner keeps its name, then the one thing to do
  // where the row has room for all of it. The name is never cut for it: it is how the
  // session is found. One whose program did not start says that much, at least.
  if (row.kind === 'task' && !row.approval) {
    const name = taskTitle(row.task), stop = row.group === 3 ? stopLine(row.task, { goesOn: row.waiting === true, other: row.other === true }) : null, full = stop ? `${name} · ${stop.short}` : name;
    if (columns(full) > room && notStarted(stop?.action)) return startFailed(name, notStarted(stop.action), room);
    return columns(full) <= room ? full : name;
  }
  // A session on another computer of yours says where it runs, then what it waits for.
  // The list is narrow: where it runs comes first, so it shows however short the row is.
  // Under its computer's own heading (grouped) it needs no "on": it reads as a session here does.
  if (row.kind === 'remote') {
    const wanted = row.approval ? row.agent === 'lead' ? `wants to ${row.text}` : `${row.agent} wants to ${row.text}` : null, title = row.remote.title || 'Session';
    const named = row.grouped ? [title, wanted].filter(Boolean).join(' · ') : [`on ${row.machine}`, wanted ?? title].join(' · ');
    // One that stopped there and waits ends with the one thing to do, as a session here
    // does, where the row has room for all of it.
    const stop = !wanted && row.group === 3 ? remoteShort(row.remote.error) : '', full = stop ? `${named} · ${stop}` : named;
    if (full.length > room && stop && notStarted(row.remote.error)) return startFailed(named, notStarted(row.remote.error), room);
    return full.length <= room ? full : named;
  }
  // A request of yours is the message you wrote, and a schedule's run the name it takes
  // (requestTitle); one that waits to retry says so first, and so does one that waits for its
  // session's turn or a teammate slot, where the row has room for that and the start of the message.
  if (row.kind === 'request' && !peerIncoming(row)) {
    const text = requestTitle(row.request), retry = row.label.startsWith('retry'), first = retry ? row.label : waitMark(waitOf(row.request, now));
    return first && (retry || first.length + 3 + Math.min(text.length, 8) <= room) ? `${first} · ${text}` : text;
  }
  // A schedule with no run in the list reads as the name its next run takes: when it runs is
  // at the right edge, and in its Schedule tab.
  if (row.kind === 'schedule') return row.now;
  const title = rowBadge(row, now).title, text = row.text ?? row.now;
  // A session that waits on an approval keeps its name, then what is wanted. When the row
  // is too narrow for the name and the start of the approval, the name is cut first, at a
  // word; a name that would be left with one word keeps the row instead.
  if (row.kind === 'task') {
    const want = row.agent === 'lead' ? text : `${title} ${text}`, name = taskTitle(row.task), short = Number.isFinite(room) && columns(name) + 3 + Math.min(columns(want), 9) > room ? fitBar(name, Math.max(8, room - 12)) : name;
    return `${short.includes(' ') ? short : name} · ${want}`;
  }
  return row.approval ? `${title} ${text}` : [title, text].filter(Boolean).join(' · ');
}
// The bar's project column, when its rows come from more than one project: as wide as the
// longest name as it will show, cut at a word to about a quarter of the row. The ages then
// share a width too, so the names line up. A session on another computer of a project here
// (localRoot, lib/terminal-remote.mjs) is of that project: one shared project is one project.
export function barColumns(rows, width) {
  const roots = new Set(rows.map(row => row.localRoot ?? row.root).filter(Boolean)), names = rows.map(row => row.project).filter(name => name && name !== '-'), most = Math.max(7, Math.floor(width * 0.28));
  if (roots.size < 2 || !names.length) return { project: 0, clock: 0 };
  return { project: Math.max(...names.map(name => columns(fitBar(name, most)))), clock: Math.min(6, Math.max(...rows.map(row => ageText(row).length))) };
}
// The schedule's mark in front of a row a schedule runs: blue while it runs on its own, grey
// while it is paused or has no more runs. A session on another computer that a schedule there
// runs has it too (bySchedule: { enabled }, from what that computer says).
export const SCHEDULE_MARK = '◷';
export const scheduleMark = row => { const job = row.onSchedule ?? row.bySchedule; return job ? { tone: job.enabled ? 'blue' : 'muted' } : null; };
// One row as coloured cells that add up to exactly `width` columns: the state's icon, the
// schedule's mark on a row a schedule runs, the title cut at a word, the project when asked
// for, and the age at the right edge. A row too narrow for both keeps the title and leaves
// the project out.
// A schedule's run that waits (◷, for a Claude account to reset) has the schedule's ◷ in front
// of its name already: its state reads as a queued row's (·), so the row has one clock.
// A sub session's row is indented under its parent's (sub, boardSections). A row with sub
// sessions says how many after its name: ▸ while they are folded, ▾ while they are drawn under it.
export function barCells(row, width, now = Date.now(), { project = 0, clock = 0 } = {}) {
  const indent = row.sub && width >= 20 ? 2 : 0, count = row.subs?.count ? `${row.subs.open ? '▾' : '▸'}${row.subs.count}` : '', tail = count && width >= 24 ? count.length + 1 : 0;
  const timed = scheduleMark(row), mark = timed && width >= 16 ? 2 : 0, state = rowBadge(row, now), badge = mark && state.icon === SCHEDULE_MARK ? { ...state, icon: '·' } : state;
  const quiet = row.group === 3 || badge.tone === 'muted', age = padStart(fit(ageText(row, now), Math.min(ageText(row, now).length, 6)), clock);
  const used = indent + tail, named = project && width - used - 2 - mark - (project + 1) - (age.length + 1) >= 12 ? project : 0, room = Math.max(1, width - used - 2 - mark - (named ? named + 1 : 0) - (age.length + 1));
  return [
    ...(indent ? [{ text: ' '.repeat(indent), tone: 'muted' }] : []),
    { text: `${badge.icon} `, tone: badge.tone, bold: true },
    ...(mark ? [{ text: `${SCHEDULE_MARK} `, tone: timed.tone, bold: true }] : []),
    { text: padEnd(fitBar(rowTitle(row, now, room), room), room), tone: quiet ? 'muted' : 'text', bold: row.group === 0 },
    ...(tail ? [{ text: ` ${count}`, tone: row.subs.open ? 'blue' : 'muted' }] : []),
    ...(named ? [{ text: ` ${padEnd(fitBar(row.project === '-' ? '' : row.project, named), named)}`, tone: 'muted' }] : []),
    { text: ` ${age}`, tone: nextTimed(row) ? 'blue' : 'muted' },
  ];
}
// What a row that is not a session shows beside the list: its badge and project, its whole
// text, and the keys that act on it.
export function rowCard(row, now = Date.now()) {
  const badge = rowBadge(row, now), keys = rowActions(row).map(([key, label]) => `${key} ${label}`).join(' · ');
  // A schedule's row shows its Schedule tab instead (lib/terminal.mjs).
  const text = row.kind === 'archive' ? `${row.rows.length === 1 ? 'One archived session' : `${row.rows.length} archived sessions`}. Clean up deletes ${row.rows.length === 1 ? 'it' : 'them'} for good.` : row.kind === 'approval' ? `${row.agent === 'lead' ? 'The model' : row.agent} wants to ${row.text}` : row.now;
  return { title: [`${badge.icon} ${badge.title}`, row.project === '-' ? '' : row.project].filter(Boolean).join(' · '), tone: badge.tone === 'muted' ? 'text' : badge.tone, text, keys };
}
// No row is in group 4 since 0.1.31: a schedule is listed by its run, or while it has none
// under Queued (Recent while paused). It keeps its place so Archived stays group 5.
export const BOARD_GROUPS = [['Needs you', 'orange'], ['Running', 'blue'], ['Queued', 'text'], ['Recent', 'green'], ['Scheduled', 'blue'], ['Archived', 'muted']];
// Board lines: a heading per non-empty group, a blank line between groups, then the rows.
// Queued says what its sessions wait for when that is a free slot (said: "4 of 4 running",
// then shorter), from the one that starts first. The Archived heading is a row of its own
// (kind archive), with the archived sessions of this computer under it: its key cleans them all up.
// A session with sub sessions (parentKey, boardRows) is listed in the most pressing group of
// it and its sub sessions, with how many it has (subs). Its sub sessions are drawn under it,
// indented (sub), while it is open: the cursor's row or the open session (open, row keys) is it
// or one of them. A sub session that needs the owner is drawn under it all the time, so nothing
// that waits for him is folded away. The heading counts the rows the owner started.
export function boardSections(rows, now = Date.now(), { open = [] } = {}) {
  const lines = [], under = new Map(), shown = new Set(open);
  for (const row of rows) if (row.parentKey) under.set(row.parentKey, [...under.get(row.parentKey) ?? [], row]);
  const top = rows.filter(row => !row.parentKey).map(row => {
    const subs = under.get(row.key) ?? [];
    if (!subs.length) return row;
    const group = Math.min(row.group, ...subs.map(sub => sub.group).filter(value => value !== 5));
    return { ...row, section: group, subs: { count: subs.length, open: shown.has(row.key) || subs.some(sub => shown.has(sub.key)), rows: subs } };
  });
  BOARD_GROUPS.forEach(([name, tone], group) => {
    const part = top.filter(row => (row.section ?? row.group) === group);
    if (!part.length) return;
    if (lines.length) lines.push({ spacer: true });
    const said = group === 2 ? waitShort(part.map(row => row.kind === 'request' ? waitOf(row.request, now) : null).find(wait => wait?.on === 'slot')) : null;
    const archived = group === 5 ? part.filter(row => row.kind === 'task' && row.archived) : [];
    lines.push({ header: name, tone, count: part.length, ...(said ? { said } : {}), ...(archived.length ? { row: { kind: 'archive', key: 'archived', project: '-', group, rows: archived } } : {}) });
    for (const row of part) {
      const { rows: subs = [], ...counted } = row.subs ?? {};
      lines.push({ row: row.subs ? { ...row, subs: counted } : row });
      for (const sub of subs.filter(value => counted.open || value.group === 0)) lines.push({ row: { ...sub, sub: true } });
    }
  });
  return lines;
}
// The keys that act on a row, most useful first; the key bar shows the first three. A row a
// schedule runs has t, which shows its Schedule tab, after Enter.
// v shows the Artifacts tab of a session that has a Task (lib/artifacts.mjs), here or on another
// computer, with no artifact yet too, as the tab is there (rowArtifacts); a Task he rejected has
// none to show. Its row names v, after d (else after Enter), once the Task has an artifact (rowArtifactsNamed).
const rowPlan = row => row.kind === 'task' ? row.task?.plan : row.kind === 'remote' ? row.remote?.plan : null;
export const rowArtifacts = row => { const plan = rowPlan(row); return Boolean(plan) && plan.state !== 'rejected' && !row.archived; };
export const rowArtifactsNamed = row => rowArtifacts(row) && Array.isArray(rowPlan(row).artifacts) && rowPlan(row).artifacts.length > 0;
function withArtifacts(row, actions) {
  const named = actions.findIndex(([key]) => key === 'd'), at = named >= 0 ? named : actions.findIndex(([key]) => key === 'enter');
  return at < 0 || !rowArtifactsNamed(row) ? actions : [...actions.slice(0, at + 1), ['v', 'artifacts'], ...actions.slice(at + 1)];
}
export function rowActions(row) {
  if (!row) return [];
  const actions = withArtifacts(row, rowKeys(row));
  if (!row.onSchedule || row.kind === 'schedule' || row.archived) return actions;
  const at = actions.findIndex(([key]) => key === 'enter') + 1;
  return [...actions.slice(0, at), ['t', 'schedule'], ...actions.slice(at)];
}
function rowKeys(row) {
  // One its computer lists stays as long as it is there; one only started from here can be taken off this list.
  // d shows what it changed, in its own tab beside the list, as for a session here.
  // e renames it there and c archives it there, as on a session here (lib/peer/remote.mjs);
  // u brings back one archived there. One that has not started there has neither yet.
  // A session of someone else's computer, on a project shared with this one, is read here: it opens and shows its changes.
  if (row.kind === 'remote' && row.seeOnly) return [['enter', 'open'], ['d', 'changes']];
  if (row.kind === 'remote' && row.archived) return [['enter', 'open'], ['u', 'unarchive'], ['e', 'rename'], ['x', 'clean up'], ['d', 'changes']];
  if (row.kind === 'remote') {
    const edits = row.approval || row.remote.state === 'starting' ? [] : row.group === 1 ? [['e', 'rename']] : row.listed ? [['e', 'rename'], ['c', 'archive']] : [['e', 'rename']];
    return [...(row.approval ? [['y', 'allow'], ['n', 'deny'], ...(row.approval.always ? [['a', 'always']] : []), ['enter', 'open']] : row.label === 'TASK' ? [['y', 'approve'], ['n', 'reject'], ['enter', 'open']] : row.group === 1 ? [['enter', 'open'], ['s', 'stop']] : row.listed ? [['enter', 'open']] : [['enter', 'open'], ['c', 'remove']]), ['d', 'changes'], ...edits];
  }
  if (row.approval) return [['y', 'allow'], ['n', 'deny'], ['enter', 'open']];
  // A teammate's standup is only y or n: it has no thread for Enter to read.
  if (peerDecision(row)) return row.kind === 'peer' && ['held', 'draft'].includes(row.item.kind) ? [['y', 'send'], ['n', 'discard'], ...(row.item.kind === 'held' ? [['e', 'edit']] : []), ['enter', 'read'], ['c', 'discard']] : [['y', 'accept'], ['n', 'decline'], ...(row.kind === 'peer' && row.item.kind === 'standup' ? [] : [['enter', row.kind === 'peer' ? 'read' : 'open']]), ['c', 'decline']];
  if (row.kind === 'peer') return [['enter', 'read'], ['n', row.item.kind === 'asked' ? 'cancel' : 'dismiss']];
  // A schedule with no run in the list: Enter opens its Schedule tab, where it is changed.
  if (row.kind === 'schedule') return [['enter', 'open'], ['r', 'run now'], ...(pausable(row.schedule) ? [['p', row.schedule.enabled ? 'pause' : 'resume']] : []), ['x', 'delete']];
  // c takes away whatever the list shows: a message of yours that waits is removed.
  // One another computer sent that waits for a yes here (asksYes): r says it.
  if (row.kind === 'request') return ['blocked', 'waiting'].includes(row.request.state) ? [['enter', 'open'], ['r', asksYes(row.request) ? 'yes' : 'retry'], ['c', 'remove']] : [['enter', 'open'], ['c', 'remove']];
  // x cleans up: deletes it for good, or first saves what the owner taught in it (lib/session-delete.mjs).
  if (row.kind === 'archive') return [['x', 'clean up all']];
  if (row.archived) return [['enter', 'open'], ['u', 'unarchive'], ['x', 'clean up'], ['e', 'rename']];
  // A session whose message of yours did not run: r sends it again, s removes it, c archives the session with it.
  // While the session's /budget refuses its next turn, r is not offered: it could not run.
  const retry = row.task && budgetBlocks(row.task) ? [] : [['r', asksYes(row.request) ? 'yes' : 'retry']];
  if (row.request) return [['enter', 'open'], ...retry, ['s', 'remove'], ['e', 'rename'], ['c', 'archive']];
  if (row.group === 1) return [['enter', 'open'], ['s', 'stop'], ['d', 'changes'], ['e', 'rename']];
  if (row.group === 0 && row.task.plan?.state === 'proposed') return [['y', 'approve'], ['n', 'reject'], ['enter', 'open'], ['e', 'rename'], ['c', 'archive']];
  const state = row.task.state;
  if (state === 'needs_input') return [['enter', 'open'], ['a', 'answer'], ['d', 'changes'], ['e', 'rename'], ['c', 'archive']];
  if (state === 'ready') return [['enter', 'open'], ['p', 'publish'], ['d', 'changes'], ['e', 'rename'], ['c', 'archive']];
  if (state === 'answered') return [['enter', 'open'], ['a', 'follow up'], ['e', 'rename'], ['c', 'archive']];
  // Committed work has nothing to try again.
  if (finished(row.task)) return [['enter', 'open'], ['a', 'follow up'], ['d', 'changes'], ['e', 'rename'], ['c', 'archive']];
  return [['enter', 'open'], ...retry, ['d', 'changes'], ['e', 'rename'], ['c', 'archive']];
}
