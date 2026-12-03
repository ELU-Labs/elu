// What the peer daemon and the app read and write of what they keep about other computers'
// sessions (views), of the sessions here (the host's list), and of asks and drafts: each file is
// read again only when it changed, and a small change writes little.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { makeTeam, peerHome, withHome, registeredProject, shareProjects } from './peer-helpers.mjs';
import { hostMethods, viewMethods, viewTick, listTick, relist, remoteCommand, remoteConnected, remoteSessions, projectKey } from '../lib/peer/remote.mjs';
import { saveTeamAccess } from '../lib/peer/access.mjs';
import { repository } from '../lib/git.mjs';
import { saveTask } from '../lib/state.mjs';
import { peerFile } from '../lib/peer/paths.mjs';
import { atomic } from '../lib/util.mjs';
import { asks, drafts } from '../lib/peer/asks.mjs';
import { remoteRow } from '../lib/board.mjs';
import { remoteSessions as remoteGlue } from '../lib/terminal-remote.mjs';

const sep = path.sep, VIEWS = `${sep}peer${sep}remote${sep}view${sep}`;
// Reads and writes of files under a folder, as util.mjs and remote.mjs make them.
function counter(t, part) {
  const seen = { reads: 0, writes: 0, written: 0, files: [] };
  const read = fs.readFileSync, write = fs.writeFileSync;
  fs.readFileSync = function (file, ...rest) { if (typeof file === 'string' && file.includes(part)) { seen.reads++; seen.files.push(path.basename(file)); } return read.call(this, file, ...rest); };
  fs.writeFileSync = function (file, data, ...rest) { if (typeof file === 'string' && file.includes(part)) { seen.writes++; seen.written += Buffer.byteLength(typeof data === 'string' ? data : String(data)); } return write.call(this, file, data, ...rest); };
  t.after(() => { fs.readFileSync = read; fs.writeFileSync = write; });
  return { seen, reset: () => Object.assign(seen, { reads: 0, writes: 0, written: 0, files: [] }) };
}
function connection(key, { remote = 1, answer = null } = {}) {
  const sent = [];
  return { key, admitted: true, remoteHello: remote ? { remote, shared: 1 } : {}, sent, notify: (method, params) => sent.push([method, params]), request: async (method, params) => { sent.push([method, params]); if (!answer) throw new Error('No answer'); return answer(method, params); } };
}
const context = (me, sessions = {}) => ({ me, session: key => sessions[key] ?? null, name: key => key.slice(0, 4), box: () => null, log: () => {}, kick: () => {}, soon: () => {}, event: () => {} });
function chat(root, id, { goal = `Session ${id}`, state = 'answered', ...extra } = {}) {
  const at = new Date().toISOString(), repo = repository(root);
  saveTask(repo, { id: String(id), kind: 'conversation', goal, state, worktree: root, base: null, branch: null, createdAt: at, runs: [], reviews: [], responses: [], messages: [], sessions: {}, result: null, activeRole: null, ...extra });
  return repo;
}
function pair(t) {
  const team = makeTeam(t, { founderName: 'ana', memberName: 'box' }), laptop = team.founder, devbox = team.member;
  const project = withHome(devbox.home, () => { const project = registeredProject(t, { origin: 'https://github.com/acme/shop.git' }); saveTeamAccess(team.teamId, { root: project.root }); shareProjects(devbox.identity.key, laptop.identity.key); return project; });
  withHome(laptop.home, () => shareProjects(laptop.identity.key, devbox.identity.key));
  const toHost = connection(laptop.identity.key), toViewer = connection(devbox.identity.key);
  const hostCtx = context(devbox.identity, { [laptop.identity.key]: toHost }), viewCtx = context(laptop.identity, { [devbox.identity.key]: toViewer });
  const host = hostMethods(hostCtx), viewer = viewMethods(viewCtx);
  toViewer.request = async (method, params) => withHome(devbox.home, () => host[method](params, toHost));
  return { team, laptop, devbox, project, toHost, toViewer, hostCtx, viewCtx, host, viewer };
}
const patchOf = (chars, mark = 'a') => { let text = ''; for (let n = 0; text.length < chars; n++) text += `+ const value${n} = '${mark}'; // keep coupons upper case\n`; return text.slice(0, chars); };
// A view as ELU 0.1.65 left one: written indented, its diff whole inside it.
const oldView = (machine, ref, { diff = patchOf(200000), entries = 50, behind = false } = {}) => {
  const id = crypto.randomUUID(), at = new Date(Date.now() - 3600000).toISOString();
  atomic(peerFile('remote', 'view', `${id}.json`), { id, machine, ref, createdAt: at, watchedAt: at, lastAt: at, seq: 10, state: 'answered', title: `Session ${ref}`, text: '', project: 'shop', entries: Array.from({ length: entries }, (_, n) => ({ n: n + 1, role: n % 2 ? '@lead' : 'You', at, text: `Entry ${n} `.padEnd(400, 'lorem ipsum ') })), steps: [], approvals: [], plan: null, diff: diff == null ? null : { summary: '3 files changed', patch: diff }, bots: [], mode: null, behind });
  return id;
};

