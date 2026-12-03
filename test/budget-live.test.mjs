import test from 'node:test';
import assert from 'node:assert/strict';
import { liveSpend } from '../lib/budget.mjs';
import { codexTokens, pricedSpend } from '../lib/agent-spend.mjs';

// A Codex turn that goes on with a long-context thread: Codex may begin it with the thread's
// total as the turn before left it, its last request that turn's. The live /budget spend counts
// only the turn's own requests, at the long rate only for those whose prompt reached it.
const model = 'gpt-6.1-terra', at = Date.parse('2026-12-02T00:00:00Z');
const usage = (input, cached, output) => ({ input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: 0, output_tokens: output, reasoning_output_tokens: 0 });
const plus = (a, b) => usage(a.input_tokens + b.input_tokens, a.cached_input_tokens + b.cached_input_tokens, a.output_tokens + b.output_tokens);
const cost = (raw, long) => pricedSpend({ vendor: 'codex', model, costUsd: null, tokens: codexTokens(raw), longTokens: long ? codexTokens(raw) : null, started: true }, at).costUsd;
// The thread as the turn before left it: its total, and its last request, whose prompt of 300,000 is past the long size (272,001).
const thread = usage(1_000_000, 900_000, 20_000), previous = usage(300_000, 290_000, 2_000), had = codexTokens(thread);
const close = (actual, expected, message) => assert.ok(Math.abs(actual - expected) < 1e-9, `${message}: ${actual} against ${expected}`);
const see = rows => { const meter = liveSpend('codex', { model, at, before: had }); return rows.map(row => meter.see({ type: 'thread.token_usage', ...row })); };

test('a Codex turn that begins with the thread\'s total does not count the turn before\'s long request', () => {
  assert.ok(cost(previous, true) > 0.05, 'the turn before\'s request costs something at the long rate');
  // Then a long request of its own.
  const own = usage(305_000, 300_000, 1_500), [first, second] = see([{ total: thread, last: previous }, { total: plus(thread, own), last: own }]);
  close(first, 0, 'nothing spent yet'); close(second, cost(own, true), 'its own long request');
  // Then a short one, after a compaction: its own request at the short rate, not the turn before's at the long one.
  const short = usage(50_000, 40_000, 1_000), [replayed, after] = see([{ total: thread, last: previous }, { total: plus(thread, short), last: short }]);
  close(replayed, 0, 'nothing spent yet'); close(after, cost(short, false), 'its own short request');
});

test('a Codex turn whose first row is its own long request counts it at the long rate', () => {
  const own = usage(305_000, 300_000, 1_500), [spent] = see([{ total: plus(thread, own), last: own }]);
  close(spent, cost(own, true), 'its own long request');
});
