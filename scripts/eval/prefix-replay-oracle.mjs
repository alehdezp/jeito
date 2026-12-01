#!/usr/bin/env node
// Session-Prefix Replay Oracle — 60-Second Stage-3 Concept Ceiling Microscope
// Implements Stage 3 of `docs/harness-evolution-protocol.md` & `docs/evolution/ATLAS.md` §5:
//   - Loads an existing Pi `.jsonl` session transcript.
//   - Truncates cleanly at `--at-entry <id-or-index>` while preserving valid `parentId` lineage.
//   - Optionally injects/replaces/appends/prepends Oracle Ceiling candidate evidence onto the
//     final `toolResult` entry.
//   - Runs K single-turn continuations (`--max-turns 1`, default K=1) with zero workspace mutation
//     (intercepts tool execution right after capturing the model's immediate next thinking, text,
//     and tool calls) so you can measure causally whether injecting evidence at T_search / T_wiring /
//     T_write actually flips the model's next architectural decision!

import { spawn } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildCleanEnv,
  createIsolatedAgentDir,
  resolvePiBinary,
} from "./lens4-true-ablation.mjs";

const __dirname = resolve(fileURLToPath(new URL(".", import.meta.url)));
const REPO_ROOT = resolve(__dirname, "../..");

export function parseSessionJsonl(text) {
  const lines = String(text ?? "").split(/\r?\n/).filter(Boolean);
  const entries = [];
  for (let i = 0; i < lines.length; i++) {
    try {
      const obj = JSON.parse(lines[i]);
      entries.push({ lineIndex: i, obj });
    } catch {
      // ignore malformed trailing lines
    }
  }
  return entries;
}

export function listSessionEntries(entries) {
  const callNames = new Map();
  const rows = [];
  for (const { lineIndex, obj } of entries) {
    if (obj.type === "session") {
      rows.push({ idx: lineIndex, id: obj.id, parentId: null, type: "session", role: "header", summary: obj.cwd ?? "" });
      continue;
    }
    const msg = obj.message;
    if (!msg) {
      rows.push({ idx: lineIndex, id: obj.id ?? null, parentId: obj.parentId ?? null, type: obj.type, role: obj.type, summary: "" });
      continue;
    }
    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      const calls = msg.content.filter(c => c.type === "toolCall" || c.type === "tool_use");
      for (const c of calls) {
        callNames.set(c.id, c.name);
      }
      const summary = calls
        .map(c => {
          const a = c.arguments ?? c.input ?? {};
          const p = a.path ?? (Array.isArray(a.paths) ? a.paths.join(",") : null) ?? a.pattern ?? a.target ?? a.command ?? a.code ?? "";
          return `${c.name}(${String(p).replace(/\s+/g, " ").slice(0, 50)})`;
        })
        .join("; ");
      rows.push({
        idx: lineIndex,
        id: obj.id,
        parentId: obj.parentId ?? null,
        type: obj.type,
        role: "assistant",
        summary: summary || "(text only)",
      });
    } else if (msg.role === "toolResult") {
      const name = callNames.get(msg.toolCallId) ?? "?";
      const txt = Array.isArray(msg.content)
        ? msg.content.map(c => c?.text ?? "").join("\n")
        : String(msg.content ?? "");
      rows.push({
        idx: lineIndex,
        id: obj.id,
        parentId: obj.parentId ?? null,
        type: obj.type,
        role: `toolResult:${name}`,
        isError: Boolean(msg.isError),
        len: txt.length,
        summary: txt.replace(/\s+/g, " ").slice(0, 90),
      });
    } else {
      const txt = Array.isArray(msg.content)
        ? msg.content.map(c => c?.text ?? "").join(" ")
        : String(msg.content ?? "");
      rows.push({
        idx: lineIndex,
        id: obj.id,
        parentId: obj.parentId ?? null,
        type: obj.type,
        role: msg.role,
        summary: txt.replace(/\s+/g, " ").slice(0, 90),
      });
    }
  }
  return rows;
}

function readInjectionPayload(value) {
  if (!value) return null;
  if (value.startsWith("@")) {
    return readFileSync(resolve(value.slice(1)), "utf8");
  }
  return value;
}

/**
 * Truncate parsed session entries cleanly at `atEntry` (entry `id` or 0-based `lineIndex`),
 * keeping ONLY the session header plus the exact valid `parentId` ancestor chain leading
 * to `atEntry`, and optionally mutating the final `toolResult` entry's content.
 */
