import { readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { referenceTokenCount } from "./harness-result.ts";
import { clearSessionSeenLedger } from "./session-seen-ledger.ts";

const lastObservedHeadByRoot = new Map<string, string>();
const SHA_RE = /^[0-9a-f]{40}$/i;

function readTrim(path: string): string | undefined {
  try { return readFileSync(path, "utf8").trim(); } catch { return undefined; }
}

function resolveGitDir(root: string): string | undefined {
  const dotGit = join(root, ".git");
  const head = readTrim(join(dotGit, "HEAD"));
  if (head !== undefined) return dotGit;
  const pointer = readTrim(dotGit);
  if (!pointer?.startsWith("gitdir:")) return undefined;
  const target = pointer.slice(7).trim();
  return isAbsolute(target) ? target : resolve(root, target);
}

function resolveRefInPackedRefs(gitDir: string, ref: string): string | undefined {
  const packed = readTrim(join(gitDir, "packed-refs"));
  if (!packed) return undefined;
  for (const line of packed.split(/\r?\n/)) {
    if (!line || line.startsWith("#") || line.startsWith("^")) continue;
    const space = line.indexOf(" ");
    if (space === 40 && line.slice(41).trim() === ref) return line.slice(0, 40);
  }
  return undefined;
}

export function resolveGitHeadSha(root: string): string | undefined {
  const gitDir = resolveGitDir(root);
  if (!gitDir) return undefined;
  const head = readTrim(join(gitDir, "HEAD"));
  if (!head) return undefined;
  if (SHA_RE.test(head)) return head.toLowerCase();
  if (!head.startsWith("ref:")) return undefined;
  const ref = head.slice(4).trim();
  const commondir = readTrim(join(gitDir, "commondir"));
  const commonDir = commondir ? (isAbsolute(commondir) ? commondir : resolve(gitDir, commondir)) : gitDir;
  const sha = readTrim(join(gitDir, ref)) ?? readTrim(join(commonDir, ref)) ?? resolveRefInPackedRefs(commonDir, ref);
  return sha && SHA_RE.test(sha) ? sha.toLowerCase() : undefined;
}
function canonicalRoot(root: string): string {
  try { return realpathSync(root); } catch { return resolve(root); }
}

export function checkGitHeadShift(root: string): string | undefined {
  const key = canonicalRoot(root);
  const sha = resolveGitHeadSha(key);
  if (!sha) return undefined;
  const prev = lastObservedHeadByRoot.get(key);
  lastObservedHeadByRoot.set(key, sha);
  if (!prev || prev === sha) return undefined;
  clearSessionSeenLedger();
  return `[git-shift: HEAD moved ${prev.slice(0, 8)} → ${sha.slice(0, 8)}; re-verify earlier file/test assumptions]`;
}

export function resetGitHeadGuard(root?: string): void {
  if (root) lastObservedHeadByRoot.delete(canonicalRoot(root));
  else lastObservedHeadByRoot.clear();
}

export function attachGitHeadShiftNotice<T extends { content?: Array<{ type: string; text?: string }>; details?: any }>(
  result: T,
  root: string,
  maxTokens?: number,
): T {
  if (result?.details?.raw === true) return result;
  const notice = checkGitHeadShift(root);
  if (!notice) return result;
  const content = Array.isArray(result?.content) ? result.content : [];
  if (content[0]?.type === "text" && typeof content[0].text === "string") {
    const nextText = `${content[0].text}\n${notice}`;
    if (maxTokens !== undefined && referenceTokenCount(nextText) > maxTokens) return result;
    return { ...result, content: [{ ...content[0], text: nextText }, ...content.slice(1)] };
  }
  return result;
}
