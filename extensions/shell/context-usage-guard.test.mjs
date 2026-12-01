import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CONTEXT_USAGE_GUARD_KEY,
  filterPostUsageContextEdits,
  getContextUsageGuardStatus,
  installProjectedContextUsageGuard,
  probeUpstreamNeedsContextUsageGuard,
} from "./context-usage-guard.ts";

function buggyEstimateProjectedContextTokens(projection, branchEntries) {
  let lastUsageIndex = null;
  let usageTokens = 0;
  for (let i = projection.messages.length - 1; i >= 0; i--) {
    const m = projection.messages[i];
    if (m.role === "assistant" && m.stopReason !== "aborted" && m.stopReason !== "error" && (m.usage?.totalTokens ?? 0) > 0) {
      lastUsageIndex = i;
      usageTokens = m.usage.totalTokens;
      break;
    }
  }
  if (lastUsageIndex !== null) {
    let msgIdx = 0;
    let usageEntryId;
    for (const entry of projection.entries) {
      const next = msgIdx + entry.messages.length;
      if (lastUsageIndex < next) {
        usageEntryId = entry.sourceEntry.id;
        break;
      }
      msgIdx = next;
    }
    const usageEntryIndex = usageEntryId ? branchEntries.findIndex((e) => e.id === usageEntryId) : -1;
    let latestInvalidating = -1;
    for (let i = branchEntries.length - 1; i >= 0; i--) {
      const e = branchEntries[i];
      if (e.type === "context_edit" || e.type === "compaction") {
        latestInvalidating = i;
        break;
      }
    }
    if (usageEntryIndex > latestInvalidating) {
      return { tokens: usageTokens, usageTokens, trailingTokens: 0, lastUsageIndex };
    }
  }
  let raw = 0;
  for (const m of projection.messages) {
    const text = typeof m.content === "string" ? m.content : JSON.stringify(m.content);
    raw += Math.ceil(text.length / 4);
  }
  return { tokens: raw, usageTokens: 0, trailingTokens: raw, lastUsageIndex: null };
}

function fixedEstimateProjectedContextTokens(projection, branchEntries) {
  let lastUsageIndex = null;
  let usageTokens = 0;
  for (let i = projection.messages.length - 1; i >= 0; i--) {
    const m = projection.messages[i];
    if (m.role === "assistant" && m.stopReason !== "aborted" && m.stopReason !== "error" && (m.usage?.totalTokens ?? 0) > 0) {
      lastUsageIndex = i;
      usageTokens = m.usage.totalTokens;
      break;
    }
  }
  if (lastUsageIndex !== null) {
    let msgIdx = 0;
    let usageEntryId;
    for (const entry of projection.entries) {
      const next = msgIdx + entry.messages.length;
      if (lastUsageIndex < next) {
        usageEntryId = entry.sourceEntry.id;
        break;
      }
      msgIdx = next;
    }
    const usageEntryIndex = usageEntryId ? branchEntries.findIndex((e) => e.id === usageEntryId) : -1;
    let latestInvalidating = -1;
    for (let i = branchEntries.length - 1; i >= 0; i--) {
      const e = branchEntries[i];
      if (e.type === "compaction") {
        latestInvalidating = i;
        break;
      }
      if (e.type === "context_edit") {
        const targetIdx = e.targetId ? branchEntries.findIndex((x) => x.id === e.targetId) : -1;
        if (targetIdx > usageEntryIndex) continue;
        latestInvalidating = i;
        break;
      }
    }
    if (usageEntryIndex > latestInvalidating) {
      return { tokens: usageTokens, usageTokens, trailingTokens: 0, lastUsageIndex };
    }
  }
  return buggyEstimateProjectedContextTokens(projection, []);
}

function shouldCompact(contextTokens, contextWindow, settings) {
  if (!settings.enabled) return false;
  return contextTokens > contextWindow - settings.reserveTokens;
}