export function buildTruncatedPrefix(entries, options = {}) {
  const { atEntry, replaceToolResult, appendToolResult, prependToolResult, newCwd } = options;
  if (atEntry === undefined || atEntry === null || atEntry === "") {
    throw new Error("--at-entry <id-or-index> is required");
  }

  const headerEntry = entries.find(e => e.obj.type === "session");
  if (!headerEntry) {
    throw new Error("Session JSONL is missing its type='session' header");
  }

  const byId = new Map();
  for (const e of entries) {
    if (e.obj.id && e.obj.type !== "session") {
      byId.set(String(e.obj.id), e);
    }
  }

  let target = byId.get(String(atEntry));
  if (!target && /^\d+$/.test(String(atEntry))) {
    const idx = Number(atEntry);
    target = entries.find(e => e.lineIndex === idx);
  }
  if (!target) {
    throw new Error(`Could not resolve --at-entry "${atEntry}" in session`);
  }

  // Walk parentId chain back to root to guarantee 100% valid lineage with no dangling nodes.
  const chain = [];
  const visited = new Set();
  let cur = target;
  while (cur) {
    const curId = cur.obj.id ? String(cur.obj.id) : `line:${cur.lineIndex}`;
    if (visited.has(curId)) {
      throw new Error(`Cycle detected in parentId chain at ${curId}`);
    }
    visited.add(curId);
    chain.push(structuredClone(cur.obj));
    const pid = cur.obj.parentId;
    if (!pid) break;
    cur = byId.get(String(pid));
    if (!cur) {
      throw new Error(`Broken parentId lineage: entry "${curId}" references missing parentId "${pid}"`);
    }
  }
  chain.reverse();

  // Verify parentId lineage mechanically.
  for (let i = 1; i < chain.length; i++) {
    if (chain[i].parentId !== chain[i - 1].id) {
      throw new Error(`Lineage verification failed at index ${i}: expected parentId=${chain[i - 1].id}, got ${chain[i].parentId}`);
    }
  }

  const headerClone = structuredClone(headerEntry.obj);
  if (newCwd) headerClone.cwd = newCwd;

  // Apply optional Oracle candidate injection onto the final entry.
  const last = chain[chain.length - 1];
  const hasInjection = Boolean(replaceToolResult || appendToolResult || prependToolResult);
  let injectionApplied = "none";

  if (hasInjection) {
    const msg = last?.message;
    if (!msg || msg.role !== "toolResult") {
      throw new Error(
        `Tool-result injection requires target entry "${last?.id}" to have message.role === "toolResult" (got "${msg?.role ?? last?.type}")`,
      );
    }
    const existingText = Array.isArray(msg.content)
      ? msg.content.map(c => (c?.type === "text" ? c.text : "")).join("\n")
      : String(msg.content ?? "");

    let updatedText = existingText;
    if (replaceToolResult) {
      updatedText = readInjectionPayload(replaceToolResult);
      injectionApplied = "replace";
    }
    if (prependToolResult) {
      updatedText = `${readInjectionPayload(prependToolResult)}\n\n${updatedText}`;
      injectionApplied = injectionApplied === "none" ? "prepend" : `${injectionApplied}+prepend`;
    }
    if (appendToolResult) {
      updatedText = `${updatedText}\n\n${readInjectionPayload(appendToolResult)}`;
      injectionApplied = injectionApplied === "none" ? "append" : `${injectionApplied}+append`;
    }
    msg.content = [{ type: "text", text: updatedText }];
  }

  const outLines = [headerClone, ...chain].map(o => JSON.stringify(o)).join("\n") + "\n";
  return {
    jsonl: outLines,
    header: headerClone,
    chainLength: chain.length,
    targetEntryId: last.id,
    targetRole: last.message?.role ?? last.type,
    injectionApplied,
    lineageVerified: true,
  };
}

function writeReadOnlyStopperExtension(dir) {
  const extPath = join(dir, "oracle-single-turn-stopper.ts");
  // Blocks any tool execution after the model emits its first turn's tool call(s),
  // preventing workspace mutation while preserving 100% authentic tool declarations & model output.
  const code = `import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
export default function oracleStopper(pi: ExtensionAPI): void {
  pi.on("tool_call", async (event) => {
    return {
      block: true,
      reason: "[prefix-replay-oracle] single-turn capture complete; tool execution skipped for safety.",
    };
  });
}
`;
  writeFileSync(extPath, code, "utf8");
  return extPath;
}

