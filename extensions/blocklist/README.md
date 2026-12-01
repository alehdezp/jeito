<!--
---
created: 2026-10-06
updated: "2026-10-06 18Z"
---
-->
# blocklist

Refuses tool calls whose arguments mention a configured URL fragment or word, from one
plain-text list.

## What it covers

`tool_call` fires for every tool the model calls, so one handler covers three surfaces
that would otherwise need three implementations:

| Surface | Covered |
|---|---|
| Command | `bash` — so `curl`, `wget`, `python`, or anything else a command names |
| Edit | `edit` and `write` — a blocked destination cannot be written back into a file |
| Web | the web tools, and calls nested inside a `codemode` script (`parentToolCallId`) |

The check runs before the call executes, so a blocked destination is never contacted
and never written.

## What it is not

An operating-system boundary. It governs calls made through Pi. A `curl` typed into a
terminal, a cron job, or a program outside Pi is unaffected. For a mac-level block you
need a different mechanism; see the note at the end.

## Install from a checkout

```bash
cd /absolute/path/to/jeito &&
npm install --omit=dev --workspace @alehdezp/blocklist --include-workspace-root=false &&
  pi install "$PWD/extensions/blocklist"
```

## Configure

Create `blocklist.txt` in the agent directory — `$PI_CODING_AGENT_DIR`, else
`$XDG_CONFIG_HOME/pi`, else `~/.pi`. On a typical setup that is
`~/.pi/agent/blocklist.txt` (or `~/.config/pi/blocklist.txt`).

```text
# a host and path: blocks that path, not the host
remoterocketship.com/terms

# a plain word: blocks that word anywhere in a tool call
some-word
```

- Matching is a case-insensitive **substring** of the call's arguments, with `http://`,
  `https://` and a leading `www.` stripped from both sides. An entry is therefore a
  broad rule, not an exact one.
- `#` starts a comment only at the start of a line, so `example.com/page#anchor` keeps
  its fragment.
- Entries shorter than 3 characters are ignored: they would match nearly every call.
  Ignored entries and unreadable-list faults are reported through a notification.
- Re-read when the file's mtime changes, so an edit applies to the next call with no
  restart.

## Decisions worth knowing

**It fails open.** Pi blocks a tool call when its `tool_call` handler throws. A policy
guard that can brick the session is worse than a guard that reports its own fault, so an
unreadable list notifies and allows the call. If you want the opposite — a fault stops
everything — remove the `try`/`catch` in `index.ts` and let it throw.

**One list, not one per surface.** The three surfaces read the same file because a
second list is the thing you would have to keep in sync. Per-surface scoping is
deliberately absent until a concrete need appears.

## Performance

The handler runs on every tool call, so what matters is what it adds to an ordinary
command. Measured on this machine against the real handler, one process per variant with a
forced GC between runs:

| Payload | Before | Now |
|---|---|---|
| ordinary command (~44 B) | 5.29 µs | **1.24 µs** |
| 1.1 MB payload | 1746 µs | **1277 µs** |

**The mtime check was the hot path, not the matching.** `statSync` alone measures ~1.06 µs,
roughly 33x the whole lowercase-and-search (~0.032 µs), and it ran on every call. It is now
throttled to `RELOAD_INTERVAL_MS` (200 ms), which leaves a clock read and a comparison —
that is where the 4.3x on ordinary commands comes from. The price is that editing the list
takes up to 200 ms to apply. `__setReloadIntervalForTest` exposes the interval so a caller
can set it to 0.

The remaining cost on a large payload is inherent: ~1 ms of substring search, ~0.13 ms of
`toLowerCase`, and ~0.6 ms of serialising the arguments — which a write that size already
pays elsewhere in the harness.

Matcher alternatives measured and rejected. These are matcher-only figures, so smaller than
the end-to-end rows above:

| Approach | 1.1 MB | ordinary | Verdict |
|---|---|---|---|
| lowercase + `includes` (shipped) | 1.18 ms | 0.048 µs | fastest correct option |
| also strip scheme and `www.` from the call text | 1.26 ms | 0.095 µs | ~8% worse on large payloads for no gain: a schemed URL already contains its bare entry |
| case-insensitive RegExp over the untouched text | 2.31 ms | 0.024 µs | 2x worse on large payloads — which is why glob patterns stay unsupported: every list would pay for a feature most would not use |