function makeFakeSdk(estimator, { exposeEstimator = false } = {}) {
  const autoCompactionCalls = [];
  class FakeAgentSession {
    constructor({ branch, projection, model, compactionSettings }) {
      this.model = model;
      this._branch = branch;
      this._projection = projection;
      this.settingsManager = {
        getCompactionSettings: () => compactionSettings,
      };
      this.sessionManager = {
        getBranch: () => this._branch,
        buildSessionProjection: () => this._projection,
      };
    }
    _limitsModel() {
      return this.model;
    }
    getContextUsage() {
      const model = this._limitsModel();
      if (!model || !model.contextWindow) return undefined;
      const projection = this.sessionManager.buildSessionProjection();
      const branch = this.sessionManager.getBranch();
      const est = estimator(projection, branch);
      return {
        tokens: est.tokens,
        contextWindow: model.contextWindow,
        percent: (est.tokens / model.contextWindow) * 100,
      };
    }
    _exceedsCompactionThreshold(model, projection) {
      if (model.contextWindow <= 0) return false;
      const est = estimator(projection, this.sessionManager.getBranch());
      return shouldCompact(est.tokens, model.contextWindow, this.settingsManager.getCompactionSettings(this.model));
    }
    async _checkCompaction() {
      const projection = this.sessionManager.buildSessionProjection();
      const branch = this.sessionManager.getBranch();
      const hasContextEdits = projection.entries.some((e) => e.sourceEntry.type === "context_edit");
      const tokens = hasContextEdits ? estimator(projection, branch).tokens : 0;
      const settings = this.settingsManager.getCompactionSettings(this.model);
      if (shouldCompact(tokens, this.model.contextWindow, settings)) {
        return await this._runAutoCompaction("threshold", false);
      }
      return false;
    }
    async _runAutoCompaction(reason, willRetry) {
      autoCompactionCalls.push({ reason, willRetry });
      return true;
    }
  }
  const sdk = { AgentSession: FakeAgentSession, shouldCompact };
  if (exposeEstimator) {
    sdk.estimateProjectedContextTokens = estimator;
  }
  return { sdk, FakeAgentSession, autoCompactionCalls };
}

function buildPostUsageOmissionSession({ rawChars = 4_800_000, usageTokens = 220_000 } = {}) {
  const userMsg = { role: "user", content: "x".repeat(rawChars), timestamp: 1 };
  const assistantOk = {
    role: "assistant",
    content: [{ type: "text", text: "done" }],
    stopReason: "stop",
    usage: { input: usageTokens - 1000, output: 1000, cacheRead: 0, cacheWrite: 0, totalTokens: usageTokens },
    timestamp: 2,
  };
  const assistantErr = {
    role: "assistant",
    content: [],
    stopReason: "error",
    errorMessage: "503",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
    timestamp: 3,
  };
  const e1 = { id: "u1", parentId: null, type: "message", message: userMsg };
  const e2 = { id: "a1", parentId: "u1", type: "message", message: assistantOk };
  const e3 = { id: "a2", parentId: "a1", type: "message", message: assistantErr };
  const e4 = { id: "ce1", parentId: "a2", type: "context_edit", targetId: "a2", replacement: null };
  return {
    branch: [e1, e2, e3, e4],
    projection: {
      entries: [
        { sourceEntry: e1, messages: [userMsg] },
        { sourceEntry: e2, messages: [assistantOk] },
        { sourceEntry: e3, messages: [] },
        { sourceEntry: e4, messages: [] },
      ],
      messages: [userMsg, assistantOk],
    },
  };
}

test("startup self-probe auto-expires (no-op) when upstream Pi already preserves usage tokens", () => {
  for (const exposeEstimator of [true, false]) {
    const { sdk, FakeAgentSession } = makeFakeSdk(fixedEstimateProjectedContextTokens, { exposeEstimator });
    const origGetUsage = FakeAgentSession.prototype.getContextUsage;
    const origExceeds = FakeAgentSession.prototype._exceedsCompactionThreshold;
    const origRunAuto = FakeAgentSession.prototype._runAutoCompaction;

    assert.equal(probeUpstreamNeedsContextUsageGuard(sdk), false);
    const status = installProjectedContextUsageGuard(sdk);
    assert.deepEqual(status, { installed: false, reason: "upstream-fixed" });
    assert.deepEqual(getContextUsageGuardStatus(sdk), { installed: false, reason: "upstream-fixed" });
    assert.equal(FakeAgentSession.prototype.getContextUsage, origGetUsage, "must not wrap getContextUsage when upstream is fixed");
    assert.equal(FakeAgentSession.prototype._exceedsCompactionThreshold, origExceeds);
    assert.equal(FakeAgentSession.prototype._runAutoCompaction, origRunAuto);
  }
});

