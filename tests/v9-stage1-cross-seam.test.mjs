// Stage-1 Cross-Seam Contract Proof:
// 1. Chunked HTTP stream > 8 MiB without Content-Length cancels immediately in fetchRawHtmlSidecar.
// 2. Live web_fetch -> FrameStore -> V8 last.web_fetch.$("table").table() / .jsonLd() + read("fixture.html").$("h1").text() + ambient parseHTML.
// 3. Symbolic ?rev=HEAD invalidates cleanly immediately after a new git commit (external + in-cell sh).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createWebclawAdapter } from "../extensions/websift/src/adapters/webclaw.ts";
import { __setDestinationLookupForTest } from "../extensions/websift/src/destination-policy.ts";
import { MAX_HTML_SIDECAR_BYTES } from "../extensions/websift/src/fetch-cache.ts";
import { AdapterRegistry } from "../extensions/websift/src/registry.ts";
import { registerWebFetch } from "../extensions/websift/src/tools/web-fetch.ts";
import { __setWebclawSpawnForTest, __setWebclawVersionForTest } from "../extensions/websift/src/webclaw-spawn.ts";
import { getCodemodeBridge, registerShellBridgeOps } from "../extensions/shell/codemode-adapter.ts";
import { getEvidenceStore } from "../extensions/shell/codemode-evidence.ts";
import { createV8ReplHostToolHandler } from "../extensions/shell/codemode-v8-host.ts";
import shellExtension from "../extensions/shell/index.ts";
import { V8ReplClient } from "../extensions/shell/v8-repl-client.ts";

const PRICING_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Stage1 Cross-Seam Pricing</title>
  <script type="application/ld+json">
    {
      "@context": "https://schema.org",
      "@type": "Product",
      "name": "Jeito Engine",
      "offers": { "@type": "Offer", "price": "49", "priceCurrency": "USD" }
    }
  </script>
</head>
<body>
  <main>
    <h1>Stage1 Cross-Seam Pricing</h1>
    <table id="plans">
      <caption>Plans</caption>
      <thead>
        <tr>
          <th rowspan="2">Tier</th>
          <th colspan="2">Price</th>
        </tr>
        <tr>
          <th>Monthly</th>
          <th>Annual</th>
        </tr>
      </thead>
      <tbody>
        <tr><td>Starter</td><td>$0</td><td>$0</td></tr>
        <tr><td>Pro</td><td>$49</td><td>$490</td></tr>
      </tbody>
    </table>
  </main>
