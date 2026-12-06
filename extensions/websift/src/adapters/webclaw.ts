// ADR-002.005: webclaw is the universal local text extractor. URL-shape dispatch keeps the
// native download/intelligence class (github/youtube/pdf) on its handlers, routes the 8
// proven verticals to typed JSON, and sends everything else through the local binary with
// -f llm. JS-needs DB consult is DB-first; rule v2 detection on webclaw output and
// bot-class failures write the DB and throw so routing escalates to tavily. A missing
// binary is policy (no fallback — tavily cannot help an environment problem).
import { ProviderError, classifyHttpFailure, mapFetchFailure } from "../failures.ts";
import type { Adapter, FetchedContent, FetchIntent, OpContext } from "../types.ts";
import { extractGitHub, parseGitHubUrl, parseRawGitHubUrl } from "../fetch-handlers/github.ts";
import { extractYouTube, parseYouTubeUrl } from "../fetch-handlers/youtube.ts";
import { extractPdf, isPDF } from "../fetch-handlers/pdf.ts";
import {
  formatStructuredContent,
  isStructuredEndpointUrl,
  structuredKindFromContentType,
  structuredKindFromUrl,
  type StructuredKind,
} from "../fetch-handlers/structured.ts";
import { parseHTML } from "linkedom";
import TurndownService from "turndown";
import { cacheRoot, MAX_HTML_SIDECAR_BYTES } from "../fetch-cache.ts";
import { bodyMetrics, isRawTextUrl, isWebclawSpawnMocked, parseLlmOutput, runWebclaw, verticalForUrl } from "../webclaw-spawn.ts";
import { clearJsNeed, hasJsNeed, jsNeedsRule, recordJsNeed } from "../js-needs.ts";
import { assertAllowedDestination, fetchWithDestinationPolicy, type DestinationFetch, type DestinationPolicy } from "../destination-policy.ts";

export interface WebclawAdapterOptions { timeoutMs?: number; responseBytes?: number; destinationPolicy?: DestinationPolicy; fetchImpl?: DestinationFetch }

const DEFAULT_RESPONSE_BYTES = 50 * 1024 * 1024;
const HTML_SIDECAR_TIMEOUT_MS = 8_000;
const HTML_SIDECAR_POST_WEBCLAW_GRACE_MS = 1_500;

type DirectProbeOutcome =
  | { kind: "content"; value: FetchedContent }
  | { kind: "html"; rawHtml: string };

export function createWebclawAdapter(options: WebclawAdapterOptions = {}): Adapter {
  const timeoutMs = options.timeoutMs ?? 30_000;
  return {
    capability: {
      id: "webclaw", operations: ["fetch"], credentials: [], strengths: ["page"], modes: ["page"],
      returns: ["content"], timeoutMs, concurrency: 5, fallbackEligible: true,
      provenance: "docs/adr/0002-internal-architecture/0005-webclaw-extraction-redesign.md",
    },
    async fetch(intent: FetchIntent, ctx: OpContext): Promise<FetchedContent[]> {
      const urls = intent.urls ?? (intent.url ? [intent.url] : []);
      try {
        return await Promise.all(urls.map((url) => fetchOne(url, ctx, options)));
      } catch (error) {
        throw mapFetchFailure(error, ctx.signal);
      }
    },
  };
}

