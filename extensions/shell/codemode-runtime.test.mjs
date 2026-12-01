import assert from 'node:assert/strict';
import { test } from 'node:test';
import { installCodemodeRuntime } from './codemode-runtime.ts';

// A small native-boundary double, not another dispatcher. Actual protected
// scheduling, permission and worker behavior are exercised by the stock CLI gate.
function harness() {
  let executions = 0;
  class Recorder {
    calls = []; usage;
    addUsage(value) {
      const sum = { ...(this.usage ?? {}) };
      for (const [key, amount] of Object.entries(value)) sum[key] = (sum[key] ?? 0) + amount;
      this.usage = sum;
    }
    get totalUsage() { return this.usage; }
    snapshot() { return this.calls.length ? { calls: this.calls.map(call => ({ ...call })), complete: this.calls.every(call => call.status === 'ok') } : undefined; }
  }
  class NativeRunner {
    scopes = new Map();
    async execute(caller, _name, args, options) {
      executions++;
      let scope = this.scopes.get(caller);
      if (!scope) { scope = { recorder: new Recorder(), nextId: 1, holdsQueue: false }; this.scopes.set(caller, scope); }
      const id = `${caller}/${scope.nextId++}`;
      const record = { id, status: 'unfinished' }; scope.recorder.calls.push(record);
      this.scopes.set(id, { recorder: scope.recorder, nextId: 1, holdsQueue: true });
      try {
        await args?.run?.(options?.signal);
        record.status = 'ok';
        if (args?.usage) scope.recorder.addUsage(args.usage);
        return { id };
      } finally { this.scopes.delete(id); }
    }
    takeRecord(id) {
      const scope = this.scopes.get(id); this.scopes.delete(id);
      return scope ? { calls: scope.recorder.snapshot(), usage: scope.recorder.totalUsage } : undefined;
    }
    clear() { this.scopes.clear(); }
  }
  class Session {
    _nestedToolCalls;
    _bindExtensionCore(runner) { runner.session = this; }
    execute(caller, name, args, options) {
      this._nestedToolCalls ??= new NativeRunner();
      return this._nestedToolCalls.execute(caller, name, args, options);
    }
  }
  class ExtensionRunner {
    stale = false;
    assertActive() { if (this.stale) throw new Error('native context stale'); }
    createToolContext(caller, signal) {
      const runner = this;
      return Object.defineProperties({ get cwd() { runner.assertActive(); return '/native'; } }, {
        tools: { get() { runner.assertActive(); return ['native']; } },
        executeTool: { value: (name, args, options = {}) => runner.session.execute(caller, name, args, { ...options, signal: options.signal ?? signal }) },
      });
    }
    async emit() {}
    invalidate() { this.stale = true; }
  }
  const sdk = { AgentSession: Session, ExtensionRunner };
  installCodemodeRuntime(sdk);
  const session = new Session(), runner = new ExtensionRunner(); session._bindExtensionCore(runner);
  return { sdk, session, runner, context: id => runner.createToolContext(id), executions: () => executions };
}

test('startup installation is idempotent and leaves native capability owners alone', () => {
  const h = harness(), context = h.sdk.ExtensionRunner.prototype.createToolContext;
  installCodemodeRuntime(h.sdk);
  assert.equal(h.sdk.ExtensionRunner.prototype.createToolContext, context);
  assert.doesNotThrow(() => installCodemodeRuntime({ TOOL_CALL_SCOPE_RETENTION_API_VERSION: 1 }));
  assert.throws(() => installCodemodeRuntime({}), /does not expose/);
});

test('context preserves lazy getters and delegates every call to the original native runner', async () => {
  const h = harness(), ctx = h.context('root');
  assert.equal(ctx.cwd, '/native'); assert.deepEqual(ctx.tools, ['native']);
  assert.equal(Object.getOwnPropertyDescriptor(ctx, 'toolCallId').writable, false);
  assert.equal(ctx.toolCallId, 'root');
  await ctx.executeTool('leaf', {});
  assert.equal(h.executions(), 1);
  h.runner.invalidate();
  assert.throws(() => ctx.cwd, /stale/);
  assert.throws(() => ctx.executeTool('leaf', {}), /stale/);
});

test('retention preserves IDs across root reporting and agent end, with native usage deltas once', async () => {
  const h = harness(), ctx = h.context('root'), lease = ctx.retainToolCalls();
  const first = await ctx.executeTool('leaf', { usage: { tokens: 7, futureField: 2 } });
  assert.equal(first.id, 'root/1');
  const root = h.session._nestedToolCalls.takeRecord('root');
  assert.deepEqual(root.usage, { tokens: 7, futureField: 2 });
  h.session._nestedToolCalls.clear(); await h.runner.emit({ type: 'agent_end' });
  const second = await ctx.executeTool('leaf', { usage: { tokens: 11, futureField: 4 } });
  assert.equal(second.id, 'root/2'); assert.equal(h.executions(), 2);
  assert.deepEqual(lease.collectUnreported({ tokens: 1, futureField: 1 }).usage, { tokens: 12, futureField: 5 });
  assert.equal(lease.collectUnreported().usage, undefined);
  assert.equal(lease.collectUnreported().calls.calls.length, 0);
  await lease.release(); await lease.release();
  assert.equal(h.session._nestedToolCalls.scopes.size, 0);
  assert.doesNotThrow(() => lease.collectUnreported());
});

