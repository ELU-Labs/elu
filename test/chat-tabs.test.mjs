import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import blessed from 'blessed';
import { chatBlock, keepRows, wrapText } from '../lib/terminal-visuals.mjs';
import { columns } from '../lib/width.mjs';

// A tab in a message he pasted, or in what a ! command printed, counted as no column while
// blessed drew it four wide: a shaded row's fill ran onto a row of its own with no bar, and a
// long tabbed line's last word fell to a row with no bar.
function paneFor(t) {
  const output = new PassThrough(); output.isTTY = true; output.columns = 220; output.rows = 20; output.resume();
  const input = new PassThrough(); input.isTTY = true; input.setRawMode = () => {};
  const screen = blessed.screen({ input, output, terminal: 'xterm-256color', fullUnicode: true, warnings: false });
  t.after(() => screen.destroy());
  return room => keepRows(blessed.box({ parent: screen, top: 0, left: 0, width: room + 7, height: 18, border: 'line', tags: true, scrollable: true, alwaysScroll: true, padding: { left: 2, right: 2 }, scrollbar: { ch: '┃' } }));
}
const shown = pane => pane._clines.map(row => row.replace(/\x1b\[[\d;]*m/g, '').replace(/\x03/g, ''));
const PASTED = ['name\tqty\tprice', 'apple\t3\t1.20', `${'x'.repeat(25)}\t${'y'.repeat(25)}\t${'z'.repeat(12)}`, 'Q1\tNorth region total for the quarter was fine and nothing much changed'].join('\n');
const PRINTED = `$ printf ...\n${'a'.repeat(52)}\tbbbb\tcccc\nshort\tline`;

test('a tab is spaces to its next stop of four when a row is wrapped', () => {
  assert.deepEqual(wrapText('name\tqty\tprice', 60), ['name    qty price']);
  assert.deepEqual(wrapText('\tindented', 60), ['    indented']);
  for (const row of wrapText(PASTED, 65)) { assert.ok(!row.includes('\t'), row); assert.ok(columns(row) <= 65, row); }
});

test('a message with tabs, yours or a command\'s output, keeps every row behind its bar and inside the pane', t => {
  const make = paneFor(t);
  for (const room of [40, 65, 80, 100]) {
    for (const [kind, block] of [['your message', chatBlock({ title: 'You', time: '6:29 AM', text: PASTED, tone: 'blue', shaded: true, width: room })], ['a ! command', chatBlock({ title: 'Shell', time: '6:30 AM', text: PRINTED, tone: 'green', width: room })]]) {
      const pane = make(room); pane.setContent(block);
      const rows = shown(pane), handed = block.split('\n');
      // Each row of the message is one row on the screen: nothing spills to a row of its own.
      assert.equal(rows.length, handed.length, `${kind} at ${room}: ${JSON.stringify(rows)}`);
      assert.ok(rows.slice(1).every(row => row.startsWith('┃')), `${kind} at ${room}: every row has its bar ${JSON.stringify(rows)}`);
      assert.ok(rows.every(row => blessed.unicode.strWidth(row) <= room), `${kind} at ${room}: every row fits`);
      pane.destroy();
    }
  }
  // The words are all there, a tab as spaces.
  const pane = make(65); pane.setContent(chatBlock({ title: 'Shell', text: PRINTED, tone: 'green', width: 65 }));
  assert.ok(shown(pane).some(row => /cccc/.test(row) && row.startsWith('┃')), 'cccc is behind the bar');
});