test('the daemon reads a view again only when its file changed: an idle tick and a finished list read none', async t => {
  const { laptop, devbox, project, viewCtx } = pair(t);
  withHome(devbox.home, () => { chat(project.root, 1, { goal: 'Plan the coupons' }); relist(); });
  const P = projectKey(project.root);
  const ids = withHome(laptop.home, () => Array.from({ length: 12 }, (_, n) => oldView(devbox.identity.key, `${P}:${100 + n}`)));
  const { seen, reset } = counter(t, VIEWS);
  const lonely = context(laptop.identity, {});
  await withHome(laptop.home, () => viewTick(lonely));
  assert.equal(seen.reads, 12, 'the first tick reads each view once');
  reset();
  for (let n = 0; n < 5; n++) await withHome(laptop.home, () => viewTick(lonely));
  await withHome(laptop.home, () => viewTick(viewCtx));
  assert.equal(seen.reads, 0, 'ticks with nothing changed read no view');
  // A finished list of that computer places and checks the views it lists: with nothing to change, it reads none.
  const now = Date.now();
  await withHome(laptop.home, () => listTick(viewCtx, now));
  await withHome(laptop.home, () => listTick(viewCtx, now + 4000));
  assert.equal(seen.reads, 0, 'lists read no view');
  assert.equal(seen.writes, 0, 'and write none');
  // A view saved again is read again, the others are not.
  withHome(laptop.home, () => { const file = peerFile('remote', 'view', `${ids[3]}.json`); atomic(file, { ...JSON.parse(fs.readFileSync(file, 'utf8')), title: 'Renamed' }); });
  reset();
  await withHome(laptop.home, () => viewTick(lonely));
  assert.deepEqual(seen.files, [`${ids[3]}.json`]);
  // One removed is gone from what the daemon reads, as one added is there.
  withHome(laptop.home, () => fs.rmSync(peerFile('remote', 'view', `${ids[5]}.json`)));
  const added = withHome(laptop.home, () => oldView(devbox.identity.key, `${P}:200`));
  reset();
  await withHome(laptop.home, () => viewTick(lonely));
  assert.deepEqual(seen.files, [`${added}.json`]);
  assert.equal(withHome(laptop.home, () => remoteSessions()).length, 12);
});