test("all 3 hooks protect getContextUsage, _exceedsCompactionThreshold, and _checkCompaction/_runAutoCompaction on unpatched Pi", async () => {
  const { sdk, FakeAgentSession, autoCompactionCalls } = makeFakeSdk(buggyEstimateProjectedContextTokens);
  const { branch, projection } = buildPostUsageOmissionSession({ rawChars: 4_800_000, usageTokens: 220_000 });
  const model = { contextWindow: 1_000_000 };
  const compactionSettings = { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 };

  // Confirm unpatched SDK reproduces the >1.2M token explosion before installing guard.
  const unpatchedSession = new FakeAgentSession({ branch, projection, model, compactionSettings });
  assert.ok(unpatchedSession.getContextUsage().tokens > 1_000_000, "unpatched SDK must reproduce raw-char explosion");
  assert.equal(unpatchedSession._exceedsCompactionThreshold(model, projection), true);

  // Install guard idempotently.
  assert.equal(probeUpstreamNeedsContextUsageGuard(sdk), true);
  assert.deepEqual(installProjectedContextUsageGuard(sdk), { installed: true, reason: "installed" });
  const wrappedGetUsage = FakeAgentSession.prototype.getContextUsage;
  assert.deepEqual(installProjectedContextUsageGuard(sdk), { installed: true, reason: "already-installed" });
  assert.equal(FakeAgentSession.prototype.getContextUsage, wrappedGetUsage, "second install must be idempotent");
  assert.ok(FakeAgentSession.prototype[CONTEXT_USAGE_GUARD_KEY]);

  const session = new FakeAgentSession({ branch, projection, model, compactionSettings });

  // Hook 1: getContextUsage() returns exact 220K instead of >1.2M
  const usage = session.getContextUsage();
  assert.equal(usage.tokens, 220_000);
  assert.equal(usage.contextWindow, 1_000_000);
  // Ensure sessionManager.getBranch() was restored cleanly after synchronous call
  assert.equal(session.sessionManager.getBranch().length, 4);

  // Hook 2: _exceedsCompactionThreshold() returns false for 220K < (1M - 16384)
  assert.equal(session._exceedsCompactionThreshold(model, projection), false);

  // Hook 3: _checkCompaction() calls _runAutoCompaction("threshold", false), which verifies true usage and skips!
  const didCompact = await session._checkCompaction();
  assert.equal(didCompact, false);
  assert.equal(autoCompactionCalls.length, 0, "spurious threshold compaction must be blocked");

  // Genuine threshold overflow (> 1M - 16384) MUST still compact!
  const highFixture = buildPostUsageOmissionSession({ rawChars: 4_800_000, usageTokens: 990_000 });
  const highSession = new FakeAgentSession({ ...highFixture, model, compactionSettings });
  assert.equal(highSession._exceedsCompactionThreshold(model, highFixture.projection), true);
  assert.equal(await highSession._checkCompaction(), true);
  assert.deepEqual(autoCompactionCalls, [{ reason: "threshold", willRetry: false }]);

  // Overflow compaction reason MUST always pass through untouched!
  assert.equal(await session._runAutoCompaction("overflow", true), true);
  assert.deepEqual(autoCompactionCalls[1], { reason: "overflow", willRetry: true });
});

test("filterPostUsageContextEdits NEVER hides pre-usage edits, non-null replacements, unresolved targets, or compactions", () => {
  const { branch, projection } = buildPostUsageOmissionSession();
  // Post-usage null edit is filtered
  assert.equal(filterPostUsageContextEdits(branch, projection).length, 3);

  // Pre-usage target (targeting u1 before a1) MUST remain invalidating!
  const preUsageEditBranch = [
    ...branch.slice(0, 3),
    { id: "ce-pre", parentId: "a2", type: "context_edit", targetId: "u1", replacement: null },
  ];
  assert.equal(filterPostUsageContextEdits(preUsageEditBranch, projection), preUsageEditBranch);

  // Non-null replacement edit MUST remain invalidating!
  const nonNullEditBranch = [
    ...branch.slice(0, 3),
    { id: "ce-rep", parentId: "a2", type: "context_edit", targetId: "a2", replacement: { role: "assistant", content: "replaced" } },
  ];
  assert.equal(filterPostUsageContextEdits(nonNullEditBranch, projection), nonNullEditBranch);

  // Unresolved targetId MUST remain invalidating!
  const unresolvedBranch = [
    ...branch.slice(0, 3),
    { id: "ce-unk", parentId: "a2", type: "context_edit", targetId: "missing-id", replacement: null },
  ];
  assert.equal(filterPostUsageContextEdits(unresolvedBranch, projection), unresolvedBranch);

  // Compaction entry after usage MUST prevent filtering!
  const compactionBranch = [
    ...branch,
    { id: "cmp1", parentId: "ce1", type: "compaction", summary: "compacted" },
  ];
  assert.equal(filterPostUsageContextEdits(compactionBranch, projection), compactionBranch);
});