async function fetchOne(url: string, ctx: OpContext, options: WebclawAdapterOptions): Promise<FetchedContent> {
  const root = ctx.root ?? cacheRoot(process.cwd());
  if (ctx.signal?.aborted) throw new ProviderError("aborted", "Fetch aborted by the caller");
  const policy = options.destinationPolicy ?? { allowPrivateHosts: [] };
  const destination = await assertAllowedDestination(url, policy);
  if (destination.privateAllowed) return fetchConfiguredLocal(url, ctx, options, policy);
  if (hasJsNeed(url, root)) throw new ProviderError("unavailable", `js-needs DB routes ${new URL(url).host} to the JS-rendering lane`);

  // Native download/intelligence shapes stay on their handlers.
  if (parseGitHubUrl(url)) {
    try {
      const result = await extractGitHub(url, { timeoutMs: ctx.timeoutMs, signal: ctx.signal });
      if (result) return result;
    } catch (error) {
      if (error instanceof ProviderError && ["aborted", "policy", "invalid_input"].includes(error.failureClass)) throw error;
      // A clone/API failure falls through to webclaw, mirroring the old dispatch contract.
    }
  }
  if (parseYouTubeUrl(url)) return extractYouTube(url, { timeoutMs: ctx.timeoutMs, signal: ctx.signal });
  if (isPDF(url)) return fetchPdf(url, ctx, options);
  const structuredEndpoint = isStructuredEndpointUrl(url);
  let capturedRawHtml: string | undefined;
  if (structuredEndpoint.candidate) {
    const structuredResult = await fetchStructuredData(url, ctx, options, policy, structuredEndpoint);
    if (structuredResult?.kind === "content") return structuredResult.value;
    if (structuredResult?.kind === "html") capturedRawHtml = structuredResult.rawHtml;
  }
  if (isRawTextUrl(url)) {
    const rawResult = await fetchRawText(url, ctx, options, policy);
    if (rawResult?.kind === "content") return rawResult.value;
    if (rawResult?.kind === "html") capturedRawHtml ??= rawResult.rawHtml;
  }
  const vertical = verticalForUrl(url);
  if (vertical) {
    const verticalResult = await runWebclaw(["vertical", vertical, url], { timeoutMs: ctx.timeoutMs, signal: ctx.signal, destination: { url, policy } });
    if (verticalResult.ok && verticalResult.stdout.trim()) {
      return { url, title: verticalTitle(url, verticalResult.stdout), content: verticalResult.stdout, contentType: "application/json" };
    }
    // Vertical failure falls through to the generic lane — one attempt total, no double cost.
  }

  const shouldFetchHtmlSidecar = !capturedRawHtml && (options.fetchImpl !== undefined || !isWebclawSpawnMocked());
  const sidecarController = shouldFetchHtmlSidecar ? new AbortController() : undefined;
  const sidecarPromise = sidecarController
    ? fetchRawHtmlSidecar(url, ctx, options, policy, sidecarController.signal)
    : undefined;

  let result;
  try {
    result = await runWebclaw([url, "-f", "llm", "-t", String(Math.max(1, Math.ceil(ctx.timeoutMs / 1000)))], { timeoutMs: ctx.timeoutMs, signal: ctx.signal, destination: { url, policy } });
  } catch (error) {
    sidecarController?.abort();
    void sidecarPromise?.catch(() => undefined);
    throw error;
  }
  if (!result.ok) {
    sidecarController?.abort();
    void sidecarPromise?.catch(() => undefined);
    if (ctx.signal?.aborted) throw new ProviderError("aborted", "Fetch aborted by the caller");
    const failure = mapSpawnFailure(result);
    if (failure.failureClass === "unavailable") recordJsNeed(url, { chars: 0, tokens: 0, headings: 0, links: 0, fences: 0, tables: 0, textChars: 0 }, root);
    throw failure;
  }
  const { header, body } = parseLlmOutput(result.stdout);
  let effectiveUrl: string;
  try {
    effectiveUrl = header.url
      ? (await assertAllowedDestination(header.url, policy, undefined, { isRedirectFromPublic: !destination.privateAllowed })).url.href
      : url;
  } catch (error) {
    sidecarController?.abort();
    void sidecarPromise?.catch(() => undefined);
    throw error;
  }
  const metrics = bodyMetrics(body);
  if (metrics.textChars === 0) {
    sidecarController?.abort();
    void sidecarPromise?.catch(() => undefined);
    recordJsNeed(url, metrics, root);
    throw new ProviderError("empty", `webclaw returned no content for ${url}`);
  }
  if (jsNeedsRule(metrics)) {
    sidecarController?.abort();
    void sidecarPromise?.catch(() => undefined);
    recordJsNeed(url, metrics, root);
    throw new ProviderError("unavailable", `webclaw returned a thin shell for ${url}; JS rendering required`);
  }
  // Self-heal: a rich webclaw success invalidates any (stale) record for this prefix.
  clearJsNeed(url, root);
  const rawHtml = capturedRawHtml ?? (sidecarPromise && sidecarController
    ? await awaitSidecarWithGrace(sidecarPromise, sidecarController, HTML_SIDECAR_POST_WEBCLAW_GRACE_MS)
    : undefined);
  return {
    url: effectiveUrl,
    title: header.title ?? effectiveUrl,
    content: body,
    contentType: "text/markdown",
    ...(rawHtml ? { rawHtml } : {}),
    webclaw: {
      ...(header.description ? { description: header.description } : {}),
      ...(header.author ? { author: header.author } : {}),
      ...(header.language ? { language: header.language } : {}),
      ...(header.wordCount !== undefined && Number.isFinite(header.wordCount) ? { wordCount: header.wordCount } : {}),
    },
  };
}

