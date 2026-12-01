# Example `user:*` Sections for `~/.pi/agent/APPEND_SYSTEM.md`

Paste any `<!-- section: user:<name> -->` block into your `~/.pi/agent/APPEND_SYSTEM.md`.
`user:*` sections are host-owned and never flagged as drift by `/prompt diff` or update notices.

<!-- section: user:model-routing -->

## Local Subagent Model Routing

Pick the provider block matching your credentials (Anthropic, OpenAI, Google, or OpenRouter):

- **Primary architecture, coding & co-owner reasoning:** `anthropic/claude-opus-4-6` (or `openai/gpt-5.4` / `google/gemini-2.5-pro`).
- **Cross-family adversarial review (`$egm-review`):** Use a different model family from the primary writer (e.g. OpenAI reviewing Claude, or Gemini reviewing OpenAI).
- **Fast implementation & UI variants:** `anthropic/claude-sonnet-4-6` (or `openai/gpt-5-mini` / `google/gemini-2.5-flash`).
- **High-speed mechanical sweeps & broad scans:** `openrouter/deepseek/deepseek-chat` (or `google/gemini-2.5-flash-lite`).

<!-- section: user:platform -->

## Local Host & Platform Notes

- **Shell & terminal:** `zsh` / `fish`, macOS / Linux host conventions, and preferred package manager (`pnpm` / `uv` / `mise`).
- **Remote Docker / CI hosts:** Read `~/.pi/agent/refs/LOCAL-HOST.md` before assuming SSH aliases, Docker contexts, or deployment gates.
- **Standing boundaries:** Never push to production branches, trigger paid cloud deploys, or expose credentials without explicit confirmation.
