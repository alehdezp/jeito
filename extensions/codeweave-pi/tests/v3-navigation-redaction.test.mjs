import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { summarizeNavigationAudit } from "../scripts/navigation-audit.mjs";
import { redactJson, redactText, scanTextForSecrets } from "../src/core/redaction.ts";

const FAKE_ENV_SECRET = ["redact", "env", "value", "123456789"].join("-");
const FAKE_BEARER = ["bearer", "value", "123456789abcdef"].join("-");
const FAKE_ASSIGNMENT = ["assign", "value", "123456789"].join("-");

async function fixture() {
  return mkdtemp(join(tmpdir(), "pi-nav-redaction-"));
}

async function touch(file, content = "x") {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, content);
}


test("redaction replaces env values, bearer tokens, and assignments without reporting raw values", () => {
  const text = `env ${FAKE_ENV_SECRET} header Bearer ${FAKE_BEARER} api_token=${FAKE_ASSIGNMENT}`;
  const redacted = redactText(text, { env: { PI_NAV_TEST_TOKEN: FAKE_ENV_SECRET } });

  assert.equal(redacted.includes(FAKE_ENV_SECRET), false);
  assert.equal(redacted.includes(FAKE_BEARER), false);
  assert.equal(redacted.includes(FAKE_ASSIGNMENT), false);
  assert.match(redacted, /PI_NAV_TEST_TOKEN/);
  assert.match(redacted, /Bearer \[REDACTED/);
  assert.match(redacted, /api_token=\[REDACTED/);
  assert.deepEqual(scanTextForSecrets(redacted, { env: { PI_NAV_TEST_TOKEN: FAKE_ENV_SECRET } }), []);

  const object = redactJson({ stdout: text, nested: [text] }, { env: { PI_NAV_TEST_TOKEN: FAKE_ENV_SECRET } });
  assert.equal(JSON.stringify(object).includes(FAKE_ENV_SECRET), false);
});

test("redaction ignores exact shell path env names without ignoring password abbreviations", () => {
  const cwd = "/Users/example/jeito-codeweave-pi";
  const dbPwd = "database-password-value-123456789";

  assert.deepEqual(scanTextForSecrets(`cwd ${cwd}`, { env: { PWD: cwd, OLDPWD: cwd } }), []);

  const findings = scanTextForSecrets(`db ${dbPwd}`, { env: { DB_PWD: dbPwd } });
  assert.equal(findings.some(item => item.kind === "env_value" && item.name === "DB_PWD"), true);
});


test("navigation audit fails unsafe evidence when legacy logs contain unredacted findings", async () => {
  const root = await fixture();
  await mkdir(join(root, ".pi"), { recursive: true });
  const record = {
    time: "2026-06-18T12:00:00.000Z",
    backend: "graphify",
    lane: "graph",
    policy: "auto",
    status: "completed",
    command: ["graphify", "update"],
    writes: ["graphify-out/graph.json"],
    undo: ["disable graph"],
    verification: { passed: true, reason: "ok" },
    enabledLane: true,
    stdout: `raw ${FAKE_ENV_SECRET}`,
  };
  await writeFile(join(root, ".pi", "navigation-setup.log.jsonl"), `${JSON.stringify(record)}\n`);

  const result = await summarizeNavigationAudit(["--path", root], { env: { PI_NAV_TEST_TOKEN: FAKE_ENV_SECRET } });
  const rendered = JSON.stringify(result);

  assert.equal(result.status, "error");
  assert.equal(result.privacy_findings.some(item => item.kind === "env_value" && item.name === "PI_NAV_TEST_TOKEN"), true);
  assert.equal(rendered.includes(FAKE_ENV_SECRET), false);
  assert.ok(result.next_actions.some(action => /unsafe evidence/.test(action)));
  assert.ok(result.recovery.stop_conditions.includes("unredacted secret findings remain"));
});
