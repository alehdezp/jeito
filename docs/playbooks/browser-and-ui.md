# Browser, React & Visual QA Playbook

Executed recipes for cohesive React state, contract-preserving UI refactors, live Chromium DOM/CSS/layout verification via `ego.*`, visual diffing, animation strips, and authenticated browser safety.

---

## 1. Cohesive React State & Contract Preservation

Before refactoring any component or hook:

1. **Inspect sibling components for prop/hook symmetry:**
   ```ts
   const matrix = await refs("src/components/BillingCard.tsx", { view: "compare" });
   ```
2. **Prefer render-phase derived state over state-mirroring `useEffect`s:**
   - Do not mirror props into `useState` via `useEffect(() => setVal(prop), [prop])`. Compute derived values inline during render or use the `prevProp` state-reset pattern when local editable draft state resets on prop change.
   - Keep genuinely distinct imperative DOM lifecycles (focus trapping, `ResizeObserver`, document keydown listeners, portal scroll locks) in separate, focused effects rather than stuffing unrelated lifecycles into one effect.
3. **Preserve unmentioned direct storage, config, and callback fallbacks:**
   - Never silently replace direct `localStorage.getItem(...)` / `sessionStorage` / env/config reads with context or prop callbacks unless explicitly requested.
   - When a component accepts an optional or mockable callback (e.g., `getLocalOrder?.()`), guard against `vi.fn()` returning `undefined` by falling back cleanly to the existing direct storage read when the callback returns `undefined`.
4. **Always edit `.tsx`/`.jsx` with `REPLACE MATCH:` or `REPLACE SYMBOL <name>:`**, followed immediately by `lsp_validate({})` (zero-arg auto-checks your edited files **plus** up to 12 direct 1-hop `.ts/.tsx` consumers so broken JSX props fail on Turn 1) or `lsp_validate({ paths: [...] })`.
5. **For large stylesheets or megacomponents (`>400L`), use `read({ path: "src/styles.css", grep: "--radius|sticky", context: 3 })`** (or `read("src/App.tsx?/useEffect/")`) to get merged `#HASH`-certified edit windows directly without `bash grep`.

---

## 2. Single-Call DOM, CSS, Token & Layout Audit (`ego.run` + `page.audit()` / `page.styles()`)

Inside `ego.run(jsBody, opts)`, `jsBody` is a JavaScript string executed inside `async (task, page) => { <jsBody> }` with an auto-wrapped `page` providing:
- `await page.setViewport({ width, height })` (alias `setViewportSize`) — sets exact CSS viewport width/height before navigation or layout audits (for example `{ width: 390, height: 844 }` to catch mobile sticky-footer occlusion).
- `await page.audit(opts?)` — collects CSS custom-property tokens (`--*`), visible interactive elements with `@eN` refs, bounding rects, layout collisions, `activeElement`, `consoleErrors`, `failedRequests`, and `pageErrors` in **one call** (replaces 30-line manual `page.evaluate(() => getComputedStyle(...))` loops!).
- `await page.styles(selectorOrRef, props?, { all? })` — returns `{ matched, rect, styles, hidden }` (or array when `{ all: true }`) for CSS selectors or `@eN` refs.
- `await page.fill(selector, value)` — automatically recovers when full-DOM-rerender frameworks (e.g., `innerHTML = ""` / `tiny-jsx`) detach the input node mid-fill, re-setting `.value` via native prototype setter and dispatching bubbling `input` + `change` events.

```ts
const res = await ego.run(r'''
await page.setViewport({ width: 390, height: 844 }); // test mobile layout & sticky-footer occlusion
await page.goto("http://127.0.0.1:4173/settings", { waitUntil: "networkidle" });
await page.fill('input[name="workspaceName"]', "Acme Corp");
await page.click('button[data-tab="billing"]');

const audit = await page.audit({ checkLayout: true });
const card = await page.styles(".settings-card", ["borderRadius", "padding", "backgroundColor"]);
return {
  title: audit.title,
  collisions: audit.layoutCollisions,
  consoleErrors: audit.consoleErrors,
  failedRequests: audit.failedRequests,
  radius: card.styles.borderRadius,
  tokens: { radius: audit.tokens["--radius-card"], surface: audit.tokens["--bg-surface"] },
  inputs: audit.elements.filter((e) => e.tag === "input").map((e) => ({ name: e.name, value: e.value })),
};
''', { screenshot: true });
// -> { ok: true, value: { ... }, consoleErrors: [], failedRequests: [], image: { forwarded: true, ... } }
```

