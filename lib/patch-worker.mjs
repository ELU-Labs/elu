import { Worker, isMainThread, parentPort, workerData, SHARE_ENV } from 'node:worker_threads';
import { hash } from './util.mjs';

// What a session changed is read by Git (taskPatch in lib/projects.mjs), which runs a process
// for each question and waits for it. Asked on the window's own thread, every key and every
// draw waited for Git too: a long session's Changes count held the window up to a second each
// time it was read. It is read on a thread of its own instead, and the window takes the answer
// when it comes (readChanges). The thread lives as long as the window, and never keeps it open.

// The thread: one read at a time, in the order asked. digest: what the window holds already;
// the same changes again are not sent back, only that they are the same.
if (!isMainThread && workerData?.patchWorker === true) {
  const { taskPatch } = await import('./projects.mjs');
  parentPort.on('message', ({ id, repo, task, pages, digest }) => {
    try {
      const changes = taskPatch(repo, task, { pages, slim: true, changed: () => parentPort.postMessage({ id, changed: true }) }), got = hash(JSON.stringify(changes));
      parentPort.postMessage(got === digest ? { id, same: true, digest: got } : { id, changes, digest: got });
    } catch (error) { parentPort.postMessage({ id, error: String(error?.message ?? error) }); }
  });
}

let worker = null, next = 0;
const waiting = new Map(), told = new Map();
function start() {
  const thread = new Worker(new URL(import.meta.url), { workerData: { patchWorker: true }, env: SHARE_ENV, stdout: false, stderr: false });
  thread.on('message', ({ id, changed, error, ...answer }) => {
    // A pull request that becomes known after the read: its caller reads again.
    if (changed) { try { told.get(id)?.(); } catch { /* The next read shows it. */ } return; }
    const wait = waiting.get(id); if (!wait) return;
    waiting.delete(id); if (!waiting.size) thread.unref();
    if (error !== undefined) wait.reject(new Error(error)); else wait.resolve(answer);
  });
  // A thread that ended or failed fails what waited on it; the next read starts another.
  const ended = error => { if (worker === thread) worker = null; for (const [id, wait] of waiting) { waiting.delete(id); wait.reject(error instanceof Error ? error : new Error('The changes could not be read.')); } };
  thread.on('error', ended); thread.on('exit', () => ended(null));
  // It keeps the process open only while a read waits on it. Unref'd after its listeners: one
  // added later refs it again.
  thread.unref();
  return thread;
}
// Reads what the session id of repo changed, as taskPatch does, off this thread. Resolves
// { changes, digest }, or { same: true, digest } when the digest is the one given.
// changed: called when a pull request becomes known after this read, as taskPatch's is.
export function readChanges(repo, id, { pages = 1, digest = null, changed = null } = {}) {
  worker ??= start();
  const ask = ++next;
  if (changed) { told.set(ask, changed); if (told.size > 50) told.delete(told.keys().next().value); }
  return new Promise((resolve, reject) => {
    waiting.set(ask, { resolve, reject }); worker.ref();
    worker.postMessage({ id: ask, repo: { ...repo }, task: String(id), pages, digest });
  });
}
// The window closed: a read still on its way no longer keeps the process open.
export function letGoChanges() { worker?.unref(); }