**Measure one variant per process.** A single-process comparison of the two throttle
settings reported the throttled version as 5x *slower* on the large payload. That was
garbage from the first variant landing in the second variant's timed loop. Forcing a GC and
isolating each run reversed the result. Treat a surprising micro-benchmark number as a
measurement fault until the method is clean.

A test holds the large-payload path under 25 ms. That bound catches a catastrophic
regression — a second pass over the payload, a per-call RegExp compile, a list re-read per
entry — not a 2x change.

## Test

```sh
npm test --workspace @alehdezp/blocklist
npm run typecheck --workspace @alehdezp/blocklist
```

The tests drive the real handler through a stand-in for `ExtensionAPI` against a
temporary list, so they establish enforcement, not just the matcher.

## Blocking at the operating-system level

Pi's guard cannot reach a `curl` that does not go through Pi. macOS cannot filter a URL
*path* for an unmodified client either: over HTTPS the path is inside TLS, so `/etc/hosts`
and `pf` see only the host, and a proxy can filter paths only by terminating TLS.
RFC 8446 §1: "Data sent over the channel after establishment is only visible to the
endpoints."

What each option actually does, checked against primary sources:

| Option | Path-level? | Covers | Cost |
|---|---|---|---|
| `/etc/hosts` | No — `hosts(5)` maps hostnames to addresses | Clients using the system resolver | Admin; whole host |
| `pf` | No — `pf.conf(5)` matches addresses, ports and packets | All local traffic, host/port only | Root |
| PAC | **No in Chromium.** The URL is sanitized to `scheme://host:port/` before `FindProxyForURL`, so the path never reaches the script. Curl does not support PAC at all | Proxy-aware clients only | Admin; and `file://` PAC URLs were removed in macOS Catalina |
| `com.apple.webcontent-filter`, Denied URLs | The subpath matching IS documented, **but not on macOS.** Apple's schema: "In macOS, the system only supports the plug-in value", and `DenyListURLs` is `macOS: introduced: n/a` — that built-in list is iOS-only | — | Not the macOS route |
| `com.apple.familycontrols.contentfilter` — **the macOS built-in filter** | **No path semantics documented.** macOS 10.7+, `supervised: false`, `allowmanualinstall: true`. `filterDenyList` (15.2+): "the array of URLs that defines a deny list… no URLs in the deny list are available to the user", whose item is "A disallowed **site**". No subpath language, unlike the iOS payload | Apple scopes the built-in filter to "Safari and third-party apps" — not curl | Free; manual profile install; no supervision, no CA |
| TLS-intercepting proxy (mitmproxy, Squid `ssl_bump`) | **Yes**, after decryption | Curl, wget, Requests, Node — when traffic reaches the proxy and each client trusts its CA | Running a proxy, securing its CA key, per-client trust; certificate pinning breaks |
| `curl` wrapper on `PATH` | Only by reading arguments, so bypassable — curl has `--request-target` to rewrite the path | CLI curl only | Not enforcement |

Two corrections worth keeping, because this file asserted both before they were checked:

- **The Web Content Filter deny list is not usable on macOS — but macOS has its own.**
  Apple documents subpath matching for `WebContentFilter`, and it reads like exactly the
  right answer, but that payload's built-in list is iOS-only. macOS instead configures its
  built-in filter with `com.apple.familycontrols.contentfilter`: free, manually
  installable, no supervision, no CA — but it documents only *sites*, with no path
  semantics. Site-level, not path-level. Worth knowing twice over, because an earlier
  version of this file declared "no macOS option" and that was also wrong.
- **PAC is not a path blocker.** A PAC script receives the URL in principle, but Chromium
  sanitizes it to `scheme://host:port/` first, so the path is gone. Curl does not use PAC.

So for an unmodified CLI client, TLS interception is the only practical route, and it costs
a trusted root CA on the machine. For an agent, the right model is this extension: refuse
the request before TLS, with no interception and no CA to trust.
