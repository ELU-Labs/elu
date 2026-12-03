import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as agy from '../lib/adapters/agy.mjs';
import { resultSchema } from '../lib/config.mjs';
import { stopLine } from '../lib/stop-line.mjs';
import { temp } from './helpers.mjs';

// Why an Antigravity turn failed is read from agy's own words for the failure (a JSON-RPC
// error, an error row, a line it printed, stderr), never from what the turn's work said: a
// file, a command or an answer that names a quota, a 429, a 529 or a sign-in is no failure.
function environment(t, values) {
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]])); Object.assign(process.env, values);
  t.after(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
}
const toolCall = (id, command) => ({ sessionUpdate: 'tool_call', toolCallId: id, title: `Run ${command}`, kind: 'execute', status: 'pending', rawInput: { command } });
const toolDone = (id, output) => ({ sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed', content: [{ type: 'content', content: { type: 'text', text: output } }] });
const say = text => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
// A stand-in `agy acp`: initialize, session/new and session/set_mode answer; session/prompt
// sends the scenario's session updates, then ends as it says: a crash, a stop reason, or a JSON-RPC error.
function standIn(dir, scenario) {
  const file = path.join(dir, 'agy');
  fs.writeFileSync(file, `#!${process.execPath}
const SC = ${JSON.stringify(scenario)};
const out = o => process.stdout.write(JSON.stringify(o) + '\\n');
require('readline').createInterface({ input: process.stdin }).on('line', line => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.method === 'initialize') out({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  else if (m.method === 'session/new') out({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'probe-session-1' } });
  else if (m.method === 'session/prompt') {
    for (const update of SC.updates) out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'probe-session-1', update } });
    if (SC.end === 'crash') setTimeout(() => process.exit(1), 50);
    else if (SC.end === 'stop') out({ jsonrpc: '2.0', id: m.id, result: { stopReason: SC.stopReason, _meta: { quota: { token_count: { input_tokens: 900, output_tokens: 30 } } } } });
    else if (SC.end === 'rpcError') out({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message: SC.message } });
  } else if (m.id !== undefined) out({ jsonrpc: '2.0', id: m.id, result: {} });
});
`, { mode: 0o700 });
  return file;
}

test('Antigravity over ACP: a failed turn takes its cause from the failure, never from the work\'s tool output or words', async t => {
  const base = temp(t);
  environment(t, { XDG_CONFIG_HOME: path.join(base, 'personal') });
  const ws = path.join(base, 'repo'); fs.mkdirSync(ws);
  const git = args => spawnSync('git', ['-C', ws, ...args], { encoding: 'utf8' });
  git(['init', '-q', '--initial-branch=main']); git(['config', 'user.name', 'T']); git(['config', 'user.email', 't@example.invalid']);
  fs.writeFileSync(path.join(ws, 'README.md'), '# repo\n'); git(['add', '.']); git(['commit', '-qm', 'init']);
  const schemaFile = path.join(base, 'schema.json'); fs.writeFileSync(schemaFile, JSON.stringify(resultSchema()));
  const lead = { vendor: 'agy', access: 'edit', network: 'off', commands: [], writablePaths: ['.'], timeoutSeconds: 900, maxCostUsd: null };
  const scenarios = {
    control: [{ updates: [toolCall('t1', 'npm test'), toolDone('t1', 'ok 1 - applies the coupon'), say('Looking at the tests.')], end: 'crash' }, 'unknown'],
    grep429: [{ updates: [toolCall('t1', 'rg -n "limit" src'), toolDone('t1', 'src/coupon.mjs:429:  if (count > limit) return null;'), say('Found it.')], end: 'crash' }, 'unknown'],
    quotaWord: [{ updates: [say('I will check how the coupon quota is computed.')], end: 'crash' }, 'unknown'],
    quotaCommand: [{ updates: [toolCall('t1', 'rg -n quota src')], end: 'crash' }, 'unknown'],
    line529: [{ updates: [toolCall('t1', 'rg -n "res.end" lib'), toolDone('t1', 'lib/server.js:529:  res.end();')], end: 'crash' }, 'unknown'],
    loginRequired: [{ updates: [toolCall('t1', 'cat README.md'), toolDone('t1', 'Login required to view the dashboard.')], end: 'crash' }, 'unknown'],
    tooLongSource: [{ updates: [toolCall('t1', 'grep -n TOO_LONG lib/util.mjs'), toolDone('t1', '48:export const TOO_LONG = /prompt is too long|input is too long/i;')], end: 'crash' }, 'unknown'],
    // A stop whose answer's _meta counts tokens under "quota", after words about a quota.
    maxTokens: [{ updates: [say('The quota check lives in src/limits.mjs.')], end: 'stop', stopReason: 'max_tokens' }, 'unknown'],
    // agy's own error for the prompt is the cause, whatever the tool output before it said.
    overloadAfterQuota: [{ updates: [toolCall('t1', 'rg -n quota src'), toolDone('t1', 'src/limits.mjs:3: export const quota = 10;')], end: 'rpcError', message: '503 UNAVAILABLE: The model is overloaded. Please try again later.' }, 'overloaded'],
    quotaError: [{ updates: [toolCall('t1', 'npm test'), toolDone('t1', 'ok 1')], end: 'rpcError', message: 'RESOURCE_EXHAUSTED: quota exceeded' }, 'quota'],
  };
  let n = 0;
  for (const [name, [scenario, cause]] of Object.entries(scenarios)) {
    const dir = path.join(base, `bin-${name}`); fs.mkdirSync(dir);
    const bin = standIn(dir, scenario), logFile = path.join(base, `run-${n++}-${name}.log`);
    const failed = await agy.run({ bin, logFile, relay: true, approvals: null, cwd: ws, protectedPaths: ['.git'], commonDir: path.join(ws, '.git'), schemaFile, session: crypto.randomUUID(), role: lead, mode: 'ask', prompt: 'Look at the coupon code.' }).then(() => null, e => e);
    assert.ok(failed, name); assert.equal(failed.details.cause, cause, name);
    if (cause === 'unknown') {
      const task = { id: 't', kind: 'conversation', state: 'blocked', error: { message: failed.message, ...failed.details }, runs: [{ role: 'lead', vendor: 'agy', logFile: failed.details.logFile ?? logFile }] };
      assert.doesNotMatch(stopLine(task)?.text ?? '', /usage limit|rate limit|overloaded|sign/i, name);
    }
  }
});

test('Antigravity headless: the cause of a failed run is read from its error rows, plain lines and stderr only', () => {
  const step = (tool, output) => JSON.stringify({ event: 'step_update', step_update: { step_type: 'tool', state: 'DONE', tool_name: tool, tool_info: { name: tool, parameters: { CommandLine: 'rg -n quota src' }, output } } });
  const failedStep = (tool, message) => JSON.stringify({ event: 'step_update', step_update: { step_type: 'tool', state: 'ERROR', tool_name: tool, tool_info: { name: tool, error: { type: 'TOOL_ERROR', message } } } });
  const work = [JSON.stringify({ event: 'init', conversation_id: 'c1' }), step('run_command', 'src/limits.mjs:3: quota = 10\nlib/server.js:529: res.end();\nsrc/coupon.mjs:429: limit'), failedStep('view_file', 'Login required to view the dashboard: 429'), JSON.stringify({ event: 'step_update', step_update: { step_type: 'planner_response', text: 'The usage limit and RESOURCE_EXHAUSTED handling are in src/limits.mjs.' } })];
  assert.equal(agy.classify(work.join('\n')), 'unknown');
  assert.equal(agy.classify(work.join('\n'), { stderr: '' }), 'unknown');
  // The same work, then agy's own words for why it stopped.
  assert.equal(agy.classify(work.join('\n'), { stderr: 'Error: [503 UNAVAILABLE] The model is overloaded. Please try again later.' }), 'overloaded');
  assert.equal(agy.classify([...work, 'Error: [429 RESOURCE_EXHAUSTED] quota exceeded'].join('\n')), 'quota');
  assert.equal(agy.classify([...work, JSON.stringify({ event: 'result', result: { status: 'ERROR', response: 'quota 429', error: { message: 'authentication required' } } })].join('\n')), 'auth');
  assert.equal(agy.classify([...work, JSON.stringify({ event: 'error', message: 'the input token count 2000000 exceeds the maximum number of tokens allowed' })].join('\n')), 'too-long');
  // A row cut short is the work's own.
  assert.equal(agy.classify(`${step('run_command', 'quota').slice(0, 60)}"error": quota`), 'unknown');
  // Over ACP the log is JSON-RPC rows: an answer's error counts, an answer's _meta and every session update do not.
  const acp = [{ jsonrpc: '2.0', method: 'session/update', params: { update: toolDone('t1', 'src/coupon.mjs:429: quota') } }, { jsonrpc: '2.0', id: 4, result: { stopReason: 'max_tokens', _meta: { quota: { token_count: { input_tokens: 1 } } } } }].map(row => JSON.stringify(row));
  assert.equal(agy.classify(acp.join('\n')), 'unknown');
  assert.equal(agy.classify([...acp, JSON.stringify({ jsonrpc: '2.0', id: 5, error: { code: -32000, message: 'authentication required' } })].join('\n')), 'auth');
  // headless parse: a result's error is read as before.
  assert.throws(() => agy.parseOutput(JSON.stringify({ error: { message: 'authentication required' } })), error => error.details.cause === 'auth');
  assert.throws(() => agy.parseOutput(JSON.stringify({ error: 'RESOURCE_EXHAUSTED' })), error => error.details.cause === 'quota');
});
