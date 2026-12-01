import assert from "node:assert/strict";
import test from "node:test";

import { cloneConcreteHunks, recoverEdit, recoverEditAsync, recoveryBudget, recoveryDeadline, validateRecoveryRequest } from "../src/core/edit-recovery.ts";

function request(overrides = {}) {
  return {
    previousText: "one\ntwo\n",
    currentText: "zero\none\ntwo\n",
    hunks: [{ kind: "replace", start: 2, end: 2, body: ["TWO"], line: 1 }],
    ...overrides,
  };
}

test("recovery substrate is pure, bounded, and cancellation-aware", () => {
  assert.equal(validateRecoveryRequest(request()), undefined);
  assert.equal(validateRecoveryRequest(request({ budget: { maxBytes: 2 } }))?.reason, "budget_exceeded");
  assert.equal(validateRecoveryRequest(request({ budget: { maxLines: 2 } }))?.reason, "budget_exceeded");
  const controller = new AbortController();
  controller.abort();
  assert.equal(validateRecoveryRequest(request({ signal: controller.signal }))?.reason, "cancelled");
});

test("recovery deadline uses a deterministic injectable clock", () => {
  let now = 100;
  const deadline = recoveryDeadline(request({ now: () => now, budget: { deadlineMs: 10 } }));
  assert.equal(deadline.checkpoint(), undefined);
  now = 111;
  assert.equal(deadline.expired(), true);
  assert.equal(deadline.checkpoint()?.reason, "budget_exceeded");
});

test("recovery hunk cloning never aliases mutable replacement bodies", () => {
  const original = request().hunks;
  const cloned = cloneConcreteHunks(original);
  cloned[0].body[0] = "CHANGED";
  assert.equal(original[0].body[0], "TWO");
  assert.deepEqual(recoveryBudget({ maxBytes: -1, maxLines: 10, deadlineMs: 20 }), { maxBytes: 16 * 1024 * 1024, maxLines: 10, deadlineMs: 20 });
});

test("three-stage recovery selects exact-context merge, unchanged-line remap, and guarded session replay", () => {
  const hunk = [{ kind: "replace", start: 5, end: 5, body: ["TARGET!"], line: 1 }];
  const previousText = ["a", "b", "c", "d", "target", "e", "f", "g", "h", ""].join("\n");
  const merged = recoverEdit({ previousText, currentText: `external\n${previousText}`, hunks: hunk, isHeadSnapshot: true });
  assert.equal(merged.ok && merged.method, "three_way");
  assert.match(merged.ok ? merged.text : "", /external[\s\S]*TARGET!/);

  const remappedText = ["X", "a", "B", "c", "d", "target", "e", "f", "g", "h", ""].join("\n");
  const remapped = recoverEdit({ previousText, currentText: remappedText, hunks: hunk, isHeadSnapshot: true });
  assert.equal(remapped.ok && remapped.method, "line_remap");
  assert.equal(remapped.ok && remapped.hunks[0].start, 6);

  const replayText = ["A", "B", "C", "D", "target", "E", "F", "G", "H", ""].join("\n");
  const replay = recoverEdit({ previousText, currentText: replayText, hunks: hunk, isHeadSnapshot: false });
  assert.equal(replay.ok && replay.method, "session_replay");
});

