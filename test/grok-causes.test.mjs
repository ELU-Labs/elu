import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as grok from '../lib/adapters/grok.mjs';
import { ADAPTERS } from '../lib/adapters/index.mjs';
import { atomic, personalDirectory } from '../lib/util.mjs';
import { project, fakeClis, temp } from './helpers.mjs';
import { ProjectController } from '../lib/projects.mjs';
import { projectFolder } from '../lib/workspace.mjs';
import { readTask } from '../lib/state.mjs';
import { overloadClock } from '../lib/runner.mjs';
import { stopLine } from '../lib/stop-line.mjs';

// Why a Grok Build turn failed, headless and over ACP: the cause is read from the vendor's
// words for the failure, and a cause ELU acts on (an overload tried again, a prompt too long
// given again without the carried work, a limit held) is never read as a lapsed sign-in.
function environment(t, values) {
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]])); Object.assign(process.env, values);
  t.after(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
}
const TOO_LONG = "This model's maximum prompt length is 256000 but the request contains 391234 tokens.";
const error = message => JSON.stringify({ type: 'error', message });
const streamed = message => [{ type: 'thought', data: 'x' }, { type: 'error', message }].map(row => JSON.stringify(row)).join('\n');

test('Grok Build: a prompt too long or a tokens rate limit is no sign-in, headless', t => {
  assert.equal(grok.classify(error(TOO_LONG)), 'too-long');
  assert.equal(grok.classify(streamed(TOO_LONG)), 'too-long');
  const failed = (() => { try { grok.parse(streamed(TOO_LONG)); } catch (e) { return e; } })();
  assert.match(failed.message, /could not finish/); assert.equal(failed.details.cause, 'too-long');
  // The chat's line for that turn never tells the owner to sign in.
  const logFile = path.join(temp(t), 'lead.log'); fs.writeFileSync(logFile, `${streamed(TOO_LONG)}\n`);
  const said = stopLine({ id: 't', kind: 'conversation', state: 'blocked', error: { message: failed.message, ...failed.details, logFile }, runs: [{ role: 'lead', vendor: 'grok', logFile }] });
  assert.doesNotMatch(said.text, /sign|signed out/i, said.text);
  assert.equal(grok.classify(error('Rate limit exceeded: tokens per minute limit reached')), 'rate-limit');
  assert.equal(grok.classify(error('max_tokens is too large for this model')), 'unknown');
  // A sign-in in words that say so is still one.
  for (const message of ['Not logged in. Run grok login.', '401 Unauthorized', 'Invalid token', 'OAuth token has expired', 'Authentication failed']) assert.equal(grok.classify(error(message)), 'auth', message);
  assert.equal(grok.classify(error('503 Service Unavailable: the model is overloaded')), 'overloaded');
  assert.equal(grok.classify(error('Usage limit reached for your subscription')), 'quota');
});

// A stand-in ACP grok: initialize, authenticate and session/new answer; session/prompt answers
// with what inject.json says (a JSON-RPC error, or a stop reason with no answer).
const STANDIN = `
import fs from 'node:fs'; import path from 'node:path'; import readline from 'node:readline';
const here = path.dirname(process.argv[1]); const inject = JSON.parse(fs.readFileSync(path.join(here, 'inject.json'), 'utf8'));
const send = v => process.stdout.write(JSON.stringify(v) + '\\n');
if (!process.argv.includes('stdio')) { console.log('grok 1.0.77'); process.exit(0); }
for await (const line of readline.createInterface({ input: process.stdin })) {
  let row; try { row = JSON.parse(line); } catch { continue; }
  if (row.id === undefined) continue;
  const reply = result => send({ jsonrpc: '2.0', id: row.id, result });
  if (row.method === 'initialize') reply({ protocolVersion: 1, agentCapabilities: {}, authMethods: [{ id: 'cached_token' }] });
  else if (row.method === 'authenticate') reply({});
  else if (row.method === 'session/new') reply({ sessionId: '12345678-1234-4234-8234-123456789abc' });
  else if (row.method === 'session/prompt') { if (inject.error) send({ jsonrpc: '2.0', id: row.id, error: inject.error }); else reply({ stopReason: inject.stopReason }); }
  else send({ jsonrpc: '2.0', id: row.id, error: { code: -32601, message: 'Method not found' } });
}`;

