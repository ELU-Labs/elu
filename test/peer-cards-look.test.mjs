import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { newHome, withHome } from './peer-helpers.mjs';
import { saveTask, taskPlace, titleFromTask } from '../lib/state.mjs';
import { projectFolder } from '../lib/workspace.mjs';
import { registerProject } from '../lib/projects.mjs';
import { setDone } from '../lib/kanban.mjs';
import { proposeTask } from '../lib/plan.mjs';
import { createIdentity } from '../lib/peer/identity.mjs';
import { localRepos, sessionCards } from '../lib/peer/cards.mjs';

// The peer daemon tells a teammate's computer that reads cards every session of this computer
// every 5 s (tellCards), each one moved to Done long ago too: on a busy computer thousands.
// A look with nothing changed only checks each session's files; it does not work its card out
// again (the secret scan, the path cut and the hashes of its title, first message and id).
// Whatever changes is told at the next look, exactly as a first look tells it.
const DAY = 86400000;
function project(t) {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'elu-code-cards-look-'))); t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const root = path.join(parent, 'work'); fs.mkdirSync(root);
  const repo = projectFolder(root); registerProject(repo);
  const shop = path.join(root, 'shop'); fs.mkdirSync(shop);
  for (const args of [['init', '-q'], ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'start'], ['remote', 'add', 'origin', 'https://github.com/elu-labs/sample.git']]) {
    const run = spawnSync('git', ['-C', shop, ...args], { encoding: 'utf8' }); if (run.status !== 0) throw new Error(run.stderr);
  }
  return { repo, shop };
}
function session(repo, shop, id, at) {
  const place = taskPlace(repo, id, shop), when = new Date(at).toISOString();
  saveTask(repo, { id: String(id), goal: `Fix the cart total ${id}\nIt is off by one in /srv/shop/cart.js`, state: 'answered', repository: shop, worktree: place.worktree, branch: place.branch, base: 'a'.repeat(40), createdAt: when,
    runs: [{ id: 'r1', role: 'lead', at: when, status: 'done' }], reviews: [], messages: [{ role: 'user', text: `Fix the cart total ${id}`, at: when }], sessions: {} });
}
const shown = rows => JSON.stringify(rows.map(row => ({ ...row, root: row.root, taskId: row.taskId })));
// The same look by a copy of the module that never looked before.
let copies = 0;
const firstLook = async options => (await import(`../lib/peer/cards.mjs?first=${++copies}`)).sessionCards(options);
// Counts the calls made to fs and crypto while fn runs.
function counted(fn) {
  const calls = { statSync: 0, realpathSync: 0, createHash: 0, randomBytes: 0 }, saved = {};
  for (const [owner, names] of [[fs, ['statSync', 'realpathSync']], [crypto, ['createHash', 'randomBytes']]]) for (const name of names) { saved[name] = [owner, owner[name]]; owner[name] = function (...args) { calls[name]++; return saved[name][1].apply(this, args); }; }
  try { return { value: fn(), calls }; } finally { for (const [name, [owner, real]] of Object.entries(saved)) owner[name] = real; }
}

test('a look at thousands of finished sessions works out only the cards whose files changed, and tells every change as a first look would', async t => {
  await withHome(newHome(t), async () => {
    createIdentity({ name: 'ana' });
    const { repo, shop } = project(t), count = 120, old = Date.now() - 40 * DAY;
    for (let id = 1; id <= count; id++) {
      session(repo, shop, id, old + id * 1000);
      setDone(repo, { task: { id: String(id) } }, true);
      const file = path.join(repo.state, 'tasks', String(id), 'task.json'), at = new Date(old + id * 1000);
      fs.utimesSync(file, at, at);
    }
    const repos = localRepos(), now = Date.now(), look = () => sessionCards({ owner: 'ana', repos, now });
    const first = look();
    assert.equal(first.length, count); assert.ok(first.every(row => row.card.column === 'done'));
    assert.equal(shown(first), shown(await firstLook({ owner: 'ana', repos, now })));
    // Nothing changed: the same cards, each session's four files checked once, and no card worked out again.
    const { value: again, calls } = counted(look);
    assert.equal(shown(again), shown(first));
    assert.equal(calls.randomBytes, 0, 'no title or first message is cut again');
    assert.ok(calls.createHash < count / 4, `hashes: ${calls.createHash}`);
    assert.ok(calls.realpathSync < count / 4, `folders resolved: ${calls.realpathSync}`);
    assert.ok(calls.statSync <= 4 * count + 10, `files checked: ${calls.statSync}`);
    // A change to any of a session's files, or to the board, is told at the next look.
    titleFromTask(repo, '5', 'Speed up the search page');
    titleFromTask(repo, '6', `Rotate ${`ghp_${'A1b2'.repeat(9)}`} in the deploy`);
    proposeTask(repo, '7', { title: 'Cut the export time', description: 'The export takes a minute.', goal: 'The export takes seconds.', objectives: ['Export under 5 s'], priority: 'high', severity: 'high' });
    const record = path.join(repo.state, 'tasks', '8', 'task.json'), task = JSON.parse(fs.readFileSync(record, 'utf8'));
    task.messages.push({ role: 'user', text: 'One more thing', at: new Date().toISOString() }); saveTask(repo, task);
    setDone(repo, { task: { id: '9' } }, false);
    const later = Date.now(), changed = sessionCards({ owner: 'ana', repos, now: later }), byId = id => changed.find(row => row.taskId === id);
    assert.equal(shown(changed), shown(await firstLook({ owner: 'ana', repos, now: later })));
    assert.equal(byId('5').card.title, 'Speed up the search page');
    assert.equal(byId('6').card.title, 'Session', 'a title with a secret in it never leaves');
    assert.equal(byId('7').details.task?.title, 'Cut the export time');
    assert.notEqual(byId('8').card.column, 'done'); assert.notEqual(byId('8').card.at, first.find(row => row.taskId === '8').card.at);
    assert.equal(byId('9'), undefined, 'a quiet session taken out of Done leaves the board');
    assert.equal(byId('10').card.title, first.find(row => row.taskId === '10').card.title);
    for (const word of ['/srv/shop', 'ghp_']) assert.equal(JSON.stringify(changed).includes(word), false, word);
  });
});
