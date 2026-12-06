// Wave D3/S2 — One-Shot Causal Intervention X-Ray (`probe.xray`).
// Non-interactive 1-call runtime state capture & in-frame `do()` causal intervention at `file:line`:
// - Zero workspace disk writes (in-memory Node `--import` registerHooks interception; ephemeral temp files in tmpdir only)
// - Auto-removing 1-hit breakpoint (zero multi-turn stepping)
// - Hard <=5s subprocess timeout with process-group SIGKILL cleanup
// - Secret redaction on all captured locals, stdout, stderr, and return values via redactSecretsValue

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import * as nodeModule from "node:module";
import { tmpdir } from "node:os";
import { delimiter, extname, isAbsolute, join, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import {
  buildVirtualPrivateSymbolModule,
  resolveAliasOrExtensionless,
  resolveExtensionlessFile,
  transpileTsxSource,
} from "./codemode-resilient-loader.ts";
import {
  isDotGitInternalPath,
  isRestrictedReadOnlyContext,
  isSecretWorkspacePath,
  isSensitiveCaptureExpression,
  isSensitiveSystemPath,
  redactSecretsText,
  redactSecretsValue,
  stripAnsiSgr,
} from "./secret-redactor.ts";
import {
  isExecutionTraceXrayCall,
  normalizeXrayCallArgs,
  runExecutionXray,
  type ProbeExecutionXrayOptions,
  type ProbeExecutionXrayResult,
} from "./codemode-xray-trace.ts";
export {
  computeTraceDivergence,
  instrumentFunctionForXray,
  isExecutionTraceXrayCall,
  normalizeXrayCallArgs,
  runExecutionXray,
  type ProbeExecutionXrayOptions,
  type ProbeExecutionXrayResult,
  type XrayBranchEvent,
  type XrayCaseTrace,
  type XrayDivergence,
  type XrayEarlyExit,
  type XrayFsRead,
  type XraySkippedCall,
  type XrayTraceStep,
} from "./codemode-xray-trace.ts";
export interface ProbeXrayOptions {
  file?: string;
  line?: number;
  at?: string;
  runCmd?: string;
  cmd?: string;
  target?: string;
  args?: unknown[];
  cases?: Record<string, unknown[]>;
  compareWith?: unknown[];
  labelA?: string;
  labelB?: string;
  capture?: string[];
  do?: Record<string, unknown> | string;
  cwd?: string;
  timeoutMs?: number;
  env?: Record<string, string>;
  restricted?: boolean;
}

export interface XrayPassResult {
  ok: boolean;
  status: "PASS" | "FAIL";
  hit: boolean;
  exitCode: number | null;
  timedOut: boolean;
  captured: Record<string, unknown>;
  capturedAfter?: Record<string, unknown>;
  applied?: Record<string, boolean | { error: string }>;
  value?: unknown;
  output: string;
  stderr?: string;
  error?: string;
  durationMs: number;
}

export interface ProbeXrayResult {
  ok: boolean;
  file: string;
  line: number;
  mode: "runCmd" | "target";
  hit: boolean;
  captured: Record<string, unknown>;
  baseline: XrayPassResult;
  intervention?: XrayPassResult;
  doApplied?: Record<string, string>;
  flipped: boolean;
  transition: "FAIL -> PASS" | "PASS -> FAIL" | "OUTPUT_CHANGED" | "NO_CHANGE" | "NOT_HIT" | "CAPTURE_ONLY";
  causalProof: string;
  durationMs: number;
  error?: string;
}

const MAX_XRAY_TIMEOUT_MS = 5_000;
const DEFAULT_XRAY_TIMEOUT_MS = 5_000;
const VALID_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const RESILIENT_LOADER_URL = new URL("./codemode-resilient-loader.ts", import.meta.url).href;

function parseAtSpec(at?: string): { file?: string; line?: number } {
  if (typeof at !== "string" || !at.trim()) return {};
  const trimmed = at.trim();
  const match = trimmed.match(/^(.+):(\d+)(?::\d+)?$/);
  if (!match) return { file: trimmed };
  return { file: match[1]!.trim(), line: Number(match[2]) };
}

function parseTargetSpec(spec: string): { file: string; symbol: string } | null {
  const raw = String(spec ?? "").trim();
  const idx = raw.lastIndexOf("::");
  if (idx <= 0 || idx === raw.length - 2) return null;
  return { file: raw.slice(0, idx).trim(), symbol: raw.slice(idx + 2).trim() };
}

function isPathWithinRoot(targetPath: string, rootPath: string): boolean {
  const prefix = rootPath.endsWith(sep) ? rootPath : `${rootPath}${sep}`;
  return targetPath === rootPath || targetPath.startsWith(prefix);
}

function canonicalizeWorkspaceRoot(cwd: string): string {
  const resolved = resolve(cwd);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function resolveTargetFilePath(rawFile: string, cwd: string, restricted = false): string {
  const cwdResolved = resolve(cwd);
  const cwdReal = canonicalizeWorkspaceRoot(cwd);
  if (isSecretWorkspacePath(rawFile) || isDotGitInternalPath(rawFile)) {
    throw new Error(`Refused secret/credential file: ${rawFile}`);
  }
  if (isSensitiveSystemPath(rawFile)) {
    throw new Error(`Refused path outside workspace (sensitive system path): ${rawFile}`);
  }
  const absCandidate = isAbsolute(rawFile) ? resolve(rawFile) : resolve(cwdReal, rawFile);
  const resolved = resolveExtensionlessFile(absCandidate) ?? resolveAliasOrExtensionless(rawFile, cwdReal) ?? absCandidate;
  if (isSecretWorkspacePath(resolved) || isDotGitInternalPath(resolved)) {
    throw new Error(`Refused secret/credential file: ${rawFile}`);
  }
  if (isSensitiveSystemPath(resolved)) {
    throw new Error(`Refused path outside workspace (sensitive system path): ${rawFile}`);
  }
  if (restricted && !isPathWithinRoot(resolved, cwdReal) && !isPathWithinRoot(resolved, cwdResolved)) {
    throw new Error(`Refused path outside workspace: ${rawFile}`);
  }
  if (!existsSync(resolved)) {
    throw new Error(`probe.xray() file not found: ${rawFile}`);
  }
  const realTarget = realpathSync(resolved);
  if (isSecretWorkspacePath(realTarget) || isDotGitInternalPath(realTarget)) {
    throw new Error(`Refused secret/credential file: ${rawFile}`);
  }
  if (isSensitiveSystemPath(realTarget)) {
    throw new Error(`Refused path outside workspace (sensitive system path): ${rawFile}`);
  }
  if (restricted && !isPathWithinRoot(realTarget, cwdReal)) {
    throw new Error(`Refused path outside workspace: ${rawFile}`);
  }
  return realTarget;
}

function redactXrayCapturedRecord(record: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [expr, val] of Object.entries(record)) {
    if (isSensitiveCaptureExpression(expr)) {
      if (val && typeof val === "object" && !Array.isArray(val) && "__xrayError" in (val as Record<string, unknown>)) {
        out[expr] = redactSecretsValue(val);
      } else if (val !== null && val !== undefined) {
        out[expr] = "[REDACTED]";
      } else {
        out[expr] = val;
      }
    } else {
      out[expr] = redactSecretsValue(val);
    }
  }
  return out;
}

function relaxConstDeclarationsForDo(
  source: string,
  filePath: string,
  maxLine: number,
  bareIdents: Set<string>,
): string {
  if (bareIdents.size === 0) return source;
  let sf: ts.SourceFile;
  try {
    sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.ESNext, true);
  } catch {
    return source;
  }

  const edits: Array<{ start: number; end: number }> = [];
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclarationList(node) && (node.flags & ts.NodeFlags.Const) !== 0) {
      const startPos = node.getStart(sf);
      const lineNum = sf.getLineAndCharacterOfPosition(startPos).line + 1;
      if (lineNum <= maxLine) {
        let matches = false;
        for (const decl of node.declarations) {
          if (ts.isIdentifier(decl.name) && bareIdents.has(decl.name.text)) {
            matches = true;
            break;
          }
          if (ts.isObjectBindingPattern(decl.name) || ts.isArrayBindingPattern(decl.name)) {
            const checkBinding = (b: ts.BindingName) => {
              if (ts.isIdentifier(b) && bareIdents.has(b.text)) matches = true;
              else if (ts.isObjectBindingPattern(b) || ts.isArrayBindingPattern(b)) {
                for (const el of b.elements) {
                  if (ts.isBindingElement(el)) checkBinding(el.name);
                }
              }
            };
            checkBinding(decl.name);
          }
        }
        if (matches && source.slice(startPos, startPos + 5) === "const") {
          edits.push({ start: startPos, end: startPos + 5 });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  if (edits.length === 0) return source;
  edits.sort((a, b) => b.start - a.start);
  let out = source;
  for (const e of edits) {
    out = `${out.slice(0, e.start)}let${out.slice(e.end)}`;
  }
  return out;
}

function extractDeclaredIdentsOnLine(lineText: string): string[] {
  const out: string[] = [];
  const declMatch = lineText.match(/^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/);
  if (declMatch && declMatch[1]) out.push(declMatch[1]);
  const destructMatch = lineText.match(/^\s*(?:export\s+)?(?:const|let|var)\s*[{[]\s*([^}\]]+)[}\]]/);
  if (destructMatch && destructMatch[1]) {
    for (const part of destructMatch[1].split(",")) {
      const cleaned = part.split(":")[1] ?? part.split("=")[0] ?? part;
      const ident = cleaned.replace(/^\s*\.\.\./, "").trim().split(/\s+/)[0];
      if (ident && VALID_IDENT_RE.test(ident)) out.push(ident);
    }
  }
  return out;
}

