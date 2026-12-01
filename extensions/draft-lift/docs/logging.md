---
title: "draft-lift diagnostic logging"
updated: 2026-09-28
status: active
owns: "Diagnostic event schema and privacy boundary"
---

# Diagnostic logging

`<PI_CODING_AGENT_DIR>/draft-lift/backlog.jsonl` receives one best-effort terminal `result` record per operation. Repeated invocations sharing a pending request do not produce new operations.

Records contain timestamp, instance-local attempt ID, session/request/draft hashes, context source, message/tool counts, model identity, outcome category and provider usage for successful results. They do not contain raw conversation, draft, authentication headers, provider payloads or error messages. Use timestamp plus request/session hashes across extension reloads; attempt IDs restart with the instance.

New directories use 0700 and new files 0600; preexisting permissions are left unchanged. Logging failure never changes the operation result. `/prompt-sidequest log` shows the path. The old mirror/start/skip/main-payload records may remain in historical files; they are no longer emitted and cannot describe current behavior.

Provider errors remain visible in the UI. A positive `usage.cacheRead` is provider-reported usage, not proof of which request warmed the cache. See [cache verification](cache-parity.md).
