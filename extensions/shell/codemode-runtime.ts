// Patch the live classes supplied by Pi's TypeScript extension loader, not a
// separately imported SDK copy. No files, launchers or native dispatchers change.
import {
  CONTEXT_USAGE_GUARD_KEY,
  getContextUsageGuardStatus,
  installProjectedContextUsageGuard,
} from "./context-usage-guard.ts";
export { CONTEXT_USAGE_GUARD_KEY, getContextUsageGuardStatus, installProjectedContextUsageGuard };

const runtimeKey = Symbol.for("pi.agent.shell.codemodeRuntime.v1");
type Native = any;
type Lineage = {
  root: string; refs: number; reported: boolean; controller: AbortController;
  pending: Set<Promise<Native>>; recorder?: Native; usage?: Native;
  reportedCalls: Map<string, string>;
};
type SessionState = {
  session: Native; epoch: number; roots: Map<string, Lineage>;
  records: WeakMap<object, Lineage>; runner?: Native;
};

/** Install once per actual Pi class, including after extension reload. */
export function installCodemodeRuntime(sdk: Native): void {
  installProjectedContextUsageGuard(sdk);
  if (sdk.TOOL_CALL_SCOPE_RETENTION_API_VERSION === 1) return;
  const sessionPrototype = sdk.AgentSession?.prototype;
  const extensionPrototype = sdk.ExtensionRunner?.prototype;
  if (sessionPrototype?.[runtimeKey]) return;
  for (const [owner, name] of [[sessionPrototype, "_bindExtensionCore"], [extensionPrototype, "createToolContext"], [extensionPrototype, "emit"], [extensionPrototype, "invalidate"]] as const) {
    if (typeof owner?.[name] !== "function") throw new Error(`Pi runtime does not expose ${name}; Shell continuation cannot be applied`);
  }
  const sessions = new WeakMap<object, SessionState>();
  const bindings = new WeakMap<object, SessionState>();
  const nativeBind = sessionPrototype._bindExtensionCore;
  const nativeContext = extensionPrototype.createToolContext;
  const nativeEmit = extensionPrototype.emit;
  const nativeInvalidate = extensionPrototype.invalidate;

  function invalidate(state: SessionState) {
    state.epoch++;
    for (const lineage of state.roots.values()) lineage.controller.abort(new Error("Tool-call session disposed or branch changed"));
  }
  function discard(state: SessionState, lineage: Lineage) {
    if (!lineage.reported || lineage.refs || lineage.pending.size) return;
    const scopes = state.runner?.scopes;
    if (scopes) for (const [id, scope] of scopes) {
      if (scope.recorder === lineage.recorder) Map.prototype.delete.call(scopes, id);
    }
    state.roots.delete(lineage.root);
    if (lineage.recorder) state.records.delete(lineage.recorder);
  }
  function collect(lineage: Lineage, baseUsage?: Native) {
    const snapshot = lineage.recorder?.snapshot();
    const calls = snapshot?.calls.filter((call: Native) => {
      const bytes = JSON.stringify(call);
      if (lineage.reportedCalls.get(call.id) === bytes) return false;
      lineage.reportedCalls.set(call.id, bytes); return true;
    });
    let usage = lineage.usage?.totalUsage;
    if (lineage.recorder) {
      // Let the actual native recorder perform usage arithmetic, including fields
      // added by future Pi versions, rather than maintaining a second sum here.
      const Recorder = lineage.recorder.constructor;
      lineage.usage = new Recorder();
      if (baseUsage !== undefined) {
        const merged = new Recorder(); merged.addUsage(baseUsage);
        if (usage !== undefined) merged.addUsage(usage);
        usage = merged.totalUsage;
      }
    } else usage = baseUsage;
    return { calls: snapshot ? { calls, complete: snapshot.complete } : undefined, usage };
  }
  function lineageFor(state: SessionState, caller: string): Lineage | undefined {
    const recorder = state.runner?.scopes.get(caller)?.recorder;
    return (recorder && state.records.get(recorder)) || state.roots.get(caller);
  }
  function attachRecorder(state: SessionState, lineage: Lineage, recorder: Native) {
    if (lineage.recorder) return;
    lineage.recorder = recorder; state.records.set(recorder, lineage);
    lineage.usage = new recorder.constructor();
    if (recorder.totalUsage !== undefined) lineage.usage.addUsage(recorder.totalUsage);
    const addUsage = recorder.addUsage;
    recorder.addUsage = function (usage: Native) {
      addUsage.call(this, usage); addUsage.call(lineage.usage, usage);
    };
  }
  function patchRunner(state: SessionState, runner: Native) {
    if (!runner) return;
    state.runner = runner;
    const scopes = runner.scopes;
    const execute = runner.execute;
    const takeRecord = runner.takeRecord;
    if (!(scopes instanceof Map) || typeof execute !== "function" || typeof takeRecord !== "function") throw new Error("Pi nested-call runtime changed; cannot retain native scopes");
    // Native execute still owns validation, permissions, hooks, queue admission,
    // IDs and dispatch. Only its destructive scope cleanup is deferred by a lease.
    scopes.delete = function (id: string) {
      const scope = this.get(id), lineage = scope && state.records.get(scope.recorder);
      if (!lineage) return Map.prototype.delete.call(this, id);
      scope.holdsQueue = false;
      return false;
    };
    scopes.clear = function () {
      for (const [id, scope] of this) {
        const lineage = state.records.get(scope.recorder);
        if (!lineage || (!lineage.refs && !lineage.pending.size)) Map.prototype.delete.call(this, id);
      }
    };
    runner.execute = function (caller: string, name: string, args: Native, options: Native = {}) {
      const lineage = lineageFor(state, caller);
      if (!lineage) return execute.call(this, caller, name, args, options);
      const signal = options.signal ? AbortSignal.any([options.signal, lineage.controller.signal]) : lineage.controller.signal;
      const pending = execute.call(this, caller, name, args, { ...options, signal });
      // Native execute creates its scope synchronously before its first await.
      // This also captures the actual bundled recorder class without re-importing it.
      attachRecorder(state, lineage, scopes.get(caller).recorder);
      lineage.pending.add(pending);
      const settled = () => { lineage.pending.delete(pending); discard(state, lineage); };
      pending.then(settled, settled); return pending;
    };
    runner.takeRecord = function (caller: string) {
      const lineage = lineageFor(state, caller);
      if (!lineage) return takeRecord.call(this, caller);
      lineage.reported = true;
      const summary = collect(lineage); discard(state, lineage); return summary;
    };
  }
  function getState(session: Native): SessionState {
    let state = sessions.get(session);
    if (state) return state;
    state = { session, epoch: 0, roots: new Map(), records: new WeakMap() };
    sessions.set(session, state);
    // Intercept native lazy construction so the first call is retained too.
    // The assigned object remains Pi's own runner with its original host closures.
    let runner = session._nestedToolCalls;
    Object.defineProperty(session, "_nestedToolCalls", { configurable: true,
      get: () => runner,
      set: value => { runner = value; patchRunner(state!, value); },
    });
    patchRunner(state, runner); return state;
  }
  sessionPrototype._bindExtensionCore = function (runner: Native, ...args: Native[]) {
    bindings.set(runner, getState(this)); return nativeBind.call(this, runner, ...args);
  };
  extensionPrototype.createToolContext = function (caller: string, ...args: Native[]) {
    const context = nativeContext.call(this, caller, ...args);
    const state = bindings.get(this);
    if (!state) throw new Error("Shell continuation did not bind to the running Pi session");
    const epoch = state.epoch;
    const assertCurrent = () => {
      this.assertActive();
      if (epoch !== state.epoch) throw new Error("Tool context belongs to a previous session branch");
    };
    const descriptors = Object.getOwnPropertyDescriptors(context);
    // Native descriptors are non-configurable; recreate the context with all
    // guarded getters intact instead of mutating it or spreading getter values.
    descriptors.executeTool = { value: (...call: Native[]) => { assertCurrent(); return context.executeTool(...call); } };
    descriptors.toolCallId = { value: caller };
    descriptors.retainToolCalls = { value: () => {
      assertCurrent();
      let lineage = lineageFor(state, caller);
      if (!lineage) {
        lineage = { root: caller, refs: 0, reported: false, controller: new AbortController(), pending: new Set(), reportedCalls: new Map() };
        state.roots.set(caller, lineage);
      }
      const recorder = state.runner?.scopes.get(caller)?.recorder;
      if (recorder) attachRecorder(state, lineage, recorder);
      lineage.refs++;
      const retained = lineage;
      let released: Promise<void> | undefined;
      return { signal: retained.controller.signal,
        collectUnreported: (baseUsage?: Native) => { assertCurrent(); return collect(retained, baseUsage); },
        release: () => {
          if (released) return released;
          retained.refs--;
          released = (async () => {
            while (retained.pending.size) await Promise.allSettled([...retained.pending]);
            discard(state, retained);
          })();
          return released;
        },
      };
    } };
    return Object.defineProperties({}, descriptors);
  };
  extensionPrototype.emit = async function (event: Native, ...args: Native[]) {
    const state = bindings.get(this);
    if (state && event.type === "session_tree") invalidate(state);
    const result = await nativeEmit.call(this, event, ...args);
    if (state && event.type === "agent_end") {
      // An immediate receipt can precede Pi's lazy runner construction, so its
      // root result had no takeRecord call. Agent end still closes that root.
      for (const lineage of state.roots.values()) { lineage.reported = true; discard(state, lineage); }
    }
    if (state && event.type === "session_shutdown") invalidate(state);
    return result;
  };
  extensionPrototype.invalidate = function (...args: Native[]) {
    const state = bindings.get(this); if (state) invalidate(state);
    return nativeInvalidate.apply(this, args);
  };
  Object.defineProperty(sessionPrototype, runtimeKey, { value: true });
}