test('Grok Build over ACP: a failed prompt carries the cause its error names, as headless', async t => {
  const dir = temp(t);
  environment(t, { XDG_CONFIG_HOME: path.join(dir, 'personal') });
  const home = path.join(dir, 'home'); fs.mkdirSync(path.join(home, '.grok'), { recursive: true });
  fs.writeFileSync(path.join(home, '.grok', 'auth.json'), '{}\n', { mode: 0o600 });
  const binDir = path.join(dir, 'bin'); fs.mkdirSync(binDir); const bin = path.join(binDir, 'grok');
  fs.writeFileSync(bin, `#!${process.execPath}\n${STANDIN}`, { mode: 0o755 });
  const repo = path.join(dir, 'repo'); fs.mkdirSync(repo);
  for (const args of [['init', '-q', '--initial-branch=main'], ['config', 'user.name', 'T'], ['config', 'user.email', 't@example.invalid']]) spawnSync('git', ['-C', repo, ...args]);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n'); spawnSync('git', ['-C', repo, 'add', '.']); spawnSync('git', ['-C', repo, 'commit', '-qm', 'init']);
  atomic(path.join(personalDirectory(), 'conformance', 'grok.json'), { v: 1, bin, version: '1.0.77', steps: Object.fromEntries(grok.conformance.map(step => [step.id, 'pass'])), relay: true, at: new Date().toISOString() });
  const env = { PATH: `${binDir}${path.delimiter}${process.env.PATH}`, HOME: home, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, TMPDIR: dir };
  const role = { vendor: 'grok', access: 'edit', writablePaths: ['.'], commands: [], network: 'off', maxCostUsd: null, timeoutSeconds: 120 };
  const cases = [
    ['overloaded', { error: { code: -32603, message: 'Internal error: xAI API error 529: the service is overloaded, please try again later' } }],
    ['overloaded', { error: { code: -32000, message: '503 Service Unavailable: the model is overloaded' } }],
    ['rate-limit', { error: { code: -32000, message: '429 Too Many Requests: rate limit exceeded' } }],
    ['quota', { error: { code: -32000, message: 'Your usage limit has been reached for this billing period' } }],
    ['too-long', { error: { code: -32000, message: TOO_LONG } }],
    // The words may be in the error's data only.
    ['rate-limit', { error: { code: -32603, message: 'Internal error', data: { status: 429, detail: 'Too Many Requests' } } }],
    ['unknown', { error: { code: -32603, message: "Couldn't start session: boom" } }],
  ];
  let n = 0;
  for (const [cause, inject] of cases) {
    fs.writeFileSync(path.join(binDir, 'inject.json'), JSON.stringify(inject));
    const failed = await grok.run({ bin, role, mode: 'ask', cwd: repo, env, logFile: path.join(dir, `run-${n++}.log`), timeoutSeconds: 30, prompt: 'Reply done.' }).then(() => null, e => e);
    assert.match(failed?.message ?? '', /could not finish/, inject.error.message);
    assert.equal(failed.details.cause, cause, inject.error.message);
  }
  // A turn that stopped early with no cause in its stop reason still says it stopped early.
  fs.writeFileSync(path.join(binDir, 'inject.json'), JSON.stringify({ stopReason: 'max_tokens' }));
  const stopped = await grok.run({ bin, role, mode: 'ask', cwd: repo, env, logFile: path.join(dir, 'stopped.log'), timeoutSeconds: 30, prompt: 'Reply done.' }).then(() => null, e => e);
  assert.match(stopped.message, /stopped early \(max_tokens\)/); assert.equal(stopped.details.cause, undefined);
});