test('a small update of a followed session writes its view without its diff, and the app still shows the diff whole', async t => {
  const { laptop, devbox, project, viewer } = pair(t), D = devbox.identity.key, P = projectKey(project.root);
  const big = patchOf(1_200_000, 'first'), at = new Date().toISOString();
  const id = withHome(laptop.home, () => oldView(D, `${P}:7`, { diff: null }));
  const conn = connection(D), send = events => withHome(laptop.home, () => viewer['elu.remote.events']({ items: [{ id, events, last: events.at(-1).seq }] }, conn));
  const { seen, reset } = counter(t, VIEWS);
  send([{ seq: 11, at, type: 'diff', summary: '40 files changed', patch: big }]);
  const shown = () => withHome(laptop.home, () => remoteSessions().find(row => row.id === id));
  assert.equal(shown().diff.patch, big, 'the app shows the diff whole');
  assert.equal(shown().diff.summary, '40 files changed');
  // One step there: the view is written again, its diff is not.
  reset();
  send([{ seq: 12, at, type: 'step', text: 'Reading the cart' }]);
  assert.equal(seen.writes, 1);
  assert.ok(seen.written < 60000, `one step wrote ${seen.written} bytes`);
  const view = withHome(laptop.home, () => JSON.parse(fs.readFileSync(peerFile('remote', 'view', `${id}.json`), 'utf8')));
  assert.deepEqual(view.diff, { summary: '40 files changed', apart: true });
  assert.equal(shown().diff.patch, big);
  assert.equal(shown().steps.at(-1).text, 'Reading the cart');
  // The diff changed there and comes again in parts: each part is written once, the old diff never again.
  const next = patchOf(1_200_000, 'second'), parts = [next.slice(0, 400000), next.slice(400000, 800000), next.slice(800000)];
  reset();
  send([{ seq: 13, at, type: 'diff', summary: '41 files changed', patch: parts[0], more: true }]);
  assert.equal(shown().diff.patch, big, 'the diff before shows while the new one arrives');
  assert.ok(shown().partialDiff);
  send([{ seq: 14, at, type: 'diff+', patch: parts[1], more: true }]);
  send([{ seq: 15, at, type: 'diff+', patch: parts[2] }]);
  assert.equal(shown().diff.patch, next);
  assert.equal(shown().diff.summary, '41 files changed');
  assert.equal(shown().partialDiff, undefined);
  assert.ok(seen.written < 3 * next.length, `a new diff of ${next.length} characters wrote ${seen.written} bytes`);
  // A view already behind that an event cannot reach (a gap) is not written again.
  send([{ seq: 17, at, type: 'step', text: 'After a gap' }]);
  reset();
  send([{ seq: 18, at, type: 'step', text: 'Still after the gap' }]);
  assert.equal(seen.writes, 0);
  // Its Changes tab reads the diff kept apart into its files, as before.
  const git = ['diff --git a/src/cart.mjs b/src/cart.mjs', 'index 1111111..2222222 100644', '--- a/src/cart.mjs', '+++ b/src/cart.mjs', '@@ -2,2 +2,3 @@ export function addItem(cart, item) {', '-  cart.items.push(item);', '+  cart.items.push({ ...item });', '+  cart.count++;', '   return cart;', ''].join('\n');
  send([16, 17, 18].map(seq => ({ seq, at, type: 'step', text: `Step ${seq}` })).concat([{ seq: 19, at, type: 'diff', summary: '1 file · +2 −1', patch: git }]));
  const status = { key: laptop.identity.key, name: 'ana', teams: [{ id: 'team-1', members: [{ key: laptop.identity.key, name: 'ana', online: true }, { key: D, name: 'box', box: 'devbox', online: true }] }] };
  const glue = remoteGlue({ facade: { mineRows: () => [], remoteSessions: () => [] }, peerRead: () => status, peerCommand: async () => ({}), chatMessage: ({ title, text }) => `${title}\n${text}`, ink: text => text, colour: false, restMs: 1e9 });
  const tab = glue.changes({ ...remoteRow(shown(), 'devbox'), listed: true, watched: true, ref: `${P}:7`, online: true });
  assert.deepEqual([tab.note, tab.changes.files.map(file => [file.path, file.status, file.added, file.removed])], [null, [['src/cart.mjs', 'modified', 2, 1]]]);
  // Taken out of Sessions here: its diff goes with it.
  const ctx = context(laptop.identity, {});
  await withHome(laptop.home, () => remoteCommand(ctx, { type: 'remoteForget', id }));
  assert.deepEqual(withHome(laptop.home, () => fs.readdirSync(peerFile('remote', 'view')).filter(name => name.startsWith(id))), []);
});

test('a view kept by an earlier ELU, its diff inside it, still shows its diff, and keeps it apart from its next save', t => {
  const { laptop, devbox, project, viewer } = pair(t), D = devbox.identity.key, P = projectKey(project.root);
  const patch = patchOf(300000, 'old');
  const id = withHome(laptop.home, () => oldView(D, `${P}:8`, { diff: patch }));
  assert.equal(withHome(laptop.home, () => remoteSessions().find(row => row.id === id)).diff.patch, patch);
  withHome(laptop.home, () => viewer['elu.remote.events']({ items: [{ id, events: [{ seq: 11, at: new Date().toISOString(), type: 'step', text: 'Next' }], last: 11 }] }, connection(D)));
  const view = withHome(laptop.home, () => JSON.parse(fs.readFileSync(peerFile('remote', 'view', `${id}.json`), 'utf8')));
  assert.deepEqual(view.diff, { summary: '3 files changed', apart: true });
  assert.ok(fs.statSync(withHome(laptop.home, () => peerFile('remote', 'view', `${id}.json`))).size < 100000);
  assert.equal(withHome(laptop.home, () => remoteSessions().find(row => row.id === id)).diff.patch, patch);
});

