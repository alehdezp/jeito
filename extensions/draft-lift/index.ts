// draft-lift: one captured side request, reviewed before submission.
import { execFile, spawn } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { buildSessionContext, getAgentDir, type ExtensionAPI, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { Editor, type EditorTheme, matchesKey, Key, visibleWidth, wrapTextWithAnsi, truncateToWidth } from "@earendil-works/pi-tui";
import { captureRewrite, hash, MainRequestObserver, RewriteOwner, type Feedback, type Operation, type Usage } from "./operation.ts";
export { buildEnhancementInstruction } from "./instruction.ts";

const execFileAsync = promisify(execFile);
const T3_PROMPT_LINK_MAX_CHARS = 8000;

export type T3DeliveryResult =
  | { ok: true; method: "composer"; url: string }
  | { ok: true; method: "clipboard"; reason: "over-limit" | "missing-target" | "link-failed" }
  | { ok: false; reason: string };

function resolveT3EnvironmentId(env: NodeJS.ProcessEnv = process.env, readFile = readFileSync): string | undefined {
  const candidates: string[] = [];
  if (env.T3_PI_MCP_EXTENSION_PATH) {
    // <t3Home>/caches/pi-t3-mcp-extension.ts -> <t3Home>/userdata/environment-id
    candidates.push(join(dirname(dirname(env.T3_PI_MCP_EXTENSION_PATH)), "userdata", "environment-id"));
  }
  candidates.push(join(homedir(), ".t3", "userdata", "environment-id"));
  for (const path of candidates) {
    try {
      const id = readFile(path, "utf8").trim();
      if (id) return id;
    } catch { /* try next candidate */ }
  }
  return undefined;
}

async function openSystemUrl(url: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  if (platform === "darwin") {
    await execFileAsync("open", ["-g", url], { timeout: 5000 });
    return;
  }
  if (platform === "linux") {
    await execFileAsync("xdg-open", [url], { timeout: 5000 });
    return;
  }
  if (platform === "win32") {
    await execFileAsync("cmd", ["/c", "start", "", url], { timeout: 5000 });
    return;
  }
  throw new Error(`Unsupported platform: ${platform}`);
}

async function writeSystemClipboard(text: string, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  const candidates: Array<[string, string[]]> = platform === "darwin"
    ? [["pbcopy", []]]
    : platform === "linux"
      ? [["wl-copy", []], ["xclip", ["-selection", "clipboard"]], ["xsel", ["--clipboard", "--input"]]]
      : platform === "win32"
        ? [["clip", []]]
        : [];
  for (const [cmd, args] of candidates) {
    const ok = await new Promise<boolean>(resolve => {
      try {
        const child = spawn(cmd, args, { stdio: ["pipe", "ignore", "ignore"] });
        const timer = setTimeout(() => { child.kill(); resolve(false); }, 3000);
        timer.unref?.();
        child.once("error", () => { clearTimeout(timer); resolve(false); });
        child.once("close", code => { clearTimeout(timer); resolve(code === 0); });
        child.stdin.end(text);
      } catch {
        resolve(false);
      }
    });
    if (ok) return true;
  }
  return false;
}

export async function deliverToT3Composer(
  text: string,
  deps: {
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    readFile?: typeof readFileSync;
    openUrl?: (url: string) => Promise<void>;
    copyClipboard?: (text: string) => Promise<boolean>;
  } = {},
): Promise<T3DeliveryResult> {
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const copy = deps.copyClipboard ?? (value => writeSystemClipboard(value, platform));
  const threadId = env.T3CODE_THREAD_ID?.trim();
  const envId = resolveT3EnvironmentId(env, deps.readFile);
  let fallbackReason: "over-limit" | "missing-target" | "link-failed" = "missing-target";

  if (text.length > T3_PROMPT_LINK_MAX_CHARS) {
    fallbackReason = "over-limit";
  } else if (threadId && envId) {
    const url = `t3code://threads/${encodeURIComponent(envId)}/${encodeURIComponent(threadId)}?prompt=${encodeURIComponent(text)}`;
    try {
      await (deps.openUrl ?? (target => openSystemUrl(target, platform)))(url);
      return { ok: true, method: "composer", url };
    } catch {
      fallbackReason = "link-failed";
    }
  }

  if (await copy(text)) return { ok: true, method: "clipboard", reason: fallbackReason };
  return { ok: false, reason: fallbackReason };
}

// ── Theme helpers ──────────────────────────────────────────────────────
// Eleven colors. Gray chrome (borders, legend, scroll arrows, thinking label).
// Green→Violet spectrum: green (cache hit) → teal accent (status) →
// blue (model) → sky (thinking level) → lavender (original) → violet (candidate).
// Gold pastel accent for template tag. Red for cache miss / errors.

function b(t: string, th: Theme) { return th.fg("dim", t); }             // gray — borders, legend, scroll arrows, thinking label
function d(t: string, th: Theme) { return th.fg("dim", t); }             // gray (alias of b; reserved for future divergence)
function tx(t: string, th: Theme) { return th.fg("text", t); }           // default body text

function accent(t: string, th: Theme) { return th.fg("accent", t); }      // teal — "enhancing" status
function blue(t: string, th: Theme) { return th.fg("thinkingLow", t); }   // blue — model name
function sky(t: string, th: Theme) { return th.fg("thinkingMedium", t); }  // sky — thinking level
function lavender(t: string, th: Theme) { return th.fg("thinkingHigh", t); } // lavender — original label
function violet(t: string, th: Theme) { return th.fg("customMessageLabel", t); } // violet — candidate label
function gold(t: string, th: Theme) { return th.fg("mdHeading", t); }     // warm gold — template tag (the pastel accent)
function green(t: string, th: Theme) { return th.fg("success", t); }     // green — cache hit, feedback delivered
function red(t: string, th: Theme) { return th.fg("error", t); }        // red — cache miss, errors
function spaces(n: number) { return " ".repeat(Math.max(0, n)); }
function pa(t: string, w: number) { const v = visibleWidth(t); return v >= w ? t : t + spaces(w - v); }


type FeedbackEntry = { text: string; delivered: boolean };

// Detect shift+enter across terminal protocols.
// Mirrors pi-tui's Editor: Kitty CSI u, modifyOtherKeys, legacy \x1b\r, and \n.
// In terminals without Kitty protocol, shift+enter is indistinguishable from enter.
// Fallback: backslash + Enter inserts a newline (same as Pi's main editor).
function isShiftEnter(data: string): boolean {
  // Kitty protocol CSI u / modifyOtherKeys
  if (matchesKey(data, "shift+enter")) return true;
  // Legacy terminal custom mappings
  if (data === "\x1b\r") return true;       // Kitty map shift+enter send_text \e\r
  if (data === "\x1b[13;2~") return true;    // xterm modifyOtherKeys
  if (data.length > 1 && data.includes("\x1b") && data.includes("\r")) return true;
  // Ghostty / some terminals send \n for shift+enter
  // But only treat \n as shift+enter if it's standalone (not part of a longer sequence)
  if (data === "\n" && data.length === 1) return true;
  return false;
}

export function enhancementOverlay(
  originalDraft: string,
  ctx: ExtensionContext,
  pi: ExtensionAPI,
  owner: RewriteOwner,
  begin: (feedback?: Feedback) => Operation,
): Promise<{ operation?: Operation }> {
  return ctx.ui.custom<{ operation?: Operation }>((tui, theme, _kb, done) => {
    const editorTheme: EditorTheme = {
      borderColor: (text: string) => theme.fg("border", text),
      selectList: {
        selectedPrefix: (text: string) => theme.fg("accent", text),
        selectedText: (text: string) => theme.fg("accent", text),
        description: (text: string) => theme.fg("muted", text),
        scrollInfo: (text: string) => theme.fg("muted", text),
        noMatch: (text: string) => theme.fg("muted", text),
      },
    };
    const feedbackEditor = new Editor(tui as any, editorTheme);
    feedbackEditor.disableSubmit = true;
    feedbackEditor.focused = true;

    let state: "working" | "comparing" | "error" = "working";
    let thinkingText = "";
    let candidate = "";
    let errorMsg = "";
    let disposed = false;
    let lastCandidate = "";
    let operation: Operation | undefined;
    let submittedFeedback: { prev: string; userFeedback: string } | undefined;
    let unsubscribe: (() => void) | undefined;
    let cacheStatus = "";
    const feedbackHistory: FeedbackEntry[] = [];
    let focusMode: "editor" | "scroll" = "editor";

    // Scrolling state
    let scrollOffset = 0;

    function runStream(feedback?: { prev: string; userFeedback: string }) {
      if (disposed) return;
      unsubscribe?.();
      submittedFeedback = feedback;
      state = "working";
      thinkingText = "";
      candidate = "";
      errorMsg = "";
      cacheStatus = "";
      scrollOffset = 0;
      focusMode = "editor";
      feedbackEditor.setText("");
      try {
        operation = begin(feedback ? { previousCandidate: feedback.prev, userFeedback: feedback.userFeedback } : undefined);
        operation.delivery = "review";
        const observed = operation;
        unsubscribe = operation.subscribe(current => {
          if (disposed || operation !== observed) return;
          thinkingText = current.progress.thinking;
          candidate = current.progress.text;
          if (current.outcome?.ok) {
            candidate = lastCandidate = current.outcome.text;
            cacheStatus = current.outcome.usage.cacheRead > 0 ? "cache HIT" : "cache MISS";
            const pending = feedbackHistory.filter(entry => !entry.delivered);
            if (pending.length) {
              const combined = pending.map(entry => entry.text).join("; ");
              pending.forEach(entry => { entry.delivered = true; });
              // Leave this terminal notification before replacing its subscription.
              queueMicrotask(() => { if (!disposed && operation === observed) runStream({ prev: lastCandidate, userFeedback: combined }); });
            } else state = "comparing";
          } else if (current.outcome) {
            candidate = "";
            state = "error";
            errorMsg = current.outcome.reason;
          }
          tui.requestRender();
        });
      } catch (error) {
        state = "error";
        errorMsg = error instanceof Error ? error.message : String(error);
      }
      tui.requestRender();
    }

    function accept() {
      if (state !== "comparing" || !operation?.outcome?.ok) return;
      unsubscribe?.();
      disposed = true;
      done({ operation });
    }

    function cancel() {
      if (disposed) return;
      unsubscribe?.();
      if (operation && owner.owns(operation)) owner.cancel("Cancelled in comparison");
      disposed = true;
      done({});
    }

    runStream();

    return {
      render(width: number): string[] {
        try {
        const w = Math.max(40, width);
        const inner = w - 2;
        const lines: string[] = [];

        const useWide = w >= 70;
        const ow = useWide ? Math.min(38, Math.max(14, Math.floor(inner * 0.30))) : 0;
        const cw = useWide ? inner - ow - 1 : 0;

        // ── Top border (always gray; ADR-025) ──
        lines.push(b("╭" + "─".repeat(inner) + "╮", theme));

        // ── Header ──
        // Stream and input events drive redraws; pending work needs no animation timer.
        const indicator = state === "working" ? "…" : state === "error" ? "⊘" : "●";
        const statusText = state === "working" ? "enhancing" : state === "error" ? "failed" : "enhancement";
        const modelName = operation?.capture.model.name ?? operation?.capture.model.id ?? "?";
        const tl = operation?.capture.reasoning ?? "off";
        const headerStr = ` ${accent(indicator, theme)} ${accent(statusText, theme)}  ${blue(modelName, theme)} ${sky(`· ${tl}`, theme)}`;
        lines.push(b("│", theme) + headerStr + spaces(Math.max(0, inner - visibleWidth(headerStr))) + b("│", theme));

        // ── Column separator + headers ──
        if (useWide) {
          lines.push(b("├" + "─".repeat(ow) + "┬" + "─".repeat(cw) + "┤", theme));
          let rightLabel: string;
          if (state === "working") { rightLabel = "thinking"; }
          else if (state === "error") { rightLabel = "error"; }
          else { rightLabel = "candidate"; }
          // Right label: thinking stays gray, error stays red, candidate uses violet
          const labelColor = rightLabel === "thinking" ? d : rightLabel === "error" ? red : violet;
          let rightHeader = labelColor(` ${rightLabel}`, theme);
          if (cacheStatus) {
            const isHit = /^cache\s+HIT/i.test(cacheStatus);
            // Cache HIT → green (always); cache MISS → red.
            rightHeader += isHit ? green(`  ${cacheStatus}`, theme) : red(`  ${cacheStatus}`, theme);
          }
          // Original label: lavender (in the green→violet spectrum, distinct from violet candidate).
          const leftLabel = focusMode === "scroll" ? lavender(" ◤ original", theme) : lavender(" original", theme);
          lines.push(b("│", theme) + pa(leftLabel, ow) + b("│", theme) + rightHeader + spaces(Math.max(0, cw - visibleWidth(rightHeader))) + b("│", theme));
          lines.push(b("├" + "─".repeat(ow) + "┼" + "─".repeat(cw) + "┤", theme));
        } else {
          lines.push(b("├" + "─".repeat(inner) + "┤", theme));
        }

        // ── Build left column ──
        const leftCol: string[] = [];
        if (useWide) {
          for (const line of wrapTextWithAnsi(originalDraft, ow)) leftCol.push(tx(pa(line, ow), theme));
          for (const fb of feedbackHistory) {
            leftCol.push(spaces(ow));
            const icon = fb.delivered ? "─" : "┄";
            for (const wl of wrapTextWithAnsi(` ${icon} ${fb.text}`, ow)) {
              const padded = pa(wl, ow);
              leftCol.push(fb.delivered
                ? theme.bg("toolSuccessBg", green(padded, theme))
                : theme.bg("toolPendingBg", sky(padded, theme)));
            }
          }
        }

        // ── Build right column ──
        const rightCol: string[] = [];
        if (useWide) {
          if (state === "working") {
            if (thinkingText.trim()) {
              for (const line of thinkingText.split("\n").filter((l) => l.trim()).slice(-10)) {
                for (const wl of wrapTextWithAnsi(line, cw)) rightCol.push(d(pa(wl, cw), theme));
              }
            } else {
              rightCol.push(d(pa(" …", cw), theme));
            }
          } else if (state === "error") {
            rightCol.push(red(pa(errorMsg.slice(0, cw), cw), theme));
          } else {
            for (const line of wrapTextWithAnsi(candidate, cw)) rightCol.push(tx(pa(line, cw), theme));
          }
        }

        // ── Emit content rows with height cap ──
        const maxHeight = Math.floor((tui as any).height * 0.5) || 20;
        const contentRows = Math.max(leftCol.length, rightCol.length, 1);

        if (useWide) {
          const start = contentRows > maxHeight ? scrollOffset : 0;
          const end = Math.min(start + maxHeight, contentRows);
          for (let i = start; i < end; i++) {
            const l = leftCol[i] ?? spaces(ow);
            const r = rightCol[i] ?? spaces(cw);
            lines.push(b("│", theme) + l + b("│", theme) + r + b("│", theme));
          }
          if (contentRows > maxHeight) {
            const indicator = ` ↑↓ j/k scroll  ${start + 1}-${end}/${contentRows} `;
            lines.push(b("│", theme) + d(pa(indicator, inner), theme) + b("│", theme));
          }
        } else {
          lines.push(b("│", theme) + lavender(pa(" original", inner), theme) + b("│", theme));
          lines.push(b("├" + "─".repeat(inner) + "┤", theme));
          for (const line of wrapTextWithAnsi(originalDraft, inner)) lines.push(b("│", theme) + tx(pa(line, inner), theme) + b("│", theme));
          for (const fb of feedbackHistory) {
            lines.push(b("│", theme) + spaces(inner) + b("│", theme));
            const icon = fb.delivered ? "─" : "┄";
            for (const wl of wrapTextWithAnsi(` ${icon} ${fb.text}`, inner)) {
              const padded = pa(wl, inner);
              lines.push(b("│", theme) + (fb.delivered
                ? theme.bg("toolSuccessBg", green(padded, theme))
                : theme.bg("toolPendingBg", sky(padded, theme))) + b("│", theme));
            }
          }
          lines.push(b("├" + "─".repeat(inner) + "┤", theme));
          if (state === "working") {
            lines.push(b("│", theme) + d(pa(" thinking", inner), theme) + b("│", theme));
            lines.push(b("├" + "─".repeat(inner) + "┤", theme));
            if (thinkingText.trim()) {
              for (const line of thinkingText.split("\n").filter((l) => l.trim()).slice(-4)) {
                for (const wl of wrapTextWithAnsi(line, inner)) lines.push(b("│", theme) + d(pa(wl, inner), theme) + b("│", theme));
              }
            } else {
              lines.push(b("│", theme) + d(pa(" …", inner), theme) + b("│", theme));
            }
          } else if (state === "error") {
            lines.push(b("│", theme) + red(pa(errorMsg.slice(0, inner), inner), theme) + b("│", theme));
          } else {
            lines.push(b("│", theme) + violet(pa(" candidate", inner), theme) + b("│", theme));
            lines.push(b("├" + "─".repeat(inner) + "┤", theme));
            for (const line of wrapTextWithAnsi(candidate, inner)) lines.push(b("│", theme) + tx(pa(line, inner), theme) + b("│", theme));
          }
        }

        // ── Input separator ──
        if (useWide) {
          lines.push(b("├" + "─".repeat(ow) + "┴" + "─".repeat(cw) + "┤", theme));
        } else {
          lines.push(b("├" + "─".repeat(inner) + "┤", theme));
        }

        // ── Editor rows — cursor-following window ──
        // Find which rendered line has the cursor, center the view around it
        const editorLines = feedbackEditor.render(Math.max(10, inner - 2));
        const maxEditorRows = 3;
        let cursorIdx = editorLines.findIndex((l) => l.includes("\x1b_pi:c\x07"));
        if (cursorIdx === -1) cursorIdx = 0;
        let showFrom = Math.max(0, cursorIdx - Math.floor(maxEditorRows / 2));
        showFrom = Math.min(showFrom, Math.max(0, editorLines.length - maxEditorRows));
        const visibleEdLines = editorLines.slice(showFrom, showFrom + maxEditorRows);
        for (let i = 0; i < visibleEdLines.length; i++) {
          const el = visibleEdLines[i];
          const elVis = visibleWidth(el);
          const prompt = (i === 0 && showFrom === 0) ? "› " : "  ";
          const promptColor = focusMode === "scroll" ? d : accent;
          lines.push(b("│", theme) + promptColor(prompt, theme) + el + spaces(Math.max(0, inner - 2 - elVis)) + b("│", theme));
        }
        while (visibleEdLines.length < 1) {
          const promptColor = focusMode === "scroll" ? d : accent;
          lines.push(b("│", theme) + promptColor("› ", theme) + spaces(inner - 2) + b("│", theme));
          visibleEdLines.push(""); // pad
        }

        // ── Help row ──
        lines.push(b("├" + "─".repeat(inner) + "┤", theme));
        const editorText = feedbackEditor.getText().trim();
        const inputEmpty = editorText.length === 0;
        let help: string;
        if (focusMode === "scroll") {
          help = " j/k ↑↓ scroll  [Esc] back to input ";
        } else if (state === "working") {
          help = inputEmpty
            ? " type to steer  [⇧+↵] newline  [↑] scroll  [Esc] cancel "
            : " [Enter] queue  [⇧+↵] newline  [Esc] cancel ";
        } else if (state === "error") {
          help = " [Enter] retry  [Esc] close ";
        } else {
          help = inputEmpty
            ? " [Enter] accept  [⇧+↵] newline  [↑] scroll  [Esc] cancel "
            : " [Enter] refine  [⇧+↵] newline  [Esc] cancel ";
        }
        lines.push(b("│", theme) + d(help, theme) + spaces(Math.max(0, inner - visibleWidth(help))) + b("│", theme));

        // ── Bottom border (always gray; ADR-025) ──
        lines.push(b("╰" + "─".repeat(inner) + "╯", theme));
        // Defensive clamp: a sub-component (editor, autocomplete) can emit a
        // line wider than `width`, which crashes TUI.doRender. Truncate every
        // line to the real terminal width before returning.
        return lines.map((l) => truncateToWidth(l, width));
        } catch (renderErr) {
          // Never let a render error crash Pi
          return [b("╭" + "─".repeat(Math.max(0, width - 2)) + "╮", theme),
                  red("│ render error: " + String(renderErr).slice(0, Math.max(0, width - 20)), theme),
                  b("╰" + "─".repeat(Math.max(0, width - 2)) + "╯", theme)].map((l) => truncateToWidth(l, width));
        }
      },

      handleInput(data: string): void {
        if (disposed) return;

        // ── Scroll mode: j/k/arrows scroll content, Esc returns to editor ──
        if (focusMode === "scroll") {
          if (matchesKey(data, Key.escape)) {
            focusMode = "editor";
            tui.requestRender();
            return;
          }
          if (matchesKey(data, Key.up) || data === "k") {
            scrollOffset = Math.max(0, scrollOffset - 3);
            tui.requestRender();
            return;
          }
          if (matchesKey(data, Key.down) || data === "j") {
            scrollOffset += 3;
            tui.requestRender();
            return;
          }
          if (matchesKey(data, Key.enter)) {
            // Enter in scroll mode = accept if comparing
            if (state === "comparing") {
              accept();
            }
            return;
          }
          // Any other key returns to editor mode
          focusMode = "editor";
          // Fall through to editor handling below
        }

        // ── Editor mode ──
        // Esc cancels the overlay
        if (matchesKey(data, Key.escape)) { cancel(); return; }

        // Arrow Up on the first line of editor → enter scroll mode
        // (only in comparing state when there's content to scroll)
        if (state === "comparing" && matchesKey(data, Key.up)) {
          const text = feedbackEditor.getText();
          // If editor is empty or cursor is on first line, switch to scroll
          // The Editor handles Up for multi-line navigation internally;
          // we only intercept when it would be a no-op (single line or empty)
          if (!text.includes("\n")) {
            focusMode = "scroll";
            scrollOffset = 0;
            tui.requestRender();
            return;
          }
        }

        // Plain Enter: intercept for submit/queue/accept.
        if (matchesKey(data, Key.enter) && !isShiftEnter(data) && !matchesKey(data, "alt+enter")) {
          const text = feedbackEditor.getText().trim();
          // Backslash+Enter: terminal fallback for newline
          const rawText = feedbackEditor.getText();
          if (rawText.endsWith("\\")) {
            feedbackEditor.setText(rawText.slice(0, -1) + "\n");
            tui.requestRender();
            return;
          }
          if (state === "working") {
            if (text) {
              feedbackHistory.push({ text, delivered: false });
              feedbackEditor.setText("");
              tui.requestRender();
            }
            return;
          }
          if (state === "error") {
            runStream(text && lastCandidate ? { prev: lastCandidate, userFeedback: text } : submittedFeedback);
          } else if (text && (candidate || lastCandidate)) {
            feedbackHistory.push({ text, delivered: false });
            feedbackEditor.setText("");
            runStream({ prev: candidate || lastCandidate, userFeedback: text });
            feedbackHistory.forEach((f) => { f.delivered = true; });
          } else {
            accept();
          }
          return;
        }

        // Everything else flows to the Editor
        feedbackEditor.handleInput(data);
        tui.requestRender();
      },

      dispose() { unsubscribe?.(); if (!disposed && operation && owner.owns(operation)) owner.cancel("Comparison closed"); disposed = true; },
    };
  });
}


const CACHE_BACKLOG_PATH = join(getAgentDir(), "draft-lift", "backlog.jsonl");
const TEMPLATE_DIR = join(getAgentDir(), "draft-lift", "templates");

function extractTemplate(text: string): { guidelines: string | null; draft: string } {
  const match = text.match(/^\*(\w[\w-]*)\s+([\s\S]*)/);
  if (!match) return { guidelines: null, draft: text };
  const [, name, rest] = match;
  try {
    const content = readFileSync(join(TEMPLATE_DIR, `${name}.md`), "utf8").trim();
    return { guidelines: content, draft: rest.trim() };
  } catch {
    return { guidelines: null, draft: text };
  }
}

function listTemplates(): { name: string; description: string }[] {
  try {
    return readdirSync(TEMPLATE_DIR)
      .filter((f) => f.endsWith(".md"))
      .map((f) => {
        const name = f.slice(0, -3);
        try {
          const content = readFileSync(join(TEMPLATE_DIR, f), "utf8");
          const firstLine = content.split("\n").find((l) => l.trim()) ?? "";
          return { name, description: firstLine.trim().slice(0, 60) };
        } catch {
          return { name, description: "" };
        }
      });
  } catch {
    return [];
  }
}


function formatUsage(usage: Usage): string {
  return `Cache ${usage.cacheRead > 0 ? "HIT" : "MISS"}: ${usage.cacheRead.toLocaleString()} read, ${usage.input.toLocaleString()} fresh; ${usage.output.toLocaleString()} output tokens`;
}

async function logOperation(operation: Operation): Promise<void> {
  const { capture, outcome } = operation;
  try {
    await mkdir(dirname(CACHE_BACKLOG_PATH), { recursive: true, mode: 0o700 });
    await appendFile(CACHE_BACKLOG_PATH, JSON.stringify({
      ts: new Date().toISOString(), event: "result", attemptId: operation.id,
      sessionIdHash: hash(capture.sessionId), contextSource: capture.contextSource,
      requestHash: capture.key, draftHash: hash(capture.draft), draftChars: capture.draft.length,
      messages: capture.messages.length, tools: capture.tools.length,
      model: { provider: capture.model.provider, id: capture.model.id },
      outcome: outcome?.ok ? "success" : outcome?.category,
      usage: outcome?.ok ? outcome.usage : undefined,
    }) + "\n", { mode: 0o600 });
  } catch { /* Diagnostic failure cannot fail a rewrite. No source text or raw provider errors are persisted. */ }
}

export default function (pi: ExtensionAPI): void {
  const owner = new RewriteOwner();
  const mainObserver = new MainRequestObserver();
  let revert: { sessionId: string; original: string; replacement: string } | undefined;
  let reviewOpen = false;
  let directIndicator: Operation | undefined;
  const recorded = new WeakSet<Operation>();
  function begin(text: string, ctx: ExtensionContext, delivery: "direct" | "review", feedback?: Feedback): Operation {
    const { draft, guidelines } = extractTemplate(text);
    const operation = owner.start(captureRewrite(ctx, pi, draft, guidelines, feedback, mainObserver.snapshot(ctx)), delivery);
    if (!recorded.has(operation)) {
      recorded.add(operation);
      void operation.result.then(() => logOperation(operation));
    }
    return operation;
  }

  function clearIndicator(ctx: ExtensionContext, operation?: Operation) {
    if (!directIndicator || (operation && directIndicator !== operation)) return;
    ctx.ui.setStatus("draft-lift", undefined);
    ctx.ui.setWidget("draft-lift", undefined);
    directIndicator = undefined;
  }

  function apply(ctx: ExtensionContext, operation: Operation): boolean {
    if (!owner.owns(operation) || !operation.outcome?.ok || operation.handled) return false;
    const { capture } = operation;
    if (ctx.sessionManager.getSessionId() !== capture.sessionId) {
      ctx.ui.notify("Session changed; this candidate cannot replace the current editor.", "warning");
      return false;
    }
    const current = ctx.ui.getEditorText();
    revert = { sessionId: capture.sessionId, original: current, replacement: operation.outcome.text };
    operation.handled = true;
    ctx.ui.setEditorText(operation.outcome.text);
    return true;
  }

  async function runDirect(text: string, ctx: ExtensionContext): Promise<void> {
    if (!text.trim()) { ctx.ui.notify("Editor empty", "warning"); return; }
    let operation: Operation;
    try { operation = begin(text, ctx, "direct"); }
    catch (error) { ctx.ui.notify(error instanceof Error ? error.message : String(error), "error"); return; }
    if (directIndicator === operation) return;
    directIndicator = operation;
    ctx.ui.setStatus("draft-lift", ctx.ui.theme.fg("accent", "✦ Prompt sidequesting…"));
    ctx.ui.setWidget("draft-lift", [ctx.ui.theme.fg("accent", "✦ Prompt sidequesting…")], { placement: "belowEditor" });
    try {
      const outcome = await operation.result;
      if (!owner.owns(operation) || operation.delivery !== "direct") return;
      if (outcome.ok) {
        if (apply(ctx, operation)) ctx.ui.notify(`Enhanced. ${formatUsage(outcome.usage)}. Editor updated.`, "info");
      } else ctx.ui.notify(`Enhancement failed: ${outcome.reason}. Invoke again to retry.`, "warning");
    } finally { clearIndicator(ctx, operation); }
  }

  async function runRpcDirect(initialText: string, ctx: ExtensionContext): Promise<void> {
    const draftText = initialText.trim();
    if (!draftText) {
      ctx.ui.notify("Provide draft text: /prompt-sidequest <your prompt>", "warning");
      return;
    }
    let operation: Operation;
    try { operation = begin(draftText, ctx, "direct"); }
    catch (error) { ctx.ui.notify(error instanceof Error ? error.message : String(error), "error"); return; }
    if (directIndicator === operation) return;
    directIndicator = operation;
    ctx.ui.setStatus("draft-lift", "✦ Prompt sidequesting…");
    ctx.ui.notify("✦ Enhancing prompt…", "info");
    try {
      const outcome = await operation.result;
      if (!owner.owns(operation)) return;
      if (!outcome.ok) {
        ctx.ui.notify(`Enhancement failed: ${outcome.reason}. Invoke again to retry.`, "warning");
        return;
      }
      if (ctx.sessionManager.getSessionId() !== operation.capture.sessionId) {
        ctx.ui.notify("Session changed; enhanced prompt was discarded.", "warning");
        return;
      }
      operation.handled = true;
      const usageSummary = formatUsage(outcome.usage);
      if (process.env.T3CODE_THREAD_ID?.trim()) {
        const delivered = await deliverToT3Composer(outcome.text);
        if (delivered.ok && delivered.method === "composer") {
          ctx.ui.notify(`Enhanced. ${usageSummary}. Placed in composer.`, "info");
          return;
        }
        if (delivered.ok && delivered.method === "clipboard") {
          const detail = delivered.reason === "over-limit"
            ? `${outcome.text.length.toLocaleString()} chars exceeds T3's ${T3_PROMPT_LINK_MAX_CHARS.toLocaleString()}-char link limit`
            : "could not push directly to T3 composer";
          ctx.ui.notify(`Enhanced. ${usageSummary}. Copied to clipboard (${detail}) — paste with Cmd+V.`, "info");
          return;
        }
        ctx.ui.notify(`Enhanced (${usageSummary}):\n\n${outcome.text}`, "info");
        return;
      }
      ctx.ui.setEditorText(outcome.text);
      ctx.ui.notify(`Enhanced. ${usageSummary}. Editor updated.`, "info");
    } finally { clearIndicator(ctx, operation); }
  }

  pi.on("before_provider_headers", (event, ctx) => { mainObserver.observeHeaders(ctx, event.headers); });
  pi.on("before_provider_request", (event, ctx) => { mainObserver.observePayload(ctx, event.payload); });

  pi.on("session_start", (_event, ctx) => {
    owner.reset("Session changed");
    mainObserver.clear();
    clearIndicator(ctx);
    revert = undefined;
    if (ctx.mode !== "tui") return;
    const trigger = /^\s*\*([a-z0-9-]*)$/;
    ctx.ui.addAutocompleteProvider(current => {
      // Preserve methods defined on the provider's prototype and their receiver.
      const delegated = new Proxy(current, { get(target, key) { const value = Reflect.get(target, key, target); return typeof value === "function" ? value.bind(target) : value; } });
      return Object.assign(Object.create(delegated), {
        triggerCharacters: [...new Set([...(current.triggerCharacters ?? []), "*"])],
        async getSuggestions(lines: string[], cursorLine: number, cursorCol: number, options: any) {
          const query = (lines[cursorLine] ?? "").slice(0, cursorCol).match(trigger)?.[1];
          if (query === undefined) return current.getSuggestions(lines, cursorLine, cursorCol, options);
          const items = listTemplates().filter(template => template.name.startsWith(query)).map(template => ({ value: `*${template.name}`, label: `*${template.name}`, description: template.description || undefined }));
          return items.length ? { prefix: `*${query}`, items } : current.getSuggestions(lines, cursorLine, cursorCol, options);
        },
      });
    });
  });
  pi.on("session_shutdown", (_event, ctx) => { owner.reset("Session closed"); mainObserver.clear(); clearIndicator(ctx); revert = undefined; });
  pi.on("model_select", () => { owner.cancel("Model changed; invoke again with the selected model"); mainObserver.clear(); });

  pi.registerCommand("prompt-sidequest", {
    description: "Sidequest from current context to improve editor prompt draft",
    handler: async (args, ctx) => {
      if (!ctx.hasUI) return;
      const command = args?.trim();
      if (command === "log" || command === "backlog") { ctx.ui.notify(`draft-lift backlog: ${CACHE_BACKLOG_PATH}`, "info"); return; }
      if (command === "diag") {
        const messages = buildSessionContext(ctx.sessionManager.getEntries(), ctx.sessionManager.getLeafId()).messages ?? [];
        ctx.ui.notify(`${messages.length} resolved session messages before optional Tooltap projection. Backlog: ${CACHE_BACKLOG_PATH}`, "info");
        return;
      }
      const input = command && command !== "cache-diag" ? args : ctx.ui.getEditorText();
      if (ctx.mode !== "tui") {
        await runRpcDirect(input, ctx);
        return;
      }
      await runDirect(input, ctx);
    },
  });
  pi.registerShortcut("ctrl+shift+e", {
    description: "Enhance with streaming, steering, and comparison",
    handler: async ctx => {
      if (!ctx.hasUI || reviewOpen) return;
      const text = ctx.ui.getEditorText();
      if (!text.trim()) { ctx.ui.notify("Editor empty", "warning"); return; }
      reviewOpen = true;
      try {
        const result = await enhancementOverlay(text, ctx, pi, owner, feedback => begin(text, ctx, "review", feedback));
        if (result.operation && apply(ctx, result.operation)) ctx.ui.notify("Enhanced.", "info");
      } finally { reviewOpen = false; }
    },
  });
  // Ctrl+E remains available for terminal end-of-line navigation.
  for (const key of ["ctrl+alt+e", "ctrl+shift+q"] as const) pi.registerShortcut(key, {
    description: "Prompt sidequest",
    handler: async ctx => { if (ctx.hasUI) await runDirect(ctx.ui.getEditorText(), ctx); },
  });
  pi.registerShortcut("ctrl+shift+z", {
    description: "Revert",
    handler: async ctx => {
      if (!revert) { ctx.ui.notify("Nothing to revert", "warning"); return; }
      if (ctx.sessionManager.getSessionId() !== revert.sessionId || ctx.ui.getEditorText() !== revert.replacement) {
        ctx.ui.notify("Editor changed after the rewrite; revert left it untouched.", "warning");
        return;
      }
      ctx.ui.setEditorText(revert.original);
      revert = undefined;
    },
  });
}