export async function runSinglePrefixReplay(options) {
  const {
    sessionPath,
    atEntry,
    replaceToolResult,
    appendToolResult,
    prependToolResult,
    model = process.env.JEITO_EVAL_MODEL ?? "",
    thinking = "high",
    continuePrompt = "Continue from the latest tool result above and take your next step.",
    cwd: explicitCwd,
    copyCwd = false,
    maxTurns = 1,
    timeoutMs = 150_000,
    isolatedAuth = false,
    keepTmp = false,
    piBin = resolvePiBinary(),
    repoRoot = REPO_ROOT,
  } = options;

  const rawText = readFileSync(resolve(sessionPath), "utf8");
  const entries = parseSessionJsonl(rawText);
  const origHeader = entries.find(e => e.obj.type === "session")?.obj;
  const sourceCwd = explicitCwd ? resolve(explicitCwd) : (origHeader?.cwd ?? process.cwd());

  const runRoot = mkdtempSync(join(realpathSync(tmpdir()), "jeito-prefix-replay-"));
  let workCwd = sourceCwd;
  if (copyCwd && existsSync(sourceCwd)) {
    workCwd = join(runRoot, "work");
    cpSync(sourceCwd, workCwd, {
      recursive: true,
      filter: src => !src.includes("/.git/") && !src.endsWith("/.git") && !src.includes("/node_modules/"),
    });
  }

  const prefix = buildTruncatedPrefix(entries, {
    atEntry,
    replaceToolResult,
    appendToolResult,
    prependToolResult,
    newCwd: workCwd,
  });

  const truncatedSessionFile = join(runRoot, "truncated-prefix.jsonl");
  writeFileSync(truncatedSessionFile, prefix.jsonl, "utf8");

  const stopperExt = maxTurns === 1 ? writeReadOnlyStopperExtension(runRoot) : null;
  const isolated = isolatedAuth ? createIsolatedAgentDir() : null;
  const env = isolated
    ? buildCleanEnv(isolated.dir)
    : (() => {
        const e = { ...process.env };
        delete e.PI_SESSION_FILE;
        delete e.PI_SESSION_ID;
        delete e.PI_HERDR_AGENTS_SESSION;
        return e;
      })();

  const providerExt = process.env.PI_EVAL_PROVIDER_EXT ?? "";
  const codeweaveExt = join(repoRoot, "extensions", "codeweave-pi", "index.ts");
  const shellExt = join(repoRoot, "extensions", "shell", "index.ts");

  const piArgs = [
    "--model", model,
    "--thinking", thinking,
    "--session", truncatedSessionFile,
    "--mode", "json",
  ];

  if (isolated) {
    piArgs.push(
      "--no-context-files",
      "--no-skills",
      "--no-prompt-templates",
      "--no-themes",
      "--no-extensions",
      "--no-approve",
      ...(providerExt && existsSync(providerExt) ? ["-e", providerExt] : []),
      "-e", codeweaveExt,
      "-e", shellExt,
    );
  }
  if (stopperExt) {
    piArgs.push("-e", stopperExt);
  }
  piArgs.push("-p", continuePrompt);

  const t0 = Date.now();
  const capturedTurns = [];
  const stderrChunks = [];
  let stdoutBuf = "";
  let lastProviderError = null;
  const runStatus = await new Promise(resolvePromise => {
    const child = spawn(piBin, piArgs, {
      cwd: existsSync(workCwd) ? workCwd : process.cwd(),
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let finished = false;
    let timedOut = false;
    let stoppedAtMaxTurns = false;

    const finishChild = () => {
      if (finished) return;
      finished = true;
      stoppedAtMaxTurns = true;
      child.kill("SIGTERM");
      setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // already exited
        }
      }, 2000).unref();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      finishChild();
    }, timeoutMs);

    child.stdout.on("data", chunk => {
      stdoutBuf += chunk.toString("utf8");
      let nlIdx;
      while ((nlIdx = stdoutBuf.indexOf("\n")) >= 0) {
        const line = stdoutBuf.slice(0, nlIdx).trim();
        stdoutBuf = stdoutBuf.slice(nlIdx + 1);
        if (!line) continue;
        let evt;
        try {
          evt = JSON.parse(line);
        } catch {
          continue;
        }
        if (evt?.type === "message_end" && evt?.message?.role === "assistant") {
          // Skip transient provider error messages (e.g., 429) so Pi's retry / account rotation completes.
          if (evt.message.stopReason === "error") {
            lastProviderError = evt.message.errorMessage ?? "provider_error";
            continue;
          }
          const content = Array.isArray(evt.message.content) ? evt.message.content : [];
          const thinkingText = content
            .filter(b => b?.type === "thinking")
            .map(b => String(b.thinking ?? ""))
            .join("\n");
          const textOut = content
            .filter(b => b?.type === "text")
            .map(b => String(b.text ?? ""))
            .join("\n");
          const toolCalls = content
            .filter(b => b?.type === "toolCall" || b?.type === "tool_use")
            .map(b => ({
              id: b.id,
              name: b.name,
              arguments: b.arguments ?? b.input ?? {},
            }));
          capturedTurns.push({
            turn: capturedTurns.length + 1,
            stopReason: evt.message.stopReason ?? null,
            errorMessage: evt.message.errorMessage ?? null,
            thinking: thinkingText,
            text: textOut,
            toolCalls,
            usage: evt.message.usage ?? null,
          });
          if (capturedTurns.length >= maxTurns) {
            finishChild();
          }
        }
      }
    });

    child.stderr.on("data", chunk => stderrChunks.push(chunk));
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolvePromise({ exitCode: code, signal, timedOut, stoppedAtMaxTurns });
    });
    child.on("error", err => {
      clearTimeout(timer);
      resolvePromise({ exitCode: -1, error: err.message, timedOut, stoppedAtMaxTurns });
    });
  });

  const wallSec = Number(((Date.now() - t0) / 1000).toFixed(2));
  const stderrHead = Buffer.concat(stderrChunks).toString("utf8").slice(0, 600);

  if (!keepTmp) {
    rmSync(runRoot, { recursive: true, force: true });
    if (isolated) rmSync(isolated.dir, { recursive: true, force: true });
  }

  return {
    sessionPath: resolve(sessionPath),
    atEntry: prefix.targetEntryId,
    targetRole: prefix.targetRole,
    chainLength: prefix.chainLength,
    lineageVerified: prefix.lineageVerified,
    injectionApplied: prefix.injectionApplied,
    model,
    thinking,
    wallSec,
    status: runStatus,
    lastProviderError,
    firstTurn: capturedTurns[0] ?? null,
    turns: capturedTurns,
    stderrHead,
    ...(keepTmp ? { truncatedSessionFile } : {}),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const getFlag = (name, def = undefined) => {
    const idx = args.indexOf(name);
    return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : def;
  };
  const hasFlag = name => args.includes(name);

  const sessionPath = getFlag("--session");
  if (!sessionPath) {
    console.error(
      "Usage: node scripts/eval/prefix-replay-oracle.mjs --session <file.jsonl> [--list] " +
      "[--at-entry <id|idx>] [--replace-tool-result <text|@file>] [--append-tool-result <text|@file>] " +
      "[--prepend-tool-result <text|@file>] [--samples <K>] [--max-turns <N>] [--cwd <dir>] [--copy-cwd] " +
      "[--model <provider/id>] [--thinking <level>] [--out <file.json>]",
    );
    process.exit(2);
  }

  if (hasFlag("--list")) {
    const entries = parseSessionJsonl(readFileSync(resolve(sessionPath), "utf8"));
    console.log(JSON.stringify(listSessionEntries(entries), null, 2));
    process.exit(0);
  }

  const atEntry = getFlag("--at-entry");
  const samples = Math.max(1, Number(getFlag("--samples", "1")));
  const maxTurns = Math.max(1, Number(getFlag("--max-turns", "1")));
  const outPath = getFlag("--out", null);

  const runs = [];
  for (let k = 1; k <= samples; k++) {
    console.error(`[prefix-replay-oracle] Sample ${k}/${samples} atEntry=${atEntry}...`);
    const res = await runSinglePrefixReplay({
      sessionPath,
      atEntry,
      replaceToolResult: getFlag("--replace-tool-result"),
      appendToolResult: getFlag("--append-tool-result"),
      prependToolResult: getFlag("--prepend-tool-result"),
      model: getFlag("--model", process.env.JEITO_EVAL_MODEL ?? ""),
      thinking: getFlag("--thinking", "high"),
      continuePrompt: getFlag("--continue-prompt", "Continue from the latest tool result above and take your next step."),
      cwd: getFlag("--cwd"),
      copyCwd: hasFlag("--copy-cwd"),
      maxTurns,
      isolatedAuth: hasFlag("--isolated-auth"),
      keepTmp: hasFlag("--keep-tmp"),
    });
    runs.push({ sample: k, ...res });
    const callNames = (res.firstTurn?.toolCalls ?? []).map(c => c.name);
    console.error(
      `[prefix-replay-oracle] Sample ${k}/${samples} done in ${res.wallSec}s ` +
      `stop=${res.firstTurn?.stopReason} calls=[${callNames.join(",")}] err=${res.firstTurn?.errorMessage ?? "none"}`,
    );
  }

  const report = {
    timestamp: new Date().toISOString(),
    sessionPath: resolve(sessionPath),
    atEntry,
    samples,
    runs,
  };
  const jsonOut = JSON.stringify(report, null, 2);
  if (outPath) {
    mkdirSync(resolve(outPath, ".."), { recursive: true });
    writeFileSync(outPath, jsonOut);
  }
  console.log(jsonOut);
}
