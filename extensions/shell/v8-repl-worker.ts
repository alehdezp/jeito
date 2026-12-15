// Detached per-session Node 24 V8 `replMode: true` worker.
// Runs inside an unprivileged Node 24 subprocess (with `--permission` + read-only lockdown when `readOnly: true`).
// Provides:
//   1. 1:1 line/column-exact `prepareReplCode(code, filename)` (raw literals, static imports -> __import, export strip, TS strip, trailing return unwrap)
//   2. C++ V8 synchronous `while(true){}` preemption via `Runtime.evaluate({ timeout })` preserving heap & `DatabaseSync`
//   3. Parallel call isolation (`activeMainEvals > 0` -> prototype-shadowed `vm.createContext` reading `lexicalMirror`)
//   4. Fast in-process `reset()` (fresh `vm.Context`, same OS process) + RSS telemetry (512 MB soft warning)
import { AsyncLocalStorage } from "node:async_hooks";
import { execFileSync } from "node:child_process";
import nodeAssertLoose from "node:assert";
import nodeAssert from "node:assert/strict";
import * as nodeCrypto from "node:crypto";
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import * as inspector from "node:inspector/promises";
import { createRequire, isBuiltin, registerHooks, SourceMap, stripTypeScriptTypes } from "node:module";
import * as nodeOs from "node:os";
import { homedir, tmpdir } from "node:os";
import * as nodePath from "node:path";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { relative, sep } from "node:path";
import * as nodeUrl from "node:url";
import { fileURLToPath, pathToFileURL } from "node:url";
import { inspect } from "node:util";
import { isArrayBuffer, isDataView, isDate, isMap, isNativeError, isRegExp, isSet, isTypedArray } from "node:util/types";
import * as vm from "node:vm";
import type * as TsType from "typescript";
import { transpileCodemodeRawLiterals } from "./codemode-raw-literals.ts";
import { installResilientLoader, resilientLoadHook, resilientResolveHook, resolveAliasOrExtensionless } from "./codemode-resilient-loader.ts";
import { createEgoSpaceClient, createEgoTabClient } from "./codemode-ego.ts";
import { discoverWorkspaceLibs } from "./codemode-ws-libs.ts";
import { isSecretWorkspacePath, isSensitiveKeyName, redactSecretsText, redactSecretsValue } from "./secret-redactor.ts";
import { createSh } from "./sh-template.ts";
import {
  getLazyJsonc,
  getLazyYaml,
  isConfigCstDocument,
  type ConfigCstSaveOptions,
} from "./v8-config-cst.ts";
import { V8FramesBridge } from "./v8-frames-bridge.ts";
import {
  getLazyDecimal,
  getLazyFastCheck,
  runProbeDisagree,
  runProbeFuzz,
  runVerifyPerturb,
} from "./v8-fuzz-and-perturb.ts";
import { restoreActiveProsecuteMutations, restoreJourneyGlobalFetch, runVerifyJourney, runVerifyProsecute } from "./v8-prosecute-and-journey.ts";
import {
  createPatchFactory,
  getPatchOverlayEntry,
  isLiveV8Patch,
  resolveVirtualPatchPath,
  type LiveV8Patch,
  type PatchRuntimeDeps,
} from "./v8-patch-object.ts";
import { runGlobalSql } from "./v8-sql-engine.ts";
import { runTrace, runTraceDiff, type TraceResult } from "./v8-trace-engine.ts";
import {
  buildTypeErrorShapeWitness,
  createStandaloneHtmlHandle,
  decorateCollectionResult,
  decorateRawOutputResult,
  decorateToolResult,
  extractPathArrayInput,
  extractPathInput,
  shape,
} from "./v8-tool-decorators.ts";

const DEFAULT_SOFT_MEMORY_LIMIT_MB = 512;
const V8_HEAP_SNAPSHOT_FILENAME = "v8-heap-snapshot.json";
const V8_HEAP_SNAPSHOT_MAX_ITEM_BYTES = 256 * 1024;
const V8_HEAP_SNAPSHOT_MAX_TOTAL_BYTES = 1024 * 1024;
const V8_HEAP_SNAPSHOT_MAX_FILE_BYTES = 2 * 1024 * 1024;
const SENSITIVE_HEAP_BINDING_NAME_RE = /(?:secret|token|password|passwd|api_?key|private_?key|credential|cookie|bearer|auth_?key)/i;
const RESOLVE_EXTS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json"];
const REGEX_AFTER_KEYWORDS = new Set([
  "return", "throw", "case", "delete", "void", "typeof", "yield", "await",
  "in", "instanceof", "of", "new", "else", "do", "export", "default",
]);
const CONTROL_PAREN_KEYWORDS = new Set(["if", "while", "for", "with"]);

const READONLY_ALLOWED_BUILTIN_BASES = [
  "path", "path/posix", "path/win32",
  "url", "util", "util/types",
  "assert", "assert/strict",
  "buffer", "crypto", "events",
  "stream", "stream/promises", "stream/web", "stream/consumers",
  "string_decoder", "querystring",
  "timers", "timers/promises",
  "zlib", "os",
  "async_hooks", "diagnostics_channel", "perf_hooks", "punycode",
] as const;

const READONLY_ALLOWED_BUILTINS = new Set<string>([
  ...READONLY_ALLOWED_BUILTIN_BASES,
  ...READONLY_ALLOWED_BUILTIN_BASES.map((m) => `node:${m}`),
]);

function isBuiltinSpecifier(specifier: string): boolean {
  const base = specifier.split(/[?#]/, 1)[0]!;
  return base.startsWith("node:") || base === "sqlite" || isBuiltin(base) || isBuiltin(specifier);
}

const FS_PATH_FIRST_ARG_METHODS = new Set([
  "readFile", "readFileSync", "open", "openSync", "openAsBlob",
  "stat", "statSync", "lstat", "lstatSync", "statfs", "statfsSync",
  "realpath", "realpathSync", "access", "accessSync", "exists", "existsSync",
  "createReadStream", "createWriteStream",
  "readdir", "readdirSync", "opendir", "opendirSync", "readlink", "readlinkSync",
  "writeFile", "writeFileSync", "appendFile", "appendFileSync",
  "unlink", "unlinkSync", "rm", "rmSync", "rmdir", "rmdirSync",
  "mkdir", "mkdirSync", "mkdtemp", "mkdtempSync", "mkdtempDisposableSync",
  "chmod", "chmodSync", "lchmod", "lchmodSync",
  "chown", "chownSync", "lchown", "lchownSync",
  "truncate", "truncateSync",
  "utimes", "utimesSync", "lutimes", "lutimesSync",
  "watch", "watchFile", "unwatchFile",
]);

const FS_PATH_TWO_ARG_METHODS = new Set([
  "copyFile", "copyFileSync", "rename", "renameSync", "link", "linkSync", "symlink", "symlinkSync", "cp", "cpSync",
]);

const FS_GLOB_METHODS = new Set(["glob", "globSync"]);
const FS_STREAM_CTORS = new Set(["ReadStream", "FileReadStream", "WriteStream", "FileWriteStream"]);
const FS_SAFE_FD_AND_TYPE_EXPORTS = new Set([
  "close", "closeSync", "fstat", "fstatSync", "fsync", "fsyncSync", "fdatasync", "fdatasyncSync",
  "read", "readSync", "readv", "readvSync", "write", "writeSync", "writev", "writevSync",
  "fchmod", "fchmodSync", "fchown", "fchownSync", "ftruncate", "ftruncateSync", "futimes", "futimesSync",
  "Stats", "Dirent", "Dir",
]);

const FS_READONLY_BLOCKED_METHODS = new Set([
  "writeFile", "writeFileSync", "appendFile", "appendFileSync",
  "unlink", "unlinkSync", "rm", "rmSync", "rmdir", "rmdirSync",
  "mkdir", "mkdirSync", "mkdtemp", "mkdtempSync", "mkdtempDisposableSync",
  "chmod", "chmodSync", "lchmod", "lchmodSync",
  "chown", "chownSync", "lchown", "lchownSync",
  "truncate", "truncateSync",
  "utimes", "utimesSync", "lutimes", "lutimesSync",
  "createWriteStream", "WriteStream", "FileWriteStream",
  "copyFile", "copyFileSync", "rename", "renameSync", "link", "linkSync", "symlink", "symlinkSync", "cp", "cpSync",
  "write", "writeSync", "writev", "writevSync",
  "fchmod", "fchmodSync", "fchown", "fchownSync", "ftruncate", "ftruncateSync", "futimes", "futimesSync",
]);

function isWriteOpenFlags(flags: unknown): boolean {
  if (flags === undefined || flags === null) return false;
  if (typeof flags === "string") return /[wa+x]/i.test(flags);
  if (typeof flags === "number") {
    const c = REAL_FS.constants;
    const writeMask = (c.O_WRONLY || 0) | (c.O_RDWR || 0) | (c.O_CREAT || 0) | (c.O_TRUNC || 0) | (c.O_APPEND || 0);
    return (flags & writeMask) !== 0;
  }
  return false;
}

// Capture genuine fs functions at bootstrap BEFORE any hooks or sandboxing
const REAL_FS = { ...fs };
const REAL_FS_PROMISES = { ...fsPromises };

function isIdentStart(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36 || c >= 0x80;
}

function isIdentPart(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95 || c === 36 || c >= 0x80;
}

function countNewlines(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\r") {
      n++;
      if (text[i + 1] === "\n") i++;
    } else if (ch === "\n") {
      n++;
    }
  }
  return n;
}

function spacesPreservingNewlines(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "\n" || ch === "\r") out += ch;
    else out += " ";
  }
  return out;
}

function padNewlines(replacement: string, originalText: string): string {
  const want = countNewlines(originalText);
  const have = countNewlines(replacement);
  if (have >= want) return replacement;
  return replacement + "\n".repeat(want - have);
}

interface ScanToken {
  kind: "ident" | "string" | "punct" | "template" | "other";
  text: string;
  start: number;
  end: number;
  depth: number;
  braceDepth: number;
  fnDepth: number;
}

type BraceKind = "block" | "fn" | "class" | "object";
type ParenKind = "control" | "fn_params" | "normal";

const OBJECT_OPEN_KEYWORDS = new Set([
  "return", "throw", "yield", "await", "export", "default",
  "in", "of", "instanceof", "typeof", "void", "delete", "new",
]);
const CONTROL_HEADER_KEYWORDS = new Set(["if", "while", "for", "with", "switch", "catch"]);

function isFunctionParamsOpen(tokens: readonly ScanToken[]): boolean {
  const last = tokens[tokens.length - 1];
  if (!last) return false;
  const prev = tokens[tokens.length - 2];
  const prev2 = tokens[tokens.length - 3];
  // `function(` or `function*(`
  if (last.kind === "ident" && last.text === "function" && prev?.text !== ".") return true;
  if (last.text === "*" && prev?.kind === "ident" && prev.text === "function" && prev2?.text !== ".") return true;
  // `function name(` or `function* name(`
  if (last.kind === "ident") {
    if (prev?.kind === "ident" && prev.text === "function" && prev2?.text !== ".") return true;
    if (prev?.text === "*" && prev2?.kind === "ident" && prev2.text === "function" && tokens[tokens.length - 4]?.text !== ".") {
      return true;
    }
  }
  return false;
}

function isControlParenOpen(tokens: readonly ScanToken[], container: BraceKind | undefined): boolean {
  if (container === "class" || container === "object") return false;
  const last = tokens[tokens.length - 1];
  if (!last || last.kind !== "ident") return false;
  const prev = tokens[tokens.length - 2];
  if (prev?.text === ".") return false;
  if (CONTROL_HEADER_KEYWORDS.has(last.text)) return true;
  // `for await (`
  if (last.text === "await" && prev?.kind === "ident" && prev.text === "for" && tokens[tokens.length - 3]?.text !== ".") {
    return true;
  }
  return false;
}

function isObjectLiteralBraceOpen(
  tokens: readonly ScanToken[],
  container: BraceKind | undefined,
  prevWasTernaryColon: boolean,
): boolean {
  const prev = tokens[tokens.length - 1];
  if (!prev) return false;
  if (prev.kind === "ident") {
    return OBJECT_OPEN_KEYWORDS.has(prev.text);
  }
  if (prev.kind !== "punct") return false;
  if (prev.text === ":") {
    return container === "object" || prevWasTernaryColon;
  }
  if (prev.text === ";" || prev.text === "{" || prev.text === "}" || prev.text === ")" || prev.text === "]" || prev.text === "=>") {
    return false;
  }
  // Postfix `++` / `--` (emitted as single tokens) followed by `{` is a statement block, not an object literal
  if (prev.text === "++" || prev.text === "--") {
    return false;
  }
  return true;
}

/** Lightweight JS/TS lexer tracking comments, strings, templates, regexes, and brace/function depth. */
function scanTokens(code: string): ScanToken[] {
  const tokens: ScanToken[] = [];
  const len = code.length;
  let i = 0;
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let fnDepth = 0;
  let ternaryDepth = 0;
  const templateStack: number[] = [];
  const braceStack: BraceKind[] = [];
  const parenStack: ParenKind[] = [];
  const classWaitingStack: Array<{ brace: number; paren: number; bracket: number }> = [];
  let prevKind: "start" | "expr_punct" | "close" | "control_close" | "dot" | "ident" | "kw_expr" | "kw_ctrl" | "val" = "start";
  let lastClosedParenKind: ParenKind = "normal";
  let prevWasTernaryColon = false;

  const canRegex = () =>
    prevKind === "start" || prevKind === "expr_punct" || prevKind === "control_close" || prevKind === "kw_expr" || prevKind === "kw_ctrl";

  while (i < len) {
    const ch = code[i]!;
    const next = code[i + 1];

    // Whitespace
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i++;
      continue;
    }

    // Line comment
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < len && code[i] !== "\n") i++;
      continue;
    }

    // Block comment
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < len && !(code[i] === "*" && code[i + 1] === "/")) i++;
      i += 2;
      continue;
    }

    // String literal
    if (ch === "'" || ch === '"') {
      const start = i;
      const q = ch;
      i++;
      while (i < len && code[i] !== q) {
        if (code[i] === "\\") i += 2;
        else i++;
      }
      if (i < len) i++;
      tokens.push({
        kind: "string",
        text: code.slice(start, i),
        start,
        end: i,
        depth: braceDepth + parenDepth + bracketDepth,
        braceDepth,
        fnDepth,
      });
      prevKind = "val";
      prevWasTernaryColon = false;
      continue;
    }

    // Template literal
    if (ch === "`") {
      const start = i;
      i++;
      while (i < len) {
        if (code[i] === "\\") {
          i += 2;
          continue;
        }
        if (code[i] === "`") {
          i++;
          break;
        }
        if (code[i] === "$" && code[i + 1] === "{") {
          i += 2;
          templateStack.push(braceDepth);
          braceDepth++;
          break;
        }
        i++;
      }
      tokens.push({
        kind: "template",
        text: code.slice(start, i),
        start,
        end: i,
        depth: braceDepth + parenDepth + bracketDepth,
        braceDepth,
        fnDepth,
      });
      prevKind = code[i - 1] === "{" ? "expr_punct" : "val";
      prevWasTernaryColon = false;
      continue;
    }

    // Template resume on `}`
    if (ch === "}" && templateStack.length > 0 && braceDepth - 1 === templateStack[templateStack.length - 1]) {
      const start = i;
      braceDepth--;
      templateStack.pop();
      i++;
      while (i < len) {
        if (code[i] === "\\") {
          i += 2;
          continue;
        }
        if (code[i] === "`") {
          i++;
          break;
        }
        if (code[i] === "$" && code[i + 1] === "{") {
          i += 2;
          templateStack.push(braceDepth);
          braceDepth++;
          break;
        }
        i++;
      }
      tokens.push({
        kind: "template",
        text: code.slice(start, i),
        start,
        end: i,
        depth: braceDepth + parenDepth + bracketDepth,
        braceDepth,
        fnDepth,
      });
      prevKind = code[i - 1] === "{" ? "expr_punct" : "val";
      prevWasTernaryColon = false;
      continue;
    }

    // Regex literal
    if (ch === "/" && next !== "/" && next !== "*" && canRegex()) {
      const start = i;
      i++;
      let inClass = false;
      while (i < len) {
        const c = code[i]!;
        if (c === "\\") {
          i += 2;
          continue;
        }
        if (c === "[") inClass = true;
        else if (c === "]") inClass = false;
        else if (c === "/" && !inClass) {
          i++;
          while (i < len && /[a-z]/i.test(code[i]!)) i++;
          break;
        } else if (c === "\n") {
          break;
        }
        i++;
      }
      tokens.push({
        kind: "other",
        text: code.slice(start, i),
        start,
        end: i,
        depth: braceDepth + parenDepth + bracketDepth,
        braceDepth,
        fnDepth,
      });
      prevKind = "val";
      prevWasTernaryColon = false;
      continue;
    }

    // Identifier / keyword
    if (isIdentStart(ch)) {
      const start = i;
      i++;
      while (i < len && isIdentPart(code[i]!)) i++;
      const word = code.slice(start, i);
      const prevIsDot = prevKind === "dot";
      tokens.push({
        kind: "ident",
        text: word,
        start,
        end: i,
        depth: braceDepth + parenDepth + bracketDepth,
        braceDepth,
        fnDepth,
      });
      if (!prevIsDot && word === "class") {
        classWaitingStack.push({ brace: braceDepth, paren: parenDepth, bracket: bracketDepth });
      }
      if (prevIsDot) prevKind = "ident";
      else if (CONTROL_PAREN_KEYWORDS.has(word)) prevKind = "kw_ctrl";
      else if (REGEX_AFTER_KEYWORDS.has(word)) prevKind = "kw_expr";
      else if (word === "true" || word === "false" || word === "null" || word === "this" || word === "super") prevKind = "val";
      else prevKind = "ident";
      prevWasTernaryColon = false;
      continue;
    }

    // Numbers
    if (ch >= "0" && ch <= "9") {
      const start = i;
      i++;
      while (i < len && /[0-9A-Za-z_.]/.test(code[i]!)) i++;
      tokens.push({
        kind: "other",
        text: code.slice(start, i),
        start,
        end: i,
        depth: braceDepth + parenDepth + bracketDepth,
        braceDepth,
        fnDepth,
      });
      prevKind = "val";
      prevWasTernaryColon = false;
      continue;
    }

    // Arrow token `=>`
    if (ch === "=" && next === ">") {
      const start = i;
      i += 2;
      tokens.push({
        kind: "punct",
        text: "=>",
        start,
        end: i,
        depth: braceDepth + parenDepth + bracketDepth,
        braceDepth,
        fnDepth,
      });
      prevKind = "expr_punct";
      prevWasTernaryColon = false;
      continue;
    }

    // Increment / decrement tokens `++` and `--`
    if ((ch === "+" && next === "+") || (ch === "-" && next === "-")) {
      const start = i;
      const isPostfix: boolean = prevKind === "ident" || prevKind === "val" || prevKind === "close";
      i += 2;
      tokens.push({
        kind: "punct",
        text: ch + next,
        start,
        end: i,
        depth: braceDepth + parenDepth + bracketDepth,
        braceDepth,
        fnDepth,
      });
      prevKind = isPostfix ? "val" : "expr_punct";
      prevWasTernaryColon = false;
      continue;
    }

    // Punctuation
    const start = i;
    const depthBefore = braceDepth + parenDepth + bracketDepth;
    const braceBefore = braceDepth;
    const fnDepthBefore = fnDepth;
    const currentContainer = braceStack[braceStack.length - 1];
    if (ch === "{") {
      const prevTok = tokens[tokens.length - 1];
      let bKind: BraceKind;
      const waitingClass = classWaitingStack[classWaitingStack.length - 1];
      if (prevTok?.text === "=>") {
        bKind = "fn";
      } else if (prevTok?.text === ")" && lastClosedParenKind === "fn_params") {
        bKind = "fn";
      } else if (prevTok?.text === ")" && (currentContainer === "class" || currentContainer === "object")) {
        bKind = "fn";
      } else if (
        waitingClass &&
        waitingClass.brace === braceDepth &&
        waitingClass.paren === parenDepth &&
        waitingClass.bracket === bracketDepth
      ) {
        classWaitingStack.pop();
        bKind = "class";
      } else if (prevKind !== "val" && isObjectLiteralBraceOpen(tokens, currentContainer, prevWasTernaryColon)) {
        bKind = "object";
      } else {
        bKind = "block";
      }
      braceStack.push(bKind);
      if (bKind === "fn") fnDepth++;
      braceDepth++;
      prevKind = "expr_punct";
      prevWasTernaryColon = false;
    } else if (ch === "}") {
      const popped = braceStack.pop();
      if (popped === "fn") fnDepth = Math.max(0, fnDepth - 1);
      braceDepth = Math.max(0, braceDepth - 1);
      prevKind = "close";
      prevWasTernaryColon = false;
    } else if (ch === "(") {
      let pKind: ParenKind = "normal";
      if (isFunctionParamsOpen(tokens)) pKind = "fn_params";
      else if (isControlParenOpen(tokens, currentContainer)) pKind = "control";
      parenStack.push(pKind);
      parenDepth++;
      prevKind = "expr_punct";
      prevWasTernaryColon = false;
    } else if (ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      lastClosedParenKind = parenStack.pop() ?? "normal";
      prevKind = lastClosedParenKind === "control" ? "control_close" : "close";
      prevWasTernaryColon = false;
    } else if (ch === "[") {
      bracketDepth++;
      prevKind = "expr_punct";
      prevWasTernaryColon = false;
    } else if (ch === "]") {
      bracketDepth = Math.max(0, bracketDepth - 1);
      prevKind = "close";
      prevWasTernaryColon = false;
    } else if (ch === ".") {
      prevKind = "dot";
      prevWasTernaryColon = false;
    } else if (ch === "?" && next !== "." && next !== "?" && code[i - 1] !== "?") {
      ternaryDepth++;
      prevKind = "expr_punct";
      prevWasTernaryColon = false;
    } else if (ch === ":") {
      if (ternaryDepth > 0 && currentContainer !== "object") {
        ternaryDepth--;
        prevWasTernaryColon = true;
      } else {
        prevWasTernaryColon = false;
      }
      prevKind = "expr_punct";
    } else if (ch === "!" && next !== "=") {
      const isPostfix: boolean = prevKind === "ident" || prevKind === "val" || prevKind === "close";
      prevKind = isPostfix ? "val" : "expr_punct";
      prevWasTernaryColon = false;
    } else {
      prevKind = "expr_punct";
      prevWasTernaryColon = false;
    }
    i++;
    tokens.push({
      kind: "punct",
      text: ch,
      start,
      end: i,
      depth: ch === "}" || ch === ")" || ch === "]" ? braceDepth + parenDepth + bracketDepth : depthBefore,
      braceDepth: ch === "}" ? braceDepth : braceBefore,
      fnDepth: ch === "}" ? fnDepth : fnDepthBefore,
    });
  }

  return tokens;
}

function stripCommentsFromClause(text: string): string {
  return text.replace(
    /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g,
    (m) => (m[0] === "/" ? " " : m),
  );
}

function parseNamedSpecifiers(inner: string): { bindings: string[]; allTypeOnly: boolean } {
  const cleaned = stripCommentsFromClause(inner);
  const parts = cleaned.split(",").map((s) => s.trim()).filter(Boolean);
  const bindings: string[] = [];
  let sawAny = false;
  for (const part of parts) {
    sawAny = true;
    if (/^type\s+(?!as\b)/.test(part)) continue;
    const asMatch = /^([A-Za-z_$][\w$]*|default)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(part);
    if (asMatch) {
      bindings.push(`${asMatch[1]}: ${asMatch[2]}`);
    } else if (/^[A-Za-z_$][\w$]*$/.test(part)) {
      bindings.push(part);
    }
  }
  return { bindings, allTypeOnly: sawAny && bindings.length === 0 };
}

function rewriteSingleImportClause(clause: string, specLiteral: string): string | null {
  const trimmed = stripCommentsFromClause(clause).trim();
  if (!trimmed) {
    return `await __import(${specLiteral});`;
  }
  // `import type ...`
  if (/^type(?:\s+\{|\s+\*|\s+[A-Za-z_$])/.test(trimmed)) {
    return "";
  }
  // `import * as ns`
  const nsOnly = /^\*\s+as\s+([A-Za-z_$][\w$]*)$/.exec(trimmed);
  if (nsOnly) {
    return `var ${nsOnly[1]} = await __import(${specLiteral});`;
  }
  // `import { ... }`
  const namedOnly = /^\{([\s\S]*)\}$/.exec(trimmed);
  if (namedOnly) {
    const { bindings, allTypeOnly } = parseNamedSpecifiers(namedOnly[1]!);
    if (allTypeOnly || bindings.length === 0) return "";
    return `var { ${bindings.join(", ")} } = await __import(${specLiteral});`;
  }
  // `import def, * as ns`
  const defAndNs = /^([A-Za-z_$][\w$]*)\s*,\s*\*\s+as\s+([A-Za-z_$][\w$]*)$/.exec(trimmed);
  if (defAndNs) {
    return `var ${defAndNs[2]} = await __import(${specLiteral}), ${defAndNs[1]} = (${defAndNs[2]} && "default" in ${defAndNs[2]} ? ${defAndNs[2]}.default : ${defAndNs[2]});`;
  }
  // `import def, { ... }`
  const defAndNamed = /^([A-Za-z_$][\w$]*)\s*,\s*\{([\s\S]*)\}$/.exec(trimmed);
  if (defAndNamed) {
    const { bindings } = parseNamedSpecifiers(defAndNamed[2]!);
    const all = [`default: ${defAndNamed[1]}`, ...bindings];
    return `var { ${all.join(", ")} } = await __import(${specLiteral});`;
  }
  // `import def`
  if (/^[A-Za-z_$][\w$]*$/.test(trimmed)) {
    return `var { default: ${trimmed} } = await __import(${specLiteral});`;
  }
  return null;
}

interface TextEdit {
  start: number;
  end: number;
  replacement: string;
}

function applyEdits(code: string, edits: TextEdit[]): string {
  if (edits.length === 0) return code;
  // Sort zero-length insertions before replacements at the same `start` offset so prefixes never get skipped.
  const sorted = [...edits].sort((a, b) => (a.start - b.start) || (a.end - b.end));
  let out = "";
  let cursor = 0;
  for (const e of sorted) {
    if (e.start < cursor) continue;
    out += code.slice(cursor, e.start) + e.replacement;
    cursor = e.end;
  }
  out += code.slice(cursor);
  return out;
}

const VALID_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function resolveTsScriptKind(ts: typeof TsType, filename: string): TsType.ScriptKind {
  if (/\.tsx$/i.test(filename)) return ts.ScriptKind.TSX;
  if (/\.jsx$/i.test(filename)) return ts.ScriptKind.JSX;
  if (/\.[cm]?js$/i.test(filename)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function collectBindingPatternNamesAst(ts: typeof TsType, name: TsType.BindingName, out: Set<string>): void {
  if (ts.isIdentifier(name)) {
    if (name.text && !name.text.startsWith("__jeito_")) out.add(name.text);
    return;
  }
  if (ts.isObjectBindingPattern(name)) {
    for (const el of name.elements) {
      collectBindingPatternNamesAst(ts, el.name, out);
    }
    return;
  }
  if (ts.isArrayBindingPattern(name)) {
    for (const el of name.elements) {
      if (ts.isBindingElement(el)) {
        collectBindingPatternNamesAst(ts, el.name, out);
      }
    }
  }
}

function hasDeclareModifierAst(ts: typeof TsType, node: TsType.Node): boolean {
  const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
  return Boolean(mods?.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword));
}

/** AST-exact extraction of 100% of top-level bound identifier names (imports, multi-line destructuring, vars, functions, classes, enums, export default). */
function extractTopLevelBoundNamesAst(code: string, filename = "cell.ts"): Set<string> {
  const out = new Set<string>();
  const ts = getTypeScriptSync();
  if (!ts) return out;
  const sf = ts.createSourceFile(filename, code, ts.ScriptTarget.ESNext, true, resolveTsScriptKind(ts, filename));
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt)) {
      const ic = stmt.importClause;
      if (!ic || ic.isTypeOnly) continue;
      if (ic.name && ic.name.text && !ic.name.text.startsWith("__jeito_")) {
        out.add(ic.name.text);
      }
      const nb = ic.namedBindings;
      if (nb) {
        if (ts.isNamespaceImport(nb)) {
          if (nb.name.text && !nb.name.text.startsWith("__jeito_")) out.add(nb.name.text);
        } else if (ts.isNamedImports(nb)) {
          for (const el of nb.elements) {
            if (el.isTypeOnly) continue;
            if (el.name.text && !el.name.text.startsWith("__jeito_")) out.add(el.name.text);
          }
        }
      }
      continue;
    }
    if (ts.isVariableStatement(stmt)) {
      if (hasDeclareModifierAst(ts, stmt)) continue;
      for (const decl of stmt.declarationList.declarations) {
        collectBindingPatternNamesAst(ts, decl.name, out);
      }
      continue;
    }
    if (ts.isFunctionDeclaration(stmt)) {
      if (hasDeclareModifierAst(ts, stmt) || !stmt.body) continue;
      if (stmt.name?.text && !stmt.name.text.startsWith("__jeito_")) out.add(stmt.name.text);
      continue;
    }
    if (ts.isClassDeclaration(stmt)) {
      if (hasDeclareModifierAst(ts, stmt)) continue;
      if (stmt.name?.text && !stmt.name.text.startsWith("__jeito_")) out.add(stmt.name.text);
      continue;
    }
    if (ts.isEnumDeclaration(stmt)) {
      if (hasDeclareModifierAst(ts, stmt)) continue;
      if (stmt.name?.text && !stmt.name.text.startsWith("__jeito_")) out.add(stmt.name.text);
      continue;
    }
    if (ts.isExportAssignment(stmt) && !stmt.isExportEquals) {
      out.add("__default");
    }
  }
  return out;
}

type PersistedStaticImportEntry = {
  stmt: string;
  cwd: string;
};

/** AST-exact extraction of top-level runtime `import ... from "..."` statements (ignoring strings/templates/comments & `import type`), emitting one single-binding statement per bound name + side-effect imports pinned to `evalCwd`. */
function extractPersistableStaticImportsAst(
  code: string,
  evalCwd: string,
  filename = "cell.ts",
): {
  bindings: Array<{ boundName: string; entry: PersistedStaticImportEntry }>;
  sideEffects: PersistedStaticImportEntry[];
} {
  const bindings: Array<{ boundName: string; entry: PersistedStaticImportEntry }> = [];
  const sideEffects: PersistedStaticImportEntry[] = [];
  if (!code.includes("import")) return { bindings, sideEffects };
  const ts = getTypeScriptSync();
  if (!ts) return { bindings, sideEffects };
  const rawStripped = transpileCodemodeRawLiterals(code);
  const sf = ts.createSourceFile(filename, rawStripped, ts.ScriptTarget.ESNext, true, resolveTsScriptKind(ts, filename));
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt)) continue;
    if (!ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const rawSpec = stmt.moduleSpecifier.text;
    const resolvedSpec = (() => {
      if (rawSpec.startsWith("./") || rawSpec.startsWith("../")) {
        const absBase = resolve(evalCwd, rawSpec);
        const resolvedTarget = rawSpec.endsWith(".js") || rawSpec.endsWith(".mjs") || rawSpec.endsWith(".cjs")
          ? (resolveWithExtensions(absBase.replace(/\.(?:m|c)?js$/i, "")) ?? resolveWithExtensions(absBase) ?? absBase)
          : (resolveWithExtensions(absBase) ?? absBase);
        return pathToFileURL(resolvedTarget).href;
      }
      return rawSpec;
    })();
    const ic = stmt.importClause;
    if (!ic) {
      sideEffects.push({
        stmt: `import ${JSON.stringify(resolvedSpec)};`,
        cwd: evalCwd,
      });
      continue;
    }
    if (ic.isTypeOnly) continue;
    if (ic.name?.text && !ic.name.text.startsWith("__jeito_")) {
      bindings.push({
        boundName: ic.name.text,
        entry: {
          stmt: `import ${ic.name.text} from ${JSON.stringify(resolvedSpec)};`,
          cwd: evalCwd,
        },
      });
    }
    const nb = ic.namedBindings;
    if (nb) {
      if (ts.isNamespaceImport(nb)) {
        if (nb.name.text && !nb.name.text.startsWith("__jeito_")) {
          bindings.push({
            boundName: nb.name.text,
            entry: {
              stmt: `import * as ${nb.name.text} from ${JSON.stringify(resolvedSpec)};`,
              cwd: evalCwd,
            },
          });
        }
      } else if (ts.isNamedImports(nb)) {
        for (const el of nb.elements) {
          if (el.isTypeOnly) continue;
          if (el.name.text && !el.name.text.startsWith("__jeito_")) {
            const specPart = el.propertyName ? `${el.propertyName.text} as ${el.name.text}` : el.name.text;
            bindings.push({
              boundName: el.name.text,
              entry: {
                stmt: `import { ${specPart} } from ${JSON.stringify(resolvedSpec)};`,
                cwd: evalCwd,
              },
            });
          }
        }
      }
    }
  }
  return { bindings, sideEffects };
}
/** AST-exact `import.meta` -> `__jeito_import_meta` rewrite preserving 1:1 lines and never corrupting regex literals, strings, or comments. */
function rewriteImportMetaAst(code: string, filename = "cell.ts"): string {
  if (!code.includes("import") || !code.includes("meta")) return code;
  const ts = getTypeScriptSync();
  if (!ts) return code;
  const sf = ts.createSourceFile(filename, code, ts.ScriptTarget.ESNext, true, resolveTsScriptKind(ts, filename));
  const edits: TextEdit[] = [];
  const visit = (node: TsType.Node): void => {
    if (
      node.kind === ts.SyntaxKind.MetaProperty
      && (node as TsType.MetaProperty).keywordToken === ts.SyntaxKind.ImportKeyword
    ) {
      const start = node.getStart(sf);
      const end = node.getEnd();
      const orig = code.slice(start, end);
      edits.push({
        start,
        end,
        replacement: padNewlines("__jeito_import_meta", orig),
      });
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return applyEdits(code, edits);
}

/** Return true if `identName` is referenced anywhere (including inside arrows/functions/methods) before `declStart`. */
function isIdentReferencedBeforeAst(
  ts: typeof TsType,
  sf: TsType.SourceFile,
  identName: string,
  declStart: number,
): boolean {
  let found = false;
  const visit = (node: TsType.Node): void => {
    if (found) return;
    if (node.getStart(sf) >= declStart) return;
    if (ts.isIdentifier(node) && node.text === identName) {
      const parent = node.parent;
      if (parent && ts.isPropertyAccessExpression(parent) && parent.name === node) return;
      if (parent && ts.isPropertyAssignment(parent) && parent.name === node) return;
      if (parent && ts.isBindingElement(parent) && parent.propertyName === node) return;
      if (parent && ts.isLabeledStatement(parent) && parent.label === node) return;
      if (parent && ts.isMethodDeclaration(parent) && parent.name === node) return;
      if (parent && ts.isGetAccessorDeclaration(parent) && parent.name === node) return;
      if (parent && ts.isSetAccessorDeclaration(parent) && parent.name === node) return;
      if (parent && ts.isPropertyDeclaration(parent) && parent.name === node) return;
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  for (const stmt of sf.statements) {
    if (stmt.getStart(sf) >= declStart) break;
    visit(stmt);
    if (found) return true;
  }
  return false;
}

/** Return the character offset immediately after any leading directive prologue (`"use strict";`), or `0`. */
function findDirectivePrologueInsertPos(ts: typeof TsType, sf: TsType.SourceFile): number {
  let pos = 0;
  for (const stmt of sf.statements) {
    if (ts.isExpressionStatement(stmt) && ts.isStringLiteral(stmt.expression)) {
      pos = stmt.getEnd();
      continue;
    }
    break;
  }
  return pos;
}

/**
 * AST-exact top-level declaration rewrite on stripped JS (`node.parent === sourceFile`):
 * - `const` -> `var  ` (exact 1:1 line AND column!)
 * - `let`   -> `var`   (exact 1:1 line AND column!)
 * - `class Name ...` -> `var Name = class Name ...;` (exact 1:1 line!)
 * - `[async] function[*] Name(...) {}` -> renames declaration to hoisted `function __jeito_fn_N(...) {}`
 *   and prepends `var Name = Object.defineProperty(__jeito_fn_N, "name", { value: "Name", configurable: true });`
 *   on Line 1 so BOTH standard JS hoisting (callbacks, arrows, mutual recursion, `withTempDir`) AND
 *   configurable global slots (`function <-> const/let` cross-cell redeclaration, `s.clear`, rollback) work 100%
 *   with exact 1:1 stack line numbers and original function names!
 */
function rewriteTopLevelDeclsToVarAst(code: string, filename = "cell.js"): { code: string; line0PrefixLen: number } {
  const ts = getTypeScriptSync();
  if (!ts) return { code, line0PrefixLen: 0 };
  const sf = ts.createSourceFile(filename, code, ts.ScriptTarget.ESNext, true, ts.ScriptKind.JS);
  const edits: TextEdit[] = [];
  const hoistedFnDecls: string[] = [];
  let fnIdx = 0;
  const nextNonWsIsSemi = (pos: number): boolean => {
    let i = pos;
    while (i < code.length && (code[i] === " " || code[i] === "\t")) i++;
    return code[i] === ";";
  };
  for (const stmt of sf.statements) {
    if (ts.isVariableStatement(stmt)) {
      const flags = stmt.declarationList.flags;
      const isUsing = Boolean(flags & ts.NodeFlags.Using);
      if (isUsing) continue;
      const isConst = Boolean(flags & ts.NodeFlags.Const);
      const isLet = Boolean(flags & ts.NodeFlags.Let);
      if (!isConst && !isLet) continue;
      const kwStart = stmt.declarationList.getStart(sf);
      if (isConst && code.slice(kwStart, kwStart + 5) === "const") {
        edits.push({ start: kwStart, end: kwStart + 5, replacement: "var  " });
      } else if (isLet && code.slice(kwStart, kwStart + 3) === "let") {
        edits.push({ start: kwStart, end: kwStart + 3, replacement: "var" });
      }
      continue;
    }
    if (ts.isClassDeclaration(stmt) && stmt.name?.text) {
      const start = stmt.getStart(sf);
      const end = stmt.getEnd();
      edits.push({ start, end: start, replacement: `var ${stmt.name.text} = ` });
      if (!nextNonWsIsSemi(end)) {
        edits.push({ start: end, end, replacement: ";" });
      }
      continue;
    }
    if (ts.isFunctionDeclaration(stmt) && stmt.name?.text && stmt.body) {
      const origName = stmt.name.text;
      if (origName.startsWith("__jeito_")) continue;
      const internalName = `__jeito_fn_${fnIdx++}`;
      edits.push({
        start: stmt.name.getStart(sf),
        end: stmt.name.getEnd(),
        replacement: internalName,
      });
      hoistedFnDecls.push(
        `var ${origName}=Object.defineProperty(${internalName},"name",{value:${JSON.stringify(origName)},configurable:true});`,
      );
      continue;
    }
  }
  let line0PrefixLen = 0;
  if (hoistedFnDecls.length > 0) {
    const insertPos = findDirectivePrologueInsertPos(ts, sf);
    const prefix = hoistedFnDecls.join("");
    edits.push({ start: insertPos, end: insertPos, replacement: prefix });
    if (insertPos === 0) line0PrefixLen = prefix.length;
  }
  return { code: applyEdits(code, edits), line0PrefixLen };
}

/** Collect exact character-offset edits that retarget every bound identifier in a BindingName to `globalThis.<name>`. */
function collectGlobalThisBindingEdits(
  ts: typeof TsType,
  sf: TsType.SourceFile,
  pattern: TsType.BindingName,
  edits: TextEdit[],
): void {
  if (ts.isIdentifier(pattern)) {
    edits.push({
      start: pattern.getStart(sf),
      end: pattern.getEnd(),
      replacement: `globalThis.${pattern.text}`,
    });
    return;
  }
  if (ts.isObjectBindingPattern(pattern)) {
    for (const el of pattern.elements) {
      if (el.dotDotDotToken) {
        if (ts.isIdentifier(el.name)) {
          edits.push({
            start: el.name.getStart(sf),
            end: el.name.getEnd(),
            replacement: `globalThis.${el.name.text}`,
          });
        }
        continue;
      }
      if (!el.propertyName && ts.isIdentifier(el.name)) {
        edits.push({
          start: el.name.getStart(sf),
          end: el.name.getEnd(),
          replacement: `${el.name.text}: globalThis.${el.name.text}`,
        });
        continue;
      }
      collectGlobalThisBindingEdits(ts, sf, el.name, edits);
    }
    return;
  }
  if (ts.isArrayBindingPattern(pattern)) {
    for (const el of pattern.elements) {
      if (ts.isOmittedExpression(el)) continue;
      collectGlobalThisBindingEdits(ts, sf, el.name, edits);
    }
  }
}

/**
 * AST-exact top-level declaration rewrite for `wrappedEarlyReturn` cells (`await (async () => { ... })()`):
 * Avoids creating local `var`/`const` bindings inside the early-return IIFE so:
 * - unreached declarations after an early `return` NEVER hoist `var x = undefined` or wipe prior bindings,
 * - reads before a later declaration (`if (cached) return cached; const cached = ...;`) see the live prior `globalThis` binding,
 * - reached declarations assign directly to `globalThis.<name>` at their exact statement position (1:1 lines, full rollback on throw).
 */
function rewriteTopLevelDeclsForEarlyReturnAst(code: string, filename = "cell.js"): { code: string; line0PrefixLen: number } {
  const ts = getTypeScriptSync();
  if (!ts) return { code, line0PrefixLen: 0 };
  const sf = ts.createSourceFile(filename, code, ts.ScriptTarget.ESNext, true, ts.ScriptKind.JS);
  const edits: TextEdit[] = [];
  const hoistedFnAssigns: string[] = [];
  let fnIdx = 0;
  const nextNonWsIsSemi = (pos: number): boolean => {
    let i = pos;
    while (i < code.length && (code[i] === " " || code[i] === "\t")) i++;
    return code[i] === ";";
  };
  for (const stmt of sf.statements) {
    if (ts.isVariableStatement(stmt)) {
      const flags = stmt.declarationList.flags;
      const isUsing = Boolean(flags & ts.NodeFlags.Using);
      if (isUsing) continue;
      const isVar = !Boolean(flags & ts.NodeFlags.Const) && !Boolean(flags & ts.NodeFlags.Let);
      const decls = stmt.declarationList.declarations;
      if (decls.length === 0) continue;
      const kwStart = stmt.declarationList.getStart(sf);
      const firstDeclStart = decls[0]!.getStart(sf);
      const firstIsDestructuring = !ts.isIdentifier(decls[0]!.name);
      const firstIsUninitializedVar = isVar && !decls[0]!.initializer && ts.isIdentifier(decls[0]!.name);
      // Remove `const ` / `let ` / `var ` keyword (prefixing `;` if statement now opens with `(` for ASI safety).
      edits.push({
        start: kwStart,
        end: firstDeclStart,
        replacement: firstIsDestructuring || firstIsUninitializedVar ? ";" : "",
      });
      for (const decl of decls) {
        const dStart = decl.getStart(sf);
        const dEnd = decl.getEnd();
        if (ts.isIdentifier(decl.name)) {
          if (decl.initializer) {
            edits.push({
              start: decl.name.getStart(sf),
              end: decl.name.getEnd(),
              replacement: `globalThis.${decl.name.text}`,
            });
          } else if (isVar) {
            edits.push({
              start: dStart,
              end: dEnd,
              replacement: `(${JSON.stringify(decl.name.text)} in globalThis || (globalThis.${decl.name.text} = void 0))`,
            });
          } else {
            edits.push({
              start: dStart,
              end: dEnd,
              replacement: `globalThis.${decl.name.text} = void 0`,
            });
          }
        } else {
          edits.push({ start: dStart, end: dStart, replacement: "(" });
          collectGlobalThisBindingEdits(ts, sf, decl.name, edits);
          edits.push({ start: dEnd, end: dEnd, replacement: ")" });
        }
      }
      continue;
    }
    if (ts.isClassDeclaration(stmt) && stmt.name?.text) {
      const start = stmt.getStart(sf);
      const end = stmt.getEnd();
      edits.push({ start, end: start, replacement: `globalThis.${stmt.name.text} = ` });
      if (!nextNonWsIsSemi(end)) {
        edits.push({ start: end, end, replacement: ";" });
      }
      continue;
    }
    if (ts.isFunctionDeclaration(stmt) && stmt.name?.text && stmt.body) {
      const origName = stmt.name.text;
      if (origName.startsWith("__jeito_")) continue;
      const start = stmt.getStart(sf);
      const internalName = `__jeito_fn_${fnIdx++}`;
      edits.push({
        start: stmt.name.getStart(sf),
        end: stmt.name.getEnd(),
        replacement: internalName,
      });
      const assignStmt = `globalThis.${origName}=Object.defineProperty(${internalName},"name",{value:${JSON.stringify(origName)},configurable:true});`;
      if (isIdentReferencedBeforeAst(ts, sf, origName, start)) {
        hoistedFnAssigns.push(assignStmt);
      } else {
        edits.push({ start, end: start, replacement: assignStmt });
      }
      continue;
    }
  }
  let line0PrefixLen = 0;
  if (hoistedFnAssigns.length > 0) {
    const insertPos = findDirectivePrologueInsertPos(ts, sf);
    const prefix = hoistedFnAssigns.join("");
    edits.push({ start: insertPos, end: insertPos, replacement: prefix });
    if (insertPos === 0) line0PrefixLen = prefix.length;
  }
  return { code: applyEdits(code, edits), line0PrefixLen };
}

/** Rewrite top-level static `import` statements and strip leading `export` keywords with 1:1 line fidelity. */
function rewriteImportsAndExports(code: string, filename = "cell.ts"): string {
  const withMeta = rewriteImportMetaAst(code, filename);
  const tokens = scanTokens(withMeta);
  const edits: TextEdit[] = [];

  for (let t = 0; t < tokens.length; t++) {
    const tok = tokens[t]!;
    if (tok.kind !== "ident") continue;

    // Ensure token is at statement start (not property access like `obj.import` or `obj.export`)
    const prev = t > 0 ? tokens[t - 1] : undefined;
    if (prev && prev.text === ".") continue;

    if (tok.text === "import") {
      const next = tokens[t + 1];
      if (!next) continue;
      // `import.meta` is handled AST-exactly by `rewriteImportMetaAst` above so regex literals are never corrupted.
      if (next.text === ".") continue;
      // Rewrite dynamic `import(...)` 1:1 to `__import(...)` at any depth (skipping method definitions `import(...) {`)
      if (next.text === "(") {
        if (prev?.text === "function") continue;
        let pDepth = 0;
        let closeIdx = -1;
        for (let k = t + 1; k < tokens.length; k++) {
          if (tokens[k]!.text === "(") pDepth++;
          else if (tokens[k]!.text === ")") {
            pDepth--;
            if (pDepth === 0) {
              closeIdx = k;
              break;
            }
          }
        }
        if (closeIdx !== -1 && tokens[closeIdx + 1]?.text === "{") continue;
        edits.push({ start: tok.start, end: tok.end, replacement: "__import" });
        continue;
      }
      if (tok.depth !== 0) continue;

      // Side-effect import: `import "pkg";`
      if (next.kind === "string") {
        let endTokIdx = t + 1;
        // Optional `with { ... }` / `assert { ... }`
        const afterStr = tokens[endTokIdx + 1];
        if (afterStr && afterStr.kind === "ident" && (afterStr.text === "with" || afterStr.text === "assert")) {
          const openBrace = tokens[endTokIdx + 2];
          if (openBrace && openBrace.text === "{") {
            let k = endTokIdx + 3;
            while (k < tokens.length && !(tokens[k]!.text === "}" && tokens[k]!.braceDepth === 0)) k++;
            endTokIdx = Math.min(k, tokens.length - 1);
          }
        }
        if (tokens[endTokIdx + 1]?.text === ";") endTokIdx++;
        const endPos = tokens[endTokIdx]!.end;
        const orig = withMeta.slice(tok.start, endPos);
        const repl = padNewlines(`await __import(${next.text});`, orig);
        edits.push({ start: tok.start, end: endPos, replacement: repl });
        t = endTokIdx;
        continue;
      }

      // Standard import: scan forward for depth-0 `from` followed by string literal
      let fromIdx = -1;
      for (let k = t + 1; k < tokens.length; k++) {
        const tk = tokens[k]!;
        if (tk.depth === 0 && tk.kind === "ident" && tk.text === "from" && tokens[k + 1]?.kind === "string") {
          fromIdx = k;
          break;
        }
        if (tk.depth === 0 && tk.text === ";") break;
      }
      if (fromIdx === -1) continue;

      const specTok = tokens[fromIdx + 1]!;
      let endTokIdx = fromIdx + 1;
      // Optional `with { ... }` / `assert { ... }`
      const afterSpec = tokens[endTokIdx + 1];
      if (afterSpec && afterSpec.kind === "ident" && (afterSpec.text === "with" || afterSpec.text === "assert")) {
        const openBrace = tokens[endTokIdx + 2];
        if (openBrace && openBrace.text === "{") {
          let k = endTokIdx + 3;
          while (k < tokens.length && !(tokens[k]!.text === "}" && tokens[k]!.braceDepth === 0)) k++;
          endTokIdx = Math.min(k, tokens.length - 1);
        }
      }
      if (tokens[endTokIdx + 1]?.text === ";") endTokIdx++;

      const endPos = tokens[endTokIdx]!.end;
      const clause = withMeta.slice(tok.end, tokens[fromIdx]!.start);
      const orig = withMeta.slice(tok.start, endPos);
      const rewritten = rewriteSingleImportClause(clause, specTok.text);
      if (rewritten !== null) {
        const repl = rewritten === "" ? spacesPreservingNewlines(orig) : padNewlines(rewritten, orig);
        edits.push({ start: tok.start, end: endPos, replacement: repl });
        t = endTokIdx;
      }
      continue;
    }

    if (tok.text === "export" && tok.depth === 0) {
      const next = tokens[t + 1];
      if (!next) continue;

      // `export { ... };` or `export type { ... };` (re-export or named export list)
      if (next.text === "{" || (next.text === "type" && tokens[t + 2]?.text === "{")) {
        let k = next.text === "{" ? t + 2 : t + 3;
        while (k < tokens.length && !(tokens[k]!.text === "}" && tokens[k]!.braceDepth === 0)) k++;
        let endTokIdx = Math.min(k, tokens.length - 1);
        if (tokens[endTokIdx + 1]?.text === "from" && tokens[endTokIdx + 2]?.kind === "string") {
          endTokIdx += 2;
        }
        if (tokens[endTokIdx + 1]?.text === ";") endTokIdx++;
        const endPos = tokens[endTokIdx]!.end;
        edits.push({ start: tok.start, end: endPos, replacement: spacesPreservingNewlines(withMeta.slice(tok.start, endPos)) });
        t = endTokIdx;
        continue;
      }

      // `export * from "spec";`
      if (next.text === "*") {
        let k = t + 2;
        while (k < tokens.length && !(tokens[k]!.depth === 0 && tokens[k]!.text === "from")) k++;
        if (k < tokens.length && tokens[k + 1]?.kind === "string") {
          let endTokIdx = k + 1;
          if (tokens[endTokIdx + 1]?.text === ";") endTokIdx++;
          const endPos = tokens[endTokIdx]!.end;
          const orig = withMeta.slice(tok.start, endPos);
          edits.push({
            start: tok.start,
            end: endPos,
            replacement: padNewlines(`await __import(${tokens[k + 1]!.text});`, orig),
          });
          t = endTokIdx;
          continue;
        }
      }

      // `export default ...`
      if (next.kind === "ident" && next.text === "default") {
        const afterDefault = tokens[t + 2];
        let isNamedDecl = false;
        if (afterDefault && afterDefault.kind === "ident") {
          if (afterDefault.text === "function") {
            const n1 = tokens[t + 3];
            if (n1?.kind === "ident") isNamedDecl = true;
            else if (n1?.text === "*" && tokens[t + 4]?.kind === "ident") isNamedDecl = true;
          } else if (afterDefault.text === "async" && tokens[t + 3]?.text === "function") {
            const n1 = tokens[t + 4];
            if (n1?.kind === "ident") isNamedDecl = true;
            else if (n1?.text === "*" && tokens[t + 5]?.kind === "ident") isNamedDecl = true;
          } else if (afterDefault.text === "class") {
            if (tokens[t + 3]?.kind === "ident" && tokens[t + 3]!.text !== "extends") isNamedDecl = true;
          } else if (afterDefault.text === "abstract" && tokens[t + 3]?.text === "class") {
            if (tokens[t + 4]?.kind === "ident" && tokens[t + 4]!.text !== "extends") isNamedDecl = true;
          }
        }
        if (isNamedDecl) {
          edits.push({
            start: tok.start,
            end: next.end,
            replacement: spacesPreservingNewlines(withMeta.slice(tok.start, next.end)),
          });
        } else if (afterDefault) {
          // `export default <expr>` -> `var __default = (<expr>)` preserving 1:1 newlines
          let exprEndIdx = t + 2;
          const STMT_STARTERS = new Set([
            "const", "let", "var", "return", "import", "export", "function", "class",
            "if", "for", "while", "do", "switch", "try", "throw", "interface", "type", "enum", "async",
          ]);
          const CONTINUING_PREV = new Set([
            "+", "-", "*", "/", "%", ",", "?", ":", "=", "&", "|", "^", "<", ">", "!", "~", ".", "=>",
            "as", "satisfies", "in", "instanceof", "typeof", "void", "delete", "new", "await", "yield",
          ]);
          const CONTINUING_NEXT = new Set([
            "+", "-", "*", "/", "%", "?", ":", "&", "|", "^", "<", ">", ".", "(", "[", "as", "satisfies", "in", "instanceof",
          ]);
          for (let k = t + 2; k < tokens.length; k++) {
            const tk = tokens[k]!;
            if (tk.depth === 0 && tk.text === ";") {
              exprEndIdx = Math.max(t + 2, k - 1);
              break;
            }
            if (k > t + 2 && tk.depth === 0) {
              const prevTk = tokens[k - 1]!;
              const hasNl = /[\r\n]/.test(withMeta.slice(prevTk.end, tk.start));
              if (
                hasNl &&
                !CONTINUING_PREV.has(prevTk.text) &&
                (STMT_STARTERS.has(tk.text) || !CONTINUING_NEXT.has(tk.text))
              ) {
                exprEndIdx = k - 1;
                break;
              }
            }
            exprEndIdx = k;
          }
          const exprEndPos = tokens[exprEndIdx]!.end;
          const headerOrig = withMeta.slice(tok.start, next.end);
          edits.push({
            start: tok.start,
            end: next.end,
            replacement: padNewlines("var __default = (", headerOrig),
          });
          edits.push({
            start: exprEndPos,
            end: exprEndPos,
            replacement: ")",
          });
          t = exprEndIdx;
        }
        continue;
      }

      // `export const|let|var|function|async|class|abstract|type|interface|enum|declare`
      if (
        next.kind === "ident" &&
        ["const", "let", "var", "function", "async", "class", "abstract", "type", "interface", "enum", "declare"].includes(next.text)
      ) {
        edits.push({
          start: tok.start,
          end: tok.end,
          replacement: " ".repeat(tok.end - tok.start),
        });
      }
    }
  }

  return applyEdits(withMeta, edits);
}

interface TransformSourceMapInfo {
  map: SourceMap;
  lineShift: number;
  colShiftOnLine0: number;
  wrapPrefixLen: number;
  earlyReturnLine0PrefixLen: number;
}

function remapStackWithSourceMap(stack: string, filename: string, smInfo?: TransformSourceMapInfo): string {
  if (!smInfo || !stack || !filename) return stack;
  const escapedFile = filename.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const frameRe = new RegExp(`(${escapedFile}):(\\d+):(\\d+)`, "g");
  return stack.replace(frameRe, (full, file: string, lineStr: string, colStr: string) => {
    const line1 = Number(lineStr);
    const col1 = Number(colStr);
    if (!Number.isFinite(line1) || !Number.isFinite(col1) || line1 < 1 || col1 < 1) return full;
    const genLine0 = line1 - 1 + smInfo.lineShift;
    const adjCol0 = line1 === 1 ? Math.max(0, col1 - 1 - smInfo.earlyReturnLine0PrefixLen) + smInfo.colShiftOnLine0 : col1 - 1;
    const entry = smInfo.map.findEntry(genLine0, adjCol0);
    if (!entry || !("originalLine" in entry) || !("originalColumn" in entry)) {
      return full;
    }
    const origLine1 = entry.originalLine + 1;
    const origCol0 = entry.originalLine === 0 ? Math.max(0, entry.originalColumn - smInfo.wrapPrefixLen) : entry.originalColumn;
    return `${file}:${origLine1}:${origCol0 + 1}`;
  });
}

/** Strip TypeScript types inside a 0-newline wrapper so top-level `return` & `await` are valid AND 1:1 line/col preserved. */
function stripTypesPreserveLines(code: string): { code: string; sourceMap?: TransformSourceMapInfo } {
  const prefix = "async function __ts_wrap(){";
  const suffix = "\n}";
  const wrapped = prefix + code + suffix;
  let stripped: string;
  try {
    stripped = stripTypeScriptTypes(wrapped, { mode: "strip" });
    return { code: stripped.slice(prefix.length, stripped.length - suffix.length) };
  } catch (err: any) {
    if (err?.code === "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX") {
      stripped = stripTypeScriptTypes(wrapped, { mode: "transform", sourceMap: true });
      let sourceMap: TransformSourceMapInfo | undefined;
      const mapMatch = /\/\/# sourceMappingURL=data:application\/json;base64,([A-Za-z0-9+/=]+)/.exec(stripped);
      const withoutMap = stripped.replace(/\r?\n?\/\/# sourceMappingURL=[^\r\n]*\s*$/, "");
      const openIdx = withoutMap.indexOf("{");
      const closeIdx = withoutMap.lastIndexOf("}");
      if (mapMatch && mapMatch[1] && openIdx !== -1) {
        try {
          const payload = JSON.parse(Buffer.from(mapMatch[1], "base64").toString("utf8"));
          const beforeOpen = withoutMap.slice(0, openIdx + 1);
          const lineShift = countNewlines(beforeOpen);
          const lastNl = beforeOpen.lastIndexOf("\n");
          const colShiftOnLine0 = lastNl === -1 ? openIdx + 1 : openIdx - lastNl;
          sourceMap = {
            map: new SourceMap(payload),
            lineShift,
            colShiftOnLine0,
            wrapPrefixLen: prefix.length,
            earlyReturnLine0PrefixLen: 0,
          };
        } catch {}
      }
      if (openIdx !== -1 && closeIdx > openIdx) {
        let inner = withoutMap.slice(openIdx + 1, closeIdx);
        if (inner.endsWith("\n")) inner = inner.slice(0, -1);
        return { code: inner, sourceMap };
      }
      return { code: withoutMap.slice(prefix.length), sourceMap };
    }
    throw err;
  }
}

function findMatchingOpenParen(tokens: readonly ScanToken[], closeIdx: number): number {
  let balance = 0;
  for (let k = closeIdx; k >= 0; k--) {
    const t = tokens[k]!.text;
    if (t === ")") balance++;
    else if (t === "(") {
      balance--;
      if (balance === 0) return k;
    }
  }
  return -1;
}

/** Return the token index of the preceding unbraced control-flow header (`if`/`for`/`while`/`with`/`catch`/`else`/`do`), or -1. */
function findPrecedingControlHeaderStart(tokens: readonly ScanToken[], retIdx: number): number {
  if (retIdx <= 0) return -1;
  const prevTok = tokens[retIdx - 1]!;
  if (prevTok.kind === "ident" && (prevTok.text === "else" || prevTok.text === "do")) {
    if (tokens[retIdx - 2]?.text === ".") return -1;
    return retIdx - 1;
  }
  if (prevTok.text === ")") {
    const openIdx = findMatchingOpenParen(tokens, retIdx - 1);
    if (openIdx <= 0) return -1;
    const beforeParen = tokens[openIdx - 1]!;
    if (beforeParen.kind !== "ident") return -1;
    if (tokens[openIdx - 2]?.text === ".") return -1;
    if (
      beforeParen.text === "if" ||
      beforeParen.text === "for" ||
      beforeParen.text === "while" ||
      beforeParen.text === "with" ||
      beforeParen.text === "catch"
    ) {
      return openIdx - 1;
    }
    if (
      beforeParen.text === "await" &&
      openIdx >= 2 &&
      tokens[openIdx - 2]?.kind === "ident" &&
      tokens[openIdx - 2]!.text === "for" &&
      tokens[openIdx - 3]?.text !== "."
    ) {
      return openIdx - 2;
    }
  }
  return -1;
}

function collectBindingNamesFromPattern(tokens: readonly ScanToken[], startIdx: number, endIdx: number, out: Set<string>): void {
  let i = startIdx;
  while (i < endIdx) {
    const tok = tokens[i]!;
    if (tok.text === "{" || tok.text === "[" || tok.text === "," || tok.text === "...") {
      i++;
      continue;
    }
    if (tok.text === "=" && i + 1 < endIdx) {
      // Skip default value expression until `,` or closing delimiter at same nesting
      const baseDepth = tok.depth;
      i++;
      while (i < endIdx && !(tokens[i]!.depth === baseDepth && (tokens[i]!.text === "," || tokens[i]!.text === "}" || tokens[i]!.text === "]"))) {
        i++;
      }
      continue;
    }
    if (tok.kind === "ident") {
      // Object property rename `{ a: b }` -> capture `b`, not `a`
      if (tokens[i + 1]?.text === ":") {
        i += 2;
        continue;
      }
      if (!tok.text.startsWith("__jeito_")) {
        out.add(tok.text);
      }
    }
    i++;
  }
}

/** Collect top-level (`fnDepth === 0, braceDepth === 0, depth === 0`) declared binding names so early-return cells persist them. */
function extractTopLevelDeclaredNames(tokens: readonly ScanToken[]): string[] {
  const names = new Set<string>();
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok.fnDepth !== 0 || tok.braceDepth !== 0 || tok.depth !== 0 || tok.kind !== "ident") continue;
    const prev = i > 0 ? tokens[i - 1] : undefined;
    if (prev && prev.text === ".") continue;

    if (tok.text === "function") {
      const n1 = tokens[i + 1];
      if (n1?.kind === "ident" && !n1.text.startsWith("__jeito_")) names.add(n1.text);
      else if (n1?.text === "*" && tokens[i + 2]?.kind === "ident" && !tokens[i + 2]!.text.startsWith("__jeito_")) {
        names.add(tokens[i + 2]!.text);
      }
      continue;
    }
    if (tok.text === "class") {
      const n1 = tokens[i + 1];
      if (n1?.kind === "ident" && n1.text !== "extends" && !n1.text.startsWith("__jeito_")) {
        names.add(n1.text);
      }
      continue;
    }
    if (tok.text === "const" || tok.text === "let" || tok.text === "var") {
      let k = i + 1;
      while (k < tokens.length) {
        const tk = tokens[k]!;
        if (tk.depth === 0 && tk.text === ";") break;
        if (tk.kind === "ident") {
          if (!tk.text.startsWith("__jeito_")) names.add(tk.text);
          k++;
        } else if (tk.text === "{" || tk.text === "[") {
          const startPat = k;
          const patDepth = tk.depth;
          k++;
          while (k < tokens.length && !(tokens[k]!.depth === patDepth && (tokens[k]!.text === "}" || tokens[k]!.text === "]"))) {
            k++;
          }
          collectBindingNamesFromPattern(tokens, startPat, Math.min(k + 1, tokens.length), names);
          k++;
        } else {
          break;
        }
        // Skip initializer `= <expr>` up to depth-0 `,` or `;` or newline statement boundary
        if (tokens[k]?.text === "=") {
          k++;
          while (k < tokens.length) {
            const cur = tokens[k]!;
            if (cur.depth === 0 && (cur.text === "," || cur.text === ";")) break;
            if (cur.depth === 0 && cur.kind === "ident" && ["const", "let", "var", "return", "if", "for", "while", "function", "class", "throw", "try"].includes(cur.text)) {
              break;
            }
            k++;
          }
        }
        if (tokens[k]?.depth === 0 && tokens[k]?.text === ",") {
          k++;
          continue;
        }
        break;
      }
    }
  }
  return [...names];
}

const ER_SYNCED_SYM = Symbol.for("jeito.v8repl.erSynced.v1");

/** Find top-level (`fnDepth === 0`) `return` statements and unwrap a trailing `return expr;` into `(expr)` preserving 1:1 line & col. */
function unwrapTopLevelReturn(code: string, extraDeclaredNames?: readonly string[]): {
  code: string;
  wrappedEarlyReturn: boolean;
  line0PrefixLen: number;
  earlyReturnDeclaredNames: string[];
} {
  const tokens = scanTokens(code);
  const topReturns: number[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok.fnDepth !== 0) continue;
    if (tok.kind === "ident" && tok.text === "return") {
      const prev = i > 0 ? tokens[i - 1] : undefined;
      if (prev && prev.text === ".") continue;
      topReturns.push(i);
    }
  }

  if (topReturns.length === 0) {
    return { code, wrappedEarlyReturn: false, line0PrefixLen: 0, earlyReturnDeclaredNames: [] };
  }

  // Check if there is only ONE top-level return at braceDepth === 0 AND it is the final statement
  const lastRetIdx = topReturns[topReturns.length - 1]!;
  const retTok = tokens[lastRetIdx]!;
  const prevTok = lastRetIdx > 0 ? tokens[lastRetIdx - 1] : undefined;
  const ctrlHeaderIdx = findPrecedingControlHeaderStart(tokens, lastRetIdx);
  const precededByControl = ctrlHeaderIdx !== -1;

  // Find end of the return statement (next depth-0 `;` or EOF, or ASI newline immediately after `return`)
  const nextTok = tokens[lastRetIdx + 1];
  const hasNewlineBeforeNext = nextTok ? /[\r\n]/.test(code.slice(retTok.end, nextTok.start)) : false;

  let lastExprTokenIdx = lastRetIdx;
  if (!nextTok || nextTok.text === ";" || hasNewlineBeforeNext) {
    lastExprTokenIdx = nextTok && nextTok.text === ";" ? lastRetIdx + 1 : lastRetIdx;
  } else {
    let k = lastRetIdx + 1;
    while (k < tokens.length) {
      if (tokens[k]!.depth === 0 && tokens[k]!.text === ";") {
        lastExprTokenIdx = k;
        break;
      }
      lastExprTokenIdx = k;
      k++;
    }
  }

  // Check if any non-semicolon tokens remain after this return statement
  let hasTrailingCode = false;
  for (let k = lastExprTokenIdx + 1; k < tokens.length; k++) {
    if (tokens[k]!.text !== ";") {
      hasTrailingCode = true;
      break;
    }
  }

  if (topReturns.length > 1 || retTok.braceDepth > 0 || retTok.depth > 0 || precededByControl || hasTrailingCode) {
    // Early or control-flow top-level return: wrap untouched `code` with an outer `try/finally`
    // whose closure syncs top-level declarations to `globalThis` AFTER user `finally` blocks run,
    // preserving 1:1 line numbers with zero statement-injection edits.
    const declaredNames = [...new Set([...(extraDeclaredNames ?? []), ...extractTopLevelDeclaredNames(tokens)])];
    if (declaredNames.length === 0) {
      const prefix = "await (async () => {";
      return {
        code: `${prefix}${code}\n})()`,
        wrappedEarlyReturn: true,
        line0PrefixLen: prefix.length,
        earlyReturnDeclaredNames: [],
      };
    }
    const syncBody =
      `const __s=[];` +
      declaredNames.map((n) => `try{globalThis[${JSON.stringify(n)}]=${n};__s.push(${JSON.stringify(n)});}catch{}`).join("") +
      `globalThis[Symbol.for("jeito.v8repl.erSynced.v1")]=__s;`;
    const prefix = `await (async () => {let __jeito_er_s;try{return await (async () => {__jeito_er_s=()=>{${syncBody}};`;
    return {
      code: `${prefix}${code}\n})();}finally{__jeito_er_s?.();}})()`,
      wrappedEarlyReturn: true,
      line0PrefixLen: prefix.length,
      earlyReturnDeclaredNames: declaredNames,
    };
  }

  // Bare `return` / `return;`
  if (!nextTok || nextTok.text === ";" || hasNewlineBeforeNext) {
    const replacement = "void 0";
    const out = code.slice(0, retTok.start) + replacement + code.slice(retTok.end);
    return { code: out, wrappedEarlyReturn: false, line0PrefixLen: 0, earlyReturnDeclaredNames: [] };
  }

  // Trailing `return <expr>;` -> replace `return ` with `;     (` (or `      (` after `;`/`{`/start) and close `)` before `;` / EOF.
  // Prepending `;` prevents ASI hazards like `const x = 10\nreturn {\n a: x\n}` parsing as `10({ a: x })`,
  // while keeping exact 1:1 line AND column of `<expr>`!
  const needsSemi = prevTok !== undefined && prevTok.text !== ";" && prevTok.text !== "{";
  const retLen = retTok.end - retTok.start;
  const between = code.slice(retTok.end, nextTok.start);
  let openRepl: string;
  let openEnd: number;
  if (between.length >= 1 && (between[0] === " " || between[0] === "\t")) {
    openRepl = (needsSemi ? ";" + " ".repeat(Math.max(0, retLen - 1)) : " ".repeat(retLen)) + "(";
    openEnd = retTok.end + 1;
  } else {
    openRepl = (needsSemi ? ";" + " ".repeat(Math.max(0, retLen - 2)) : " ".repeat(Math.max(0, retLen - 1))) + "(";
    openEnd = retTok.end;
  }

  // Place `)` right after the last expression token (before trailing comments/newlines/semicolon)
  const exprEndTok = tokens[lastExprTokenIdx]!.text === ";" ? tokens[lastExprTokenIdx - 1]! : tokens[lastExprTokenIdx]!;
  const out =
    code.slice(0, retTok.start) +
    openRepl +
    code.slice(openEnd, exprEndTok.end) +
    ")" +
    code.slice(exprEndTok.end);

  return { code: out, wrappedEarlyReturn: false, line0PrefixLen: 0, earlyReturnDeclaredNames: [] };
}

export interface PreparedReplCode {
  expression: string;
  bodyWithoutSourceUrl: string;
  filename: string;
  wrappedEarlyReturn: boolean;
  earlyReturnDeclaredNames: string[];
  topLevelBoundNames: string[];
  sourceMap?: TransformSourceMapInfo;
}

/**
 * 1:1 line-exact (and column-exact) code preparation for Node 24 V8 `replMode: true`:
 * 1. Transpiles `r'''...'''` / `r"""..."""` raw string literals (1:1 lines)
 * 2. Extracts 100% of top-level bound identifier names via TS AST & rewrites `import.meta` AST-exactly
 * 3. Rewrites top-level static `import` -> `var ... = await __import(...)` & strips `export ` (1:1 lines)
 * 4. Strips TypeScript types inside a 0-newline wrapper (1:1 lines & columns, plus SourceMap on `mode: "transform"`)
 * 5. Rewrites top-level `const`/`let`/`class`/`function` -> `var` slots via TS AST (1:1 lines, zero context rebuilds)
 * 6. Unwraps trailing depth-0 `return expr;` -> `;     (expr)` so top-level bindings persist in REPL
 */
export function prepareReplCode(code: string, filename = "cell.ts"): PreparedReplCode {
  const step1 = transpileCodemodeRawLiterals(code);
  const topLevelBoundNames = [...extractTopLevelBoundNamesAst(step1, filename)];
  const step2 = rewriteImportsAndExports(step1, filename);
  const step3 = stripTypesPreserveLines(step2);
  // Check whether top-level return requires early-return IIFE wrapping BEFORE rewriting declarations
  // so early-return cells never hoist `var x = undefined` inside the IIFE and never shadow/wipe prior bindings.
  const earlyProbe = unwrapTopLevelReturn(step3.code, topLevelBoundNames);
  let step4: ReturnType<typeof unwrapTopLevelReturn>;
  let extraLine0PrefixLen = 0;
  if (earlyProbe.wrappedEarlyReturn) {
    const erRewritten = rewriteTopLevelDeclsForEarlyReturnAst(step3.code, filename);
    extraLine0PrefixLen = erRewritten.line0PrefixLen;
    step4 = unwrapTopLevelReturn(erRewritten.code, []);
  } else {
    const varRewritten = rewriteTopLevelDeclsToVarAst(step3.code, filename);
    extraLine0PrefixLen = varRewritten.line0PrefixLen;
    step4 = unwrapTopLevelReturn(varRewritten.code, topLevelBoundNames);
  }
  if (step3.sourceMap) {
    step3.sourceMap.earlyReturnLine0PrefixLen = step4.line0PrefixLen + extraLine0PrefixLen;
  }
  const safeFilename = String(filename || "cell.ts").replace(/[\r\n]/g, "");
  return {
    expression: `${step4.code}\n//# sourceURL=${safeFilename}`,
    bodyWithoutSourceUrl: step4.code,
    filename: safeFilename,
    wrappedEarlyReturn: step4.wrappedEarlyReturn,
    earlyReturnDeclaredNames: step4.earlyReturnDeclaredNames,
    topLevelBoundNames,
    sourceMap: step3.sourceMap,
  };
}

// ---------------------------------------------------------------------------
// Module Resolution & Read-Only Sandbox Lockdown
// ---------------------------------------------------------------------------

interface EvalCallContext {
  cwd: string;
  sessionDir?: string;
  benchDir?: string;
  readOnly: boolean;
  data?: unknown;
  dataPath?: string;
  logs: string[];
  readPaths: Set<string>;
  readRuns: Set<string>;
  volatile: boolean;
  promptsRead: boolean;
  reranNames: Set<string>;
  wsLoadedNames?: Set<string>;
  staleNotices?: string[];
  recentToolResults?: Map<string, unknown>;
  gitRefShaCache?: Map<string, string>;
  clearedNames: Set<string>;
  nonZeroShellCalls?: Array<{ cmd: string; exitCode: number }>;
  images?: Array<{ type: "image"; data: string; mimeType: string }>;
  earlyExit?: { called: true; value: unknown };
  cloneToRealm?: <T>(value: T) => T;
}

const evalAls = new AsyncLocalStorage<EvalCallContext>();

function extractFsPathString(p: unknown): string | null {
  if (typeof p === "string") return p;
  if (p instanceof URL && p.protocol === "file:") {
    return fileURLToPath(p);
  }
  if (Buffer.isBuffer(p)) {
    return p.toString("utf8");
  }
  if (ArrayBuffer.isView(p)) {
    return Buffer.from(p.buffer, p.byteOffset, p.byteLength).toString("utf8");
  }
  if (p instanceof ArrayBuffer) {
    return Buffer.from(p).toString("utf8");
  }
  return null;
}

function isResolvedSecretFsPath(rawPath: string, baseCwd?: string): boolean {
  if (!rawPath) return false;
  const cwd = baseCwd || evalAls.getStore()?.cwd || process.cwd();
  if (isSecretWorkspacePath(rawPath, { rawFilesystemPath: true, baseCwd: cwd })) return true;
  const resolvedPath = resolve(cwd, rawPath);
  if (isSecretWorkspacePath(resolvedPath, { rawFilesystemPath: true, baseCwd: cwd })) return true;
  try {
    const real = REAL_FS.realpathSync.native(resolvedPath);
    if (isSecretWorkspacePath(real, { rawFilesystemPath: true, baseCwd: cwd })) return true;
  } catch {
    try {
      const linkTarget = REAL_FS.readlinkSync(resolvedPath);
      const resolvedTarget = resolve(dirname(resolvedPath), linkTarget);
      if (isSecretWorkspacePath(resolvedTarget, { rawFilesystemPath: true, baseCwd: cwd })) return true;
    } catch {}
  }
  return false;
}

function assertNotSecretPath(p: unknown, op: string, baseCwd?: string): void {
  const rawPath = extractFsPathString(p);
  if (rawPath === null) return;
  if (isResolvedSecretFsPath(rawPath, baseCwd)) {
    const err = new Error(`Access to secret path is blocked in read-only sandbox (${op}): ${rawPath}`) as NodeJS.ErrnoException;
    err.code = "ERR_SECRET_PATH_BLOCKED";
    throw err;
  }
}

function isSecretGlobMatch(entry: unknown, baseCwd: string): boolean {
  if (typeof entry === "string") {
    return isResolvedSecretFsPath(entry, baseCwd);
  }
  if (entry && typeof entry === "object" && "name" in entry) {
    const rec = entry as { name?: unknown; parentPath?: unknown; path?: unknown };
    const name = typeof rec.name === "string" ? rec.name : "";
    const parent = typeof rec.parentPath === "string" ? rec.parentPath : (typeof rec.path === "string" ? rec.path : "");
    const combined = parent && name ? join(parent, name) : name || parent;
    if (combined) return isResolvedSecretFsPath(combined, baseCwd);
  }
  return false;
}

function createBlockedFsMethod(label: string): (...args: unknown[]) => never {
  const throwBlocked = () => {
    const err = new Error(`Method '${label}' is blocked in read-only sandbox`) as NodeJS.ErrnoException;
    err.code = "ERR_READONLY_FS_METHOD_BLOCKED";
    throw err;
  };
  return new Proxy(function blockedFsMethod() {}, {
    apply: throwBlocked,
    construct: throwBlocked,
  }) as unknown as (...args: unknown[]) => never;
}

function resolveGuardedFsPathArg(p: unknown, baseCwd?: string): unknown {
  const cwd = baseCwd || evalAls.getStore()?.cwd || process.cwd();
  if (typeof p === "string") {
    if (!p || isAbsolute(p)) return p;
    const out = resolve(cwd, p);
    return p.endsWith("/") && !out.endsWith("/") ? `${out}/` : out;
  }
  if (Buffer.isBuffer(p)) {
    const raw = p.toString("utf8");
    if (!raw || isAbsolute(raw)) return p;
    const out = resolve(cwd, raw);
    const finalPath = raw.endsWith("/") && !out.endsWith("/") ? `${out}/` : out;
    return Buffer.from(finalPath, "utf8");
  }
  if (ArrayBuffer.isView(p)) {
    const raw = Buffer.from(p.buffer, p.byteOffset, p.byteLength).toString("utf8");
    if (!raw || isAbsolute(raw)) return p;
    const out = resolve(cwd, raw);
    const finalPath = raw.endsWith("/") && !out.endsWith("/") ? `${out}/` : out;
    return Buffer.from(finalPath, "utf8");
  }
  return p;
}

function createGuardedFsObject<T extends Record<string, any>>(
  target: T,
  isPromises: boolean,
  guardedPromises?: Record<string, any>,
  readOnlyMode = false,
): T {
  const out: Record<string, any> = {};
  const prefix = isPromises ? "fs.promises" : "fs";
  for (const key of Object.keys(target)) {
    if (key === "default") continue;
    const val = target[key];
    if (readOnlyMode && typeof val === "function" && FS_READONLY_BLOCKED_METHODS.has(key)) {
      out[key] = createBlockedFsMethod(`${prefix}.${key}`);
      continue;
    }
    if (typeof val === "function" && key === "realpathSync" && !isPromises) {
      const nativeFn = (val as any).native ?? val;
      const wrapped: any = function guardedRealpathSync(...args: unknown[]) {
        if (args.length > 0) args[0] = resolveGuardedFsPathArg(args[0]);
        assertNotSecretPath(args[0], `${prefix}.realpathSync`);
        return nativeFn.apply(target, args);
      };
      wrapped.native = function guardedRealpathSyncNative(...args: unknown[]) {
        if (args.length > 0) args[0] = resolveGuardedFsPathArg(args[0]);
        assertNotSecretPath(args[0], `${prefix}.realpathSync.native`);
        return nativeFn.apply(target, args);
      };
      out[key] = wrapped;
    } else if (typeof val === "function" && key === "realpath" && !isPromises) {
      const nativeFn = (val as any).native ?? val;
      const wrapped: any = function guardedRealpath(...args: unknown[]) {
        if (args.length > 0) args[0] = resolveGuardedFsPathArg(args[0]);
        assertNotSecretPath(args[0], `${prefix}.realpath`);
        return nativeFn.apply(target, args);
      };
      wrapped.native = function guardedRealpathNative(...args: unknown[]) {
        if (args.length > 0) args[0] = resolveGuardedFsPathArg(args[0]);
        assertNotSecretPath(args[0], `${prefix}.realpath.native`);
        return nativeFn.apply(target, args);
      };
      out[key] = wrapped;
    } else if (typeof val === "function" && key === "realpath" && isPromises) {
      const nativeFn = (REAL_FS.realpath as any).native ?? REAL_FS.realpath;
      out[key] = async function guardedPromisesRealpath(p: unknown, options?: unknown) {
        const resolvedP = resolveGuardedFsPathArg(p);
        assertNotSecretPath(resolvedP, `${prefix}.realpath`);
        return await new Promise((resolvePromise, rejectPromise) => {
          const cb = (err: NodeJS.ErrnoException | null, resolvedPath: string | Buffer) => {
            if (err) rejectPromise(err);
            else resolvePromise(resolvedPath);
          };
          if (options !== undefined) {
            (nativeFn as any).call(REAL_FS, resolvedP, options, cb);
          } else {
            (nativeFn as any).call(REAL_FS, resolvedP, cb);
          }
        });
      };
    } else if (typeof val === "function" && FS_PATH_FIRST_ARG_METHODS.has(key)) {
      const wrapped: any = function guardedFsMethod(...args: unknown[]) {
        if (readOnlyMode && (key === "open" || key === "openSync") && isWriteOpenFlags(args[1])) {
          const err = new Error(`Method '${prefix}.${key}' with write flags is blocked in read-only sandbox`) as NodeJS.ErrnoException;
          err.code = "ERR_READONLY_FS_METHOD_BLOCKED";
          throw err;
        }
        if (args.length > 0) args[0] = resolveGuardedFsPathArg(args[0]);
        assertNotSecretPath(args[0], `${prefix}.${key}`);
        return val.apply(target, args);
      };
      if (typeof (val as any).native === "function") {
        const origNative = (val as any).native;
        wrapped.native = function guardedFsNative(...args: unknown[]) {
          if (args.length > 0) args[0] = resolveGuardedFsPathArg(args[0]);
          assertNotSecretPath(args[0], `${prefix}.${key}.native`);
          return origNative.apply(target, args);
        };
      }
      out[key] = wrapped;
    } else if (typeof val === "function" && FS_PATH_TWO_ARG_METHODS.has(key)) {
      out[key] = function guardedFsTwoArgMethod(...args: unknown[]) {
        if (key === "symlink" || key === "symlinkSync") {
          if (args.length > 1) args[1] = resolveGuardedFsPathArg(args[1]);
          const destStr = extractFsPathString(args[1]);
          const targetBase = destStr ? dirname(destStr) : undefined;
          if (args.length > 0) args[0] = resolveGuardedFsPathArg(args[0], targetBase);
          assertNotSecretPath(args[0], `${prefix}.${key}`, targetBase);
          assertNotSecretPath(args[1], `${prefix}.${key}`);
          return val.apply(target, args);
        }
        if (args.length > 0) args[0] = resolveGuardedFsPathArg(args[0]);
        if (args.length > 1) args[1] = resolveGuardedFsPathArg(args[1]);
        assertNotSecretPath(args[0], `${prefix}.${key}`);
        assertNotSecretPath(args[1], `${prefix}.${key}`);
        return val.apply(target, args);
      };
    } else if (typeof val === "function" && FS_GLOB_METHODS.has(key)) {
      out[key] = function guardedFsGlob(...args: unknown[]) {
        const pattern = args[0];
        const maybeOpts = args[1] && typeof args[1] === "object" && !Array.isArray(args[1]) ? (args[1] as Record<string, unknown>) : undefined;
        const baseCwd = evalAls.getStore()?.cwd || process.cwd();
        const cwdStr = maybeOpts?.cwd !== undefined ? extractFsPathString(maybeOpts.cwd) : null;
        const effectiveCwd = cwdStr ? resolve(baseCwd, cwdStr) : baseCwd;
        if (maybeOpts?.cwd !== undefined) {
          assertNotSecretPath(effectiveCwd, `${prefix}.${key}`, baseCwd);
        }
        if (Array.isArray(pattern)) {
          for (const item of pattern) assertNotSecretPath(item, `${prefix}.${key}`, effectiveCwd);
        } else {
          assertNotSecretPath(pattern, `${prefix}.${key}`, effectiveCwd);
        }
        const mergedOpts = { ...(maybeOpts ?? {}), cwd: effectiveCwd };
        if (key === "globSync") {
          const res = val.call(target, pattern, mergedOpts);
          return Array.isArray(res) ? res.filter((entry) => !isSecretGlobMatch(entry, effectiveCwd)) : res;
        }
        if (isPromises) {
          const iter = val.call(target, pattern, mergedOpts);
          if (iter && typeof iter[Symbol.asyncIterator] === "function") {
            return (async function* filteredGlob() {
              for await (const entry of iter as AsyncIterable<unknown>) {
                if (!isSecretGlobMatch(entry, effectiveCwd)) yield entry;
              }
            })();
          }
          return iter;
        }
        // Callback-based `fs.glob(pattern, [opts], cb)`
        const lastIdx = args.length - 1;
        if (lastIdx >= 1 && typeof args[lastIdx] === "function") {
          const origCb = args[lastIdx] as (err: unknown, matches: unknown) => void;
          const wrappedCb = (err: unknown, matches: unknown) => {
            if (err || !Array.isArray(matches)) {
              origCb(err, matches);
              return;
            }
            origCb(null, matches.filter((entry) => !isSecretGlobMatch(entry, effectiveCwd)));
          };
          return val.call(target, pattern, mergedOpts, wrappedCb);
        }
        return val.call(target, pattern, mergedOpts);
      };
    } else if (typeof val === "function" && FS_STREAM_CTORS.has(key)) {
      out[key] = new Proxy(val, {
        apply(fn, thisArg, argArray) {
          const nextArgs = [...argArray];
          if (nextArgs.length > 0) nextArgs[0] = resolveGuardedFsPathArg(nextArgs[0]);
          assertNotSecretPath(nextArgs[0], `${prefix}.${key}`);
          return Reflect.apply(fn, thisArg, nextArgs);
        },
        construct(ctor, argArray, newTarget) {
          const nextArgs = [...argArray];
          if (nextArgs.length > 0) nextArgs[0] = resolveGuardedFsPathArg(nextArgs[0]);
          assertNotSecretPath(nextArgs[0], `${prefix}.${key}`);
          return Reflect.construct(ctor, nextArgs, newTarget);
        },
      });
    } else if (typeof val === "function" && FS_SAFE_FD_AND_TYPE_EXPORTS.has(key)) {
      out[key] = val;
    } else if (key === "promises" && !isPromises && guardedPromises) {
      out[key] = guardedPromises;
    } else if (key === "constants" && val && typeof val === "object") {
      out[key] = Object.freeze({ ...val });
    } else if (typeof val === "function") {
      // Deny-by-default for any uncategorized fs function or constructor
      out[key] = createBlockedFsMethod(`${prefix}.${key}`);
    }
  }
  out.default = out;
  return Object.freeze(out) as T;
}

const GUARDED_FS_PROMISES = createGuardedFsObject(REAL_FS_PROMISES, true, undefined, false);
const GUARDED_FS = createGuardedFsObject(REAL_FS, false, GUARDED_FS_PROMISES, false);
const READONLY_GUARDED_FS_PROMISES = createGuardedFsObject(REAL_FS_PROMISES, true, undefined, true);
const READONLY_GUARDED_FS = createGuardedFsObject(REAL_FS, false, READONLY_GUARDED_FS_PROMISES, true);
const GUARDED_FS_SYM = Symbol.for("jeito.v8repl.guardedFs.v1");
const GUARDED_FS_PROMISES_SYM = Symbol.for("jeito.v8repl.guardedFsPromises.v1");
const SAFE_PROCESS_SYM = Symbol.for("jeito.v8repl.safeProcess.v1");

const AMBIENT_CRYPTO = Object.freeze({
  ...nodeCrypto,
  subtle: globalThis.crypto?.subtle ?? (nodeCrypto.webcrypto as any)?.subtle,
  getRandomValues: typeof globalThis.crypto?.getRandomValues === "function"
    ? globalThis.crypto.getRandomValues.bind(globalThis.crypto)
    : (nodeCrypto.webcrypto as any)?.getRandomValues?.bind(nodeCrypto.webcrypto),
  randomUUID: nodeCrypto.randomUUID,
});

// Decorators imported from `./v8-tool-decorators.ts` (`decorateToolResult`, `decorateCollectionResult`, etc.).

function blockedFetch(): never {
  const err = new Error("Raw network access ('fetch') is disabled in read-only sandbox; use approved harness tools instead.") as NodeJS.ErrnoException;
  err.code = "ERR_READONLY_NETWORK_BLOCKED";
  throw err;
}

class BlockedWebSocket {
  constructor() {
    const err = new Error("Raw network access ('WebSocket') is disabled in read-only sandbox.") as NodeJS.ErrnoException;
    err.code = "ERR_READONLY_NETWORK_BLOCKED";
    throw err;
  }
}

function createSafeProcessProjection(defaultCwd: string): Record<string, unknown> {
  return Object.freeze({
    cwd: () => evalAls.getStore()?.cwd || defaultCwd,
    get env() {
      const store = evalAls.getStore();
      const envObj: Record<string, string | undefined> = { ...process.env };
      if (store?.dataPath) envObj.JEITO_DATA_PATH = store.dataPath;
      return Object.freeze(envObj);
    },
    platform: process.platform,
    arch: process.arch,
    version: process.version,
    versions: Object.freeze({ ...process.versions }),
    pid: process.pid,
    hrtime: process.hrtime,
    memoryUsage: () => process.memoryUsage(),
    nextTick: process.nextTick,
    uptime: () => process.uptime(),
  });
}

function scrubReadOnlyWorkerRealm(): void {
  for (const key of [
    "getBuiltinModule",
    "dlopen",
    "binding",
    "_linkedBinding",
    "loadEnvFile",
    "chdir",
    "kill",
    "_kill",
    "_debugProcess",
    "_debugEnd",
    "umask",
    "initgroups",
    "setuid",
    "setgid",
    "seteuid",
    "setegid",
    "setgroups",
  ] as const) {
    try {
      Object.defineProperty(process, key, {
        value: undefined,
        writable: false,
        enumerable: false,
        configurable: false,
      });
    } catch {
      try {
        delete (process as any)[key];
      } catch {}
    }
  }
  try {
    Object.defineProperty(globalThis, "fetch", {
      value: blockedFetch,
      writable: false,
      enumerable: true,
      configurable: false,
    });
  } catch {}
  try {
    Object.defineProperty(globalThis, "WebSocket", {
      value: BlockedWebSocket,
      writable: false,
      enumerable: false,
      configurable: false,
    });
  } catch {}
}

function resolveWithExtensions(basePath: string): string | null {
  try {
    if (REAL_FS.existsSync(basePath) && REAL_FS.statSync(basePath).isFile()) {
      return basePath;
    }
  } catch {}
  for (const ext of RESOLVE_EXTS) {
    const cand = basePath + ext;
    try {
      if (REAL_FS.existsSync(cand) && REAL_FS.statSync(cand).isFile()) return cand;
    } catch {}
  }
  // TypeScript ESM convention: `./foo.js` -> `./foo.ts` / `./foo.tsx` when `.js` doesn't exist
  if (/\.(?:m|c)?js$/i.test(basePath)) {
    const stem = basePath.replace(/\.(?:m|c)?js$/i, "");
    for (const ext of [".ts", ".tsx", ".mts", ".cts"]) {
      const cand = stem + ext;
      try {
        if (REAL_FS.existsSync(cand) && REAL_FS.statSync(cand).isFile()) return cand;
      } catch {}
    }
  }
  try {
    if (REAL_FS.existsSync(basePath) && REAL_FS.statSync(basePath).isDirectory()) {
      for (const ext of RESOLVE_EXTS) {
        const idx = join(basePath, `index${ext}`);
        if (REAL_FS.existsSync(idx) && REAL_FS.statSync(idx).isFile()) return idx;
      }
    }
  } catch {}
  return null;
}

function pickConditionalTarget(entry: unknown): string | null {
  if (typeof entry === "string") return entry;
  if (entry && typeof entry === "object" && !Array.isArray(entry)) {
    const rec = entry as Record<string, unknown>;
    for (const cond of ["import", "node", "default", "types"]) {
      const picked = pickConditionalTarget(rec[cond]);
      if (picked) return picked;
    }
  }
  return null;
}

function resolveHashSubpath(specifier: string, startDir: string): string | null {
  let dir = resolve(startDir);
  while (true) {
    const pkgPath = join(dir, "package.json");
    try {
      if (REAL_FS.existsSync(pkgPath) && REAL_FS.statSync(pkgPath).isFile()) {
        const pkg = JSON.parse(REAL_FS.readFileSync(pkgPath, "utf8"));
        const importsMap = pkg?.imports;
        if (importsMap && typeof importsMap === "object") {
          // Exact match first
          if (specifier in importsMap) {
            const target = pickConditionalTarget(importsMap[specifier]);
            if (target) {
              const abs = resolve(dir, target);
              return resolveWithExtensions(abs) ?? abs;
            }
          }
          // Wildcard pattern match (`#utils/*` -> `./src/utils/*.ts`)
          for (const [pattern, rawTarget] of Object.entries(importsMap)) {
            const starIdx = pattern.indexOf("*");
            if (starIdx === -1) continue;
            const prefix = pattern.slice(0, starIdx);
            const suffix = pattern.slice(starIdx + 1);
            if (specifier.startsWith(prefix) && specifier.endsWith(suffix) && specifier.length >= prefix.length + suffix.length) {
              const matched = specifier.slice(prefix.length, specifier.length - suffix.length);
              const target = pickConditionalTarget(rawTarget);
              if (target) {
                const expanded = target.replace(/\*/g, matched);
                const abs = resolve(dir, expanded);
                return resolveWithExtensions(abs) ?? abs;
              }
            }
          }
        }
        return null;
      }
    } catch {}
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

let cachedTs: typeof import("typescript") | null | undefined;
function getTypeScriptSync(): typeof import("typescript") | null {
  if (cachedTs !== undefined) return cachedTs;
  try {
    const req = createRequire(import.meta.url);
    const mod = req("typescript");
    cachedTs = ((mod as any).default ?? mod) || null;
  } catch {
    cachedTs = null;
  }
  return cachedTs ?? null;
}
async function loadTypeScriptLazy(): Promise<typeof import("typescript") | null> {
  return getTypeScriptSync();
}

function isNodeModulesPath(filePath: string): boolean {
  return /(?:^|[\\/])node_modules(?:[\\/]|$)/.test(filePath);
}

const LOCAL_IMPORT_RE =
  /(?:(?:import|export)\s+(?:[^"'`;]*?\s+from\s+)?|import\s*\(\s*|require\s*\(\s*)["']([^"'`\r\n]+)["']/g;
const MAX_DEP_DIGEST_FILES = 512;
const localImportsCache = new Map<string, { statSig: string; specs: string[] }>();

function stripJsCommentsForDepScan(src: string): string {
  return src.replace(
    /"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g,
    (m) => (m[0] === "/" ? " " : m),
  );
}

function getLocalImportSpecifiers(filePath: string, statSig: string, readOnly: boolean): string[] {
  const cached = localImportsCache.get(filePath);
  if (cached && cached.statSig === statSig) return cached.specs;
  const ext = extname(filePath).toLowerCase();
  if (!RESOLVE_EXTS.includes(ext) || ext === ".json") {
    localImportsCache.set(filePath, { statSig, specs: [] });
    return [];
  }
  if (readOnly && isResolvedSecretFsPath(filePath)) return [];
  let raw: string;
  try {
    raw = REAL_FS.readFileSync(filePath, "utf8");
  } catch {
    return [];
  }
  const cleaned = stripJsCommentsForDepScan(raw);
  const specs: string[] = [];
  const seen = new Set<string>();
  LOCAL_IMPORT_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = LOCAL_IMPORT_RE.exec(cleaned)) !== null) {
    const spec = m[1];
    if (spec && !seen.has(spec)) {
      seen.add(spec);
      specs.push(spec);
    }
  }
  localImportsCache.set(filePath, { statSig, specs });
  return specs;
}

function canonicalizeWorkspacePath(filePath: string): string {
  const abs = resolve(filePath);
  try {
    return REAL_FS.realpathSync.native(abs);
  } catch {
    // Walk up to the nearest existing ancestor so deleted/non-existent paths under symlinked roots
    // (e.g. macOS `/tmp` -> `/private/tmp`, `/var/folders` -> `/private/var/folders`) align with repo realpaths.
    const tail: string[] = [];
    let cur = abs;
    while (true) {
      const parent = dirname(cur);
      if (parent === cur) return abs;
      tail.unshift(basename(cur));
      cur = parent;
      try {
        return join(REAL_FS.realpathSync.native(cur), ...tail);
      } catch {}
    }
  }
}

function collectTransitiveWorkspaceDeps(entryFilePath: string, readOnly: boolean): Map<string, string> {
  const rootPath = canonicalizeWorkspacePath(entryFilePath);
  const visited = new Map<string, string>();
  const queue: string[] = [rootPath];

  while (queue.length > 0 && visited.size < MAX_DEP_DIGEST_FILES) {
    const cur = queue.shift()!;
    if (visited.has(cur) || isNodeModulesPath(cur)) continue;
    let st: fs.BigIntStats;
    try {
      st = REAL_FS.statSync(cur, { bigint: true });
    } catch {
      continue;
    }
    const statSig = `${st.mtimeNs}:${st.size}:${st.ino}`;
    visited.set(cur, statSig);

    const specs = getLocalImportSpecifiers(cur, statSig, readOnly);
    if (specs.length === 0) continue;
    const curDir = dirname(cur);
    for (const spec of specs) {
      let resolved: string | null = null;
      if (spec.startsWith("./") || spec.startsWith("../")) {
        const cleanRel = spec.split(/[?#]/, 1)[0]!;
        resolved = resolveWithExtensions(resolve(curDir, cleanRel));
      } else if (spec.startsWith("#")) {
        resolved = resolveHashSubpath(spec, curDir);
      } else if (
        !spec.startsWith("node:")
        && !spec.startsWith("data:")
        && !spec.startsWith("file:")
        && !spec.startsWith("http:")
        && !spec.startsWith("https:")
      ) {
        resolved = resolveAliasOrExtensionless(spec, curDir);
      }
      if (resolved) {
        const canon = canonicalizeWorkspacePath(resolved);
        if (!visited.has(canon) && !isNodeModulesPath(canon)) {
          queue.push(canon);
        }
      }
    }
  }

  return visited;
}

function computeWorkspaceDepDigest(entryFilePath: string, readOnly: boolean): string | null {
  const visited = collectTransitiveWorkspaceDeps(entryFilePath, readOnly);
  if (visited.size === 0) return null;
  const hash = createHash("sha256");
  const sortedPaths = [...visited.keys()].sort();
  for (const p of sortedPaths) {
    hash.update(p);
    hash.update("\0");
    hash.update(visited.get(p)!);
    hash.update("\n");
  }
  return hash.digest("hex").slice(0, 16);
}

function withWorkspaceMtimeUrl(filePath: string, readOnly: boolean): string {
  const canonPath = canonicalizeWorkspacePath(filePath);
  const baseUrl = pathToFileURL(canonPath).href;
  if (isNodeModulesPath(canonPath)) return baseUrl;
  const digest = computeWorkspaceDepDigest(canonPath, readOnly);
  return digest ? `${baseUrl}?m=${digest}` : baseUrl;
}

let hooksInstalled = false;
let workerBenchDir: string | undefined;
const workerLabRoots = new Map<string, string>();
const gitRootCache = new Map<string, string | null>();
const gitTreeObjectCache = new Map<string, string | null>();
const VALID_WORLD_GIT_REF_RE = /^[A-Za-z0-9._/@^~:-]{1,128}$/;
const FULL_GIT_SHA_RE = /^[0-9a-f]{40}$/i;

function invalidateEvalGitRefCache(): void {
  evalAls.getStore()?.gitRefShaCache?.clear();
}

function resolveGitCommitSha(repoRoot: string, ref: string): string {
  if (!ref || ref.startsWith("-") || !VALID_WORLD_GIT_REF_RE.test(ref) || ref.includes("..")) {
    throw new Error(`Invalid git rev in import specifier: '${ref}'`);
  }
  if (FULL_GIT_SHA_RE.test(ref)) {
    return ref.toLowerCase();
  }
  const active = evalAls.getStore();
  const cacheKey = `${repoRoot}\0${ref}`;
  if (active?.gitRefShaCache?.has(cacheKey)) {
    return active.gitRefShaCache.get(cacheKey)!;
  }
  let resolved = "";
  try {
    resolved = execFileSync("git", ["rev-parse", "--verify", `${ref}^{commit}`], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    try {
      resolved = execFileSync("git", ["rev-parse", "--verify", `${ref}^{tree}`], {
        cwd: repoRoot,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {
      resolved = "";
    }
  }
  if (!resolved) return ref;
  const canonical = resolved.toLowerCase();
  if (active) {
    active.gitRefShaCache ??= new Map();
    active.gitRefShaCache.set(cacheKey, canonical);
  }
  return canonical;
}

function resolveWorldTagForCwd(tag: WorldSpecifierTag | null, cwd: string): WorldSpecifierTag | null {
  if (!tag || !tag.rev || tag.rev.startsWith("@lab") || FULL_GIT_SHA_RE.test(tag.rev)) {
    return tag;
  }
  const gitRoot = resolveGitRootCached(cwd);
  if (!gitRoot) return tag;
  const resolvedRev = resolveGitCommitSha(gitRoot, tag.rev);
  return resolvedRev === tag.rev ? tag : { ...tag, rev: resolvedRev };
}

interface WorldSpecifierTag {
  rev?: string;
  patchId?: string;
  patchVer?: string;
}

function parseWorldTagFromQuery(queryOrUrl?: string): WorldSpecifierTag | null {
  if (!queryOrUrl) return null;
  const qIdx = queryOrUrl.indexOf("?");
  if (qIdx < 0) return null;
  try {
    const sp = new URLSearchParams(queryOrUrl.slice(qIdx + 1));
    const rev = sp.get("rev") || undefined;
    const patchId = sp.get("__jeito_patch") || undefined;
    const patchVer = sp.get("__jeito_pv") || undefined;
    if (!rev && !patchId) return null;
    return { ...(rev ? { rev } : {}), ...(patchId ? { patchId } : {}), ...(patchVer ? { patchVer } : {}) };
  } catch {
    return null;
  }
}

function buildWorldTaggedFileUrl(filePath: string, tag: WorldSpecifierTag, readOnly = false): string {
  const canonPath = canonicalizeWorkspacePath(filePath);
  const u = pathToFileURL(canonPath);
  if (tag.patchId) {
    u.searchParams.set("__jeito_patch", tag.patchId);
    if (tag.patchVer) u.searchParams.set("__jeito_pv", tag.patchVer);
  } else if (tag.rev) {
    u.searchParams.set("rev", tag.rev);
    if (tag.rev.startsWith("@lab") && !isNodeModulesPath(canonPath)) {
      const digest = computeWorkspaceDepDigest(canonPath, readOnly);
      if (digest) u.searchParams.set("m", digest);
    }
  }
  return u.href;
}

function resolveGitRootCached(dir: string): string | null {
  const canon = canonicalizeWorkspacePath(dir);
  if (gitRootCache.has(canon)) return gitRootCache.get(canon)!;
  try {
    const out = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: canon,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const root = out ? canonicalizeWorkspacePath(out) : null;
    gitRootCache.set(canon, root);
    return root;
  } catch {
    gitRootCache.set(canon, null);
    return null;
  }
}

function readGitShowCached(repoRoot: string, ref: string, repoRelPath: string): string | null {
  if (!ref || ref.startsWith("-") || !VALID_WORLD_GIT_REF_RE.test(ref) || ref.includes("..")) {
    throw new Error(`Invalid git rev in import specifier: '${ref}'`);
  }
  const resolvedRef = resolveGitCommitSha(repoRoot, ref);
  const normRel = repoRelPath.replace(/\\/g, "/").replace(/^\.\//, "");
  const key = `${repoRoot}\0${resolvedRef}\0${normRel}`;
  if (gitTreeObjectCache.has(key)) return gitTreeObjectCache.get(key)!;
  try {
    const content = execFileSync("git", ["show", `${resolvedRef}:${normRel}`], {
      cwd: repoRoot,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (gitTreeObjectCache.size > 512) gitTreeObjectCache.clear();
    gitTreeObjectCache.set(key, content);
    return content;
  } catch {
    gitTreeObjectCache.set(key, null);
    return null;
  }
}

function resolveGitPathWithExtensions(repoRoot: string, ref: string, absBasePath: string): string | null {
  const tryPath = (candidateAbs: string): string | null => {
    const canonCandidate = canonicalizeWorkspacePath(candidateAbs);
    const rel = relative(repoRoot, canonCandidate).replace(/\\/g, "/");
    if (!rel || rel.startsWith("..")) return null;
    return readGitShowCached(repoRoot, ref, rel) !== null ? canonCandidate : null;
  };
  const direct = tryPath(absBasePath);
  if (direct) return direct;
  for (const ext of RESOLVE_EXTS) {
    const hit = tryPath(`${absBasePath}${ext}`);
    if (hit) return hit;
  }
  for (const ext of RESOLVE_EXTS) {
    const hit = tryPath(join(absBasePath, `index${ext}`));
    if (hit) return hit;
  }
  return null;
}

function mapPathIntoLabRoot(filePath: string, rev: string, baseCwd: string): string | null {
  const branch = rev === "@lab" ? "default" : rev.slice(5).trim();
  const labRoot = workerLabRoots.get(branch);
  if (!labRoot) return null;
  const canonFile = canonicalizeWorkspacePath(filePath);
  const canonLab = canonicalizeWorkspacePath(labRoot);
  if (isInsideDirPath(canonFile, canonLab)) return canonFile;
  const canonCwd = canonicalizeWorkspacePath(baseCwd);
  const rel = relative(canonCwd, canonFile);
  if (rel.startsWith("..")) return null;
  return join(canonLab, rel);
}

function transpileVirtualModuleSource(raw: string, filePath: string): { format: "module" | "commonjs"; source: string } {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".json") {
    return { format: "module", source: `export default ${raw.trim() || "null"};\n` };
  }
  if (ext === ".css" || ext === ".scss" || ext === ".sass" || ext === ".less" || ext === ".styl" || ext === ".svg" || ext === ".png") {
    return { format: "module", source: `export default {};\n` };
  }
  if (ext === ".tsx" || ext === ".jsx") {
    const req = createRequire(import.meta.url);
    const tsMod = req("typescript");
    const out = tsMod.transpileModule(raw, {
      fileName: filePath,
      compilerOptions: {
        module: tsMod.ModuleKind.ESNext,
        target: tsMod.ScriptTarget.ES2022,
        jsx: tsMod.JsxEmit.ReactJSX,
        esModuleInterop: true,
      },
    });
    return { format: "module", source: out.outputText };
  }
  if (ext === ".cts") {
    const req = createRequire(import.meta.url);
    const tsMod = req("typescript");
    const out = tsMod.transpileModule(raw, {
      fileName: filePath,
      compilerOptions: {
        module: tsMod.ModuleKind.CommonJS,
        target: tsMod.ScriptTarget.ES2022,
        esModuleInterop: true,
      },
    });
    return { format: "commonjs", source: out.outputText };
  }
  if (ext === ".ts" || ext === ".mts") {
    try {
      return { format: "module", source: stripTypeScriptTypes(raw, { mode: "strip" }) };
    } catch (err: any) {
      if (err?.code === "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX") {
        return { format: "module", source: stripTypeScriptTypes(raw, { mode: "transform" }) };
      }
      throw err;
    }
  }
  return { format: ext === ".cjs" ? "commonjs" : "module", source: raw };
}
function isInsideDirPath(filePath: string, dirPath: string): boolean {
  const normFile = canonicalizeWorkspacePath(filePath);
  const normDir = canonicalizeWorkspacePath(dirPath);
  return normFile === normDir || normFile.startsWith(normDir.endsWith(sep) ? normDir : normDir + sep);
}

function installWorkerLoaderHooks(readOnly: boolean, defaultCwd: string, benchDir?: string): void {
  if (benchDir) workerBenchDir = resolve(benchDir);
  if (hooksInstalled) return;
  hooksInstalled = true;

  if (readOnly) {
    (globalThis as any)[GUARDED_FS_SYM] = READONLY_GUARDED_FS;
    (globalThis as any)[GUARDED_FS_PROMISES_SYM] = READONLY_GUARDED_FS_PROMISES;
    (globalThis as any)[SAFE_PROCESS_SYM] = createSafeProcessProjection(defaultCwd);
  } else {
    // Register resilient loader FIRST (LIFO) so `.tsx`/`.jsx`/`.css`/`.cts`, `tsconfig` paths,
    // virtual `react/jsx-runtime`, and `?__jeito_probe=<sym>` work seamlessly inside the V8 REPL!
    installResilientLoader(defaultCwd);
  }

  registerHooks({
    resolve(specifier, context, nextResolve) {
      const activeCwd = evalAls.getStore()?.cwd || defaultCwd;
      const explicitWorldTag = parseWorldTagFromQuery(specifier);
      const parentWorldTag = parseWorldTagFromQuery(context.parentURL);
      const worldTag = resolveWorldTagForCwd(explicitWorldTag ?? parentWorldTag, activeCwd);
      if (!readOnly && specifier.includes("__jeito_probe=")) {
        const effectiveCtx = context.parentURL?.includes("v8-repl-worker.ts")
          ? { ...context, parentURL: pathToFileURL(join(activeCwd, "__repl__.ts")).href }
          : context;
        return resilientResolveHook(specifier, effectiveCtx, nextResolve);
      }
      if (readOnly) {
        if (specifier === "fs" || specifier === "node:fs") {
          return { shortCircuit: true, url: "jeito-ro-fs:fs", format: "module" };
        }
        if (specifier === "fs/promises" || specifier === "node:fs/promises") {
          return { shortCircuit: true, url: "jeito-ro-fs:fs-promises", format: "module" };
        }
        if (specifier === "process" || specifier === "node:process") {
          return { shortCircuit: true, url: "jeito-ro-process:process", format: "module" };
        }
        if (isBuiltinSpecifier(specifier) && !READONLY_ALLOWED_BUILTINS.has(specifier)) {
          const err = new Error(`Module '${specifier}' is blocked in read-only sandbox`) as NodeJS.ErrnoException;
          err.code = "ERR_READONLY_MODULE_BLOCKED";
          throw err;
        }
      }

      // Uniform canonical `?m=<transitiveDigest>` URL for all local workspace `file://` modules (excluding node_modules)
      // so direct REPL imports and transitive module imports share one canonical module identity and bust together on edits.
      if (specifier.startsWith("file://")) {
        const fp = fileURLToPath(specifier.split("?")[0]!);
        if (readOnly && isResolvedSecretFsPath(fp)) {
          const err = new Error(`Importing secret path is blocked in read-only sandbox: ${fp}`) as NodeJS.ErrnoException;
          err.code = "ERR_SECRET_PATH_BLOCKED";
          throw err;
        }
        const ext = extname(fp).toLowerCase();
        if (worldTag && !isNodeModulesPath(fp)) {
          const worldFile = worldTag.rev?.startsWith("@lab")
            ? (mapPathIntoLabRoot(fp, worldTag.rev, activeCwd) ?? fp)
            : fp;
          const taggedUrl = buildWorldTaggedFileUrl(worldFile, worldTag, readOnly);
          return { shortCircuit: true, url: taggedUrl, format: ext === ".cts" || ext === ".cjs" ? "commonjs" : "module" };
        }
        const canonicalUrl = withWorkspaceMtimeUrl(fp, readOnly);
        if (readOnly && (ext === ".ts" || ext === ".mts" || ext === ".tsx" || ext === ".jsx" || ext === ".mjs" || ext === ".js")) {
          // Short-circuit in `--permission` mode so Node never walks parent dirs above `--allow-fs-read`
          return { shortCircuit: true, url: canonicalUrl, format: "module" };
        }
        if (ext === ".tsx" || ext === ".jsx") {
          return { shortCircuit: true, url: canonicalUrl, format: "module" };
        }
        if (!readOnly && (ext === ".css" || ext === ".scss" || ext === ".sass" || ext === ".less" || ext === ".styl" || ext === ".svg" || ext === ".png" || ext === ".cts")) {
          return { shortCircuit: true, url: canonicalUrl, format: ext === ".cts" ? "commonjs" : "module" };
        }
        if (canonicalUrl !== specifier) {
          const nextRes = nextResolve(canonicalUrl, context);
          return nextRes && typeof nextRes === "object" ? { ...nextRes, url: canonicalUrl } : nextRes;
        }
        if (!isNodeModulesPath(fp)) {
          const nextRes = nextResolve(specifier, context);
          return nextRes && typeof nextRes === "object" ? { ...nextRes, url: canonicalUrl } : nextRes;
        }
      }

      // Extensionless relative TS/TSX resolution for modules imported by user code
      if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL?.startsWith("file:")) {
        const parentFile = fileURLToPath(context.parentURL.split("?")[0]!);
        const parentDir = dirname(parentFile);
        const cleanRel = specifier.split("?")[0]!;
        const candidateAbs = resolve(parentDir, cleanRel);
        let resolved: string | null = null;
        if (worldTag?.patchId) {
          resolved = resolveVirtualPatchPath(worldTag.patchId, candidateAbs) ?? resolveWithExtensions(candidateAbs);
        } else if (worldTag?.rev && worldTag.rev.startsWith("@lab")) {
          const mapped = mapPathIntoLabRoot(candidateAbs, worldTag.rev, activeCwd);
          resolved = mapped ? resolveWithExtensions(mapped) : resolveWithExtensions(candidateAbs);
        } else if (worldTag?.rev) {
          const gitRoot = resolveGitRootCached(activeCwd);
          resolved = (gitRoot ? resolveGitPathWithExtensions(gitRoot, worldTag.rev, candidateAbs) : null)
            ?? resolveWithExtensions(candidateAbs);
        } else {
          resolved = resolveWithExtensions(candidateAbs);
        }
        // When a promoted helper inside $S/bench/*.ts imports `./foo` or `../foo` not found in $S/bench/,
        // fall back cleanly to resolving against active `cwd` (<repo>/foo)!
        const activeBenchDir = evalAls.getStore()?.benchDir || workerBenchDir;
        if (!resolved && activeBenchDir && isInsideDirPath(parentFile, activeBenchDir)) {
          const activeCwd = evalAls.getStore()?.cwd || defaultCwd;
          resolved = resolveWithExtensions(resolve(activeCwd, cleanRel));
        }
        if (resolved) {
          if (readOnly && isResolvedSecretFsPath(resolved)) {
            const err = new Error(`Importing secret path is blocked in read-only sandbox: ${resolved}`) as NodeJS.ErrnoException;
            err.code = "ERR_SECRET_PATH_BLOCKED";
            throw err;
          }
          if (!isNodeModulesPath(resolved)) {
            evalAls.getStore()?.readPaths.add(canonicalizeWorkspacePath(resolved));
          }
          const ext = extname(resolved).toLowerCase();
          if (worldTag && !isNodeModulesPath(resolved)) {
            const worldFile = worldTag.rev?.startsWith("@lab")
              ? (mapPathIntoLabRoot(resolved, worldTag.rev, activeCwd) ?? resolved)
              : resolved;
            const taggedUrl = buildWorldTaggedFileUrl(worldFile, worldTag, readOnly);
            return {
              shortCircuit: true,
              url: taggedUrl,
              format: ext === ".cts" || ext === ".cjs" ? "commonjs" : "module",
            };
          }
          const canonicalUrl = withWorkspaceMtimeUrl(resolved, readOnly);
          return {
            shortCircuit: true,
            url: canonicalUrl,
            ...(readOnly || ext === ".tsx" || ext === ".jsx" || ext === ".css" || ext === ".scss" || ext === ".sass" || ext === ".less" || ext === ".styl" || ext === ".svg" || ext === ".png"
              ? { format: "module" }
              : ext === ".cts"
                ? { format: "commonjs" }
                : {}),
          };
        }
      }

      // `#subpath` resolution inside workspace modules
      if (specifier.startsWith("#") && context.parentURL?.startsWith("file:")) {
        const parentDir = dirname(fileURLToPath(context.parentURL.split("?")[0]!));
        const bareHash = specifier.split("?")[0]!;
        const resolved = resolveHashSubpath(bareHash, parentDir);
        if (resolved) {
          if (readOnly && isResolvedSecretFsPath(resolved)) {
            const err = new Error(`Importing secret path is blocked in read-only sandbox: ${resolved}`) as NodeJS.ErrnoException;
            err.code = "ERR_SECRET_PATH_BLOCKED";
            throw err;
          }
          const ext = extname(resolved).toLowerCase();
          if (worldTag && !isNodeModulesPath(resolved)) {
            const worldFile = worldTag.rev?.startsWith("@lab")
              ? (mapPathIntoLabRoot(resolved, worldTag.rev, activeCwd) ?? resolved)
              : resolved;
            const taggedUrl = buildWorldTaggedFileUrl(worldFile, worldTag, readOnly);
            return { shortCircuit: true, url: taggedUrl, format: ext === ".cts" || ext === ".cjs" ? "commonjs" : "module" };
          }
          const canonicalUrl = withWorkspaceMtimeUrl(resolved, readOnly);
          return {
            shortCircuit: true,
            url: canonicalUrl,
            ...(readOnly || ext === ".tsx" || ext === ".jsx" ? { format: "module" } : {}),
          };
        }
      }

      const effectiveCtx = !readOnly && (!context.parentURL || context.parentURL.includes("v8-repl-worker.ts"))
        ? { ...context, parentURL: pathToFileURL(join(activeCwd, "__repl__.ts")).href }
        : context;
      const res = nextResolve(specifier, effectiveCtx);
      if (readOnly && isBuiltinSpecifier(res.url)) {
        if (res.url === "node:fs" || res.url === "fs") {
          return { shortCircuit: true, url: "jeito-ro-fs:fs", format: "module" };
        }
        if (res.url === "node:fs/promises" || res.url === "fs/promises") {
          return { shortCircuit: true, url: "jeito-ro-fs:fs-promises", format: "module" };
        }
        if (res.url === "node:process" || res.url === "process") {
          return { shortCircuit: true, url: "jeito-ro-process:process", format: "module" };
        }
        if (!READONLY_ALLOWED_BUILTINS.has(res.url)) {
          const err = new Error(`Module '${res.url}' is blocked in read-only sandbox`) as NodeJS.ErrnoException;
          err.code = "ERR_READONLY_MODULE_BLOCKED";
          throw err;
        }
      }
      if (res.url.startsWith("file:")) {
        const fp = fileURLToPath(res.url.split("?")[0]!);
        if (!isNodeModulesPath(fp)) {
          if (worldTag) {
            const worldFile = worldTag.rev?.startsWith("@lab")
              ? (mapPathIntoLabRoot(fp, worldTag.rev, activeCwd) ?? fp)
              : fp;
            const taggedUrl = buildWorldTaggedFileUrl(worldFile, worldTag, readOnly);
            const ext = extname(fp).toLowerCase();
            return { ...res, shortCircuit: true, url: taggedUrl, format: ext === ".cts" || ext === ".cjs" ? "commonjs" : "module" };
          }
          const canonicalUrl = withWorkspaceMtimeUrl(fp, readOnly);
          if (canonicalUrl !== res.url) {
            return { ...res, url: canonicalUrl };
          }
        }
      }
      return res;
    },
    load(url, context, nextLoad) {
      if (url === "jeito-ro-fs:fs") {
        const keys = Object.keys(GUARDED_FS).filter((k) => /^[A-Za-z_$][\w$]*$/.test(k) && k !== "default");
        const source = [
          `const __fs = globalThis[Symbol.for("jeito.v8repl.guardedFs.v1")];`,
          `export default __fs;`,
          ...keys.map((k) => `export const ${k} = __fs.${k};`),
        ].join("\n");
        return { shortCircuit: true, format: "module", source };
      }
      if (url === "jeito-ro-fs:fs-promises") {
        const keys = Object.keys(GUARDED_FS_PROMISES).filter((k) => /^[A-Za-z_$][\w$]*$/.test(k) && k !== "default");
        const source = [
          `const __fsp = globalThis[Symbol.for("jeito.v8repl.guardedFsPromises.v1")];`,
          `export default __fsp;`,
          ...keys.map((k) => `export const ${k} = __fsp.${k};`),
        ].join("\n");
        return { shortCircuit: true, format: "module", source };
      }
      if (url === "jeito-ro-process:process") {
        const safeProc = (globalThis as any)[SAFE_PROCESS_SYM] as Record<string, unknown>;
        const keys = Object.keys(safeProc).filter((k) => /^[A-Za-z_$][\w$]*$/.test(k) && k !== "default");
        const source = [
          `const __proc = globalThis[Symbol.for("jeito.v8repl.safeProcess.v1")];`,
          `export default __proc;`,
          ...keys.map((k) => `export const ${k} = __proc.${k};`),
        ].join("\n");
        return { shortCircuit: true, format: "module", source };
      }

      if (url.startsWith("file:")) {
        const filePath = fileURLToPath(url.split("?")[0]!);
        if (readOnly && isResolvedSecretFsPath(filePath)) {
          const err = new Error(`Loading secret path is blocked in read-only sandbox: ${filePath}`) as NodeJS.ErrnoException;
          err.code = "ERR_SECRET_PATH_BLOCKED";
          throw err;
        }
        const worldTag = parseWorldTagFromQuery(url);
        if (worldTag && !isNodeModulesPath(filePath)) {
          const activeCwd = evalAls.getStore()?.cwd || defaultCwd;
          if (worldTag.patchId) {
            const entry = getPatchOverlayEntry(worldTag.patchId, filePath);
            let raw: string;
            if (entry.found) {
              if (entry.content === null) {
                const err = new Error(`File deleted in patch '${worldTag.patchId}': ${filePath}`) as NodeJS.ErrnoException;
                err.code = "ENOENT";
                throw err;
              }
              raw = entry.content;
            } else {
              raw = REAL_FS.readFileSync(filePath, "utf8");
            }
            const out = transpileVirtualModuleSource(raw, filePath);
            return { shortCircuit: true, format: out.format, source: out.source };
          }
          if (worldTag.rev) {
            if (worldTag.rev.startsWith("@lab")) {
              const mapped = mapPathIntoLabRoot(filePath, worldTag.rev, activeCwd) ?? filePath;
              const raw = REAL_FS.readFileSync(mapped, "utf8");
              const out = transpileVirtualModuleSource(raw, mapped);
              return { shortCircuit: true, format: out.format, source: out.source };
            }
            const gitRoot = resolveGitRootCached(activeCwd);
            if (!gitRoot) {
              throw new Error(`Cannot load '${filePath}?rev=${worldTag.rev}': not inside a git repository`);
            }
            const rel = relative(gitRoot, canonicalizeWorkspacePath(filePath)).replace(/\\/g, "/");
            const raw = readGitShowCached(gitRoot, worldTag.rev, rel);
            if (raw === null) {
              const err = new Error(`Git object not found: ${worldTag.rev}:${rel}`) as NodeJS.ErrnoException;
              err.code = "ENOENT";
              throw err;
            }
            const out = transpileVirtualModuleSource(raw, filePath);
            return { shortCircuit: true, format: out.format, source: out.source };
          }
        }
        const ext = extname(filePath).toLowerCase();
        if (ext === ".ts" || ext === ".mts") {
          if (readOnly) {
            // Load & strip directly so Node ESM doesn't walk parent dirs outside `--allow-fs-read` for package.json
            const raw = REAL_FS.readFileSync(filePath, "utf8");
            let jsOut: string;
            try {
              jsOut = stripTypeScriptTypes(raw, { mode: "strip" });
            } catch (err: any) {
              if (err?.code === "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX") {
                jsOut = stripTypeScriptTypes(raw, { mode: "transform" });
              } else {
                throw err;
              }
            }
            return { shortCircuit: true, format: "module", source: jsOut };
          }
          try {
            return nextLoad(url, context);
          } catch (err: any) {
            if (err?.code === "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX") {
              const raw = REAL_FS.readFileSync(filePath, "utf8");
              const jsOut = stripTypeScriptTypes(raw, { mode: "transform" });
              return { shortCircuit: true, format: "module", source: jsOut };
            }
            throw err;
          }
        }
        if (ext === ".tsx" || ext === ".jsx") {
          if (!readOnly) {
            return resilientLoadHook(url, context, nextLoad);
          }
          const raw = REAL_FS.readFileSync(filePath, "utf8");
          // Synchronous require for TS inside sync load hook
          const req = createRequire(import.meta.url);
          const tsMod = req("typescript");
          const out = tsMod.transpileModule(raw, {
            fileName: filePath,
            compilerOptions: {
              module: tsMod.ModuleKind.ESNext,
              target: tsMod.ScriptTarget.ES2022,
              jsx: tsMod.JsxEmit.ReactJSX,
              esModuleInterop: true,
            },
          });
          return { shortCircuit: true, format: "module", source: out.outputText };
        }
        if (!readOnly && (ext === ".css" || ext === ".scss" || ext === ".sass" || ext === ".less" || ext === ".styl" || ext === ".svg" || ext === ".png" || ext === ".cts")) {
          return resilientLoadHook(url, context, nextLoad);
        }
      }
      return nextLoad(url, context);
    },
  });
}

async function resolveAndImport(
  specifier: string,
  defaultCwd: string,
  defaultSessionDir: string | undefined,
  readOnly: boolean,
  opts?: {
    patchId?: string;
    patchVersion?: number;
    refreshLabRoots?: () => Promise<void>;
  },
): Promise<any> {
  const active = evalAls.getStore();
  const cwd = active?.cwd || defaultCwd;
  const sessionDir = active?.sessionDir || defaultSessionDir;
  const rawWorldTag = opts?.patchId
    ? { patchId: opts.patchId, patchVer: String(opts.patchVersion ?? 1) }
    : parseWorldTagFromQuery(specifier);
  const specWorldTag = resolveWorldTagForCwd(rawWorldTag, cwd);
  const qIdxTop = specifier.indexOf("?");
  const bareSpecifierTop = qIdxTop >= 0 ? specifier.slice(0, qIdxTop) : specifier;
  const querySuffixTop = qIdxTop >= 0 ? specifier.slice(qIdxTop) : "";
  if (specWorldTag?.rev && specWorldTag.rev.startsWith("@lab")) {
    const branch = specWorldTag.rev === "@lab" ? "default" : specWorldTag.rev.slice(5).trim();
    const cachedLabRoot = workerLabRoots.get(branch);
    if ((!cachedLabRoot || !REAL_FS.existsSync(cachedLabRoot)) && opts?.refreshLabRoots) {
      await opts.refreshLabRoots();
    }
  }

  if (readOnly) {
    if (specifier === "fs" || specifier === "node:fs") {
      return Object.freeze({ ...READONLY_GUARDED_FS, default: READONLY_GUARDED_FS });
    }
    if (specifier === "fs/promises" || specifier === "node:fs/promises") {
      return Object.freeze({ ...READONLY_GUARDED_FS_PROMISES, default: READONLY_GUARDED_FS_PROMISES });
    }
    if (specifier === "process" || specifier === "node:process") {
      const safeProc = ((globalThis as any)[SAFE_PROCESS_SYM] ?? createSafeProcessProjection(defaultCwd)) as Record<string, unknown>;
      return Object.freeze({ ...safeProc, default: safeProc });
    }
    if (isBuiltinSpecifier(specifier) && !READONLY_ALLOWED_BUILTINS.has(specifier)) {
      const err = new Error(`Module '${specifier}' is blocked in read-only sandbox`) as NodeJS.ErrnoException;
      err.code = "ERR_READONLY_MODULE_BLOCKED";
      throw err;
    }
  }

  // Built-in Node modules
  if (specifier === "sqlite") specifier = "node:sqlite";
  if (specifier === "node:assert/strict" || specifier === "assert/strict") {
    return V8_ASSERT_STRICT_MODULE;
  }
  if (specifier === "node:assert" || specifier === "assert") {
    return V8_ASSERT_LOOSE_MODULE;
  }
  if (specifier.startsWith("node:") || isBuiltin(specifier)) {
    return await import(specifier);
  }

  let targetPath: string | null = null;

  // `$S/...` session mount resolution
  if (specifier === "$WORK" || specifier.startsWith("$WORK/")) {
    const bDir = active?.benchDir || (sessionDir ? join(sessionDir, "bench") : undefined);
    if (!bDir) {
      throw new Error(`Cannot import '${specifier}': benchDir ($WORK) is not configured for this REPL worker`);
    }
    const rel = specifier.length > 5 ? specifier.slice(6) : "";
    const candidate = join(bDir, rel);
    targetPath = resolveWithExtensions(candidate) ?? candidate;
  } else if (specifier === "$S" || specifier.startsWith("$S/")) {
    if (!sessionDir) {
      throw new Error(`Cannot import '${specifier}': sessionDir ($S) is not configured for this REPL worker`);
    }
    const rel = specifier.length > 2 ? specifier.slice(3) : "";
    const candidate = join(sessionDir, rel);
    targetPath = resolveWithExtensions(candidate) ?? candidate;
  } else if (specifier.startsWith("~/")) {
    const candidate = join(homedir(), specifier.slice(2));
    targetPath = resolveWithExtensions(candidate) ?? candidate;
  } else if (bareSpecifierTop.startsWith("#")) {
    targetPath = resolveHashSubpath(bareSpecifierTop, cwd);
    if (!targetPath) {
      // Fallback to Node native `#subpath` resolution via createRequire
      const req = createRequire(join(cwd, "__repl__.mjs"));
      targetPath = req.resolve(bareSpecifierTop);
    }
  } else if (bareSpecifierTop.startsWith("./") || bareSpecifierTop.startsWith("../") || isAbsolute(bareSpecifierTop)) {
    const abs = isAbsolute(bareSpecifierTop) ? bareSpecifierTop : resolve(cwd, bareSpecifierTop);
    if (specWorldTag?.patchId) {
      targetPath = resolveVirtualPatchPath(specWorldTag.patchId, abs) ?? resolveWithExtensions(abs) ?? abs;
    } else if (specWorldTag?.rev && specWorldTag.rev.startsWith("@lab")) {
      const mapped = mapPathIntoLabRoot(abs, specWorldTag.rev, cwd);
      targetPath = (mapped ? resolveWithExtensions(mapped) : null) ?? resolveWithExtensions(abs) ?? (mapped ?? abs);
    } else if (specWorldTag?.rev) {
      const gitRoot = resolveGitRootCached(cwd);
      targetPath = (gitRoot ? resolveGitPathWithExtensions(gitRoot, specWorldTag.rev, abs) : null)
        ?? resolveWithExtensions(abs)
        ?? abs;
    } else {
      targetPath = resolveWithExtensions(abs) ?? abs;
    }
    if (querySuffixTop && !readOnly && querySuffixTop.includes("__jeito_probe=")) {
      return await import(`${pathToFileURL(targetPath).href}${querySuffixTop}`);
    }
  } else if (bareSpecifierTop.startsWith("file://")) {
    const rawFileTarget = fileURLToPath(bareSpecifierTop);
    targetPath = rawFileTarget.endsWith(".js") || rawFileTarget.endsWith(".mjs") || rawFileTarget.endsWith(".cjs")
      ? (resolveWithExtensions(rawFileTarget) ?? resolveWithExtensions(rawFileTarget.replace(/\.(?:m|c)?js$/i, "")) ?? rawFileTarget)
      : (resolveWithExtensions(rawFileTarget) ?? rawFileTarget);
  } else {
    // Check tsconfig.json paths alias (e.g. `@/utils`) before node_modules resolution
    const aliasTarget = resolveAliasOrExtensionless(bareSpecifierTop, cwd);
    if (aliasTarget) {
      targetPath = aliasTarget;
    } else {
      // Package specifier resolved relative to per-call `cwd`
      const req = createRequire(join(cwd, "__repl__.mjs"));
      try {
        targetPath = req.resolve(bareSpecifierTop);
      } catch {
        // Last resort: direct ESM import
        return await import(specifier);
      }
    }
  }

  if (readOnly && targetPath && isResolvedSecretFsPath(targetPath, cwd)) {
    const err = new Error(`Importing secret path is blocked in read-only sandbox: ${targetPath}`) as NodeJS.ErrnoException;
    err.code = "ERR_SECRET_PATH_BLOCKED";
    throw err;
  }

  if (!targetPath) {
    return await import(specifier);
  }

  if (!isNodeModulesPath(targetPath)) {
    const canonTarget = canonicalizeWorkspacePath(targetPath);
    active?.readPaths.add(canonTarget);
    if (active) {
      const deps = collectTransitiveWorkspaceDeps(canonTarget, readOnly);
      for (const depPath of deps.keys()) {
        active.readPaths.add(depPath);
      }
    }
  }

  const ext = extname(targetPath).toLowerCase();
  if (ext === ".json" && !specWorldTag) {
    const parsed = JSON.parse(REAL_FS.readFileSync(targetPath, "utf8"));
    return { default: parsed, ...(parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}) };
  }

  // Ensure TS compiler is available if importing .tsx/.jsx
  if (ext === ".tsx" || ext === ".jsx") {
    await loadTypeScriptLazy();
  }

  // Virtual world (`?rev=...` / `?__jeito_patch=...&__jeito_pv=...`) bypasses live disk cache cleanly
  if (specWorldTag) {
    const taggedUrl = buildWorldTaggedFileUrl(targetPath, specWorldTag, readOnly);
    return await import(taggedUrl);
  }
  // Canonical `?m=<mtimeMs>` cache-busting is applied uniformly inside `registerHooks.resolve()`.
  const mod = await import(pathToFileURL(targetPath).href);
  return mod;
}

// ---------------------------------------------------------------------------
// Value Serialization (IPC-safe, respects `.toJSON()`, handles Map/Set/BigInt/cycles)
// ---------------------------------------------------------------------------

const DUAL_ARRAY_TARGET_SYM = Symbol.for("jeito.dualArrayTarget");
const DUAL_VALUE_TARGET_SYM = Symbol.for("jeito.dualValueTarget");

function toIpcSafeValue(value: unknown, seen = new WeakSet<object>(), depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactSecretsText(value);
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  if (typeof value === "boolean") return value;
  if (typeof value === "bigint") return `${value.toString()}n`;
  if (typeof value === "symbol") return value.toString();
  if (typeof value === "function") {
    const dualArr = (value as any)[DUAL_ARRAY_TARGET_SYM];
    if (Array.isArray(dualArr)) {
      return toIpcSafeValue(dualArr, seen, depth + 1);
    }
    const dualBox = (value as any)[DUAL_VALUE_TARGET_SYM];
    if (dualBox && typeof dualBox === "object" && "value" in dualBox) {
      return toIpcSafeValue((dualBox as { value: unknown }).value, seen, depth + 1);
    }
    return `[Function: ${(value as Function).name || "anonymous"}]`;
  }

  if (depth > 12) return "[MaxDepth]";
  const obj = value as object;
  if (seen.has(obj)) return "[Circular]";
  seen.add(obj);
  try {
    if (isDate(value)) {
      const d = value as Date;
      return Number.isNaN(d.getTime()) ? "Invalid Date" : d.toISOString();
    }
    if (isRegExp(value)) return (value as RegExp).toString();
    if (isNativeError(value) || value instanceof Error) {
      const err = value as Error;
      return { name: err.name, message: redactSecretsText(err.message), stack: err.stack ? redactSecretsText(err.stack) : undefined };
    }
    if (Buffer.isBuffer(value)) {
      return { __type: "Buffer", length: value.length, preview: value.subarray(0, 64).toString("base64") };
    }
    if (ArrayBuffer.isView(value)) {
      const bytes = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      return {
        __type: value.constructor?.name || "TypedArray",
        byteLength: value.byteLength,
        preview: bytes.subarray(0, 64).toString("base64"),
      };
    }
    if (typeof (value as any).toJSON === "function") {
      try {
        return toIpcSafeValue((value as any).toJSON(), seen, depth + 1);
      } catch {}
    }
    if (Array.isArray(value)) {
      return value.map((item) => toIpcSafeValue(item, seen, depth + 1));
    }
    if (isMap(value)) {
      const entries = [...(value as Map<unknown, unknown>).entries()];
      const allStringable = entries.every(([k]) =>
        k === null || k === undefined || typeof k === "string" || typeof k === "number" || typeof k === "boolean" || typeof k === "bigint" || typeof k === "symbol"
      );
      if (allStringable) {
        const rec: Record<string, unknown> = {};
        for (const [k, v] of entries) {
          const safeKey = typeof k === "string" ? redactSecretsText(k) : String(k);
          rec[safeKey] = toIpcSafeValue(v, seen, depth + 1);
        }
        return rec;
      }
      return {
        __type: "Map",
        entries: entries.map(([k, v]) => [toIpcSafeValue(k, seen, depth + 1), toIpcSafeValue(v, seen, depth + 1)]),
      };
    }
    if (isSet(value)) {
      const items: unknown[] = [];
      for (const v of (value as Set<unknown>).values()) {
        items.push(toIpcSafeValue(v, seen, depth + 1));
      }
      return items;
    }

    const out: Record<string, unknown> = {};
    let entries: Array<[string, unknown]>;
    try {
      entries = Object.entries(value as Record<string, unknown>);
    } catch {
      const ctor = (value as { constructor?: { name?: unknown } }).constructor?.name;
      return `[${typeof ctor === "string" && ctor ? ctor : "NativeHandle"}]`;
    }
    for (const [k, v] of entries) {
      try {
        out[k] = toIpcSafeValue(v, seen, depth + 1);
      } catch {
        out[k] = "[Unserializable]";
      }
    }
    return out;
  } finally {
    seen.delete(obj);
  }
}

// ---------------------------------------------------------------------------
// Cross-Realm Plain-Object / Built-in Normalizer for V8 `assert`
// ---------------------------------------------------------------------------

const knownVmObjectPrototypes = new WeakSet<object>();

const HOST_TYPED_ARRAY_CTORS: Record<string, new (buf: ArrayBuffer) => ArrayBufferView> = {
  "[object Int8Array]": Int8Array,
  "[object Uint8Array]": Uint8Array,
  "[object Uint8ClampedArray]": Uint8ClampedArray,
  "[object Int16Array]": Int16Array,
  "[object Uint16Array]": Uint16Array,
  "[object Int32Array]": Int32Array,
  "[object Uint32Array]": Uint32Array,
  "[object Float32Array]": Float32Array,
  "[object Float64Array]": Float64Array,
  "[object BigInt64Array]": BigInt64Array,
  "[object BigUint64Array]": BigUint64Array,
  ...((globalThis as any).Float16Array ? { "[object Float16Array]": (globalThis as any).Float16Array } : {}),
};

function copyExtraEnumerableOwnProps(
  src: object,
  dest: object,
  seen: WeakMap<object, unknown>,
  skipArrayIndices = false,
  arrayLen = 0,
): void {
  for (const key of Reflect.ownKeys(src)) {
    if (skipArrayIndices) {
      if (key === "length") continue;
      if (typeof key === "string") {
        const idx = Number(key);
        if (Number.isInteger(idx) && idx >= 0 && idx < arrayLen && String(idx) === key) continue;
      }
    }
    const desc = Object.getOwnPropertyDescriptor(src, key);
    if (!desc || !desc.enumerable) continue;
    (dest as Record<PropertyKey, unknown>)[key] = normalizeForCrossRealmAssert(
      (src as Record<PropertyKey, unknown>)[key],
      seen,
    );
  }
}

function isCrossRealmPlainObject(val: object): boolean {
  const proto = Object.getPrototypeOf(val);
  if (proto === null) return false;
  return proto === Object.prototype || knownVmObjectPrototypes.has(proto);
}

function isPlainContainerForWorldState(val: unknown): val is Record<string, unknown> {
  if (!val || typeof val !== "object") return false;
  const proto = Object.getPrototypeOf(val);
  if (proto === null || proto === Object.prototype || knownVmObjectPrototypes.has(proto)) return true;
  return false;
}

function normalizeForCrossRealmAssert(val: unknown, seen = new WeakMap<object, unknown>()): unknown {
  if (val === null || typeof val !== "object") return val;
  const obj = val as object;
  if (seen.has(obj)) return seen.get(obj);
  if (Array.isArray(obj)) {
    const out: unknown[] = new Array(obj.length);
    seen.set(obj, out);
    for (let i = 0; i < obj.length; i++) {
      if (i in obj) out[i] = normalizeForCrossRealmAssert(obj[i], seen);
    }
    copyExtraEnumerableOwnProps(obj, out, seen, true, obj.length);
    return out;
  }
  if (Buffer.isBuffer(obj)) {
    return obj;
  }
  if (isArrayBuffer(obj)) {
    const ab = obj as ArrayBuffer;
    if ((ab as unknown) instanceof ArrayBuffer) return ab;
    const hostAb = new ArrayBuffer(ab.byteLength);
    new Uint8Array(hostAb).set(new Uint8Array(ab));
    seen.set(ab, hostAb);
    copyExtraEnumerableOwnProps(ab, hostAb, seen);
    return hostAb;
  }
  if (isDataView(obj)) {
    const view = obj as DataView;
    if ((view as unknown) instanceof DataView) return view;
    const hostAb = new ArrayBuffer(view.byteLength);
    new Uint8Array(hostAb).set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
    const dv = new DataView(hostAb);
    seen.set(view, dv);
    copyExtraEnumerableOwnProps(view, dv, seen);
    return dv;
  }
  if (isTypedArray(obj)) {
    const tag = Object.prototype.toString.call(obj);
    const HostCtor = HOST_TYPED_ARRAY_CTORS[tag];
    if (HostCtor && !(obj instanceof HostCtor)) {
      const ta = obj as ArrayBufferView & { length: number };
      const hostAb = new ArrayBuffer(ta.byteLength);
      new Uint8Array(hostAb).set(new Uint8Array(ta.buffer, ta.byteOffset, ta.byteLength));
      const copy = new HostCtor(hostAb);
      seen.set(obj, copy);
      copyExtraEnumerableOwnProps(obj, copy, seen, true, ta.length);
      return copy;
    }
    return obj;
  }
  if (isDate(obj)) {
    if (obj instanceof Date) return obj;
    const copy = new Date((obj as Date).getTime());
    seen.set(obj, copy);
    copyExtraEnumerableOwnProps(obj, copy, seen);
    return copy;
  }
  if (isRegExp(obj)) {
    if (obj instanceof RegExp) return obj;
    const copy = new RegExp((obj as RegExp).source, (obj as RegExp).flags);
    copy.lastIndex = (obj as RegExp).lastIndex;
    seen.set(obj, copy);
    copyExtraEnumerableOwnProps(obj, copy, seen);
    return copy;
  }
  if (isMap(obj)) {
    const out = new Map<unknown, unknown>();
    seen.set(obj, out);
    for (const [k, v] of (obj as Map<unknown, unknown>).entries()) {
      out.set(normalizeForCrossRealmAssert(k, seen), normalizeForCrossRealmAssert(v, seen));
    }
    copyExtraEnumerableOwnProps(obj, out, seen);
    return out;
  }
  if (isSet(obj)) {
    const out = new Set<unknown>();
    seen.set(obj, out);
    for (const v of (obj as Set<unknown>).values()) {
      out.add(normalizeForCrossRealmAssert(v, seen));
    }
    copyExtraEnumerableOwnProps(obj, out, seen);
    return out;
  }
  if (Object.getPrototypeOf(obj) === null) {
    const out: Record<PropertyKey, unknown> = Object.create(null);
    seen.set(obj, out);
    copyExtraEnumerableOwnProps(obj, out, seen);
    return out;
  }
  if (isCrossRealmPlainObject(obj)) {
    const out: Record<PropertyKey, unknown> = {};
    seen.set(obj, out);
    copyExtraEnumerableOwnProps(obj, out, seen);
    return out;
  }
  return val;
}

function createCrossRealmAssert(base: any, strictRef?: any): any {
  const wrapped: any = function v8Assert(value: unknown, message?: string | Error) {
    return base(value, message);
  };
  for (const key of Reflect.ownKeys(base)) {
    if (key === "length" || key === "name" || key === "prototype") continue;
    const desc = Object.getOwnPropertyDescriptor(base, key);
    if (desc) {
      try {
        Object.defineProperty(wrapped, key, desc);
      } catch {}
    }
  }
  const wrapDeep2 = (method: string) => {
    if (typeof base[method] !== "function") return;
    wrapped[method] = (actual: unknown, expected: unknown, message?: string | Error) =>
      base[method](
        normalizeForCrossRealmAssert(actual),
        normalizeForCrossRealmAssert(expected),
        message,
      );
  };
  wrapDeep2("deepEqual");
  wrapDeep2("deepStrictEqual");
  wrapDeep2("notDeepEqual");
  wrapDeep2("notDeepStrictEqual");
  wrapDeep2("partialDeepStrictEqual");
  wrapped.strict = strictRef ?? wrapped;
  return wrapped;
}

const V8_ASSERT_STRICT = createCrossRealmAssert(nodeAssert);
const V8_ASSERT_LOOSE = createCrossRealmAssert(nodeAssertLoose, V8_ASSERT_STRICT);
const V8_ASSERT_STRICT_MODULE = Object.freeze({ ...V8_ASSERT_STRICT, default: V8_ASSERT_STRICT });
const V8_ASSERT_LOOSE_MODULE = Object.freeze({ ...V8_ASSERT_LOOSE, default: V8_ASSERT_LOOSE });

// ---------------------------------------------------------------------------
// Core V8 Inspector REPL Runtime Engine
// ---------------------------------------------------------------------------

export interface V8ReplEngineOptions {
  cwd?: string;
  sessionDir?: string;
  benchDir?: string;
  framesDbPath?: string;
  parentFramesDbPath?: string;
  readOnly?: boolean;
  allowShell?: boolean;
  softMemoryLimitMB?: number;
  defaultTimeoutMs?: number;
  hostCall?: (tool: string, args: unknown) => Promise<{
    ok: boolean;
    value?: unknown;
    error?: string;
    readPaths?: string[];
    mutatedPaths?: string[];
    runId?: string;
    latestRun?: Record<string, unknown>;
  }>;
}

export interface HeapBindingRecord {
  name: string;
  kind: "fn" | "data" | "class" | "handle";
  summary: string;
  definingRunId: string;
  definingCode: string;
  definingCwd: string;
  upstreamBindings: string[];
  readPaths: string[];
  readPathMtimes?: Record<string, number>;
  runIds: string[];
  epoch: number;
  volatile: boolean;
  staleReason?: string;
  promotedPath?: string;
}

export interface SessionSnapshotPayload {
  sessionId?: string;
  sessionDir?: string;
  benchDir?: string;
  framesDbPath?: string;
  parentFramesDbPath?: string;
  labRoots?: Record<string, string>;
  repoMutationEpoch?: number;
  snapshotMaxRowId?: number;
  allToolsNames?: string[];
  prompts?: Array<Record<string, unknown>>;
  turns?: Array<Record<string, unknown>>;
  runs?: Array<Record<string, unknown>>;
  errors?: Array<Record<string, unknown>>;
  human?: Array<Record<string, unknown>>;
}

export interface V8ReplMemoryStats {
  rssBytes: number;
  heapUsedBytes: number;
  heapTotalBytes: number;
  rssMB: number;
  softLimitMB: number;
  softLimitExceeded: boolean;
  evalCount: number;
  resetCount: number;
  activeMainEvals: number;
  readOnly: boolean;
  pid: number;
}

export interface V8ReplEvalRequest {
  code: string;
  filename?: string;
  cwd?: string;
  timeoutMs?: number;
  data?: unknown;
  runId?: string;
  epoch?: number;
  emitHeapManifest?: boolean;
  sessionSnapshot?: SessionSnapshotPayload;
  excludedTools?: string[];
}

export interface V8UncommittedPatchSummary {
  varName: string;
  name: string;
  id: string;
  files: string[];
}

export interface V8WorldState {
  uncommittedPatchFiles: string[];
  uncommittedPatches?: V8UncommittedPatchSummary[];
}

export interface V8ReplEvalResponse {
  ok: boolean;
  value?: unknown;
  error?: string;
  errorName?: string;
  stack?: string;
  timedOut?: boolean;
  logs: string[];
  isolated: boolean;
  durationMs: number;
  memory: V8ReplMemoryStats;
  memoryWarning?: string;
  staleNotices?: string[];
  heapManifest?: string;
  heapSummary?: string;
  heapUpdatedNames?: string[];
  heapHydratedNames?: string[];
  heapBindingsCount?: number;
  heapStaleTags?: string[];
  promotedFunctions?: Array<{ name: string; path: string }>;
  readPaths?: string[];
  promptsRead?: boolean;
  reuseHint?: string;
  worldState?: V8WorldState;
  nonZeroShellCalls?: Array<{ cmd: string; exitCode: number }>;
  canSuspendLosslessly?: boolean;
  images?: Array<{ type: "image"; data: string; mimeType: string }>;
}

export class V8ReplEngine {
  private readonly defaultCwd: string;
  private readonly sessionDir?: string;
  private readonly benchDir?: string;
  private readonly readOnly: boolean;
  private readonly allowShell: boolean;
  private readonly softMemoryLimitMB: number;
  private readonly defaultTimeoutMs: number;
  private readonly hostCall?: (tool: string, args: unknown) => Promise<{
    ok: boolean;
    value?: unknown;
    error?: string;
    readPaths?: string[];
    mutatedPaths?: string[];
    runId?: string;
    latestRun?: Record<string, unknown>;
  }>;
  private readonly framesBridge: V8FramesBridge;
  private readonly mutatedAtByPath = new Map<string, number>();
  private readonly trackedPatches = new Set<LiveV8Patch>();
  private latestTraceResult: TraceResult | null = null;

  // Provenance-tracked live heap ("Hash Authority for RAM")
  private readonly heapBindings = new Map<string, HeapBindingRecord>();
  private readonly persistedStaticImports = new Map<string, PersistedStaticImportEntry>();
  private readonly persistedSideEffectImports: PersistedStaticImportEntry[] = [];
  private pendingHydratedHeapNames: string[] = [];
  private hydrationNoticeEmitted = false;
  private excludedTools = new Set<string>();
  private readonly wsLoadedModules = new Map<string, { absPath: string; mtimeMs: number; size: number; mod: Record<string, unknown> }>();
  private wsReloadSeq = 0;
  private currentEpoch = 0;
  private currentSessionSnapshot: SessionSnapshotPayload = {};
  private currentCallData: unknown = undefined;
  private lastEvalValue: unknown = undefined;
  private reuseHintEmissions = 0;
  private cryptoOverridden = false;
  private readonly originalHostWebGlobals = new Map<string, PropertyDescriptor | undefined>();
  private hostWebGlobalsSnapshotted = false;

  private readonly session = new inspector.Session();
  private readonly contextIdByName = new Map<string, number>();
  private readonly captureKey = `__jeito_cap_${randomBytes(6).toString("hex")}__`;
  private readonly mirrorKey = `__jeito_mir_${randomBytes(6).toString("hex")}__`;

  private baseGlobals!: Record<string, unknown>;
  private mainGlobals!: Record<string, unknown>;
  private mainContextId = -1;
  private mainRealmCloner?: <T>(value: T) => T;
  private lexicalMirror: Record<string, unknown> = Object.create(null);
  private internalKeys = new Set<string>();

  private activeMainEvals = 0;
  private evalCount = 0;
  private resetCount = 0;
  private ctxSeq = 0;
  private contextGeneration = 0;
  private captureSlotSeq = 0;
  private readonly capturedSlots = new Map<number, unknown>();
  private initialized = false;

  constructor(opts: V8ReplEngineOptions = {}) {
    this.defaultCwd = opts.cwd ? resolve(opts.cwd) : process.cwd();
    this.sessionDir = opts.sessionDir ? resolve(opts.sessionDir) : undefined;
    this.benchDir = opts.benchDir ? resolve(opts.benchDir) : (this.sessionDir ? join(this.sessionDir, "bench") : undefined);
    this.readOnly = Boolean(opts.readOnly);
    this.allowShell = opts.allowShell !== undefined ? Boolean(opts.allowShell) && !this.readOnly : !this.readOnly;
    this.softMemoryLimitMB = opts.softMemoryLimitMB ?? DEFAULT_SOFT_MEMORY_LIMIT_MB;
    this.defaultTimeoutMs = opts.defaultTimeoutMs ?? 30_000;
    this.hostCall = opts.hostCall;
    this.framesBridge = new V8FramesBridge({
      dbPath: opts.framesDbPath,
      parentDbPath: opts.parentFramesDbPath,
      getCwd: () => evalAls.getStore()?.cwd || this.defaultCwd,
      isSecretPath: (abs) => isResolvedSecretFsPath(abs, evalAls.getStore()?.cwd || this.defaultCwd),
      getMutatedAtMs: (canon) => this.mutatedAtByPath.get(canon),
      getLatestTrace: () => this.latestTraceResult,
      cloneToRealm: <T>(v: T): T => this.cloneToActiveRealm(v),
      onStaleNotice: (notice) => {
        const st = evalAls.getStore();
        if (st) {
          st.staleNotices ??= [];
          if (!st.staleNotices.includes(notice)) st.staleNotices.push(notice);
        }
      },
      onToolValueResolved: (key, value) => {
        const st = evalAls.getStore();
        if (st) {
          st.recentToolResults ??= new Map();
          st.recentToolResults.set(key, value);
        }
      },
    });
    this.snapshotOriginalHostWebGlobals();
  }

  private static readonly SYNCED_WEB_GLOBALS = [
    "fetch",
    "localStorage",
    "sessionStorage",
    "Response",
    "Request",
    "Headers",
    "crypto",
  ] as const;

  private buildRealmClonerForContext(sandbox: vm.Context): (<T>(value: T) => T) | undefined {
    try {
      const fn = vm.runInContext(
        `(function __jeitoCloneToRealm(v, seen) {
          if (v === null || typeof v !== "object") return v;
          if (v instanceof Date) return new Date(v.getTime());
          if (v instanceof RegExp) return new RegExp(v.source, v.flags);
          if (!seen) seen = new WeakMap();
          if (seen.has(v)) return seen.get(v);
          if (Array.isArray(v)) {
            const a = [];
            seen.set(v, a);
            for (let i = 0; i < v.length; i++) a[i] = __jeitoCloneToRealm(v[i], seen);
            return a;
          }
          const proto = Object.getPrototypeOf(v);
          if (proto !== null && proto !== Object.prototype && String(proto?.constructor?.name ?? "") !== "Object") {
            return v;
          }
          const o = proto === null ? Object.create(null) : {};
          seen.set(v, o);
          for (const k of Object.keys(v)) o[k] = __jeitoCloneToRealm(v[k], seen);
          return o;
        })`,
        sandbox,
      );
      return typeof fn === "function" ? (fn as <T>(value: T) => T) : undefined;
    } catch {
      return undefined;
    }
  }

  private cloneToActiveRealm<T>(value: T): T {
    const cloner = evalAls.getStore()?.cloneToRealm ?? this.mainRealmCloner;
    if (!cloner || value === null || typeof value !== "object") return value;
    try {
      return cloner(value);
    } catch {
      return value;
    }
  }

  private snapshotOriginalHostWebGlobals(): void {
    if (this.hostWebGlobalsSnapshotted) return;
    this.hostWebGlobalsSnapshotted = true;
    for (const key of V8ReplEngine.SYNCED_WEB_GLOBALS) {
      this.originalHostWebGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    }
  }

  private setHostWebGlobal(key: string, value: unknown): void {
    if (this.readOnly && key === "fetch") return;
    if (value === undefined && !this.originalHostWebGlobals.get(key)) {
      try { delete (globalThis as Record<string, unknown>)[key]; } catch {}
      return;
    }
    try {
      Object.defineProperty(globalThis, key, {
        value,
        writable: true,
        configurable: true,
        enumerable: key === "fetch" || key === "crypto" || key === "localStorage" || key === "sessionStorage",
      });
    } catch {
      try { (globalThis as Record<string, unknown>)[key] = value; } catch {}
    }
  }

  private restoreHostWebGlobals(): void {
    for (const key of V8ReplEngine.SYNCED_WEB_GLOBALS) {
      const orig = this.originalHostWebGlobals.get(key);
      try {
        if (orig) {
          Object.defineProperty(globalThis, key, orig);
        } else {
          delete (globalThis as Record<string, unknown>)[key];
        }
      } catch {}
    }
  }

  private installSyncedWebGlobals(target: Record<string, unknown>): void {
    for (const key of V8ReplEngine.SYNCED_WEB_GLOBALS) {
      if (this.readOnly && key === "fetch") continue;
      if (key === "crypto") {
        Object.defineProperty(target, key, {
          enumerable: true,
          configurable: true,
          get: () => (this.cryptoOverridden ? (globalThis as Record<string, unknown>).crypto : AMBIENT_CRYPTO),
          set: (val: unknown) => {
            this.cryptoOverridden = true;
            this.setHostWebGlobal(key, val);
          },
        });
        continue;
      }
      Object.defineProperty(target, key, {
        enumerable: key === "fetch",
        configurable: true,
        get: () => (globalThis as Record<string, unknown>)[key],
        set: (val: unknown) => {
          this.setHostWebGlobal(key, val);
        },
      });
    }
  }

  private syncRedefinedWebGlobalsFromMain(): void {
    for (const key of V8ReplEngine.SYNCED_WEB_GLOBALS) {
      if (this.readOnly && key === "fetch") continue;
      const desc = Object.getOwnPropertyDescriptor(this.mainGlobals, key);
      if (desc && !desc.get && !desc.set && "value" in desc) {
        if (key === "crypto") this.cryptoOverridden = true;
        this.setHostWebGlobal(key, desc.value);
        this.installSyncedWebGlobals(this.mainGlobals);
      }
    }
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    installWorkerLoaderHooks(this.readOnly, this.defaultCwd, this.benchDir);

    this.session.on("Runtime.executionContextCreated", (msg) => {
      const ctx = msg.params?.context;
      if (ctx && typeof ctx.name === "string" && typeof ctx.id === "number") {
        this.contextIdByName.set(ctx.name, ctx.id);
      }
    });
    this.session.on("Runtime.executionContextDestroyed", (msg) => {
      const destroyedId = msg.params?.executionContextId;
      for (const [name, id] of this.contextIdByName.entries()) {
        if (id === destroyedId) this.contextIdByName.delete(name);
      }
    });

    this.session.connect();
    await this.session.post("Runtime.enable");
    Object.defineProperty(globalThis, this.captureKey, {
      value: (slotId: number, v: unknown) => {
        this.capturedSlots.set(slotId, v);
      },
      enumerable: false,
      writable: false,
      configurable: true,
    });
    this.createFreshMainContext();
    if (this.readOnly) {
      scrubReadOnlyWorkerRealm();
    }
    await this.hydrateHeapSnapshotFromDisk();
    this.initialized = true;
  }

  private buildBaseGlobals(): Record<string, unknown> {
    const engine = this;
    const appendLog = (prefix: string, args: unknown[]) => {
      const store = evalAls.getStore();
      const line = args
        .map((a) => (typeof a === "string" ? a : inspect(a, { depth: 4, breakLength: 120 })))
        .join(" ");
      const formatted = prefix ? `${prefix}: ${line}` : line;
      if (store) {
        store.logs.push(redactSecretsText(formatted));
      }
    };

    const emitText = (value: unknown) => {
      const store = evalAls.getStore();
      if (!store) return;
      let formatted: string;
      if (typeof value === "string") {
        formatted = value;
      } else if (value === undefined) {
        formatted = "";
      } else {
        try {
          formatted = JSON.stringify(value, null, 2);
        } catch {
          formatted = inspect(value, { depth: 4, breakLength: 120 });
        }
      }
      store.logs.push(redactSecretsText(formatted));
    };

    const sandboxConsole = Object.freeze({
      log: (...args: unknown[]) => appendLog("", args),
      info: (...args: unknown[]) => appendLog("", args),
      debug: (...args: unknown[]) => appendLog("debug", args),
      warn: (...args: unknown[]) => appendLog("warn", args),
      error: (...args: unknown[]) => appendLog("error", args),
      dir: (obj: unknown) => appendLog("", [obj]),
    });

    // Dynamic `sh` that reads per-call `cwd` from AsyncLocalStorage
    const dynamicSh = (this.readOnly || !this.allowShell)
      ? undefined
      : (() => {
          const recordShFrame = async (res: { id: string; command: string; exitCode: number; stdout: string; stderr: string; output: string; durationMs: number }, boundCwd: string) => {
            invalidateEvalGitRefCache();
            const st = evalAls.getStore();
            if (st && typeof res.exitCode === "number" && res.exitCode !== 0) {
              st.nonZeroShellCalls ??= [];
              st.nonZeroShellCalls.push({ cmd: String(res.command ?? "").slice(0, 140), exitCode: res.exitCode });
            }
            if (!this.hostCall) return;
            try {
              const hostRecorded = await this.hostCall("sh.recordFrame", {
                id: res.id,
                command: res.command,
                exitCode: res.exitCode,
                stdout: res.stdout,
                stderr: res.stderr,
                output: res.output,
                durationMs: res.durationMs,
                cwd: boundCwd,
              });
              const savedCellId = (hostRecorded as any)?.value?.savedCellId;
              if (typeof savedCellId === "string" && savedCellId) {
                res.id = savedCellId;
              }
            } catch {}
          };
          const baseSh = createSh({ cwd: this.defaultCwd, onComplete: (res) => recordShFrame(res, this.defaultCwd) });
          const VOLATILE_SH_RE = /\b(?:ssh|curl|wget|ego-browser|docker|psql|mysql|http:\/\/|https:\/\/)\b/i;
          const markVolatile = (cmdStr: string) => {
            const st = evalAls.getStore();
            if (st && VOLATILE_SH_RE.test(cmdStr)) st.volatile = true;
          };
          const wrapper = (first: any, ...rest: any[]) => {
            const store = evalAls.getStore();
            const boundCwd = store?.cwd || this.defaultCwd;
            if (Array.isArray(first) && "raw" in first) {
              markVolatile(first.join(" "));
              return createSh({ cwd: boundCwd, onComplete: (res) => recordShFrame(res, boundCwd) })(first as TemplateStringsArray, ...rest);
            }
            if (typeof first === "string") {
              markVolatile(first);
              const optsObj = rest[0] && typeof rest[0] === "object" ? rest[0] : {};
              const userOnComplete = typeof (optsObj as any).onComplete === "function" ? (optsObj as any).onComplete : undefined;
              const shExec = createSh({
                cwd: boundCwd,
                ...optsObj,
                onComplete: async (res) => {
                  await recordShFrame(res, boundCwd);
                  if (userOnComplete) await userOnComplete(res);
                },
              });
              return shExec`${baseSh.raw(first)}`;
            }
            if (first && typeof first === "object" && !Array.isArray(first)) {
              const userOnComplete = typeof (first as any).onComplete === "function" ? (first as any).onComplete : undefined;
              const configured = createSh({
                cwd: boundCwd,
                ...first,
                onComplete: async (res) => {
                  await recordShFrame(res, boundCwd);
                  if (userOnComplete) await userOnComplete(res);
                },
              });
              const cfgWrap = (a: any, ...b: any[]) => {
                if (Array.isArray(a) && "raw" in a) {
                  markVolatile(a.join(" "));
                  return configured(a as TemplateStringsArray, ...b);
                }
                if (typeof a === "string") {
                  markVolatile(a);
                  return configured`${baseSh.raw(a)}`;
                }
                return (configured as any)(a, ...b);
              };
              return cfgWrap;
            }
            return baseSh(first, ...rest);
          };
          wrapper.raw = baseSh.raw;
          wrapper.file = baseSh.file;
          wrapper.quote = baseSh.quote;
          wrapper.json = async <T = unknown>(first: any, ...rest: any[]): Promise<T> => {
            const res: any = await wrapper(first, ...rest);
            if (res && typeof res.json === "function") return res.json() as T;
            throw new SyntaxError("sh.json(): shell command produced no JSON-parseable result");
          };
          return wrapper;
        })();

    const globals: Record<string, unknown> = {
      console: sandboxConsole,
      text: emitText,
      shape: (value: unknown, opts?: Record<string, unknown>) => shape(value, opts as any),
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      setImmediate,
      clearImmediate,
      queueMicrotask,
      structuredClone,
      performance,
      Buffer,
      URL,
      URLSearchParams,
      TextEncoder,
      TextDecoder,
      AbortController,
      AbortSignal,
      atob,
      btoa,
      crypto: AMBIENT_CRYPTO,
      // Shadowable ambient Node stdlib globals (writable & configurable on globalThis; never lexical const/let)
      path: nodePath,
      os: nodeOs,
      url: nodeUrl,
      assert: V8_ASSERT_STRICT,
      join: nodePath.join,
      resolve: nodePath.resolve,
      dirname: nodePath.dirname,
      basename: nodePath.basename,
      extname: nodePath.extname,
      relative: nodePath.relative,
      homedir: nodeOs.homedir,
      tmpdir: nodeOs.tmpdir,
      createHash: nodeCrypto.createHash,
      randomUUID: nodeCrypto.randomUUID,
      parseHTML: (htmlString: string) => createStandaloneHtmlHandle(htmlString),
      html: (htmlString: string) => createStandaloneHtmlHandle(htmlString),
      readFileSync: GUARDED_FS.readFileSync,
      existsSync: GUARDED_FS.existsSync,
      readdirSync: GUARDED_FS.readdirSync,
      statSync: GUARDED_FS.statSync,
      ...(!this.readOnly
        ? {
            writeFileSync: GUARDED_FS.writeFileSync,
            mkdirSync: GUARDED_FS.mkdirSync,
            copyFileSync: GUARDED_FS.copyFileSync,
          }
        : {}),
      fetch: this.readOnly ? blockedFetch : globalThis.fetch,
      WebSocket: this.readOnly ? BlockedWebSocket : (globalThis as any).WebSocket,
      __import: (spec: string) =>
        resolveAndImport(spec, this.defaultCwd, this.sessionDir, this.readOnly, {
          refreshLabRoots: async () => {
            if (!this.hostCall) return;
            try {
              const res = await this.hostCall("lab.list", [{}]);
              const labs = Array.isArray((res?.value as any)?.labs) ? (res.value as any).labs : [];
              for (const l of labs) {
                if (l && typeof l.branch === "string" && typeof l.labRoot === "string") {
                  workerLabRoots.set(l.branch, l.labRoot);
                }
              }
            } catch {}
          },
        }),
      reset: () => {
        this.reset();
        return { ok: true, resetCount: this.resetCount };
      },
    };

    if (dynamicSh) {
      globals.sh = dynamicSh;
    }

    // Clean v7 ambient tool & session surface (`all`, `s`/`session`, `data`, bridged Pi tools)
    const toDualSettled = (r: PromiseSettledResult<unknown>) =>
      r.status === "fulfilled"
        ? { ok: true, status: "fulfilled" as const, value: r.value }
        : {
            ok: false,
            status: "rejected" as const,
            error: r.reason instanceof Error ? r.reason.message : String(r.reason),
            reason: r.reason,
          };
    globals.all = async (target: any, opts?: { settle?: boolean; maxPages?: number; cursor?: unknown }) => {
      const settle = Boolean(opts?.settle);
      if (Array.isArray(target)) {
        if (settle) return (await Promise.allSettled(target.map((v) => Promise.resolve(v)))).map(toDualSettled);
        return Promise.all(target.map((v) => Promise.resolve(v)));
      }
      if (target && typeof target === "object") {
        const keys = Object.keys(target);
        const vals = keys.map((k) => Promise.resolve(target[k]));
        const resolved = settle
          ? (await Promise.allSettled(vals)).map(toDualSettled)
          : await Promise.all(vals);
        const out: Record<string, unknown> = {};
        for (let i = 0; i < keys.length; i++) out[keys[i]!] = resolved[i];
        return out;
      }
      if (typeof target === "function") {
        const maxPages = Math.max(1, Math.floor(Number(opts?.maxPages ?? 10) || 10));
        const items: unknown[] = [];
        let cursor: unknown = opts?.cursor;
        let pages = 0;
        let complete = true;
        while (pages < maxPages) {
          const page = await target(cursor, pages);
          pages++;
          if (Array.isArray(page)) {
            items.push(...page);
            if (page.length === 0) break;
            cursor = pages;
            if (pages >= maxPages) complete = false;
            continue;
          }
          if (!page || typeof page !== "object") break;
          const rec = page as Record<string, unknown>;
          if (rec.complete === false) complete = false;
          const chunk = rec.items ?? rec.entries ?? rec.results ?? rec.matches ?? rec.hits ?? rec.files ?? rec.data;
          if (Array.isArray(chunk)) items.push(...chunk);
          const next = rec.nextCursor ?? rec.cursor ?? (rec.meta && typeof rec.meta === "object" ? (rec.meta as any).nextCursor : undefined) ?? rec.nextPage ?? rec.next;
          if (rec.hasMore === false || next === undefined || next === null || next === "" || next === cursor) break;
          cursor = next;
          if (pages >= maxPages) {
            complete = false;
            break;
          }
        }
        return decorateCollectionResult({ items, pages, complete }, "items");
      }
      return target;
    };

    Object.defineProperty(globals, "data", {
      get: () => this.currentCallData,
      enumerable: true,
      configurable: true,
    });

    const invokeHostTool = async (tool: string, args: unknown): Promise<unknown> => {
      if (!this.hostCall) {
        throw new Error(`Host tool '${tool}' is not connected in standalone V8 REPL worker.`);
      }
      const store = evalAls.getStore();
      const res = await this.hostCall(tool, args);
      if (res.latestRun && typeof res.latestRun === "object") {
        const runs = (this.currentSessionSnapshot.runs ??= []);
        const runId = String((res.latestRun as Record<string, unknown>).id ?? "");
        if (!runId || !runs.some((r) => String(r.id ?? "") === runId)) {
          runs.push(res.latestRun);
        }
        if ((res.latestRun as Record<string, unknown>).isError) {
          const errors = (this.currentSessionSnapshot.errors ??= []);
          if (!runId || !errors.some((r) => String(r.id ?? "") === runId)) {
            errors.push(res.latestRun);
          }
        }
        if (store && runId) store.readRuns.add(runId);
      }
      if (store) {
        if (Array.isArray(res.readPaths)) {
          for (const p of res.readPaths) store.readPaths.add(canonicalizeWorkspacePath(resolve(store.cwd, p)));
        }
        if (tool.startsWith("ego")) store.volatile = true;
        if (res.runId) store.readRuns.add(res.runId);
      }
      if (Array.isArray(res.mutatedPaths) && res.mutatedPaths.length > 0) {
        this.notifyRepoMutation(res.mutatedPaths, this.currentEpoch + 1);
      }
      if (tool === "bash" || tool === "sh" || tool.startsWith("git.")) {
        invalidateEvalGitRefCache();
      }
      this.framesBridge.markInCellToolCompleted(tool);
      if (tool === "bash" && store) {
        const bashRec = res.value && typeof res.value === "object" && !Array.isArray(res.value)
          ? (res.value as Record<string, unknown>)
          : undefined;
        const bashExit = typeof bashRec?.exitCode === "number"
          ? bashRec.exitCode
          : (!res.ok || bashRec?.isError === true ? 1 : 0);
        if (bashExit !== 0) {
          const cmdStr = args && typeof args === "object" && typeof (args as Record<string, unknown>).command === "string"
            ? String((args as Record<string, unknown>).command).slice(0, 140)
            : "bash";
          store.nonZeroShellCalls ??= [];
          store.nonZeroShellCalls.push({ cmd: cmdStr, exitCode: bashExit });
        }
      }
      if (!res.ok) {
        const hasStructuredObj =
          res.value !== undefined
          && res.value !== null
          && typeof res.value === "object"
          && !Array.isArray(res.value);
        const errText = typeof res.error === "string" ? res.error : "";
        const valErr = hasStructuredObj && typeof (res.value as Record<string, unknown>).error === "string"
          ? String((res.value as Record<string, unknown>).error)
          : "";
        const isHardRefusal = (s: string): boolean =>
          /^\s*INVALID CALL:/i.test(s)
          || /\b(?:Host tool .* not connected|Host tool .* unavailable|Bridge op .* unavailable|capability denied|Security refusal|Secret workspace path refused|Caller-supplied .* disallowed|Unknown tool)\b/i.test(s);
        if (!hasStructuredObj || isHardRefusal(errText) || isHardRefusal(valErr)) {
          throw new Error(res.error || `Tool '${tool}' failed`);
        }
      }
      const activeCwd = store?.cwd || this.defaultCwd;
      if (tool === "read" && res.value && typeof res.value === "object" && !Array.isArray(res.value)) {
        const argRec = args && typeof args === "object" ? (args as Record<string, unknown>) : undefined;
        const reqPath = typeof argRec?.path === "string" ? argRec.path : undefined;
        const reqPaths = Array.isArray(argRec?.paths)
          ? (argRec.paths as unknown[]).filter((p): p is string => typeof p === "string")
          : (typeof reqPath === "string" && reqPath.includes(",") && Array.isArray((res.value as any).files)
              ? reqPath.split(",").map((p) => p.trim())
              : undefined);
        const reqCwdRaw = typeof argRec?.cwd === "string" && argRec.cwd.trim() ? argRec.cwd.trim() : undefined;
        const reqCwd = reqCwdRaw ? (isAbsolute(reqCwdRaw) ? reqCwdRaw : resolve(activeCwd, reqCwdRaw)) : activeCwd;
        const reqTail = typeof argRec?.tail === "number" && argRec.tail > 0 ? Math.floor(argRec.tail) : undefined;
        const hasStructuredSlice = Boolean(
          reqTail !== undefined
          || (typeof argRec?.grep === "string" && argRec.grep.trim())
          || (Array.isArray(argRec?.symbols) && argRec.symbols.length > 0),
        );
        const wantsRedact = argRec?.redactSecrets === true;
        try {
          if (reqPath) Object.defineProperty(res.value, "_requestedPath", { value: reqPath, enumerable: false, configurable: true });
          if (reqPaths) Object.defineProperty(res.value, "_requestedPaths", { value: reqPaths, enumerable: false, configurable: true });
          Object.defineProperty(res.value, "_requestedCwd", { value: reqCwd, enumerable: false, configurable: true });
          if (reqTail !== undefined) Object.defineProperty(res.value, "_tail", { value: reqTail, enumerable: false, configurable: true });
          if (hasStructuredSlice) Object.defineProperty(res.value, "_hasStructuredSlice", { value: true, enumerable: false, configurable: true });
          if (wantsRedact) {
            Object.defineProperty(res.value, "_redactFn", {
              value: (s: string) => redactSecretsText(s),
              enumerable: false,
              configurable: true,
            });
          }
        } catch {}
      }
      const framePaths = this.framesBridge.getPaths();
      const decorated = decorateToolResult(tool, res.value, {
        cwd: activeCwd,
        framesDbPath: framePaths.dbPath,
        parentFramesDbPath: framePaths.parentDbPath,
        isSecretPath: (abs) => isResolvedSecretFsPath(abs, activeCwd),
        saveConfigFile: saveConfigFileViaPatch,
        getLatestTrace: () => this.latestTraceResult,
        cloneToRealm: <T>(v: T): T => this.cloneToActiveRealm(v),
        readDiskFile: (rawPath: string) => {
          const abs = isAbsolute(rawPath) ? rawPath : resolve(activeCwd, rawPath);
          if (isResolvedSecretFsPath(abs, activeCwd)) return undefined;
          try {
            if (REAL_FS.existsSync(abs)) return REAL_FS.readFileSync(abs, "utf8");
          } catch {}
          return undefined;
        },
      });
      if (store && decorated && typeof decorated === "object") {
        store.recentToolResults ??= new Map();
        store.recentToolResults.set(tool, decorated);
      }
      return decorated;
    };

    const makeToolFn = (toolName: string, defaultStringKey?: string) => async (arg?: unknown, extra?: Record<string, unknown>) => {
      let payload: unknown = arg;
      if (typeof arg === "string" && defaultStringKey) {
        payload = { [defaultStringKey]: arg, ...(extra && typeof extra === "object" ? extra : {}) };
      } else if (Array.isArray(arg) && (toolName === "read" || toolName === "lsp_validate")) {
        payload = { paths: extractPathArrayInput(arg), ...(extra && typeof extra === "object" ? extra : {}) };
      } else if (Array.isArray(arg) && toolName === "web_fetch") {
        payload = { urls: arg, ...(extra && typeof extra === "object" ? extra : {}) };
      } else if (arg && typeof arg === "object" && !Array.isArray(arg) && toolName === "refs" && !("target" in (arg as Record<string, unknown>)) && typeof (arg as Record<string, unknown>).path === "string") {
        payload = { target: String((arg as Record<string, unknown>).path), ...(extra && typeof extra === "object" ? extra : {}) };
      } else if (arg && typeof arg === "object" && !Array.isArray(arg) && toolName === "lsp_validate" && !("paths" in (arg as Record<string, unknown>)) && typeof (arg as Record<string, unknown>).path === "string") {
        payload = { paths: [String((arg as Record<string, unknown>).path)], ...(extra && typeof extra === "object" ? extra : {}) };
      } else if (arg && typeof arg === "object" && !Array.isArray(arg) && extra && typeof extra === "object") {
        payload = { ...(arg as Record<string, unknown>), ...extra };
      } else if (arg === undefined) {
        payload = {};
      }
      return invokeHostTool(toolName, payload);
    };

    const extractRowsForPipe = (res: any): any[] => {
      if (Array.isArray(res)) return res;
      if (res && typeof res === "object") {
        // Never fall through to diagnostic `targets` on 0-match `grep` results!
        if (res.mode === "matches" || (Array.isArray(res.matches) && res.mode !== "ranked")) {
          return Array.isArray(res.matches) ? res.matches : [];
        }
        const paths: ReadonlyArray<readonly string[]> = [
          ["matches"],
          ["items"],
          ["hits"],
          ["results"],
          ["targets"],
          ["files"],
          ["rows"],
          ["callers", "items"],
          ["imports", "items"],
          ["docs", "items"],
          ["coupled", "items"],
          ["callees", "items"],
          ["importers", "items"],
          ["state", "writers"],
          ["neighborhood", "callers"],
          ["callers"],
          ["entries"],
        ];
        let firstEmpty: any[] | null = null;
        for (const path of paths) {
          let cur: any = res;
          for (const seg of path) {
            if (!cur || typeof cur !== "object" || Array.isArray(cur)) { cur = undefined; break; }
            cur = cur[seg];
          }
          if (Array.isArray(cur)) {
            if (cur.length > 0) return cur;
            if (!firstEmpty) firstEmpty = cur;
          }
        }
        if (firstEmpty) return firstEmpty;
      }
      return [];
    };
    const wrapPipeablePromise = (p: Promise<any>): any => {
      const attach = (prom: Promise<any>): any => {
        const pipe: any = prom;
        pipe.groupBy = (keyOrFn: string | ((item: any) => string)) => attach(prom.then((res) => {
          const rows = extractRowsForPipe(res);
          const map = new Map<string, any[]>();
          for (const row of rows) {
            const k = typeof keyOrFn === "function" ? String(keyOrFn(row)) : String(row?.[keyOrFn] ?? "");
            const arr = map.get(k);
            if (arr) arr.push(row);
            else map.set(k, [row]);
          }
          return [...map.entries()].map(([key, items]) => ({ key, count: items.length, items }));
        }));
        pipe.take = (n: number) => attach(prom.then((res) => (Array.isArray(res) ? res : extractRowsForPipe(res)).slice(0, Math.max(0, n))));
        pipe.filter = (fn: (item: any, idx: number) => boolean) => attach(prom.then((res) => (Array.isArray(res) ? res : extractRowsForPipe(res)).filter(fn)));
        pipe.map = (fn: (item: any, idx: number) => any) => attach(prom.then((res) => (Array.isArray(res) ? res : extractRowsForPipe(res)).map(fn)));
        pipe.flatMap = (fn: (item: any, idx: number) => any) => attach(prom.then((res) => (Array.isArray(res) ? res : extractRowsForPipe(res)).flatMap(fn)));
        pipe.pick = (...keys: any[]) => {
          const ks = keys.flat();
          return attach(prom.then((res) => (Array.isArray(res) ? res : extractRowsForPipe(res)).map((it: any) => {
            if (!it || typeof it !== "object") return it;
            const o: Record<string, unknown> = {};
            for (const k of ks) if (k in it) o[k] = it[k];
            return o;
          })));
        };
        pipe.sortBy = (keyOrFn: string | ((item: any) => any), desc = false) => attach(prom.then((res) => {
          const arr = [...(Array.isArray(res) ? res : extractRowsForPipe(res))];
          const dir = desc === true || (desc as unknown) === "desc" || (desc as unknown) === -1 ? -1 : 1;
          arr.sort((a, b) => {
            const ka = typeof keyOrFn === "function" ? keyOrFn(a) : a?.[keyOrFn];
            const kb = typeof keyOrFn === "function" ? keyOrFn(b) : b?.[keyOrFn];
            if (ka === kb) return 0;
            if (ka === undefined || ka === null) return 1;
            if (kb === undefined || kb === null) return -1;
            if (typeof ka === "number" && typeof kb === "number") return (ka - kb) * dir;
            return String(ka).localeCompare(String(kb)) * dir;
          });
          return arr;
        }));
        pipe.count = () => prom.then((res) => (Array.isArray(res) ? res : extractRowsForPipe(res)).length);
        pipe.s1Filter = (criterion: string, opts?: Record<string, unknown>) =>
          attach(prom.then((res) => (globals.s1 as any).filter(extractRowsForPipe(res), criterion, opts)));
        pipe.s1Rank = (criterion: string, topKOrOpts?: number | Record<string, unknown>, opts?: Record<string, unknown>) => {
          const o = typeof topKOrOpts === "number"
            ? { ...(opts ?? {}), topK: topKOrOpts }
            : (topKOrOpts && typeof topKOrOpts === "object" ? topKOrOpts : opts);
          return attach(prom.then((res) => (globals.s1 as any).rank(extractRowsForPipe(res), criterion, o)));
        };
        return pipe;
      };
      return attach(p);
    };
    const makePipeToolFn = (toolName: string, defaultStringKey?: string) => {
      const base = makeToolFn(toolName, defaultStringKey);
      return (arg?: unknown, extra?: Record<string, unknown>) => wrapPipeablePromise(base(arg, extra));
    };
    globals.Pipe = (source: any) => wrapPipeablePromise(Promise.resolve(source));
    globals.batch = globals.all;

    globals.read = makeToolFn("read", "path");
    globals.grep = (pat?: unknown, pathsOrOpts?: unknown, extra?: Record<string, unknown>) => {
      let payload: Record<string, unknown>;
      if (pat instanceof RegExp) {
        payload = { pattern: pat.source, syntax: "regex", ...(pat.flags.includes("i") ? { case: "insensitive" } : {}) };
      } else if (pat && typeof pat === "object" && !Array.isArray(pat)) {
        payload = { ...(pat as Record<string, unknown>) };
      } else {
        payload = { pattern: String(pat ?? "") };
      }
      if (typeof pathsOrOpts === "string" || Array.isArray(pathsOrOpts)) {
        payload.paths = pathsOrOpts;
      } else if (pathsOrOpts && typeof pathsOrOpts === "object") {
        Object.assign(payload, pathsOrOpts as Record<string, unknown>);
      }
      if (extra && typeof extra === "object") Object.assign(payload, extra);
      return wrapPipeablePromise(
        invokeHostTool("grep", payload).then((r: any) => {
          const isRanked = r?.mode === "ranked"
            || (r?.mode !== "matches" && r?.totalMatches !== 0 && !Array.isArray(r?.matches) && Array.isArray(r?.targets));
          const arr: any[] = isRanked
            ? (Array.isArray(r?.targets) ? [...r.targets] : [])
            : (Array.isArray(r?.matches) ? [...r.matches] : []);
          const attachProp = (k: string, val: unknown) => {
            try { Object.defineProperty(arr, k, { value: val, enumerable: false, configurable: true, writable: true }); } catch {}
          };
          attachProp("matches", isRanked ? (Array.isArray(r?.matches) ? [...r.matches] : []) : arr);
          attachProp("targets", isRanked ? arr : (Array.isArray(r?.targets) ? [...r.targets] : undefined));
          attachProp("mode", r?.mode ?? (isRanked ? "ranked" : "matches"));
          attachProp("totalMatches", r?.totalMatches ?? (Array.isArray(r?.matches) ? r.matches.length : arr.length));
          attachProp("complete", r?.complete ?? true);
          attachProp("textFilesComplete", r?.textFilesComplete ?? (r?.complete ?? true));
          if (r && typeof r === "object") {
            for (const k of ["ok", "status", "syntax", "connections", "groups", "conceptLeads", "hubs", "cursor", "partialReason", "skipped", "text", "error"]) {
              if (k in r) attachProp(k, r[k]);
            }
          }
          return arr;
        }),
      );
    };
    globals.find = makePipeToolFn("find", "pattern");
    globals.ls = makePipeToolFn("ls", "path");
    globals.refs = makePipeToolFn("refs", "target");
    globals.diff = makeToolFn("diff", "scope");
    globals.docs_search = makeToolFn("docs_search", "query");
    const basePatchDeps: PatchRuntimeDeps = {
      getCwd: () => evalAls.getStore()?.cwd || this.defaultCwd,
      isReadOnly: () => this.readOnly,
      isSecretPath: (abs) => isResolvedSecretFsPath(abs, evalAls.getStore()?.cwd || this.defaultCwd),
      invokeHostTool,
      importInPatch: (spec, patchId, patchVersion) =>
        resolveAndImport(spec, this.defaultCwd, this.sessionDir, this.readOnly, { patchId, patchVersion }),
      notifyMutation: (absPaths) => this.notifyRepoMutation(absPaths, this.currentEpoch + 1),
    };
    const ephemeralPatchFactory = createPatchFactory(basePatchDeps);
    const patchFactory = createPatchFactory({
      ...basePatchDeps,
      onCreated: (inst) => {
        this.trackedPatches.add(inst);
      },
    });
    const saveConfigFileViaPatch = async (
      filePath: string,
      nextContent: string,
      saveOpts?: ConfigCstSaveOptions,
      originalText?: string,
    ): Promise<Record<string, unknown>> => {
      const p = ephemeralPatchFactory("config-cst");
      await p.replaceFile(
        filePath,
        nextContent,
        originalText !== undefined ? { baseContent: originalText } : undefined,
      );
      return await p.commit(saveOpts);
    };
    this.framesBridge.setSaveConfigFile(saveConfigFileViaPatch);
    globals.patch = patchFactory;
    const baseEditTool = makeToolFn("edit", "input");
    const isTransformOverloadArg = (v: unknown): boolean =>
      typeof v === "function"
      || (Array.isArray(v) && v.length === 2)
      || (Boolean(v) && typeof v === "object" && !Array.isArray(v) && ("match" in (v as any) || "find" in (v as any) || "old" in (v as any)));
    globals.edit = async (first?: unknown, second?: unknown, third?: Record<string, unknown>) => {
      if (isConfigCstDocument(first)) {
        const saveOpts = typeof second === "string"
          ? { verify: second }
          : (second && typeof second === "object" ? (second as ConfigCstSaveOptions) : undefined);
        return await first.save(saveOpts);
      }
      if (second !== undefined && isTransformOverloadArg(second)) {
        const p = ephemeralPatchFactory("edit-overload");
        const rw = await p.rewrite(first, second as any);
        if (rw.changedSites === 0) {
          return { ok: true, status: "noop", files: [], modified: 0, unchanged: rw.unchangedSites };
        }
        const commitRes = await p.commit(third);
        return { ...commitRes, unchanged: rw.unchangedSites };
      }
      if (typeof first === "string" && typeof second === "string") {
        return baseEditTool({ input: first, verify: second });
      }
      return baseEditTool(first, second && typeof second === "object" ? (second as Record<string, unknown>) : undefined);
    };
    globals.write = async (pathOrObj: unknown, content?: string, opts?: Record<string, unknown>) => {
      if (typeof pathOrObj === "string") {
        return invokeHostTool("write", { path: pathOrObj, content: content ?? "", ...(opts ?? {}) });
      }
      return invokeHostTool("write", pathOrObj ?? {});
    };
    globals.lsp_validate = makeToolFn("lsp_validate", "paths");
    globals.jobs = makeToolFn("jobs", "id");
    globals.web_fetch = makeToolFn("web_fetch", "urls");
    globals.web_search = makeToolFn("web_search", "query");
    const PROXY_RESERVED_PROPS = new Set([
      "then",
      "catch",
      "finally",
      "toJSON",
      "valueOf",
      "toString",
      "constructor",
      "prototype",
      "__esModule",
      "$$typeof",
    ]);
    const resolveReservedProxyProp = (target: object, prop: string | symbol, tag: string): { handled: boolean; value?: unknown } => {
      if (prop === Symbol.toStringTag) return { handled: true, value: tag };
      if (typeof prop === "symbol") return { handled: true, value: undefined };
      if (!PROXY_RESERVED_PROPS.has(prop)) return { handled: false };
      if (prop === "toString") return { handled: true, value: () => `[object ${tag}]` };
      if (prop === "valueOf") return { handled: true, value: () => target };
      if (prop === "constructor") return { handled: true, value: Object };
      return { handled: true, value: undefined };
    };
    const toolsCallableTarget = async (req: any, extra?: any) => {
      if (typeof req === "string") {
        if (extra && typeof extra === "object" && !this.excludedTools.has(req)) {
          return await makeToolFn(req)(extra);
        }
        return await makeToolFn("tools")({ request: req, ...(extra && typeof extra === "object" ? { arguments: extra } : {}) });
      }
      if (req && typeof req === "object" && typeof req.request === "string") {
        const targetName = String(req.request);
        if (req.arguments && typeof req.arguments === "object" && !this.excludedTools.has(targetName)) {
          return await makeToolFn(targetName)(req.arguments);
        }
        return await makeToolFn("tools")(req);
      }
      throw new TypeError("tools(...) expects { request: '<toolName>', arguments?: {...} } or tools.<toolName>({...})");
    };
    globals.tools = new Proxy(toolsCallableTarget as any, {
      get: (t, prop) => {
        if (prop === "toJSON") return () => ({});
        const reserved = resolveReservedProxyProp(t, prop, "jeito.tools");
        if (reserved.handled) return reserved.value;
        if (typeof prop !== "string") return undefined;
        if (this.excludedTools.has(prop)) return undefined;
        return makeToolFn(prop);
      },
      has: (_t, prop) => {
        if (typeof prop !== "string") return false;
        return !this.excludedTools.has(prop);
      },
    });
    globals.ALL_TOOLS = [];
    globals.searchTools = async (query: string, opts?: Record<string, unknown>) =>
      invokeHostTool("tools.search", [{ query: String(query ?? ""), ...(opts && typeof opts === "object" ? opts : {}) }]);
    globals.describeTool = async (name: string) =>
      invokeHostTool("tools.describe", [{ name: String(name ?? "") }]);
    globals.describeNamespace = async (name: string) =>
      invokeHostTool("tools.describeNamespace", [{ name: String(name ?? "") }]);
    globals.api = async (queryOrName?: unknown) => {
      if (Array.isArray(queryOrName)) {
        return Promise.all(queryOrName.map((item) => invokeHostTool("tools.describe", [{ name: String(item ?? "") }])));
      }
      if (queryOrName && typeof queryOrName === "object") {
        const rec = queryOrName as Record<string, unknown>;
        if (typeof rec.query === "string") {
          return invokeHostTool("tools.search", [{ query: rec.query, ...(typeof rec.namespace === "string" ? { namespace: rec.namespace } : {}) }]);
        }
        if (typeof rec.namespace === "string") {
          return invokeHostTool("tools.describeNamespace", [{ name: rec.namespace }]);
        }
      }
      const target = String(queryOrName ?? "").trim();
      if (!target) {
        return invokeHostTool("tools.search", [{ query: "" }]);
      }
      if (target.startsWith("mcp__") && !target.slice(5).includes("__")) {
        return invokeHostTool("tools.describeNamespace", [{ name: target.slice(5) }]);
      }
      const desc = await invokeHostTool("tools.describe", [{ name: target }]);
      if (desc !== null && desc !== undefined) return desc;
      return invokeHostTool("tools.describeNamespace", [{ name: target }]);
    };
    globals.image = (input: unknown) => {
      const store = evalAls.getStore();
      let block: { type: "image"; data: string; mimeType: string } | null = null;
      if (typeof input === "string") {
        const trimmed = input.trim();
        const dataUrlMatch = /^data:(image\/[A-Za-z0-9.+-]+);base64,([\s\S]+)$/i.exec(trimmed);
        if (dataUrlMatch) {
          block = { type: "image", mimeType: dataUrlMatch[1]!.toLowerCase(), data: dataUrlMatch[2]!.replace(/\s+/g, "") };
        } else if (REAL_FS.existsSync(isAbsolute(trimmed) ? trimmed : resolve(store?.cwd || this.defaultCwd, trimmed))) {
          const abs = isAbsolute(trimmed) ? trimmed : resolve(store?.cwd || this.defaultCwd, trimmed);
          if (!isResolvedSecretFsPath(abs, store?.cwd || this.defaultCwd)) {
            const ext = extname(abs).toLowerCase();
            const mimeType = ext === ".jpg" || ext === ".jpeg" ? "image/jpeg" : ext === ".webp" ? "image/webp" : ext === ".gif" ? "image/gif" : "image/png";
            block = { type: "image", mimeType, data: REAL_FS.readFileSync(abs).toString("base64") };
          }
        }
      } else if (input && typeof input === "object") {
        const rec = input as Record<string, unknown>;
        if (typeof rec.data === "string" && typeof rec.mimeType === "string") {
          block = { type: "image", data: rec.data, mimeType: rec.mimeType };
        }
      }
      if (block && store) {
        store.images ??= [];
        store.images.push(block);
      }
      return block;
    };
    globals.exit = (value?: unknown) => {
      const store = evalAls.getStore();
      if (store) {
        store.earlyExit = { called: true, value };
      }
      const sentinel: any = new Error("__JEITO_REPL_EXIT__");
      sentinel.__jeitoEarlyExit = true;
      sentinel.__jeitoExitValue = value;
      throw sentinel;
    };

    globals.ego = new Proxy({}, {
      get(t, prop) {
        const reserved = resolveReservedProxyProp(t, prop, "jeito.ego");
        if (reserved.handled) return reserved.value;
        if (typeof prop !== "string") return undefined;
        if (prop === "tab") {
          return (tabName: string, spaceScope?: string | number | null) =>
            createEgoTabClient(tabName, (op, payload) => invokeHostTool(op, [payload]), undefined, spaceScope);
        }
        if (prop === "space") {
          return (spaceIdOrName?: string | number) =>
            createEgoSpaceClient(spaceIdOrName, (op, payload) => invokeHostTool(op, [payload]));
        }
        if (prop === "run") {
          return async (codeOrFn: unknown, opts?: Record<string, unknown>) => {
            if (typeof codeOrFn === "function") {
              return invokeHostTool("ego.run", [{
                code: Function.prototype.toString.call(codeOrFn),
                isFn: true,
                ...(opts && typeof opts === "object" ? opts : {}),
              }]);
            }
            return invokeHostTool("ego.run", opts !== undefined ? [codeOrFn, opts] : [codeOrFn]);
          };
        }
        return async (...args: unknown[]) => invokeHostTool(`ego.${prop}`, args);
      },
    });
    globals.ws = this.buildWorkspaceLibsProxy();
    globals.s1 = new Proxy({}, {
      get(t, prop) {
        const reserved = resolveReservedProxyProp(t, prop, "jeito.s1");
        if (reserved.handled) return reserved.value;
        if (typeof prop !== "string") return undefined;
        return async (...args: unknown[]) => invokeHostTool(`s1.${prop}`, args);
      },
    });
    globals.verify = new Proxy({}, {
      get(t, prop) {
        const reserved = resolveReservedProxyProp(t, prop, "jeito.verify");
        if (reserved.handled) return reserved.value;
        if (typeof prop !== "string") return undefined;
        return async (...args: unknown[]) => {
          if (prop === "disagree") {
            const activeCwd = evalAls.getStore()?.cwd || engine.defaultCwd;
            return await runProbeDisagree(args[0], args[1], args[2], args[3] as any, { cwd: activeCwd });
          }
          if (prop === "prosecute") {
            if (engine.readOnly) {
              throw new Error("verify.prosecute is disabled in read-only codemode sessions");
            }
            const activeCwd = evalAls.getStore()?.cwd || engine.defaultCwd;
            return await runVerifyProsecute(args[0], { cwd: activeCwd });
          }
          if (prop === "journey") {
            return await runVerifyJourney(args[0], {
              readOnly: engine.readOnly,
              getVmFetch: () => (engine.mainGlobals?.fetch as typeof globalThis.fetch | undefined),
              syncVmFetch: (fn) => {
                const prevDesc = Object.getOwnPropertyDescriptor(engine.mainGlobals, "fetch");
                Object.defineProperty(engine.mainGlobals, "fetch", {
                  value: fn,
                  writable: true,
                  enumerable: true,
                  configurable: true,
                });
                return () => {
                  if (prevDesc) {
                    Object.defineProperty(engine.mainGlobals, "fetch", prevDesc);
                  }
                };
              },
            });
          }
          let payloadArgs: unknown[] = args;
          if (prop === "race") {
            // Native V8 async closures mode: verify.race([() => fnA(), () => fnB()], opts?)
            // or verify.race({ actors: [() => fnA(), () => fnB()], setup?, invariant?, schedules?, seed?, stallThresholdMs? })
            const a0 = args[0];
            const a1 = args[1];
            const closureActors: Array<(...fnArgs: unknown[]) => unknown> | null =
              Array.isArray(a0) && a0.length > 0 && a0.every((f) => typeof f === "function")
                ? (a0 as Array<(...fnArgs: unknown[]) => unknown>)
                : (a0 && typeof a0 === "object" && !Array.isArray(a0)
                  && Array.isArray((a0 as Record<string, unknown>).actors)
                  && ((a0 as Record<string, unknown>).actors as unknown[]).length > 0
                  && ((a0 as Record<string, unknown>).actors as unknown[]).every((f) => typeof f === "function"))
                  ? ((a0 as Record<string, unknown>).actors as Array<(...fnArgs: unknown[]) => unknown>)
                  : null;
            if (closureActors) {
              const raceOpts = (Array.isArray(a0) ? (a1 && typeof a1 === "object" ? a1 : {}) : a0) as Record<string, unknown>;
              const schedules = Math.max(1, Math.min(64, Math.floor(Number(raceOpts.schedules ?? 8) || 8)));
              const baseSeed = Number.isFinite(Number(raceOpts.seed)) ? (Number(raceOpts.seed) >>> 0) : 0x517cc1b7;
              const stallThresholdMs = Math.max(10, Number(raceOpts.stallThresholdMs ?? 100) || 100);
              const setupFn = typeof raceOpts.setup === "function" ? (raceOpts.setup as (ctx: any) => any) : undefined;
              const invariantFn = typeof raceOpts.invariant === "function" ? (raceOpts.invariant as (ctx: any, results: any[]) => any) : undefined;
              const makeRng = (seedVal: number) => {
                let s = seedVal >>> 0;
                return () => {
                  s = (s + 0x6d2b79f5) >>> 0;
                  let t = Math.imul(s ^ (s >>> 15), 1 | s);
                  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
                  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
                };
              };
              const violations: Array<{ scheduleIndex: number; seed: string; kind: string; error: string }> = [];
              let failingSeed: string | undefined;
              let maxStallMs = 0;
              let lastResults: Array<{ actorIndex: number; ok: boolean; value?: unknown; error?: string }> = [];
              for (let sIdx = 0; sIdx < schedules; sIdx++) {
                const seedNum = (baseSeed + Math.imul(sIdx + 1, 2654435761)) >>> 0;
                const seedHex = `0x${seedNum.toString(16).padStart(8, "0")}`;
                const rng = makeRng(seedNum);
                const order = closureActors.map((_, idx) => idx);
                for (let i = order.length - 1; i > 0; i--) {
                  const j = Math.floor(rng() * (i + 1));
                  const tmp = order[i]!;
                  order[i] = order[j]!;
                  order[j] = tmp;
                }
                let state: unknown;
                try {
                  if (setupFn) state = await setupFn({ scheduleIndex: sIdx, seed: seedHex });
                } catch (err) {
                  if (!failingSeed) failingSeed = seedHex;
                  violations.push({ scheduleIndex: sIdx, seed: seedHex, kind: "setup_error", error: err instanceof Error ? err.message : String(err) });
                  continue;
                }
                const tStart = performance.now();
                const settled = await Promise.all(order.map(async (actorIndex) => {
                  const yieldMode = Math.floor(rng() * 4);
                  if (yieldMode === 1) await Promise.resolve();
                  else if (yieldMode === 2) await new Promise<void>((r) => setImmediate(r));
                  else if (yieldMode === 3) await new Promise<void>((r) => setTimeout(r, Math.floor(rng() * 4)));
                  const fn = closureActors[actorIndex]!;
                  const aStart = performance.now();
                  try {
                    const val = await fn({ actorIndex, scheduleIndex: sIdx, seed: seedHex, state });
                    const elapsed = performance.now() - aStart;
                    if (elapsed > maxStallMs) maxStallMs = elapsed;
                    return { actorIndex, ok: true, value: val };
                  } catch (err) {
                    const elapsed = performance.now() - aStart;
                    if (elapsed > maxStallMs) maxStallMs = elapsed;
                    return { actorIndex, ok: false, error: err instanceof Error ? err.message : String(err) };
                  }
                }));
                const schedElapsed = performance.now() - tStart;
                if (schedElapsed > maxStallMs) maxStallMs = schedElapsed;
                settled.sort((x, y) => x.actorIndex - y.actorIndex);
                lastResults = settled;
                const actorErr = settled.find((r) => !r.ok);
                if (actorErr && !invariantFn) {
                  if (!failingSeed) failingSeed = seedHex;
                  violations.push({ scheduleIndex: sIdx, seed: seedHex, kind: "actor_error", error: actorErr.error || "actor threw" });
                }
                if (invariantFn) {
                  try {
                    const verdict = await invariantFn(state, settled);
                    if (verdict === false) {
                      if (!failingSeed) failingSeed = seedHex;
                      violations.push({ scheduleIndex: sIdx, seed: seedHex, kind: "invariant_failed", error: "invariant() returned false" });
                    }
                  } catch (err) {
                    if (!failingSeed) failingSeed = seedHex;
                    violations.push({ scheduleIndex: sIdx, seed: seedHex, kind: "invariant_threw", error: err instanceof Error ? err.message : String(err) });
                  }
                }
              }
              const ok = violations.length === 0;
              return {
                ok,
                mode: "v8-closures",
                schedule: {
                  ok,
                  actors: closureActors.length,
                  schedulesRun: schedules,
                  stallThresholdMs,
                  maxStallMs: Number(maxStallMs.toFixed(2)),
                  ...(failingSeed ? { failingSeed } : {}),
                  reproducible: !ok,
                  violations,
                },
                results: lastResults,
              };
            }
            payloadArgs = args.map((arg, idx) => {
              if (idx === 0 && typeof arg === "function") {
                return { fn: Function.prototype.toString.call(arg) };
              }
              if (!arg || typeof arg !== "object" || Array.isArray(arg)) return arg;
              const copy: Record<string, unknown> = { ...(arg as Record<string, unknown>) };
              for (const fnKey of ["setup", "actor", "invariant", "fn"]) {
                if (typeof copy[fnKey] === "function") {
                  copy[fnKey] = Function.prototype.toString.call(copy[fnKey]);
                }
              }
              return copy;
            });
          }
          if (prop === "perturb") {
            const activeCwd = evalAls.getStore()?.cwd || engine.defaultCwd;
            const normArg = (raw: unknown): unknown => {
              if (isLiveV8Patch(raw)) return { patch: raw.exportStagedMap() };
              if (raw && typeof raw === "object" && !Array.isArray(raw)) {
                const rec = { ...(raw as Record<string, unknown>) };
                if (isLiveV8Patch(rec.patch)) rec.patch = rec.patch.exportStagedMap();
                return rec;
              }
              return raw;
            };
            const normalized = args.length > 0 ? normArg(args[0]) : {};
            if (!engine.hostCall) {
              return await runVerifyPerturb(normalized, { cwd: activeCwd });
            }
            try {
              return await invokeHostTool("verify.perturb", [normalized]);
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              if (!engine.readOnly && /not registered|not connected|unavailable|Unhandled mock tool/i.test(msg)) {
                return await runVerifyPerturb(normalized, { cwd: activeCwd });
              }
              throw err;
            }
          }
          return invokeHostTool(`verify.${prop}`, payloadArgs);
        };
      },
    });
    const serializeFunctionsDeep = (value: unknown, depth = 0): unknown => {
      if (typeof value === "function") return Function.prototype.toString.call(value);
      if (!value || typeof value !== "object" || depth > 4) return value;
      if (Array.isArray(value)) return value.map((item) => serializeFunctionsDeep(item, depth + 1));
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out[k] = serializeFunctionsDeep(v, depth + 1);
      }
      return out;
    };
    const collectTxPlan = async (spec: unknown, extraOpts: Record<string, unknown> = {}) => {
      if (typeof spec === "function") {
        const ops: Array<Record<string, unknown>> = [];
        const recorder = {
          async read(p: string) { return await invokeHostTool("read", { path: p }); },
          async edit(arg: unknown) { ops.push({ kind: "edit", arg }); return { ok: true, virtual: true }; },
          async write(path: string, content: string, overwrite = true) { ops.push({ kind: "write", path, content, overwrite }); return { ok: true, virtual: true }; },
        };
        await (spec as (s: typeof recorder) => unknown)(recorder);
        return { ops, ...extraOpts };
      }
      if (typeof spec === "string") return { input: spec, patch: spec, ...extraOpts };
      return spec && typeof spec === "object" ? { ...(spec as Record<string, unknown>), ...extraOpts } : { ...extraOpts };
    };
    const txTransaction = async (fn: (t: any) => unknown) => {
      const b = (await invokeHostTool("tx.begin", [{}])) as any;
      if (!b || b.ok === false || !b.txId) throw new Error(b?.error || "tx.begin failed");
      const txId = b.txId;
      const cap = async (p: string) => {
        const c = (await invokeHostTool("tx.capture", [{ txId, path: p }])) as any;
        if (c && c.ok === false) throw new Error(c.error || "tx.capture failed");
      };
      const rec = async (p: string) => {
        const r = (await invokeHostTool("tx.capture", [{ txId, path: p, phase: "after" }])) as any;
        if (r && r.ok === false) throw new Error(r.error || "tx.capture(after) failed");
      };
      const t = {
        async read(p: string) { return await invokeHostTool("read", { path: p }); },
        async edit(arg: unknown) {
          let payload: any;
          if (typeof arg === "string") payload = { input: arg };
          else if (arg && typeof arg === "object") {
            const n = (await invokeHostTool("tx.normalizeEdit", [arg])) as any;
            if (!n || n.ok === false || !n.normalized || typeof n.normalized.input !== "string") {
              throw new Error(n?.error || "tx.edit failed to normalize edit");
            }
            payload = n.normalized;
          } else throw new Error("tx.edit expects a patch string or structured edit object");
          const paths: string[] = [];
          const seen = new Set<string>();
          for (const m of String(payload.input).matchAll(/^\[([^\]#\r\n]+)#[^\]]+\]/gm)) {
            if (m[1]) {
              const p = m[1].trim();
              if (!seen.has(p)) { seen.add(p); paths.push(p); await cap(p); }
            }
          }
          const res = await invokeHostTool("edit", payload);
          for (const p of paths) await rec(p);
          return res;
        },
        async write(path: string, content: string, overwrite = true) {
          await cap(path);
          const res = await invokeHostTool("write", { path, content, overwrite });
          await rec(path);
          return res;
        },
      };
      try {
        const res = await fn(t);
        const cm = (await invokeHostTool("tx.commit", [{ txId }])) as any;
        if (cm && cm.ok === false) throw new Error(cm.error || "tx.commit failed");
        return res;
      } catch (err) {
        try { await invokeHostTool("tx.rollback", [{ txId }]); } catch {}
        throw err;
      }
    };
    const txBaseFn = (fn: (t: any) => unknown) => txTransaction(fn);
    globals.tx = new Proxy(txBaseFn, {
      get(t, prop) {
        if (prop === Symbol.toStringTag) return "jeito.tx";
        if (typeof prop === "symbol") return undefined;
        if (PROXY_RESERVED_PROPS.has(prop)) {
          return prop === "toJSON" || prop === "inspect" || prop === "then" || prop === "catch" || prop === "finally"
            ? undefined
            : Reflect.get(t, prop);
        }
        if (typeof prop !== "string") return undefined;
        if (prop === "transaction") return txTransaction;
        if (prop === "fork") {
          return async (plansObj: Record<string, unknown>, opts: Record<string, unknown> = {}) => {
            const plans: Record<string, unknown> = {};
            for (const [name, spec] of Object.entries(plansObj ?? {})) {
              plans[name] = await collectTxPlan(spec);
            }
            return invokeHostTool("tx.fork", [plans, opts]);
          };
        }
        if (prop === "shadow") {
          return async (fnOrPatch: unknown, opts: Record<string, unknown> = {}) =>
            invokeHostTool("tx.shadow", [await collectTxPlan(fnOrPatch, opts)]);
        }
        return async (...args: unknown[]) => invokeHostTool(`tx.${prop}`, args);
      },
    });

    // Full main @ 223a789 organ surface inside the live V8 REPL
    const makeNamespaceProxy = (ns: string) => new Proxy({}, {
      get(t, prop) {
        const reserved = resolveReservedProxyProp(t, prop, `jeito.${ns}`);
        if (reserved.handled) return reserved.value;
        if (typeof prop !== "string") return undefined;
        return async (...args: unknown[]) => invokeHostTool(`${ns}.${prop}`, args);
      },
    });
    const probeBaseFn = async (...args: unknown[]) =>
      invokeHostTool("probe.call", args.map((arg) => serializeFunctionsDeep(arg)));
    globals.probe = new Proxy(probeBaseFn, {
      get(t, prop) {
        if (prop === Symbol.toStringTag) return "jeito.probe";
        if (typeof prop === "symbol") return undefined;
        if (PROXY_RESERVED_PROPS.has(prop)) {
          return prop === "toJSON" || prop === "inspect" || prop === "then" || prop === "catch" || prop === "finally"
            ? undefined
            : Reflect.get(t, prop);
        }
        if (typeof prop !== "string") return undefined;
        if (prop === "disagree") {
          return async (fnA: unknown, fnB: unknown, inputsOrArb?: unknown, maybeOpts?: Record<string, unknown>) => {
            const activeCwd = evalAls.getStore()?.cwd || engine.defaultCwd;
            return await runProbeDisagree(fnA, fnB, inputsOrArb, maybeOpts as any, { cwd: activeCwd });
          };
        }
        if (prop === "fuzz") {
          return async (targetOrFn?: unknown, arbitrariesOrOpts?: unknown, maybeOpts?: Record<string, unknown>) => {
            const activeCwd = evalAls.getStore()?.cwd || engine.defaultCwd;
            // Live V8 JS functions (or standalone V8 without hostCall) execute directly in-process
            // so closures, `Decimal`, and live `fc` arbitraries work with zero serialization loss.
            if (
              typeof targetOrFn === "function"
              || !engine.hostCall
              || Array.isArray(arbitrariesOrOpts)
              || (arbitrariesOrOpts && typeof arbitrariesOrOpts === "object" && typeof (arbitrariesOrOpts as any).generate === "function")
            ) {
              return await runProbeFuzz(targetOrFn, arbitrariesOrOpts, maybeOpts as any, { cwd: activeCwd });
            }
            return invokeHostTool("probe.fuzz", [
              serializeFunctionsDeep(targetOrFn),
              ...(arbitrariesOrOpts !== undefined ? [serializeFunctionsDeep(arbitrariesOrOpts)] : []),
              ...(maybeOpts !== undefined ? [serializeFunctionsDeep(maybeOpts)] : []),
            ]);
          };
        }
        return async (...args: unknown[]) =>
          invokeHostTool(`probe.${prop}`, args.map((arg) => serializeFunctionsDeep(arg)));
      },
    });
    globals.world = makeNamespaceProxy("world");
    globals.refactor = makeNamespaceProxy("refactor");
    globals.git = makeNamespaceProxy("git");
    globals.gh = makeNamespaceProxy("gh");
    const fsBaseProxy = makeNamespaceProxy("fs");
    const fsUpdateJson = async (
      filePath: string,
      mutatorFn: (doc: any) => unknown,
      opts?: { allowRedactedWrite?: boolean },
    ) => {
      if (this.readOnly) {
        throw new Error("fs.updateJson is refused in read-only mode (--permission)");
      }
      if (typeof mutatorFn !== "function") {
        throw new TypeError("fs.updateJson(path, mutatorFn) requires a mutator function");
      }
      const rawPath = String(filePath ?? "").trim();
      if (!rawPath) throw new Error("fs.updateJson requires a non-empty file path");
      const doc = await invokeHostTool("fs.readJson", [rawPath]);
      const returned = await mutatorFn(doc);
      const nextDoc = returned === undefined ? doc : returned;
      const nextJson = JSON.stringify(nextDoc);
      if (nextJson === undefined) {
        throw new Error("fs.updateJson mutator produced a non-JSON value (undefined)");
      }
      const wr = (await invokeHostTool("fs.writeJsonAtomic", [{
        path: rawPath,
        nextJson,
        ...(opts?.allowRedactedWrite === true ? { allowRedactedWrite: true } : {}),
      }])) as Record<string, unknown>;
      if (wr && typeof wr === "object" && (wr as any).ok === false) {
        const err = new Error(String((wr as any).error || "fs.updateJson write failed"));
        Object.assign(err, wr);
        throw err;
      }
      return wr;
    };
    const fsTransform = async (
      pathsOrArray: string | Array<string | { path?: string }>,
      fn: (rawText: string, filePath: string) => unknown,
      opts?: { dryRun?: boolean; allowSyntax?: boolean },
    ) => {
      if (this.readOnly) {
        throw new Error("fs.transform is refused in read-only mode (--permission)");
      }
      if (typeof fn !== "function") {
        throw new TypeError("fs.transform(paths, fn) requires a transform function");
      }
      return await (globals.edit as any)(
        pathsOrArray,
        (rawText: string, site: { path: string }) => fn(rawText, site.path),
        opts,
      );
    };
    const isReadOnlyFs = this.readOnly;
    const FS_SINGLE_PATH_OPS = new Set(["read", "readText", "readJson", "stat", "exists", "readLines", "readJsonl"]);
    const fsRm = async (targetPath: unknown, rmOpts?: Record<string, unknown>) => {
      const rawPath = targetPath && typeof targetPath === "object" && !Array.isArray(targetPath)
        ? extractPathInput(targetPath)
        : String(targetPath ?? "").trim();
      if (!rawPath) {
        throw new Error("fs.rm(path, opts?) requires a non-empty path");
      }
      const activeCwd = evalAls.getStore()?.cwd || this.defaultCwd;
      const resolvedPath = isAbsolute(rawPath) ? resolve(rawPath) : resolve(activeCwd, rawPath);
      const options = targetPath && typeof targetPath === "object" && !Array.isArray(targetPath) && !rmOpts
        ? (() => {
            const { path: _p, ...rest } = targetPath as Record<string, unknown>;
            return Object.keys(rest).length > 0 ? rest : undefined;
          })()
        : (rmOpts && typeof rmOpts === "object" ? rmOpts : undefined);
      await REAL_FS_PROMISES.rm(resolvedPath, options as any);
      this.notifyRepoMutation([resolvedPath], this.currentEpoch + 1);
      return { ok: true, path: rawPath, resolved: resolvedPath };
    };
    const fsWithTempDir = async <T = unknown>(
      fnOrPrefix: ((dir: string) => Promise<T> | T) | string,
      optsOrFn?: { prefix?: string } | ((dir: string) => Promise<T> | T),
    ): Promise<T> => {
      if (isReadOnlyFs) {
        throw new Error("fs.withTempDir is refused in read-only mode (--permission)");
      }
      const fn = typeof fnOrPrefix === "function" ? fnOrPrefix : (typeof optsOrFn === "function" ? optsOrFn : undefined);
      if (!fn) {
        throw new TypeError("fs.withTempDir(fn, opts?) requires a callback function");
      }
      const rawPrefix = typeof fnOrPrefix === "string"
        ? fnOrPrefix
        : (optsOrFn && typeof optsOrFn === "object" && typeof optsOrFn.prefix === "string" ? optsOrFn.prefix : "jeito-tmp-");
      const safePrefix = rawPrefix.replace(/[^A-Za-z0-9._-]/g, "_") || "jeito-tmp-";
      const dir = REAL_FS.mkdtempSync(join(tmpdir(), safePrefix));
      try {
        return await fn(dir);
      } finally {
        try {
          REAL_FS.rmSync(dir, { recursive: true, force: true });
        } catch {}
      }
    };
    globals.fs = new Proxy(fsBaseProxy, {
      get(t, prop, recv) {
        if (prop === "updateJson") return fsUpdateJson;
        if (prop === "transform") return fsTransform;
        if (prop === "rm") return fsRm;
        if (prop === "withTempDir") return fsWithTempDir;
        if (isReadOnlyFs && (prop === "mkdir" || prop === "copy" || prop === "write")) {
          return async () => {
            throw new Error(`fs.${String(prop)} is refused in read-only mode (--permission)`);
          };
        }
        if (typeof prop === "string" && prop === "statBatch") {
          return async (arg: unknown, ...rest: unknown[]) => {
            const normalized = Array.isArray(arg) ? extractPathArrayInput(arg) : arg;
            return invokeHostTool("fs.statBatch", [normalized, ...rest]);
          };
        }
        if (typeof prop === "string" && FS_SINGLE_PATH_OPS.has(prop)) {
          return async (arg: unknown, ...rest: unknown[]) => {
            const extracted = arg && typeof arg === "object" && !Array.isArray(arg) && !("paths" in (arg as Record<string, unknown>))
              ? extractPathInput(arg)
              : undefined;
            if (extracted) return invokeHostTool(`fs.${prop}`, [extracted, ...rest]);
            return invokeHostTool(`fs.${prop}`, [arg, ...rest]);
          };
        }
        return Reflect.get(t, prop, recv);
      },
    });
    const armSpillTruncated = (val: unknown): unknown => {
      if (val && typeof val === "object" && (val as Record<string, unknown>).__jeitoSpillTruncated === true) {
        const rec = val as Record<string, unknown>;
        try {
          Object.defineProperty(rec, Symbol.toPrimitive, {
            value() {
              const fieldPart = typeof rec.field === "string" && rec.field ? `'${rec.field}'` : `'${String(rec.id ?? "ev")}'`;
              const kindWord = rec.isString ? "string" : "value";
              const bytes = Number(rec.totalBytes ?? 0);
              const sizeLabel = bytes >= 1024 ? `${Math.round(bytes / 1024)}KB` : `${bytes}B`;
              const sliceArg = typeof rec.field === "string" && rec.field && rec.isString ? `, '${rec.field}'` : "";
              throw new Error(
                `Spilled ${kindWord} ${fieldPart} is ${sizeLabel} — use spill.slice('${String(rec.id ?? "")}'${sliceArg}, 1, 80) or spill.search('${String(rec.id ?? "")}', pat) instead of String(spill.get(...))`,
              );
            },
            enumerable: false,
            configurable: true,
          });
        } catch {}
      }
      return val;
    };
    const makeSpillAwareProxy = (ns: "frames" | "spill") => {
      const base = makeNamespaceProxy(ns);
      return new Proxy(base, {
        get(t, prop, recv) {
          if (prop === "get") {
            return async (...args: unknown[]) => armSpillTruncated(await invokeHostTool(`${ns}.get`, args));
          }
          if (prop === "last") {
            return async (...args: unknown[]) => {
              const res = await invokeHostTool(`${ns}.last`, args);
              if (typeof res === "string") {
                return decorateRawOutputResult({ ok: true, text: res }, () => res);
              }
              return decorateRawOutputResult(res);
            };
          }
          return Reflect.get(t, prop, recv);
        },
      });
    };
    globals.frames = makeSpillAwareProxy("frames");
    globals.spill = makeSpillAwareProxy("spill");
    const libBaseProxy = makeNamespaceProxy("lib");
    globals.lib = new Proxy(libBaseProxy, {
      get(t, prop, recv) {
        if (prop === "save") {
          return async (...args: unknown[]) =>
            invokeHostTool("lib.save", args.map((arg) => serializeFunctionsDeep(arg)));
        }
        return Reflect.get(t, prop, recv);
      },
    });
    globals.sessions = makeNamespaceProxy("sessions");
    globals.intent = makeNamespaceProxy("intent");
    globals.council = globals.intent;
    const teamBaseProxy = makeNamespaceProxy("team");
    globals.team = new Proxy(teamBaseProxy, {
      get(t, prop, recv) {
        if (prop === "assign") {
          return async (opts: Record<string, unknown> = {}) => {
            const plan: any = await invokeHostTool("team.prepareAssignment", [opts]);
            if (!plan || plan.ok === false) return plan;
            const toolsObj: any = globals.tools;
            if (plan.mode === "send_persistent" && typeof toolsObj?.subagent_send === "function") {
              const dispatched = await toolsObj.subagent_send({
                name: plan.name,
                message: plan.message,
                ...(Array.isArray(opts.attach) ? { attach: opts.attach } : {}),
              });
              return { ...plan, dispatched };
            }
            if (plan.mode === "resume_session" && plan.sessionPath && typeof toolsObj?.subagent_resume === "function") {
              const dispatched = await toolsObj.subagent_resume({
                sessionPath: plan.sessionPath,
                name: plan.name,
                message: plan.message,
                ...(Array.isArray(opts.attach) ? { attach: opts.attach } : {}),
              });
              return { ...plan, dispatched };
            }
            if (typeof toolsObj?.subagent === "function") {
              const dispatched = await toolsObj.subagent({
                name: plan.name,
                zone: plan.zone,
                task: plan.task,
                ...(opts.model ? { model: opts.model } : {}),
                ...(opts.thinking ? { thinking: opts.thinking } : {}),
                ...(opts.tools ? { tools: opts.tools } : {}),
                ...(opts.delivery ? { delivery: opts.delivery } : {}),
                ...(Array.isArray(opts.attach) ? { attach: opts.attach } : {}),
              });
              return { ...plan, dispatched };
            }
            return plan;
          };
        }
        return Reflect.get(t, prop, recv);
      },
    });
    globals.graph = makeNamespaceProxy("graph");
    globals.code = makeNamespaceProxy("code");
    globals.docs = makeNamespaceProxy("docs");
    globals.visual = makeNamespaceProxy("visual");
    globals.delta = makeNamespaceProxy("delta");
    const webFallbackProxy = makeNamespaceProxy("web");
    globals.web = new Proxy(webFallbackProxy, {
      get(t, prop, recv) {
        if (prop === "fetch") {
          return async (urls: unknown, opts?: Record<string, unknown>) => {
            if (urls && typeof urls === "object" && !Array.isArray(urls)) {
              return invokeHostTool("web_fetch", { ...(urls as Record<string, unknown>), ...(opts ?? {}) });
            }
            return invokeHostTool("web_fetch", { urls: Array.isArray(urls) ? urls : [urls], ...(opts ?? {}) });
          };
        }
        if (prop === "search") {
          return async (query: unknown, opts?: Record<string, unknown>) => {
            if (query && typeof query === "object" && !Array.isArray(query)) {
              return invokeHostTool("web_search", { ...(query as Record<string, unknown>), ...(opts ?? {}) });
            }
            return invokeHostTool("web_search", { query, ...(opts ?? {}) });
          };
        }
        return Reflect.get(t, prop, recv);
      },
    });
    globals.survey = makeNamespaceProxy("survey");
    const labBaseProxy = makeNamespaceProxy("lab");
    globals.lab = new Proxy(labBaseProxy, {
      get(t, prop, recv) {
        if (prop === "compare") {
          return async (first: unknown, second?: unknown) => {
            if (first && typeof first === "object" && !Array.isArray(first)) {
              const rec = first as Record<string, unknown>;
              const hasPatchValues = Object.values(rec).some((v) => isLiveV8Patch(v));
              if (hasPatchValues) {
                const patchesPayload: Record<string, Record<string, string | null>> = {};
                for (const [k, v] of Object.entries(rec)) {
                  patchesPayload[k] = isLiveV8Patch(v) ? v.exportStagedMap() : (v as Record<string, string | null>);
                }
                return invokeHostTool("lab.compare", [{ patches: patchesPayload, ...(second && typeof second === "object" ? (second as Record<string, unknown>) : {}) }]);
              }
            }
            return invokeHostTool("lab.compare", second !== undefined ? [first, second] : [first]);
          };
        }
        return Reflect.get(t, prop, recv);
      },
    });
    // Shadowable lazy read-only `frames.sqlite` bridge (`last.<tool>`, `last.all(tool)`, `$frame(id)`)
    globals.last = this.framesBridge.buildLastGlobal();
    globals.$frame = (id: string) => this.framesBridge.resolveFrameSync(id);
    // Native relational SQL engine (`sql(query, params?)` & `sql(data, query, params?)`)
    globals.sql = (queryOrData: unknown, maybeQueryOrParams?: unknown, maybeParams?: unknown) => {
      const activeCwd = evalAls.getStore()?.cwd || this.defaultCwd;
      const framePaths = this.framesBridge.getPaths();
      return runGlobalSql(queryOrData, maybeQueryOrParams, maybeParams, {
        cwd: activeCwd,
        framesDbPath: framePaths.dbPath,
        parentFramesDbPath: framePaths.parentDbPath,
        isSecretPath: (abs) => isResolvedSecretFsPath(abs, activeCwd),
        getLatestTrace: () => this.latestTraceResult,
        readDiskFile: (rawPath: string) => {
          const abs = isAbsolute(rawPath) ? rawPath : resolve(activeCwd, rawPath);
          if (isResolvedSecretFsPath(abs, activeCwd)) return undefined;
          try {
            if (REAL_FS.existsSync(abs)) return REAL_FS.readFileSync(abs, "utf8");
          } catch {}
          return undefined;
        },
      });
    };
    // Shadowable lazy globals (`YAML`, `jsonc`, `fc`, `Decimal`) with 0.0ms cold-start cost
    const defineLazyShadowableGlobal = (name: string, loader: () => unknown) => {
      let overridden = false;
      let overrideVal: unknown;
      Object.defineProperty(globals, name, {
        get() {
          return overridden ? overrideVal : loader();
        },
        set(next: unknown) {
          overridden = true;
          overrideVal = next;
        },
        enumerable: false,
        configurable: true,
      });
    };
    defineLazyShadowableGlobal("YAML", () => getLazyYaml());
    defineLazyShadowableGlobal("jsonc", () => getLazyJsonc());
    defineLazyShadowableGlobal("fc", () => getLazyFastCheck());
    defineLazyShadowableGlobal("Decimal", () => getLazyDecimal());
    // Dynamic Execution Cartography (`trace({ run, focus?, cwd? })` & `trace.diff(base, candidate)`)
    const normalizeTraceArg = (val: unknown): unknown => {
      if (isLiveV8Patch(val)) return { patch: val.exportStagedMap() };
      if (val && typeof val === "object" && !Array.isArray(val)) {
        const rec = { ...(val as Record<string, unknown>) };
        if (isLiveV8Patch(rec.patch)) rec.patch = rec.patch.exportStagedMap();
        return rec;
      }
      return val;
    };
    const traceFn = async (runOrOpts: unknown, extraOpts?: Record<string, unknown>) => {
      const activeCwd = evalAls.getStore()?.cwd || engine.defaultCwd;
      const payload: Record<string, unknown> = typeof runOrOpts === "string"
        ? { run: runOrOpts, ...(extraOpts && typeof extraOpts === "object" ? (normalizeTraceArg(extraOpts) as Record<string, unknown>) : {}) }
        : { ...(normalizeTraceArg(runOrOpts) as Record<string, unknown>), ...(extraOpts && typeof extraOpts === "object" ? (normalizeTraceArg(extraOpts) as Record<string, unknown>) : {}) };
      const captureTrace = (out: unknown) => {
        if (out && typeof out === "object" && Array.isArray((out as TraceResult).executedFiles)) {
          engine.latestTraceResult = out as TraceResult;
        }
        return out;
      };
      if (!engine.hostCall) {
        return captureTrace(await runTrace({ ...(payload as any), cwd: typeof payload.cwd === "string" ? payload.cwd : activeCwd }));
      }
      try {
        return captureTrace(await invokeHostTool("trace.run", [payload]));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!engine.readOnly && /not registered|not connected|unavailable|Unhandled mock tool/i.test(msg)) {
          return captureTrace(await runTrace({ ...(payload as any), cwd: typeof payload.cwd === "string" ? payload.cwd : activeCwd }));
        }
        throw err;
      }
    };
    (traceFn as any).run = traceFn;
    (traceFn as any).diff = async (base: unknown, candidate: unknown, opts?: Record<string, unknown>) => {
      const activeCwd = evalAls.getStore()?.cwd || engine.defaultCwd;
      const normBase = normalizeTraceArg(base);
      const normCand = normalizeTraceArg(candidate);
      const normOpts = opts && typeof opts === "object" ? opts : {};
      if (!engine.hostCall) {
        return await runTraceDiff(normBase, normCand, { ...normOpts, cwd: typeof normOpts.cwd === "string" ? normOpts.cwd : activeCwd });
      }
      try {
        return await invokeHostTool("trace.diff", [{ base: normBase, candidate: normCand, ...normOpts }]);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!engine.readOnly && /not registered|not connected|unavailable|Unhandled mock tool/i.test(msg)) {
          return await runTraceDiff(normBase, normCand, { ...normOpts, cwd: typeof normOpts.cwd === "string" ? normOpts.cwd : activeCwd });
        }
        throw err;
      }
    };
    globals.trace = traceFn;
    globals.store = async (key: string, value: unknown) => {
      if (key === "_last") this.lastEvalValue = value;
      return invokeHostTool("store.set", [{ key, value }]);
    };
    globals.load = async (key: string) => invokeHostTool("store.get", [{ key }]);
    Object.defineProperty(globals, "$last", {
      get: () => {
        if (this.lastEvalValue !== undefined) return this.lastEvalValue;
        if (this.hostCall) {
          return invokeHostTool("store.get", [{ key: "_last" }])
            .then(async (val) => {
              if (val !== undefined) return val;
              try {
                return await invokeHostTool("frames.last", [{}]);
              } catch {
                return undefined;
              }
            })
            .catch(() => undefined);
        }
        return undefined;
      },
      enumerable: false,
      configurable: true,
    });

    // Unified session surface `s` (aliased as `session`) with provenance-tracked `s.heap()` & `await s.rerun(name)`
    const sessionProxy = this.buildSessionGlobalProxy();
    globals.s = sessionProxy;
    globals.session = sessionProxy;

    // Minimal safe `process` projection (read-only omits getBuiltinModule/binding/dlopen/exit/kill/chdir)
    globals.process = createSafeProcessProjection(this.defaultCwd);

    return globals;
  }

  private attachInternalHelpers(target: Record<string, unknown>): void {
    Object.defineProperty(target, this.captureKey, {
      value: (slotId: number, v: unknown) => {
        this.capturedSlots.set(slotId, v);
      },
      enumerable: false,
      writable: false,
      configurable: false,
    });
    Object.defineProperty(target, this.mirrorKey, {
      value: this.lexicalMirror,
      enumerable: false,
      writable: false,
      configurable: false,
    });
  }

  private static readonly SHARED_ERROR_CTORS: ReadonlyArray<readonly [string, Function]> = [
    ["Error", Error],
    ["RangeError", RangeError],
    ["TypeError", TypeError],
    ["SyntaxError", SyntaxError],
    ["ReferenceError", ReferenceError],
    ["URIError", URIError],
    ["EvalError", EvalError],
    ["AggregateError", AggregateError],
  ];

  /**
   * Share main-realm Error constructors into VM contexts and link VM-realm intrinsic
   * error prototypes so `err instanceof RangeError` works for BOTH imported ESM throws
   * and V8 VM-engine throws.
   */
  private syncErrorConstructors(ctxObj: Record<string, unknown>): void {
    for (const [name, HostCtor] of V8ReplEngine.SHARED_ERROR_CTORS) {
      try {
        const vmCtor = vm.runInContext(name, ctxObj) as { prototype?: object } | undefined;
        if (vmCtor && vmCtor.prototype && vmCtor !== HostCtor) {
          Object.setPrototypeOf(vmCtor.prototype, HostCtor.prototype);
        }
      } catch {}
      ctxObj[name] = HostCtor;
    }
  }

  private createFreshMainContext(): void {
    this.lexicalMirror = Object.create(null);
    this.baseGlobals = this.buildBaseGlobals();
    this.internalKeys = new Set(Object.keys(this.baseGlobals));
    for (const [errName] of V8ReplEngine.SHARED_ERROR_CTORS) {
      this.internalKeys.add(errName);
    }
    for (const webKey of V8ReplEngine.SYNCED_WEB_GLOBALS) {
      this.internalKeys.add(webKey);
    }
    this.internalKeys.add("$last");
    this.internalKeys.add("__jeito_import_meta");
    for (const lazyKey of ["YAML", "jsonc", "fc", "Decimal"]) {
      this.internalKeys.add(lazyKey);
    }
    this.mainGlobals = { ...this.baseGlobals };
    // Preserve live getter for `data` (object spread above evaluates getters once to undefined)
    Object.defineProperty(this.mainGlobals, "data", {
      get: () => evalAls.getStore()?.data ?? this.currentCallData ?? Object.freeze({}),
      enumerable: true,
      configurable: true,
    });
    Object.defineProperty(this.mainGlobals, "__jeito_import_meta", {
      get: () => {
        const activeCwd = evalAls.getStore()?.cwd || this.defaultCwd;
        const anchorPath = join(activeCwd, "__repl__.mjs");
        return {
          url: pathToFileURL(anchorPath).href,
          dirname: activeCwd,
          filename: anchorPath,
          resolve: (spec: string) => {
            const req = createRequire(anchorPath);
            return pathToFileURL(req.resolve(spec)).href;
          },
        };
      },
      enumerable: false,
      configurable: true,
    });
    for (const getterKey of ["$last", "YAML", "jsonc", "fc", "Decimal"]) {
      const desc = Object.getOwnPropertyDescriptor(this.baseGlobals, getterKey);
      if (desc) Object.defineProperty(this.mainGlobals, getterKey, desc);
    }
    this.installSyncedWebGlobals(this.mainGlobals);
    this.attachInternalHelpers(this.mainGlobals);

    const name = `jeito-repl-main-${++this.ctxSeq}`;
    vm.createContext(this.mainGlobals, { name });
    this.syncErrorConstructors(this.mainGlobals);
    this.mainRealmCloner = this.buildRealmClonerForContext(this.mainGlobals);
    try {
      const vmObjProto = vm.runInContext("Object.prototype", this.mainGlobals);
      if (vmObjProto && typeof vmObjProto === "object") {
        knownVmObjectPrototypes.add(vmObjProto);
      }
    } catch {}
    const cid = this.contextIdByName.get(name);
    if (typeof cid !== "number") {
      throw new Error(`Failed to obtain V8 executionContextId for ${name}`);
    }
    this.mainContextId = cid;
    this.contextGeneration++;
  }

  reset(): V8ReplMemoryStats {
    this.resetCount++;
    this.heapBindings.clear();
    this.trackedPatches.clear();
    this.latestTraceResult = null;
    this.pendingHydratedHeapNames = [];
    this.hydrationNoticeEmitted = false;
    this.wsLoadedModules.clear();
    this.lastEvalValue = undefined;
    this.reuseHintEmissions = 0;
    this.cryptoOverridden = false;
    if (this.sessionDir && !this.readOnly) {
      try { REAL_FS.rmSync(join(this.sessionDir, V8_HEAP_SNAPSHOT_FILENAME), { force: true }); } catch {}
    }
    this.restoreHostWebGlobals();
    this.createFreshMainContext();
    return this.getMemoryStats();
  }

  private getGlobalSlotDescriptor(name: string): PropertyDescriptor | undefined {
    if (!VALID_IDENT_RE.test(name)) return undefined;
    const desc = Object.getOwnPropertyDescriptor(this.mainGlobals, name);
    if (desc) return desc;
    try {
      const existsInVm = vm.runInContext(
        `Object.prototype.hasOwnProperty.call(globalThis, ${JSON.stringify(name)})`,
        this.mainGlobals,
      );
      if (existsInVm) {
        return { value: this.mainGlobals[name], writable: true, enumerable: true, configurable: true };
      }
    } catch {}
    return undefined;
  }

  private seedConfigurableGlobalSlot(name: string): void {
    if (!VALID_IDENT_RE.test(name)) return;
    const keyLit = JSON.stringify(name);
    try {
      vm.runInContext(
        `(() => {
          const k = ${keyLit};
          const d = Object.getOwnPropertyDescriptor(globalThis, k);
          if (!d || (d.configurable && d.get && !d.set)) {
            Object.defineProperty(globalThis, k, { value: undefined, writable: true, enumerable: true, configurable: true });
          }
        })()`,
        this.mainGlobals,
      );
    } catch {}
  }

  private setGlobalSlotValueInPlace(name: string, value: unknown): void {
    if (!VALID_IDENT_RE.test(name)) return;
    const keyLit = JSON.stringify(name);
    const slotKey = "__jeito_slot_val";
    try {
      Object.defineProperty(this.mainGlobals, slotKey, {
        value,
        writable: true,
        enumerable: false,
        configurable: true,
      });
      try {
        vm.runInContext(`globalThis[${keyLit}] = globalThis[${JSON.stringify(slotKey)}]`, this.mainGlobals);
      } finally {
        try { delete this.mainGlobals[slotKey]; } catch {}
      }
      this.mainGlobals[name] = value;
    } catch {}
  }

  private deleteGlobalSlotInPlace(name: string): void {
    if (!VALID_IDENT_RE.test(name)) return;
    const keyLit = JSON.stringify(name);
    try {
      const deleted = vm.runInContext(`delete globalThis[${keyLit}]`, this.mainGlobals);
      if (!deleted) {
        try { vm.runInContext(`globalThis[${keyLit}] = undefined`, this.mainGlobals); } catch {}
      }
    } catch {}
    try {
      delete this.mainGlobals[name];
    } catch {}
    try {
      delete this.lexicalMirror[name];
    } catch {}
  }

  private restoreGlobalSlotInPlace(
    name: string,
    snap: { existed: boolean; desc?: PropertyDescriptor; value: unknown },
  ): void {
    if (!VALID_IDENT_RE.test(name)) return;
    if (!snap.existed) {
      this.deleteGlobalSlotInPlace(name);
      return;
    }
    try {
      if (snap.desc && (snap.desc.get || snap.desc.set)) {
        Object.defineProperty(this.mainGlobals, name, snap.desc);
      } else {
        this.setGlobalSlotValueInPlace(name, snap.value);
      }
    } catch {}
  }

  private clearBindings(name?: string | readonly string[]): { ok: true; cleared: string[] } {
    const activeAls = evalAls.getStore();
    const current = new Map<string, unknown>();
    for (const k of Object.keys(this.mainGlobals)) {
      if (!this.internalKeys.has(k) && !k.startsWith("__jeito_")) current.set(k, this.mainGlobals[k]);
    }
    for (const k of Object.keys(this.lexicalMirror)) {
      if (!this.internalKeys.has(k) && !k.startsWith("__jeito_")) current.set(k, this.lexicalMirror[k]);
    }
    if (name === undefined) {
      const cleared = [...new Set([...this.heapBindings.keys(), ...current.keys()])];
      this.heapBindings.clear();
      this.persistedStaticImports.clear();
      this.trackedPatches.clear();
      for (const k of cleared) {
        this.deleteGlobalSlotInPlace(k);
        activeAls?.clearedNames.add(k);
      }
      this.persistHeapSnapshotToDisk(new Map());
      return { ok: true, cleared };
    }
    const requested = (Array.isArray(name) ? name : [name]).map((n) => String(n)).filter(Boolean);
    const targetSet = new Set(requested);
    const cleared: string[] = [];
    for (const t of targetSet) {
      if (this.heapBindings.has(t) || current.has(t)) {
        cleared.push(t);
      }
      this.heapBindings.delete(t);
      this.persistedStaticImports.delete(t);
      current.delete(t);
      if (this.internalKeys.has(t)) {
        const origDesc = Object.getOwnPropertyDescriptor(this.baseGlobals, t);
        if (origDesc) {
          try { Object.defineProperty(this.mainGlobals, t, origDesc); } catch {}
        }
      } else {
        this.deleteGlobalSlotInPlace(t);
      }
      activeAls?.clearedNames.add(t);
    }
    this.persistHeapSnapshotToDisk(current);
    return { ok: true, cleared };
  }
  private isJsonSafeForHeapSnapshot(val: unknown, seen = new WeakSet<object>(), depth = 0): boolean {
    if (depth > 32) return false;
    if (val === null) return true;
    const t = typeof val;
    if (t === "string" || t === "boolean") return true;
    if (t === "number") return Number.isFinite(val);
    if (t !== "object") return false;
    const obj = val as object;
    if (seen.has(obj)) return false;
    if (typeof (obj as any).then === "function") return false;
    if (Array.isArray(obj)) {
      seen.add(obj);
      for (let i = 0; i < obj.length; i++) {
        if (!this.isJsonSafeForHeapSnapshot(obj[i], seen, depth + 1)) return false;
      }
      seen.delete(obj);
      return true;
    }
    if (isDate(obj) || isRegExp(obj) || isMap(obj) || isSet(obj) || isNativeError(obj)) return false;
    if (Buffer.isBuffer(obj) || ArrayBuffer.isView(obj) || obj instanceof ArrayBuffer) return false;
    const proto = Object.getPrototypeOf(obj);
    if (proto !== null) {
      if (Object.getPrototypeOf(proto) !== null) return false;
      if (Object.prototype.toString.call(obj) !== "[object Object]") return false;
    }
    seen.add(obj);
    for (const key of Object.keys(obj as Record<string, unknown>)) {
      const child = (obj as Record<string, unknown>)[key];
      if (child === undefined) continue;
      if (!this.isJsonSafeForHeapSnapshot(child, seen, depth + 1)) return false;
    }
    seen.delete(obj);
    return true;
  }

  private persistHeapSnapshotToDisk(bindings: Map<string, unknown>): { persisted: boolean; allBindingsRepresented: boolean } {
    if (!this.sessionDir || this.readOnly) {
      return { persisted: false, allBindingsRepresented: this.heapBindings.size === 0 };
    }
    try {
      const entries: Array<{
        name: string;
        value: unknown;
        readPaths: string[];
        readPathMtimes: Record<string, number>;
        definingRunId: string;
        definingCwd: string;
      }> = [];
      const persistedNames = new Set<string>();
      let totalBytes = 0;
      for (const [name, val] of bindings.entries()) {
        try {
          if (!/^[A-Za-z_$][\w$]*$/.test(name)) continue;
          if (this.internalKeys.has(name)) continue;
          if (isSensitiveKeyName(name) || SENSITIVE_HEAP_BINDING_NAME_RE.test(name)) continue;
          const rec = this.heapBindings.get(name);
          if (rec && rec.kind !== "data") continue;
          if (classifyHeapValue(val).kind !== "data") continue;
          if (!this.isJsonSafeForHeapSnapshot(val)) continue;
          const redacted = redactSecretsValue(val);
          const serialized = JSON.stringify(redacted);
          if (!serialized) continue;
          const rawSerialized = JSON.stringify(val);
          if (rawSerialized !== serialized) continue;
          const itemBytes = Buffer.byteLength(serialized, "utf8");
          if (itemBytes > V8_HEAP_SNAPSHOT_MAX_ITEM_BYTES) continue;
          if (totalBytes + itemBytes > V8_HEAP_SNAPSHOT_MAX_TOTAL_BYTES) continue;
          totalBytes += itemBytes;
          persistedNames.add(name);
          entries.push({
            name,
            value: JSON.parse(serialized),
            readPaths: rec?.readPaths ?? [],
            readPathMtimes: rec?.readPathMtimes ?? {},
            definingRunId: rec?.definingRunId ?? `cm-${this.evalCount}`,
            definingCwd: rec?.definingCwd ?? this.defaultCwd,
          });
        } catch {
          continue;
        }
      }
      REAL_FS.mkdirSync(this.sessionDir, { recursive: true, mode: 0o700 });
      const dest = join(this.sessionDir, V8_HEAP_SNAPSHOT_FILENAME);
      const tmp = `${dest}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      const staticImports: Array<{ boundName?: string; stmt: string; cwd: string }> = [
        ...this.persistedSideEffectImports.map((se) => ({ stmt: se.stmt, cwd: se.cwd })),
        ...[...this.persistedStaticImports.entries()].map(([bn, entry]) => ({ boundName: bn, stmt: entry.stmt, cwd: entry.cwd })),
      ];
      const payload = JSON.stringify({ version: 1, savedAt: Date.now(), entries, ...(staticImports.length > 0 ? { staticImports } : {}) });
      REAL_FS.writeFileSync(tmp, payload, { encoding: "utf8", mode: 0o600 });
      REAL_FS.renameSync(tmp, dest);
      let allRepresented = true;
      for (const name of this.heapBindings.keys()) {
        const bRec = this.heapBindings.get(name);
        const coveredByImportOrPromoted = Boolean(this.persistedStaticImports.has(name) || bRec?.promotedPath);
        if (!persistedNames.has(name) && !coveredByImportOrPromoted) {
          allRepresented = false;
          break;
        }
      }
      return { persisted: true, allBindingsRepresented: allRepresented };
    } catch {
      return { persisted: false, allBindingsRepresented: false };
    }
  }

  private async hydrateHeapSnapshotFromDisk(): Promise<void> {
    if (!this.sessionDir) return;
    const src = join(this.sessionDir, V8_HEAP_SNAPSHOT_FILENAME);
    try {
      if (!REAL_FS.existsSync(src)) return;
      const st = REAL_FS.statSync(src);
      if (!st.isFile() || st.size === 0 || st.size > V8_HEAP_SNAPSHOT_MAX_FILE_BYTES) return;
      const parsed = JSON.parse(REAL_FS.readFileSync(src, "utf8")) as {
        version?: number;
        staticImports?: Array<string | { boundName?: string; stmt?: string; cwd?: string }>;
        entries?: Array<{
          name?: string;
          value?: unknown;
          readPaths?: string[];
          readPathMtimes?: Record<string, number>;
          definingRunId?: string;
          definingCwd?: string;
        }>;
      };
      if (!parsed) return;
      const hydratedNames: string[] = [];
      if (Array.isArray(parsed.staticImports) && parsed.staticImports.length > 0) {
        for (const rawImp of parsed.staticImports) {
          const impStmt = typeof rawImp === "string" ? rawImp : String(rawImp?.stmt ?? "");
          const impCwd = (typeof rawImp === "object" && rawImp?.cwd) ? String(rawImp.cwd) : this.defaultCwd;
          if (!impStmt.trim()) continue;
          const fileUrlMatch = /"(file:\/\/[^"]+)"/.exec(impStmt);
          if (fileUrlMatch?.[1]) {
            try {
              const fp = fileURLToPath(fileUrlMatch[1]);
              const resolvedFp = resolveWithExtensions(fp) ?? resolveWithExtensions(fp.replace(/\.(?:m|c)?js$/i, "")) ?? fp;
              if (!REAL_FS.existsSync(resolvedFp)) continue;
            } catch {
              continue;
            }
          }
          try {
            const prepImp = prepareReplCode(impStmt, "__hydrate_imports__.ts");
            const evalRes = await evalAls.run(
              {
                cwd: impCwd,
                logs: [],
                readPaths: new Set(),
                readRuns: new Set(),
                reranNames: new Set(),
                staleNotices: [],
              } as any,
              async () => {
                const prevImportFn = this.mainGlobals.__import;
                this.mainGlobals.__import = (spec: string) =>
                  resolveAndImport(spec, impCwd, this.sessionDir, this.readOnly);
                try {
                  return (await this.session.post("Runtime.evaluate", {
                    expression: prepImp.expression,
                    contextId: this.mainContextId,
                    replMode: true,
                    awaitPromise: true,
                    returnByValue: false,
                  })) as unknown as inspector.Runtime.EvaluateReturnType;
                } finally {
                  this.mainGlobals.__import = prevImportFn;
                }
              },
            );
            if (evalRes?.exceptionDetails) {
              continue;
            }
            await this.syncLexicalMirror();
            if (prepImp.topLevelBoundNames.length === 0) {
              this.persistedSideEffectImports.push({ stmt: impStmt, cwd: impCwd });
            } else {
              for (const bn of prepImp.topLevelBoundNames) {
                this.persistedStaticImports.delete(bn);
                this.persistedStaticImports.set(bn, { stmt: impStmt, cwd: impCwd });
                this.seedConfigurableGlobalSlot(bn);
                if (!hydratedNames.includes(bn)) hydratedNames.push(bn);
              }
            }
          } catch {}
        }
      }
      if (this.benchDir && REAL_FS.existsSync(this.benchDir)) {
        try {
          const SHADOWABLE_NS = new Set(["docs", "graph"]);
          for (const f of REAL_FS.readdirSync(this.benchDir)) {
            if (!f.endsWith(".ts")) continue;
            const fnName = f.slice(0, -3);
            if (!/^[A-Za-z_$][\w$]*$/.test(fnName)) continue;
            if (this.internalKeys.has(fnName) && !SHADOWABLE_NS.has(fnName)) continue;
            const fnSrc = REAL_FS.readFileSync(join(this.benchDir, f), "utf8");
            const prepFn = prepareReplCode(fnSrc, `__hydrate_${f}`);
            this.seedConfigurableGlobalSlot(fnName);
            await this.session.post("Runtime.evaluate", {
              expression: prepFn.expression,
              contextId: this.mainContextId,
              replMode: true,
              awaitPromise: true,
              returnByValue: false,
            });
            await this.syncLexicalMirror();
            if (!hydratedNames.includes(fnName)) hydratedNames.push(fnName);
          }
        } catch {}
      }
      for (const item of parsed.entries ?? []) {
        const name = typeof item?.name === "string" ? item.name : "";
        if (!/^[A-Za-z_$][\w$]*$/.test(name)) continue;
        if (this.internalKeys.has(name) || isSensitiveKeyName(name) || SENSITIVE_HEAP_BINDING_NAME_RE.test(name)) continue;
        const safeVal = redactSecretsValue(item.value);
        this.seedConfigurableGlobalSlot(name);
        this.setGlobalSlotValueInPlace(name, safeVal);
        this.lexicalMirror[name] = safeVal;
        const classified = classifyHeapValue(safeVal);
        this.heapBindings.set(name, {
          name,
          kind: classified.kind,
          summary: classified.summary,
          definingRunId: typeof item.definingRunId === "string" ? item.definingRunId : "hydrated",
          definingCode: "",
          definingCwd: typeof item.definingCwd === "string" ? item.definingCwd : this.defaultCwd,
          upstreamBindings: [],
          readPaths: Array.isArray(item.readPaths) ? item.readPaths.map(String) : [],
          readPathMtimes: item.readPathMtimes && typeof item.readPathMtimes === "object" ? item.readPathMtimes : {},
          runIds: [],
          epoch: this.currentEpoch,
          volatile: false,
        });
        hydratedNames.push(name);
      }
      if (hydratedNames.length > 0) {
        this.pendingHydratedHeapNames = hydratedNames;
      }
    } catch {}
  }

  notifyRepoMutation(paths: string[], epoch?: number): void {
    invalidateEvalGitRefCache();
    if (typeof epoch === "number" && epoch > this.currentEpoch) {
      this.currentEpoch = epoch;
    } else {
      this.currentEpoch++;
    }
    if (!Array.isArray(paths) || paths.length === 0) return;
    const nowMs = Date.now();
    const normalizedMutated = paths.map((raw) => {
      const abs = isAbsolute(raw) ? raw : resolve(this.defaultCwd, raw);
      const canon = canonicalizeWorkspacePath(abs);
      this.mutatedAtByPath.set(canon, nowMs);
      const rel = relative(this.defaultCwd, abs).replace(/\\/g, "/");
      return { raw, abs, canon, rel };
    });
    for (const binding of this.heapBindings.values()) {
      if (binding.readPaths.length === 0) continue;
      for (const rp of binding.readPaths) {
        const rpCanon = canonicalizeWorkspacePath(isAbsolute(rp) ? rp : resolve(this.defaultCwd, rp));
        const hit = normalizedMutated.find((m) => m.canon === rpCanon || m.abs === rp || m.rel === rp || m.raw === rp);
        if (hit) {
          const label = hit.rel && !hit.rel.startsWith("..") ? hit.rel : hit.raw;
          binding.staleReason = `${label} edited`;
          break;
        }
      }
    }
  }

  getHeapBindings(): HeapBindingRecord[] {
    this.refreshHeapStalenessFromDisk();
    return [...this.heapBindings.values()].map((b) => ({
      ...b,
      upstreamBindings: [...(b.upstreamBindings ?? [])],
      readPaths: [...b.readPaths],
      runIds: [...b.runIds],
    }));
  }

  private snapshotPathMtimes(paths: string[]): Record<string, number> {
    const mtimes: Record<string, number> = {};
    for (const rp of paths) {
      try {
        const abs = isAbsolute(rp) ? rp : resolve(this.defaultCwd, rp);
        const st = REAL_FS.statSync(abs);
        if (st.isFile()) mtimes[rp] = st.mtimeMs;
      } catch {}
    }
    return mtimes;
  }

  refreshHeapStalenessFromDisk(): void {
    const cwdCanon = canonicalizeWorkspacePath(this.defaultCwd);
    for (const binding of this.heapBindings.values()) {
      if (binding.staleReason || !binding.readPathMtimes) continue;
      for (const [rp, recordedMtime] of Object.entries(binding.readPathMtimes)) {
        try {
          const abs = isAbsolute(rp) ? rp : resolve(this.defaultCwd, rp);
          const st = REAL_FS.statSync(abs);
          if (st.isFile() && st.mtimeMs > recordedMtime) {
            const absCanon = canonicalizeWorkspacePath(abs);
            const rel = relative(cwdCanon, absCanon).replace(/\\/g, "/");
            const label = rel && !rel.startsWith("..") ? rel : rp;
            binding.staleReason = `${label} edited`;
            break;
          }
        } catch {}
      }
    }
  }

  formatCompactHeapSummary(
    maxItems = 6,
    updatedNames: readonly string[] = [],
  ): { summary?: string; staleTags: string[]; totalCount: number } {
    this.refreshHeapStalenessFromDisk();
    const totalCount = this.heapBindings.size;
    if (totalCount === 0) return { staleTags: [], totalCount: 0 };
    const items: string[] = [];
    const staleSet = new Set<string>();
    for (const b of this.heapBindings.values()) {
      if (b.staleReason) staleSet.add(b.staleReason);
      if (items.length < maxItems) {
        if (b.kind === "fn") {
          items.push(`${b.name}()`);
        } else if (b.kind === "class") {
          items.push(`${b.name}(class)`);
        } else {
          items.push(`${b.name}(${b.summary})`);
        }
      }
    }
    const updatedList = [...new Set(updatedNames.filter((n) => this.heapBindings.has(n)))];
    const unchangedCount = totalCount - updatedList.length;
    if (unchangedCount > 5) {
      if (updatedList.length > 0) {
        const shown = updatedList.slice(0, 4).map((n) => `+${n}`);
        const more = updatedList.length > 4 ? `, +${updatedList.length - 4} more` : "";
        return {
          summary: `${shown.join(", ")}${more} (${totalCount} total)`,
          staleTags: [...staleSet].slice(0, 3),
          totalCount,
        };
      }
      return {
        summary: `unchanged (${totalCount} total)`,
        staleTags: [...staleSet].slice(0, 3),
        totalCount,
      };
    }
    const extra = totalCount > maxItems ? `, +${totalCount - maxItems}` : "";
    return {
      summary: `${items.join(", ")}${extra}`,
      staleTags: [...staleSet].slice(0, 3),
      totalCount,
    };
  }

  formatHeapManifest(): string | undefined {
    this.refreshHeapStalenessFromDisk();
    if (this.heapBindings.size === 0) return undefined;
    const fns: string[] = [];
    const dataItems: string[] = [];
    const handles: string[] = [];
    for (const b of this.heapBindings.values()) {
      const staleTag = b.staleReason ? `, STALE: ${b.staleReason}` : "";
      if (b.kind === "fn" || b.kind === "class") {
        fns.push(`${b.name}${b.summary.startsWith("(") ? b.summary : "()"}${staleTag ? `(${staleTag.slice(2)})` : ""}`);
      } else if (b.kind === "handle") {
        handles.push(`${b.name}(${b.summary}${staleTag})`);
      } else {
        dataItems.push(`${b.name}(${b.summary}${staleTag})`);
      }
    }
    const segments: string[] = [];
    if (fns.length > 0) segments.push(`fns ${fns.slice(0, 8).join(", ")}${fns.length > 8 ? ` +${fns.length - 8}` : ""}`);
    if (dataItems.length > 0) segments.push(`data ${dataItems.slice(0, 8).join(", ")}${dataItems.length > 8 ? ` +${dataItems.length - 8}` : ""}`);
    if (handles.length > 0) segments.push(`handles ${handles.slice(0, 4).join(", ")}`);
    if (segments.length === 0) return undefined;
    return `[heap: ${segments.join(" · ")}]`;
  }

  private collectWorldState(bindings?: Map<string, unknown>): V8WorldState {
    const varNameByPatch = new Map<LiveV8Patch, string>();
    const seenPatches = new Set<LiveV8Patch>();
    const registerCandidate = (val: unknown, label?: string) => {
      try {
        if (isLiveV8Patch(val)) {
          seenPatches.add(val);
          if (label && !varNameByPatch.has(val)) varNameByPatch.set(val, label);
        }
      } catch {}
    };
    if (bindings) {
      for (const [name, val] of bindings.entries()) {
        try {
          registerCandidate(val, name);
          if (val && typeof val === "object" && !isLiveV8Patch(val)) {
            if (Array.isArray(val)) {
              for (let i = 0; i < Math.min(val.length, 32); i++) {
                registerCandidate(val[i], `${name}[${i}]`);
              }
            } else if (isPlainContainerForWorldState(val)) {
              let count = 0;
              for (const [k, v] of Object.entries(val)) {
                if (++count > 32) break;
                registerCandidate(v, `${name}.${k}`);
              }
            }
          }
        } catch {}
      }
    }
    for (const p of this.trackedPatches) {
      seenPatches.add(p);
    }
    const fileSet = new Set<string>();
    const uncommittedPatches: V8UncommittedPatchSummary[] = [];
    for (const p of seenPatches) {
      try {
        if (p.committed) continue;
        const staged = p.files();
        if (staged.length === 0) continue;
        for (const f of staged) fileSet.add(f);
        uncommittedPatches.push({
          varName: varNameByPatch.get(p) ?? p.name,
          name: p.name,
          id: p.id,
          files: staged,
        });
      } catch {}
    }
    return {
      uncommittedPatchFiles: [...fileSet].sort(),
      ...(uncommittedPatches.length > 0 ? { uncommittedPatches } : {}),
    };
  }

  private buildSessionGlobalProxy(): Record<string, unknown> {
    return this.buildSessionGlobalProxyImpl();
  }

  private async loadSafeWsModule(
    info: ReturnType<typeof discoverWorkspaceLibs>["candidates"][number],
    callCwd: string,
    alsStore: EvalCallContext | undefined,
  ): Promise<Record<string, unknown>> {
    const cacheKey = `${callCwd}::${info.stem}`;
    let curMtime = 0;
    let curSize = 0;
    try {
      const st = REAL_FS.statSync(info.absPath);
      curMtime = st.mtimeMs;
      curSize = st.size;
    } catch {}
    const cached = this.wsLoadedModules.get(cacheKey);
    if (cached && cached.absPath === info.absPath && cached.mtimeMs === curMtime && cached.size === curSize) {
      alsStore?.readPaths.add(info.absPath);
      return cached.mod;
    }
    const rawUrl = pathToFileURL(info.absPath).href;
    const importUrl = cached ? `${rawUrl}?jeito_mtime=${curMtime}&jeito_r=${++this.wsReloadSeq}` : rawUrl;
    const imported = (await import(importUrl)) as Record<string, unknown>;
    const directMain = typeof imported[info.stem] === "function"
      ? (imported[info.stem] as (...a: unknown[]) => unknown)
      : (typeof imported.default === "function" ? (imported.default as (...a: unknown[]) => unknown) : null);
    const modObj: Record<string, unknown> = directMain
      ? Object.assign(function (...callArgs: unknown[]) { return directMain(...callArgs); }, imported)
      : { ...imported };
    this.wsLoadedModules.set(cacheKey, { absPath: info.absPath, mtimeMs: curMtime, size: curSize, mod: modObj });
    const heapName = `ws.${info.stem}`;
    this.heapBindings.set(heapName, {
      name: heapName,
      kind: "data",
      summary: `${info.exports.length} exports`,
      definingRunId: `cm-${this.evalCount}`,
      definingCode: `ws.${info.stem}`,
      definingCwd: callCwd,
      upstreamBindings: [],
      readPaths: [info.absPath],
      readPathMtimes: curMtime ? { [info.absPath]: curMtime } : {},
      runIds: [],
      epoch: this.currentEpoch,
      volatile: false,
    });
    alsStore?.readPaths.add(info.absPath);
    alsStore?.wsLoadedNames?.add(heapName);
    return modObj;
  }

  private async preloadReferencedWorkspaceLibs(
    code: string,
    callCwd: string,
    alsStore: EvalCallContext,
  ): Promise<void> {
    if (!/\bws\b/.test(code)) return;
    const stems = new Set<string>();
    for (const m of code.matchAll(/\bws\.([A-Za-z_$][\w$]*)\b/g)) {
      const stem = m[1];
      if (stem && stem !== "$signatures" && stem !== "$save" && stem !== "__list") stems.add(stem);
    }
    for (const m of code.matchAll(/\bws\[\s*(['"])([A-Za-z_$][\w$]*)\1\s*\]/g)) {
      const stem = m[2];
      if (stem && stem !== "$signatures" && stem !== "$save" && stem !== "__list") stems.add(stem);
    }
    for (const m of code.matchAll(/\{([^}]+)\}\s*=\s*ws\b/g)) {
      for (const part of m[1]!.split(",")) {
        const clean = part.trim().split(/[:=]/)[0]?.trim();
        if (clean && /^[A-Za-z_$][\w$]*$/.test(clean) && clean !== "$signatures" && clean !== "$save" && clean !== "__list") {
          stems.add(clean);
        }
      }
    }
    if (stems.size === 0) return;
    const discovered = discoverWorkspaceLibs(callCwd);
    const toLoad = discovered.safeLibs.filter((lib) => stems.has(lib.stem));
    if (toLoad.length === 0) return;
    await Promise.all(
      toLoad.map((lib) =>
        this.loadSafeWsModule(lib, callCwd, alsStore).catch(() => {
          // Swallow preload errors so evaluation hits the normal access error at the exact cell line.
        }),
      ),
    );
  }

  private buildWorkspaceLibsProxy(): Record<string, unknown> {
    return new Proxy({} as Record<string, unknown>, {
      get: (t, prop) => {
        if (prop === Symbol.toStringTag) return "jeito.ws";
        if (typeof prop !== "string") return undefined;
        if (prop === "toString") return () => "[object jeito.ws]";
        if (prop === "valueOf") return () => t;
        if (prop === "constructor") return Object;
        if (prop === "then" || prop === "catch" || prop === "finally" || prop === "toJSON" || prop === "inspect") return undefined;
        const alsStore = evalAls.getStore();
        const callCwd = alsStore?.cwd ?? this.defaultCwd;
        const discovered = discoverWorkspaceLibs(callCwd);
        if (prop === "__list") {
          return () => discovered.safeLibs.map((l) => ({ stem: l.stem, path: l.relPath, exports: l.exports, signatures: l.signatures }));
        }
        if (prop === "$save") {
          return async (name: string, fnOrCode: unknown, doc?: string) => {
            if (this.readOnly) {
              throw new Error("ws.$save is refused in read-only mode (--permission)");
            }
            const cleanName = String(name ?? "").trim();
            const codeStr = typeof fnOrCode === "function"
              ? Function.prototype.toString.call(fnOrCode)
              : String(fnOrCode ?? "");
            const saved = await this.hostCall?.("ws.saveTool", [{
              name: cleanName,
              code: codeStr,
              ...(typeof doc === "string" && doc.trim() ? { doc: doc.trim() } : {}),
              cwd: callCwd,
            }]);
            if (!saved || !saved.ok) {
              throw new Error(saved?.error || `ws.$save("${cleanName}") failed`);
            }
            const cacheKey = `${callCwd}::${cleanName}`;
            this.wsLoadedModules.delete(cacheKey);
            const refreshed = discoverWorkspaceLibs(callCwd);
            const matchLib = refreshed.safeLibs.find((l) => l.stem === cleanName);
            if (matchLib) {
              await this.loadSafeWsModule(matchLib, callCwd, alsStore);
            }
            return saved.value;
          };
        }
        if (prop === "$signatures") {
          const out: Record<string, Record<string, string>> = {};
          for (const l of discovered.safeLibs) {
            const sigs: Record<string, string> = {};
            for (const exp of l.exports) {
              sigs[exp] = l.signatures[exp] ?? exp;
            }
            out[l.stem] = sigs;
          }
          return out;
        }
        const match = discovered.candidates.find((c) => c.stem === prop);
        if (!match) {
          const avail = discovered.safeLibs.map((l) => `ws.${l.stem}`).join(", ");
          throw new Error(
            avail
              ? `Workspace module 'ws.${prop}' not found in ${callCwd} (available import-safe libs: ${avail})`
              : `Workspace module 'ws.${prop}' not found in ${callCwd}`,
          );
        }
        if (!match.importSafe) {
          const v = match.violation;
          const loc = v ? `${v.file}:${v.line}` : match.relPath;
          const snip = v?.snippet ? `\n  ${v.line}: ${v.snippet}` : "";
          throw new Error(
            `Refused to auto-import ws.${prop} (${match.relPath}): module is not importSafe — ${v?.reason ?? match.reason ?? "unguarded top-level side effect"} at ${loc}${snip}`,
          );
        }
        const cacheKey = `${callCwd}::${match.stem}`;
        let curMtime = 0;
        let curSize = 0;
        try {
          const st = REAL_FS.statSync(match.absPath);
          curMtime = st.mtimeMs;
          curSize = st.size;
        } catch {}
        const cached = this.wsLoadedModules.get(cacheKey);
        if (cached && cached.absPath === match.absPath && cached.mtimeMs === curMtime && cached.size === curSize) {
          alsStore?.readPaths.add(match.absPath);
          return cached.mod;
        }
        let loadPromise: Promise<Record<string, unknown>> | null = null;
        const ensureLoaded = () => (loadPromise ??= this.loadSafeWsModule(match, callCwd, alsStore));
        const callableTarget = function (..._args: unknown[]) { return undefined; } as unknown as Record<string, unknown>;
        return new Proxy(callableTarget, {
          apply(_target, _thisArg, callArgs) {
            return ensureLoaded().then((loaded) => {
              const fn = typeof loaded === "function"
                ? (loaded as (...a: unknown[]) => unknown)
                : (typeof loaded[prop] === "function"
                  ? (loaded[prop] as (...a: unknown[]) => unknown)
                  : (typeof loaded.default === "function" ? (loaded.default as (...a: unknown[]) => unknown) : null));
              if (!fn) {
                throw new TypeError(`ws.${prop} is a module namespace, not directly callable — call ws.${prop}.<export>(...)`);
              }
              return fn(...callArgs);
            });
          },
          get(mt, mProp) {
            if (mProp === "then") { const p = ensureLoaded(); return p.then.bind(p); }
            if (mProp === "catch") { const p = ensureLoaded(); return p.catch.bind(p); }
            if (mProp === "finally") { const p = ensureLoaded(); return p.finally.bind(p); }
            if (mProp === Symbol.toStringTag) return `jeito.ws.${prop}`;
            if (typeof mProp !== "string") return undefined;
            if (mProp === "toString") return () => `[object jeito.ws.${prop}]`;
            if (mProp === "valueOf") return () => mt;
            if (mProp === "constructor") return Object;
            if (mProp === "toJSON" || mProp === "inspect") return undefined;
            return async (...callArgs: unknown[]) => {
              const loaded = await ensureLoaded();
              const target = loaded[mProp];
              if (typeof target !== "function") {
                throw new TypeError(`ws.${prop}.${mProp} is not a function (use \`const mod = await ws.${prop}\` to read non-function exports)`);
              }
              return await (target as (...a: unknown[]) => unknown)(...callArgs);
            };
          },
        });
      },
      ownKeys: () => {
        const callCwd = evalAls.getStore()?.cwd ?? this.defaultCwd;
        return discoverWorkspaceLibs(callCwd).safeLibs.map((l) => l.stem);
      },
      getOwnPropertyDescriptor: (_t, prop) => {
        if (typeof prop !== "string") return undefined;
        const callCwd = evalAls.getStore()?.cwd ?? this.defaultCwd;
        const found = discoverWorkspaceLibs(callCwd).safeLibs.some((l) => l.stem === prop);
        return found ? { configurable: true, enumerable: true } : undefined;
      },
    });
  }

  private buildSessionGlobalProxyImpl(): Record<string, unknown> {
    const hydrateRun = (rawRun: Record<string, unknown> | undefined): Record<string, unknown> | undefined => {
      if (!rawRun) return undefined;
      const id = String(rawRun.id || "");
      if (id) evalAls.getStore()?.readRuns.add(id);
      const runCopy: Record<string, unknown> = { ...rawRun };
      if (runCopy.data === undefined) {
        Object.defineProperty(runCopy, "data", {
          get: () => {
            const fromFrames = this.framesBridge.hydrateRunStructured(rawRun);
            if (fromFrames !== undefined) return fromFrames;
            if (typeof runCopy.file === "string" && REAL_FS.existsSync(runCopy.file)) {
              try {
                return JSON.parse(REAL_FS.readFileSync(String(runCopy.file), "utf8"));
              } catch {}
            }
            return runCopy.text;
          },
          enumerable: true,
          configurable: true,
        });
      }
      if (!Array.isArray(runCopy.rows)) {
        Object.defineProperty(runCopy, "rows", {
          get() {
            const d = runCopy.data as any;
            if (Array.isArray(d)) return d;
            if (d && typeof d === "object") {
              const paths: ReadonlyArray<readonly string[]> = [
                ["rows"],
                ["matches"],
                ["hits"],
                ["items"],
                ["results"],
                ["targets"],
                ["files"],
                ["callers", "items"],
                ["imports", "items"],
                ["docs", "items"],
                ["coupled", "items"],
                ["callees", "items"],
                ["importers", "items"],
                ["state", "writers"],
                ["neighborhood", "callers"],
                ["commits"],
                ["elements"],
                ["entries"],
                ["records"],
                ["boards"],
              ];
              let firstEmpty: unknown[] | null = null;
              for (const path of paths) {
                let cur: any = d;
                for (const seg of path) {
                  if (!cur || typeof cur !== "object" || Array.isArray(cur)) {
                    cur = undefined;
                    break;
                  }
                  cur = cur[seg];
                }
                if (Array.isArray(cur)) {
                  if (cur.length > 0) return cur;
                  if (!firstEmpty) firstEmpty = cur;
                }
              }
              let best: unknown[] | null = null;
              for (const v of Object.values(d)) {
                if (Array.isArray(v) && v.length > 0 && typeof v[0] === "object" && v[0] !== null) {
                  if (!best || v.length > best.length) best = v;
                } else if (v && typeof v === "object" && !Array.isArray(v)) {
                  for (const subV of Object.values(v)) {
                    if (Array.isArray(subV) && subV.length > 0 && typeof subV[0] === "object" && subV[0] !== null) {
                      if (!best || subV.length > best.length) best = subV;
                    }
                  }
                }
              }
              if (best) return best;
              if (firstEmpty) return firstEmpty;
            }
            return [];
          },
          enumerable: true,
          configurable: true,
        });
      }
      return runCopy;
    };

    const makeDual = <T>(getter: (...args: any[]) => T[]) =>
      new Proxy(getter, {
        apply(_t, _thisArg, argArray) {
          const arr = getter(...argArray);
          Object.defineProperty(arr, "latest", { value: arr[arr.length - 1], enumerable: false, configurable: true });
          return arr;
        },
        get(_t, prop) {
          if (prop === DUAL_ARRAY_TARGET_SYM) return [...getter()];
          if (prop === "toJSON") return () => [...getter()];
          if (prop === Symbol.toStringTag) return "Array";
          const arr = getter();
          if (prop === "latest") return arr[arr.length - 1];
          const val = Reflect.get(arr, prop, arr);
          return typeof val === "function" ? val.bind(arr) : val;
        },
        has(_t, prop) {
          if (prop === DUAL_ARRAY_TARGET_SYM || prop === "toJSON") return true;
          return prop in getter();
        },
        ownKeys() { return Reflect.ownKeys(getter()); },
        getOwnPropertyDescriptor(_t, prop) {
          const desc = Reflect.getOwnPropertyDescriptor(getter(), prop);
          return desc ? { ...desc, configurable: true } : undefined;
        },
      });

    const getRuns = (toolName?: string) => {
      const runs = (this.currentSessionSnapshot.runs ?? []).map((r) => hydrateRun(r)!);
      return toolName ? runs.filter((r) => r.tool === toolName) : runs;
    };
    const getLast = (toolName?: string) => {
      const list = getRuns(toolName);
      return list.length > 0 ? list[list.length - 1] : undefined;
    };
    const lastProxy = new Proxy(getLast, {
      apply(_t, _thisArg, argArray) {
        return getLast(typeof argArray[0] === "string" ? argArray[0] : undefined);
      },
      get(_t, prop) {
        if (prop === DUAL_VALUE_TARGET_SYM) return { value: getLast() };
        if (prop === "toJSON") return () => getLast();
        const latest = getLast();
        if (!latest) return undefined;
        const val = Reflect.get(latest, prop);
        return typeof val === "function" ? val.bind(latest) : val;
      },
      has(_t, prop) {
        if (prop === DUAL_VALUE_TARGET_SYM || prop === "toJSON") return true;
        const latest = getLast();
        return latest ? prop in latest : false;
      },
    });

    const getById = (ref: string | number) => {
      const id = typeof ref === "number" ? `r${ref}` : String(ref);
      if (id.startsWith("u")) {
        const active = evalAls.getStore();
        if (active) active.promptsRead = true;
        return (this.currentSessionSnapshot.prompts ?? []).find((p) => p.id === id);
      }
      if (id.startsWith("a")) return (this.currentSessionSnapshot.turns ?? []).find((t) => t.id === id);
      if (id.startsWith("h")) return (this.currentSessionSnapshot.human ?? []).find((h) => h.id === id);
      const found = (this.currentSessionSnapshot.runs ?? []).find((r) =>
        r.id === id
        || r.frameId === id
        || (Array.isArray(r.aliases) && (r.aliases as unknown[]).includes(id)),
      );
      return hydrateRun(found);
    };

    const searchSync = (query: string, opts?: Record<string, unknown>) => {
      const q = String(query || "").trim().toLowerCase();
      if (!q) return [];
      const limit = typeof opts?.limit === "number" ? opts.limit : 20;
      const hits: Array<Record<string, unknown>> = [];
      for (const p of this.currentSessionSnapshot.prompts ?? []) {
        const txt = String(p.text ?? "");
        if (txt.toLowerCase().includes(q)) {
          hits.push({ id: p.id, kind: "user", turn: p.turn ?? 0, trust: "user", snippet: txt.slice(0, 240) });
        }
      }
      for (const r of this.currentSessionSnapshot.runs ?? []) {
        const txt = String(r.text ?? "");
        if (txt.toLowerCase().includes(q)) {
          hits.push({ id: r.id, kind: "run", tool: r.tool, turn: r.turn ?? 0, trust: r.trust ?? "exec_tool", snippet: txt.slice(0, 240) });
        }
      }
      for (const t of this.currentSessionSnapshot.turns ?? []) {
        const txt = String(t.text ?? "");
        if (txt.toLowerCase().includes(q)) {
          hits.push({ id: t.id, kind: "assistant", turn: t.turn ?? 0, trust: "exec_tool", snippet: txt.slice(0, 240) });
        }
        const think = String(t.thinking ?? "");
        if (think.toLowerCase().includes(q)) {
          hits.push({ id: `${t.id}:thinking`, kind: "thinking", turn: t.turn ?? 0, trust: "self_hypothesis", snippet: think.slice(0, 240) });
        }
      }
      return hits.slice(0, limit);
    };

    const base: Record<string, unknown> = {
      prompts: makeDual(() => {
        const active = evalAls.getStore();
        if (active) active.promptsRead = true;
        return [...(this.currentSessionSnapshot.prompts ?? [])];
      }),
      turns: makeDual((opts?: { thinking?: boolean }) => {
        const all = [...(this.currentSessionSnapshot.turns ?? [])];
        return opts?.thinking ? all.filter((t) => Boolean(t.thinking)) : all;
      }),
      runs: makeDual((toolName?: string) => getRuns(toolName)),
      errors: makeDual(() => (this.currentSessionSnapshot.errors ?? []).map((r) => hydrateRun(r)!)),
      human: makeDual(() => [...(this.currentSessionSnapshot.human ?? [])]),
      last: lastProxy,
      r: (id: string | number) => getById(id),
      search: (q: string, opts?: Record<string, unknown>) => searchSync(q, opts),
      heap: () => this.getHeapBindings(),
      rerun: async (name: string) => {
        const rec = this.heapBindings.get(String(name));
        if (!rec) {
          throw new Error(`s.rerun("${name}"): no live heap binding named '${name}'`);
        }
        const active = evalAls.getStore();
        const res = await this.rerunBindingInMain(rec, active?.cwd || this.defaultCwd);
        if (!res.ok) {
          throw new Error(`s.rerun("${name}") failed: ${res.error}`);
        }
        return res.value;
      },
      reset: () => {
        this.reset();
        return { ok: true, resetCount: this.resetCount };
      },
      clear: (name?: string | readonly string[]) => this.clearBindings(name),
    };
    Object.defineProperty(base, "dir", { get: () => this.sessionDir ?? this.currentSessionSnapshot.sessionDir ?? "", enumerable: true });
    Object.defineProperty(base, "sessionDir", { get: () => this.sessionDir ?? this.currentSessionSnapshot.sessionDir ?? "", enumerable: true });
    Object.defineProperty(base, "benchDir", { get: () => this.benchDir ?? this.currentSessionSnapshot.benchDir ?? "", enumerable: true });
    Object.defineProperty(base, "workDir", { get: () => this.benchDir ?? this.currentSessionSnapshot.benchDir ?? "", enumerable: true });
    Object.defineProperty(base, "sessionId", { get: () => this.currentSessionSnapshot.sessionId ?? "", enumerable: true });

    return new Proxy(base, {
      get(obj, prop, receiver) {
        if (Reflect.has(obj, prop)) return Reflect.get(obj, prop, receiver);
        if (typeof prop === "string" && /^[uarht]\d+$/.test(prop)) {
          return getById(prop);
        }
        return undefined;
      },
      has(obj, prop) {
        if (Reflect.has(obj, prop)) return true;
        if (typeof prop === "string" && /^[uarht]\d+$/.test(prop)) return getById(prop) !== undefined;
        return false;
      },
    });
  }

  private async snapshotMainBindings(): Promise<Map<string, unknown>> {
    const SHADOWABLE_NS = new Set(["docs", "graph"]);
    const snap = new Map<string, unknown>();
    for (const k of Object.keys(this.mainGlobals)) {
      const isRedefinedShadow = SHADOWABLE_NS.has(k) && this.mainGlobals[k] !== this.baseGlobals[k];
      if ((!this.internalKeys.has(k) || isRedefinedShadow) && !k.startsWith("__jeito_")) {
        snap.set(k, this.mainGlobals[k]);
      }
    }
    for (const k of Object.keys(this.lexicalMirror)) {
      if (!k.startsWith("__jeito_")) {
        snap.set(k, this.lexicalMirror[k]);
      }
    }
    return snap;
  }

  private async rerunBindingInMain(
    rec: HeapBindingRecord,
    cwd: string,
    visited: Set<string> = new Set(),
  ): Promise<{ ok: boolean; value?: unknown; error?: string }> {
    if (visited.has(rec.name)) {
      const curVal = Object.prototype.hasOwnProperty.call(this.lexicalMirror, rec.name)
        ? this.lexicalMirror[rec.name]
        : this.mainGlobals[rec.name];
      return { ok: true, value: curVal };
    }
    visited.add(rec.name);

    const outerStore = evalAls.getStore();

    // Recursively rerun stale upstream bindings first (cycle-guarded)
    for (const upName of rec.upstreamBindings ?? []) {
      const upRec = this.heapBindings.get(upName);
      if (upRec && upRec.staleReason && !visited.has(upRec.name)) {
        const upRes = await this.rerunBindingInMain(upRec, upRec.definingCwd || cwd, visited);
        if (!upRes.ok) {
          return { ok: false, error: `upstream '${upRec.name}': ${upRes.error}` };
        }
      }
    }

    const effectiveCwd = rec.definingCwd || cwd || this.defaultCwd;
    const prepared = prepareReplCode(rec.definingCode, `rerun-${rec.name}.ts`);
    const rerunAlsCtx: EvalCallContext = {
      cwd: effectiveCwd,
      sessionDir: this.sessionDir,
      benchDir: this.benchDir,
      readOnly: this.readOnly,
      logs: outerStore?.logs ?? [],
      readPaths: new Set<string>(),
      readRuns: new Set<string>(),
      volatile: false,
      promptsRead: false,
      reranNames: outerStore?.reranNames ?? new Set<string>(),
      clearedNames: new Set<string>(),
    };
    if (!prepared.wrappedEarlyReturn) {
      for (const boundName of prepared.topLevelBoundNames) {
        this.seedConfigurableGlobalSlot(boundName);
      }
    }
    const res = await evalAls.run(rerunAlsCtx, () =>
      this.session.post("Runtime.evaluate", {
        contextId: this.mainContextId,
        expression: prepared.expression,
        replMode: true,
        awaitPromise: true,
        timeout: this.defaultTimeoutMs,
      } as inspector.Runtime.EvaluateParameterType),
    );
    if (res.exceptionDetails) {
      return { ok: false, error: res.exceptionDetails.text || "rerun exception" };
    }
    if (prepared.wrappedEarlyReturn && prepared.earlyReturnDeclaredNames.length > 0) {
      await this.resyncShadowedLexicals(prepared.earlyReturnDeclaredNames);
    }
    await this.syncLexicalMirror();
    outerStore?.reranNames.add(rec.name);
    if (rerunAlsCtx.promptsRead && outerStore) {
      outerStore.promptsRead = true;
    }
    const newVal = Object.prototype.hasOwnProperty.call(this.lexicalMirror, rec.name)
      ? this.lexicalMirror[rec.name]
      : this.mainGlobals[rec.name];
    const classified = classifyHeapValue(newVal);
    rec.kind = classified.kind;
    rec.summary = classified.summary;
    rec.epoch = this.currentEpoch;
    rec.staleReason = undefined;
    const mergedReadPaths = new Set<string>(rerunAlsCtx.readPaths);
    for (const upName of rec.upstreamBindings ?? []) {
      const upRec = this.heapBindings.get(upName);
      if (upRec) {
        for (const p of upRec.readPaths) mergedReadPaths.add(p);
      }
    }
    if (mergedReadPaths.size > 0) {
      rec.readPaths = [...mergedReadPaths];
      rec.readPathMtimes = this.snapshotPathMtimes(rec.readPaths);
    }
    return { ok: true, value: newVal };
  }

  getMemoryStats(): V8ReplMemoryStats {
    const mem = process.memoryUsage();
    const rssMB = Math.round((mem.rss / (1024 * 1024)) * 10) / 10;
    const softLimitBytes = this.softMemoryLimitMB * 1024 * 1024;
    return {
      rssBytes: mem.rss,
      heapUsedBytes: mem.heapUsed,
      heapTotalBytes: mem.heapTotal,
      rssMB,
      softLimitMB: this.softMemoryLimitMB,
      softLimitExceeded: mem.rss >= softLimitBytes,
      evalCount: this.evalCount,
      resetCount: this.resetCount,
      activeMainEvals: this.activeMainEvals,
      readOnly: this.readOnly,
      pid: process.pid,
    };
  }

  private async resyncShadowedLexicals(candidateNames: readonly string[]): Promise<void> {
    const syncedRaw = (this.mainGlobals as any)[ER_SYNCED_SYM];
    try {
      delete (this.mainGlobals as any)[ER_SYNCED_SYM];
    } catch {}
    const syncedNames: string[] = Array.isArray(syncedRaw)
      ? syncedRaw.filter((n): n is string => typeof n === "string" && /^[A-Za-z_$][\w$]*$/.test(n))
      : candidateNames.filter(
          (n) => /^[A-Za-z_$][\w$]*$/.test(n) && Object.prototype.hasOwnProperty.call(this.mainGlobals, n),
        );
    if (syncedNames.length === 0) return;
    try {
      const { names } = await this.session.post("Runtime.globalLexicalScopeNames", {
        executionContextId: this.mainContextId,
      });
      if (!Array.isArray(names) || names.length === 0) return;
      const lexicalSet = new Set(names);
      for (const name of syncedNames) {
        if (!lexicalSet.has(name)) continue;
        // First try direct assignment (handles `let` and `class` lexical bindings);
        // on `TypeError: Assignment to constant variable` fall back to `replMode: true` `const` redeclaration.
        const assignRes = await this.session.post("Runtime.evaluate", {
          contextId: this.mainContextId,
          expression: `${name} = globalThis[${JSON.stringify(name)}]`,
          replMode: true,
          silent: true,
          timeout: 250,
        } as inspector.Runtime.EvaluateParameterType);
        if (assignRes.exceptionDetails) {
          await this.session.post("Runtime.evaluate", {
            contextId: this.mainContextId,
            expression: `const ${name} = globalThis[${JSON.stringify(name)}]`,
            replMode: true,
            silent: true,
            timeout: 250,
          } as inspector.Runtime.EvaluateParameterType);
        }
      }
    } catch {
      // Non-fatal: keep globalThis bindings intact
    }
  }

  private async syncLexicalMirror(): Promise<void> {
    try {
      const { names } = await this.session.post("Runtime.globalLexicalScopeNames", {
        executionContextId: this.mainContextId,
      });
      if (!Array.isArray(names) || names.length === 0) return;
      const syncExpr = names
        .filter((n) => /^[A-Za-z_$][\w$]*$/.test(n))
        .map((n) => `try{${this.mirrorKey}[${JSON.stringify(n)}]=${n};}catch{}`)
        .join("");
      if (!syncExpr) return;
      await this.session.post("Runtime.evaluate", {
        contextId: this.mainContextId,
        expression: syncExpr,
        silent: true,
        timeout: 250,
      });
    } catch {
      // Non-fatal: keep previous mirror entries intact
    }
  }

  private createIsolatedChildContext(alsCtx: EvalCallContext): number {
    const childProto = Object.create(this.baseGlobals);
    for (const exName of this.excludedTools) {
      Object.defineProperty(childProto, exName, { value: undefined, configurable: true, enumerable: false, writable: true });
    }
    // Copy user-defined var / function globals from mainGlobals
    for (const key of Object.keys(this.mainGlobals)) {
      if (!this.internalKeys.has(key)) {
        childProto[key] = this.mainGlobals[key];
      }
    }
    // Copy synced lexical const / let / class bindings from main context
    for (const key of Object.keys(this.lexicalMirror)) {
      childProto[key] = this.lexicalMirror[key];
    }
    const childSandbox = Object.create(childProto);
    // Bind per-eval console, __import, and process.cwd directly onto isolated child sandbox
    const appendChildLog = (prefix: string, args: unknown[]) => {
      const line = args
        .map((a) => (typeof a === "string" ? a : inspect(a, { depth: 4, breakLength: 120 })))
        .join(" ");
      alsCtx.logs.push(redactSecretsText(prefix ? `${prefix}: ${line}` : line));
    };
    childSandbox.console = Object.freeze({
      log: (...args: unknown[]) => appendChildLog("", args),
      info: (...args: unknown[]) => appendChildLog("", args),
      debug: (...args: unknown[]) => appendChildLog("debug", args),
      warn: (...args: unknown[]) => appendChildLog("warn", args),
      error: (...args: unknown[]) => appendChildLog("error", args),
      dir: (obj: unknown) => appendChildLog("", [obj]),
    });
    childSandbox.text = (value: unknown) => {
      let formatted: string;
      if (typeof value === "string") formatted = value;
      else if (value === undefined) formatted = "";
      else {
        try { formatted = JSON.stringify(value, null, 2); }
        catch { formatted = inspect(value, { depth: 4, breakLength: 120 }); }
      }
      alsCtx.logs.push(redactSecretsText(formatted));
    };
    childSandbox.shape = (value: unknown, opts?: Record<string, unknown>) => shape(value, opts as any);
    childSandbox.__import = (spec: string) =>
      evalAls.run(alsCtx, () => resolveAndImport(spec, alsCtx.cwd, alsCtx.sessionDir, alsCtx.readOnly));
    childSandbox.data = alsCtx.data ?? Object.freeze({});
    Object.defineProperty(childSandbox, "__jeito_import_meta", {
      get: () => {
        const anchorPath = join(alsCtx.cwd, "__repl__.mjs");
        return {
          url: pathToFileURL(anchorPath).href,
          dirname: alsCtx.cwd,
          filename: anchorPath,
          resolve: (spec: string) => {
            const req = createRequire(anchorPath);
            return pathToFileURL(req.resolve(spec)).href;
          },
        };
      },
      enumerable: false,
      configurable: true,
    });
    const childLastDesc = Object.getOwnPropertyDescriptor(this.baseGlobals, "$last");
    if (childLastDesc) Object.defineProperty(childSandbox, "$last", childLastDesc);
    childSandbox.process = Object.freeze({
      ...(this.baseGlobals.process as Record<string, unknown>),
      cwd: () => alsCtx.cwd,
      env: Object.freeze({
        ...process.env,
        ...(alsCtx.dataPath ? { JEITO_DATA_PATH: alsCtx.dataPath } : {}),
      }),
    });
    this.attachInternalHelpers(childSandbox);
    const name = `jeito-repl-child-${++this.ctxSeq}`;
    vm.createContext(childSandbox, { name });
    this.syncErrorConstructors(childSandbox);
    alsCtx.cloneToRealm = this.buildRealmClonerForContext(childSandbox);
    try {
      const childVmObjProto = vm.runInContext("Object.prototype", childSandbox);
      if (childVmObjProto && typeof childVmObjProto === "object") {
        knownVmObjectPrototypes.add(childVmObjProto);
      }
    } catch {}
    const cid = this.contextIdByName.get(name);
    if (typeof cid !== "number") {
      throw new Error(`Failed to obtain V8 child executionContextId for ${name}`);
    }
    return cid;
  }

  private async extractRemoteObject(remote: inspector.Runtime.RemoteObject | undefined): Promise<unknown> {
    if (!remote) return undefined;
    if (remote.objectId) {
      const slotId = ++this.captureSlotSeq;
      try {
        await this.session.post("Runtime.callFunctionOn", {
          objectId: remote.objectId,
          functionDeclaration: `function() { ${this.captureKey}(${slotId}, this); }`,
          silent: true,
        });
        return this.capturedSlots.get(slotId);
      } finally {
        this.capturedSlots.delete(slotId);
        try {
          await this.session.post("Runtime.releaseObject", { objectId: remote.objectId });
        } catch {}
      }
    }
    if ("unserializableValue" in remote && remote.unserializableValue !== undefined) {
      if (remote.unserializableValue === "NaN") return NaN;
      if (remote.unserializableValue === "Infinity") return Infinity;
      if (remote.unserializableValue === "-Infinity") return -Infinity;
      if (remote.unserializableValue === "-0") return -0;
      return remote.unserializableValue;
    }
    return remote.value;
  }

  async evaluate(req: V8ReplEvalRequest): Promise<V8ReplEvalResponse> {
    if (!this.initialized) await this.init();
    const startedAt = performance.now();
    this.evalCount++;

    const callCwd = req.cwd ? resolve(req.cwd) : this.defaultCwd;
    const timeoutMs = typeof req.timeoutMs === "number" && req.timeoutMs > 0 ? req.timeoutMs : this.defaultTimeoutMs;
    const filename = req.filename || `cm-${this.evalCount}.ts`;
    const logs: string[] = [];

    let prepared: PreparedReplCode;
    try {
      prepared = prepareReplCode(req.code, filename);
    } catch (prepErr: any) {
      const memory = this.getMemoryStats();
      return {
        ok: false,
        error: prepErr instanceof Error ? prepErr.message : String(prepErr),
        errorName: prepErr instanceof Error ? prepErr.name : "SyntaxError",
        stack: prepErr instanceof Error ? prepErr.stack : undefined,
        logs,
        isolated: false,
        durationMs: Math.round((performance.now() - startedAt) * 100) / 100,
        memory,
        ...(memory.softLimitExceeded ? { memoryWarning: `REPL worker RSS (${memory.rssMB} MB) exceeded soft limit (${memory.softLimitMB} MB); consider reset().` } : {}),
      };
    }

    const frozenData = Object.freeze(req.data !== undefined && req.data !== null ? req.data : {});
    let tempDataPath: string | undefined;
    const prevDataPathEnv = process.env.JEITO_DATA_PATH;
    if (!this.readOnly && req.data !== undefined) {
      try {
        const dataDir = this.sessionDir || tmpdir();
        REAL_FS.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
        const candidatePath = join(dataDir, `jeito-v8-data-${process.pid}-${this.evalCount}-${randomBytes(4).toString("hex")}.json`);
        REAL_FS.writeFileSync(candidatePath, JSON.stringify(req.data), { encoding: "utf8", mode: 0o600 });
        tempDataPath = candidatePath;
      } catch {}
    }
    const alsCtx: EvalCallContext = {
      cwd: callCwd,
      sessionDir: this.sessionDir,
      benchDir: this.benchDir,
      readOnly: this.readOnly,
      data: frozenData,
      ...(tempDataPath ? { dataPath: tempDataPath } : {}),
      logs,
      readPaths: new Set<string>(),
      readRuns: new Set<string>(),
      volatile: false,
      promptsRead: false,
      reranNames: new Set<string>(),
      wsLoadedNames: new Set<string>(),
      staleNotices: [],
      recentToolResults: new Map<string, unknown>(),
      clearedNames: new Set<string>(),
    };

    if (req.sessionSnapshot) {
      this.currentSessionSnapshot = req.sessionSnapshot;
      this.framesBridge.configurePaths(req.sessionSnapshot.framesDbPath, req.sessionSnapshot.parentFramesDbPath);
      this.framesBridge.beginEvalSnapshot(req.sessionSnapshot.snapshotMaxRowId);
      if (req.sessionSnapshot.labRoots && typeof req.sessionSnapshot.labRoots === "object") {
        for (const [br, lr] of Object.entries(req.sessionSnapshot.labRoots)) {
          if (typeof lr === "string" && lr) workerLabRoots.set(br, lr);
        }
      }
      if (typeof req.sessionSnapshot.repoMutationEpoch === "number" && req.sessionSnapshot.repoMutationEpoch > this.currentEpoch) {
        this.currentEpoch = req.sessionSnapshot.repoMutationEpoch;
      }
    } else {
      this.framesBridge.beginEvalSnapshot(undefined);
    }
    if (typeof req.epoch === "number" && req.epoch > this.currentEpoch) {
      this.currentEpoch = req.epoch;
    }
    if (Array.isArray(req.excludedTools)) {
      const nextExcluded = new Set(req.excludedTools.map(String).filter(Boolean));
      this.excludedTools = nextExcluded;
      for (const toolName of ["read", "grep", "find", "ls", "refs", "diff", "docs_search", "edit", "write", "lsp_validate", "jobs"]) {
        if (nextExcluded.has(toolName)) {
          delete this.mainGlobals[toolName];
        } else if (!(toolName in this.mainGlobals) && toolName in this.baseGlobals) {
          this.mainGlobals[toolName] = this.baseGlobals[toolName];
        }
      }
    }
    this.mainGlobals.ALL_TOOLS = (this.currentSessionSnapshot.allToolsNames ?? []).filter((n) => !this.excludedTools.has(n));
    this.baseGlobals.ALL_TOOLS = this.mainGlobals.ALL_TOOLS;
    this.currentCallData = frozenData;
    if (tempDataPath) {
      process.env.JEITO_DATA_PATH = tempDataPath;
    } else if (req.data === undefined) {
      delete process.env.JEITO_DATA_PATH;
    }

    const isolated = this.activeMainEvals > 0;
    const beforeBindings = !isolated ? await this.snapshotMainBindings() : null;
    const beforeLongStringsByKey = new Map<string, string>();
    const beforeLongStringValues = new Map<string, string>();
    if (!isolated && beforeBindings && this.reuseHintEmissions < 2) {
      for (const [k, v] of beforeBindings.entries()) {
        if (typeof v === "string" && v.length >= 28) {
          beforeLongStringsByKey.set(k, v);
          if (!beforeLongStringValues.has(v)) beforeLongStringValues.set(v, k);
        }
      }
    }
    const referencedIdents = !isolated ? extractCodeIdentifiers(req.code) : new Set<string>();
    const freshlyDeclared = !isolated
      ? new Set<string>(prepared.topLevelBoundNames)
      : new Set<string>();
    const staleNotices: string[] = [];
    const upstreamBindingSet = new Set<string>();
    if (!isolated) {
      this.refreshHeapStalenessFromDisk();
      for (const ident of referencedIdents) {
        if (freshlyDeclared.has(ident)) continue;
        const rec = this.heapBindings.get(ident);
        if (!rec) continue;
        upstreamBindingSet.add(ident);
        // Inherit upstream provenance readPaths/runIds/volatile
        if (rec.kind === "data") {
          for (const p of rec.readPaths) alsCtx.readPaths.add(p);
        }
        for (const r of rec.runIds) alsCtx.readRuns.add(r);
        if (rec.volatile) alsCtx.volatile = true;
        if (rec.staleReason) {
          staleNotices.push(`[stale: ${rec.name} ← ${rec.staleReason} — recompute or await s.rerun("${rec.name}")]`);
        }
      }
    }
    const targetContextId = isolated ? this.createIsolatedChildContext(alsCtx) : this.mainContextId;
    let evalCtxGen = this.contextGeneration;
    let rolledBackOnFailure = false;
    const cellSlotSnapshots = new Map<string, { existed: boolean; desc?: PropertyDescriptor; value: unknown }>();
    if (!isolated) {
      for (const name of prepared.topLevelBoundNames) {
        if (!VALID_IDENT_RE.test(name) || name.startsWith("__jeito_")) continue;
        const desc = this.getGlobalSlotDescriptor(name);
        if (desc) {
          let value: unknown = undefined;
          try {
            value = this.mainGlobals[name];
          } catch {}
          cellSlotSnapshots.set(name, { existed: true, desc, value });
        } else {
          cellSlotSnapshots.set(name, { existed: false, value: undefined });
        }
      }
      if (!prepared.wrappedEarlyReturn) {
        for (const name of cellSlotSnapshots.keys()) {
          this.seedConfigurableGlobalSlot(name);
        }
      }
      this.activeMainEvals++;
    }

    try {
      await this.preloadReferencedWorkspaceLibs(req.code, callCwd, alsCtx);
      const runRuntimeEval = async (ctxId: number): Promise<inspector.Runtime.EvaluateReturnType> => {
        const evalPromise = evalAls.run(alsCtx, () =>
          this.session.post("Runtime.evaluate", {
            contextId: ctxId,
            expression: prepared.expression,
            replMode: true,
            awaitPromise: true,
            timeout: timeoutMs,
          } as inspector.Runtime.EvaluateParameterType),
        ) as Promise<inspector.Runtime.EvaluateReturnType>;

        // Guard against unresolved Promises (since V8 `timeout` preempts synchronous JS loops)
        let wallTimer: NodeJS.Timeout | undefined;
        const racePromise = new Promise<inspector.Runtime.EvaluateReturnType>((resolvePromise, rejectPromise) => {
          wallTimer = setTimeout(() => {
            rejectPromise(Object.assign(new Error(`Evaluation timed out after ${timeoutMs}ms`), { __jeitoTimeout: true }));
          }, timeoutMs + 100);
          wallTimer.unref?.();
          evalPromise.then(resolvePromise, rejectPromise);
        });

        try {
          return await racePromise;
        } finally {
          if (wallTimer) clearTimeout(wallTimer);
        }
      };

      const res = await runRuntimeEval(targetContextId);

      if (res.exceptionDetails && !alsCtx.earlyExit) {
        const excRemote = res.exceptionDetails.exception;
        const rawErr = await this.extractRemoteObject(excRemote);
        let errName = "Error";
        let errMsg = res.exceptionDetails.text || "Uncaught exception";
        let errStack: string | undefined;

        if (rawErr && typeof rawErr === "object" && "message" in rawErr) {
          errName = String((rawErr as any).name || "Error");
          errMsg = String((rawErr as any).message || errMsg);
          errStack = typeof (rawErr as any).stack === "string" ? (rawErr as any).stack : undefined;
        } else if (excRemote?.description) {
          errStack = excRemote.description;
          const firstLine = excRemote.description.split("\n")[0] || errMsg;
          const colonIdx = firstLine.indexOf(":");
          if (colonIdx > 0) {
            errName = firstLine.slice(0, colonIdx).trim();
            errMsg = firstLine.slice(colonIdx + 1).trim();
          } else {
            errMsg = firstLine;
          }
        } else if (rawErr !== undefined) {
          errMsg = String(rawErr);
        }

        if (errStack && prepared.sourceMap) {
          errStack = remapStackWithSourceMap(errStack, prepared.filename, prepared.sourceMap);
        }
        if (errName === "TypeError") {
          try {
            if (!isolated) await this.syncLexicalMirror();
            const curBindings = await this.snapshotMainBindings();
            const shapeWitness = buildTypeErrorShapeWitness(
              errName,
              errMsg,
              errStack,
              req.code,
              prepared.filename,
              curBindings,
              alsCtx.recentToolResults,
            );
            if (shapeWitness) {
              errMsg = `${errMsg}\n${shapeWitness}`;
              errStack = errStack ? `${errStack}\n${shapeWitness}` : `${errName}: ${errMsg}`;
            }
          } catch {}
        }

        const memory = this.getMemoryStats();
        // Single-context in-place transactional rollback on failed cell: restore every top-level bound slot
        // on the SAME live vm.Context (preserving all existing closures, exported helpers, timers, and s.clear() deletions!).
        if (!isolated && this.contextGeneration === evalCtxGen && cellSlotSnapshots.size > 0) {
          for (const [slotName, snap] of cellSlotSnapshots.entries()) {
            if (alsCtx.clearedNames.has(slotName)) {
              this.deleteGlobalSlotInPlace(slotName);
            } else {
              this.restoreGlobalSlotInPlace(slotName, snap);
            }
          }
          rolledBackOnFailure = true;
        }
        let errWorldState: V8WorldState | undefined;
        if (!isolated) {
          try {
            if (!rolledBackOnFailure) await this.syncLexicalMirror();
            errWorldState = this.collectWorldState(await this.snapshotMainBindings());
          } catch {
            errWorldState = this.collectWorldState();
          }
        }
        return {
          ok: false,
          error: redactSecretsText(errMsg),
          errorName: errName,
          stack: errStack ? redactSecretsText(errStack) : undefined,
          logs,
          isolated,
          durationMs: Math.round((performance.now() - startedAt) * 100) / 100,
          memory,
          ...(memory.softLimitExceeded ? { memoryWarning: `REPL worker RSS (${memory.rssMB} MB) exceeded soft limit (${memory.softLimitMB} MB); consider reset().` } : {}),
          ...(alsCtx.promptsRead ? { promptsRead: true } : {}),
          ...(errWorldState ? { worldState: errWorldState } : {}),
        };
      }

      const rawValue = alsCtx.earlyExit ? alsCtx.earlyExit.value : await this.extractRemoteObject(res.result);
      const safeValue = toIpcSafeValue(rawValue);
      if (!isolated && rawValue !== undefined) {
        this.lastEvalValue = rawValue;
      }
      const promotedFunctions: Array<{ name: string; path: string }> = [];
      const heapUpdatedNames: string[] = [];
      let reuseHint: string | undefined;
      let afterBindingsSnapshot: Map<string, unknown> | undefined;
      let heapBindingsHydratable = false;
      if (alsCtx.wsLoadedNames && alsCtx.wsLoadedNames.size > 0) {
        for (const wsName of alsCtx.wsLoadedNames) heapUpdatedNames.push(wsName);
      }
      const contextResetByCell = !isolated && this.contextGeneration !== evalCtxGen;
      if (!isolated && !contextResetByCell) {
        if (prepared.wrappedEarlyReturn && prepared.earlyReturnDeclaredNames.length > 0) {
          await this.resyncShadowedLexicals(prepared.earlyReturnDeclaredNames);
        }
        await this.syncLexicalMirror();
        const afterBindings = await this.snapshotMainBindings();
        afterBindingsSnapshot = afterBindings;
        if (this.reuseHintEmissions < 2) {
          reuseHint = detectLiveHeapReuseHint(
            req.code,
            beforeLongStringsByKey,
            beforeLongStringValues,
            afterBindings,
            !this.readOnly,
          );
          if (reuseHint) this.reuseHintEmissions++;
        }
        const runId = req.runId || `cm-${this.evalCount}`;
        const readPathsArr = [...alsCtx.readPaths];
        const readPathMtimes = this.snapshotPathMtimes(readPathsArr);
        const runIdsArr = [...alsCtx.readRuns];
        const exportedFns = extractPortableExportedFunctions(req.code, new Set(afterBindings.keys()), this.internalKeys);
        const exportedMap = new Map(exportedFns.map((f) => [f.name, f]));
        const importedInCell = new Set<string>();
        const extractedImports = extractPersistableStaticImportsAst(req.code, alsCtx.cwd || this.defaultCwd);
        for (const se of extractedImports.sideEffects) {
          if (!this.persistedSideEffectImports.some((e) => e.stmt === se.stmt && e.cwd === se.cwd)) {
            this.persistedSideEffectImports.push(se);
          }
        }
        for (const imp of extractedImports.bindings) {
          importedInCell.add(imp.boundName);
          this.persistedStaticImports.delete(imp.boundName);
          this.persistedStaticImports.set(imp.boundName, imp.entry);
        }

        for (const [name, val] of afterBindings.entries()) {
          const existed = beforeBindings?.has(name) ?? false;
          const prevVal = beforeBindings?.get(name);
          const isDeclared = exportedMap.has(name) || freshlyDeclared.has(name) || isBindingDeclaredInCode(req.code, name);
          if (isDeclared && !importedInCell.has(name)) {
            this.persistedStaticImports.delete(name);
          }
          if (!isDeclared && alsCtx.reranNames.has(name)) continue;
          if (!existed || prevVal !== val || isDeclared) {
            const classified = classifyHeapValue(val);
            let promotedPath: string | undefined;
            const expFn = exportedMap.get(name);
            if (expFn && expFn.portable && this.benchDir && !this.readOnly) {
              try {
                REAL_FS.mkdirSync(this.benchDir, { recursive: true, mode: 0o700 });
                const destFile = join(this.benchDir, `${name}.ts`);
                REAL_FS.writeFileSync(destFile, `${expFn.source.trimEnd()}\n`, { mode: 0o600 });
                promotedPath = `$S/bench/${name}.ts`;
                promotedFunctions.push({ name, path: promotedPath });
              } catch {}
            }
            heapUpdatedNames.push(name);
            this.heapBindings.set(name, {
              name,
              kind: classified.kind,
              summary: classified.summary,
              definingRunId: runId,
              definingCode: req.code,
              definingCwd: callCwd,
              upstreamBindings: [...upstreamBindingSet].filter((u) => u !== name),
              readPaths: classified.kind === "data" ? readPathsArr : [],
              readPathMtimes: classified.kind === "data" ? readPathMtimes : {},
              runIds: runIdsArr,
              epoch: this.currentEpoch,
              volatile: alsCtx.volatile,
              ...(promotedPath ? { promotedPath } : {}),
            });
          }
        }
        const snapState = this.persistHeapSnapshotToDisk(afterBindings);
        heapBindingsHydratable = snapState.allBindingsRepresented;
      }
      const heapHydratedNames = !this.hydrationNoticeEmitted && this.pendingHydratedHeapNames.length > 0
        ? this.pendingHydratedHeapNames.splice(0, this.pendingHydratedHeapNames.length)
        : [];
      this.hydrationNoticeEmitted = true;
      const compactHeap = this.formatCompactHeapSummary(6, heapUpdatedNames);
      const heapManifest = req.emitHeapManifest ? this.formatHeapManifest() : undefined;
      if (alsCtx.staleNotices && alsCtx.staleNotices.length > 0) {
        for (const n of alsCtx.staleNotices) {
          if (!staleNotices.includes(n)) staleNotices.push(n);
        }
      }
      const memory = this.getMemoryStats();
      const worldState = !isolated ? this.collectWorldState(afterBindingsSnapshot) : undefined;
      const uncommittedPatchCount = worldState?.uncommittedPatches?.length ?? 0;
      const canSuspendLosslessly = !isolated
        && this.activeMainEvals <= 1
        && (this.heapBindings.size === 0 || heapBindingsHydratable)
        && this.latestTraceResult === null
        && uncommittedPatchCount === 0;
      return {
        ok: true,
        value: safeValue,
        logs,
        isolated,
        durationMs: Math.round((performance.now() - startedAt) * 100) / 100,
        memory,
        canSuspendLosslessly,
        ...(memory.softLimitExceeded ? { memoryWarning: `REPL worker RSS (${memory.rssMB} MB) exceeded soft limit (${memory.softLimitMB} MB); consider reset().` } : {}),
        ...(staleNotices.length > 0 ? { staleNotices } : {}),
        ...(heapManifest ? { heapManifest } : {}),
        ...(compactHeap.summary ? { heapSummary: compactHeap.summary } : {}),
        ...(heapUpdatedNames.length > 0 ? { heapUpdatedNames } : {}),
        ...(heapHydratedNames.length > 0 ? { heapHydratedNames } : {}),
        ...(compactHeap.totalCount > 0 ? { heapBindingsCount: compactHeap.totalCount } : {}),
        ...(compactHeap.staleTags.length > 0 ? { heapStaleTags: compactHeap.staleTags } : {}),
        ...(promotedFunctions.length > 0 ? { promotedFunctions } : {}),
        ...(alsCtx.readPaths.size > 0 ? { readPaths: [...alsCtx.readPaths] } : {}),
        ...(alsCtx.promptsRead ? { promptsRead: true } : {}),
        ...(reuseHint ? { reuseHint } : {}),
        ...(worldState ? { worldState } : {}),
        ...(alsCtx.nonZeroShellCalls && alsCtx.nonZeroShellCalls.length > 0 ? { nonZeroShellCalls: alsCtx.nonZeroShellCalls } : {}),
        ...(alsCtx.images && alsCtx.images.length > 0 ? { images: alsCtx.images } : {}),
      };
    } catch (err: any) {
      if (!this.hydrationNoticeEmitted) {
        this.pendingHydratedHeapNames = [];
        this.hydrationNoticeEmitted = true;
      }
      const msg = err instanceof Error ? err.message : String(err);
      const isTimeout =
        Boolean(err?.__jeitoTimeout) ||
        /Internal error|Execution was terminated|timed out/i.test(msg);
      const memory = this.getMemoryStats();
      return {
        ok: false,
        error: isTimeout
          ? `Evaluation timed out after ${timeoutMs}ms (V8 REPL heap and open handles remain intact)`
          : redactSecretsText(msg),
        errorName: isTimeout ? "EvalTimeoutError" : (err instanceof Error ? err.name : "Error"),
        stack: err instanceof Error && !isTimeout ? redactSecretsText(err.stack || "") : undefined,
        timedOut: isTimeout,
        logs,
        isolated,
        durationMs: Math.round((performance.now() - startedAt) * 100) / 100,
        memory,
        ...(memory.softLimitExceeded ? { memoryWarning: `REPL worker RSS (${memory.rssMB} MB) exceeded soft limit (${memory.softLimitMB} MB); consider reset().` } : {}),
      };
    } finally {
      restoreActiveProsecuteMutations(true);
      restoreJourneyGlobalFetch();
      if (prevDataPathEnv === undefined) {
        delete process.env.JEITO_DATA_PATH;
      } else {
        process.env.JEITO_DATA_PATH = prevDataPathEnv;
      }
      if (tempDataPath) {
        try { REAL_FS.unlinkSync(tempDataPath); } catch {}
      }
      if (!isolated) {
        this.syncRedefinedWebGlobalsFromMain();
        if (!rolledBackOnFailure && this.contextGeneration === evalCtxGen) {
          if (prepared.wrappedEarlyReturn && prepared.earlyReturnDeclaredNames.length > 0) {
            await this.resyncShadowedLexicals(prepared.earlyReturnDeclaredNames);
          }
          await this.syncLexicalMirror();
        }
        this.activeMainEvals = Math.max(0, this.activeMainEvals - 1);
      }
    }
  }

  close(): void {
    restoreActiveProsecuteMutations(true);
    restoreJourneyGlobalFetch();
    this.framesBridge.close();
    this.restoreHostWebGlobals();
    try {
      this.session.disconnect();
    } catch {}
    try {
      delete (globalThis as any)[this.captureKey];
    } catch {}
    this.capturedSlots.clear();
  }
}

// ---------------------------------------------------------------------------
// Detached Worker Subprocess Entrypoint (invoked with `--worker`)
// ---------------------------------------------------------------------------

async function runWorkerMain(): Promise<void> {
  // Keep persistent V8 REPL worker alive if user code leaves an unawaited Promise that rejects after the cell settles.
  process.on("unhandledRejection", (reason: unknown) => {
    const st = evalAls.getStore();
    if (st) {
      const msg = reason instanceof Error ? reason.message : String(reason);
      st.logs.push(redactSecretsText(`[unhandledRejection] ${msg}`));
    }
  });
  const cwd = process.env.JEITO_REPL_CWD || process.cwd();
  const sessionDir = process.env.JEITO_REPL_SESSION_DIR || undefined;
  const benchDir = process.env.JEITO_REPL_BENCH_DIR || (sessionDir ? join(sessionDir, "bench") : undefined);
  const framesDbPath = process.env.JEITO_REPL_FRAMES_DB || undefined;
  const parentFramesDbPath = process.env.JEITO_REPL_PARENT_FRAMES_DB || undefined;
  const readOnly = process.env.JEITO_REPL_READONLY === "1";
  const allowShell = process.env.JEITO_REPL_ALLOW_SHELL !== "0" && !readOnly;
  const softMemoryLimitMB = Number(process.env.JEITO_REPL_SOFT_MEM_MB) || DEFAULT_SOFT_MEMORY_LIMIT_MB;
  const defaultTimeoutMs = Number(process.env.JEITO_REPL_DEFAULT_TIMEOUT_MS) || 30_000;

  const pendingHostCalls = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  let hostCallSeq = 0;

  const send = (msg: Record<string, unknown>) => {
    if (typeof process.send === "function") {
      process.send(msg);
    }
  };

  const hostCall = (tool: string, args: unknown) =>
    new Promise<{
      ok: boolean;
      value?: unknown;
      error?: string;
      readPaths?: string[];
      mutatedPaths?: string[];
      runId?: string;
      latestRun?: Record<string, unknown>;
    }>((resolveCall, rejectCall) => {
      const callId = `hc-${++hostCallSeq}`;
      pendingHostCalls.set(callId, { resolve: resolveCall, reject: rejectCall });
      send({ type: "host_call", callId, tool, args });
    });

  const engine = new V8ReplEngine({
    cwd,
    sessionDir,
    benchDir,
    framesDbPath,
    parentFramesDbPath,
    readOnly,
    allowShell,
    softMemoryLimitMB,
    defaultTimeoutMs,
    hostCall,
  });
  await engine.init();

  process.on("message", (msg: any) => {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "host_result" && typeof msg.callId === "string") {
      const waiter = pendingHostCalls.get(msg.callId);
      if (waiter) {
        pendingHostCalls.delete(msg.callId);
        waiter.resolve(msg);
      }
      return;
    }
    if (msg.type === "eval") {
      void engine.evaluate({
        code: String(msg.code ?? ""),
        filename: msg.filename ? String(msg.filename) : undefined,
        cwd: msg.cwd ? String(msg.cwd) : undefined,
        timeoutMs: typeof msg.timeoutMs === "number" ? msg.timeoutMs : undefined,
        data: msg.data,
        runId: typeof msg.runId === "string" ? msg.runId : undefined,
        epoch: typeof msg.epoch === "number" ? msg.epoch : undefined,
        emitHeapManifest: Boolean(msg.emitHeapManifest),
        sessionSnapshot: msg.sessionSnapshot,
        excludedTools: Array.isArray(msg.excludedTools) ? msg.excludedTools.map(String) : undefined,
      }).then((res) => {
        send({ type: "eval_result", id: msg.id, ...res });
      });
      return;
    }
    if (msg.type === "invalidate") {
      engine.notifyRepoMutation(Array.isArray(msg.paths) ? msg.paths : [], typeof msg.epoch === "number" ? msg.epoch : undefined);
      send({ type: "invalidate_result", id: msg.id, ok: true });
      return;
    }
    if (msg.type === "heap") {
      send({ type: "heap_result", id: msg.id, bindings: engine.getHeapBindings(), manifest: engine.formatHeapManifest() });
      return;
    }
    if (msg.type === "reset") {
      const memory = engine.reset();
      send({ type: "reset_result", id: msg.id, ok: true, memory });
      return;
    }
    if (msg.type === "stats") {
      send({ type: "stats_result", id: msg.id, stats: engine.getMemoryStats() });
      return;
    }
    if (msg.type === "shutdown") {
      engine.close();
      send({ type: "shutdown_ack", id: msg.id });
      process.exit(0);
    }
  });

  process.on("disconnect", () => {
    engine.close();
    process.exit(0);
  });

  send({
    type: "ready",
    pid: process.pid,
    readOnly,
    nodeVersion: process.version,
    memory: engine.getMemoryStats(),
  });
}

if (process.argv.includes("--worker")) {
  void runWorkerMain().catch((err) => {
    process.stderr.write(`v8-repl-worker fatal: ${err instanceof Error ? err.stack || err.message : String(err)}\n`);
    process.exit(1);
  });
}

// ---------------------------------------------------------------------------
// Provenance Heap & Portable Export Analysis Helpers
// ---------------------------------------------------------------------------

const JS_RESERVED_WORDS = new Set([
  "await", "break", "case", "catch", "class", "const", "continue", "debugger", "default", "delete",
  "do", "else", "enum", "export", "extends", "false", "finally", "for", "function", "if", "import",
  "in", "instanceof", "let", "new", "null", "return", "super", "switch", "this", "throw", "true",
  "try", "typeof", "undefined", "var", "void", "while", "with", "yield", "async", "of", "from", "as",
]);

const STANDARD_GLOBALS = new Set([
  "Array", "Object", "String", "Number", "Boolean", "Symbol", "BigInt", "Math", "Date", "RegExp",
  "Error", "TypeError", "RangeError", "SyntaxError", "ReferenceError", "Map", "Set", "WeakMap", "WeakSet",
  "Promise", "JSON", "Intl", "Proxy", "Reflect", "Uint8Array", "Int32Array", "Float64Array", "ArrayBuffer",
  "DataView", "Buffer", "URL", "URLSearchParams", "TextEncoder", "TextDecoder", "AbortController", "AbortSignal",
  "console", "setTimeout", "clearTimeout", "setInterval", "clearInterval", "queueMicrotask", "structuredClone",
  "performance", "crypto", "fetch", "parseInt", "parseFloat", "isNaN", "isFinite", "encodeURIComponent",
  "decodeURIComponent", "encodeURI", "decodeURI", "atob", "btoa", "globalThis", "process", "Infinity", "NaN",
  "read", "grep", "find", "ls", "refs", "diff", "docs_search", "edit", "write", "lsp_validate", "sh", "jobs",
  "all", "batch", "Pipe", "s", "session", "ego", "s1", "verify", "tx", "data",
  "probe", "refactor", "git", "gh", "fs", "frames", "spill", "lib", "sessions", "intent",
  "graph", "code", "docs", "visual", "delta", "web", "survey", "store", "load", "tools", "reset",
  "path", "os", "url", "assert", "join", "resolve", "dirname", "basename", "extname", "relative",
  "homedir", "tmpdir", "createHash", "randomUUID", "readFileSync", "existsSync", "readdirSync", "statSync",
  "writeFileSync", "mkdirSync", "copyFileSync",
  "text", "shape", "sql", "YAML", "jsonc", "fc", "Decimal", "trace", "patch", "last", "$frame", "parseHTML", "html", "__jeito_import_meta",
]);

function stripStringsAndComments(code: string): string {
  return code
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\/\/[^\n]*/g, " ")
    .replace(/(["'`])(?:\\.|(?!\1)[^\\])*\1/g, " ");
}

function extractCodeIdentifiers(code: string): Set<string> {
  const stripped = stripStringsAndComments(code);
  const out = new Set<string>();
  const re = /\b([A-Za-z_$][A-Za-z0-9_$]*)\b/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(stripped)) !== null) {
    const name = m[1]!;
    if (!JS_RESERVED_WORDS.has(name) && !STANDARD_GLOBALS.has(name)) {
      out.add(name);
    }
  }
  return out;
}

function isBindingDeclaredInCode(code: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const declRe = new RegExp(`(?:^|[;\\n])\\s*(?:export\\s+)?(?:const|let|var|class|(?:async\\s+)?function\\*?)\\s+${escaped}\\b`);
  if (declRe.test(code)) return true;
  const assignRe = new RegExp(`(?:^|[;\\n])\\s*${escaped}\\s*=[^=]`);
  return assignRe.test(code);
}

/**
 * Extract identifier names freshly imported or declared at top level in `code` so
 * re-importing/re-declaring a symbol after a repo edit suppresses spurious `[stale: ...]` warnings.
 */
function extractFreshlyDeclaredOrImportedNames(code: string): Set<string> {
  return extractTopLevelBoundNamesAst(transpileCodemodeRawLiterals(code));
}

const AMBIENT_FS_RO_NAMES = new Set(["readFileSync", "existsSync", "readdirSync", "statSync"]);
const AMBIENT_FS_RW_NAMES = new Set(["readFileSync", "existsSync", "readdirSync", "statSync", "writeFileSync", "mkdirSync", "copyFileSync"]);
const AMBIENT_PATH_NAMES = new Set(["join", "resolve", "dirname", "basename", "extname", "relative"]);
const AMBIENT_OS_NAMES = new Set(["homedir", "tmpdir"]);
const AMBIENT_CRYPTO_NAMES = new Set(["createHash", "randomUUID"]);

function extractTopLevelConstLetNames(code: string): Set<string> {
  const out = new Set<string>();
  const cleaned = stripJsCommentsForDepScan(code);
  const directRe = /(?:^|[;\n])[ \t]*(?:export[ \t]+)?(?:const|let)[ \t]+([A-Za-z_$][A-Za-z0-9_$]*)\b/g;
  let m: RegExpExecArray | null;
  while ((m = directRe.exec(cleaned)) !== null) {
    if (m[1]) out.add(m[1]);
  }
  const objRe = /(?:^|[;\n])[ \t]*(?:export[ \t]+)?(?:const|let)[ \t]*\{([^}\r\n]+)\}[ \t]*=/g;
  while ((m = objRe.exec(cleaned)) !== null) {
    for (const part of m[1]!.split(",").map((s) => s.trim()).filter(Boolean)) {
      const noDefault = part.split("=")[0]!.trim().replace(/^\.\.\./, "");
      const colonParts = noDefault.split(":").map((s) => s.trim());
      const localName = colonParts.length >= 2 ? colonParts[1]! : colonParts[0]!;
      if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(localName)) out.add(localName);
    }
  }
  const arrRe = /(?:^|[;\n])[ \t]*(?:export[ \t]+)?(?:const|let)[ \t]*\[([^\]\r\n]+)\][ \t]*=/g;
  while ((m = arrRe.exec(cleaned)) !== null) {
    for (const part of m[1]!.split(",").map((s) => s.trim()).filter(Boolean)) {
      const localName = part.split("=")[0]!.trim().replace(/^\.\.\./, "");
      if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(localName)) out.add(localName);
    }
  }
  return out;
}

function extractRedundantAmbientImportLabels(code: string, allowFsWrite: boolean): string[] {
  void allowFsWrite;
  const cleaned = stripJsCommentsForDepScan(code);
  const importRe = /(?:^|[;\n])[ \t]*import[ \t]+([^;\n"']+?)[ \t]+from[ \t]+["'](node:)?(path|os|crypto)["']/g;
  const found: string[] = [];
  const seen = new Set<string>();
  let m: RegExpExecArray | null;
  while ((m = importRe.exec(cleaned)) !== null) {
    const clause = m[1]!.trim();
    if (/^type(?:\s+\{|\s+\*|\s+[A-Za-z_$])/.test(clause)) continue;
    const mod = m[3]!;
    const braceIdx = clause.indexOf("{");
    const hasDefaultOrNs = braceIdx !== 0;
    const namedExports: string[] = [];
    if (braceIdx >= 0) {
      const closeBrace = clause.indexOf("}", braceIdx);
      const inner = closeBrace >= 0 ? clause.slice(braceIdx + 1, closeBrace) : clause.slice(braceIdx + 1);
      for (const part of inner.split(",").map((s) => s.trim()).filter(Boolean)) {
        if (/^type\s+(?!as\b)/.test(part)) continue;
        const asM = /^([A-Za-z_$][\w$]*)\s+as\s+[A-Za-z_$][\w$]*$/.exec(part);
        if (asM?.[1]) namedExports.push(asM[1]);
        else if (/^[A-Za-z_$][\w$]*$/.test(part)) namedExports.push(part);
      }
    }
    let redundant = false;
    if (mod === "path") {
      redundant = hasDefaultOrNs || namedExports.some((n) => AMBIENT_PATH_NAMES.has(n));
    } else if (mod === "os") {
      redundant = hasDefaultOrNs || namedExports.some((n) => AMBIENT_OS_NAMES.has(n));
    } else if (mod === "crypto") {
      redundant = hasDefaultOrNs || namedExports.some((n) => AMBIENT_CRYPTO_NAMES.has(n));
    }
    if (redundant && !seen.has(mod)) {
      seen.add(mod);
      found.push(mod);
    }
  }
  return found;
}

function detectLiveHeapReuseHint(
  code: string,
  beforeLongStringsByKey: Map<string, string>,
  beforeLongStringValues: Map<string, string>,
  afterBindings: Map<string, unknown>,
  allowFsWrite: boolean,
): string | undefined {
  const dupNames: string[] = [];
  const seenDups = new Set<string>();
  if (beforeLongStringsByKey.size > 0) {
    const declared = extractTopLevelConstLetNames(code);
    for (const name of declared) {
      const val = afterBindings.get(name);
      if (typeof val !== "string" || val.length < 28) continue;
      if (beforeLongStringsByKey.get(name) === val) {
        if (!seenDups.has(name)) {
          seenDups.add(name);
          dupNames.push(name);
        }
      } else {
        const existingName = beforeLongStringValues.get(val);
        if (existingName && !seenDups.has(existingName)) {
          seenDups.add(existingName);
          dupNames.push(existingName);
        }
      }
    }
  }
  const redundantMods = extractRedundantAmbientImportLabels(code, allowFsWrite);
  if (dupNames.length === 0 && redundantMods.length === 0) return undefined;
  const parts: string[] = [];
  if (dupNames.length > 0) {
    const shown = dupNames.slice(0, 3).join(", ");
    const extra = dupNames.length > 3 ? ` +${dupNames.length - 3}` : "";
    parts.push(`${shown}${extra} already live on heap`);
  }
  if (redundantMods.length > 0) {
    parts.push(`${redundantMods.join("/")} preloaded`);
  }
  return `[reuse: ${parts.join("; ")} — reuse bindings directly without re-declaring]`;
}

function classifyHeapValue(val: unknown): { kind: HeapBindingRecord["kind"]; summary: string } {
  if (typeof val === "function") {
    const dualArr = (val as any)[DUAL_ARRAY_TARGET_SYM];
    if (Array.isArray(dualArr)) {
      return { kind: "data", summary: `Array[${dualArr.length}]` };
    }
    const dualBox = (val as any)[DUAL_VALUE_TARGET_SYM];
    if (dualBox && typeof dualBox === "object" && "value" in dualBox) {
      return classifyHeapValue((dualBox as { value: unknown }).value);
    }
    const src = Function.prototype.toString.call(val);
    if (/^\s*class\b/.test(src)) {
      return { kind: "class", summary: "class" };
    }
    const paramMatch = /\(([^)]*)\)/.exec(src);
    const params = paramMatch ? paramMatch[1]!.replace(/\s+/g, " ").trim().slice(0, 40) : "";
    return { kind: "fn", summary: `(${params})` };
  }
  if (Array.isArray(val)) {
    return { kind: "data", summary: `Array[${val.length}]` };
  }
  if (val && typeof val === "object") {
    try {
      const ctor = (val as any).constructor?.name;
      if (ctor && ctor !== "Object" && ctor !== "Array") {
        if (isMap(val)) return { kind: "data", summary: `Map(${(val as Map<unknown, unknown>).size})` };
        if (isSet(val)) return { kind: "data", summary: `Set(${(val as Set<unknown>).size})` };
        return { kind: "handle", summary: String(ctor) };
      }
      return { kind: "data", summary: `Object{${Object.keys(val as Record<string, unknown>).length}}` };
    } catch {
      return { kind: "handle", summary: "NativeHandle" };
    }
  }
  if (typeof val === "string") {
    const bytes = Buffer.byteLength(val, "utf8");
    return { kind: "data", summary: bytes >= 1024 ? `${(bytes / 1024).toFixed(1)}KB` : `${bytes}B` };
  }
  return { kind: "data", summary: typeof val };
}

function extractPortableExportedFunctions(
  code: string,
  liveBindingNames: Set<string>,
  internalKeys: Set<string>,
): Array<{ name: string; source: string; portable: boolean }> {
  const results: Array<{ name: string; source: string; portable: boolean }> = [];
  const re = /(?:^|\n)[ \t]*(export\s+(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(([^)]*)\)[^{]*\{)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) {
    const name = m[2]!;
    const rawParams = m[3] ?? "";
    const startIdx = m.index + (code[m.index] === "\n" ? 1 : 0);
    const openBraceIdx = code.indexOf("{", startIdx + m[1]!.length - 1);
    if (openBraceIdx < 0) continue;
    let depth = 0;
    let endIdx = -1;
    let quote: string | null = null;
    for (let i = openBraceIdx; i < code.length; i++) {
      const ch = code[i]!;
      if (quote) {
        if (ch === "\\") { i++; continue; }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === "`") { quote = ch; continue; }
      if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) { endIdx = i + 1; break; }
      }
    }
    if (endIdx < 0) continue;
    const fnSource = code.slice(startIdx, endIdx);
    const body = code.slice(openBraceIdx + 1, endIdx - 1);
    const paramNames = new Set<string>([name]);
    for (const p of rawParams.split(",")) {
      const cleaned = p.replace(/=.*$/, "").replace(/:.*$/, "").replace(/^\.\.\./, "").trim();
      const idMatch = /([A-Za-z_$][A-Za-z0-9_$]*)/.exec(cleaned);
      if (idMatch) paramNames.add(idMatch[1]!);
    }
    const localDecls = new Set<string>();
    const localRe = /\b(?:const|let|var|function|class)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g;
    let lm: RegExpExecArray | null;
    while ((lm = localRe.exec(body)) !== null) localDecls.add(lm[1]!);

    const referenced = extractCodeIdentifiers(body);
    let portable = true;
    for (const id of referenced) {
      if (paramNames.has(id) || localDecls.has(id) || internalKeys.has(id)) continue;
      // If body closes over any live non-global REPL lexical binding, it is pinned (not portable).
      if (liveBindingNames.has(id)) {
        portable = false;
        break;
      }
    }
    results.push({ name, source: fnSource, portable });
  }
  return results;
}