test('early receipts before lazy runner construction do not leak retained roots', async () => {
  const h = harness(), ctx = h.context('early'), lease = ctx.retainToolCalls();
  assert.equal(h.session._nestedToolCalls, undefined);
  await h.runner.emit({ type: 'agent_end' });
  assert.equal((await ctx.executeTool('leaf', {})).id, 'early/1');
  await lease.release();
  assert.equal(h.session._nestedToolCalls.scopes.size, 0);
  const next = ctx.retainToolCalls();
  assert.notEqual(next.signal, lease.signal, 'completed early root was discarded');
  await next.release(); await h.runner.emit({ type: 'agent_end' });
});

test('release drains native work, cancellation follows invalidation, and stale leases reject reads', async () => {
  const h = harness(), ctx = h.context('pending'), lease = ctx.retainToolCalls();
  let settle;
  const pending = ctx.executeTool('leaf', { run: signal => new Promise((resolve, reject) => {
    settle = resolve; signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }) });
  h.session._nestedToolCalls.takeRecord('pending');
  let released = false;
  const done = lease.release().then(() => { released = true; });
  await Promise.resolve(); assert.equal(released, false);
  settle(); await pending; await done;
  assert.equal(h.session._nestedToolCalls.scopes.size, 0);
  await h.runner.emit({ type: 'session_tree' });
  assert.throws(() => lease.collectUnreported(), /previous session branch/);
  const fresh = h.context('cancel'), cancelled = fresh.retainToolCalls();
  const work = fresh.executeTool('leaf', { run: signal => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })) });
  h.runner.invalidate();
  await assert.rejects(work, /disposed or branch changed/);
  assert.equal(cancelled.signal.aborted, true);
  await cancelled.release();
});

test('late lease acquisition adopts existing native usage before root reporting', async () => {
  const h = harness(), ctx = h.context('late');
  await ctx.executeTool('leaf', { usage: { tokens: 7 } });
  const lease = ctx.retainToolCalls();
  await ctx.executeTool('leaf', { usage: { tokens: 3 } });
  await lease.release();
  assert.deepEqual(h.session._nestedToolCalls.takeRecord('late').usage, { tokens: 10 });
  assert.equal(lease.collectUnreported().usage, undefined);
  assert.equal(h.session._nestedToolCalls.scopes.size, 0);
});

test('late leases preserve an existing native scope through takeRecord and clear', async () => {
  const h = harness(), ctx = h.context('late');
  assert.equal((await ctx.executeTool('leaf', { usage: { tokens: 7 } })).id, 'late/1');
  const lease = ctx.retainToolCalls();
  assert.deepEqual(h.session._nestedToolCalls.takeRecord('late').usage, { tokens: 7 });
  h.session._nestedToolCalls.clear(); await h.runner.emit({ type: 'agent_end' });
  assert.equal((await ctx.executeTool('leaf', { usage: { tokens: 3 } })).id, 'late/2');
  assert.deepEqual(lease.collectUnreported().usage, { tokens: 3 });
  await lease.release();
});

test('nested gateway-context acquisition adopts the ancestor recorder and queue scope', async () => {
  const h = harness(), root = h.context('gateway');
  await root.executeTool('leaf', { usage: { tokens: 7 } });
  let finish;
  const pending = root.executeTool('delegate', { run: () => new Promise(resolve => { finish = resolve; }) });
  const nested = h.context('gateway/2'), lease = nested.retainToolCalls();
  const originalScope = h.session._nestedToolCalls.scopes.get('gateway/2');
  assert.equal(originalScope.holdsQueue, true);
  assert.deepEqual(h.session._nestedToolCalls.takeRecord('gateway').usage, { tokens: 7 });
  h.session._nestedToolCalls.clear(); await h.runner.emit({ type: 'agent_end' });
  assert.equal(h.session._nestedToolCalls.scopes.get('gateway/2'), originalScope);
  assert.equal((await nested.executeTool('leaf', { usage: { tokens: 3 } })).id, 'gateway/2/1');
  assert.deepEqual(lease.collectUnreported().usage, { tokens: 3 });
  finish(); await pending; await lease.release();
  assert.equal(h.session._nestedToolCalls.scopes.size, 0);
});