// The repository's fake grok behind a proxy that answers the first session/prompt (over ACP)
// or the first headless launch with an overloaded error.
const PROXY = `
import fs from 'node:fs'; import path from 'node:path'; import readline from 'node:readline'; import { spawn, spawnSync } from 'node:child_process';
const here = path.dirname(process.argv[1]), orig = path.join(here, 'orig', 'grok'), args = process.argv.slice(2);
const plan = JSON.parse(fs.readFileSync(path.join(here, 'plan.json'), 'utf8'));
const count = file => { const f = path.join(here, file); const n = fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\\n').filter(Boolean).length : 0; fs.appendFileSync(f, n + '\\n'); return n; };
const acp = args.includes('agent') && args.includes('stdio');
if (!acp) {
  if (args.includes('--output-format') && count('headless.txt') < plan.headlessFails) { console.log(JSON.stringify({ type: 'error', message: plan.message })); process.exit(1); }
  const r = spawnSync(orig, args, { stdio: 'inherit' }); process.exit(r.status ?? 1);
}
const child = spawn(orig, args, { stdio: ['pipe', 'pipe', 'inherit'] });
readline.createInterface({ input: child.stdout }).on('line', line => process.stdout.write(line + '\\n'));
child.on('close', code => process.exit(code ?? 0));
for await (const line of readline.createInterface({ input: process.stdin })) {
  let row = null; try { row = JSON.parse(line); } catch {}
  if (row?.method === 'session/prompt' && count('prompts.txt') < plan.acpFails) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: row.id, error: { code: -32603, message: plan.message } }) + '\\n'); continue; }
  child.stdin.write(line + '\\n');
}
child.stdin.end();`;

for (const relay of [true, false]) test(`a Grok Build Ask turn whose first try is overloaded is tried again, ${relay ? 'over ACP' : 'headless'}`, { timeout: 60000 }, async t => {
  const kept = overloadClock.waits; overloadClock.waits = [300, 300, 300]; t.after(() => { overloadClock.waits = kept; });
  const p = project(t), fake = fakeClis(p.parent, { mode: 'answer' });
  environment(t, { ...fake.env, HOME: p.parent, GIT_AUTHOR_NAME: 'Test Owner', GIT_AUTHOR_EMAIL: 'owner@example.invalid', GIT_COMMITTER_NAME: 'Test Owner', GIT_COMMITTER_EMAIL: 'owner@example.invalid' });
  const controller = new ProjectController(projectFolder(p.root)); Object.assign(controller.draftConfig.roles.lead, { vendor: 'grok', maxCostUsd: null });
  fs.mkdirSync(path.join(p.parent, '.grok')); fs.writeFileSync(path.join(p.parent, '.grok', 'auth.json'), '{}\n', { mode: 0o600 });
  const bin = path.join(fake.dir, 'grok'), origDir = path.join(fake.dir, 'orig'); fs.mkdirSync(origDir);
  fs.renameSync(bin, path.join(origDir, 'grok')); fs.copyFileSync(path.join(fake.dir, 'fake.json'), path.join(origDir, 'fake.json'));
  fs.writeFileSync(bin, `#!${process.execPath}\n${PROXY}`, { mode: 0o755 });
  fs.writeFileSync(path.join(fake.dir, 'plan.json'), JSON.stringify({ acpFails: relay ? 1 : 0, headlessFails: relay ? 0 : 1, message: '503 Service Unavailable: the model is overloaded' }));
  atomic(path.join(personalDirectory(), 'conformance', 'grok.json'), { v: 1, bin, version: '1.0.77', steps: Object.fromEntries(ADAPTERS.grok.conformance.map(step => [step.id, relay || step.id !== 'relay' ? 'pass' : 'fail'])), relay, at: new Date().toISOString() });
  const lines = file => { const f = path.join(fake.dir, file); return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).length : 0; };
  const asked = controller.ask('Reply done with the summary "ran it".', null, { permissions: 'ask' });
  const task = await asked.finished.catch(() => readTask(controller.repo, '1'));
  assert.equal(task.state, 'answered', JSON.stringify(task.error));
  assert.equal(relay ? lines('prompts.txt') : lines('headless.txt'), 2, 'asked twice');
  assert.deepEqual((task.messages ?? []).filter(row => row.from === 'ELU' && row.line).map(row => row.text), ['Grok Build was overloaded. Tried again once.']);
});