test('a reconnect writes no view: each asks once for what it missed, and only one with news is written', async t => {
  const { laptop, devbox, project } = pair(t), D = devbox.identity.key, P = projectKey(project.root);
  const ids = withHome(laptop.home, () => Array.from({ length: 6 }, (_, n) => oldView(D, `${P}:${300 + n}`, { diff: null })));
  const news = ids[2], at = new Date().toISOString();
  const answer = (method, params) => method === 'elu.remote.since' ? { id: params.id, events: params.id === news ? [{ seq: 11, at, type: 'step', text: 'Done while you slept' }] : [], more: false, last: params.id === news ? 11 : 10, first: 1 } : null;
  const link = connection(D, { answer }), ctx = context(laptop.identity, { [D]: link });
  const { seen, reset } = counter(t, VIEWS);
  await withHome(laptop.home, () => viewTick(ctx));
  reset();
  withHome(laptop.home, () => remoteConnected(ctx, link));
  assert.equal(seen.writes, 0, 'the reconnect itself writes no view');
  for (let n = 0; n < 6; n++) { ctx.sent = new Map(); await withHome(laptop.home, () => viewTick(ctx)); }
  const asked = link.sent.filter(([method]) => method === 'elu.remote.since').map(([, params]) => params.id);
  assert.deepEqual([...asked].sort(), [...ids].sort(), 'each view asked once');
  assert.equal(seen.writes, 1, 'only the view with news is written');
  assert.equal(withHome(laptop.home, () => remoteSessions().find(row => row.id === news)).steps.at(-1).text, 'Done while you slept');
  assert.ok(withHome(laptop.home, () => remoteSessions()).every(row => row.behind === false));
  // A view that was behind on disk is written once, to say it is not any more.
  const behind = withHome(laptop.home, () => oldView(D, `${P}:400`, { diff: null, behind: true }));
  reset(); ctx.sent = new Map();
  await withHome(laptop.home, () => viewTick(ctx));
  assert.equal(seen.writes, 1);
  assert.equal(withHome(laptop.home, () => remoteSessions().find(row => row.id === behind)).behind, false);
});

test('the sessions here are read once for a computer\'s next list too, about 4 s later', t => {
  const { devbox, project, host, toHost } = pair(t);
  withHome(devbox.home, () => { chat(project.root, 1, { goal: 'Plan the coupons' }); relist(); });
  let clock = Date.now(); t.mock.method(Date, 'now', () => clock);
  const list = params => withHome(devbox.home, () => host['elu.remote.list'](params, toHost));
  const first = list({});
  assert.deepEqual(first.sessions.map(row => row.title), ['Plan the coupons']);
  // Changed here with nothing said: the next ask, 4 s later, is answered from the same read.
  withHome(devbox.home, () => chat(project.root, 1, { goal: 'Plan the coupons', title: 'Coupons, renamed', titleBy: 'owner' }));
  clock += 4000;
  const again = list({ since: first.cursor });
  assert.equal(again.cursor, first.cursor, 'the same read answers');
  assert.deepEqual(again.sessions, []);
  // The one after reads them again, and sends what changed.
  clock += 4000;
  const later = list({ since: first.cursor });
  assert.ok(later.cursor > first.cursor);
  assert.deepEqual(later.sessions.map(row => row.title), ['Coupons, renamed']);
});

test('asks and drafts are parsed again only when their file changed', t => {
  peerHome(t);
  const ask = n => ({ id: crypto.randomUUID(), to: 'b'.repeat(64), name: 'ben', kind: 'question', text: `Question ${n}`, state: n % 2 ? 'answered' : 'pending', attempts: 0, nextAt: 0, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 86400000).toISOString(), answer: null, dismissed: n % 2 === 1 });
  const rows = Array.from({ length: 20 }, (_, n) => ask(n));
  for (const row of rows) atomic(peerFile('asks', `${row.id}.json`), row);
  const draft = { id: crypto.randomUUID(), to: 'ben', question: 'May I?', state: 'sent', createdAt: new Date().toISOString() };
  atomic(peerFile('drafts', `${draft.id}.json`), draft);
  const { seen, reset } = counter(t, `${sep}peer${sep}`);
  assert.equal(asks().length, 20); assert.equal(drafts().length, 1);
  assert.equal(seen.reads, 21);
  reset();
  for (let n = 0; n < 5; n++) { asks(); drafts(); }
  assert.equal(seen.reads, 0, 'nothing changed: nothing parsed');
  atomic(peerFile('asks', `${rows[4].id}.json`), { ...rows[4], state: 'answered' });
  fs.rmSync(peerFile('asks', `${rows[7].id}.json`));
  atomic(peerFile('drafts', `${draft.id}.json`), { ...draft, state: 'discarded' });
  reset();
  const now = asks();
  assert.equal(seen.reads, 1);
  assert.equal(now.length, 19);
  assert.equal(now.find(row => row.id === rows[4].id).state, 'answered');
  assert.equal(drafts()[0].state, 'discarded');
  // One that cannot be read is left out until it is whole again.
  fs.writeFileSync(peerFile('asks', `${rows[1].id}.json`), '{"id":');
  assert.equal(asks().length, 18);
  atomic(peerFile('asks', `${rows[1].id}.json`), rows[1]);
  assert.equal(asks().length, 19);
});
