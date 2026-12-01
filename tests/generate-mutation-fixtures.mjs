// Generates tests/fixtures/mutation-results/*.json from the ACTUAL registered
// edit/write tools. These are captured wrapper results ({content, details}) —
// not hand-authored expectations. Re-run only to regenerate intentionally:
//
//   node tests/generate-mutation-fixtures.mjs
//
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
//
// The UI catalog and density proof tests render these real schemaVersion1
// outcomes; nothing in the fixtures may be edited by hand.
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerEditTool } from '../extensions/codeweave-pi/src/tools/edit.ts';
import { registerWriteTool } from '../extensions/codeweave-pi/src/tools/write.ts';
import { renderRead } from '../extensions/codeweave-pi/src/core/read-renderer.ts';

const outDir = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'mutation-results');
await mkdir(outDir, { recursive: true });

let edit, write;
registerEditTool({ registerTool(tool) { edit = tool; } });
registerWriteTool({ registerTool(tool) { write = tool; } });
const run = (tool, cwd, params, signal) => tool.execute('fixture', params, signal, undefined, { cwd });
const head = text => text.match(/^\[.+#[0-9A-F]{8}\]/m)?.[0];
const save = (name, result) => writeFile(join(outDir, `${name}.json`), `${JSON.stringify(result, null, 1)}\n`);

const cwd = await mkdtemp(join(tmpdir(), 'mutation-fixture-'));

// 1) edit success: two files/groups — a plain TS change plus a Markdown edit
//    whose stamp produces managed spans and whose duplicate rows let written
//    evidence pin the operated occurrence.
await writeFile(join(cwd, 'session.ts'), 'export function refresh(token) {\n  return verify(token);\n}\n');
await writeFile(join(cwd, 'notes.md'), ['---', 'updated: "1999-01-01 00Z"', '---', 'same', 'same', 'same', 'tail', ''].join('\n'));
const sessionHead = head((await renderRead({ cwd, path: 'session.ts:1-3' })).text);
const notesHead = head((await renderRead({ cwd, path: 'notes.md:4-7' })).text);
await save('edit-success', await run(edit, cwd, {
  input: [
    sessionHead,
    'REPLACE 2:',
    '+  return verifyAndRotate(token);',
    notesHead,
    'REPLACE 5:',
    '+same-changed',
    'REPLACE 7:',
    '+tail',
  ].join('\n'),
}));

// 2) edit failure: a stale hash section that never lands — a real error DTO
//    with exception rows, not a fabricated envelope.
await save('edit-failure', await run(edit, cwd, { input: '[missing-session.ts#DEADBEEF]\nREPLACE 1:\n+never lands' }));

// 3) edit overflow: a whole-file replacement with 60 written rows.
const original = Array.from({ length: 60 }, (_, index) => `export const value${index + 1} = ${index + 1};`);
const replacement = original.map(line => `${line} // replaced`);
await writeFile(join(cwd, 'big.ts'), `${original.join('\n')}\n`);
const bigHead = head((await renderRead({ cwd, path: 'big.ts:1-60' })).text);
await save('edit-overflow', await run(edit, cwd, {
  input: [bigHead, 'REPLACE 1..60:', ...replacement.map(line => `+${line}`)].join('\n'),
}));

// 4) write success: three authored body lines behind stamped frontmatter
//    (the sh-19 shape: managed rows 1-4, authored rows 5-7).
await save('write-success', await run(write, cwd, { path: 'notes-created.md', content: 'one\ntwo\nthree\n' }));

// 5) write overflow: a 48-line creation.
await save('write-overflow', await run(write, cwd, { path: 'created-big.txt', content: `${Array.from({ length: 48 }, (_, index) => `export const value${index + 1} = ${index + 1};`).join('\n')}\n` }));

// 6) write with a snapshot fault after landing: physical write succeeded but
//    row authority is unconfirmed — the card must say so separately.
const { snapshots } = await import('../extensions/codeweave-pi/src/core/snapshot-store.ts');
const record = snapshots.record;
snapshots.record = () => { throw new Error('fixture snapshot fault'); };
try {
  await save('write-unconfirmed', await run(write, cwd, { path: 'unconfirmed.txt', content: 'authority pending\n' }));
} finally { snapshots.record = record; }

// 7) write to README.md: hidden wrapper + frontmatter insertions become
//    distinct managed spans.
await save('write-readme', await run(write, cwd, { path: 'README.md', content: '# Project\nBody line one.\n' }));

// 8) deletion: no written rows — removed evidence under a (deleted) identity.
await writeFile(join(cwd, 'gone.txt'), 'delete me\n');
const goneHead = head((await renderRead({ cwd, path: 'gone.txt:1' })).text);
await save('edit-delete', await run(edit, cwd, { input: `${goneHead}\nDELETE FILE` }));

// 9) tiny edit in a large file: condensed must not surround it with context.
const large = Array.from({ length: 300 }, (_, index) => `row ${index + 1} padding padding padding padding`);
await writeFile(join(cwd, 'large.txt'), `${large.join('\n')}\n`);
const largeHead = head((await renderRead({ cwd, path: 'large.txt:1-1' })).text);
await save('edit-tiny-large', await run(edit, cwd, { input: `${largeHead}\nREPLACE 1:\n+row 1 CHANGED` }));

// 10) partial: one failed section beside one landed file.
await writeFile(join(cwd, 'good.txt'), 'good\n');
const goodHead = head((await renderRead({ cwd, path: 'good.txt:1' })).text);
await save('edit-partial', await run(edit, cwd, { input: `[stale-file.ts#DEADBEEF]\nREPLACE 1:\n+never\n${goodHead}\nREPLACE 1:\n+landed` }));

// 11) unchanged overwrite: a real no-write outcome, not "no changed content".
await writeFile(join(cwd, 'same.txt'), 'same\n');
await save('write-unchanged', await run(write, cwd, { path: 'same.txt', content: 'same\n', overwrite: true }));

// 12) byte-only change: identical display rows, CRLF -> LF bytes.
await writeFile(join(cwd, 'bytes.txt'), Buffer.from('A\r\nB\r\n'));
await save('write-byte-only', await run(write, cwd, { path: 'bytes.txt', content: 'A\nB\n', overwrite: true }));

// 13) no-op edit: an already-satisfied operation must not read as failed.
await writeFile(join(cwd, 'noop.txt'), 'same\n');
const noopHead = head((await renderRead({ cwd, path: 'noop.txt:1' })).text);
await save('edit-noop', await run(edit, cwd, { input: `${noopHead}\nREPLACE 1:\n+same` }));

// 14) cancelled before any physical effect.
await writeFile(join(cwd, 'cancel-edit.txt'), 'old\n');
const cancelHead = head((await renderRead({ cwd, path: 'cancel-edit.txt:1' })).text);
const controller = new AbortController();
controller.abort();
await save('edit-cancelled', await run(edit, cwd, { input: `${cancelHead}\nREPLACE 1:\n+new` }, controller.signal));

// 15) rejected bounds change beside a landed one: counts must report the rejection.
await writeFile(join(cwd, 'reject.txt'), 'one\ntwo\nthree\n');
const rejectHead = head((await renderRead({ cwd, path: 'reject.txt:1-1' })).text);
await save('edit-rejected', await run(edit, cwd, { input: `${rejectHead}\nREPLACE 1:\n+ONE\nREPLACE 99:\n+OOB` }));

// 16) held change (unseen row) beside a landed one.
await writeFile(join(cwd, 'held.txt'), 'one\ntwo\n');
const heldHead = head((await renderRead({ cwd, path: 'held.txt:1-1' })).text);
await save('edit-held', await run(edit, cwd, { input: `${heldHead}\nREPLACE 1:\n+ONE\nREPLACE 2:\n+TWO` }));

// 17) write I/O fault AFTER the physical write: final state unknown, not "created".
const realWriteFile = fs.promises.writeFile;
fs.promises.writeFile = async (target, ...args) => {
  await realWriteFile(target, ...args);
  if (String(target).endsWith('io-unknown.txt')) throw Error('fixture io fault after write');
};
syncBuiltinESMExports();
try {
  await save('write-final-unknown', await run(write, cwd, { path: 'io-unknown.txt', content: 'payload\n' }));
} finally { fs.promises.writeFile = realWriteFile; syncBuiltinESMExports(); }

// 18) no-effect write failure (mkdir denied inside a read-only directory):
//    distinct from an I/O fault after a physical effect.
fs.mkdirSync(join(cwd, 'ro-dir'), { recursive: true });
fs.chmodSync(join(cwd, 'ro-dir'), 0o555);
try {
  await save('write-mkdir-failed', await run(write, cwd, { path: 'ro-dir/sub/child.txt', content: 'x\n' }));
} finally { fs.chmodSync(join(cwd, 'ro-dir'), 0o755); }

// 19) mixed: one file lands, the second ends final-state-unconfirmed — whole
// ±totals must not be asserted from the landed file alone.
await writeFile(join(cwd, 'mix-good.txt'), 'good\n');
await writeFile(join(cwd, 'unk-2.txt'), 'doomed\n');
const mixHead = head((await renderRead({ cwd, path: 'mix-good.txt:1-1' })).text);
const unkHead = head((await renderRead({ cwd, path: 'unk-2.txt:1-1' })).text);
const realRename = fs.promises.rename;
fs.promises.rename = async (source, target) => {
  if (String(source).includes('unk-2.txt') && String(source).endsWith('.bak')) throw Error('fixture rollback fault');
  const returned = await realRename(source, target);
  if (String(source).endsWith('.tmp') && String(target).includes('unk-2.txt')) throw Error('fixture commit fault after rename');
  return returned;
};
syncBuiltinESMExports();
try {
  await save('edit-mixed-unknown', await run(edit, cwd, { input: `${mixHead}\nREPLACE 1:\n+GOOD\n${unkHead}\nREPLACE 1:\n+DOOMED` }));
} finally { fs.promises.rename = realRename; syncBuiltinESMExports(); }

// 20) same raw bytes landed: creating an empty file is a real write of zero bytes.
await save('write-empty', await run(write, cwd, { path: 'empty-new.txt', content: '' }));

console.log(`fixtures written to ${outDir}`);