function exprReferencesIdent(expr: string, ident: string): boolean {
  const re = new RegExp(`(?<![A-Za-z0-9_$])${ident.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9_$])`);
  return re.test(expr);
}

function buildOneShotProbeStatement(
  runId: string,
  outFile: string,
  captureExprs: string[],
  doMap: Record<string, string>,
): string {
  const doEntries = Object.entries(doMap);
  const allCaptureExprs = Array.from(new Set([...captureExprs, ...doEntries.map(([k]) => k)]));

  const captureLines = allCaptureExprs.map((expr) => {
    const keyJson = JSON.stringify(expr);
    return `try{__cap[${keyJson}]=__ser((()=>(${expr}))(),0);}catch(__e){__cap[${keyJson}]={__xrayError:__e&&__e.message?__e.message:String(__e)};}`;
  });

  const doLines = doEntries.map(([lhs, rhs]) => {
    const keyJson = JSON.stringify(lhs);
    return `try{(${lhs})=(${rhs});__applied[${keyJson}]=true;}catch(__e){__applied[${keyJson}]={error:__e&&__e.message?__e.message:String(__e)};}`;
  });

  const afterCaptureLines = doEntries.length > 0
    ? allCaptureExprs.map((expr) => {
        const keyJson = JSON.stringify(expr);
        return `try{__capAfter[${keyJson}]=__ser((()=>(${expr}))(),0);}catch(__e){__capAfter[${keyJson}]={__xrayError:__e&&__e.message?__e.message:String(__e)};}`;
      })
    : [];

  return [
    `if(!globalThis.__jeito_xray_hit_${runId}){`,
    `globalThis.__jeito_xray_hit_${runId}=true;`,
    `const __ser=(v,d,__seen)=>{`,
    `if(v===null||v===undefined||typeof v==="boolean")return v;`,
    `if(typeof v==="number")return Object.is(v,-0)?"-0":(Number.isFinite(v)?v:String(v));`,
    `if(typeof v==="bigint")return v.toString()+"n";`,
    `if(typeof v==="string")return v.length>1024?v.slice(0,1024)+"...":v;`,
    `if(typeof v==="function")return "[Function "+(v.name||"anonymous")+"]";`,
    `if(typeof v==="object"){`,
    `const __s=__seen||new WeakSet();`,
    `if(__s.has(v))return "[Circular]";`,
    `if(d>=4)return Array.isArray(v)?"[Array("+v.length+")]":"[Object]";`,
    `__s.add(v);`,
    `if(v instanceof Error)return{name:v.name,message:v.message};`,
    `if(Array.isArray(v))return v.slice(0,32).map(x=>__ser(x,d+1,__s));`,
    `const o={};let n=0;for(const k of Object.keys(v)){if(n++>=32)break;try{o[k]=__ser(v[k],d+1,__s);}catch{o[k]="[Unreadable]";}}return o;`,
    `}`,
    `return String(v);};`,
    `const __cap={};`,
    ...captureLines,
    ...(doEntries.length > 0 ? [`const __applied={};`, ...doLines, `const __capAfter={};`, ...afterCaptureLines] : []),
    `try{process.getBuiltinModule("node:fs").writeFileSync(${JSON.stringify(outFile)},JSON.stringify({hit:true,captured:__cap${doEntries.length > 0 ? ",capturedAfter:__capAfter,applied:__applied" : ""}}),"utf8");}catch{}`,
    `}`,
  ].join("");
}

function collectBindingIdents(binding: ts.BindingName, out: string[]): void {
  if (ts.isIdentifier(binding)) {
    out.push(binding.text);
  } else if (ts.isObjectBindingPattern(binding) || ts.isArrayBindingPattern(binding)) {
    for (const el of binding.elements) {
      if (ts.isBindingElement(el)) collectBindingIdents(el.name, out);
    }
  }
}

