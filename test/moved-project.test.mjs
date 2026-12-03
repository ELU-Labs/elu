import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { project, fakeClis, cli, git } from './helpers.mjs';
import { findBin } from '../lib/util.mjs';
import { readTask, taskDir } from '../lib/state.mjs';
import { preparePublish, publish } from '../lib/publish.mjs';
import { ProjectController, conversationEntries, taskDetails } from '../lib/projects.mjs';
import { runSpends } from '../lib/agent-spend.mjs';
import { projectFolder } from '../lib/workspace.mjs';

// A project folder that was renamed or moved takes its .git along, and its sessions' records in
// it, but an editing session's workspace beside it stays where it was made, its Git link to the
// project broken. The session's workspace goes with the project, and its work goes on there.

function environment(t, values) {
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]])); Object.assign(process.env, values);
  t.after(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
}
const owner = { GIT_AUTHOR_NAME: 'Test Owner', GIT_AUTHOR_EMAIL: 'owner@example.invalid', GIT_COMMITTER_NAME: 'Test Owner', GIT_COMMITTER_EMAIL: 'owner@example.invalid' };
// A project with a pre-push guard, one editing session that is ready, and a file of its own in
// its workspace that is in no commit. Publishing pushes nowhere: git's push and gh are stand-ins.
// folders: its fake Claude Code keeps each conversation with the folder it was had in (see the fake).
function editing(t, { folders = false } = {}) {
  const p = project(t), fake = fakeClis(p.parent);
  if (folders) { const config = path.join(fake.dir, 'fake.json'); fs.writeFileSync(config, JSON.stringify({ ...JSON.parse(fs.readFileSync(config, 'utf8')), folders: true })); }
  environment(t, { ...fake.env, ...owner, HOME: p.parent });
  assert.equal(cli(p.root, ['init', '--yes'], fake.env).status, 0);
  fs.mkdirSync(path.join(p.root, '.githooks')); fs.writeFileSync(path.join(p.root, '.githooks/pre-push'), '#!/bin/sh\nexit 0\n', { mode: 0o755 }); git(p.root, ['config', 'core.hooksPath', '.githooks']);
  git(p.root, ['add', '.']); git(p.root, ['commit', '-m', 'Configure checks']);
  const r = cli(p.root, ['run', 'Normalize coupons', '--yes'], fake.env); assert.equal(r.json.state, 'ready', r.stdout);
  const workspace = path.join(p.parent, 'sample app.elu-code', '1');
  assert.equal(readTask(projectFolder(p.root), '1').worktree, workspace);
  fs.writeFileSync(path.join(workspace, 'notes.txt'), 'kept\n');
  return { ...p, fake, workspace };
}
function standIns(t, p) {
  git(p.root, ['remote', 'add', 'origin', 'https://github.com/example/sample.git']);
  const actualGit = findBin('git'), calls = path.join(p.parent, 'publication.jsonl');
  fs.writeFileSync(path.join(p.fake.dir, 'git'), `#!${process.execPath}\nimport fs from 'node:fs';import {spawnSync} from 'node:child_process';const args=process.argv.slice(2);if(args.includes('push')){fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify({kind:'push',args})+'\\n');process.exit(0);}const r=spawnSync(${JSON.stringify(actualGit)},args,{stdio:'inherit'});process.exit(r.status??1);\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(p.fake.dir, 'gh'), `#!${process.execPath}\nimport {spawnSync} from 'node:child_process';const args=process.argv.slice(2);if(args[0]==='repo')console.log(JSON.stringify({nameWithOwner:'example/sample',defaultBranchRef:{name:'main'},url:'https://github.com/example/sample'}));else if(args[1]==='list')console.log('[]');else if(args[1]==='view'){const r=spawnSync(${JSON.stringify(actualGit)},['-C',${JSON.stringify(p.root)},'rev-parse','feat/task-1'],{encoding:'utf8'});console.log(JSON.stringify({url:'https://github.com/example/sample/pull/1',isDraft:true,headRefOid:r.stdout.trim()}));}else console.log('https://github.com/example/sample/pull/1');\n`, { mode: 0o755 });
  return () => fs.readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line));
}
// The turns Claude Code was started for, and where it keeps the conversations of a folder.
const turns = p => fs.readFileSync(path.join(p.parent, 'calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(row => row.vendor === 'claude' && row.args.includes('-p'));
const kept = (p, folder) => path.join(p.fake.env.CLAUDE_CONFIG_DIR, 'projects', fs.realpathSync(folder).replace(/[^A-Za-z0-9]/g, '-'));
// The session as Git sees it in its workspace: its branch, and what it changed and added.
function works(workspace) {
  assert.equal(git(workspace, ['branch', '--show-current']), 'feat/task-1');
  const changed = git(workspace, ['status', '--porcelain']);
  assert.match(changed, /src\/coupon\.mjs/); assert.match(changed, /notes\.txt/);
  assert.equal(fs.readFileSync(path.join(workspace, 'notes.txt'), 'utf8'), 'kept\n');
}

test('a renamed project brings its editing session\'s workspace beside it, and the session goes on and publishes from there', { timeout: 120000 }, async t => {
  const p = editing(t, { folders: true });
  const conversation = readTask(projectFolder(p.root), '1').sessions.lead.id;
  const moved = path.join(p.parent, 'renamed app'); fs.renameSync(p.root, moved);
  const repo = projectFolder(moved), workspace = path.join(p.parent, 'renamed app.elu-code', '1');
  const task = readTask(repo, '1');
  assert.equal(task.worktree, workspace);
  assert.equal(fs.existsSync(workspace), true, 'the workspace is where the record names it');
  assert.equal(fs.existsSync(p.workspace), false, 'and not left where it was');
  works(workspace);
  assert.ok(git(moved, ['worktree', 'list', '--porcelain']).split('\n').includes(`worktree ${workspace}`), 'the project knows its workspace there');
  assert.equal(task.hooksDirectory, path.join(repo.state, 'tasks', '1', 'hooks'), 'its push guards are read from the moved project');
  // Its checks run in it, and the owner's next message to it goes on there.
  const check = cli(moved, ['check', '1'], p.fake.env); assert.equal(check.status, 0, check.stdout + check.stderr);
  const controller = new ProjectController(repo); controller.draftConfig.checks = [];
  const before = turns(p).length, again = await controller.ask('Also trim the spaces around the code.', '1').finished;
  assert.notEqual(again.state, 'blocked', JSON.stringify(again.error));
  // In its own Claude Code conversation, carried to the folder it works in now.
  const ran = turns(p).slice(before);
  assert.equal(ran[0].args[ran[0].args.indexOf('--resume') + 1], conversation, JSON.stringify(ran.map(row => row.args.filter(arg => /^--(resume|session-id)$/.test(arg)))));
  assert.equal(fs.existsSync(path.join(kept(p, workspace), `${conversation}.jsonl`)), true);
  assert.equal(readTask(repo, '1').worktree, workspace);
  works(workspace);
  // It publishes from there, its push guards kept again for where the project is now.
  const calls = standIns(t, { ...p, root: moved });
  const preview = await preparePublish(repo, readTask(repo, '1'));
  const dispatcher = fs.readFileSync(path.join(repo.state, 'tasks', '1', 'hooks', 'pre-push'), 'utf8');
  assert.ok(dispatcher.includes(JSON.stringify(path.join(repo.state, 'tasks', '1', 'hooks'))) && !dispatcher.includes(p.root + path.sep), 'the guards name the moved project only');
  const done = await publish(repo, readTask(repo, '1'), preview.confirmationId); assert.equal(done.pushed, true);
  const push = calls().find(row => row.kind === 'push');
  assert.ok(push.args.includes(`core.hooksPath=${path.join(repo.state, 'tasks', '1', 'hooks')}`), push.args.join(' '));
});

test('a project renamed and then renamed back has its workspace back beside it', { timeout: 120000 }, async t => {
  const p = editing(t);
  const moved = path.join(p.parent, 'renamed app'), workspace = path.join(p.parent, 'renamed app.elu-code', '1');
  fs.renameSync(p.root, moved);
  assert.equal(readTask(projectFolder(moved), '1').worktree, workspace);
  assert.equal(JSON.parse(fs.readFileSync(path.join(projectFolder(moved).state, 'tasks', '1', 'task.json'), 'utf8')).worktree, workspace, 'its record names where it is now');
  fs.renameSync(moved, p.root);
  const repo = projectFolder(p.root);
  assert.equal(readTask(repo, '1').worktree, p.workspace);
  assert.equal(fs.existsSync(workspace), false);
  works(p.workspace);
  assert.ok(git(p.root, ['worktree', 'list', '--porcelain']).split('\n').includes(`worktree ${p.workspace}`));
});

test('a project moved with its workspaces beside it has Git\'s links between them mended', { timeout: 120000 }, async t => {
  const p = editing(t);
  const into = path.join(p.parent, 'elsewhere'); fs.mkdirSync(into);
  fs.renameSync(p.root, path.join(into, 'sample app')); fs.renameSync(path.dirname(p.workspace), path.join(into, 'sample app.elu-code'));
  const repo = projectFolder(path.join(into, 'sample app')), workspace = path.join(into, 'sample app.elu-code', '1');
  assert.equal(readTask(repo, '1').worktree, workspace);
  works(workspace);
  assert.ok(git(repo.root, ['worktree', 'list', '--porcelain']).split('\n').includes(`worktree ${workspace}`));
});

test('a copy of a project leaves the original\'s workspace where it is, still the original\'s', { timeout: 120000 }, async t => {
  const p = editing(t);
  const copy = path.join(p.parent, 'copied app'); fs.cpSync(p.root, copy, { recursive: true, verbatimSymlinks: true });
  const repo = projectFolder(copy);
  assert.equal(readTask(repo, '1').worktree, path.join(p.parent, 'copied app.elu-code', '1'));
  assert.equal(fs.existsSync(path.join(p.parent, 'copied app.elu-code', '1')), false);
  works(p.workspace);
  assert.equal(readTask(projectFolder(p.root), '1').worktree, p.workspace);
  assert.ok(git(p.root, ['worktree', 'list', '--porcelain']).split('\n').includes(`worktree ${p.workspace}`));
});

// A conversation, its fake Claude Code keeping each of its conversations with the folder it was
// had in, as the real one does (folders, see the fake).
function conversing(t) {
  const p = project(t), fake = fakeClis(p.parent, { mode: 'answer' }), config = path.join(fake.dir, 'fake.json');
  fs.writeFileSync(config, JSON.stringify({ ...JSON.parse(fs.readFileSync(config, 'utf8')), folders: true }));
  environment(t, { ...fake.env, ...owner, HOME: p.parent });
  const controller = new ProjectController(projectFolder(p.root)); controller.draftConfig.checks = [];
  return { ...p, fake, controller };
}
const replies = (repo, task) => conversationEntries(repo, task).filter(row => row.lead).map(row => row.text);
const alarms = task => (task.messages ?? []).filter(row => row.from === 'ELU' && /could not|not found|again/i.test(row.text ?? ''));

test('a renamed project\'s conversation reads its older runs\' logs and goes on in its own Claude Code conversation there', { timeout: 120000 }, async t => {
  const p = conversing(t);
  const first = await p.controller.ask('What does normalize do?').finished;
  assert.equal(first.state, 'answered', JSON.stringify(first.error));
  const second = await p.controller.ask('And what does it return?', first.id).finished;
  assert.equal(second.state, 'answered', JSON.stringify(second.error));
  const was = readTask(p.controller.repo, first.id), session = was.sessions.lead.id, said = replies(p.controller.repo, was), spent = runSpends(was);
  assert.equal(said.length, 2);
  const there = kept(p, p.root);
  const moved = path.join(p.parent, 'renamed app'); fs.renameSync(p.root, moved);
  const repo = projectFolder(moved), task = readTask(repo, first.id);
  // Its runs' logs moved with its record, and are read from there: the chat, the session's logs and what each run spent.
  assert.deepEqual(task.runs.map(run => path.dirname(run.logFile)), task.runs.map(() => taskDir(repo, first.id)));
  assert.deepEqual(replies(repo, task), said);
  assert.equal(taskDetails(repo, first.id).logs.length, task.runs.length);
  assert.deepEqual(runSpends(task), spent);
  // Its next message goes on in the same Claude Code conversation, now kept with the folder it is in.
  const controller = new ProjectController(repo); controller.draftConfig.checks = [];
  const before = turns(p).length;
  const again = await controller.ask('Is it safe to call twice?', first.id).finished;
  assert.equal(again.state, 'answered', JSON.stringify(again.error));
  const ran = turns(p).slice(before);
  assert.equal(ran.length, 1, JSON.stringify(ran.map(row => row.args.filter(arg => /^--(resume|session-id)$/.test(arg)))));
  assert.equal(ran[0].args[ran[0].args.indexOf('--resume') + 1], session);
  assert.equal(fs.existsSync(path.join(kept(p, moved), `${session}.jsonl`)), true);
  assert.equal(fs.existsSync(path.join(there, `${session}.jsonl`)), true, 'the one it was had in is left as it was');
  assert.deepEqual(alarms(readTask(repo, first.id)), []);
  assert.equal(replies(repo, readTask(repo, first.id)).length, 3);
});

test('a conversation Claude Code no longer has starts again from the chat, and the chat says nothing of it', { timeout: 120000 }, async t => {
  const p = conversing(t);
  const first = await p.controller.ask('What does normalize do?').finished;
  assert.equal(first.state, 'answered', JSON.stringify(first.error));
  assert.equal(fs.existsSync(kept(p, p.root)), true);
  fs.rmSync(path.join(p.fake.env.CLAUDE_CONFIG_DIR, 'projects'), { recursive: true, force: true });
  const before = turns(p).length;
  const again = await p.controller.ask('And what does it return?', first.id).finished;
  assert.equal(again.state, 'answered', JSON.stringify(again.error));
  const ran = turns(p).slice(before);
  assert.ok(ran[0].args.includes('--resume'), 'it was to go on in its conversation');
  assert.ok(ran.at(-1).args.includes('--session-id') && !ran.at(-1).args.includes('--resume'), 'and started a new one');
  const inputs = fs.readFileSync(path.join(p.parent, 'inputs.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.match(inputs.at(-1).input, /What does normalize do\?/, 'given the chat');
  const task = readTask(p.controller.repo, first.id);
  assert.equal(task.error ?? null, null);
  assert.deepEqual(alarms(task), []);
  assert.equal(replies(p.controller.repo, task).length, 2);
  // The new conversation is the one its next message goes on in.
  const next = turns(p).length, third = await p.controller.ask('Is it safe to call twice?', first.id).finished;
  assert.equal(third.state, 'answered', JSON.stringify(third.error));
  assert.equal(turns(p).slice(next).length, 1);
  assert.ok(turns(p).at(-1).args.includes('--resume'));
});

test('elu open on a moved project\'s conversation opens its Claude Code conversation where the session works now', { timeout: 120000 }, async t => {
  const p = conversing(t);
  const first = await p.controller.ask('What does normalize do?').finished;
  assert.equal(first.state, 'answered', JSON.stringify(first.error));
  const session = readTask(p.controller.repo, first.id).sessions.lead.id;
  const moved = path.join(p.parent, 'renamed app'); fs.renameSync(p.root, moved);
  const opened = cli(moved, ['open', first.id], p.fake.env);
  assert.equal(opened.status, 0, opened.stdout + opened.stderr);
  assert.ok(opened.json.command.includes(session), opened.json.command);
  assert.equal(fs.existsSync(path.join(kept(p, moved), `${session}.jsonl`)), true);
});