</body>
</html>`;

const BLOG_HTML = `<!doctype html>
<html lang="en">
<head><title>Release Notes</title></head>
<body><h1>Release v9</h1><p>Lossless DOM seam.</p></body>
</html>`;

function initGitRepo(dir) {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "stage1@jeito.dev"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Jeito Stage1"], { cwd: dir });
}

function gitCommitAll(dir, msg) {
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", msg], { cwd: dir });
}

test("Cross-Seam #1: Chunked HTTP stream > 8 MiB without Content-Length cancels immediately in fetchRawHtmlSidecar while < 8 MiB chunked HTML succeeds", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "jeito-s1-chunked-"));
  __setDestinationLookupForTest(async () => [{ address: "93.184.216.34", family: 4 }]);
  __setWebclawVersionForTest(async () => "webclaw 0.7.5");
  __setWebclawSpawnForTest(async (args) => ({
    ok: true,
    ms: 10,
    stdout: `> URL: ${args[0]}\n> Title: Stream Test\n\n# Stream Test\n\n${"Rich markdown body paragraph. ".repeat(20)}`,
    stderr: "",
  }));

  t.after(() => {
    __setDestinationLookupForTest(undefined);
    __setWebclawVersionForTest(undefined);
    __setWebclawSpawnForTest(undefined);
    rmSync(cwd, { recursive: true, force: true });
  });

  const CHUNK_SIZE = 512 * 1024; // 512 KiB
  const TOTAL_CHUNKS = 64; // 32 MiB total if uncancelled
  const chunkPayload = new Uint8Array(CHUNK_SIZE);
  chunkPayload.fill(97); // 'a'

  let oversizedChunksPulled = 0;
  let oversizedBytesEmitted = 0;
  let oversizedCancelled = false;

  const fetchImpl = async (input) => {
    const href = String(input);
    if (href.includes("/oversized-chunked")) {
      const stream = new ReadableStream({
        pull(controller) {
          if (oversizedChunksPulled === 0) {
            const head = new TextEncoder().encode("<!doctype html><html><body>");
            oversizedChunksPulled++;
            oversizedBytesEmitted += head.byteLength;
            controller.enqueue(head);
            return;
          }
          if (oversizedChunksPulled >= TOTAL_CHUNKS) {
            controller.close();
            return;
          }
          oversizedChunksPulled++;
          oversizedBytesEmitted += chunkPayload.byteLength;
          controller.enqueue(chunkPayload);
        },
        cancel() {
          oversizedCancelled = true;
        },
      });
      // Deliberately omit Content-Length to exercise chunked transfer encoding cap.
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
    if (href.includes("/small-chunked")) {
      const encoder = new TextEncoder();
      const parts = [
        encoder.encode("<!doctype html><html><head><title>Chunked OK</title></head><body>"),
        encoder.encode("<h1>Small Chunked HTML</h1>"),
        encoder.encode("</body></html>"),
      ];
      let idx = 0;
      const stream = new ReadableStream({
        pull(controller) {
          if (idx < parts.length) controller.enqueue(parts[idx++]);
          else controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
    return new Response("not found", { status: 404 });
  };

  const tools = [];
  registerWebFetch(
    { registerTool(tool) { tools.push(tool); }, appendEntry() {}, on() {} },
    new AdapterRegistry([createWebclawAdapter({ fetchImpl })]),
  );
  const webFetch = tools[0];

  const oversizedRes = await webFetch.execute("chunked-big", { urls: "https://example.com/oversized-chunked" }, undefined, undefined, { cwd });
  assert.equal(oversizedRes.isError, undefined, "oversized sidecar must never break Markdown web_fetch");
  assert.equal(oversizedRes.structuredContent.pages[0].htmlCachePath, undefined, "oversized chunked HTML must not be persisted");
  assert.equal(oversizedCancelled, true, "stream reader must be cancelled immediately once > MAX_HTML_SIDECAR_BYTES");
  assert.ok(
    oversizedBytesEmitted <= MAX_HTML_SIDECAR_BYTES + CHUNK_SIZE * 2,
    `expected early stream abort right after 8 MiB cap, got ${oversizedBytesEmitted} bytes (${oversizedChunksPulled} chunks)`,
  );
  assert.ok(oversizedChunksPulled < TOTAL_CHUNKS / 2, `expected stream to abort well before full 32 MiB (${oversizedChunksPulled}/${TOTAL_CHUNKS} chunks)`);

  const smallRes = await webFetch.execute("chunked-small", { urls: "https://example.com/small-chunked" }, undefined, undefined, { cwd });
  assert.equal(smallRes.isError, undefined);
  const smallHtmlPath = smallRes.structuredContent.pages[0].htmlCachePath;
  assert.ok(smallHtmlPath && existsSync(smallHtmlPath), "chunked HTML under 8 MiB must persist sidecar");
  assert.match(readFileSync(smallHtmlPath, "utf8"), /<h1>Small Chunked HTML<\/h1>/);
});

test("Cross-Seam #2: Live web_fetch -> FrameStore -> V8 last.web_fetch.$('table').table() & .jsonLd() + read('fixture.html').$('h1').text() + ambient parseHTML", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-s1-dom-work-"));
  const sessionDir = mkdtempSync(join(tmpdir(), "jeito-s1-dom-sess-"));
  const navHome = mkdtempSync(join(tmpdir(), "jeito-s1-dom-frames-"));
  const prevNavHome = process.env.JEITO_NAV_HOME;
  process.env.JEITO_NAV_HOME = navHome;
  const sessionId = `s1-dom-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

  const server = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(req.url?.includes("/blog") ? BLOG_HTML : PRICING_HTML);
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  assert.ok(address && typeof address === "object");

  // Local HTML fixture + secret .env file
  writeFileSync(join(work, "fixture.html"), PRICING_HTML, "utf8");
  writeFileSync(join(work, ".env"), "<html><body><h1>SECRET_TOKEN_XYZ</h1></body></html>", "utf8");

  // Register real websift web_fetch + real shell extension tool_result hook
  const webTools = [];
  registerWebFetch(
    { registerTool(tool) { webTools.push(tool); }, appendEntry() {}, on() {} },
    new AdapterRegistry([createWebclawAdapter()]),
  );
  const webFetchTool = webTools[0];

  const shellHandlers = new Map();
  shellExtension({
    registerTool() {},
    registerCommand() {},
    registerEntryRenderer() {},
    on(eventName, fn) {
      const list = shellHandlers.get(eventName) ?? [];
      list.push(fn);
      shellHandlers.set(eventName, list);
    },
    getActiveTools() { return []; },
    setActiveTools() {},
    appendEntry() {},
  });

  const hookCtx = { cwd: work, sessionManager: { getSessionId: () => sessionId } };
  const store = getEvidenceStore(hookCtx, sessionId);
  registerShellBridgeOps({ fallbackSessionKey: sessionId });
  const bridge = getCodemodeBridge();

  const execCtx = {
    cwd: work,
    sessionManager: { getSessionId: () => sessionId },
    tools: [{ name: "read" }, { name: "web_fetch" }],
    async executeTool(name, args) {
      if (name === "web_fetch") {
        const out = await webFetchTool.execute("v8-wf", args, undefined, undefined, { cwd: work });
        return { isError: Boolean(out.isError), result: out };
      }
      if (name === "read") {
        const p = String(args?.path ?? "");
        const abs = resolve(work, p);
        const raw = readFileSync(abs, "utf8");
        if (args?.simulateSummarized) {
          return {
            isError: false,
            result: {
              structuredContent: {
                ok: true,
                status: "summarized",
                summarized: true,
                complete: false,
                path: p,
                text: `[${p}] (summarized outline only)`,
              },
            },
          };
        }
        return {
          isError: false,
          result: {
            structuredContent: {
              ok: true,
              status: "shown",
              path: p,
              hash: "11223344",
              rawText: raw,
              text: `[${p}#11223344]\n1:${raw}`,
            },
          },
        };
      }
      return { isError: true, result: { content: [{ type: "text", text: `Unknown tool ${name}` }] } };
    },
  };

  const repl = new V8ReplClient({
    cwd: work,
    sessionDir,
    framesDbPath: store.dbPath,
  });
  const hostHandler = createV8ReplHostToolHandler({
    execCtx,
    cwd: work,
    resolveBridgeOp: (op) => bridge.get(op),
    evidenceStore: store,
  });
  repl.setToolHandler(hostHandler);

  t.after(async () => {
    await repl.dispose();
    store.close();
    await new Promise((resolveClose) => server.close(resolveClose));
    if (prevNavHome === undefined) delete process.env.JEITO_NAV_HOME;
    else process.env.JEITO_NAV_HOME = prevNavHome;
    rmSync(work, { recursive: true, force: true });
    rmSync(sessionDir, { recursive: true, force: true });
    rmSync(navHome, { recursive: true, force: true });
  });

  // 2a. Execute live direct web_fetch on local multi-page URLs and push through shell's real tool_result hook!
  const pricingUrl = `http://127.0.0.1:${address.port}/pricing`;
  const blogUrl = `http://127.0.0.1:${address.port}/blog`;
  const directWf = await webFetchTool.execute("direct-wf-1", { urls: [pricingUrl, blogUrl] }, undefined, undefined, { cwd: work });
  assert.equal(directWf.isError, undefined);
  assert.equal(directWf.structuredContent.pages.length, 2);
  assert.ok(directWf.structuredContent.pages[0].htmlCachePath?.endsWith(".html"));
  assert.ok(directWf.structuredContent.pages[1].htmlCachePath?.endsWith(".html"));

  for (const fn of shellHandlers.get("tool_result") ?? []) {
    await fn({
      toolCallId: "direct-wf-1",
      toolName: "web_fetch",
      isError: false,
      content: directWf.content,
      structuredContent: directWf.structuredContent,
      details: directWf.details,
    }, hookCtx);
  }

  // 2b. In ONE V8 expression, exercise last.web_fetch + pages[i] + live web_fetch()/web.fetch() + read("fixture.html") + ambient parseHTML!
  const res = await repl.eval(
    `
    const lastTables = last.web_fetch.$("table").table();
    const lastTablesAlias = last.web_fetch.tables();
    const lastLd = last.web_fetch.jsonLd();
    const p0H1 = last.web_fetch.pages[0].$("h1").text();
    const p1H1 = last.web_fetch.pages[1].$("h1").text();

    const directCall = await web_fetch(${JSON.stringify(pricingUrl)});
    const webNsCall = await web.fetch(${JSON.stringify(blogUrl)});

    const fileRead = await read("fixture.html");
    const fileH1 = fileRead.$("h1").text();
    const fileTitle = fileRead.dom().title();
    const fileTables = fileRead.tables();
    const fileLd = fileRead.jsonLd();

    const summarizedRead = await read("fixture.html", { simulateSummarized: true });
    const summarizedH1 = summarizedRead.$("h1").text();

    const parsed = parseHTML('<div data-k="42"><h2>Ambient</h2><script type="application/ld+json">{"@type":"Note","name":"ok"}</script></div>');

    // Secret .env path injected as htmlCachePath MUST be refused cleanly
    const envProbe = Object.assign({}, last.web_fetch.pages[0], { htmlCachePath: ".env" });
    // Verify non-enumerable methods don't pollute JSON.stringify
    const jsonKeys = Object.keys(JSON.parse(JSON.stringify(fileRead)));

    return {
      proMonthly: lastTables[0]?.objects?.[1]?.["Price / Monthly"],
      aliasSame: JSON.stringify(lastTables) === JSON.stringify(lastTablesAlias),
      ldName: lastLd[0]?.name,
      p0H1,
      p1H1,
      directCallProAnnual: directCall.$("#plans").table()[0]?.objects?.[1]?.["Price / Annual"],
      webNsH1: webNsCall.$("h1").text(),
      fileH1,
      fileTitle,
      fileTableRows: fileTables[0]?.rows?.length,
      fileLdPrice: fileLd[0]?.offers?.price,
      summarizedH1,
      ambientH2: parsed("h2").text(),
      ambientAttr: parsed("div").attr("data-k"),
      ambientLd: parsed.jsonLd()[0]?.name,
      jsonHasDollar: jsonKeys.includes("$") || jsonKeys.includes("dom") || jsonKeys.includes("tables"),
    };
    `,
    { cwd: work },
  );

  assert.equal(res.ok, true, res.error?.message || JSON.stringify(res.error));
  assert.deepEqual(res.value, {
    proMonthly: "$49",
    aliasSame: true,
    ldName: "Jeito Engine",
    p0H1: "Stage1 Cross-Seam Pricing",
    p1H1: "Release v9",
    directCallProAnnual: "$490",
    webNsH1: "Release v9",
    fileH1: "Stage1 Cross-Seam Pricing",
    fileTitle: "Stage1 Cross-Seam Pricing",
    fileTableRows: 2,
    fileLdPrice: "49",
    summarizedH1: "Stage1 Cross-Seam Pricing",
    ambientH2: "Ambient",
    ambientAttr: "42",
    ambientLd: "ok",
    jsonHasDollar: false,
  });

  // 2c. Verify parseHTML is shadowable (never a non-configurable lexical const) & secret .env htmlCachePath is blocked!
  store.record({
    kind: "tool",
    tool: "web_fetch",
    aliases: ["last:web_fetch"],
    trust: "untrusted_web",
    payload: "secret test",
    structuredJson: {
      status: "success",
      text: "",
      pages: [{ url: "http://127.0.0.1/secret", status: "ok", htmlCachePath: join(work, ".env") }],
    },
    cwd: work,
  });
  const shadowAndSecret = await repl.eval(
    `
    const parseHTML = (s) => "shadowed:" + s;
    return {
      shadowed: parseHTML("hi"),
      envLeaked: last.web_fetch.$("h1").text(),
    };
    `,
    { cwd: work },
  );
  assert.equal(shadowAndSecret.ok, true, shadowAndSecret.error?.message);
  assert.deepEqual(shadowAndSecret.value, {
    shadowed: "shadowed:hi",
    envLeaked: "",
  });
});