function injectProbeAtStatementBoundary(
  relaxed: string,
  filePath: string,
  line: number,
  probeStmt: string,
  allExprs: string[],
): string {
  let sf: ts.SourceFile;
  try {
    sf = ts.createSourceFile(filePath, relaxed, ts.ScriptTarget.ESNext, true);
  } catch {
    const lines = relaxed.split(/\r?\n/);
    const nextLines = lines.slice();
    nextLines.splice(line - 1, 0, probeStmt);
    return nextLines.join("\n");
  }

  const lineStarts = sf.getLineStarts();
  const lineStartPos = lineStarts[line - 1] ?? 0;
  const lineEndPos = line < lineStarts.length ? lineStarts[line]! : relaxed.length;
  const lineSlice = relaxed.slice(lineStartPos, lineEndPos);
  const firstNonWs = lineSlice.search(/\S/);
  const anchorPos = firstNonWs >= 0 ? lineStartPos + firstNonWs : lineStartPos;

  let innermostStmt: ts.Statement | undefined;
  const visit = (node: ts.Node) => {
    if (ts.isStatement(node) && !ts.isEmptyStatement(node)) {
      const start = node.getStart(sf);
      const end = node.getEnd();
      if (anchorPos >= start && anchorPos <= end) {
        innermostStmt = node;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  // If the anchor landed inside a function header (before its body block), inject at the start of the body block
  if (innermostStmt && ts.isFunctionDeclaration(innermostStmt) && innermostStmt.body) {
    const bodyOpenPos = innermostStmt.body.getStart(sf) + 1;
    return `${relaxed.slice(0, bodyOpenPos)}\n${probeStmt}\n${relaxed.slice(bodyOpenPos)}`;
  }

  // If the anchor landed on whitespace/comment inside a Block between statements, snap to the next statement or line start
  if (innermostStmt && ts.isBlock(innermostStmt)) {
    const nextChild = innermostStmt.statements.find((s) => s.getStart(sf) >= anchorPos);
    if (nextChild) {
      const pos = nextChild.getStart(sf);
      return `${relaxed.slice(0, pos)}${probeStmt}\n${relaxed.slice(pos)}`;
    }
    const blockEnd = innermostStmt.getEnd() - 1; // right before closing '}'
    return `${relaxed.slice(0, blockEnd)}\n${probeStmt}\n${relaxed.slice(blockEnd)}`;
  }

  if (innermostStmt) {
    const stmtStart = innermostStmt.getStart(sf);
    const stmtEnd = innermostStmt.getEnd();
    const declaredIdents: string[] = [];
    if (ts.isVariableStatement(innermostStmt)) {
      for (const decl of innermostStmt.declarationList.declarations) {
        collectBindingIdents(decl.name, declaredIdents);
      }
    }
    const injectAfter = declaredIdents.some((ident) => allExprs.some((expr) => exprReferencesIdent(expr, ident)));
    const parent = innermostStmt.parent;
    const needsBraces = Boolean(
      parent
      && !ts.isBlock(parent)
      && !ts.isSourceFile(parent)
      && !ts.isCaseClause(parent)
      && !ts.isDefaultClause(parent)
      && !ts.isModuleBlock(parent)
      && (
        (ts.isIfStatement(parent) && (parent.thenStatement === innermostStmt || parent.elseStatement === innermostStmt))
        || (ts.isIterationStatement(parent, false) && parent.statement === innermostStmt)
        || (ts.isWithStatement(parent) && parent.statement === innermostStmt)
      ),
    );
    if (needsBraces) {
      const stmtText = relaxed.slice(stmtStart, stmtEnd);
      const wrapped = injectAfter ? `{ ${stmtText}\n${probeStmt}\n}` : `{ ${probeStmt}\n${stmtText} }`;
      return `${relaxed.slice(0, stmtStart)}${wrapped}${relaxed.slice(stmtEnd)}`;
    }
    if (injectAfter) {
      return `${relaxed.slice(0, stmtEnd)}\n${probeStmt}\n${relaxed.slice(stmtEnd)}`;
    }
    return `${relaxed.slice(0, stmtStart)}${probeStmt}\n${relaxed.slice(stmtStart)}`;
  }

  // Fallback: top-level blank/comment line outside any statement
  const lines = relaxed.split(/\r?\n/);
  const targetLine = lines[line - 1] ?? "";
  const declaredOnLine = extractDeclaredIdentsOnLine(targetLine);
  const referencesSameLineDecl = declaredOnLine.some((ident) => allExprs.some((expr) => exprReferencesIdent(expr, ident)));
  const nextLines = lines.slice();
  if (referencesSameLineDecl) {
    nextLines.splice(line, 0, probeStmt);
  } else {
    nextLines.splice(line - 1, 0, probeStmt);
  }
  return nextLines.join("\n");
}

export function instrumentSourceAtLine(
  source: string,
  filePath: string,
  line: number,
  captureExprs: string[],
  doMap: Record<string, string>,
  outFile: string,
  exportPrivateSymbol?: string,
): string {
  const bareDoIdents = new Set(Object.keys(doMap).filter((k) => VALID_IDENT_RE.test(k)));
  const relaxed = relaxConstDeclarationsForDo(source, filePath, line, bareDoIdents);
  const lines = relaxed.split(/\r?\n/);
  if (!Number.isInteger(line) || line < 1 || line > lines.length) {
    throw new Error(`probe.xray() line ${line} is out of range for ${filePath} (1..${lines.length})`);
  }

  const runId = randomUUID().replace(/-/g, "").slice(0, 12);
  const probeStmt = buildOneShotProbeStatement(runId, outFile, captureExprs, doMap);
  const allExprs = [...captureExprs, ...Object.keys(doMap)];
  const instrumentedSource = injectProbeAtStatementBoundary(relaxed, filePath, line, probeStmt, allExprs);
  if (exportPrivateSymbol) {
    return buildVirtualPrivateSymbolModule(instrumentedSource, filePath, exportPrivateSymbol);
  }

  const ext = extname(filePath).toLowerCase();
  if (ext === ".ts" || ext === ".mts") {
    const stripFn = (nodeModule as any).stripTypeScriptTypes;
    if (typeof stripFn === "function") {
      try {
        return stripFn(instrumentedSource, { mode: "transform" });
      } catch {
        // Fallback to TypeScript transpiler
      }
    }
    return transpileTsxSource(instrumentedSource, filePath);
  }
  if (ext === ".tsx" || ext === ".jsx") {
    return transpileTsxSource(instrumentedSource, filePath);
  }
  return instrumentedSource;
}

function writeEphemeralHookModule(
  tempDir: string,
  tag: string,
  targetRealPath: string,
  instrumentedCode: string,
): string {
  const codePath = join(tempDir, `xray-code-${tag}.mjs`);
  const hookPath = join(tempDir, `xray-hook-${tag}.mjs`);
  writeFileSync(codePath, instrumentedCode, { encoding: "utf8", mode: 0o600 });
  const hookSource = [
    `import { registerHooks } from "node:module";`,
    `import { readFileSync, realpathSync } from "node:fs";`,
    `import { fileURLToPath } from "node:url";`,
    `const TARGET_REAL = ${JSON.stringify(targetRealPath)};`,
    `const CODE_PATH = ${JSON.stringify(codePath)};`,
    `if (typeof registerHooks === "function") {`,
    `  registerHooks({`,
    `    load(url, context, nextLoad) {`,
    `      if (url && url.startsWith("file:")) {`,
    `        try {`,
    `          const cleanPath = fileURLToPath(url.split(/[?#]/)[0]);`,
    `          let real = cleanPath;`,
    `          try { real = realpathSync(cleanPath); } catch {}`,
    `          if (real === TARGET_REAL) {`,
    `            return { format: "module", source: readFileSync(CODE_PATH, "utf8"), shortCircuit: true };`,
    `          }`,
    `        } catch {}`,
    `      }`,
    `      return nextLoad(url, context);`,
    `    },`,
    `  });`,
    `}`,
  ].join("\n");
  writeFileSync(hookPath, hookSource, { encoding: "utf8", mode: 0o600 });
  return hookPath;
}

async function runSingleXrayPass(opts: {
  mode: "runCmd" | "target";
  runCmd?: string;
  targetAbsPath: string;
  targetSymbol?: string;
  targetArgs?: unknown[];
  hookPath: string;
  outFile: string;
  valueOutFile: string;
  cwd: string;
  timeoutMs: number;
  env?: Record<string, string>;
  tempDir: string;
  tag: string;
  signal?: AbortSignal;
}): Promise<XrayPassResult> {
  const started = performance.now();
  const hookUrl = pathToFileURL(opts.hookPath).href;
  const existingNodeOpts = String(process.env.NODE_OPTIONS ?? "").trim();
  const importFlag = `--import=${hookUrl}`;
  const combinedNodeOpts = existingNodeOpts ? `${existingNodeOpts} ${importFlag}` : importFlag;
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...(opts.env ?? {}),
    NODE_OPTIONS: combinedNodeOpts,
  };

  let command: string;
  let spawnArgs: string[];
  if (opts.mode === "runCmd") {
    if (process.platform === "win32") {
      command = process.env.COMSPEC || "cmd.exe";
      spawnArgs = ["/d", "/s", "/c", String(opts.runCmd ?? "")];
    } else {
      command = "/bin/sh";
      spawnArgs = ["-c", String(opts.runCmd ?? "")];
    }
  } else {
    const runnerPath = join(opts.tempDir, `xray-runner-${opts.tag}.mjs`);
    const runnerSource = [
      `import { writeFileSync } from "node:fs";`,
      `import { pathToFileURL } from "node:url";`,
      `import { installResilientLoader } from ${JSON.stringify(RESILIENT_LOADER_URL)};`,
      `try { installResilientLoader(${JSON.stringify(opts.cwd)}); } catch {}`,
      `// Register xray hook AFTER resilient loader so LIFO chaining intercepts target file first`,
      `await import(${JSON.stringify(hookUrl)} + "?__xray_after_resilient=1");`,
      `const mod = await import(${JSON.stringify(pathToFileURL(opts.targetAbsPath).href)});`,
      `const sym = ${JSON.stringify(opts.targetSymbol ?? "")};`,
      `const fn = Object.prototype.hasOwnProperty.call(mod, "__jeito_probe_target__") ? mod.__jeito_probe_target__ : (Object.prototype.hasOwnProperty.call(mod, sym) ? mod[sym] : mod.default);`,
      `if (typeof fn !== "function") throw new Error("X-ray target '" + sym + "' is not a function");`,
      `const args = ${JSON.stringify(Array.isArray(opts.targetArgs) ? opts.targetArgs : [])};`,
      `const res = await fn(...args);`,
      `writeFileSync(${JSON.stringify(opts.valueOutFile)}, JSON.stringify({ ok: true, value: res === undefined ? null : res }), "utf8");`,
    ].join("\n");
    writeFileSync(runnerPath, runnerSource, { encoding: "utf8", mode: 0o600 });
    command = process.execPath;
    spawnArgs = ["--no-warnings", "--experimental-strip-types", runnerPath];
  }

  const proc = await new Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean; spawnError?: string }>((resolvePromise) => {
    let settled = false;
    let timedOut = false;
    let stdout = "";
    let stderr = "";
    const maxBuf = 512 * 1024;
    let child: ReturnType<typeof spawn>;

    try {
      child = spawn(command, spawnArgs, {
        cwd: opts.cwd,
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });
    } catch (err) {
      resolvePromise({
        exitCode: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        spawnError: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    const killTree = () => {
      try {
        if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {}
    };

    const finish = (code: number | null, spawnError?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      resolvePromise({ exitCode: code, stdout, stderr, timedOut, ...(spawnError ? { spawnError } : {}) });
    };

    const onAbort = () => { timedOut = true; killTree(); finish(null, "probe.xray aborted"); };
    if (opts.signal?.aborted) { onAbort(); return; }
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
      finish(null, `probe.xray timed out after ${opts.timeoutMs}ms`);
    }, opts.timeoutMs);
    timer.unref?.();

    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (stdout.length >= maxBuf) return;
      const s = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      stdout += stdout.length + s.length > maxBuf ? s.slice(0, maxBuf - stdout.length) : s;
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (stderr.length >= maxBuf) return;
      const s = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      stderr += stderr.length + s.length > maxBuf ? s.slice(0, maxBuf - stderr.length) : s;
    });

    child.once("error", (err) => finish(null, err.message));
    child.once("close", (code) => finish(code));
  });

  let hit = false;
  let captured: Record<string, unknown> = {};
  let capturedAfter: Record<string, unknown> | undefined;
  let applied: Record<string, boolean | { error: string }> | undefined;

  if (existsSync(opts.outFile)) {
    try {
      const parsed = JSON.parse(readFileSync(opts.outFile, "utf8"));
      if (parsed && typeof parsed === "object") {
        hit = Boolean(parsed.hit);
        if (parsed.captured && typeof parsed.captured === "object") {
          captured = redactXrayCapturedRecord(parsed.captured);
        }
        if (parsed.capturedAfter && typeof parsed.capturedAfter === "object") {
          capturedAfter = redactXrayCapturedRecord(parsed.capturedAfter);
        }
        if (parsed.applied && typeof parsed.applied === "object") {
          applied = redactSecretsValue(parsed.applied);
        }
      }
    } catch {}
  }

  let value: unknown;
  if (opts.mode === "target" && existsSync(opts.valueOutFile)) {
    try {
      const parsedVal = JSON.parse(readFileSync(opts.valueOutFile, "utf8"));
      if (parsedVal && typeof parsedVal === "object") {
        value = redactSecretsValue(parsedVal.value);
      }
    } catch {}
  }

  const ok = !proc.timedOut && !proc.spawnError && proc.exitCode === 0;
  const cleanOut = redactSecretsText(stripAnsiSgr(proc.stdout).trim());
  const cleanErr = redactSecretsText(stripAnsiSgr(proc.stderr).trim());
  const errMsg = proc.spawnError ? redactSecretsText(stripAnsiSgr(proc.spawnError)) : (!ok ? (cleanErr || cleanOut || `exited with code ${proc.exitCode}`) : undefined);

  return {
    ok,
    status: ok ? "PASS" : "FAIL",
    hit,
    exitCode: proc.exitCode,
    timedOut: proc.timedOut,
    captured,
    ...(capturedAfter ? { capturedAfter } : {}),
    ...(applied ? { applied } : {}),
    ...(value !== undefined ? { value } : {}),
    output: cleanOut,
    ...(cleanErr ? { stderr: cleanErr } : {}),
    ...(errMsg ? { error: errMsg } : {}),
    durationMs: Number((performance.now() - started).toFixed(2)),
  };
}

function buildPythonSiteCustomizeSource(): string {
  return [
    "import ast, ctypes, json, os, sys, threading",
    "",
    "def _jeito_install_xray():",
    "    cfg_path = os.environ.get('JEITO_PY_XRAY_CONFIG')",
    "    if not cfg_path or not os.path.exists(cfg_path):",
    "        return",
    "    try:",
    "        with open(cfg_path, 'r', encoding='utf-8') as f:",
    "            cfg = json.load(f)",
    "    except Exception:",
    "        return",
    "    target_real = os.path.realpath(cfg.get('targetPath', ''))",
    "    req_line = int(cfg.get('line', 0) or 0)",
    "    out_file = cfg.get('outFile', '')",
    "    capture_exprs = list(cfg.get('capture') or [])",
    "    do_map = cfg.get('doMap') or {}",
    "    do_code = cfg.get('doCode') or ''",
    "",
    "    def _snap_line(path, line_no):",
    "        try:",
    "            with open(path, 'r', encoding='utf-8') as f:",
    "                src = f.read()",
    "            tree = ast.parse(src, filename=path)",
    "        except Exception:",
    "            return line_no",
    "        stmt_lines = set()",
    "        spans = []",
    "        for node in ast.walk(tree):",
    "            if isinstance(node, ast.stmt) and hasattr(node, 'lineno'):",
    "                ln = int(node.lineno)",
    "                end_ln = int(getattr(node, 'end_lineno', ln) or ln)",
    "                if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):",
    "                    stmt_lines.add(ln)",
    "                    spans.append((end_ln - ln, ln, end_ln))",
    "        if not stmt_lines:",
    "            return line_no",
    "        if line_no in stmt_lines:",
    "            return line_no",
    "        enclosing = [s for s in spans if s[1] <= line_no <= s[2]]",
    "        if enclosing:",
    "            enclosing.sort(key=lambda s: (s[0], s[1]))",
    "            return enclosing[0][1]",
    "        after = sorted(l for l in stmt_lines if l >= line_no)",
    "        if after and after[0] - line_no <= 12:",
    "            return after[0]",
    "        return min(stmt_lines, key=lambda l: abs(l - line_no))",
    "",
    "    target_line = _snap_line(target_real, req_line)",
    "",
    "    def _safe_ser(v, depth=0, seen=None):",
    "        if seen is None: seen = set()",
    "        if v is None or isinstance(v, (bool, int, float, str)):",
    "            if isinstance(v, float) and (v != v or v == float('inf') or v == float('-inf')):",
    "                return str(v)",
    "            return v",
    "        if depth > 4:",
    "            return repr(v)[:200]",
    "        oid = id(v)",
    "        if oid in seen:",
    "            return '[Circular]'",
    "        seen.add(oid)",
    "        try:",
    "            if isinstance(v, (list, tuple, set, frozenset)):",
    "                return [_safe_ser(x, depth + 1, seen) for x in list(v)[:100]]",
    "            if isinstance(v, dict):",
    "                return {str(k): _safe_ser(val, depth + 1, seen) for k, val in list(v.items())[:100]}",
    "            if hasattr(v, '__dict__'):",
    "                return {str(k): _safe_ser(val, depth + 1, seen) for k, val in list(vars(v).items())[:50]}",
    "            return repr(v)[:240]",
    "        finally:",
    "            seen.discard(oid)",
    "",
    "    def _capture(frame):",
    "        out = {}",
    "        if capture_exprs:",
    "            loc = dict(frame.f_locals)",
    "            for expr in capture_exprs:",
    "                try:",
    "                    out[expr] = _safe_ser(eval(expr, frame.f_globals, loc))",
    "                except Exception as exc:",
    "                    out[expr] = {'__xrayError': str(exc)}",
    "        else:",
    "            for k, v in list(frame.f_locals.items())[:40]:",
    "                if not str(k).startswith('__'):",
    "                    out[str(k)] = _safe_ser(v)",
    "        return out",
    "",
    "    def _write_local(frame, name, value):",
    "        frame.f_locals[name] = value",
    "        if sys.version_info < (3, 13):",
    "            try:",
    "                ctypes.pythonapi.PyFrame_LocalsToFast(ctypes.py_object(frame), ctypes.c_int(0))",
    "            except Exception:",
    "                pass",
    "",
    "    state = {'hit': False}",
    "    real_cache = {}",
    "",
    "    def _matches_file(filename):",
    "        if not filename:",
    "            return False",
    "        cached = real_cache.get(filename)",
    "        if cached is not None:",
    "            return cached",
    "        try:",
    "            res = os.path.realpath(filename) == target_real",
    "        except Exception:",
    "            res = False",
    "        real_cache[filename] = res",
    "        return res",
    "",
    "    def _trace_lines(frame, event, arg):",
    "        if state['hit']:",
    "            return None",
    "        if event == 'line' and frame.f_lineno == target_line:",
    "            state['hit'] = True",
    "            sys.settrace(None)",
    "            try:",
    "                threading.settrace(None)",
    "            except Exception:",
    "                pass",
    "            frame.f_trace = None",
    "            captured = _capture(frame)",
    "            applied = {}",
    "            captured_after = None",
    "            if do_map or do_code:",
    "                if do_map:",
    "                    for lhs, rhs in do_map.items():",
    "                        try:",
    "                            val = eval(rhs, frame.f_globals, dict(frame.f_locals))",
    "                            if isinstance(lhs, str) and lhs.isidentifier():",
    "                                _write_local(frame, lhs, val)",
    "                            else:",
    "                                ns = dict(frame.f_locals)",
    "                                ns['__jeito_do_val__'] = val",
    "                                exec(f'{lhs} = __jeito_do_val__', frame.f_globals, ns)",
    "                            applied[lhs] = True",
    "                        except Exception as exc:",
    "                            applied[lhs] = {'error': str(exc)}",
    "                if do_code:",
    "                    try:",
    "                        before = dict(frame.f_locals)",
    "                        ns = dict(frame.f_locals)",
    "                        exec(do_code, frame.f_globals, ns)",
    "                        for k, v in ns.items():",
    "                            if k not in before or before[k] is not v:",
    "                                _write_local(frame, k, v)",
    "                        applied['__do__'] = True",
    "                    except Exception as exc:",
    "                        applied['__do__'] = {'error': str(exc)}",
    "                captured_after = _capture(frame)",
    "            payload = {'hit': True, 'snappedLine': target_line, 'captured': captured}",
    "            if captured_after is not None:",
    "                payload['capturedAfter'] = captured_after",
    "            if applied:",
    "                payload['applied'] = applied",
    "            try:",
    "                with open(out_file, 'w', encoding='utf-8') as f:",
    "                    json.dump(payload, f)",
    "            except Exception:",
    "                pass",
    "            return None",
    "        return _trace_lines",
    "",
    "    def _trace_calls(frame, event, arg):",
    "        if state['hit']:",
    "            return None",
    "        if event == 'call' and _matches_file(frame.f_code.co_filename):",
    "            return _trace_lines",
    "        return None",
    "",
    "    sys.settrace(_trace_calls)",
    "    try:",
    "        threading.settrace(_trace_calls)",
    "    except Exception:",
    "        pass",
    "",
    "_jeito_install_xray()",
    "",
  ].join("\n");
}

async function runSinglePythonXrayPass(opts: {
  mode: "runCmd" | "target";
  runCmd?: string;
  targetAbsPath: string;
  targetSymbol?: string;
  targetArgs?: unknown[];
  line: number;
  captureExprs: string[];
  doMap: Record<string, string>;
  doCode: string;
  outFile: string;
  valueOutFile: string;
  cwd: string;
  timeoutMs: number;
  env?: Record<string, string>;
  tempDir: string;
  tag: string;
  signal?: AbortSignal;
}): Promise<XrayPassResult & { snappedLine?: number }> {
  const started = performance.now();
  const pySiteDir = join(opts.tempDir, `py-site-${opts.tag}`);
  mkdirSync(pySiteDir, { recursive: true, mode: 0o700 });
  const cfgPath = join(opts.tempDir, `py-cfg-${opts.tag}.json`);
  writeFileSync(
    cfgPath,
    JSON.stringify({
      targetPath: opts.targetAbsPath,
      line: opts.line,
      outFile: opts.outFile,
      capture: opts.captureExprs,
      doMap: opts.doMap,
      doCode: opts.doCode,
    }),
    { encoding: "utf8", mode: 0o600 },
  );
  writeFileSync(join(pySiteDir, "sitecustomize.py"), buildPythonSiteCustomizeSource(), {
    encoding: "utf8",
    mode: 0o600,
  });

  const venvBin = join(opts.cwd, ".venv", "bin");
  const pathParts: string[] = [];
  if (existsSync(venvBin)) pathParts.push(venvBin);
  if (opts.env?.PATH) pathParts.push(opts.env.PATH);
  else if (process.env.PATH) pathParts.push(process.env.PATH);

  const existingPyPath = opts.env?.PYTHONPATH ?? process.env.PYTHONPATH ?? "";
  const combinedPyPath = [pySiteDir, opts.cwd, ...(existingPyPath ? [existingPyPath] : [])].join(delimiter);
  const childEnv: Record<string, string | undefined> = {
    ...process.env,
    ...(opts.env ?? {}),
    PATH: pathParts.join(delimiter),
    PYTHONPATH: combinedPyPath,
    JEITO_PY_XRAY_CONFIG: cfgPath,
  };

  const pyBin = existsSync(join(venvBin, "python"))
    ? join(venvBin, "python")
    : existsSync(join(venvBin, "python3"))
      ? join(venvBin, "python3")
      : "python3";

  let command: string;
  let spawnArgs: string[];
  if (opts.mode === "runCmd") {
    if (process.platform === "win32") {
      command = process.env.COMSPEC || "cmd.exe";
      spawnArgs = ["/d", "/s", "/c", String(opts.runCmd ?? "")];
    } else {
      command = "/bin/sh";
      spawnArgs = ["-c", String(opts.runCmd ?? "")];
    }
  } else {
    const runnerPath = join(opts.tempDir, `py-runner-${opts.tag}.py`);
    const runnerSrc = [
      "import importlib.util, json, sys",
      `spec = importlib.util.spec_from_file_location("_jeito_xray_target", ${JSON.stringify(opts.targetAbsPath)})`,
      "mod = importlib.util.module_from_spec(spec)",
      "spec.loader.exec_module(mod)",
      `fn = getattr(mod, ${JSON.stringify(opts.targetSymbol ?? "")})`,
      `args = json.loads(${JSON.stringify(JSON.stringify(Array.isArray(opts.targetArgs) ? opts.targetArgs : []))})`,
      "res = fn(*args)",
      `with open(${JSON.stringify(opts.valueOutFile)}, "w", encoding="utf-8") as f:`,
      "    json.dump({'ok': True, 'value': res}, f, default=repr)",
      "",
    ].join("\n");
    writeFileSync(runnerPath, runnerSrc, { encoding: "utf8", mode: 0o600 });
    command = pyBin;
    spawnArgs = [runnerPath];
  }

  const proc = await new Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean; spawnError?: string }>((resolvePromise) => {
    let settled = false;
    let timedOut = false;
    let stdout = "";
    let stderr = "";
    const maxBuf = 512 * 1024;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, spawnArgs, {
        cwd: opts.cwd,
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });
    } catch (err) {
      resolvePromise({
        exitCode: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        spawnError: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    const killTree = () => {
      try {
        if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {}
    };
    const finish = (code: number | null, spawnError?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      resolvePromise({ exitCode: code, stdout, stderr, timedOut, ...(spawnError ? { spawnError } : {}) });
    };
    const onAbort = () => { timedOut = true; killTree(); finish(null, "probe.xray aborted"); };
    if (opts.signal?.aborted) { onAbort(); return; }
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
      finish(null, `probe.xray timed out after ${opts.timeoutMs}ms`);
    }, opts.timeoutMs);
    timer.unref?.();
    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (stdout.length >= maxBuf) return;
      const s = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      stdout += stdout.length + s.length > maxBuf ? s.slice(0, maxBuf - stdout.length) : s;
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (stderr.length >= maxBuf) return;
      const s = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      stderr += stderr.length + s.length > maxBuf ? s.slice(0, maxBuf - stderr.length) : s;
    });
    child.once("error", (err) => finish(null, err.message));
    child.once("close", (code) => finish(code));
  });

  let hit = false;
  let snappedLine: number | undefined;
  let captured: Record<string, unknown> = {};
  let capturedAfter: Record<string, unknown> | undefined;
  let applied: Record<string, boolean | { error: string }> | undefined;

  if (existsSync(opts.outFile)) {
    try {
      const parsed = JSON.parse(readFileSync(opts.outFile, "utf8"));
      if (parsed && typeof parsed === "object") {
        hit = Boolean(parsed.hit);
        if (typeof parsed.snappedLine === "number") snappedLine = parsed.snappedLine;
        if (parsed.captured && typeof parsed.captured === "object") {
          captured = redactXrayCapturedRecord(parsed.captured);
        }
        if (parsed.capturedAfter && typeof parsed.capturedAfter === "object") {
          capturedAfter = redactXrayCapturedRecord(parsed.capturedAfter);
        }
        if (parsed.applied && typeof parsed.applied === "object") {
          applied = redactSecretsValue(parsed.applied);
        }
      }
    } catch {}
  }

  let value: unknown;
  if (opts.mode === "target" && existsSync(opts.valueOutFile)) {
    try {
      const parsedVal = JSON.parse(readFileSync(opts.valueOutFile, "utf8"));
      if (parsedVal && typeof parsedVal === "object") {
        value = redactSecretsValue(parsedVal.value);
      }
    } catch {}
  }

  const ok = !proc.timedOut && !proc.spawnError && proc.exitCode === 0;
  const cleanOut = redactSecretsText(stripAnsiSgr(proc.stdout).trim());
  const cleanErr = redactSecretsText(stripAnsiSgr(proc.stderr).trim());
  const errMsg = proc.spawnError ? redactSecretsText(stripAnsiSgr(proc.spawnError)) : (!ok ? (cleanErr || cleanOut || `exited with code ${proc.exitCode}`) : undefined);

  return {
    ok,
    status: ok ? "PASS" : "FAIL",
    hit,
    ...(snappedLine !== undefined ? { snappedLine } : {}),
    exitCode: proc.exitCode,
    timedOut: proc.timedOut,
    captured,
    ...(capturedAfter ? { capturedAfter } : {}),
    ...(applied ? { applied } : {}),
    ...(value !== undefined ? { value } : {}),
    output: cleanOut,
    ...(cleanErr ? { stderr: cleanErr } : {}),
    ...(errMsg ? { error: errMsg } : {}),
    durationMs: Number((performance.now() - started).toFixed(2)),
  };
}

