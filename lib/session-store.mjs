import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { refuse, usedCache } from './util.mjs';

// How a session's record is kept on disk, so that reading and saving it costs the same on its
// first day and after a year of turns.
//
// A session's record holds every message, run, review and response it ever had: 20 MB in a
// long one. Saved whole after each step and read whole after each save by the window, the
// conductor and the peer daemon, its cost grew with its history. Now task.json holds the
// record without those lists (each one left in its place as []), and each list is a file of
// lines beside it (task.messages.jsonl, ...) that only grows:
//   {"n":7,"v":{...}}   item 7 as it reads now: a new one, or a change to one
//   {"n":7,"x":1}       item 7 is taken out
// Items keep their number for good, so a save writes only what it changed: its new items, the
// items it changed in place and the ones it took out, as lines at the end. task.json, which is
// small, is written whole (atomically) by every save, after the lines: whatever watches
// task.json for a change still sees each save. A list file is written again whole (atomically)
// once more of its lines are changes than items.
//
// Every process keeps what it read of each session, keyed on the identity, size and time of
// each file: while task.json is unchanged nothing is read again, and when a list only grew,
// only the new bytes are read. A save diffs the record the caller holds against the state it
// was read in (or last saved in), and applies only that difference to the record as it is
// now, under the session's write lock: two processes changing different things (a setting and
// a turn's reply) never undo each other. A record built anew rather than read (a session's
// first save, a conversation becoming its edit Task) is the whole record: its fields replace
// those saved. Its lists, when they are lists it read, still only add, change and take out
// what differs from them.
//
// listFiles in task.json names the lists kept in files. A record without it is one an earlier
// ELU saved whole: it reads as before, and its first save that may change its form writes it
// this way. An earlier ELU still running reads such a record with empty lists; what it adds to
// one and saves in task.json is taken into the list file (fold). Messages are never trimmed:
// only a save that took an item out of its list takes it out of the file.
//
// Since 0.1.67 the other fields that grow with a session's history are kept in files too
// (MORE_LISTS): written whole in task.json they made each save of a long session write 17 KB.
// They are named apart in moreListFiles, which ELU 0.1.66 keeps as it read it (it keeps only its
// own lists in listFiles), and each one's place in task.json holds it empty, as an earlier ELU
// reads it: [], or {} for pullReviews, a map kept as a list of [key, value] items (MAPS), which
// a save diffs by key. An earlier ELU's whole value of a map, saved in task.json, is the map
// from then on. A name in moreListFiles this ELU does not know (a later ELU's list) is kept while
// its field is: what this ELU saves there, the later one takes in.
export const LISTS = Object.freeze(['messages', 'runs', 'reviews', 'responses', 'loop', 'stops', 'approvals']);
export const MORE_LISTS = Object.freeze(['pullReviews', 'ownerDecisions', 'decisionChanges', 'agentChanges', 'permissionChanges']);
const MAPS = new Set(['pullReviews']);
const MARK = 'listFiles', MORE = 'moreListFiles', RECORD = 'task.json';
const isList = key => LISTS.includes(key) || MORE_LISTS.includes(key);
const isMap = value => value !== null && typeof value === 'object' && !Array.isArray(value);
// Whether value is what the list key holds: an array, or for a map an object.
const listShaped = (key, value) => isList(key) && (MAPS.has(key) ? isMap(value) : Array.isArray(value));
// A map as a reader gets it, from its items: [key, value], the later of two with one key.
function mapOf(items) {
  const out = {};
  for (const item of items) if (Array.isArray(item) && item.length === 2 && typeof item[0] === 'string') put(out, item[0], item[1]);
  return out;
}
// A list's value as a reader gets it.
const valueOf = (key, items) => MAPS.has(key) ? mapOf(items) : items;
// A map's entries, in its order, as JSON keeps them.
const entriesOf = value => Object.keys(value).filter(name => value[name] !== undefined && typeof value[name] !== 'function').map(name => [name, value[name]]);
// A list's value as items.
const itemsOf = (key, value) => MAPS.has(key) ? entriesOf(value) : value;
const isObj = value => value !== null && typeof value === 'object';
// The record as an earlier ELU saved it, kept while it is written in lines and read back.
export const BEFORE = 'task.before-lines.json';
export const listFile = (dir, key) => path.join(dir, `task.${key}.jsonl`);
const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;

