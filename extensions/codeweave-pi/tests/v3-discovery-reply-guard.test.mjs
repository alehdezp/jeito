import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { registerFindTool } from '../src/tools/find.ts';
import { registerLsTool } from '../src/tools/ls.ts';
import { referenceTokenCount } from '../src/core/harness-result.ts';
const dense = '界甲乙丙丁戊己庚辛壬癸\n'.repeat(500);
assert.ok(referenceTokenCount(dense) > 4000, 'pressure fixture must exceed the accepted complete-reply ceiling');
function output(text, complete = true, returned = 1) {
  return { text, structured: { schemaVersion: 1, operation: 'fixture', data: { entries: [{ path: 'kept.ts', kind: 'file' }] }, completeness: { complete, returned, total: 20, ...(complete ? {} : { reason: 'budget' }) }, diagnostics: [] } };
}
for (const [name, register, args] of [['find', registerFindTool, { pattern: '*.ts' }], ['ls', registerLsTool, { view: 'tree', depth: 2 }]]) {
  test(`${name} refits whole native units once without changing the discovery question`, async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'discovery-budget-'));
    try {
      const calls = []; let tool;
      register({ registerTool(value) { tool = value; } }, { callNative: async input => {
        calls.push(input); return calls.length === 1 ? output(dense) : output('kept.ts  file\n… truncated (19 entries omitted, budget: 875)', false);
      }});
      const result = await tool.execute('id', { ...args, visibility: 'all', sort: 'path', budget: 1000000 }, undefined, undefined, { cwd });
      assert.ok(referenceTokenCount(result.content[0].text) <= 4000);
      assert.match(result.content[0].text, /kept.ts/);
      assert.equal(result.details.native.completeness.returned, 1);
      assert.equal(result.details.native.completeness.complete, false);
      assert.equal(calls.length, 2);
      assert.ok(calls[1].args.budget < calls[0].args.budget);
      const { budget: _a, ...first } = calls[0].args;
      const { budget: _b, ...second } = calls[1].args;
      assert.deepEqual(second, first);
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  });
  test(`${name} indivisible and error replies are bounded refusals, not zero matches`, async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'discovery-unfit-'));
    try {
      for (const fail of [false, true]) {
        let tool; let calls = 0;
        register({ registerTool(value) { tool = value; } }, { callNative: async () => { calls++; if (fail) throw new Error(dense); return output(dense); }});
        const result = await tool.execute('id', args, undefined, undefined, { cwd });
        assert.ok(referenceTokenCount(result.content[0].text) <= 4000);
        assert.match(result.content[0].text, /withheld|failed/i);
        assert.doesNotMatch(result.content[0].text, /zero matches|absence is verified/i);
        assert.ok(calls <= 2);
      }
      let tool;
      register({ registerTool(value) { tool = value; } });
      const invalid = await tool.execute('id', { ...args, visibility: dense }, undefined, undefined, { cwd });
      assert.ok(referenceTokenCount(invalid.content[0].text) <= 4000);
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  });
}

test('find budget-limited zero is not absence and pattern counts describe displayed entries', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'find-partial-zero-'));
  try {
    let tool;
    registerFindTool({ registerTool(value) { tool = value; } }, { callNative: async () => {
      const result = output('… truncated (20 entries omitted)', false, 0);
      result.structured.data = { entries: [], patterns: [{ input: '*.ts' }, { input: '*.md' }] };
      return result;
    }});
    const result = await tool.execute('id', { patterns: ['*.ts', '*.md'] }, undefined, undefined, { cwd });
    assert.doesNotMatch(result.content[0].text, /zero matches/);
    assert.match(result.content[0].text, /returned entries only; zero does not establish absence/);
    assert.match(result.content[0].text, /reply incomplete/);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test('ls refitting does not repeat its automatic all-visibility probe', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'ls-refit-zero-'));
  try {
    let tool; const calls = [];
    registerLsTool({ registerTool(value) { tool = value; } }, { callNative: async input => {
      calls.push(input);
      if (input.args.visibility === 'all') return output('kept.ts', true, 1);
      return output(input.args.budget === 875 ? 'Empty under project rules.' : dense, true, 0);
    }});
    const result = await tool.execute('id', { view: 'tree' }, undefined, undefined, { cwd });
    assert.equal(calls.filter(call => call.args.visibility === 'all').length, 1);
    assert.equal(calls.filter(call => call.args.visibility === 'project').length, 2);
    assert.match(result.content[0].text, /filter-caused, not absence/);
    assert.ok(referenceTokenCount(result.content[0].text) <= 4000);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});