async function directBytes(
  url: string,
  ctx: OpContext,
  options: WebclawAdapterOptions,
  policy: DestinationPolicy,
  headers?: Record<string, string>,
): Promise<{ bytes: Uint8Array; contentType: string; effectiveUrl: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ctx.timeoutMs);
  timer.unref?.();
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, controller.signal]) : controller.signal;
  try {
    const { response, effectiveUrl } = await fetchWithDestinationPolicy(url, {
      signal,
      headers: {
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/122 Safari/537.36",
        ...headers,
      },
    }, policy, options.fetchImpl);
    if (!response.ok) {
      const errorBody = await response.text().catch(() => "");
      throw classifyHttpFailure(response.status, response.headers.get("retry-after"), errorBody);
    }
    const maxBytes = options.responseBytes ?? DEFAULT_RESPONSE_BYTES;
    const declaredLength = Number(response.headers.get("content-length"));
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      try { await response.body?.cancel(); } catch { /* ignore */ }
      throw new ProviderError("unavailable", "Content exceeds the responseBytes cap");
    }
    let bytes: Uint8Array;
    if (response.body && typeof response.body.getReader === "function") {
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let totalBytes = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            try { await reader.cancel(); } catch { /* ignore */ }
            throw new ProviderError("unavailable", "Content exceeds the responseBytes cap");
          }
          chunks.push(value);
        }
      } finally {
        try { reader.releaseLock(); } catch { /* ignore */ }
      }
      bytes = new Uint8Array(totalBytes);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
    } else {
      bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength > maxBytes) throw new ProviderError("unavailable", "Content exceeds the responseBytes cap");
    }
    return { bytes, contentType: response.headers.get("content-type")?.toLowerCase() ?? "", effectiveUrl };
  } catch (error) {
    throw mapFetchFailure(error, ctx.signal);
  } finally {
    clearTimeout(timer);
  }
}

async function fetchPdf(url: string, ctx: OpContext, options: WebclawAdapterOptions): Promise<FetchedContent> {
  const policy = options.destinationPolicy ?? { allowPrivateHosts: [] };
  const fetched = await directBytes(url, ctx, options, policy);
  return extractPdf(fetched.bytes, fetched.effectiveUrl);
}

function isHtmlContentType(contentType: string): boolean {
  return /\b(?:text\/html|application\/xhtml\+xml)\b/i.test(contentType);
}

function boundedRawHtml(html: string): string | undefined {
  if (!html.trim()) return undefined;
  return Buffer.byteLength(html, "utf8") <= MAX_HTML_SIDECAR_BYTES ? html : undefined;
}

