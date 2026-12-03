import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { KEEP_GOING_TEXT, jobsEndedText, leadAskText, leadBackText, reviewsText, typedByOwner, WAKE_HEAD } from '../lib/elu-sent.mjs';
import { CAP_CARRY_TEXT } from '../lib/turn-limits.mjs';

// ↑ in the empty message box brings back what the owner sent (lib/terminal.mjs sentBefore). ELU's
// own notes to the session are saved as messages with no mark of their own, known only by their
// text: ↑ filled the box with "ELU: a job of this session ended. (ELU sent this, not the owner.)
// …", and Enter sent it again as his message.
test('only the messages the owner typed are his to bring back, never ELU\'s notes or anyone else\'s words', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recall-')), log = path.join(dir, 'build.log');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(log, '');
  const at = new Date().toISOString(), job = { name: 'build', code: 0, ranMs: 3000, log };
  // As lib/runner.mjs keeps them: runConversation saves { at, text }; a running turn that takes one adds during.
  const elu = [jobsEndedText([job]), jobsEndedText([job, { ...job, name: 'lint' }]), KEEP_GOING_TEXT, reviewsText([{ label: 'Review of PR #7 by @pair', value: 'fine' }]), leadBackText('pair', 'done'), leadAskText('pair', 'Look at the diff.'), `${WAKE_HEAD(1)}\n\nSession 3 changed.`, CAP_CARRY_TEXT, `${jobsEndedText([job])}\n\n${leadBackText('pair', 'ok')}`];
  for (const text of elu) {
    assert.equal(typedByOwner({ at, text }), false, text.slice(0, 60));
    assert.equal(typedByOwner({ at, text, during: true }), false, `taken by a running turn: ${text.slice(0, 60)}`);
  }
  // Others' words: a bot's, a teammate's, a schedule's, ELU's lines, the model's own while it worked.
  for (const row of [{ text: 'Approved the Task: Uppercase coupons' }, { text: 'Looks fine.', bot: 'pair', from: '@pair' }, { text: 'hi', from: 'Ana', peer: 'k' }, { text: 'Run the tests', scheduled: true }, { text: 'Goal changed.', from: 'ELU', line: true }, { text: 'Fixed 2', loop: true }, { text: 'On it.', whileWorking: true, lead: true }, { text: 'Note', overseer: true }]) assert.equal(typedByOwner({ at, ...row }), false, JSON.stringify(row));
  // His own: typed here, sent to a running turn, to a bot, from his other computer.
  for (const row of [{ text: 'Please start the build job' }, { text: 'y' }, { text: 'and the lint too', during: true }, { text: 'check it', to: '@pair' }, { text: 'from my laptop', computer: 'a'.repeat(64) }]) assert.equal(typedByOwner({ at, ...row }), true, JSON.stringify(row));
});
