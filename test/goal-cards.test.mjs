import test from 'node:test';
import assert from 'node:assert/strict';
import { clockTime, taskCard, taskGoals, taskPlace } from '../lib/terminal-plan.mjs';
import { visible } from '../lib/terminal-visuals.mjs';

// A new goal from /done (Keep open, new goal) changed the Task in place (lib/plan.mjs setGoal):
// the chat drew its one card where the Task was proposed, under the first run's reply, now with
// the new goal, and the earlier goal was shown nowhere. Each goal now shows where it was set.
const at = minutes => new Date(Date.UTC(2026, 11, 3, 6, 50 + minutes)).toISOString();
const PLAN = { id: 't1', session: '4', revision: 1, title: 'Uppercase coupons', description: 'Make normalize return upper case.', goal: 'Coupon codes compare equal whatever their case.', objectives: ['normalize returns the code in upper case', 'The coupon test passes'], priority: 'medium', severity: 'low', state: 'done', by: 'lead', proposedAt: at(1), approvedAt: at(1), rejectedAt: null, doneAt: at(2), subtasks: [], met: [1, 2], criteria: [] };
// As setGoal leaves it: the earlier goal kept in goals with the time it was replaced.
const changed = (plan, goal, objectives, when) => ({ ...plan, goals: [...(plan.goals ?? []), { at: when, goal: plan.goal, objectives: [...plan.objectives], met: [...plan.met], state: plan.state }], goal, objectives, met: [], state: 'approved', doneAt: null, goalAt: when, revision: plan.revision + 1 });
const card = (plan, options = {}) => visible(taskCard(plan, { width: 70, colour: false, now: Date.parse(at(30)), ...options }));

test('a Task whose goal he changed shows the earlier goal where it was, as it was, and the new one where he set it', () => {
  const plan = changed(PLAN, 'Coupons ignore surrounding spaces', ['normalize removes the spaces', 'a test covers the spaces'], at(4));
  const entries = [{ role: 'You', at: at(0), text: 'check the coupon tests' }, { role: 'Fable', lead: true, at: at(1), text: 'Updated coupon normalization.' }, { role: 'You', at: at(5), text: 'Coupons ignore surrounding spaces / normalize removes the spaces / a test covers the spaces' }, { role: 'Fable', lead: true, at: at(6), text: 'Trimmed.' }];
  const cards = taskGoals(plan);
  assert.equal(cards.length, 2);
  // The earlier goal: under the reply that proposed it, with what was met of it then.
  assert.equal(taskPlace(entries, cards[0].plan), 2);
  const earlier = card(cards[0].plan, { until: cards[0].until });
  assert.match(earlier, new RegExp(`^Task · goal until ${clockTime(Date.parse(at(4)), Date.parse(at(30)))}\\nUppercase coupons\\nGoal: Coupon codes compare equal whatever their case\\.\\nObjectives\\n  ✓ 1\\. normalize returns the code in upper case\\n  ✓ 2\\. The coupon test passes$`), earlier);
  // The Task now: where the new goal was set, after the first reply, with the new goal.
  assert.equal(cards[1].until, null);
  assert.equal(taskPlace(entries, cards[1].plan), 2);
  const now = card(plan);
  assert.match(now, /Goal: Coupons ignore surrounding spaces\nObjectives\n  · 1\. normalize removes the spaces\n  · 2\. a test covers the spaces/);
  assert.doesNotMatch(now, /Coupon codes compare equal/);
  // A goal set later than the first reply's next message sits after that message.
  const later = changed(PLAN, 'Coupons ignore surrounding spaces', ['normalize removes the spaces'], at(7));
  assert.deepEqual(taskGoals(later).map(row => taskPlace(entries, row.plan)), [2, 4]);
  // Twice: each earlier goal from when it was set to when it was replaced.
  const twice = changed({ ...plan, met: [1] }, 'Coupons are at most 12 characters', ['normalize cuts at 12'], at(8)), three = taskGoals(twice);
  assert.deepEqual(three.map(row => [row.plan.goal, row.until]), [[PLAN.goal, at(4)], ['Coupons ignore surrounding spaces', at(8)], ['Coupons are at most 12 characters', null]]);
  assert.deepEqual(three.map(row => taskPlace(entries, row.plan)), [2, 2, 4]);
  assert.match(card(three[1].plan, { until: three[1].until }), /  ✓ 1\. normalize removes the spaces\n  · 2\. a test covers the spaces$/);
});

test('a Task with one goal, or one that waits for approval, is one card where it was proposed, as before', () => {
  assert.deepEqual(taskGoals(PLAN), [{ plan: PLAN, until: null }]);
  const waiting = { ...changed(PLAN, 'x', ['y'], at(4)), state: 'proposed' };
  assert.deepEqual(taskGoals(waiting), [{ plan: waiting, until: null }]);
  // A goals list an earlier build wrote with no time is not drawn.
  const untimed = { ...PLAN, goals: [{ goal: 'old', objectives: ['a'], met: [] }] };
  assert.deepEqual(taskGoals(untimed), [{ plan: untimed, until: null }]);
});