function htmlToMarkdown(html: string): { title?: string; markdown: string } {
  try {
    const { document } = parseHTML(html);
    const title = document.querySelector("title")?.textContent?.replace(/\s+/g, " ").trim()
      || document.querySelector('meta[property="og:title"]')?.getAttribute("content")?.replace(/\s+/g, " ").trim()
      || undefined;
    for (const el of document.querySelectorAll("script, style, noscript, template")) el.remove();
    const root = document.documentElement?.tagName === "HTML" ? (document.body ?? document.documentElement) : document.documentElement;
    const sourceHtml = root?.innerHTML ?? "";
    if (!sourceHtml.trim()) return { title, markdown: "" };
    const td = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" });
    return { title, markdown: td.turndown(sourceHtml).trim() };
  } catch {
    return { markdown: "" };
  }
}

async function fetchRawHtmlSidecar(
  url: string,
  ctx: OpContext,
  options: WebclawAdapterOptions,
  policy: DestinationPolicy,
  sidecarSignal: AbortSignal,
): Promise<string | undefined> {
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), Math.min(ctx.timeoutMs, HTML_SIDECAR_TIMEOUT_MS));
  timer.unref?.();
  const signals = [timeout.signal, sidecarSignal, ...(ctx.signal ? [ctx.signal] : [])];
  const signal = AbortSignal.any(signals);
  try {
    const { response } = await fetchWithDestinationPolicy(url, {
      signal,
      headers: {
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/122 Safari/537.36",
        Accept: "text/html, application/xhtml+xml;q=0.9, */*;q=0.1",
      },
    }, policy, options.fetchImpl);
    if (!response.ok) {
      try { await response.body?.cancel(); } catch { /* ignore */ }
      return undefined;
    }
    const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
    if (!isHtmlContentType(contentType)) {
      try { await response.body?.cancel(); } catch { /* ignore */ }
      return undefined;
    }
    const declaredLength = Number(response.headers.get("content-length"));
    if (Number.isFinite(declaredLength) && declaredLength > MAX_HTML_SIDECAR_BYTES) {
      try { await response.body?.cancel(); } catch { /* ignore */ }
      return undefined;
    }
    let bytes: Uint8Array;
    if (response.body && typeof response.body.getReader === "function") {
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let totalBytes = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          totalBytes += value.byteLength;
          if (totalBytes > MAX_HTML_SIDECAR_BYTES) {
            try { await reader.cancel(); } catch { /* ignore */ }
            return undefined;
          }
          chunks.push(value);
        }
      } finally {
        try { reader.releaseLock(); } catch { /* ignore */ }
      }
      if (totalBytes === 0) return undefined;
      bytes = new Uint8Array(totalBytes);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
    } else {
      bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength === 0 || bytes.byteLength > MAX_HTML_SIDECAR_BYTES) return undefined;
    }
    return new TextDecoder().decode(bytes);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

async function awaitSidecarWithGrace(
  promise: Promise<string | undefined>,
  controller: AbortController,
  graceMs: number,
): Promise<string | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.catch(() => undefined),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve(undefined);
        }, graceMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function isBinaryMediaContentType(contentType: string): boolean {
  return /\b(?:image\/|audio\/|video\/|application\/zip|application\/gzip|application\/x-tar)\b/i.test(contentType);
}

function rawTextTitle(url: string, effectiveUrl: string): string {
  const gh = parseRawGitHubUrl(url) ?? parseRawGitHubUrl(effectiveUrl);
  if (gh?.repo) return `${gh.owner}/${gh.repo} - ${gh.path}`;
  if (gh) return `${gh.owner}/${gh.path}`;
  return effectiveUrl;
}

function structuredTitle(url: string, effectiveUrl: string, parsed?: unknown): string {
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const record = parsed as Record<string, unknown>;
    const info = record.info && typeof record.info === "object" && !Array.isArray(record.info)
      ? (record.info as Record<string, unknown>)
      : undefined;
    const infoTitle = typeof info?.title === "string" && info.title.trim()
      ? (typeof info.version === "string" && info.version.trim() ? `${info.title.trim()} (${info.version.trim()})` : info.title.trim())
      : undefined;
    if (infoTitle) return infoTitle;
    for (const key of ["title", "name", "full_name"]) {
      if (typeof record[key] === "string" && (record[key] as string).trim()) return (record[key] as string).trim();
    }
  }
  return rawTextTitle(url, effectiveUrl);
}

