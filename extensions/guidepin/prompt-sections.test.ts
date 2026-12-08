import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import promptRuntime, { resolveActiveAppendPath, resolveUpstreamAppendPath } from "./index.ts";
import {
  computeBodyRev,
  diffPromptSections,
  extractUserSections,
  formatPromptDiff,
  formatPromptStatus,
  mergeUserSections,
  parsePromptSections,
} from "./prompt-sections.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const UPSTREAM_SYSTEM_PATH = join(REPO_ROOT, "config", "SYSTEM.md");
const UPSTREAM_APPEND_PATH = join(REPO_ROOT, "config", "APPEND_SYSTEM.md");
const USER_EXAMPLE_PATH = join(REPO_ROOT, "config", "user-sections.example.md");
const KIT_SECTIONS_PATH = join(REPO_ROOT, "config", "kit", "APPEND.kit-sections.md");
const PRIVATE_HANDLE_SHA256 = new Set([
  "8366007d686ac71c530e45725c8ac115b28dbffaff959083d21382908a259fb8",
  "f9469aca6029420192d79bbf1df230f9501ba07aea6438f221a0a156ac9bac0a",
  "46fc313bd09e7959f936ad0c34db41afe7df0ec806b2dca22527e35f2d2514d9",
]);

async function withEnv(key: string, value: string | undefined, fn: () => Promise<void> | void) {
  const previous = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  try {
    await fn();
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
}

function createGuidepinHarness(options: { cwd?: string; hasUI?: boolean; editorResult?: string } = {}) {
  const handlers = new Map<string, (event: any, ctx: any) => any>();
  const commands = new Map<string, { description?: string; handler: (args: string, ctx: any) => any }>();
  const notices: Array<{ message: string; level?: string }> = [];
  const entries: any[] = [];

  const pi = {
    on(name: string, handler: (event: any, ctx: any) => any) {
      handlers.set(name, handler);
    },
    registerCommand(name: string, command: { description?: string; handler: (args: string, ctx: any) => any }) {
      commands.set(name, command);
    },
    registerEntryRenderer() {},
    appendEntry(customType: string, data: unknown) {
      entries.push({ type: "custom", customType, data });
    },
  };

  promptRuntime(pi as never);

  const ctx: any = {
    cwd: options.cwd,
    hasUI: options.hasUI ?? true,
    getContextUsage: () => ({ tokens: 5_000, percent: 5 }),
    sessionManager: { getBranch: () => entries },
    ui: {
      notify(message: string, level?: string) {
        notices.push({ message, level });
      },
      ...(options.editorResult !== undefined
        ? {
            editor: async (_title: string, _initial: string) => options.editorResult,
          }
        : {}),
    },
  };

  return { handlers, commands, notices, ctx };
}

test("config/APPEND_SYSTEM.md has valid jeito_rev, all 9 section IDs, and provider-neutral defaults", () => {
  const upstreamMd = readFileSync(UPSTREAM_APPEND_PATH, "utf8");
  const parsed = parsePromptSections(upstreamMd);

  assert.equal(parsed.jeitoRev, parsed.bodyRev, "config/APPEND_SYSTEM.md jeito_rev must match computeBodyRev(body)");
  assert.match(parsed.bodyRev, /^[0-9A-F]{8}$/);
  assert.deepEqual(
    parsed.sections.map((s) => s.id),
    [
      "role",
      "why-gate",
      "harness",
      "context-hygiene",
      "authority",
      "delegation",
      "verification",
      "craft",
      "handoff",
    ],
  );
  assert.doesNotMatch(upstreamMd, /^## \d+\./m, "numbered ## 1..6 headings must be removed");
  assert.equal(upstreamMd.includes(["anti", "gravity/"].join("")), false);
  assert.equal(upstreamMd.includes("opencode-go/"), false);
  assert.equal(upstreamMd.includes("LOCAL-MAC-CONTEXT"), false);
  assert.equal(upstreamMd.includes("verify.goldfish"), false);
  assert.equal(upstreamMd.includes("survey.code"), false);
  assert.equal(upstreamMd.includes(homedir()), false, "must not contain host homedir");
  const currentUser = userInfo().username;
  if (currentUser && !["root", "runner", "user", "node"].includes(currentUser.toLowerCase())) {
    assert.equal(upstreamMd.includes(`/${currentUser}/`), false, "must not contain current OS username path");
  }
  for (const token of upstreamMd.match(/\/(?:Users|home)\/[A-Za-z0-9._-]+|[A-Za-z0-9][A-Za-z0-9_-]{5,}/g) ?? []) {
    const digest = createHash("sha256").update(token.toLowerCase()).digest("hex");
    assert.equal(PRIVATE_HANDLE_SHA256.has(digest), false, "must not contain maintainer private handle");
  }
  assert.match(upstreamMd, /via configured classifier, e\.g\. `openrouter\/liquid\/d1\.2`/);
  assert.match(upstreamMd, /\$egm-review/);
  assert.match(upstreamMd, /classifies consequential claims/i);
  assert.match(upstreamMd, /Verify interface meaning across boundaries/i);
  assert.match(upstreamMd, /distinguish success from a near miss/i);
  assert.match(upstreamMd, /Parallelize independent observations; serialize inference, design commitment, and mutations/i);
  assert.match(upstreamMd, /Prove behavior through the real production composition path/i);
  assert.match(upstreamMd, /diff\(\{\s*view:\s*"seams"\s*\}\)/);
  assert.match(upstreamMd, /Extend native owners; keep migrations append-only and living docs coherent/i);
  assert.match(upstreamMd, /break writer lock-in after green tests/i);
  assert.equal(upstreamMd.includes("TeammateCapsule"), false, "config/APPEND_SYSTEM.md must not contain framework buzzword TeammateCapsule");
  assert.match(upstreamMd, /caller briefs are hypotheses, not gospel/i);
  assert.match(upstreamMd, /Scale ceremony to blast radius/i);
  assert.match(upstreamMd, /When coordinating helpers/i);
  assert.match(upstreamMd, /without praising concessions/i);
  assert.match(upstreamMd, /separate check-writing\/breaking from building/i);
  for (const forbidden of [
    "Every model turn re-bills",
    "in 1 bounded Turn-1",
    "120K-token",
    "400–1,200",
    ">250",
    "SatisFix",
    "verify.closeout",
    "verify.failBeforeFix",
    "verify.testAudit",
    "verify.claims",
    "code.slice",
    "docs.matrix",
    "REPLACE N..M:",
    "Assumed (reversible)",
    "appease lazy",
    "Run `diff({ view: \"seams\" })` **after**",
  ]) {
    assert.equal(upstreamMd.includes(forbidden), false, `config/APPEND_SYSTEM.md must not contain removed ritual/threshold: ${forbidden}`);
  }
  const exampleMd = readFileSync(USER_EXAMPLE_PATH, "utf8");
  const exampleParsed = parsePromptSections(exampleMd);
  assert.deepEqual(
    exampleParsed.sections.map((s) => ({ id: s.id, isUser: s.isUser })),
    [
      { id: "user:model-routing", isUser: true },
      { id: "user:platform", isUser: true },
    ],
  );
  const pastedUserSections = exampleMd.slice(exampleMd.indexOf("\n<!-- section: user:model-routing -->"));
  const combined = `${upstreamMd}\n${pastedUserSections}`;
  const diff = diffPromptSections(upstreamMd, combined);
  assert.equal(diff.hasUpstreamChanges, false);
  assert.deepEqual(diff.changedIds, []);
  assert.equal(diff.unchanged.length, 9);
  assert.deepEqual(diff.userOwned.map((s) => s.id), ["user:model-routing", "user:platform"]);

  // Appending config/kit/APPEND.kit-sections.md (<!-- section: kit:* -->) must also never trigger upstream drift!
  const kitMd = readFileSync(KIT_SECTIONS_PATH, "utf8");
  const kitParsed = parsePromptSections(kitMd);
  assert.deepEqual(kitParsed.sections.map((s) => s.id), ["kit:companion-stack"]);
  const pastedKit = kitMd.slice(kitMd.indexOf("\n<!-- section: kit:companion-stack -->"));
  const withKit = diffPromptSections(upstreamMd, `${upstreamMd}\n${pastedKit}`);
  assert.equal(withKit.hasUpstreamChanges, false);
  assert.deepEqual(withKit.changedIds, []);
  assert.deepEqual(withKit.userOwned.map((s) => s.id), ["kit:companion-stack"]);
});

test("config/SYSTEM.md has Byte-0 hard pre-mutation checks, zero leaks, zero buzzwords, and mergeUserSections preserves user:* blocks", () => {
  const systemMd = readFileSync(UPSTREAM_SYSTEM_PATH, "utf8");
  const first20 = systemMd.split("\n").slice(0, 20).join("\n");
  assert.match(first20, /STOP before editing/i);
  assert.match(first20, /REPLACE MATCH:/);
  assert.match(first20, /lsp_validate/);
  for (const forbidden of [
    "20 Harness Organs",
    "Edit-Mode Selector Law",
    "Gentle-Shell Resume Test",
    "TeammateCapsule",
    "5% Amateur",
    ["anti", "gravity/"].join(""),
    "opencode-go/",
    "LOCAL-MAC-CONTEXT",
  ]) {
    assert.equal(systemMd.includes(forbidden), false, `config/SYSTEM.md must not contain ${forbidden}`);
  }
  assert.equal(systemMd.includes(homedir()), false, "config/SYSTEM.md must not contain host homedir");
  for (const token of systemMd.match(/\/(?:Users|home)\/[A-Za-z0-9._-]+|[A-Za-z0-9][A-Za-z0-9_-]{5,}/g) ?? []) {
    const digest = createHash("sha256").update(token.toLowerCase()).digest("hex");
    assert.equal(PRIVATE_HANDLE_SHA256.has(digest), false, "config/SYSTEM.md must not contain maintainer private handle");
  }
  const existing = "# Old system\n\n<!-- section: user:local-notes -->\nKeep my local rule.\n";
  assert.deepEqual(extractUserSections(existing).map((s) => s.id), ["user:local-notes"]);
  const merged = mergeUserSections(systemMd, existing);
  assert.ok(merged.includes("<!-- section: user:local-notes -->"));
  assert.ok(merged.includes("Keep my local rule."));
  assert.equal(mergeUserSections(systemMd, "# Old system without user blocks\n"), systemMd);
  const withKit = "# Old system\n\n<!-- section: user:local-notes -->\nKeep my local rule.\n\n<!-- section: kit:companion-stack -->\nKeep my kit overlay.\n";
  assert.deepEqual(extractUserSections(withKit).map((s) => s.id), ["user:local-notes", "kit:companion-stack"]);
  const mergedKit = mergeUserSections(systemMd, withKit);
  assert.ok(mergedKit.includes("<!-- section: kit:companion-stack -->"), "mergeUserSections must preserve kit:* section marker");
  assert.ok(mergedKit.includes("Keep my kit overlay."), "mergeUserSections must preserve kit:* section body");
});

test("parsePromptSections ignores section markers inside ``` and ~~~ fences and normalizes CRLF", () => {
  const mdLf = [
    "---",
    'jeito_rev: "AABBCCDD"',
    "---",
    "",
    "<!-- section: alpha -->",
    "Line one with inline ```code``` span.",
    "```markdown",
    "<!-- section: inside-backtick-fence -->",
    "Not a real section",
    "```",
    "~~~md",
    "<!-- section: inside-tilde-fence -->",
    "Still not a real section",
    "~~~",
    "",
    "<!-- section: user:local -->",
    "My local rule.",
    "",
  ].join("\n");

  const mdCrlf = mdLf.replace(/\n/g, "\r\n");
  const parsedLf = parsePromptSections(mdLf);
  const parsedCrlf = parsePromptSections(mdCrlf);

  assert.equal(parsedLf.jeitoRev, "AABBCCDD");
  assert.equal(parsedLf.bodyRev, parsedCrlf.bodyRev);
  assert.equal(parsedLf.bodyRev, computeBodyRev(parsedLf.body));
  assert.deepEqual(parsedLf.sections.map((s) => s.id), ["alpha", "user:local"]);
  assert.equal(parsedLf.sections[0].isUser, false);
  assert.equal(parsedLf.sections[1].isUser, true);
  assert.equal(parsedLf.sections[0].hash, parsedCrlf.sections[0].hash);
  assert.ok(parsedLf.sections[0].content.includes("<!-- section: inside-backtick-fence -->"));
  assert.ok(parsedLf.sections[0].content.includes("<!-- section: inside-tilde-fence -->"));
});

test("diffPromptSections classifies unchanged, differing, new-in-upstream, and user-owned sections", () => {
  const upstream = [
    "---",
    'jeito_rev: "11111111"',
    "---",
    "",
    "<!-- section: keep -->",
    "Same line.",
    "",
    "<!-- section: changed -->",
    "Line A",
    "Line B upstream",
    "",
    "<!-- section: brand-new -->",
    "Fresh section.",
    "",
  ].join("\n");

  const user = [
    "---",
    'jeito_rev: "00000000"',
    "---",
    "",
    "<!-- section: keep -->",
    "Same line.",
    "",
    "<!-- section: changed -->",
    "Line A",
    "Line B customized",
    "",
    "<!-- section: user:model-routing -->",
    "Use my private provider.",
    "",
    "<!-- section: custom-local -->",
    "Extra section not in upstream.",
    "",
  ].join("\n");

  const diff = diffPromptSections(upstream, user);
  assert.equal(diff.hasUpstreamChanges, true);
  assert.deepEqual(diff.changedIds, ["changed", "brand-new"]);
  assert.deepEqual(diff.unchanged.map((s) => s.id), ["keep"]);
  assert.deepEqual(diff.differing.map((s) => s.id), ["changed"]);
  assert.deepEqual(diff.newInUpstream.map((s) => s.id), ["brand-new"]);
  assert.deepEqual(diff.userOwned.map((s) => s.id), ["user:model-routing", "custom-local"]);

  assert.match(diff.differing[0].diff ?? "", /- Line B customized/);
  assert.match(diff.differing[0].diff ?? "", /\+ Line B upstream/);

  const formattedDiff = formatPromptDiff(diff);
  assert.match(formattedDiff, /\[jeito:custom\] changed/);
  assert.match(formattedDiff, /\[jeito:new\] brand-new/);
  assert.equal(formattedDiff.includes("user:model-routing"), false, "user:* sections must be skipped in /prompt diff");
  assert.equal(formattedDiff.includes("custom-local"), false, "non-upstream user-owned sections must be skipped");

  const formattedStatus = formatPromptStatus({ activePath: "/tmp/APPEND_SYSTEM.md", exists: true, diff });
  assert.match(formattedStatus, /\[jeito:match\] keep/);
  assert.match(formattedStatus, /\[jeito:custom\] changed/);
  assert.match(formattedStatus, /\[jeito:new\] brand-new/);
  assert.match(formattedStatus, /\[user\] user:model-routing/);
});

test("session_start fires one-shot self-disabling update notice once per upstream rev even when ignored", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "guidepin-notice-test-"));
  try {
    const agentDir = join(tempRoot, "agent");
    mkdirSync(agentDir, { recursive: true });
    const upstreamMd = readFileSync(resolveUpstreamAppendPath(), "utf8");
    const upstreamParsed = parsePromptSections(upstreamMd);

    // Outdated host APPEND_SYSTEM.md with customized 'role' section and missing 'handoff' section.
    const outdatedHost = upstreamMd
      .replace(`jeito_rev: "${upstreamParsed.bodyRev}"`, 'jeito_rev: "OLDREV01"')
      .replace("<!-- section: role -->\n", "<!-- section: role -->\n\nCustom user role override.\n")
      .split("<!-- section: handoff -->")[0];
    writeFileSync(join(agentDir, "APPEND_SYSTEM.md"), outdatedHost);

    await withEnv("PI_CODING_AGENT_DIR", agentDir, async () => {
      const h1 = createGuidepinHarness({ cwd: tempRoot });
      const onStart1 = h1.handlers.get("session_start");
      assert.ok(onStart1, "session_start handler must be registered");

      await onStart1({}, h1.ctx);
      assert.equal(h1.notices.length, 1, "first session_start must notify once");
      assert.match(h1.notices[0].message, new RegExp(`rev ${upstreamParsed.bodyRev}`));
      assert.match(h1.notices[0].message, /role/);
      assert.match(h1.notices[0].message, /handoff/);
      assert.match(h1.notices[0].message, /\/prompt diff/);
      assert.match(h1.notices[0].message, /won't repeat/);

      const seenPath = join(agentDir, "state", "guidepin-prompt-seen.json");
      assert.equal(existsSync(seenPath), true, "seen state file must be written atomically");
      assert.equal(statSync(seenPath).mode & 0o777, 0o600, "seen state file must have 0o600 permissions");
      const seenData = JSON.parse(readFileSync(seenPath, "utf8"));
      assert.equal(seenData.lastSeenRev, upstreamParsed.bodyRev);
      assert.equal(typeof seenData.seenAt, "string");

      // Second session_start in same instance — user ignored notice and made ZERO edits -> silent!
      await onStart1({}, h1.ctx);
      assert.equal(h1.notices.length, 1, "notice must NOT repeat on second session_start");

      // Brand-new session instance — still silent for the same upstream rev!
      const h2 = createGuidepinHarness({ cwd: tempRoot });
      await h2.handlers.get("session_start")!({}, h2.ctx);
      assert.equal(h2.notices.length, 0, "new session must NOT repeat notice for already-seen upstream rev");
    });
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("session_start still fires one-shot notice when section differs despite matching frontmatter rev", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "guidepin-same-rev-diff-test-"));
  try {
    const agentDir = join(tempRoot, "agent");
    mkdirSync(agentDir, { recursive: true });
    const upstreamMd = readFileSync(resolveUpstreamAppendPath(), "utf8");
    const upstreamParsed = parsePromptSections(upstreamMd);

    // Frontmatter rev matches upstream, but an upstream section body differs!
    const editedSameRev = upstreamMd.replace("<!-- section: role -->\n", "<!-- section: role -->\n\nModified role body.\n");
    writeFileSync(join(agentDir, "APPEND_SYSTEM.md"), editedSameRev);

    await withEnv("PI_CODING_AGENT_DIR", agentDir, async () => {
      const h = createGuidepinHarness({ cwd: tempRoot });
      const onStart = h.handlers.get("session_start")!;
      await onStart({}, h.ctx);
      assert.equal(h.notices.length, 1, "must notify once when hasUpstreamChanges is true even if jeito_rev matches");
      assert.match(h.notices[0].message, new RegExp(`rev ${upstreamParsed.bodyRev}`));
      assert.match(h.notices[0].message, /role/);

      // Second session_start with same upstreamRev stays silent thanks to lastSeenRev === upstreamRev
      await onStart({}, h.ctx);
      assert.equal(h.notices.length, 1, "lastSeenRev === upstreamRev must suppress repeats");
    });
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("session_start stays silent when user only added user:* sections and no upstream section differs", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "guidepin-user-only-test-"));
  try {
    const agentDir = join(tempRoot, "agent");
    mkdirSync(agentDir, { recursive: true });
    const upstreamMd = readFileSync(resolveUpstreamAppendPath(), "utf8");
    const exampleMd = readFileSync(USER_EXAMPLE_PATH, "utf8");
    const pastedUserSections = exampleMd.slice(exampleMd.indexOf("\n<!-- section: user:model-routing -->"));
    const userOnlyChanged = upstreamMd.replace(/jeito_rev: "[^"]+"/, 'jeito_rev: "CUSTOM01"') + "\n" + pastedUserSections;
    writeFileSync(join(agentDir, "APPEND_SYSTEM.md"), userOnlyChanged);

    await withEnv("PI_CODING_AGENT_DIR", agentDir, async () => {
      const h = createGuidepinHarness({ cwd: tempRoot });
      await h.handlers.get("session_start")!({}, h.ctx);
      assert.equal(h.notices.length, 0, "user:* additions alone must never trigger an update notice");
    });
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("before_agent_start hot-reloads APPEND_SYSTEM.md only when mtime/size changes and never touches forceSystemPrompt", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "guidepin-hotreload-test-"));
  try {
    const agentDir = join(tempRoot, "agent");
    const projectDir = join(tempRoot, "project");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(join(projectDir, ".pi"), { recursive: true });

    const hostAppend = join(agentDir, "APPEND_SYSTEM.md");
    const projectAppend = join(projectDir, ".pi", "APPEND_SYSTEM.md");
    writeFileSync(hostAppend, "Host prompt v1\n");
    writeFileSync(projectAppend, "Project prompt v1\n");

    await withEnv("PI_CODING_AGENT_DIR", agentDir, async () => {
      assert.equal(resolveActiveAppendPath(projectDir), projectAppend, ".pi/APPEND_SYSTEM.md takes precedence");
      assert.equal(resolveActiveAppendPath(tempRoot), hostAppend, "falls back to agentDir/APPEND_SYSTEM.md");

      const h = createGuidepinHarness({ cwd: projectDir });
      const onStart = h.handlers.get("session_start")!;
      const onBefore = h.handlers.get("before_agent_start")!;
      await onStart({}, h.ctx);

      // Turn 1: file unchanged since session_start -> 0 cache churn (systemPromptOptions untouched!)
      const turn1Event: any = {
        prompt: "hello",
        systemPrompt: "original-system-prompt",
        systemPromptOptions: { appendSystemPrompt: "startup-copy" },
      };
      const r1 = await onBefore(turn1Event, h.ctx);
      assert.equal(r1, undefined);
      assert.equal(turn1Event.systemPromptOptions.appendSystemPrompt, "startup-copy", "unchanged file must not mutate appendSystemPrompt");
      assert.equal("forceSystemPrompt" in turn1Event.systemPromptOptions, false);

      // Mid-session save to .pi/APPEND_SYSTEM.md (bump size + mtime deterministically)
      const updatedText = "Project prompt v2 — edited mid-session!\n";
      writeFileSync(projectAppend, updatedText);
      const future = new Date(Date.now() + 5_000);
      utimesSync(projectAppend, future, future);

      // Turn 2: hot-reloads verbatim text into event.systemPromptOptions.appendSystemPrompt
      const turn2Event: any = {
        prompt: "next message",
        systemPrompt: "original-system-prompt",
        systemPromptOptions: { appendSystemPrompt: "startup-copy" },
      };
      const r2 = await onBefore(turn2Event, h.ctx);
      assert.equal(r2, undefined, "must never return { systemPrompt }");
      assert.equal(turn2Event.systemPromptOptions.appendSystemPrompt, updatedText);
      assert.equal("forceSystemPrompt" in turn2Event.systemPromptOptions, false);

      // Turn 3: still applies updated text (never reverts to Pi's stale startup copy!)
      const turn3Event: any = {
        prompt: "third message",
        systemPrompt: "original-system-prompt",
        systemPromptOptions: { appendSystemPrompt: "startup-copy" },
      };
      const r3 = await onBefore(turn3Event, h.ctx);
      assert.equal(r3, undefined);
      assert.equal(turn3Event.systemPromptOptions.appendSystemPrompt, updatedText);
      assert.equal("forceSystemPrompt" in turn3Event.systemPromptOptions, false);
    });
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("before_agent_start hot-reloads on activePath switch (cwd / .pi/APPEND_SYSTEM.md) and deletion", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "guidepin-hotreload-edge-test-"));
  try {
    const agentDir = join(tempRoot, "agent");
    const projectA = join(tempRoot, "projectA");
    const projectB = join(tempRoot, "projectB");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(projectA, { recursive: true });
    mkdirSync(join(projectB, ".pi"), { recursive: true });

    const hostAppend = join(agentDir, "APPEND_SYSTEM.md");
    const projectBAppend = join(projectB, ".pi", "APPEND_SYSTEM.md");
    writeFileSync(hostAppend, "Host prompt A\n");
    writeFileSync(projectBAppend, "Project B prompt\n");

    await withEnv("PI_CODING_AGENT_DIR", agentDir, async () => {
      const h = createGuidepinHarness({ cwd: projectA });
      const onStart = h.handlers.get("session_start")!;
      const onBefore = h.handlers.get("before_agent_start")!;
      await onStart({}, h.ctx);

      // 1. Switch ctx.cwd to projectB where .pi/APPEND_SYSTEM.md exists -> activePath switches and hot-reloads!
      h.ctx.cwd = projectB;
      const switchEvent: any = {
        prompt: "after cwd switch",
        systemPromptOptions: { appendSystemPrompt: "startup-host-copy" },
      };
      await onBefore(switchEvent, h.ctx);
      assert.equal(switchEvent.systemPromptOptions.appendSystemPrompt, "Project B prompt\n");

      // 2. Delete projectB/.pi/APPEND_SYSTEM.md -> activePath falls back to hostAppend and serves host text!
      rmSync(projectBAppend);
      const fallbackEvent: any = {
        prompt: "after project append deleted",
        systemPromptOptions: { appendSystemPrompt: "startup-host-copy" },
      };
      await onBefore(fallbackEvent, h.ctx);
      assert.equal(fallbackEvent.systemPromptOptions.appendSystemPrompt, "startup-host-copy");

      // 3. Delete hostAppend as well -> active file no longer exists -> clears appendSystemPrompt to ""!
      rmSync(hostAppend);
      const deletedEvent: any = {
        prompt: "after host append deleted",
        systemPromptOptions: { appendSystemPrompt: "startup-host-copy" },
      };
      await onBefore(deletedEvent, h.ctx);
      assert.equal(deletedEvent.systemPromptOptions.appendSystemPrompt, "");

      // Subsequent turn still clears appendSystemPrompt (never reverts to stale startup copy)
      const deletedEvent2: any = {
        prompt: "second turn after delete",
        systemPromptOptions: { appendSystemPrompt: "startup-host-copy" },
      };
      await onBefore(deletedEvent2, h.ctx);
      assert.equal(deletedEvent2.systemPromptOptions.appendSystemPrompt, "");
    });
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("/prompt status, diff, and edit (interactive + non-interactive) work end to end", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "guidepin-cmd-test-"));
  try {
    const agentDir = join(tempRoot, "agent");
    mkdirSync(agentDir, { recursive: true });
    const upstreamMd = readFileSync(resolveUpstreamAppendPath(), "utf8");
    const customMd = `${upstreamMd.replace("Lead with **why**", "Lead with **evidence**")}\n<!-- section: user:local -->\nLocal note.\n`;
    const hostAppend = join(agentDir, "APPEND_SYSTEM.md");
    writeFileSync(hostAppend, customMd);

    await withEnv("PI_CODING_AGENT_DIR", agentDir, async () => {
      const editedText = `${customMd}\n<!-- section: user:added-via-editor -->\nSaved from editor.\n`;
      const h = createGuidepinHarness({ cwd: tempRoot, hasUI: true, editorResult: editedText });
      const promptCmd = h.commands.get("prompt");
      assert.ok(promptCmd, "/prompt command must be registered");

      await h.handlers.get("session_start")!({}, h.ctx);
      h.notices.length = 0;

      // /prompt (default status)
      const statusRes = await promptCmd.handler("", h.ctx);
      assert.equal(statusRes.subcommand, "status");
      assert.match(statusRes.message, /\[jeito:match\] role/);
      assert.match(statusRes.message, /\[jeito:custom\] handoff/);
      assert.match(statusRes.message, /\[user\] user:local/);
      assert.equal(h.notices.length, 1);

      // /prompt diff
      const diffRes = await promptCmd.handler("diff", h.ctx);
      assert.equal(diffRes.subcommand, "diff");
      assert.match(diffRes.message, /\[jeito:custom\] handoff/);
      assert.match(diffRes.message, /- Lead with \*\*evidence\*\*/);
      assert.match(diffRes.message, /\+ Lead with \*\*why\*\*/);
      assert.equal(diffRes.message.includes("user:local"), false);

      // /prompt edit with UI editor -> writes atomically and hot-reloads on next turn
      const editRes = await promptCmd.handler("edit", h.ctx);
      assert.equal(editRes.subcommand, "edit");
      assert.equal(editRes.saved, true);
      assert.equal(readFileSync(hostAppend, "utf8"), editedText);

      const nextTurnEvent: any = {
        prompt: "verify hot reload after /prompt edit",
        systemPromptOptions: { appendSystemPrompt: "startup-copy" },
      };
      await h.handlers.get("before_agent_start")!(nextTurnEvent, h.ctx);
      assert.equal(nextTurnEvent.systemPromptOptions.appendSystemPrompt, editedText);

      // /prompt edit without interactive UI -> notifies clickable file path
      const headless = createGuidepinHarness({ cwd: tempRoot, hasUI: false });
      const headlessEdit = await headless.commands.get("prompt")!.handler("edit", headless.ctx);
      assert.equal(headlessEdit.saved, false);
      assert.equal(headlessEdit.interactive, false);
      assert.ok(headlessEdit.message.includes(hostAppend));
    });
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("guidepin registers built-in Flexible Brainstorm Council roles on pi-herdr-subagents:roles:discover:v1", () => {
  const registeredDirs: string[] = [];
  const eventListeners = new Map<string, (payload: any) => void>();
  const mockPi: any = {
    on: () => {},
    registerCommand: () => {},
    registerEntryRenderer: () => {},
    registerMessageRenderer: () => {},
    appendEntry: () => {},
    events: {
      on(topic: string, fn: (payload: any) => void) {
        eventListeners.set(topic, fn);
        return () => eventListeners.delete(topic);
      },
    },
  };
  promptRuntime(mockPi);
  const listener = eventListeners.get("pi-herdr-subagents:roles:discover:v1");
  assert.ok(listener, "expected role-pack discovery listener to be registered");
  listener!({ apiVersion: 1, register: (p: string) => registeredDirs.push(p) });
  assert.equal(registeredDirs.length, 1);
  assert.ok(existsSync(join(registeredDirs[0]!, "council-inventor.md")));
  assert.ok(existsSync(join(registeredDirs[0]!, "council-skeptic.md")));
});
