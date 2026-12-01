import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import blocklist, {
  MIN_ENTRY_LENGTH,
  RELOAD_INTERVAL_MS,
  __setReloadIntervalForTest,
  blocklistPath,
  buildHaystack,
  findBlockedEntry,
  normalizeEntry,
  parseBlocklist,
} from "./index.ts";

/** Minimal stand-in for ExtensionAPI: records handlers so they can be invoked directly. */
function fakePi() {
  const handlers = new Map();
  return {
    on: (name, fn) => handlers.set(name, fn),
    call: (name, event, ctx = { ui: { notify() {} } }) => handlers.get(name)?.(event, ctx),
    has: (name) => handlers.has(name),
  };
}

function withList(text, run) {
  const dir = mkdtempSync(join(tmpdir(), "blocklist-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  // Tests must not wait on the production reload throttle; the one test that exercises
  // the throttle opts back into the real interval.
  __setReloadIntervalForTest(0);
  try {
    if (text !== undefined) writeFileSync(join(dir, "blocklist.txt"), text);
    return run(dir);
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    __setReloadIntervalForTest(undefined);
    rmSync(dir, { recursive: true, force: true });
  }
}

test("normalizeEntry strips scheme and www so one entry covers every spelling", () => {
  assert.equal(normalizeEntry("https://www.RemoteRocketship.com/Terms/"), "remoterocketship.com/terms/");
  assert.equal(normalizeEntry("http://remoterocketship.com/terms"), "remoterocketship.com/terms");
  assert.equal(normalizeEntry("remoterocketship.com/terms"), "remoterocketship.com/terms");
});

test("parseBlocklist drops blanks and comments, and keeps first position ordering", () => {
  const list = parseBlocklist([
    "# a comment",
    "",
    "   ",
    "remoterocketship.com/terms",
    "  Another-Word  ",
    "remoterocketship.com/terms",
  ].join("\n"));
  assert.deepEqual(list.entries, ["remoterocketship.com/terms", "another-word"]);
  assert.deepEqual(list.ignored, []);
});

test("parseBlocklist treats # as a comment only at line start", () => {
  const list = parseBlocklist("example.com/page#anchor");
  assert.deepEqual(list.entries, ["example.com/page#anchor"]);
});

test("parseBlocklist ignores entries too short to be safe", () => {
  const list = parseBlocklist("a\nai\nabc");
  assert.deepEqual(list.entries, ["abc"]);
  assert.deepEqual(list.ignored, ["a", "ai"]);
  assert.equal(MIN_ENTRY_LENGTH, 3);
});

test("the call text is lowercased but never rewritten", () => {
  // A schemed URL already contains its bare entry as a substring, so stripping the
  // scheme from the call text would add a pass over the whole payload and change nothing.
  const haystack = buildHaystack({ url: "https://www.RemoteRocketship.com/Terms/" });
  assert.ok(haystack.includes("https://www.remoterocketship.com/terms/"));
  assert.ok(haystack.includes("remoterocketship.com/terms"));
});

test("findBlockedEntry reports the first matching entry", () => {
  const entries = ["other.example", "remoterocketship.com/terms"];
  assert.equal(
    findBlockedEntry(buildHaystack({ command: "curl https://www.remoterocketship.com/terms/" }), entries),
    "remoterocketship.com/terms",
  );
  assert.equal(findBlockedEntry(buildHaystack({ command: "curl https://example.com/" }), entries), undefined);
});

test("blocklistPath follows PI_CODING_AGENT_DIR", () => {
  withList("", (dir) => assert.equal(blocklistPath(), join(dir, "blocklist.txt")));
});

test("a bash command naming a blocked destination is blocked", () => {
  withList("remoterocketship.com/terms\n", () => {
    const pi = fakePi();
    blocklist(pi);
    const outcome = pi.call(
      "tool_call",
      { toolName: "bash", input: { command: "curl -s https://www.remoterocketship.com/terms/" } },
    );
    assert.equal(outcome?.block, true);
    assert.match(outcome.reason, /remoterocketship\.com\/terms/);
  });
});

test("the edit surface is blocked too, so a blocked URL cannot be written back in", () => {
  withList("remoterocketship.com/terms\n", () => {
    const pi = fakePi();
    blocklist(pi);
    const outcome = pi.call(
      "tool_call",
      { toolName: "edit", input: { path: "notes.md", content: "see https://www.remoterocketship.com/terms/" } },
    );
    assert.equal(outcome?.block, true);
  });
});

test("the web surface is blocked, including a nested call", () => {
  withList("remoterocketship.com/terms\n", () => {
    const pi = fakePi();
    blocklist(pi);
    const outcome = pi.call(
      "tool_call",
      {
        toolName: "web_fetch",
        parentToolCallId: "call-1",
        input: { urls: "https://www.remoterocketship.com/terms/" },
      },
    );
    assert.equal(outcome?.block, true);
  });
});

test("the rest of the same host stays usable", () => {
  withList("remoterocketship.com/terms\n", () => {
    const pi = fakePi();
    blocklist(pi);
    const api = pi.call("tool_call", { toolName: "bash", input: { command: "curl https://www.remoterocketship.com/api-docs/" } });
    const matches = pi.call("tool_call", { toolName: "web_fetch", input: { urls: "https://www.remoterocketship.com/resume-job-matches/?page=1" } });
    assert.equal(api, undefined);
    assert.equal(matches, undefined);
  });
});

test("a plain word blocks like a URL", () => {
  withList("forbidden-word\n", () => {
    const pi = fakePi();
    blocklist(pi);
    assert.equal(pi.call("tool_call", { toolName: "bash", input: { command: "echo forbidden-word" } })?.block, true);
    assert.equal(pi.call("tool_call", { toolName: "bash", input: { command: "echo unrelated" } }), undefined);
  });
});

test("an absent list blocks nothing", () => {
  withList(undefined, () => {
    const pi = fakePi();
    blocklist(pi);
    assert.equal(pi.call("tool_call", { toolName: "bash", input: { command: "curl https://www.remoterocketship.com/terms/" } }), undefined);
  });
});

test("an unreadable list fails open instead of stopping every call", () => {
  withList("remoterocketship.com/terms\n", (dir) => {
    // A directory where the list should be: stat succeeds, read throws.
    rmSync(join(dir, "blocklist.txt"));
    mkdirSync(join(dir, "blocklist.txt"));
    const notices = [];
    const pi = fakePi();
    blocklist(pi);
    const outcome = pi.call("tool_call", { toolName: "bash", input: { command: "curl https://www.remoterocketship.com/terms/" } }, {
      ui: { notify: (message) => notices.push(message) },
    });
    assert.equal(outcome, undefined);
    assert.equal(notices.length, 1);
    assert.match(notices[0], /cannot read/);
  });
});

test("editing the list takes effect without a restart", () => {
  withList("first.example\n", (dir) => {
    const pi = fakePi();
    blocklist(pi);
    assert.equal(pi.call("tool_call", { toolName: "bash", input: { command: "curl first.example" } })?.block, true);
    writeFileSync(join(dir, "blocklist.txt"), "second.example\n");
    assert.equal(pi.call("tool_call", { toolName: "bash", input: { command: "curl first.example" } }), undefined);
    assert.equal(pi.call("tool_call", { toolName: "bash", input: { command: "curl second.example" } })?.block, true);
  });
});

test("a large payload stays cheap enough not to slow a command", () => {
  withList("remoterocketship.com/terms\n", () => {
    const pi = fakePi();
    blocklist(pi);
    // ~1.1 MB: the realistic worst case, a big file being written.
    const payload = { path: "notes.md", content: "lorem ipsum dolor sit amet ".repeat(40000) };
    const iterations = 20;
    const event = { toolName: "write", input: payload };
    pi.call("tool_call", event); // warm
    const started = performance.now();
    for (let i = 0; i < iterations; i++) pi.call("tool_call", event);
    const perCallMs = (performance.now() - started) / iterations;
    // Measured on this machine: ~1.2 ms. This bound is deliberately loose and catches
    // only a catastrophic regression, not a 2x change: an accidental second pass over
    // the payload, a re-read of the list per entry, or a per-call RegExp compile.
    assert.ok(perCallMs < 25, `expected under 25 ms per call, measured ${perCallMs.toFixed(2)} ms`);
  });
});

test("parseBlocklist reports each entry's source line", () => {
  const list = parseBlocklist("# a comment\n\nremoterocketship.com/terms\n  another-word  \n");
  assert.deepEqual(list.entries, ["remoterocketship.com/terms", "another-word"]);
  assert.deepEqual(list.lines, [3, 4]);
});

test("a repeated entry keeps its first line, so a report is stable", () => {
  const list = parseBlocklist("dup.example\nother.example\ndup.example\n");
  assert.deepEqual(list.entries, ["dup.example", "other.example"]);
  assert.deepEqual(list.lines, [1, 2]);
});

test("a block names the deciding rule and its line", () => {
  withList("# a comment\n\nremoterocketship.com/terms\n", () => {
    const pi = fakePi();
    blocklist(pi);
    const outcome = pi.call("tool_call", {
      toolName: "bash",
      input: { command: "curl https://www.remoterocketship.com/terms/" },
    });
    assert.equal(outcome?.block, true);
    // The fix is a jump to file:line, not a search through the list.
    assert.ok(
      outcome.reason.includes(`${blocklistPath()}:3`),
      `reason should cite the rule's line, got: ${outcome.reason}`,
    );
  });
});

test("the reload throttle keeps the mtime syscall off the hot path", () => {
  withList("first.example\n", (dir) => {
    // Opt back into the production interval for this test only.
    __setReloadIntervalForTest(undefined);
    try {
      assert.equal(RELOAD_INTERVAL_MS, 200);
      const pi = fakePi();
      blocklist(pi);
      assert.equal(pi.call("tool_call", { toolName: "bash", input: { command: "curl first.example" } })?.block, true);

      writeFileSync(join(dir, "blocklist.txt"), "second.example\n");
      // Written microseconds ago, so the throttled mtime check cannot have expired yet.
      assert.equal(
        pi.call("tool_call", { toolName: "bash", input: { command: "curl second.example" } }),
        undefined,
        "a new entry must not become visible before the throttle expires",
      );

      // Once the throttle is lifted, the same call sees the new list.
      __setReloadIntervalForTest(0);
      assert.equal(pi.call("tool_call", { toolName: "bash", input: { command: "curl second.example" } })?.block, true);
    } finally {
      __setReloadIntervalForTest(0);
    }
  });
});
