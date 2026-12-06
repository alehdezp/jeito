import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import fs from 'node:fs';
import { syncBuiltinESMExports, registerHooks } from 'node:module';
import { applyPatch } from '../src/core/patch-apply.ts';
import { executeWrite, appendMutationWarning } from '../src/core/write-core.ts';
import { renderRead } from '../src/core/read-renderer.ts';
import { referenceTokenCount } from '../src/core/harness-result.ts';
import { computeTag, snapshots } from '../src/core/snapshot-store.ts';
import { registerEditTool } from '../src/tools/edit.ts';
import { registerWriteTool } from '../src/tools/write.ts';

const dir = () => mkdtemp(join(tmpdir(), 'receipt-guard-'));
const head = text => text.replace(/^.* → (?=\[)/gm, '').match(/^\[.+#[0-9A-F]{8}\]/m)?.[0];

for (const [name, register] of [['edit', registerEditTool], ['write', registerWriteTool]]) {
  test(`registered ${name} bounds oversized invalid-call receipts without mutation`, async () => {
    const cwd = await dir();
    let tool;
    register({ registerTool(value) { tool = value; } });
    const params = name === 'edit' ? { input: 'invalid' } : { path: 'untouched.txt', content: 'new' };
    params['badKey '.repeat(2000)] = true;
    const result = await tool.execute('invalid-oversize', params, undefined, undefined, { cwd });
    assert.match(result.content[0].text, /INVALID CALL/);
    assert.match(result.content[0].text, /nothing ran/);
    assert.ok(referenceTokenCount(result.content[0].text) <= 4000);
    await assert.rejects(stat(join(cwd, 'untouched.txt')), { code: 'ENOENT' });
  });
}

test('post-land syntax and LSP throws retain landed authority and report advisory failure', async () => {
  const cwd = await dir(), path = join(cwd, 'a.ts');
  await writeFile(path, 'const a = 1;\n');
  const h = head((await renderRead({ cwd, path: 'a.ts:1' })).text);
  const result = await applyPatch({ cwd, patch: `${h}\nREPLACE 1:\n+const a = 2;\nCHECK LSP`, syntaxResolver: async () => { throw Error('syntax-boom'); }, lspValidator: async () => { throw Error('lsp-boom'); } });
  assert.equal(result.details.files[0].status, 'landed');
  assert.deepEqual(result.details.changedPaths, ['a.ts']);
  assert.match(result.text, new RegExp(computeTag(await readFile(path, 'utf8'))));
  assert.match(result.text, /syntax.*(?:threw|unavailable)/i);
  assert.match(result.text, /LSP.*(?:threw|unavailable)/i);
  assert.ok(referenceTokenCount(result.text) <= 4000);
  const written = (await executeWrite({ cwd, path: 'b.ts', content: 'const b = 1;\n', syntaxResolver: async () => { throw Error('syntax-boom'); } })).text;
  assert.match(written, new RegExp(computeTag(await readFile(join(cwd, 'b.ts'), 'utf8'))));
  assert.match(written, /syntax.*(?:threw|unavailable)/i);
});

test('huge edit refuses whole batch; a large write lands with a bounded receipt', async () => {
  const cwd = await dir();
  const paths = Array.from({length: 180}, (_, i) => join(cwd, `file-${i}.txt`));
  await Promise.all(paths.map(path => writeFile(path, 'old\n')));
  const patch = paths.map(path => `[${path}#${computeTag('old\n')}]\nREPLACE 1:\n+new`).join('\n');
  await assert.rejects(applyPatch({ cwd, patch }), /receipt_cannot_fit.*no files were written/is);
  assert.equal(await readFile(paths[0], 'utf8'), 'old\n');
  assert.equal(await readFile(paths.at(-1), 'utf8'), 'old\n');
  const nested = join(cwd, 'missing', 'deep', 'big.ts');
  const output = (await executeWrite({ cwd, path: nested, content: Array.from({length: 15000}, (_, i) => `const x${i} = ${i};`).join('\n') })).text;
  assert.ok(referenceTokenCount(output) <= 4000);
  assert.ok((await stat(nested)).isFile());
});

test('dense preview retains result under 4000 tokens and never authorizes unseen rows', async () => {
  const cwd = await dir(), path = join(cwd, 'dense.txt');
  await writeFile(path, 'old\n');
  const h = head((await renderRead({ cwd, path: 'dense.txt:1' })).text);
  const result = await applyPatch({ cwd, patch: `${h}\nREPLACE 1:\n+${'dense-'.repeat(12000)}` });
  assert.equal(result.details.files[0].status, 'landed');
  assert.ok(referenceTokenCount(result.text) <= 4000);
  assert.match(result.text, /\n1\| \(72000 chars not shown\)\nEOF after 1$/);
});

test('write fit refusal leaves nested parent absent, and wrapper warning preserves landed facts', async () => {
  const cwd = await dir();
  // The mandatory path itself exceeds 4,000 tokens before any mkdir/stat walk.
  const deep = Array.from({length: 800}, (_, i) => `segment-${i.toString().padStart(3, '0')}-long`).join('/');
  const path = `${deep}/end.md`;
  await assert.rejects(executeWrite({ cwd, path, content: '# short\n' }), /receipt_cannot_fit.*no files were written/is);
  await assert.rejects(stat(join(cwd, deep.split('/')[0])), { code: 'ENOENT' });
  const landed = (await executeWrite({ cwd, path: 'small.txt', content: 'new\n' })).text;
  const warned = appendMutationWarning(landed, 'qmd refresh '.repeat(20000));
  assert.ok(referenceTokenCount(warned) <= 4000);
  assert.match(warned, /qmd_refresh/);
  assert.match(warned, /Created small.txt/);
  assert.match(warned, new RegExp(computeTag(await readFile(join(cwd, 'small.txt'), 'utf8'))));
});

test('multi-file ledger lands all operations under matching [path#HASH], then move/delete', async () => {
  const cwd = await dir(), sessionId = `receipt-${Date.now()}`;
  await writeFile(join(cwd, 'a.txt'), 'one\ntwo\nthree\nfour\n');
  await writeFile(join(cwd, 'b.txt'), 'before\n');
  const a = head((await renderRead({ cwd, path: 'a.txt:1-1,4-4' })).text);
  const b = head((await renderRead({ cwd, path: 'b.txt:1' })).text);
  const result = await applyPatch({ cwd, sessionId, patch: `${a}\nREPLACE 1:\n+ONE\nREPLACE 2:\n+TWO\nREPLACE 3:\n+THREE\nREPLACE 4:\n+FOUR\n${b}\nREPLACE 1:\n+AFTER` });
  assert.deepEqual(result.details.files.map(f => f.status), ['landed', 'landed']);
  assert.doesNotMatch(result.text, /HELD:|RETRY/);
  assert.match(result.text, /\[b.txt#[0-9A-F]{8}\] → \[b.txt#[0-9A-F]{8}\]/);
  assert.ok(referenceTokenCount(result.text) <= 4000);
  assert.equal(await readFile(join(cwd, 'a.txt'), 'utf8'), 'ONE\nTWO\nTHREE\nFOUR\n');
  assert.deepEqual(result.details.residuals, []);
  assert.deepEqual(result.details.retry, { available: false, count: 0 });
  const moveHash = computeTag(await readFile(join(cwd, 'b.txt'), 'utf8'));
  const moved = await applyPatch({ cwd, patch: `[b.txt#${moveHash}]\nMOVE FILE TO c.txt` });
  assert.match(moved.text, /landed b.txt: move → \[c.txt#/);
  assert.ok(referenceTokenCount(moved.text) <= 4000);
  const deleted = await applyPatch({ cwd, patch: `[c.txt#${moveHash}]\nDELETE FILE` });
  assert.match(deleted.text, /landed c.txt: delete source #[0-9A-F]{8} invalidated/);
  assert.ok(referenceTokenCount(deleted.text) <= 4000);
});

test('partial ledger retains failed input line and LSP status/count without an unbounded diagnostic (ALLOW PARTIAL; atomic by default)', async () => {
  const cwd = await dir();
  await writeFile(join(cwd, 'one.ts'), 'const one = 1;\n');
  await writeFile(join(cwd, 'bad.ts'), 'const bad = 1;\n');
  const one = head((await renderRead({ cwd, path: 'one.ts:1' })).text);
  const bad = head((await renderRead({ cwd, path: 'bad.ts:1' })).text);
  const patch = `${bad}\nREPLACE X:\n+wrong\n${one}\nREPLACE 1:\n+const one = 2;\nCHECK LSP`;
  const atomic = await applyPatch({ cwd, patch });
  assert.equal(atomic.details.status, 'error');
  assert.equal(await readFile(join(cwd, 'one.ts'), 'utf8'), 'const one = 1;\n');
  const result = await applyPatch({ cwd, patch: `ALLOW PARTIAL\n${patch}`, lspValidator: async ({paths}) => ({root: cwd, files: paths.map(path => ({path, status:'unconfirmed', diagnostics:[], note:'launch failed '.repeat(3000)})), text:'launch failed '.repeat(3000)}) });
  assert.deepEqual(result.details.files.map(file => file.status), ['failed', 'landed']);
  assert.match(result.text, /failed bad.ts: section/);
  assert.match(result.text, /failed bad\.ts: section; Line 3: expected REPLACE/);
  assert.match(result.text, /LSP one\.ts: unconfirmed\b/);
  assert.doesNotMatch(result.text, /(?:launch failed ){200}/);
  assert.ok(referenceTokenCount(result.text) <= 4000);
});

test('long-row markers and a withheld preview stay bounded while #NEW_HASH grants full follow-up authority', async () => {
  const neighbor = `neighbor ${'u'.repeat(200)}`;
  for (const payload of ['X'.repeat(33000), '界 '.repeat(2200)]) {
    const cwd = await dir(), path = join(cwd, 'a.txt');
    await writeFile(path, `a\n${neighbor}\n`);
    const h = head((await renderRead({ cwd, path: 'a.txt:1-1' })).text);
    const result = await applyPatch({ cwd, patch: `${h}\nREPLACE 1:\n+${payload}` });
    assert.equal(result.details.files[0].status, 'landed');
    assert.match(result.text, new RegExp(`\\n1\\| \\(${payload.length} chars not shown\\)$`));
    const current = await readFile(path, 'utf8');
    assert.equal(snapshots.byContent(await realpath(path), current).seenLines.has(2), true);
    const follow = await applyPatch({ cwd, patch: `[a.txt#${computeTag(current)}]\nREPLACE 2:\n+CHANGED` });
    assert.equal(follow.details.files[0].status, 'landed');
    assert.equal(await readFile(path, 'utf8'), `${payload}\nCHANGED\n`);
  }
  // Ninety displayable islands exceed the optional budget: preview is withheld while staying under 4000 tokens.
  const cwd = await dir(), path = join(cwd, 'many.txt');
  const rows = Array.from({ length: 360 }, (_, index) => `line ${index + 1}`);
  await writeFile(path, `${rows.join('\n')}\n`);
  const h = head((await renderRead({ cwd, path: 'many.txt:1-359' })).text);
  const replaces = Array.from({ length: 90 }, (_, index) => `REPLACE ${index * 4 + 2}:\n+${'c'.repeat(160)}`).join('\n');
  const result = await applyPatch({ cwd, patch: `${h}\n${replaces}\nREPLACE 360:\n+CHANGED` });
  assert.equal(result.details.files[0].status, 'landed');
  assert.match(result.text, /\n  preview withheld: text budget\n/);
  assert.doesNotMatch(result.text, /\n\n\[many\.txt#/);
  const current = await readFile(path, 'utf8');
  assert.equal(snapshots.byContent(await realpath(path), current).seenLines.size, 360);
  assert.ok(referenceTokenCount(result.text) <= 4000);
});

test('receipt preflight refusal leaves disk untouched and mutates no snapshot', async () => {
  const cwd = await dir(), path = join(cwd, 'a.txt'), original = 'a\nunseen\n';
  await writeFile(path, original);
  const h = head((await renderRead({ cwd, path: 'a.txt:1-1' })).text);
  assert.equal(snapshots.byContent(await realpath(path), original).seenLines.has(2), false);
  const inserts = Array.from({ length: 1200 }, (_, i) => `INSERT AT START:\n+insert ${i}`).join('\n');
  await assert.rejects(applyPatch({ cwd, patch: `${h}\nREPLACE 2:\n+CHANGED\n${inserts}` }), /receipt_cannot_fit/);
  assert.equal(await readFile(path, 'utf8'), original);
  assert.equal(snapshots.byContent(await realpath(path), original).seenLines.has(2), false);
});

test('combined multi-line edit under matching [path#HASH] lands in 1 turn and authorizes follow-up', async () => {
  const cwd = await dir(), path = join(cwd, 'a.txt');
  await writeFile(path, 'a\ntarget\n');
  const h = head((await renderRead({ cwd, path: 'a.txt:1-1' })).text);
  const result = await applyPatch({ cwd, patch: `${h}\nREPLACE 1:\n+changed\nREPLACE 2:\n+CHANGED` });
  assert.equal(result.details.files[0].status, 'landed');
  assert.equal(await readFile(path, 'utf8'), 'changed\nCHANGED\n');
  const current = await readFile(path, 'utf8');
  assert.equal(snapshots.byContent(await realpath(path), current).seenLines.has(2), true);
  const follow = await applyPatch({ cwd, patch: `[a.txt#${computeTag(current)}]\nREPLACE 2:\n+FINAL` });
  assert.equal(follow.details.files[0].status, 'landed');
  assert.equal(await readFile(path, 'utf8'), 'changed\nFINAL\n');
});

test('insert + distant replace under one [path#HASH] compose atomically with original line coordinates', async () => {
  const cwd = await dir(), path = join(cwd, 'a.txt');
  const original = Array.from({ length: 60 }, (_, index) => index === 49 ? 'target-row' : `line ${index + 1}`).join('\n') + '\n';
  await writeFile(path, original);
  const h = head((await renderRead({ cwd, path: 'a.txt:1-1' })).text);
  const result = await applyPatch({ cwd, patch: `${h}\nINSERT BEFORE 1:\n+new\nREPLACE 50:\n+CHANGED` });
  assert.equal(result.details.files[0].status, 'landed');
  assert.match(result.text, /51:CHANGED/);
  const current = await readFile(path, 'utf8');
  assert.equal(current.split('\n')[0], 'new');
  assert.equal(current.split('\n')[50], 'CHANGED');
  assert.equal(snapshots.byContent(await realpath(path), current).seenLines.size, 61);
});

test('a large Markdown edit previews the authored island and records full post-edit snapshot authority', async () => {
  const cwd = await dir(), path = join(cwd, 'a.md');
  await writeFile(path, `# Title\n${Array.from({ length: 20 }, (_, index) => `a${index + 1}`).join('\n')}\n`);
  const h = head((await renderRead({ cwd, path: 'a.md:1-1' })).text);
  const result = await applyPatch({ cwd, patch: `${h}\nREPLACE 1:\n+${'X'.repeat(33000)}` });
  assert.match(result.text, /\n  REPLACE 1 → 1\n/);
  assert.match(result.text, /\n1\| \(33000 chars not shown\)\n2:a1\n3:a2$/);
  const current = await readFile(path, 'utf8');
  assert.ok(current.startsWith(`${'X'.repeat(33000)}\na1\n`));
  const authority = snapshots.byContent(await realpath(path), current).seenLines;
  assert.equal(authority.size, 21);
  assert.ok(referenceTokenCount(result.text) <= 4000);
});

test('write preflight errors cannot echo unbounded authored path aliases', async () => {
  const cwd = await dir();
  const alias = 'unused/../'.repeat(3000);
  for (const [path, content] of [[`${alias}new.txt`, '\u0000'], [alias, 'text']]) {
    await assert.rejects(executeWrite({ cwd, path, content }), error => {
      assert.match(error.message, /Write refused/);
      assert.ok(referenceTokenCount(error.message) <= 4000);
      return true;
    });
  }
  await assert.rejects(stat(join(cwd, 'new.txt')), { code: 'ENOENT' });
});

test('colliding move refusal identifies input lines without echoing unbounded aliases', async () => {
  const cwd = await dir();
  await writeFile(join(cwd, 'a.txt'), 'a\n');
  await writeFile(join(cwd, 'c.txt'), 'c\n');
  const a = head((await renderRead({ cwd, path: 'a.txt:1' })).text);
  await renderRead({ cwd, path: 'c.txt:1' });
  const c = `[${'unused/../'.repeat(3000)}c.txt#${computeTag('c\n')}]`;
  await assert.rejects(applyPatch({ cwd, patch: `${a}\nMOVE FILE TO b.txt\n${c}\nMOVE FILE TO b.txt` }), error => {
    assert.match(error.message, /conflicting_paths/);
    assert.match(error.message, /a\.txt \(input line 1\)/);
    assert.match(error.message, /c\.txt \(input line 3\)/);
    assert.match(error.message, /No files were written/);
    assert.ok(referenceTokenCount(error.message) <= 4000);
    return true;
  });
  assert.equal(await readFile(join(cwd, 'a.txt'), 'utf8'), 'a\n');
  assert.equal(await readFile(join(cwd, 'c.txt'), 'utf8'), 'c\n');
  await assert.rejects(stat(join(cwd, 'b.txt')), { code: 'ENOENT' });
});

function registered(register) {
  let tool;
  register({ registerTool(value) { tool = value; } });
  return async (cwd, params, signal) => tool.execute('mutation-proof', params, signal, undefined, { cwd });
}
function boundedMutation(result) {
  const text = result.content[0].text;
  assert.ok(referenceTokenCount(text) <= 4000);
  assert.ok(Buffer.byteLength(text) <= 128 * 1024);
  assert.ok(Buffer.byteLength(JSON.stringify(result.details)) <= 256 * 1024);
  assert.equal(result.details.schemaVersion, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(result.details)), result.details);
}
test('registered write exposes authored coordinates and retained operation rows', async () => {
  const cwd = await dir();
  const result = await registered(registerWriteTool)(cwd, { path: 'notes.md', content: 'one\ntwo\nthree\n' });
  boundedMutation(result);
  const file = result.details.files[0];
  assert.equal(file.effect, 'landed');
  assert.equal(file.metadata, undefined);
  assert.equal(await readFile(join(cwd, 'notes.md'), 'utf8'), 'one\ntwo\nthree\n');
  // Authored write rows: the requested body lands at final rows 1-3.
  assert.deepEqual(file.changes[0].coordinates, [{ start: 1, end: 3 }]);
  assert.equal(file.delta.comparison, 'complete');
  assert.equal(file.delta.writtenBasis, 'operation/final-content');
  assert.deepEqual(file.delta.writtenRows, [{ line: 1, text: 'one' }, { line: 2, text: 'two' }, { line: 3, text: 'three' }]);
  assert.equal(file.delta.writtenTotal, 3);
  assert.equal(file.delta.writtenRetained, 3);
  assert.equal(file.delta.writtenOmitted, 0);
  assert.equal(file.delta.writtenRetention, 'complete');
  assert.equal(file.delta.groups.every(group => group.attribution === 'authored'), true);
});

test('wrapper append keeps a near-ceiling landed receipt within the model-text ceilings', () => {
  // High-ratio rows model a receipt dominated by space-heavy path/preview
  // content; they tokenize quickly and reproduce the 159-byte warning window.
  const unit = 'a' + ' '.repeat(100);
  const build = bytes => { let text = ''; while (Buffer.byteLength(text) <= bytes) text += unit; return text; };
  const fits = build(130560 - 101);
  const fitsWarned = appendMutationWarning(fits, 'refresh scheduling failed');
  assert.ok(fitsWarned.length > fits.length, 'the fixed warning still fits inside the ceiling');
  assert.match(fitsWarned, /qmd_refresh/);
  assert.ok(referenceTokenCount(fitsWarned) <= 4000);
  assert.ok(Buffer.byteLength(fitsWarned) <= 128 * 1024);
  // Beyond 131072 - 159 bytes the fixed warning line cannot fit; the landed
  // receipt must survive instead of a post-effect throw erasing it.
  const ceiling = build(130914);
  assert.ok(referenceTokenCount(ceiling) <= 4000);
  const kept = appendMutationWarning(ceiling, 'refresh scheduling failed');
  assert.equal(kept, ceiling);
  assert.ok(Buffer.byteLength(kept) <= 128 * 1024);
});


test('write row evidence follows the encoded final buffer for CR, BOM+CRLF and Markdown rows', async () => {
  const cwd = await dir();
  const call = registered(registerWriteTool);
  // CR-only content is two logical rows on the shared display basis.
  await writeFile(join(cwd, 'cr.txt'), 'Q\n');
  const cr = await call(cwd, { path: 'cr.txt', content: 'A\rB\r', overwrite: true });
  boundedMutation(cr);
  const crFile = cr.details.files[0];
  assert.equal(crFile.effect, 'landed');
  assert.deepEqual(crFile.delta.groups.flatMap(group => group.newRows), ['A', 'B']);
  assert.deepEqual(crFile.delta.writtenRows, [{ line: 1, text: 'A' }, { line: 2, text: 'B' }]);
  assert.deepEqual(crFile.changes[0].coordinates, [{ start: 1, end: 2 }]);
  assert.equal(crFile.delta.writtenTotal, 2);
  assert.equal(crFile.delta.writtenRetained, 2);
  const crKey = await realpath(join(cwd, 'cr.txt'));
  assert.equal(snapshots.head(crKey)?.text, 'A\nB\n');
  assert.ok(snapshots.byContent(crKey, 'A\rB\r'), 'the snapshot must resolve disk-decoded content');
  // BOM + CRLF with trailing spaces: rows drop BOM/CR but keep trailing spaces.
  await writeFile(join(cwd, 'bom.txt'), Buffer.from('\ufeffOLD\r\n'));
  const bom = await call(cwd, { path: 'bom.txt', content: '\ufeffA  \r\nB\r\n', overwrite: true });
  boundedMutation(bom);
  const bomFile = bom.details.files[0];
  assert.equal(bomFile.effect, 'landed');
  assert.deepEqual(bomFile.delta.groups.flatMap(group => group.newRows), ['A  ', 'B']);
  assert.deepEqual(bomFile.delta.writtenRows, [{ line: 1, text: 'A  ' }, { line: 2, text: 'B' }]);
  assert.deepEqual(bomFile.changes[0].coordinates, [{ start: 1, end: 2 }]);
  // New Markdown CR content lands as authored; coordinates and written rows share one basis.
  const md = await call(cwd, { path: 'cr.md', content: 'alpha\rbeta\r' });
  boundedMutation(md);
  const mdFile = md.details.files[0];
  assert.equal(mdFile.effect, 'landed');
  assert.equal(await readFile(join(cwd, 'cr.md'), 'utf8'), 'alpha\rbeta\r');
  assert.deepEqual(mdFile.changes[0].coordinates, [{ start: 1, end: 2 }]);
  assert.deepEqual(mdFile.delta.writtenRows, [{ line: 1, text: 'alpha' }, { line: 2, text: 'beta' }]);
  assert.deepEqual(mdFile.delta.groups[0].newRows, ['alpha', 'beta'], 'aligned new rows share written-row numbering');
  assert.ok(snapshots.byContent(await realpath(join(cwd, 'cr.md')), 'alpha\rbeta\r'));
});

test('lone-surrogate write lands as U+FFFD and rows, snapshot and hash follow the bytes', async () => {
  const cwd = await dir(), path = join(cwd, 'surr.txt');
  const result = await registered(registerWriteTool)(cwd, { path: 'surr.txt', content: '\ud800\n' });
  boundedMutation(result);
  const file = result.details.files[0];
  assert.equal(file.effect, 'landed');
  const raw = await readFile(path);
  assert.deepEqual([...raw], [0xef, 0xbf, 0xbd, 0x0a], 'Node UTF-8 encodes a lone surrogate as U+FFFD');
  const disk = raw.toString('utf8');
  assert.deepEqual(file.delta.writtenRows, [{ line: 1, text: '\ufffd' }]);
  assert.deepEqual(file.changes[0].coordinates, [{ start: 1, end: 1 }]);
  const key = await realpath(path);
  const snapshot = snapshots.head(key);
  assert.ok(snapshot, 'snapshot recorded');
  assert.ok(snapshot.text.includes('\ufffd'));
  assert.ok(!snapshot.text.includes('\ud800'), 'snapshot must not keep the unencoded payload');
  assert.equal(file.hash, computeTag(disk), 'receipt hash must match a fresh disk read');
  assert.ok(snapshots.byContent(key, disk), 'disk content must resolve to the recorded snapshot');
});

test('lone-surrogate edit keeps snapshot, receipt identity and delivered rows on encoded bytes', async () => {
  const cwd = await dir(), path = join(cwd, 'edit-surr.txt');
  await writeFile(path, 'old\n');
  const h = head((await renderRead({ cwd, path: 'edit-surr.txt:1' })).text);
  const result = await registered(registerEditTool)(cwd, { input: `${h}\nREPLACE 1:\n+\ud800` });
  boundedMutation(result);
  const file = result.details.files[0];
  assert.equal(file.effect, 'landed');
  const raw = await readFile(path);
  assert.deepEqual([...raw], [0xef, 0xbf, 0xbd, 0x0a]);
  const disk = raw.toString('utf8');
  assert.deepEqual(file.delta.writtenRows, [{ line: 1, text: '\ufffd' }]);
  const key = await realpath(path);
  const snapshot = snapshots.head(key);
  assert.ok(snapshot && snapshot.text.includes('\ufffd') && !snapshot.text.includes('\ud800'), 'snapshot records the encoded final content');
  assert.equal(file.hash, computeTag(disk));
  assert.ok(result.content[0].text.includes(computeTag(disk)), 'receipt identity carries the landed hash');
  assert.ok(snapshots.byContent(key, disk), 'a fresh read resolves the recorded snapshot');
});

test('registered mutation data preserves captured net delta and bounds oversized bodies out of details', async () => {
  const cwd = await dir(), path = join(cwd, 'delta.txt');
  await writeFile(path, 'A\nB\nC\n');
  const h = head((await renderRead({ cwd, path: 'delta.txt:1-1' })).text);
  const result = await registered(registerEditTool)(cwd, { input: `${h}\nINSERT AFTER 1:\n+NEW\nREPLACE 3:\n+${'PRIVATE_HELD_'.repeat(40000)}` });
  boundedMutation(result);
  const file = result.details.files[0];
  assert.equal(file.effect, 'landed');
  assert.equal(file.confirmation.snapshot, 'recorded');
  assert.equal(file.changes[0].application, 'applied');
  assert.equal(file.changes[1].application, 'applied');
  assert.equal(file.delta.added, 2);
  assert.equal(file.delta.removed, 1);
  assert.deepEqual(file.delta.groups[0].newRows, ['NEW']);
  assert.equal(file.delta.writtenBasis, 'operation/final-content');
  assert.equal(file.delta.writtenTotal, 2);
  assert.deepEqual(file.delta.writtenRows, [{ line: 2, text: 'NEW' }]);
  assert.equal(file.bytes.changed, true);
  assert.equal(result.details.retry.available, false);
  assert.deepEqual(result.details.residuals, []);
  assert.ok(!JSON.stringify(result.details).includes('PRIVATE_HELD_'));
  assert.ok(!JSON.stringify(file.changes).includes('"body"'));
});

test('registered write separates raw bytes, line content, snapshot and unchanged preparation', async () => {
  const cwd = await dir(), path = join(cwd, 'raw.txt');
  const call = registered(registerWriteTool);
  const before = '\ufeffA  \r\nB\r\n';
  await writeFile(path, before);
  const result = await call(cwd, { path: 'raw.txt', overwrite: true, content: 'A \nB\nNEW' });
  boundedMutation(result);
  const file = result.details.files[0];
  assert.equal(file.effect, 'landed');
  assert.equal(file.bytes.changed, true);
  assert.equal(file.bytes.before.bom, true);
  assert.equal(file.bytes.after.bom, false);
  assert.equal(file.bytes.before.eol.crlf, 2);
  assert.equal(file.bytes.after.eofNewline, false);
  assert.equal(file.delta.added, 2);
  assert.equal(file.delta.removed, 1);
  assert.ok(file.delta.groups.flatMap(group => group.oldRows).includes('A  '));
  const same = await call(cwd, { path: 'raw.txt', overwrite: true, content: 'A \nB\nNEW' });
  boundedMutation(same);
  assert.equal(same.details.files[0].effect, 'unchanged-at-preparation');
  assert.equal(same.details.files[0].bytes.changed, false);
  assert.equal(same.details.files[0].delta.writtenRetention, 'unavailable');
  assert.equal(same.details.files[0].delta.writtenReason, 'no-written-rows');
  assert.equal(same.details.files[0].changes[0].coordinates, undefined);
  await writeFile(path, Buffer.from([0xff, 10]));
  const lossy = await call(cwd, { path: 'raw.txt', overwrite: true, content: '\ufffd\n' });
  boundedMutation(lossy);
  assert.equal(lossy.details.files[0].bytes.changed, true);
  assert.equal(lossy.details.files[0].bytes.before.lossy, true);
  assert.equal(lossy.details.files[0].delta.added, 0);
  assert.equal(lossy.details.files[0].delta.removed, 0);
});

test('snapshot failure after physical write remains landed with confirmation unconfirmed', async () => {
  const cwd = await dir();
  const original = snapshots.record;
  try {
    snapshots.record = () => { throw Error('snapshot fault'); };
    const result = await registered(registerWriteTool)(cwd, { path: 'landed.txt', content: 'new\n' });
    boundedMutation(result);
    assert.equal(result.details.files[0].effect, 'landed');
    assert.equal(result.details.files[0].confirmation.snapshot, 'unconfirmed');
    assert.equal(result.details.files[0].changes[0].application, 'applied');
    assert.equal(await readFile(join(cwd, 'landed.txt'), 'utf8'), 'new\n');
  } finally { snapshots.record = original; }
});

test('filesystem fault witnesses distinguish pre-effect, restored and unconfirmed edit states', async () => {
  for (const mode of ['staging', 'restored', 'unconfirmed']) {
    const cwd = await dir(), path = join(cwd, 'fault.txt');
    const originalBytes = Buffer.from([0xff, 10, ...Buffer.from('old\n')]);
    await writeFile(path, originalBytes);
    const canonical = await realpath(path);
    const h = head((await renderRead({ cwd, path: 'fault.txt:1-2' })).text);
    const rename = fs.promises.rename, write = fs.promises.writeFile;
    let witnessed = false;
    try {
      fs.promises.writeFile = async (target, ...args) => {
        if (mode === 'staging' && String(target).endsWith('.tmp')) { witnessed = true; throw Error('stage fault'); }
        return write(target, ...args);
      };
      fs.promises.rename = async (source, target) => {
        if (String(source).endsWith('.bak') && mode === 'unconfirmed') throw Error('rollback fault');
        const returned = await rename(source, target);
        if (String(source).endsWith('.tmp') && String(target) === canonical) { witnessed = true; throw Error('after real rename'); }
        return returned;
      };
      syncBuiltinESMExports();
      const result = await registered(registerEditTool)(cwd, { input: `${h}\nREPLACE 2:\n+new` });
      boundedMutation(result);
      assert.equal(witnessed, true, mode);
      const file = result.details.files[0];
      assert.equal(file.effect, mode === 'staging' ? 'not-landed' : mode === 'restored' ? 'restored-after-failure' : 'final-state-unconfirmed');
      if (mode === 'restored') assert.equal(file.changes[0].coordinates, undefined, 'a restored file has no final-row coordinates');
      assert.equal(file.changes[0].application, mode === 'unconfirmed' ? 'unconfirmed' : 'prepared-only');
      if (mode !== 'unconfirmed') assert.deepEqual(await readFile(path), originalBytes, mode);
      else { assert.equal((await readFile(path, 'utf8')).endsWith('new\n'), true); assert.equal(file.bytes, undefined); assert.equal(file.delta, undefined); }
    } finally { fs.promises.rename = rename; fs.promises.writeFile = write; syncBuiltinESMExports(); }
  }
});

test('write I/O may fail after a physical effect without inventing a confirmed delta', async () => {
  const cwd = await dir(), path = join(cwd, 'write-fault.txt');
  const original = fs.promises.writeFile;
  let witnessed = false;
  try {
    fs.promises.writeFile = async (target, ...args) => {
      await original(target, ...args);
      if (String(target) === path) { witnessed = true; throw Error('after real write'); }
    };
    syncBuiltinESMExports();
    const result = await registered(registerWriteTool)(cwd, { path: 'write-fault.txt', content: 'new\n' });
    boundedMutation(result);
    assert.equal(witnessed, true);
    assert.equal(result.details.files[0].effect, 'final-state-unconfirmed');
    assert.equal(result.details.files[0].delta, undefined);
    assert.equal(result.details.files[0].hash, undefined);
    assert.equal(await readFile(path, 'utf8'), 'new\n');
  } finally { fs.promises.writeFile = original; syncBuiltinESMExports(); }
});

test('aborted alignment retains labelled written rows and no fabricated totals', async () => {
  const cwd = await dir(), path = join(cwd, 'large.txt');
  const rows = Array.from({ length: 22000 }, (_, index) => `row ${index + 1}`);
  await writeFile(path, `${rows.join('\n')}\n`);
  const h = head((await renderRead({ cwd, path: 'large.txt:21000-21000' })).text);
  const result = await registered(registerEditTool)(cwd, { input: `${h}\nREPLACE 21000:\n+WRITTEN` });
  boundedMutation(result);
  const file = result.details.files[0];
  assert.equal(file.effect, 'landed');
  assert.equal(file.delta.comparison, 'aborted');
  assert.equal(file.delta.reason, 'input-row-budget');
  assert.equal(file.delta.added, undefined);
  assert.equal(file.delta.removed, undefined);
  assert.equal(file.delta.totalGroups, undefined);
  assert.deepEqual(file.delta.writtenRows, [{ line: 21000, text: 'WRITTEN' }]);
  assert.equal(file.delta.writtenBasis, 'operation/final-content');
  assert.equal(file.delta.writtenTotal, 1);
  assert.equal(file.delta.writtenRetained, 1);
  assert.equal(file.delta.writtenOmitted, 0);
  assert.equal(file.delta.writtenRetention, 'complete');
});

test('thrown alignment is advisory through registered write with real bytes intact', async () => {
  const url = import.meta.resolve('diff');
  const propagated = ['/src/tools/write.ts', '/src/core/write-core.ts', '/src/core/mutation-result.ts'];
  const hook = registerHooks({
    resolve(specifier, context, next) {
      const resolved = next(specifier, context);
      if (context.parentURL?.includes('?alignment-fault')) {
        if (specifier === 'diff') return { ...resolved, url: url + '?alignment-fault' };
        if (propagated.some(path => resolved.url.endsWith(path))) return { ...resolved, url: resolved.url + '?alignment-fault' };
      }
      return resolved;
    },
    load(target, context, next) {
      if (target === url + '?alignment-fault') return { format: 'module', source: `export * from ${JSON.stringify(url + '?original')}; export function diffArrays() { throw new Error('alignment fault'); }`, shortCircuit: true };
      return next(target, context);
    },
  });
  // A new module instance observes the process-local dependency hook. Existing
  // production modules and other tests retain their original dependency graph.
  try {
    const { registerWriteTool: faultWrite } = await import('../src/tools/write.ts?alignment-fault');
    const cwd = await dir();
    await writeFile(join(cwd, 'fault-diff.txt'), 'old\n');
    const result = await registered(faultWrite)(cwd, { path: 'fault-diff.txt', content: 'new\n', overwrite: true });
    boundedMutation(result);
    assert.equal(result.details.files[0].effect, 'landed');
    assert.equal(await readFile(join(cwd, 'fault-diff.txt'), 'utf8'), 'new\n');
    const delta = result.details.files[0].delta;
    assert.equal(delta.comparison, 'failed');
    assert.equal(delta.added, undefined);
    assert.equal(delta.removed, undefined);
    assert.deepEqual(delta.writtenRows, [{ line: 1, text: 'new' }]);
  } finally { hook.deregister(); }
});

test('distant repeated rows remain captured net facts and README frontmatter stays as authored', async () => {
  const cwd = await dir(), path = join(cwd, 'README.md');
  const before = ['---', 'updated: "1999-01-01 00Z"', '---', ...Array(80).fill('same'), 'middle', ...Array(80).fill('same'), 'tail', ''];
  await writeFile(path, before.join('\n'));
  const h = head((await renderRead({ cwd, path: 'README.md:10-10,150-150' })).text);
  const result = await registered(registerEditTool)(cwd, { input: `${h}\nREPLACE 10:\n+EARLY  \nREPLACE 150:\n+LATE\t` });
  boundedMutation(result);
  const file = result.details.files[0], after = await readFile(path, 'utf8');
  assert.equal(file.metadata, undefined);
  assert.equal(after, before.map((line, index) => index === 9 ? 'EARLY  ' : index === 149 ? 'LATE\t' : line).join('\n'));
  assert.equal(file.delta.comparison, 'complete');
  assert.equal(file.delta.added, 2);
  assert.equal(file.delta.removed, 2);
  assert.ok(file.delta.groups.length >= 2);
  assert.ok(file.delta.groups.every(group => group.attribution === 'authored'));
  const original = before.slice(0, -1);
  for (const group of [...file.delta.groups].reverse()) {
    assert.deepEqual(original.slice(group.oldStart - 1, group.oldStart - 1 + group.oldRows.length), group.oldRows);
    original.splice(group.oldStart - 1, group.oldRows.length, ...group.newRows);
  }
  assert.equal(`${original.join('\n')}\n`, after);
  assert.deepEqual(file.changes.map(change => change.coordinates), [[{ start: 10, end: 10 }], [{ start: 150, end: 150 }]]);
  assert.ok(file.delta.groups.some(group => group.newRows.includes('EARLY  ')));
  assert.ok(file.delta.groups.some(group => group.newRows.includes('LATE\t')));
  assert.equal(file.delta.writtenBasis, 'operation/final-content');
  assert.equal(file.delta.writtenTotal, 2);
  assert.equal(file.delta.writtenRetained, 2);
  assert.equal(file.delta.writtenOmitted, 0);
  assert.equal(file.delta.writtenRetention, 'complete');
  assert.deepEqual(file.delta.writtenRows, [{ line: 10, text: 'EARLY  ' }, { line: 150, text: 'LATE\t' }]);
});

test('serialized JSON escaping and fair per-file retention do not crowd out mandatory outcomes', async () => {
  const cwd = await dir(), names = Array.from({ length: 8 }, (_, index) => `escaped"界-${index}.txt`);
  const big = 'row \\" 界\t'.repeat(4500);
  const patches = [];
  for (const [index, name] of names.entries()) {
    await writeFile(join(cwd, name), 'old1\nkeep2\nold3\nkeep4\nold5\nkeep6\n');
    const h = head((await renderRead({ cwd, path: `${name}:1-6` })).text);
    patches.push(`${h}\nREPLACE 1:\n+short ${index}\nREPLACE 3:\n+${big}\nREPLACE 5:\n+tail ${index}`);
  }
  const result = await registered(registerEditTool)(cwd, { input: patches.join('\n') });
  boundedMutation(result);
  assert.equal(result.details.files.length, 8);
  for (const [index, file] of result.details.files.entries()) {
    assert.equal(file.effect, 'landed');
    assert.equal(file.delta.added, 3); assert.equal(file.delta.removed, 3);
    assert.equal(file.delta.retention, 'bounded');
    assert.equal(file.delta.retainedGroups, 2); assert.equal(file.delta.omittedGroups, 1);
    assert.deepEqual(file.delta.groups.flatMap(group => group.newRows), [`short ${index}`, `tail ${index}`]);
    assert.equal(file.delta.writtenTotal, 3);
    assert.equal(file.delta.writtenRetained, 2);
    assert.equal(file.delta.writtenOmitted, 1);
    assert.equal(file.delta.writtenRetention, 'bounded');
    assert.equal(file.delta.writtenReason, 'whole-result/byte-budget');
    assert.equal((await readFile(join(cwd, names[index]), 'utf8')).split('\n')[2], big);
  }
});

test('cancellation and empty creation keep path effects distinct from preparation and byte equality', async () => {
  const cwd = await dir(), controller = new AbortController(); controller.abort();
  await writeFile(join(cwd, 'cancel.txt'), 'old\n');
  const h = head((await renderRead({ cwd, path: 'cancel.txt:1-1' })).text);
  const tool = registered(registerEditTool);
  const result = await tool(cwd, { input: `${h}\nREPLACE 1:\n+new` }, controller.signal);
  boundedMutation(result);
  assert.equal(result.details.files[0].effect, 'not-landed');
  assert.equal(result.details.files[0].changes[0].application, 'prepared-only');
  assert.equal(result.details.cancelled, true);
  assert.equal(await readFile(join(cwd, 'cancel.txt'), 'utf8'), 'old\n');
  const created = await registered(registerWriteTool)(cwd, { path: 'empty.txt', content: '' });
  boundedMutation(created);
  assert.equal(created.details.files[0].operation, 'create');
  assert.equal(created.details.files[0].effect, 'landed');
  assert.equal(created.details.files[0].bytes.changed, false);
  assert.equal((await stat(join(cwd, 'empty.txt'))).size, 0);
});

test('receipt truthfulness: clean syntax is silent and a large write returns a compact receipt without echoing full body', async () => {
  const cwd = await dir();
  const syntaxResolver = async () => ({ diagnostics: [] });
  const written = await executeWrite({ cwd, path: 'clean.ts', content: 'const a = 1;\n', syntaxResolver });
  assert.doesNotMatch(written.text, /Syntax/i);
  const edited = await applyPatch({ cwd, patch: `[clean.ts#${computeTag('const a = 1;\n')}]\nREPLACE 1:\n+const a = 2;\nCHECK LSP`, syntaxResolver, lspValidator: async ({ paths }) => ({ files: paths.map(path => ({ path, status: 'clean', diagnostics: [] })), text: 'LSP validation:\nClean: clean.ts' }) });
  assert.doesNotMatch(edited.text, /Syntax/i);
  assert.doesNotMatch(edited.text, /LSP|Clean:/);
  const large = await executeWrite({ cwd, path: 'large.txt', content: `${Array.from({ length: 6000 }, (_, i) => `row ${i}`).join('\n')}\n` });
  assert.match(large.text, /\[large\.txt#[0-9A-F]{8}\] · 6000 lines · \d+ bytes · written/);
  assert.doesNotMatch(large.text, /\n1:row 0\n/);
});

test('receipt truthfulness: bounds and unknown hash failures are stated once, without claiming landed work', async () => {
  const cwd = await dir();
  await writeFile(join(cwd, 'bounds.txt'), 'one\ntwo\n');
  const h = head((await renderRead({ cwd, path: 'bounds.txt:1..2' })).text);
  const bounds = await applyPatch({ cwd, patch: `${h}\nREPLACE 9:\n+NINE` });
  assert.equal(bounds.details.status, 'error');
  assert.match(bounds.text, /REPLACE 9 → REJECTED: .*2 (?:lines|rows)/);
  assert.equal(bounds.text.split('REJECTED:').length - 1, 1);
  assert.doesNotMatch(bounds.text, /remain landed|\n[12]:/);
  const unknown = await applyPatch({ cwd, patch: '[bounds.txt#00000000]\nREPLACE 1:\n+ONE' });
  assert.equal(unknown.text.split('unknown_hash').length - 1, 1);
  assert.doesNotMatch(unknown.text, /remain landed/);
});

test('receipt truthfulness: stale hash fails cleanly with [path#CURRENT_HASH] and target window, zero RETRY', async () => {
  const cwd = await dir();
  await writeFile(join(cwd, 'stale-once.txt'), 'one\ntwo\nthree\nfour\nfive\nsix\n');
  const h = head((await renderRead({ cwd, path: 'stale-once.txt:1..6' })).text);
  await writeFile(join(cwd, 'stale-once.txt'), 'one\ntwo\nthree\nfour\nfive\nSIX_DISK\n');
  const failed = await applyPatch({ cwd, patch: `${h}\nREPLACE 6:\n+SIX_PATCH` });
  assert.equal(failed.details.status, 'error');
  assert.equal(failed.details.files[0].status, 'failed');
  assert.match(failed.text, new RegExp(`\\[stale-once\\.txt#${computeTag('one\ntwo\nthree\nfour\nfive\nSIX_DISK\n')}\\]`));
  assert.match(failed.text, /6:SIX_DISK/);
  assert.doesNotMatch(failed.text, /HELD:|RETRY 1/);
  assert.equal(await readFile(join(cwd, 'stale-once.txt'), 'utf8'), 'one\ntwo\nthree\nfour\nfive\nSIX_DISK\n');
});