async function fetchStructuredData(
  url: string,
  ctx: OpContext,
  options: WebclawAdapterOptions,
  policy: DestinationPolicy,
  hint: { explicit: boolean; expectedKind?: StructuredKind },
): Promise<DirectProbeOutcome | null> {
  let fetched: { bytes: Uint8Array; contentType: string; effectiveUrl: string };
  try {
    fetched = await directBytes(url, ctx, options, policy, {
      Accept: "application/json, application/yaml, text/yaml, text/plain;q=0.9, */*;q=0.5",
    });
  } catch (error) {
    if (error instanceof ProviderError && ["aborted", "policy", "invalid_input"].includes(error.failureClass)) throw error;
    if (!hint.explicit) return null;
    throw error;
  }
  if (isPDF(fetched.effectiveUrl) || fetched.contentType.includes("application/pdf")) {
    return { kind: "content", value: await extractPdf(fetched.bytes, fetched.effectiveUrl) };
  }
  // If an API or .json/.yaml URL actually returned an HTML page, retain its raw HTML for the sidecar and fall through to webclaw.
  if (isHtmlContentType(fetched.contentType)) {
    const rawHtml = boundedRawHtml(new TextDecoder().decode(fetched.bytes));
    return rawHtml ? { kind: "html", rawHtml } : null;
  }
  if (fetched.contentType && isBinaryMediaContentType(fetched.contentType)) {
    throw new ProviderError("policy", `Structured URL returned unsupported binary content type: ${fetched.contentType}`);
  }
  const kind = structuredKindFromContentType(fetched.contentType)
    ?? hint.expectedKind
    ?? structuredKindFromUrl(fetched.effectiveUrl);
  if (!kind) return null;
  const decoded = new TextDecoder().decode(fetched.bytes);
  const formatted = formatStructuredContent(decoded, kind);
  return {
    kind: "content",
    value: {
      url: fetched.effectiveUrl,
      title: structuredTitle(url, fetched.effectiveUrl, formatted.parsed),
      content: formatted.content,
      contentType: formatted.contentType,
    },
  };
}

async function fetchRawText(url: string, ctx: OpContext, options: WebclawAdapterOptions, policy: DestinationPolicy): Promise<DirectProbeOutcome | null> {
  const fetched = await directBytes(url, ctx, options, policy);
  if (isPDF(fetched.effectiveUrl) || fetched.contentType.includes("application/pdf")) {
    return { kind: "content", value: await extractPdf(fetched.bytes, fetched.effectiveUrl) };
  }
  // If a raw-extension URL actually returned an HTML viewer page, retain its raw HTML for the sidecar and fall through to webclaw.
  if (isHtmlContentType(fetched.contentType)) {
    const rawHtml = boundedRawHtml(new TextDecoder().decode(fetched.bytes));
    return rawHtml ? { kind: "html", rawHtml } : null;
  }
  if (fetched.contentType && isBinaryMediaContentType(fetched.contentType)) {
    throw new ProviderError("policy", `Raw text URL returned unsupported binary content type: ${fetched.contentType}`);
  }
  const decoded = new TextDecoder().decode(fetched.bytes);
  const structuredKind = structuredKindFromContentType(fetched.contentType) ?? structuredKindFromUrl(fetched.effectiveUrl) ?? structuredKindFromUrl(url);
  if (structuredKind) {
    const formatted = formatStructuredContent(decoded, structuredKind);
    return {
      kind: "content",
      value: {
        url: fetched.effectiveUrl,
        title: structuredTitle(url, fetched.effectiveUrl, formatted.parsed),
        content: formatted.content,
        contentType: formatted.contentType,
      },
    };
  }
  const contentType = fetched.contentType || "text/plain";
  return { kind: "content", value: { url: fetched.effectiveUrl, title: rawTextTitle(url, fetched.effectiveUrl), content: decoded, contentType } };
}

