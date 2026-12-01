import test from 'node:test';
import assert from 'node:assert/strict';
import { project, fakeClis, vendorPath } from './helpers.mjs';
import { modelChoices, modelName, modelWords } from '../lib/models.mjs';

function environment(t, values) {
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]])); Object.assign(process.env, values);
  t.after(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
}
// A computer with the stand-in claude on PATH and nothing else.
function claudeOnly(t) {
  const p = project(t), fake = fakeClis(p.parent, { mode: 'answer' }), only = vendorPath(p.parent, fake.dir, ['claude']);
  environment(t, { ...fake.env, PATH: only.PATH, HOME: p.parent });
}

// /model NAME message from another computer: the computer that runs the session read every
// session's record each time it asked a model's name, and tried every run of words the message
// starts with, so a 200-word note held its connection for minutes and it dropped off the network.
test('a long message after a model\'s name is not read as a name: no more words are tried than the longest name has', t => {
  claudeOnly(t);
  const choices = modelChoices(), longest = Math.max(2, ...choices.map(row => String(modelName(row.model) ?? "").split(/\s+/).length));
  let asked = 0;
  const label = row => { asked += 1; return modelName(row.model); };
  const note = Array.from({ length: 200 }, (_, index) => `word${index}`);
  const named = modelWords(['sonnet', ...note], { label });
  assert.deepEqual([named.choice.vendor, named.choice.model, named.count], ['claude', 'sonnet', 1]);
  assert.ok(asked <= choices.length * (longest + 1), `${asked} names asked for ${choices.length} models`);
  // A Claude model and its version is still read as one name, with the words after it left.
  const versioned = modelWords(['opus', '5.5', 'And', 'the', 'tests', ...note], { label });
  assert.deepEqual([versioned.choice.vendor, versioned.choice.model, versioned.count], ['claude', 'claude-opus-5-5', 2]);
  // Words that name no model still say what the first one is.
  assert.throws(() => modelWords(['For', 'the', 'next', ...note], { label }), /^Error: No model named For\./);
});
