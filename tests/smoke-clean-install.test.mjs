import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SMOKE_SCRIPT = resolve(REPO_ROOT, "scripts", "smoke-clean-install.mjs");

test("clean-machine external-user smoke gate passes with zero leaks and zero tool errors", () => {
  const tsFlag = process.allowedNodeEnvironmentFlags.has("--experimental-transform-types")
    ? "--experimental-transform-types"
    : "--experimental-strip-types";
  const res = spawnSync(
    process.execPath,
    [tsFlag, SMOKE_SCRIPT],
    {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 120_000,
    },
  );
  assert.equal(
    res.status,
    0,
    `smoke-clean-install.mjs exited ${res.status}\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`,
  );
  assert.match(res.stdout, /\[smoke:leak-audit\] scanned \d+ non-test repo files; findings=0/);
  assert.match(res.stdout, /\[smoke:clean-room\] loaded 10 extensions .* verified=read,grep,refs,docs_search,edit,codemode/);
});
