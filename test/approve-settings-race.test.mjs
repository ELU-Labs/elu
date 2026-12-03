import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { temp, fakeClis, autoApprove } from './helpers.mjs';
import { ProjectController } from '../lib/projects.mjs';
import { projectFolder } from '../lib/workspace.mjs';
import { changeSettings, readTask } from '../lib/state.mjs';

function environment(t, values) {
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]])); Object.assign(process.env, values);
  t.after(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
}

// The owner approves a chat's Task and, while its editing workspace is made, sets a spending
// limit. The edit starts with that limit: the record it starts from is read after the change.
test('a setting changed while an approved Task prepares its workspace goes into the edit', async t => {
  const parent = temp(t), fake = fakeClis(parent, { mode: 'answer' }), root = path.join(parent, 'project'); fs.mkdirSync(root);
  environment(t, { ...fake.env, GIT_AUTHOR_NAME: 'Test Owner', GIT_AUTHOR_EMAIL: 'owner@example.invalid', GIT_COMMITTER_NAME: 'Test Owner', GIT_COMMITTER_EMAIL: 'owner@example.invalid' });
  const controller = autoApprove(new ProjectController(projectFolder(root)));
  const question = await controller.ask('Can I add agents?').finished;
  fakeClis(parent, { mode: 'scaffold' });
  const real = fs.mkdirSync; let changed = 0;
  t.mock.method(fs, 'mkdirSync', function (dir, ...rest) {
    let state = null; try { state = readTask(controller.repo, question.id).state; } catch { state = null; }
    if (!changed && state === 'preparing' && String(dir).endsWith('.elu-code')) { changed++; changeSettings(controller.repo, question.id, task => { task.budgetUsd = 5; }); }
    return real.call(this, dir, ...rest);
  });
  const edit = await controller.ask('Create a normalizer and its tests', question.id).finished;
  assert.equal(changed, 1, 'the limit was set while the workspace was prepared');
  assert.equal(edit.kind, undefined);
  assert.equal(edit.budgetUsd, 5);
  assert.equal(readTask(controller.repo, question.id).budgetUsd, 5);
});
