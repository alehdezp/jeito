import assert from "node:assert/strict";
import test from "node:test";

import { shouldSkipAlreadyReadyAction } from "../scripts/navigation-prepare.mjs";

test("QMD checkpoints still run bounded maintenance; retired Graphify cannot claim ready", () => {
  assert.equal(shouldSkipAlreadyReadyAction("session_start", { backend: "qmd" }), false);
  assert.equal(shouldSkipAlreadyReadyAction("first_broad_request", { backend: "qmd" }), false);
  assert.equal(shouldSkipAlreadyReadyAction("stop_refresh", { backend: "qmd" }), false);
  assert.throws(() => shouldSkipAlreadyReadyAction("session_start", { backend: "graphify" }), /retired/);
});
