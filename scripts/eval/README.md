# `scripts/eval/` — Active Engine Primitives vs. Legacy Library Fixtures

**Active front door (use this for all `jeito` evolution work):**
- **`scripts/evolve.mjs`** — Single canonical CLI for full-spine transcript inspection (`inspect`), cross-domain specimen clustering (`specimen`), pre-eval anti-laundering & `0.1x`-fence gating (`gate`), fast two-entry wind-tunnel replays (`windtunnel`), mandatory `--both-orders` blind quality comparison across `execution` / `cofounder` / `ceiling` modes (`compare`), and durable lineage tracking (`lineage`).

**Active underlying engines invoked by `scripts/evolve.mjs`:**
1. `blind-quality-compare.mjs` — `--both-orders` blinded comparative judge (`--mode execution | cofounder | ceiling`).
2. `l1-frozen-prefix-ab.mjs` — Auth-isolated mid-transcript (`T_pivot`) frozen-prefix A/B runner.
3. `freeze-frame-interview.mjs` — Non-leading revived-driver (`--session`) diagnostic interview runner (outputs strictly treated as `[UNVERIFIED DRIVER LEAD]`).
4. `run-tier1-probes.mjs` & `generate-history-probes.mjs` — Fast `T0` cold-start smoke probes & deterministic git-provenance probe generator.

**Historical / test-imported library files (do NOT add new standalone eval scripts here, and NEVER use tool-adoption counters as evolution targets):**
- The remaining `.mjs` files in this folder are retained strictly so existing regression tests (`extensions/*/tests/*.test.*`) continue to resolve their helper imports (`lens4-true-ablation.mjs`, `evo3-scenarios.mjs`, `entropy-metrics.mjs`, etc.). Tool-adoption rate scoring and regex `strategy-compiler` loops are retired per `docs/harness-evolution-protocol.md`.