Use `{ screenshot: true }` whenever layout, spacing, contrast, or visual alignment matters — the PNG is forwarded inline automatically so you inspect real pixels, not just DOM text.

---

## 3. Stateful Navigation & Multi-Step Flows (`ego.snapshot`, `ego.act`, `ego.actSequence`, `ego.inspect`)

### Named Tab Isolation (`ego.tab(name)`)

When operating multiple pages in parallel (for example `"app"` + `"docs"`, or `"gmail"` + `"calendly"`), use `ego.tab(name)` so each tab owns an isolated Chromium page and scoped `@eN` refs in `state.tabs[name].refs` (never clobbering `__managed[0]`):

```ts
const mail = ego.tab("gmail");
const cal  = ego.tab("calendly");

// 1. Navigate cleanly (skips network reload if tab is already on URL -> { ok, tab, url, title, reused: true })
await mail.goto("https://mail.example/inbox");
await cal.goto("https://calendly.example/slots");
// Force a fresh reload when needed:
await cal.goto("https://calendly.example/slots", { force: true });

// 2. Snapshot & act with strictly per-tab @eN refs (zero cross-tab ref bleed)
const snap = await cal.snapshot();
await cal.act("@e1", "click");

// 3. Custom DOM evaluation or full multi-viewport layout/token audit on that tab
const slots = await cal.eval("return Array.from(document.querySelectorAll('.slot')).map(e => e.textContent.trim());");
const audit = await cal.audit({ checkLayout: true, viewports: [{ width: 1280, height: 800 }, { width: 390, height: 844 }], screenshot: true });
```

For interactive journeys across pages or forms without writing custom page scripts:

```ts
// 1. Inspect interactive refs (passwords & sensitive fields auto-redacted as "[REDACTED]")
const snap = await ego.snapshot({ url: "http://127.0.0.1:4173" });
// -> { ok: true, url, title, count: 12, elements: [{ ref: "@e1", tag: "input", name: "workspaceName", ... }], refs: { "@e1": { ... } }, snapshot: "..." }

// 2. Single action or rerender-safe multi-step sequence
await ego.act("@e1", { fill: "Acme Corp" });
await ego.act("@e4", "click", { screenshot: true });

// Multi-step sequence with built-in rerender recovery
const seq = await ego.actSequence([
  { selector: 'input[name="workspaceName"]', action: "fill", value: "Acme Corp" },
  { selector: 'button[type="submit"]', action: "click" },
]);

// Quick structural/style/collision inspection without a custom script
const inspected = await ego.inspect({
  url: "http://127.0.0.1:4173",
  selectors: [".settings-card", ".plan-pill"],
  styles: ["borderRadius", "gap", "color"],
  checkLayout: true,
});
```

---

## 4. Visual Regression, React Fiber Mapping & Motion Capture

When verifying CSS refactors, responsive viewports, or animations:

```ts
// Compare before/after across viewports and map changed pixels back to React fiber Component.tsx:line
const vdiff = await ego.visualDiff({
  url: "http://127.0.0.1:4173/settings",
  viewports: [{ width: 1280, height: 800 }, { width: 390, height: 844 }],
});

// Capture a multi-frame strip of CSS transitions / WAAPI animations at exact timestamps (ms)
const strip = await ego.captureStrip({
  url: "http://127.0.0.1:4173/settings",
  action: { click: 'button[data-action="open-drawer"]' },
  framesMs: [0, 80, 160, 320],
});

// Lock a clean baseline or compare two live URLs/cards side by side
const baseline = await ego.baselineLock("http://127.0.0.1:4173/settings");
const cmp = await visual.compare({
  urls: [
    { label: "A", url: "http://127.0.0.1:4173" },
    { label: "B", url: "http://127.0.0.1:4174" },
  ],
});
```

---

## 5. Authenticated Browser Safety & When NOT to Use Raw Node Playwright

- **Use `ego.*` by default for live browser QA, visual audits, and authenticated user sessions:** `ego` reuses the real Chromium profile, auto-captures `consoleErrors` and `failedRequests`, scrubs `<input type="password">` and secret tokens from snapshots/audits, and forwards screenshots inline.
- **Never dump 90KB of raw `document.body.innerHTML`** — use `page.audit()`, `ego.snapshot()`, or targeted `page.styles()` / `querySelector` excerpts.
- **Never leak auth cookies, bearer tokens, session URLs, or verification links** into tool output, console logs, or committed files.
- **When raw Node Playwright / Vitest Browser IS appropriate:** strictly inside isolated automated test suites (`*.spec.ts`) that must run headless in CI without a local browser profile. Never spin up ad-hoc stateless Node Playwright scripts from `bash` to inspect a running local dev server or logged-in app when `ego.*` is available.

