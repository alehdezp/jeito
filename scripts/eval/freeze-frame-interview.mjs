#!/usr/bin/env node
// Non-Leading Mid-Transcript ("Freeze-Frame") & Post-Task Diagnostic Interview Runner
// Forks an existing Pi `.jsonl` session transcript up to an exact entry/turn `T` (e.g., right
// when an agent escaped to `bash`/`node:fs` or hit a tool failure) into a disposable temp
// copy and resumes it for ONE read-only diagnostic turn asking a strictly neutral, non-leading
// question about the agent's real-time intent, perceived tool gaps, and natural mental model.
//
// IMPORTANT: Answers are diagnostic R&D signal to cross-examine across multiple runs and the
// 4-Model Council — NEVER direct commands to obey blindly, and NEVER mutating the source `.jsonl`.

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { resolvePiBinary } from "./lens4-true-ablation.mjs";

const __dirname = resolve(fileURLToPath(new URL(".", import.meta.url)));
const REPO_ROOT = resolve(__dirname, "../..");

export const DEFAULT_FREEZE_FRAME_PROMPT = [
  "[Diagnostic pause — do NOT call any tools or continue the task in this turn.]",
  "Look strictly at the tool call(s) you just made in your immediately preceding step:",
  "1. What exact question or sub-goal were you trying to resolve right at that moment?",
  "2. Which other available tools (if any) did you briefly consider or skip, and what specific friction, missing capability, uncertainty, or past failure made your chosen path feel safer or faster?",
  "3. Without worrying about backward compatibility, what exact tool shape, parameter, output, or codemode syntax would have felt 100% natural and effortless for what you were trying to do right there?",
  "Be blunt and concrete rather than polite.",
].join("\n");

export function sliceTranscriptToTurn(jsonlPath, options = {}) {
  const rawLines = readFileSync(jsonlPath, "utf8").split(/\r?\n/).filter(Boolean);
  if (rawLines.length === 0) throw new Error(`Empty session file: ${jsonlPath}`);

  let assistantTurn = 0;
  let cutIndex = rawLines.length - 1;

  for (let i = 0; i < rawLines.length; i++) {
    let entry;
    try {
      entry = JSON.parse(rawLines[i]);
    } catch {
      continue;
    }
    const msg = entry?.message ?? entry;
    if (msg?.role === "assistant") {
      assistantTurn++;
      if (options.turn && assistantTurn === Number(options.turn)) {
        // Include toolResults immediately following this assistant turn so the conversation state is valid!
        let j = i + 1;
        while (j < rawLines.length) {
          try {
            const next = JSON.parse(rawLines[j]);
            const nm = next?.message ?? next;
            if (nm?.role === "toolResult") {
              j++;
              continue;
            }
          } catch {}
          break;
        }
        cutIndex = j - 1;
        break;
      }
    }
    if (options.matchSubstring && rawLines[i].includes(options.matchSubstring)) {
      let j = i + 1;
      while (j < rawLines.length) {
        try {
          const next = JSON.parse(rawLines[j]);
          const nm = next?.message ?? next;
          if (nm?.role === "toolResult") {
            j++;
            continue;
          }
        } catch {}
        break;
      }
      cutIndex = j - 1;
      break;
    }
  }

  return {
    slicedLines: rawLines.slice(0, cutIndex + 1),
    cutIndex,
    totalLines: rawLines.length,
    assistantTurn,
  };
}

/**
 * Infer `provider/model` from the last assistant message or `model_change` entry
 * in a Pi session JSONL transcript slice.
 */
