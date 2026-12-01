#!/usr/bin/env node
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";

const LANES = new Set(["docs", "audit"]);
const AUDIT_NAME = path.join(".pi", "navigation-setup.log.jsonl");

export function parseArgs(argv = process.argv.slice(2)) {
  const args = { path: process.cwd(), lane: "docs", dryRun: false, apply: false, json: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = () => {
      const next = argv[++i];
      if (next === undefined) throw new Error(`${flag} requires a value`);
      return next;
    };
    if (flag === "--path" || flag === "-C") args.path = value();
    else if (flag === "--lane") args.lane = value();
    else if (flag === "--dry-run") args.dryRun = true;
    else if (flag === "--apply") args.apply = true;
    else if (flag === "--json") args.json = true;
    else if (flag === "--help" || flag === "-h") args.help = true;
    else throw new Error(`unknown argument: ${flag}`);
  }
  if (!LANES.has(args.lane)) throw new Error(`retired or unknown cleanup lane ${JSON.stringify(args.lane)}; only docs and audit are supported. Graphify stores and mixed state are never deleted.`);
  if (!args.apply) args.dryRun = true;
  if (args.apply && args.dryRun) throw new Error("choose either --dry-run or --apply, not both");
  return args;
}

export async function cleanNavigation(argv = process.argv.slice(2), options = {}) {
  const args = Array.isArray(argv) ? parseArgs(argv) : argv;
  if (args.help) return { help: true, text: helpText() };
  const root = path.resolve(args.path ?? process.cwd());
  const lane = args.lane ?? "docs";
  if (!LANES.has(lane)) throw new Error(`retired or unknown cleanup lane ${JSON.stringify(lane)}; only docs and audit are supported. Graphify stores and mixed state are never deleted.`);
  const mode = args.apply ? "apply" : "dry-run";
  const candidates = await ownedArtifacts(root, lane);
  const existing = [];
  const missing = [];
  for (const item of candidates) (existsSync(item.path) ? existing : missing).push(item);
  const removed = [];
  const errors = [];

  if (args.apply) {
    for (const item of existing) {
      try {
        await rm(item.path, { recursive: item.kind === "dir", force: true });
        removed.push(item);
      } catch (error) {
        errors.push({ path: display(root, item.path), message: String(error?.message ?? error) });
      }
    }
  }

  const status = errors.length ? "error" : existing.length ? "success" : "warning";
  const summary = mode === "dry-run"
    ? `${existing.length} owned artifact${existing.length === 1 ? "" : "s"} would be removed for lane ${lane}; ${missing.length} expected artifact${missing.length === 1 ? "" : "s"} absent.`
    : `removed ${removed.length}/${existing.length} owned artifact${existing.length === 1 ? "" : "s"} for lane ${lane}.`;
  return {
    status,
    summary,
    next_actions: nextActions({ mode, lane, existing, errors }),
    artifacts: existing.map(item => display(root, item.path)),
    recovery: {
      safe_retry: `npm run nav:clean -- --path ${JSON.stringify(root)} --lane ${lane} --dry-run --json`,
      stop_conditions: ["path is not in the docs/audit allowlist", "path resolves outside target root", "global/shared cache deletion is requested", "dry-run output includes an unexpected path"],
    },
    mode,
    root,
    lane,
    removed: removed.map(item => describe(root, item)),
    planned: existing.map(item => describe(root, item)),
    absent: missing.map(item => describe(root, item)),
    errors,
  };
}

async function ownedArtifacts(root, lane) {
  const items = [];
  const add = (item) => {
    if (!item || !inside(root, item.path)) return;
    const key = `${item.kind}:${item.path}`;
    if (!items.some(existing => `${existing.kind}:${existing.path}` === key)) items.push(item);
  };

  if (lane === "docs") add({ lane: "docs", kind: "dir", path: path.join(root, ".pi", "navigation", "qmd"), reason: "QMD docs index directory is harness-owned" });
  if (lane === "audit") add({ lane: "audit", kind: "file", path: path.join(root, AUDIT_NAME), reason: "navigation setup audit log is harness-owned" });
  return items.sort((a, b) => display(root, a.path).localeCompare(display(root, b.path)));
}
function inside(root, target) {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function display(root, target) {
  return path.relative(root, target).replace(/\\/g, "/") || ".";
}

function describe(root, item) {
  return { lane: item.lane, kind: item.kind, path: display(root, item.path), reason: item.reason };
}

function nextActions({ mode, lane, existing, errors }) {
  if (errors.length) return ["Inspect errors, fix permissions/path ownership, then rerun dry-run before apply."];
  if (mode === "dry-run" && existing.length) return [`Review planned paths, then rerun with --lane ${lane} --apply only if every path is expected.`];
  if (mode === "dry-run") return ["Nothing to remove; choose another lane or inspect .pi-navigation.json/.pi/navigation/state.json/audit records."];
  return ["Run nav:doctor or nav:prepare --dry-run to verify lanes are disabled/missing before relying on prepared intelligence."];
}

function helpText() {
  return `Usage: node scripts/navigation-clean.mjs [--path DIR] [--lane docs|audit] [--dry-run|--apply] [--json]\n\nOnly QMD docs and audit artifacts are eligible. Graphify stores and mixed navigation state, including via --lane all, are preserved.`;
}

function renderText(result) {
  if (result.help) return result.text;
  const lines = [`Navigation clean ${result.mode}: ${result.status}`, result.summary];
  for (const item of result.planned) lines.push(`- ${item.kind} ${item.path} (${item.reason})`);
  if (result.errors.length) for (const error of result.errors) lines.push(`ERROR ${error.path}: ${error.message}`);
  lines.push(`Next: ${result.next_actions.join("; ")}`);
  return lines.join("\n");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = parseArgs();
  if (args.help) console.log(helpText());
  else cleanNavigation(args).then(result => {
    console.log(args.json ? JSON.stringify(result, null, 2) : renderText(result));
    if (result.status === "error") process.exitCode = 2;
  }).catch(error => {
    console.error(`ERROR: ${error?.message ?? error}`);
    process.exitCode = 1;
  });
}