export async function runProbeXray(
  optsOrTarget: ProbeXrayOptions | string | Function,
  argsOrSignal?: unknown[] | Record<string, unknown> | AbortSignal,
  extraOpts?: Partial<ProbeXrayOptions>,
  signalArg?: AbortSignal,
): Promise<ProbeXrayResult | ProbeExecutionXrayResult> {
  let opts: ProbeXrayOptions;
  let signal: AbortSignal | undefined;
  if (typeof optsOrTarget === "string" || typeof optsOrTarget === "function") {
    const isSig = Boolean(argsOrSignal && typeof argsOrSignal === "object" && "aborted" in (argsOrSignal as object));
    signal = isSig ? (argsOrSignal as AbortSignal) : signalArg;
    opts = normalizeXrayCallArgs(
      optsOrTarget,
      isSig ? undefined : argsOrSignal,
      extraOpts,
    ) as ProbeXrayOptions;
  } else {
    opts = (optsOrTarget ?? {}) as ProbeXrayOptions;
    signal = (argsOrSignal && typeof argsOrSignal === "object" && "aborted" in (argsOrSignal as object))
      ? (argsOrSignal as AbortSignal)
      : signalArg;
  }
  if (isExecutionTraceXrayCall(opts as unknown as Record<string, unknown>)) {
    return await runExecutionXray(opts as ProbeExecutionXrayOptions, signal);
  }
  const started = performance.now();
  const cwd = resolve(opts.cwd || process.cwd());
  const timeoutMs = Math.max(250, Math.min(MAX_XRAY_TIMEOUT_MS, Math.floor(Number(opts.timeoutMs) || DEFAULT_XRAY_TIMEOUT_MS)));

  const fromAt = parseAtSpec(opts.at);
  const parsedTarget = opts.target ? parseTargetSpec(opts.target) : null;
  const rawFile = (opts.file ?? fromAt.file ?? parsedTarget?.file ?? "").trim();
  const line = Number(opts.line ?? fromAt.line);
  const runCmd = typeof (opts.runCmd ?? opts.cmd) === "string" ? String(opts.runCmd ?? opts.cmd).trim() : "";
  const mode: "runCmd" | "target" = runCmd ? "runCmd" : "target";

  const makeFailure = (msg: string): ProbeXrayResult => ({
    ok: false,
    file: rawFile,
    line: Number.isFinite(line) ? line : 0,
    mode,
    hit: false,
    captured: {},
    baseline: {
      ok: false,
      status: "FAIL",
      hit: false,
      exitCode: null,
      timedOut: false,
      captured: {},
      output: "",
      error: msg,
      durationMs: 0,
    },
    flipped: false,
    transition: "NOT_HIT",
    causalProof: msg,
    durationMs: Number((performance.now() - started).toFixed(2)),
    error: msg,
  });

  if (!rawFile) return makeFailure("probe.xray() requires `file` (or `at: 'file:line'`)");
  if (!Number.isInteger(line) || line < 1) return makeFailure("probe.xray() requires a positive integer `line` (or `at: 'file:line'`)");
  if (mode === "target" && !parsedTarget) {
    return makeFailure("probe.xray() requires either `runCmd` or `target: 'path.ts::symbol'`");
  }

  let absPath: string;
  try {
    const restricted = isRestrictedReadOnlyContext(opts);
    absPath = resolveTargetFilePath(rawFile, cwd, restricted);
    if (parsedTarget?.file && parsedTarget.file !== rawFile) {
      resolveTargetFilePath(parsedTarget.file, cwd, restricted);
    }
  } catch (err) {
    return makeFailure(err instanceof Error ? err.message : String(err));
  }
  const realTargetPath = absPath;
  const captureExprs = Array.isArray(opts.capture)
    ? opts.capture.map((c) => String(c ?? "").trim()).filter(Boolean)
    : [];
  const doMap: Record<string, string> = {};
  let doCode = "";
  const isPython = extname(absPath).toLowerCase() === ".py";
  const serializeDoValue = (rawVal: unknown): string => {
    if (rawVal && typeof rawVal === "object" && !Array.isArray(rawVal) && typeof (rawVal as { expr?: unknown }).expr === "string") {
      return String((rawVal as { expr: string }).expr).trim();
    }
    if (rawVal === null) return isPython ? "None" : "null";
    if (rawVal === undefined) return isPython ? "None" : "undefined";
    if (typeof rawVal === "boolean") return isPython ? (rawVal ? "True" : "False") : String(rawVal);
    if (typeof rawVal === "number") {
      if (Object.is(rawVal, -0)) return "-0";
      return Number.isFinite(rawVal) ? String(rawVal) : (isPython ? `float(${JSON.stringify(String(rawVal))})` : String(rawVal));
    }
    if (typeof rawVal === "string") {
      return JSON.stringify(rawVal);
    }
    if (Array.isArray(rawVal)) {
      return `[${rawVal.map((item) => serializeDoValue(item)).join(", ")}]`;
    }
    if (typeof rawVal === "object") {
      const pairs = Object.entries(rawVal as Record<string, unknown>).map(
        ([k, v]) => `${JSON.stringify(k)}: ${serializeDoValue(v)}`,
      );
      return `{${pairs.join(", ")}}`;
    }
    try {
      const json = JSON.stringify(rawVal);
      return typeof json === "string" ? json : JSON.stringify(String(rawVal));
    } catch {
      return JSON.stringify(String(rawVal));
    }
  };
  if (typeof opts.do === "string" && opts.do.trim()) {
    doCode = opts.do.trim();
  } else if (opts.do && typeof opts.do === "object" && !Array.isArray(opts.do)) {
    for (const [k, v] of Object.entries(opts.do)) {
      const key = String(k ?? "").trim();
      const val = serializeDoValue(v);
      if (key && val) doMap[key] = val;
    }
  }
  const hasDo = Object.keys(doMap).length > 0 || doCode.length > 0;
  const exportSym = mode === "target" ? parsedTarget?.symbol : undefined;

  const tempDir = mkdtempSync(join(tmpdir(), "jeito-xray-"));
  try {
    const baseOutFile = join(tempDir, "baseline-cap.json");
    const baseValFile = join(tempDir, "baseline-val.json");

    let baseline: XrayPassResult;
    let effectiveLine = line;

    if (isPython) {
      const pyBase = await runSinglePythonXrayPass({
        mode,
        runCmd,
        targetAbsPath: absPath,
        targetSymbol: exportSym,
        targetArgs: opts.args,
        line,
        captureExprs,
        doMap: {},
        doCode: "",
        outFile: baseOutFile,
        valueOutFile: baseValFile,
        cwd,
        timeoutMs,
        env: opts.env,
        tempDir,
        tag: "base",
        signal,
      });
      if (typeof pyBase.snappedLine === "number") effectiveLine = pyBase.snappedLine;
      const { snappedLine: _sl, ...restBase } = pyBase;
      baseline = restBase;
    } else {
      const originalSource = readFileSync(absPath, "utf8");
      // For JS/TS string `do` like "x = 1", parse simple `lhs = rhs` pairs if provided.
      if (doCode && Object.keys(doMap).length === 0) {
        for (const stmt of doCode.split(";")) {
          const eq = stmt.indexOf("=");
          if (eq > 0) {
            const k = stmt.slice(0, eq).trim();
            const v = stmt.slice(eq + 1).trim();
            if (k && v) doMap[k] = v;
          }
        }
      }
      let baseInstrumented: string;
      try {
        baseInstrumented = instrumentSourceAtLine(originalSource, absPath, line, captureExprs, {}, baseOutFile, exportSym);
      } catch (err) {
        return makeFailure(err instanceof Error ? err.message : String(err));
      }
      const baseHookPath = writeEphemeralHookModule(tempDir, "base", realTargetPath, baseInstrumented);
      baseline = await runSingleXrayPass({
        mode,
        runCmd,
        targetAbsPath: absPath,
        targetSymbol: exportSym,
        targetArgs: opts.args,
        hookPath: baseHookPath,
        outFile: baseOutFile,
        valueOutFile: baseValFile,
        cwd,
        timeoutMs,
        env: opts.env,
        tempDir,
        tag: "base",
        signal,
      });
    }

    if (!hasDo) {
      const durationMs = Number((performance.now() - started).toFixed(2));
      return {
        ok: true,
        file: rawFile,
        line: effectiveLine,
        mode,
        hit: baseline.hit,
        captured: baseline.captured,
        baseline,
        flipped: false,
        transition: baseline.hit ? "CAPTURE_ONLY" : "NOT_HIT",
        causalProof: baseline.hit
          ? `Captured ${Object.keys(baseline.captured).length} local(s) at ${rawFile}:${effectiveLine} (baseline ${baseline.status})`
          : `Breakpoint at ${rawFile}:${effectiveLine} was not hit during execution (baseline ${baseline.status})`,
        durationMs,
      };
    }

    // Pass 2: Causal `do()` intervention at file:line
    const intOutFile = join(tempDir, "intervene-cap.json");
    const intValFile = join(tempDir, "intervene-val.json");
    let intervention: XrayPassResult;

    if (isPython) {
      const pyInt = await runSinglePythonXrayPass({
        mode,
        runCmd,
        targetAbsPath: absPath,
        targetSymbol: exportSym,
        targetArgs: opts.args,
        line,
        captureExprs,
        doMap,
        doCode,
        outFile: intOutFile,
        valueOutFile: intValFile,
        cwd,
        timeoutMs,
        env: opts.env,
        tempDir,
        tag: "intervene",
        signal,
      });
      if (typeof pyInt.snappedLine === "number") effectiveLine = pyInt.snappedLine;
      const { snappedLine: _sl, ...restInt } = pyInt;
      intervention = restInt;
    } else {
      const originalSource = readFileSync(absPath, "utf8");
      let intInstrumented: string;
      try {
        intInstrumented = instrumentSourceAtLine(originalSource, absPath, line, captureExprs, doMap, intOutFile, exportSym);
      } catch (err) {
        return makeFailure(err instanceof Error ? err.message : String(err));
      }
      const intHookPath = writeEphemeralHookModule(tempDir, "intervene", realTargetPath, intInstrumented);
      intervention = await runSingleXrayPass({
        mode,
        runCmd,
        targetAbsPath: absPath,
        targetSymbol: exportSym,
        targetArgs: opts.args,
        hookPath: intHookPath,
        outFile: intOutFile,
        valueOutFile: intValFile,
        cwd,
        timeoutMs,
        env: opts.env,
        tempDir,
        tag: "intervene",
        signal,
      });
    }

    const stripTimingJitter = (raw: string): string =>
      String(raw ?? "")
        .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?/g, "<ISO_TS>")
        .replace(/\bduration_ms:?\s+\d+(?:\.\d+)?/gi, "duration_ms <T>")
        .replace(/\(\s*\d+(?:\.\d+)?\s*(?:ms|µs|us|ns|s)\s*\)/gi, "(<T>)")
        .replace(/\b\d+(?:\.\d+)?\s*(?:ms|µs|us|ns)\b/gi, "<T>");

    const applyErrors: string[] = [];
    if (intervention.applied && typeof intervention.applied === "object") {
      for (const [k, v] of Object.entries(intervention.applied)) {
        if (v && typeof v === "object" && "error" in v) {
          applyErrors.push(`${k}: ${String((v as { error: unknown }).error)}`);
        }
      }
    }
    const hasApplyError = applyErrors.length > 0;

    let transition: ProbeXrayResult["transition"] = "NO_CHANGE";
    let flipped = false;
    if (!intervention.hit) {
      transition = "NOT_HIT";
    } else if (hasApplyError) {
      transition = "NO_CHANGE";
      flipped = false;
    } else if (baseline.status !== intervention.status) {
      transition = baseline.status === "FAIL" ? "FAIL -> PASS" : "PASS -> FAIL";
      flipped = true;
    } else if (
      stripTimingJitter(baseline.output) !== stripTimingJitter(intervention.output)
      || JSON.stringify(baseline.value) !== JSON.stringify(intervention.value)
    ) {
      transition = "OUTPUT_CHANGED";
      flipped = true;
    }

    const redactedDoMap = Object.keys(doMap).length > 0
      ? (redactXrayCapturedRecord(doMap) as Record<string, string>)
      : { __do__: redactSecretsText(doCode) };
    const doSummary = Object.keys(doMap).length > 0
      ? Object.entries(redactedDoMap).map(([k, v]) => `${k} = ${v}`).join(", ")
      : redactSecretsText(doCode);
    const causalProof = transition === "NOT_HIT"
      ? `Breakpoint at ${rawFile}:${effectiveLine} was not hit; do(${doSummary}) could not be applied`
      : hasApplyError
        ? `Intervention do(${doSummary}) at ${rawFile}:${effectiveLine} failed to apply (${applyErrors.join("; ")}); flipped=false`
        : flipped
          ? `Causal flip CONFIRMED (${transition}) when applying do(${doSummary}) at ${rawFile}:${effectiveLine}`
          : `No causal flip (${baseline.status} -> ${intervention.status}) after applying do(${doSummary}) at ${rawFile}:${effectiveLine}`;

    return {
      ok: true,
      file: rawFile,
      line: effectiveLine,
      mode,
      hit: baseline.hit || intervention.hit,
      captured: baseline.hit ? baseline.captured : intervention.captured,
      baseline,
      intervention,
      doApplied: redactedDoMap,
      flipped,
      transition,
      causalProof: redactSecretsText(causalProof),
      durationMs: Number((performance.now() - started).toFixed(2)),
    };
  } finally {
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  }
}