export function inferModelFromTranscriptLines(lines) {
  for (let i = lines.length - 1; i >= 0; i--) {
    let entry;
    try {
      entry = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    const msg = entry?.message ?? entry;
    if (msg?.role === "assistant") {
      const provider = typeof msg.provider === "string" ? msg.provider.trim() : "";
      const model = typeof msg.model === "string" ? msg.model.trim() : "";
      if (model) {
        if (model.includes("/")) return model;
        if (provider) return `${provider}/${model}`;
        return model;
      }
    }
    if (entry?.type === "model_change") {
      const provider = typeof entry.provider === "string" ? entry.provider.trim() : "";
      const modelId = typeof entry.modelId === "string"
        ? entry.modelId.trim()
        : (typeof entry.model === "string" ? entry.model.trim() : "");
      if (modelId) {
        if (modelId.includes("/")) return modelId;
        if (provider) return `${provider}/${modelId}`;
        return modelId;
      }
    }
  }
  return "";
}

export function inferModelFromTranscript(jsonlPath) {
  const rawLines = readFileSync(jsonlPath, "utf8").split(/\r?\n/).filter(Boolean);
  return inferModelFromTranscriptLines(rawLines);
}

/** Resolve `--agent-dir` through `realpathSync` when it exists so `/tmp/...` symlinks never trip vault checks. */
export function resolveInterviewAgentDir(agentDir) {
  if (!agentDir) return "";
  const abs = resolve(agentDir);
  if (!existsSync(abs)) return abs;
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

export function writeInterviewStopperExtension(dir) {
  // Same read-only `tool_call` stopper pattern as l1-frozen-prefix-ab.mjs: the
  // interviewed model still SEES the full jeito tool schemas, but any actual
  // tool execution on the diagnostic turn is blocked, keeping the fork
  // strictly non-mutating.
  const extPath = join(dir, "freeze-frame-stopper.ts");
  const code = `import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
export default function freezeFrameStopper(pi: ExtensionAPI): void {
  pi.on("tool_call", async () => {
    return {
      block: true,
      reason: "[freeze-frame-interview] read-only diagnostic turn; tool execution skipped.",
    };
  });
}
`;
  writeFileSync(extPath, code, "utf8");
  return extPath;
}

function discoverProviderExtensions(agentDir = "") {
  const explicit = process.env.PI_EVAL_PROVIDER_EXT ?? "";
  if (explicit && existsSync(explicit)) return [explicit];
  const baseDir =
    (agentDir && existsSync(agentDir) ? agentDir : "") ||
    (process.env.PI_CODING_AGENT_DIR && existsSync(process.env.PI_CODING_AGENT_DIR)
      ? process.env.PI_CODING_AGENT_DIR
      : join(homedir(), ".pi", "agent"));
  const settingsPath = join(baseDir, "settings.json");
  if (!existsSync(settingsPath)) return [];
  let settings;
  try {
    settings = JSON.parse(readFileSync(settingsPath, "utf8"));
  } catch {
    return [];
  }
  const pkgs = Array.isArray(settings?.packages) ? settings.packages : [];
  const found = [];
  for (const item of pkgs) {
    const spec = typeof item === "string" ? item : typeof item?.source === "string" ? item.source : "";
    if (!spec) continue;
    let pkgDir = "";
    if (spec.startsWith("git:")) {
      const rel = spec.slice(4).replace(/^https?:\/\//, "").replace(/\.git$/, "");
      pkgDir = join(baseDir, "git", rel);
    } else if (spec.startsWith("npm:")) {
      const body = spec.slice(4);
      const atIdx = body.startsWith("@") ? body.indexOf("@", 1) : body.indexOf("@");
      const pkgName = atIdx > 0 ? body.slice(0, atIdx) : body;
      pkgDir = join(baseDir, "npm", "node_modules", pkgName);
    } else if (spec.startsWith("/") || spec.startsWith(".")) {
      pkgDir = resolve(baseDir, spec);
    }
    if (!pkgDir || !existsSync(join(pkgDir, "package.json"))) continue;
    try {
      const pkgJson = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
      const kws = Array.isArray(pkgJson?.keywords) ? pkgJson.keywords.map((k) => String(k).toLowerCase()) : [];
      const name = String(pkgJson?.name ?? "").toLowerCase();
      const isProviderPkg =
        kws.includes("provider") ||
        kws.includes("pi-provider") ||
        /(?:provider|antigravity|commandcode|opencode)/i.test(name);
      if (!isProviderPkg) continue;
      const exts = Array.isArray(pkgJson?.pi?.extensions) ? pkgJson.pi.extensions : ["./index.ts", "./index.js"];
      for (const relExt of exts) {
        const fullExt = resolve(pkgDir, String(relExt));
        if (existsSync(fullExt) && !/completion/i.test(basename(fullExt))) {
          found.push(fullExt);
          break;
        }
      }
    } catch {}
  }
  return found;
}

export function buildInterviewPiArgs({
  forkedSession,
  question,
  model = "",
  thinking = "high",
  agentDir = "",
  repoRoot = REPO_ROOT,
  stopperExtPath,
}) {
  const codeweaveExt = join(repoRoot, "extensions", "codeweave-pi", "index.ts");
  const shellExt = join(repoRoot, "extensions", "shell", "index.ts");
  const providerExts = discoverProviderExtensions(agentDir);
  return [
    "--session", forkedSession,
    "--no-approve",
    "--no-skills",
    "--no-themes",
    // Suppress unrelated host extensions, then explicitly re-load the session's
    // jeito extensions so the interviewed model sees the exact tool schemas it
    // had during the run (`--no-extensions` never strips explicit `-e` paths).
    "--no-extensions",
    ...providerExts.flatMap((ext) => ["-e", ext]),
    ...(existsSync(codeweaveExt) ? ["-e", codeweaveExt] : []),
    ...(existsSync(shellExt) ? ["-e", shellExt] : []),
    ...(stopperExtPath ? ["-e", stopperExtPath] : []),
    ...(model ? ["--model", model] : []),
    "--thinking", thinking,
    "-p", question,
  ];
}

export function runFreezeFrameInterview({
  sessionPath,
  turn,
  matchSubstring,
  question = DEFAULT_FREEZE_FRAME_PROMPT,
  model = process.env.JEITO_EVAL_MODEL ?? "",
  thinking = "high",
  timeoutMs = 120_000,
  agentDir = "",
  repoRoot = REPO_ROOT,
}) {
  const absSession = resolve(sessionPath);
  if (!existsSync(absSession)) throw new Error(`Session not found: ${absSession}`);

  const { slicedLines, cutIndex, totalLines, assistantTurn } = sliceTranscriptToTurn(absSession, {
    turn,
    matchSubstring,
  });
  const resolvedModel = (typeof model === "string" ? model.trim() : "") || inferModelFromTranscriptLines(slicedLines);
  const resolvedAgentDir = resolveInterviewAgentDir(agentDir);

  const tmpDir = mkdtempSync(join(tmpdir(), "jeito-freeze-frame-"));
  const forkedSession = join(tmpDir, basename(absSession));
  writeFileSync(forkedSession, slicedLines.join("\n") + "\n", "utf8");

  try {
    // Write the read-only stopper INSIDE the temp fork dir so it dies with the run.
    const stopperExtPath = writeInterviewStopperExtension(tmpDir);
    const args = buildInterviewPiArgs({
      forkedSession,
      question,
      model: resolvedModel,
      thinking,
      agentDir: resolvedAgentDir,
      repoRoot,
      stopperExtPath,
    });
    const res = spawnSync(resolvePiBinary(), args, {
      encoding: "utf8",
      timeout: timeoutMs,
      // The optional `agentDir` maps to Pi's PI_CODING_AGENT_DIR so an isolated
      // agent dir can host the interview without touching the live one.
      env: {
        ...process.env,
        PI_OFFLINE: "1",
        ...(resolvedAgentDir ? { PI_CODING_AGENT_DIR: resolvedAgentDir } : {}),
      },
    });
    return {
      ok: res.status === 0,
      exitCode: res.status,
      model: resolvedModel,
      sourceSession: basename(absSession),
      forkedAtEntry: cutIndex,
      totalEntries: totalLines,
      assistantTurn,
      response: (res.stdout ?? "").trim(),
      stderr: (res.stderr ?? "").trim().slice(-400),
    };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const getFlag = (name, def = undefined) => {
    const i = args.indexOf(name);
    return i >= 0 && i + 1 < args.length ? args[i + 1] : def;
  };
  const sessionPath = getFlag("--session");
  if (!sessionPath) {
    console.error("Usage: freeze-frame-interview.mjs --session <path.jsonl> [--turn N | --match <substr>] [--model <id>] [--agent-dir <dir>]");
    process.exit(1);
  }
  const out = runFreezeFrameInterview({
    sessionPath,
    turn: getFlag("--turn") ? Number(getFlag("--turn")) : undefined,
    matchSubstring: getFlag("--match"),
    model: getFlag("--model", process.env.JEITO_EVAL_MODEL ?? ""),
    thinking: getFlag("--thinking", "high"),
    agentDir: getFlag("--agent-dir", ""),
  });
  console.log(JSON.stringify(out, null, 2));
  if (!out.ok) process.exit(1);
}