test("old-tag reuse recovers unmoved targets beside a later change through zero-offset remap", () => {
  const previousText = ["a", "b", "c", "d", "target", "e", "f", "g", "h", ""].join("\n");
  const recovers = [
    { name: "above every shift", current: ["a", "b", "c", "d", "target", "e", "f", "F2", "g", "h", ""], hunk: { kind: "replace", start: 5, end: 5, body: ["TARGET"], line: 1 }, text: ["a", "b", "c", "d", "TARGET", "e", "f", "F2", "g", "h", ""] },
    { name: "adjacent to a change", current: ["a", "b", "c", "d", "target", "E1", "E2", "f", "g", "h", ""], hunk: { kind: "replace", start: 5, end: 5, body: ["TARGET"], line: 1 }, text: ["a", "b", "c", "d", "TARGET", "E1", "E2", "f", "g", "h", ""] },
    { name: "insert after just above a change", current: ["a", "b", "c", "d", "target", "E1", "E2", "f", "g", "h", ""], hunk: { kind: "insert", position: "after", lineNumber: 5, body: ["new"], line: 1 }, text: ["a", "b", "c", "d", "target", "new", "E1", "E2", "f", "g", "h", ""] },
  ];
  for (const { name, current, hunk, text } of recovers) {
    const result = recoverEdit({ previousText, currentText: current.join("\n"), hunks: [hunk], isHeadSnapshot: false });
    assert.equal(result.ok && result.method, "line_remap", name);
    assert.equal(result.ok && result.text, text.join("\n"), name);
  }

  const refuses = [
    { name: "range straddles a changed row", current: ["a", "b", "c", "d", "target", "CHANGED", "f", "g", "h", ""], hunk: { kind: "replace", start: 4, end: 6, body: ["X"], line: 1 } },
    { name: "change inside the range", current: ["a", "b", "c", "d", "inserted", "target", "e", "f", "g", "h", ""], hunk: { kind: "replace", start: 3, end: 7, body: ["X"], line: 1 } },
  ];
  for (const { name, current, hunk } of refuses) assert.equal(recoverEdit({ previousText, currentText: current.join("\n"), hunks: [hunk], isHeadSnapshot: false }).ok, false, name);
});

test("recovery refuses changed or ambiguous duplicate anchors", () => {
  const previousText = ["before", "same", "middle", "same", "after", ""].join("\n");
  const ambiguous = recoverEdit({ previousText, currentText: ["same", "before", "middle", "same", "after", ""].join("\n"), hunks: [{ kind: "replace", start: 2, end: 2, body: ["SAME"], line: 1 }], isHeadSnapshot: true });
  assert.equal(ambiguous.ok, false);

  const changed = recoverEdit({ previousText: "a\ntarget\nc\n", currentText: "a\nchanged\nc\n", hunks: [{ kind: "replace", start: 2, end: 2, body: ["TARGET"], line: 1 }], isHeadSnapshot: true });
  assert.equal(changed.ok, false);

  const shifted = recoverEdit({ previousText: "one\ntwo\nthree\n", currentText: "header\none\ntwo\nthree\n", hunks: [{ kind: "replace", start: 2, end: 2, body: ["TWO"], line: 1 }], isHeadSnapshot: true });
  assert.equal(shifted.ok && shifted.text, "header\none\nTWO\nthree\n");
});

test("stale start/end-only inserts recover without remapping a historical line", () => {
  const result = recoverEdit({ previousText: "one\n", currentText: "external\none\n", hunks: [{ kind: "insert", position: "tail", body: ["tail"], line: 1 }], isHeadSnapshot: true });
  assert.equal(result.ok && result.method, "head_tail_drift");
  assert.equal(result.ok && result.text, "external\none\ntail\n");
});

test("large recovery can execute in a worker without changing recovery semantics", async t => {
  const previous = process.env.PI_NAV_RECOVERY_WORKER_LINES;
  process.env.PI_NAV_RECOVERY_WORKER_LINES = "1";
  t.after(() => previous === undefined ? delete process.env.PI_NAV_RECOVERY_WORKER_LINES : process.env.PI_NAV_RECOVERY_WORKER_LINES = previous);
  const result = await recoverEditAsync({ previousText: "a\ntarget\nc\n", currentText: "header\na\ntarget\nc\n", hunks: [{ kind: "replace", start: 2, end: 2, body: ["TARGET"], line: 1 }], isHeadSnapshot: true, budget: { deadlineMs: 2_000 } });
  assert.equal(result.ok, true);
  assert.match(result.ok ? result.text : "", /header\na\nTARGET\nc/);
});