const kept = usedCache();
// The state each record handed out was read in: the base a save diffs it against. A record
// built from another one's lists ({ ...task, state }) finds the base of its lists by the arrays.
const bases = new WeakMap(), arrays = new WeakMap();
// The state each record handed out was read as (readFrom), and the getter of each list handed
// out and not read yet, with that list's base.
const versions = new WeakMap(), unread = new WeakMap();

// A session's record is the file of ELU's that the window, the conductor and the peer daemon
// read again after every save. So it is saved without indents, and in ASCII when nearly all of
// it is, each other character as a \u escape: Node reads an ASCII file straight into a one-byte
// string, while one character above U+00FF makes it decode the whole file into a two-byte
// string, which costs about as much as parsing it. A record where more than one character in a
// hundred is not ASCII (a session held in another script) stays UTF-8: escaped, it would be up
// to twice the size, and slower to save and to read. Any JSON reader, an older ELU's too, reads
// either the same. Lines of a list are read and decoded one at a time, and stay UTF-8.
export function recordText(task) {
  const text = JSON.stringify(task), other = /[\u0080-￿]/g, most = text.length / 100, parts = [];
  let from = 0, escaped = 0;
  for (let found; (found = other.exec(text));) {
    if (++escaped > most) return `${text}\n`;
    parts.push(text.slice(from, found.index), `\\u${found[0].charCodeAt(0).toString(16).padStart(4, '0')}`); from = other.lastIndex;
  }
  return `${parts.join('')}${text.slice(from)}\n`;
}

function freeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) { Object.freeze(value); for (const key in value) freeze(value[key]); }
  return value;
}
function put(out, key, value) { if (key === '__proto__') Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true }); else out[key] = value; }
// A copy that shares its strings: what a reader gets, so nothing it changes reaches what is kept.
function copy(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) { const out = new Array(value.length); for (let at = 0; at < value.length; at++) out[at] = copy(value[at]); return out; }
  const out = {}; for (const key in value) put(out, key, copy(value[key])); return out;
}
// A value as JSON reads it back, frozen.
const settled = value => freeze(JSON.parse(JSON.stringify(value === undefined ? null : value) ?? 'null'));
// Whether value, written as JSON, reads back as saved (a JSON value): undefined and functions
// are left out of an object, as JSON.stringify leaves them out.
function same(value, saved) {
  if (value === saved) return true;
  // NaN and Infinity are written as null.
  if (typeof value === 'number') return !Number.isFinite(value) && saved === null;
  if (value === null || saved === null || typeof value !== 'object' || typeof saved !== 'object') return false;
  if (Array.isArray(value)) {
    if (!Array.isArray(saved) || value.length !== saved.length) return false;
    for (let at = 0; at < value.length; at++) if (!same(value[at] === undefined ? null : value[at], saved[at])) return false;
    return true;
  }
  if (Array.isArray(saved) || typeof value.toJSON === 'function') return false;
  let count = 0;
  for (const key in value) {
    const item = value[key];
    if (item === undefined || typeof item === 'function' || typeof item === 'symbol') continue;
    count++;
    if (!Object.hasOwn(saved, key) || !same(item, saved[key])) return false;
  }
  for (const key in saved) count--;
  return count === 0;
}
// A file's identity, size and times: the change time too, which a write in place that keeps the
// size and sets the old modified time back still moves.
const stampOf = stat => `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
const fileStamp = stat => ({ ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs });
function look(file) {
  let stat;
  try { stat = fs.lstatSync(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (stat.isSymbolicLink()) refuse(`Refusing a symbolic link: ${file}`);
  return stat;
}
// The last bytes of a list file before where it was read to (tail): a file of the same identity
// that does not end there as it did is another one (a file written again whole can be given the
// number a removed one had), and is read again from its start.
const TAIL = 64;
function tailAt(fd, size) {
  const length = Math.min(TAIL, size);
  if (!length) return null;
  const out = Buffer.alloc(length);
  return out.subarray(0, fs.readSync(fd, out, 0, length, size - length));
}
// The lines of a list file from offset on: what each holds, where the last whole line ends and
// the bytes before that. A line still being written (no newline yet) is read the next time.
// stale: the file does not hold tail just before offset.
function readLines(file, offset, tail = null) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd), rows = [];
    if (stat.size < offset) return { stat, rows, end: stat.size, stale: true };
    const back = tail ? Math.min(tail.length, offset) : 0, start = offset - back, bytes = Buffer.allocUnsafe(stat.size - start);
    let got = 0;
    for (let count; got < bytes.length && (count = fs.readSync(fd, bytes, got, bytes.length - got, start + got)) > 0;) got += count;
    if (back && (got < back || !bytes.subarray(0, back).equals(tail.subarray(tail.length - back)))) return { stat, rows, end: offset, stale: true };
    let at = back;
    for (let end; at < got && (end = bytes.indexOf(10, at)) !== -1 && end < got; at = end + 1) {
      if (end === at) continue;
      try { rows.push(JSON.parse(bytes.toString('utf8', at, end))); } catch { /* A line that cannot be read is passed over. */ }
    }
    return { stat, rows, end: start + at, tail: start + at ? Buffer.from(bytes.subarray(Math.max(0, at - TAIL), at)) : null };
  } finally { fs.closeSync(fd); }
}

// A list as kept: its items (frozen), the number of each, where each number is, the next
// number, how many lines its file has and how many of them are changes, how far its file was
// read, how many items at its end are not in the file yet (added by an earlier ELU), and
// whether its file is to be written again whole (a map an earlier ELU saved whole).
const emptyList = () => ({ items: [], ids: [], pos: new Map(), next: 1, lines: 0, junk: 0, file: null, offset: 0, tail: null, unwritten: 0, rewrite: false });
const cloneList = list => ({ ...list, items: list.items.slice(), ids: list.ids.slice(), pos: new Map(list.pos) });
function addItem(list, id, item) { list.pos.set(id, list.items.length); list.items.push(item); list.ids.push(id); if (id >= list.next) list.next = id + 1; }
function takeOut(list, id) { const at = list.pos.get(id); if (at === undefined) return false; list.items.splice(at, 1); list.ids.splice(at, 1); list.pos = new Map(list.ids.map((value, index) => [value, index])); return true; }
function applyRow(list, row) {
  if (!row || typeof row !== 'object' || !Number.isSafeInteger(row.n) || row.n < 1) return;
  list.lines++;
  if (row.x === 1) { list.junk++; takeOut(list, row.n); if (row.n >= list.next) list.next = row.n + 1; return; }
  if (!Object.hasOwn(row, 'v')) return;
  const at = list.pos.get(row.n), item = freeze(row.v);
  if (at === undefined) addItem(list, row.n, item);
  else { list.items[at] = item; list.junk++; }
}
// A list file read, or read on from where this process read it before when it only grew.
function readList(dir, key, before) {
  const file = listFile(dir, key), stat = look(file);
  if (!stat) return emptyList();
  const on = before?.file && before.file.ino === stat.ino && stat.size >= before.offset && !before.unwritten && !before.rewrite;
  if (on && stat.size === before.file.size && stat.mtimeMs === before.file.mtimeMs && stat.ctimeMs === before.file.ctimeMs) return before;
  const list = on ? before : emptyList(), { stat: now, rows, end, tail, stale } = readLines(file, list.offset, list.tail);
  if (on && (stale || now.ino !== before.file.ino)) return readList(dir, key, null);
  for (const row of rows) applyRow(list, row);
  Object.assign(list, { offset: end, tail, file: fileStamp(now) });
  return list;
}
// Items an earlier ELU added to a list it read empty and saved in task.json: they go at the
// end of the list, numbered on from it, the same in every process that reads them. An earlier
// ELU that saves again saves them again with what it added since: an item that reads the same
// as one at the end of the list is not taken twice.
// A map an earlier ELU saved whole in task.json is the map now: its file is written again whole,
// numbered on from it, the same in every process that reads it.
function fold(list, rows, key) {
  if (MAPS.has(key)) {
    const items = isMap(rows) ? itemsOf(key, rows).map(settled) : [];
    if (!items.length || items.length === list.items.length && items.every((item, at) => same(item, list.items[at]))) return list;
    const out = { ...emptyList(), next: list.next, file: list.file, offset: list.offset, tail: list.tail, rewrite: true };
    for (const item of items) addItem(out, out.next, item);
    return out;
  }
  if (!Array.isArray(rows) || !rows.length) return list;
  const known = new Set(list.items.slice(-(rows.length * 2 + 50)).map(item => JSON.stringify(item)));
  const fresh = rows.map(settled).filter(row => { const text = JSON.stringify(row); if (known.has(text)) return false; known.add(text); return true; });
  if (!fresh.length) return list;
  const out = cloneList(list);
  out.unwritten += fresh.length;
  for (const row of fresh) addItem(out, out.next, row);
  return out;
}

// What task.json says: the record's fields, its key order, and its lists, read from their
// files (split) or from task.json itself (a whole record an earlier ELU saved).
function parseRecord(dir, raw, stamp, before) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new SyntaxError('A session record must be an object.');
  const split = Array.isArray(raw[MARK]) ? raw[MARK].filter(key => LISTS.includes(key)) : null;
  const more = split && Array.isArray(raw[MORE]) ? raw[MORE].filter(key => typeof key === 'string') : [];
  const named = [...split ?? [], ...more.filter(key => MORE_LISTS.includes(key))];
  const order = Object.keys(raw).filter(key => key !== MARK && key !== MORE), fields = {}, lists = {};
  for (const key of order) {
    if (!isList(key) || !(named.includes(key) || listShaped(key, raw[key]))) { put(fields, key, raw[key]); continue; }
    if (!split) {
      // A whole record is the session as it reads. List files beside it (a save in lines that
      // stopped half way) are copies that its next save in lines writes again.
      const list = emptyList();
      itemsOf(key, raw[key]).forEach((item, at) => addItem(list, at + 1, freeze(item === undefined ? null : item)));
      lists[key] = list;
    } else if (!named.includes(key)) lists[key] = fold(emptyList(), raw[key], key);
  }
  for (const key of named) {
    if (!order.includes(key)) order.push(key);
    lists[key] = fold(readList(dir, key, before?.split ? before.lists[key] : null), raw[key], key);
  }
  // A later ELU's lists this one does not know: their fields read as task.json holds them.
  const foreign = more.filter(key => !isList(key) && Object.hasOwn(fields, key));
  return { dir, stamp, split: Boolean(split), order, fields: freeze(fields), lists, foreign };
}
// lists: look at the list files even when task.json is unchanged (a save does, under its lock).
function load(dir, { fresh = false, lists = false } = {}) {
  const file = path.join(dir, RECORD), stat = look(file);
  if (!stat) throw Object.assign(new Error(`ENOENT: no such file or directory, open '${file}'`), { code: 'ENOENT', path: file });
  const before = fresh ? null : kept.get(dir);
  if (before?.stamp === stampOf(stat)) {
    if (!lists || !before.split) return before;
    const now = { ...before, lists: Object.fromEntries(Object.entries(before.lists).map(([key, list]) => [key, list.unwritten || list.rewrite ? list : readList(dir, key, list)])) };
    kept.set(dir, now); return now;
  }
  const text = fs.readFileSync(file, 'utf8'), after = look(file);
  const entry = parseRecord(dir, JSON.parse(text), after && stampOf(after) === stampOf(stat) ? stampOf(stat) : null, before);
  if (entry.stamp) kept.set(dir, entry); else if (before) kept.set(dir, { ...before, stamp: null }); else kept.delete(dir);
  return entry;
}

// The record as the app holds it: a copy of what is kept, with a base for its next save. Each
// of its lists is copied when it is first read (later): a reader that looks at its fields alone
// (its state, a setting, its name in a list of sessions) costs the same after a year of turns as
// on its first day, and a save of such a record writes none of its lists.
// view: for a reader that changes nothing (a view, which freezes it), its lists hold the kept
// items themselves, frozen; it costs no copy and keeps no base.
function handOut(entry, { view = false } = {}) {
  const task = {}, lists = {};
  for (const key of entry.order) {
    const list = entry.lists[key];
    if (!list) { if (Object.hasOwn(entry.fields, key)) put(task, key, copy(entry.fields[key])); continue; }
    if (view) { put(task, key, valueOf(key, list.items.slice())); continue; }
    lists[key] = { live: null, pristine: list.items.slice(), ids: list.ids.slice() };
    later(task, key, lists[key]);
  }
  versions.set(task, entry);
  if (!view) bases.set(task, { dir: entry.dir, fields: entry.fields, lists });
  return task;
}
// A list of a record handed out, as a getter in its place: its first read copies its items as
// they were read (from.pristine) and puts the copy in its place, a plain array (an object for a
// map) from then on, as is a list set before it was read. from.live is null until then.
function later(task, key, from) {
  let items = null;
  const value = data => ({ value: data, writable: true, enumerable: true, configurable: true });
  const get = () => {
    if (items) return items;
    const copied = from.pristine.map(copy); from.live = copied.slice(); items = valueOf(key, copied);
    const base = bases.get(task);
    if (base?.lists[key] === from) arrays.set(items, base);
    try { Object.defineProperty(task, key, value(items)); } catch { /* A record frozen before: its getter gives this copy. */ }
    return items;
  };
  unread.set(get, from);
  Object.defineProperty(task, key, { get, set: data => { Object.defineProperty(task, key, value(data)); }, enumerable: true, configurable: true });
}
// A list of task handed out and not read since: its base, when that is still its base for a save.
function unreadList(task, key, base) {
  const from = unread.get(Object.getOwnPropertyDescriptor(task, key)?.get);
  return from && from.live === null && base?.lists[key] === from ? from : null;
}
// What a record handed out was read as, for what is worked out from it once (lib/state.mjs
// logsHere): version, one object for as long as the record reads the same, and items, a list's
// items as kept, frozen, without the copy a reader gets.
export function readFrom(task) {
  const entry = versions.get(task);
  return entry ? { version: entry, items: key => entry.lists[key]?.items ?? null } : null;
}
export function readSession(dir, { view = false } = {}) { return handOut(load(dir), { view }); }
// The record's fields alone, for a reader that needs none of its lists.
export function readFields(dir) { return copy(load(dir).fields); }

// What a save changes in one list, against from (the list as the record had it when read):
// the items it added, those it changed in place, those it took out. ordered is false when an
// item went anywhere but the end, or the items it had are in another order.
// A list set before it was read (from.live null) holds none of the items it had.
function listChanges(items, from) {
  const index = new Map();
  from.live?.forEach((item, at) => { if (item !== null && typeof item === 'object' && !index.has(item)) index.set(item, at); });
  const used = new Uint8Array(from.ids.length), order = [];
  let last = -1, ordered = true, added = false, updates = 0;
  for (const raw of items) {
    const item = raw === undefined ? null : raw, at = item !== null && typeof item === 'object' ? index.get(item) : undefined;
    if (at === undefined || used[at]) { added = true; order.push({ item }); continue; }
    used[at] = 1;
    if (at < last || added) ordered = false;
    last = at;
    const changed = !same(item, from.pristine[at]);
    if (changed) updates++;
    order.push({ id: from.ids[at], item, pristine: changed ? null : from.pristine[at], changed });
  }
  return { order, removes: from.ids.filter((id, at) => !used[at]), ordered, updates };
}
const line = (id, item) => JSON.stringify({ n: id, v: item });
function writeWhole(file, text) {
  const tmp = `${file}.${crypto.randomUUID()}.tmp`;
  // A write that fails (a full disk) leaves no part-written file behind.
  try { fs.writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' }); fs.renameSync(tmp, file); }
  catch (error) { try { fs.rmSync(tmp, { force: true }); } catch { /* Gone with its folder. */ } throw error; }
}
// Lines added at the end of a list file. A line an earlier write left half written (a full
// disk) is ended first, so it never runs into these.
function append(file, list, text) {
  const fd = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_APPEND | fs.constants.O_CREAT | NOFOLLOW, 0o600);
  try {
    const size = fs.fstatSync(fd).size;
    fs.writeSync(fd, `${size > list.offset ? '\n' : ''}${text}`);
    const stat = fs.fstatSync(fd);
    Object.assign(list, { file: fileStamp(stat), offset: stat.size, tail: tailAt(fd, stat.size), unwritten: 0 });
  } finally { fs.closeSync(fd); }
}
// The whole list as one file, written atomically: its items in order, each under its number.
function writeList(dir, key, list) {
  const file = listFile(dir, key), text = list.items.map((item, at) => `${line(list.ids[at], item)}\n`).join('');
  writeWhole(file, text);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | NOFOLLOW);
  try { const stat = fs.fstatSync(fd); Object.assign(list, { lines: list.items.length, junk: 0, offset: stat.size, tail: tailAt(fd, stat.size), unwritten: 0, rewrite: false, file: fileStamp(stat) }); }
  finally { fs.closeSync(fd); }
}
const EMPTY = Object.freeze({ live: [], pristine: [], ids: [] });

// Saves task as the session's record in dir. lock() takes the session's write lock and returns
// its release. convert() says whether a record an earlier ELU saved whole may be written in
// lines now: not while another process holds the session, which may be an earlier ELU's turn
// that would save it whole again.
export function writeSession(dir, task, { lock, convert = () => true }) {
  const release = lock();
  try {
    let now = null;
    try { now = load(dir, { lists: true }); } catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
    // A record read from task.json itself, not through this store, is saved as an earlier ELU
    // saves it: whole, and what it added to its lists is taken in when it is next read (fold).
    if (Array.isArray(task[MARK])) { writeWhole(path.join(dir, RECORD), recordText(task)); return; }
    const base = now ? baseOf(task, dir) : null;
    // The fields: those this record changed since it was read, laid over the record as it
    // reads now; for a record built anew, all of its own. A record built from a read one's
    // lists ({ ...task, state }) changed what differs from that read.
    const fields = base && now ? { ...now.fields } : {}, order = base && now ? [...now.order] : [], listKeys = new Set(base && now ? Object.keys(now.lists) : []);
    const place = key => { if (!order.includes(key)) order.push(key); };
    // A list not read since the record was handed out is as it was read: none of it is saved.
    const asRead = new Map();
    for (const key of base ? new Set([...Object.keys(base.fields), ...Object.keys(base.lists), ...Object.keys(task)]) : Object.keys(task)) {
      const unchanged = now?.split && now.lists[key] ? unreadList(task, key, base) : null;
      if (unchanged) { asRead.set(key, unchanged); listKeys.add(key); delete fields[key]; place(key); continue; }
      const value = task[key], wasList = Boolean(base && Object.hasOwn(base.lists, key));
      if (listShaped(key, value)) { listKeys.add(key); delete fields[key]; place(key); continue; }
      if (wasList) listKeys.delete(key);
      else if (base && same(value, base.fields[key])) continue;
      if (value === undefined || typeof value === 'function' || typeof value === 'symbol') delete fields[key];
      else { fields[key] = value; place(key); }
    }
    // The lists: each one's changes, applied to the list as it reads now.
    const lists = {}, rows = {}, whole = new Set(), after = {};
    for (const key of listKeys) {
      const current = now?.lists[key] ?? emptyList(), value = asRead.has(key) ? null : task[key];
      if (!listShaped(key, value)) {
        // A list not read since, or one this record does not have: only what an earlier ELU
        // added to it meanwhile is written.
        const list = current.unwritten ? cloneList(current) : current, out = [];
        for (let at = list.items.length - list.unwritten; at < list.items.length; at++) out.push(line(list.ids[at], list.items[at]));
        lists[key] = list; if (asRead.has(key)) after[key] = asRead.get(key);
        if (list.rewrite) whole.add(key); else if (out.length) rows[key] = out;
        continue;
      }
      const mapped = arrays.get(value)?.dir === dir ? arrays.get(value).lists[key] : null;
      // A list the record had when read is diffed against that (a list read with another record,
      // against that one); a list not in the record as it reads now takes all of the items as new.
      let from = !now?.lists[key] ? EMPTY : mapped ?? base?.lists[key] ?? (base ? EMPTY : { live: [], pristine: current.items, ids: current.ids });
      if (!now?.split && from.ids.length && from.pristine !== current.items) from = byContent(from, current);
      let items = value;
      if (MAPS.has(key)) ({ items, from } = byKey(value, from));
      const change = listChanges(items, from), list = cloneList(current), out = [];
      const settle = (row, id) => { row.id = id; row.pristine = settled(row.item); return row.pristine; };
      // Items an earlier ELU added go into the file first, where they are in the list.
      for (let at = list.items.length - list.unwritten; at < list.items.length; at++) out.push(line(list.ids[at], list.items[at]));
      if (!change.ordered) {
        // Put in another order: the list is written again whole, in this record's order, with
        // what others added since it was read after it.
        const mine = new Set(from.ids), next = { ...emptyList(), next: list.next };
        for (const row of change.order) {
          // Taken out meanwhile by another save: it stays out. One this record left as it read it
          // is as it reads now: another save may have changed it.
          if (row.id !== undefined && !list.pos.has(row.id)) { if (row.changed) settle(row, row.id); continue; }
          const id = row.id ?? next.next;
          addItem(next, id, row.id !== undefined && !row.changed ? list.items[list.pos.get(row.id)] : settle(row, id));
        }
        list.items.forEach((item, at) => { if (!mine.has(list.ids[at]) && !next.pos.has(list.ids[at])) addItem(next, list.ids[at], item); });
        next.next = Math.max(next.next, list.next);
        lists[key] = next; whole.add(key);
      } else {
        for (const row of change.order) {
          if (!row.changed) continue;
          const at = list.pos.get(row.id);
          // Taken out meanwhile by another save: it stays out.
          if (at === undefined) { settle(row, row.id); continue; }
          list.items[at] = settle(row, row.id); out.push(line(row.id, row.item)); list.junk++; list.lines++;
        }
        for (const id of change.removes) if (takeOut(list, id)) { out.push(JSON.stringify({ n: id, x: 1 })); list.junk++; list.lines++; }
        for (const row of change.order) if (row.id === undefined && !row.changed) { const id = list.next; addItem(list, id, settle(row, id)); out.push(line(id, row.item)); list.lines++; }
        lists[key] = list;
        if (list.rewrite || list.junk > 64 && list.junk > list.items.length) whole.add(key);
        else if (out.length) rows[key] = out;
      }
      after[key] = change.order;
    }
    const keys = order.filter(key => listKeys.has(key) || Object.hasOwn(fields, key));
    const record = {};
    for (const key of keys) put(record, key, listKeys.has(key) ? MAPS.has(key) ? {} : [] : fields[key]);
    record[MARK] = keys.filter(key => listKeys.has(key) && LISTS.includes(key));
    const foreign = base && now ? (now.foreign ?? []).filter(key => Object.hasOwn(fields, key)) : [], more = [...keys.filter(key => listKeys.has(key) && !LISTS.includes(key)), ...foreign];
    if (more.length) record[MORE] = more;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, RECORD);
    if (now && !now.split && !convert()) {
      // An earlier ELU's whole record that may not change its form yet is saved whole again;
      // read back, its items are numbered by place.
      const out = {};
      for (const key of keys) put(out, key, listKeys.has(key) ? valueOf(key, lists[key].items) : fields[key]);
      writeWhole(file, recordText(out));
      for (const key in after) { const place = new Map(lists[key].ids.map((id, at) => [id, at + 1])); for (const row of after[key]) if (row.id !== undefined) row.id = place.get(row.id) ?? -1; }
      kept.delete(dir);
      rebase(task, dir, after, load(dir));
      return;
    }
    const converting = !now || !now.split, undo = [], prevs = [];
    try {
      for (const key of listKeys) {
        const at = listFile(dir, key), was = look(at);
        // A file this save did not read (one an earlier save left behind) is written again whole.
        if (converting || whole.has(key) || (!was && (rows[key] || lists[key].items.length)) || (was && !lists[key].file)) {
          // A list written whole that a later step fails to save over: its file as it was comes back.
          // A file system without hard links keeps a copy of it.
          if (was && !converting) { const prev = `${at}.prev`; fs.rmSync(prev, { force: true }); try { fs.linkSync(at, prev); } catch { fs.copyFileSync(at, prev); } undo.push(() => fs.renameSync(prev, at)); prevs.push(prev); }
          else if (!was) undo.push(() => fs.rmSync(at, { force: true }));
          writeList(dir, key, lists[key]);
        } else if (rows[key]) {
          // Lines a later step fails to save with (a full disk) are taken off again: they were never saved.
          undo.push(was ? () => fs.truncateSync(at, was.size) : () => fs.rmSync(at, { force: true }));
          append(at, lists[key], `${rows[key].join('\n')}\n`);
        }
      }
      if (!converting) writeWhole(file, recordText(record));
    } catch (error) {
      for (const step of undo.reverse()) { try { step(); } catch { /* As much as can be put back. */ } }
      forgetSession(dir);
      throw error;
    } finally { for (const prev of prevs) fs.rmSync(prev, { force: true }); }
    if (now && !now.split) {
      // The record as the earlier ELU saved it stays until the record in lines reads back the same.
      const backup = path.join(dir, BEFORE);
      fs.rmSync(backup, { force: true });
      try { fs.linkSync(file, backup); } catch { fs.copyFileSync(file, backup); }
      writeWhole(file, recordText(record));
      const check = load(dir, { fresh: true });
      const agrees = same(settled(fieldsOf(record, listKeys)), check.fields) && [...listKeys].every(key => check.lists[key]?.items.length === lists[key].items.length && lists[key].items.every((item, at) => check.lists[key].ids[at] === lists[key].ids[at] && same(item, check.lists[key].items[at])));
      if (!agrees) {
        fs.renameSync(backup, file); for (const key of listKeys) fs.rmSync(listFile(dir, key), { force: true });
        kept.delete(dir);
        throw new Error('The session could not be saved in its new form. It is kept as it was.');
      }
      fs.rmSync(backup, { force: true });
      rebase(task, dir, after, check);
      return;
    }
    if (!now) writeWhole(file, recordText(record));
    for (const key of now?.split ? Object.keys(now.lists) : []) if (!listKeys.has(key)) fs.rmSync(listFile(dir, key), { force: true });
    // What this process wrote is kept: the next read here reads task.json again, which is
    // small, and none of the lines.
    const entry = { dir, stamp: null, split: true, order: keys, fields: settled(fieldsOf(record, listKeys)), lists: Object.fromEntries([...listKeys].map(key => [key, lists[key]])), foreign };
    kept.set(dir, entry);
    rebase(task, dir, after, entry);
  } finally { release(); }
}
function fieldsOf(record, listKeys) { const out = {}; for (const key in record) if (key !== MARK && key !== MORE && !listKeys.has(key)) put(out, key, record[key]); return out; }
// A map is diffed by key: each entry whose key it had when read is the item it was read as,
// with the value it holds now.
function byKey(map, from) {
  const live = from.pristine.map(item => [Array.isArray(item) ? item[0] : null, null]), place = new Map();
  live.forEach((entry, at) => { if (typeof entry[0] === 'string' && !place.has(entry[0])) place.set(entry[0], at); });
  const items = entriesOf(map).map(([name, value]) => { const at = place.get(name); if (at === undefined) return [name, value]; place.delete(name); live[at][1] = value; return live[at]; });
  return { items, from: { ...from, live } };
}
// A whole record (an earlier ELU's) numbers its items by place: a whole save by another process
// that took one out or put one in before them moved the rest. The items a record read are then
// found again by what they hold, each one once, at its own number first; one not found was
// taken out or changed meanwhile, and gets a number no item has (-1).
function byContent(from, list) {
  if (from.ids.every((id, at) => list.pos.has(id) && same(from.pristine[at], list.items[list.pos.get(id)]))) return from;
  const free = new Map();
  list.items.forEach((item, at) => { const text = JSON.stringify(item); if (free.has(text)) free.get(text).push(list.ids[at]); else free.set(text, [list.ids[at]]); });
  const ids = from.pristine.map((item, at) => {
    const found = free.get(JSON.stringify(item));
    if (!found?.length) return -1;
    const own = found.indexOf(from.ids[at]);
    return found.splice(own === -1 ? 0 : own, 1)[0];
  });
  return { ...from, ids };
}
// After a save, the record the caller holds is what was saved: its base is what it holds now.
function baseOf(task, dir) {
  if (bases.get(task)?.dir === dir) return bases.get(task);
  for (const key of [...LISTS, ...MORE_LISTS]) { const was = isObj(task[key]) ? arrays.get(task[key]) : null; if (was?.dir === dir) return was; }
  return null;
}
function rebase(task, dir, after, entry) {
  // A record built from another one's lists ({ ...task, state }) is saved for that one too: what
  // it wrote is what that one's next save is told apart from, so saving that one with a value it
  // held before sets it back, as a save of it always did.
  const from = new Set();
  const saved = Object.keys(after).filter(key => Array.isArray(after[key]));
  if (bases.get(task)?.dir !== dir) for (const key of saved) { const was = isObj(task[key]) ? arrays.get(task[key]) : null; if (was?.dir === dir) from.add(was); }
  const shared = [...from].map(was => [was, saved.filter(key => isObj(task[key]) && arrays.get(task[key]) === was)]);
  const lists = {}, fields = {}, asRead = new Set();
  for (const key in after) {
    // A list not read yet keeps its base: its first read copies the items it was read with.
    if (!Array.isArray(after[key])) { lists[key] = after[key]; asRead.add(key); continue; }
    const list = entry.lists[key];
    if (!list) continue;
    const rows = after[key].filter(row => row.id !== undefined && (row.pristine || list.pos.has(row.id)));
    lists[key] = { live: rows.map(row => row.item), ids: rows.map(row => row.id), pristine: rows.map(row => row.pristine ?? list.items[list.pos.get(row.id)]) };
  }
  for (const key in task) if (!Object.hasOwn(lists, key) && task[key] !== undefined && typeof task[key] !== 'function') put(fields, key, settled(task[key]));
  const base = { dir, fields: freeze(fields), lists };
  for (const [was, keys] of shared) { was.fields = base.fields; for (const key of keys) if (lists[key]) was.lists[key] = lists[key]; }
  bases.set(task, base);
  for (const key in lists) if (!asRead.has(key) && isObj(task[key])) arrays.set(task[key], base);
}
// Forgets what this process read of dir.
export function forgetSession(dir) { kept.delete(dir); }
