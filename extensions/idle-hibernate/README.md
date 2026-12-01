<!--
---
title: "idle-hibernate: hibernate unfocused Pi TUI panes (~1 MB RAM) under pi-sup"
description: "Cooperatively suspends idle unfocused Herdr TUI Pi panes via pi-sup while preserving original CLI flags, running pre-hibernate LSP shutdown hooks, and exiting in <0.01ms outside supervised TUI sessions."
tags: [jeito, pi, extension, idle-hibernate, memory, herdr, pi-sup]
created: 2026-12-01
updated: "2026-12-01"
status: active
owns: "Cooperative idle hibernation for supervised Pi TUI panes and native pi-sup supervisor"
audience: contributor
related: [index.ts, native/pi-sup.c, scripts/build-pi-sup.mjs, ../../bin/pi]
code: [index.ts, native/pi-sup.c]
---
-->

# idle-hibernate

`idle-hibernate` hibernates idle, unfocused Pi TUI panes launched through [`bin/pi`](../../bin/pi) + `pi-sup` down to ~1 MB RAM and wakes them seamlessly on pane focus (~1s) or any keystroke.

## Zero Overhead Outside Supervised TUI Panes

When `PI_HIBERNATE_SUPERVISOR_PID` is absent, does not match `process.ppid`, or `HERDR_ENV !== "1"` / `HERDR_PANE_ID` is unset (including T3 Code `--mode rpc`, plain terminals, print mode, and child subagents), `idle-hibernate` exits in `<0.01ms` with **0 timers, 0 commands, and 0 prompt tokens**.

## Key Invariants

- **`process.ppid === Number(PI_HIBERNATE_SUPERVISOR_PID)`:** Prevents leaked environment variables from ever arming hibernation in child or grandchild processes.
- **Preserves original CLI flags on wake:** `native/pi-sup.c` preserves `--model`, `--thinking`, `-e`, and other post-`cli.js` arguments on wake, stripping only duplicate `--session`, `-c`/`--continue`, and `-r`/`--resume` flags.
- **Escape-aware wake draining:** Drains trailing terminal escape replies (`\033[O`, `\033[I`, DA, OSC) without blind `tcflush()` so fast keystrokes and `herdr agent prompt` payloads are never dropped.
- **LSP-friendly active-job gating:** Checks `ShellSession` active background jobs (`Symbol.for("pi.jeito.shellActiveJobs.v1")`) and active subagents instead of blocking on idle `codeweave-pi` LSP children, and invokes `Symbol.for("pi.jeito.preHibernateHooks.v1")` (shutting down warm LSP servers cleanly) right before `ctx.shutdown()`.

## Install from an editable checkout

```bash
cd /absolute/path/to/jeito
npm install --omit=dev \
  --workspace @alehdezp/idle-hibernate \
  --include-workspace-root=false &&
pi install "$PWD/extensions/idle-hibernate"
```

Register it through the aggregate manifest or standalone, never both.

## Build & Verification

```bash
node extensions/idle-hibernate/scripts/build-pi-sup.mjs
npm run typecheck --workspace @alehdezp/idle-hibernate
npm test --workspace @alehdezp/idle-hibernate
```