---

## 6. Multi-Tab Browser + JSON Leaf-Diff Ops (Zero Boilerplate)

When a workflow spans two live web apps (for example inbox + calendar, or app + admin dashboard) while reading and updating local structured JSON state:

```ts
// 1. Open isolated named tabs (each owns its own page & @eN refs; no reload if already on URL)
const inbox = ego.tab("inbox");
const app   = ego.tab("app");
await all([
  inbox.goto("https://mail.example/inbox"),
  app.goto("http://127.0.0.1:4173/dashboard"),
]);

// 2. Query only the matching rows from a large JSON/JSONL ledger (zero full-file slurp)
const pending = await read("data/tasks.json::rows[status~pending]{id,title,owner}");

// 3. Act inside each tab cleanly without cross-tab ref bleed
const snap = await app.snapshot();
await app.clickText("Sync");
const visibleCount = await app.eval(() => document.querySelectorAll(".task-row").length);

// 4. Mutate local JSON atomically with leaf-diff summary + SnapshotStore #HASH (zero 80L REPLACE MATCH diffs!)
const updated = await fs.updateJson("data/tasks.json", (doc) => {
  doc.meta.lastSyncedAt = new Date().toISOString();
  doc.meta.visibleCount = visibleCount;
});
// -> preserves formatting & untouched secrets; returns exact leaf `changes`
return { pendingCount: pending.rows?.length ?? 0, visibleCount, changes: updated.changes };
```

---

## 7. Irreversible-Safe Authenticated Multi-Tab Browser + JSON / Email Ops Loop

Never use screenshots as memory or text parsers, and never click submit/send/pay/delete without an explicit preview. Run the structured data loop:

```ts
// Step 1: Isolate accounts/apps into named spaces & tabs (zero ref bleed, native React setter via fillReact)
const portal = ego.space("ops").tab("portal");
const inbox  = ego.space("ops").tab("inbox");
await all([
  portal.goto("https://portal.example/orders"),
  inbox.goto("https://mail.example/inbox"),
]);

// Step 2: Extract structured DOM tables as data (via typed closure ego.run or cached HTML sidecar .$().tables())
const domExtraction = await ego.run(
  async (page, task, d) => {
    const rows = await page.evaluate((sel) => {
      const trs = Array.from(document.querySelectorAll(`${sel} tbody tr`));
      return trs.map((tr) => Array.from(tr.querySelectorAll("td")).map((td) => td.textContent?.trim() ?? ""));
    }, d.tableSel);
    return { spaceId: task.spaceId, count: rows.length, rows };
  },
  { data: { tableSel: "table#pending-orders" } },
);

// Step 3: Join extracted browser rows against local JSON/CSV export via .sql() to compute exact pending actions
const localLedger = (await read("data/orders-export.jsonl")).sql(
  "SELECT id, email, amount_cents, status FROM rows WHERE status = 'pending'",
);
```

### Step 4 — Mandatory Dry-Run Preview Gate (Irreversible Actions)
Before executing any **submit, email send, payment, approval, or destructive delete**:
1. Emit a compact dry-run preview table naming every target ID, recipient/URL, payload delta, and whether the action is idempotent if retried.
2. Confirm authorization when the action is external or irreversible (or execute immediately only when the user explicitly authorized the exact batch).

### Step 5 — Execute With React-Safe Primitives & Re-Extract to Verify
```ts
// Controlled React inputs require native prototype setter + _valueTracker + bubbling input/change events:
await portal.fillReact('input[name="trackingCode"]', "TRK-98412");
await portal.clickText("Confirm Dispatch");

// Always re-extract structured DOM state after acting — never assume a click succeeded!
const postAudit = await portal.audit({ checkLayout: true });
```

**DOM-Shift Recovery Branch (Mid-Flow Layout / Rerender Change):**
- If a selector disappears or an `@eN` ref goes stale mid-flow, **never replay actions blindly** (risk of double-submit or wrong-row mutation).
- Re-snapshot (`portal.snapshot()`), re-locate the target by semantic label/meaning (`aria-label`, row ID, visible text), verify whether the prior action already landed on the server, and only then continue.