test("Cross-Seam #3: Symbolic ?rev=HEAD invalidates immediately after a new git commit (external commit + in-cell sh commit + transitive deps)", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-s1-gitrev-"));
  const sessionDir = mkdtempSync(join(tmpdir(), "jeito-s1-gitrev-sess-"));
  initGitRepo(work);
  mkdirSync(join(work, "src"), { recursive: true });
  writeFileSync(join(work, "src", "helper.ts"), `export const TAG = "v1";\n`, "utf8");
  writeFileSync(
    join(work, "src", "entry.ts"),
    `import { TAG } from "./helper";\nexport function version(): string { return \`entry:\${TAG}\`; }\n`,
    "utf8",
  );
  gitCommitAll(work, "commit v1");

  // Diverge worktree so ?rev=HEAD and live worktree are distinct
  writeFileSync(join(work, "src", "helper.ts"), `export const TAG = "worktree-dirty";\n`, "utf8");

  const repl = new V8ReplClient({ cwd: work, sessionDir });
  t.after(async () => {
    await repl.dispose();
    rmSync(work, { recursive: true, force: true });
    rmSync(sessionDir, { recursive: true, force: true });
  });

  // Eval 1: HEAD is v1, worktree is worktree-dirty
  const r1 = await repl.eval(
    `
    const head1 = await import("./src/entry.ts?rev=HEAD");
    const live1 = await import("./src/entry.ts");
    return { head: head1.version(), live: live1.version() };
    `,
    { cwd: work },
  );
  assert.equal(r1.ok, true, r1.error?.message);
  assert.deepEqual(r1.value, { head: "entry:v1", live: "entry:worktree-dirty" });

  // External git commit advances HEAD -> v2 (no worker restart, no notifyRepoMutation!)
  writeFileSync(join(work, "src", "helper.ts"), `export const TAG = "v2";\n`, "utf8");
  gitCommitAll(work, "commit v2");
  writeFileSync(join(work, "src", "helper.ts"), `export const TAG = "worktree-after-v2";\n`, "utf8");

  // Eval 2: ?rev=HEAD MUST immediately reflect v2, while ?rev=HEAD~1 still serves v1!
  const r2 = await repl.eval(
    `
    const head2 = await import("./src/entry.ts?rev=HEAD");
    const prev = await import("./src/entry.ts?rev=HEAD~1");
    const live2 = await import("./src/entry.ts");
    return { head: head2.version(), prev: prev.version(), live: live2.version() };
    `,
    { cwd: work },
  );
  assert.equal(r2.ok, true, r2.error?.message);
  assert.deepEqual(r2.value, {
    head: "entry:v2",
    prev: "entry:v1",
    live: "entry:worktree-after-v2",
  });

  // Eval 3: Commit v3 INSIDE the same V8 cell via sh() and immediately re-import ?rev=HEAD!
  const r3 = await repl.eval(
    `
    const before = (await import("./src/entry.ts?rev=HEAD")).version();
    writeFileSync("src/helper.ts", 'export const TAG = "v3";\\n');
    await sh("git add src/helper.ts && git commit -q -m 'commit v3'");
    writeFileSync("src/helper.ts", 'export const TAG = "worktree-after-v3";\\n');
    const after = (await import("./src/entry.ts?rev=HEAD")).version();
    const prevAfter = (await import("./src/entry.ts?rev=HEAD~1")).version();
    return { before, after, prevAfter };
    `,
    { cwd: work },
  );
  assert.equal(r3.ok, true, r3.error?.message);
  assert.deepEqual(r3.value, {
    before: "entry:v2",
    after: "entry:v3",
    prevAfter: "entry:v2",
  });
});