async function fetchConfiguredLocal(url: string, ctx: OpContext, options: WebclawAdapterOptions, policy: DestinationPolicy): Promise<FetchedContent> {
  const fetched = await directBytes(url, ctx, options, policy);
  if (isPDF(fetched.effectiveUrl) || fetched.contentType.includes("application/pdf")) return extractPdf(fetched.bytes, fetched.effectiveUrl);
  if (fetched.contentType && !/(?:text\/|json|yaml|xml|javascript)/.test(fetched.contentType)) throw new ProviderError("policy", `Configured local destination returned unsupported content type: ${fetched.contentType}`);
  const decoded = new TextDecoder().decode(fetched.bytes);
  const structuredKind = structuredKindFromContentType(fetched.contentType) ?? structuredKindFromUrl(fetched.effectiveUrl);
  if (structuredKind) {
    const formatted = formatStructuredContent(decoded, structuredKind);
    return { url: fetched.effectiveUrl, title: structuredTitle(url, fetched.effectiveUrl, formatted.parsed), content: formatted.content, contentType: formatted.contentType };
  }
  if (isHtmlContentType(fetched.contentType)) {
    const converted = htmlToMarkdown(decoded);
    const title = converted.title
      || /<title[^>]*>([^<]+)<\/title>/i.exec(decoded)?.[1]?.replace(/\s+/g, " ").trim()
      || fetched.effectiveUrl;
    const rawHtml = boundedRawHtml(decoded);
    return {
      url: fetched.effectiveUrl,
      title,
      content: converted.markdown || decoded,
      contentType: converted.markdown ? "text/markdown" : (fetched.contentType || "text/html"),
      ...(rawHtml ? { rawHtml } : {}),
    };
  }
  const title = /<title[^>]*>([^<]+)<\/title>/i.exec(decoded)?.[1]?.replace(/\s+/g, " ").trim() || fetched.effectiveUrl;
  return { url: fetched.effectiveUrl, title, content: decoded, contentType: fetched.contentType || "text/plain" };
}

export function mapSpawnFailure(result: { stderr: string; code?: number | string }): ProviderError {
  const message = result.stderr.slice(0, 300) || `webclaw exited ${String(result.code)}`;
  if (result.code === "UNSUPPORTED_PLATFORM") return new ProviderError("policy", message);
  if (result.code === "ABORT_ERR") return new ProviderError("aborted", "webclaw request aborted");
  if (result.code === "ETIMEDOUT") return new ProviderError("timeout", "webclaw request timed out");
  if (result.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return new ProviderError("policy", message);
  if (result.code === "ENOENT")
    return new ProviderError(
      "policy",
      "webclaw binary not found on PATH. Install with `brew install 0xmassi/webclaw/webclaw` (macOS) or the Linux/Windows path in https://github.com/0xMassi/webclaw#install",
      undefined,
      "webclaw is not installed (or not on PATH). macOS: `brew install 0xmassi/webclaw/webclaw`; Linux/Windows: https://github.com/0xMassi/webclaw#install — then retry this same call.",
    );
  if (/bot protection/i.test(message)) return new ProviderError("unavailable", `webclaw reported bot protection: ${message}`);
  if (/not found|404|410/i.test(message)) return new ProviderError("not_found", `webclaw: ${message}`);
  if (/failed to resolve host|dns|ETIMEDOUT|timed out/i.test(message)) return new ProviderError("timeout", `webclaw: ${message}`);
  return new ProviderError("network", `webclaw failed: ${message}`);
}

function verticalTitle(url: string, json: string): string {
  try {
    const parsed = JSON.parse(json) as Record<string, unknown>;
    for (const key of ["name", "full_name", "title", "id"]) {
      const value = parsed?.[key];
      if (typeof value === "string" && value) return value;
    }
  } catch { /* malformed vertical JSON keeps the URL title */ }
  return url;
}
