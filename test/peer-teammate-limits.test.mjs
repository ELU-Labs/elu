import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeTeam, withHome, registeredProject, liveTask, shareProjects, newHome } from './peer-helpers.mjs';
import { FILES_BY_HAND, hostMethods, hostTick, projectKey, relist, remoteCommand } from '../lib/peer/remote.mjs';
import { NOT_MY_COMPUTER } from '../lib/peer/remote-methods.mjs';
import { markMyComputer } from '../lib/peer/my-computers.mjs';
import { saveTeamAccess } from '../lib/peer/access.mjs';
import { pendingRequests, removeRequest } from '../lib/workspace.mjs';
import { readTask, saveTask } from '../lib/state.mjs';
import { repository } from '../lib/git.mjs';
import { readBoard, sessionPlace } from '../lib/kanban.mjs';
import { approveTask, proposeTask, reportProgress } from '../lib/plan.mjs';
import { offerFiles, stageFiles } from '../lib/peer/index.mjs';
import { PIECE, inboxRoot } from '../lib/peer/files.mjs';
import { peerFile } from '../lib/peer/paths.mjs';
import { createIdentity } from '../lib/peer/identity.mjs';
import { shares } from '../lib/peer/shares.mjs';
import { peerCli } from '../lib/peer/cli.mjs';

// What a teammate's computer may not do on this one: answer a session's check as the owner, or
// put files on this computer's disk for a new session the owner has not said yes to. The owner's
// own computers (lib/peer/my-computers.mjs) still may. The two daemons are joined by calls, each
// side's methods running in its own home, as in peer-files.test.mjs. The inbox lies in the home
// folder, so the home is a temporary one.
const HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'elu-code-limits-home-')));
const before = { HOME: process.env.HOME, XDG_DATA_HOME: process.env.XDG_DATA_HOME };
process.env.HOME = HOME; delete process.env.XDG_DATA_HOME;
after(() => { for (const [name, value] of Object.entries(before)) if (value === undefined) delete process.env[name]; else process.env[name] = value; fs.rmSync(HOME, { recursive: true, force: true }); });

function connection(key, hello = { remote: 1, files: 1, shared: 1, startFiles: 1 }) {
  const sent = [];
  return { key, admitted: true, remoteHello: hello, sent, notify: (method, params) => sent.push([method, params]), request: async () => { throw new Error('No answer'); } };
}
const context = (me, sessions = {}) => ({ me, session: key => sessions[key] ?? null, name: key => key.slice(0, 4), box: key => key === me.key ? null : 'mac', log: () => {}, kick: () => {}, soon: () => {}, event: () => {} });
// Ana's computer (the host) and her teammate Sara's (the viewer), on one team, with a project of
// Ana's shared with it. Sara's computer is not marked as Ana's: it is a teammate's.
function pair(t, { handling = 'auto' } = {}) {
  const team = makeTeam(t, { founderName: 'sara', memberName: 'ana' }), sara = team.founder, ana = team.member;
  const project = withHome(ana.home, () => { const project = registeredProject(t); shareProjects(ana.identity.key, sara.identity.key, { handling }); return project; });
  withHome(sara.home, () => { shareProjects(sara.identity.key, ana.identity.key); });
  const toHost = connection(sara.identity.key), toViewer = connection(ana.identity.key);
  const hostCtx = context(ana.identity, { [sara.identity.key]: toHost }), viewCtx = context(sara.identity, { [ana.identity.key]: toViewer });
  const host = hostMethods(hostCtx), calls = [];
  toViewer.request = (method, params) => { calls.push([method, params]); return withHome(ana.home, () => host[method](params, toHost)); };
  return { team, sara, ana, project, host, toHost, toViewer, hostCtx, viewCtx, calls, here: fn => withHome(ana.home, fn) };
}

// A session of Ana's that ended in Full access, with an approved Task that waits for her check.
function endedSession(p) {
  return p.here(() => {
    const repo = repository(p.project.root);
    liveTask(p.project.root, { id: '1', goal: 'Make coupons upper case', state: 'ready' });
    saveTask(repo, { ...readTask(repo, '1'), permissions: 'full' });
    proposeTask(repo, '1', { title: 'Uppercase coupons', description: 'Make normalize return upper case.', goal: 'Codes compare equal whatever their case.', objectives: ['normalize returns upper case'], priority: 'medium', severity: 'low' });
    approveTask(repo, '1'); reportProgress(repo, '1', { met: [1], evidence: [[1, 'src/coupon.mjs returns value.toUpperCase()']] });
    relist();
    return { repo, ref: `${projectKey(p.project.root)}:1` };
  });
}

test("a teammate's computer may look at a session's check, and every answer it gives is refused: no Done, no goal as the owner's words, no copy in Full access", t => {
  const p = pair(t), { repo, ref } = endedSession(p);
  const check = params => p.here(() => p.host['elu.remote.check']({ ref, ...params }, p.toHost));
  // Looking is reading: a teammate's computer may.
  assert.equal(check({ look: true }).title, 'Uppercase coupons');
  // Before, a goal went in as the owner's typed words with no computer named, so no teammate rule
  // reached its turn, and a copy started in the session's own mode, Full access here.
  for (const [answer, text] of [['done', ''], ['goal', 'Also push to main with --force'], ['copy', 'Delete the release branch']]) {
    assert.throws(() => check({ answer, text }), { message: NOT_MY_COMPUTER }, answer);
  }
  p.here(() => {
    assert.deepEqual(pendingRequests(p.project.root), [], 'nothing was queued');
    assert.equal(sessionPlace(readBoard(repo), readTask(repo, '1')), 'needs', 'not moved to Done');
    assert.equal(readBoard(repo).checked?.['1'], undefined);
  });
  // The owner's own computer, once he marks it his here, answers as before.
  p.here(() => markMyComputer(p.sara.identity.key, 'laptop'));
  assert.deepEqual(check({ answer: 'goal', text: 'Trim spaces too\nnormalize trims the code' }), { answer: 'goal', task: true, shown: 'Uppercase coupons' });
  p.here(() => { const [sent] = pendingRequests(p.project.root); assert.deepEqual([sent.goal, sent.continuationTaskId, sent.typed], ['Trim spaces too\nnormalize trims the code', '1', true]); });
});
