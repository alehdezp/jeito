---
name: jeito-setup
description: Install, register, explain, repair, or remove the jeito extension suite or selected first-party extensions from Git or an editable checkout. Use for live extension setup-contract discovery, npm preparation, Pi package scope, duplicate-owner prevention, extension-owned onboarding handoff, and GitHub HTTPS/SSH access guidance.
disable-model-invocation: true
updated: "2026-12-01"
---

# jeito setup

Use this skill as the guided front door for package installation and host-owned configuration. Explain the selected path before changing state. npm owns dependency and `postinstall` preparation; Pi owns package registration; extension skills own provider, credential, model, project-index, and destructive-repair choices.

## Safety and ownership boundaries

- Never treat `pi install <local-path>` as dependency installation. Prepare and verify the checkout first.
- Keep Pi extension startup read-only. The explicitly configured pre-launch bootstrap is the bounded exception in repository `AGENTS.md`; follow the extension's owned preparation and verification contract. Do not turn this into permission for extension-startup npm installation, downloads, in-place runtime repair or unverified launches.
- Never write Pi package entries directly. Use `pi install`, `pi remove`, and `pi config`.
- Never register an aggregate and an individual path that expose the same extension unless the aggregate entry explicitly filters that extension out.
- Never reset, clean, replace, or copy over an editable checkout. Preserve user modifications.
- Never request, read, print, copy, or write a private SSH key or API key. Public SSH keys may be displayed only when the user asks.
- Never silently modify `~/.ssh/config`, shell startup files, `APPEND_SYSTEM.md`, `tool.yaml`, `navigation.yaml`, or provider configuration. Preview the exact change, back up an existing file, and obtain explicit confirmation.
- Stop Pi before rebuilding or replacing runtime files already loaded by that process. A separate verified successor and routing for future launches may be prepared live when the current loaded files and existing processes remain untouched; do not claim that the current process has reloaded.
- A failed preparation must not be followed by Pi registration.
- Never search the filesystem for a replacement checkout or infer that a missing registration belongs to the currently selected package from its basename. A moved or renamed path needs explicit old-source approval.
- Never remove an unrelated missing registration while repairing another package.

## In-session versus external-terminal boundary

- Assessment, command preview, public-key display on request, and approved host-file edits may run through tools in the current Pi session.
- A new package may be prepared and registered through the current session only when it is not loaded by that process; it becomes active after restart.
- Updating, repairing, removing generated runtime state, or reinstalling a package at a path loaded by the current process requires Pi to stop first. Preparing a complete successor at a separate path and configuring future launches can run live with the approved host-file preview/backup/confirmation flow; do not stop existing processes or mutate the loaded tree. Verify the route and actual loaded paths in a new process, without pretending that the current process has reloaded.
- When the user chooses to execute everything outside Pi, provide the same ordered npm-then-Pi commands and retain the verification/handoff checklist.

## 1. Establish the requested journey without mutation

Identify:

1. **Managed aggregate Git** — one immutable Git ref, installed and prepared by Pi.
2. **Editable aggregate local** — the downloaded repository remains the live source.
3. **Root-selective local** — one or more `extensions/<name>` workspaces from the downloaded repository.
4. **Extension-root local** — the current directory is one contained extension.
5. **Repair, removal, or explanation** — inspect current state before proposing a command.

Ask only for choices evidence cannot determine:

- complete suite or which extensions;
- user-global registration or project-local registration (`-l`);
- GitHub HTTPS or SSH for a managed Git install;
- whether an approved host-owned configuration should be applied after package readiness.

Do not ask for a repository path, package name, current registration, or setup script until checking the checkout and `pi list`.

## 2. Inspect prerequisites and current ownership

From the checkout root or selected extension root, inspect:

```bash
pi --version
node --version
npm --version
git status --short
pi list
```

### Host `AGENTS.md` preflight check

Inspect `~/.pi/agent/AGENTS.md` read-only for `lean-ctx-compression` or `"1-sentence explanations max, then code/action"`.
If present, warn the user before finishing setup: that rule suppresses whole-problem reasoning, architectural analysis, and tradeoff surfacing, directly conflicting with `config/APPEND_SYSTEM.md`.
Propose removing or softening that block (with preview, timestamped backup, and explicit confirmation) — never edit `~/.pi/agent/AGENTS.md` silently.


### Inspect local registration path health

`pi list` does not mark missing local paths. Treat it as a registration inventory, then inspect the applicable settings files read-only: `${PI_CODING_AGENT_DIR:-~/.pi/agent}/settings.json` for user-global registration and the explicitly approved consumer project's `.pi/settings.json` for project-local registration.

For each `packages` entry, use the string entry or an object entry's `source` field. Leave Git, npm, and other non-local sources unchanged. Resolve relative local package entries against the directory containing that `settings.json`, then check whether the resolved path and its package manifest exist. Report every missing path separately. A missing path has no readable manifest identity, so never infer its package name, successor checkout, or removal authority from its old directory name.

Before proposing installation, compare every existing readable manifest's Pi resources with the selected aggregate/contained package. Stop for duplicate owners even when the registrations use different parent directories or historical names.

For a filtered aggregate entry, resolve **effective** extensions and skills after its allowlists; a manifest entry alone does not prove a resource is enabled. The suite needs both `extensions/guidepin/index.ts` and `extensions/guidepin/skills/goal-management/SKILL.md`. A host `skills` allowlist can enable the reminder hook while excluding the skill. Name the missing resource and the proposed allowlist delta, obtain confirmation before opening Pi-owned `pi config` to enable it, then re-resolve and restart before claiming the suite is complete. Never edit `settings.json` directly or assume a newly declared skill bypasses an existing host filter.

A registered old path that still exists but has no manifest or resolvable resources is not an active extension; identify it separately from missing paths. Removal still needs approval for that exact registered source and must follow the stopped-Pi repair flow below. Do not delete its local data as a side effect.
A checkout inside Pi's automatic extension-discovery directory can load with no `packages` entry. Treat `pi list` plus settings inspection as necessary but not sufficient: resolve effective discovery and aggregate filters before proposing removal or claiming a single owner.

Read the current root and every selected extension `package.json`, installation documentation, and exposed `SKILL.md` metadata. Use their actual workspace names, `pi` resources, lifecycle scripts, readiness commands, and extension-owned setup skills. Do not recall package metadata or setup procedure from this skill.

For each selected extension, build a current delegation record before proposing commands:

1. package and workspace identity;
2. package-manager lifecycle and specialized installer/doctor scripts;
3. documented supported install path and generated state;
4. exposed skills whose current descriptions own setup, onboarding, configuration, diagnosis, or repair;
5. the smallest owning verification command.

The selected extension's manifest, executable scripts, owning tests, documentation, and skill metadata are the evidence boundary—in that order when behavior conflicts. Never copy an extension's internal setup steps into this aggregate skill. If those artifacts disagree, report the conflict and stop before mutation rather than choosing a remembered workflow.

This skill is an integration adapter over evolving extension contracts. Review it whenever a contained extension changes lifecycle scripts, `pi` resources, setup-skill metadata, generated-state ownership, or supported install paths; absence of a hardcoded extension name is deliberate.

Report:

- resolved checkout and extension roots;
- Pi registration scope requested;
- aggregate and individual packages already registered;
- selected workspaces and expected lifecycle/network effects;
- whether setup requires stopping Pi;
- extension-specific onboarding that remains after registration;
- exact rollback command.

If aggregate and individual entries overlap, stop before npm or Pi mutation. Recommend one owner: remove the old entry, use only individual entries, or explicitly filter the aggregate through `pi config`.

## 3. Configure GitHub access only when managed Git needs it

Local-path installation needs no GitHub credential setup. For managed Git, prefer HTTPS for public repositories and SSH when the user explicitly wants SSH or the repository is private.

### HTTPS

Verify repository access without storing credentials in this project:

```bash
git ls-remote https://github.com/alehdezp/jeito.git
```

Use Git Credential Manager or `gh auth login` only if already installed or requested. Do not embed tokens in URLs, commands, files, or Pi settings.

### SSH

First inspect names and public state only:

```bash
ls -la ~/.ssh
ssh-add -l
ssh -T git@github.com
```

GitHub may authenticate successfully while `ssh -T` exits nonzero; evaluate its message, not exit code alone. If no suitable key exists, explain and obtain approval before generating one at an exact path:

```bash
ssh-keygen -t ed25519 -C "user@example.com" -f ~/.ssh/id_ed25519
```

The user enters the passphrase directly. Never handle or display it. Add the key to the current agent only after approval:

```bash
ssh-add ~/.ssh/id_ed25519
```

On macOS, offer the platform-supported keychain form when appropriate:

```bash
ssh-add --apple-use-keychain ~/.ssh/id_ed25519
```

Show only the public key when the user needs to add it to GitHub:

```bash
cat ~/.ssh/id_ed25519.pub
```

Direct the user to GitHub **Settings → SSH and GPG keys**, then verify with `ssh -T git@github.com` and `git ls-remote git@github.com:alehdezp/jeito.git`. A proposed `~/.ssh/config` edit requires exact preview, backup, and confirmation. Never create a permissive host-key policy.

## 4. Preview the exact installation transaction

### Managed aggregate Git

```bash
pi install git:github.com/alehdezp/jeito@<immutable-ref>
```

For SSH:

```bash
pi install git:git@github.com:alehdezp/jeito@<immutable-ref>
```

Pi clones the repository and runs npm because the root contains `package.json`. Do not run a second manual npm install inside Pi's managed clone.

### Editable aggregate local

```bash
cd /absolute/path/to/jeito
npm install --omit=dev
pi install "$PWD"
```

### Root-selective local

Use the package name read from the selected extension manifest:

```bash
cd /absolute/path/to/jeito
npm install --omit=dev \
  --workspace <exact-package-name> \
  --include-workspace-root=false
pi install "$PWD/extensions/<exact-directory>"
```

Multiple explicitly selected workspaces may be prepared in one npm command by repeating `--workspace`. Register each selected extension path separately after the complete preparation succeeds.

guidepin is not a root-selective installation option: its manifest exposes no standalone Pi resources. Register the aggregate to load both its reminder hook and its goal-management skill.

If the root package exposes an extension-owned verified checkout-install script for the selected extension, prefer that script over duplicating its special prerequisites and checks. Read the script and its owning test before use. Do not run both paths.

### Extension-root local

```bash
cd /absolute/path/to/jeito/extensions/<name>
npm install --omit=dev
pi install "$PWD"
```

Within an npm workspace, running npm from the extension root selects that workspace. Verify the current npm version and clean Git diff rather than assuming every package manager behaves identically.

### Project-local registration

`-l` writes `.pi/settings.json` in the command's current project. Do not run it from the suite or extension checkout unless that checkout is intentionally the consuming project. From the approved consumer project:

```bash
cd /absolute/path/to/consumer-project
pi install /absolute/path/to/prepared/package -l --approve
```

Use `--approve` only after the user explicitly trusts that project for this command. npm preparation still runs in the suite/extension checkout first; only Pi registration runs from the consumer project.

Before execution, state network downloads, generated ignored paths, configuration left untouched, expected duration when evidence exists, restart requirement, and removal command. Obtain explicit approval for the shown transaction.

## 5. Execute preparation before registration

Run the approved npm preparation and wait for its real exit status. On failure:

- preserve stdout/stderr needed for diagnosis without exposing secrets;
- confirm Pi did not receive a new registration;
- diagnose the owning package lifecycle;
- do not fall through to `pi install`;
- do not substitute global packages, PATH fallbacks, or startup repair.

After npm succeeds, run only the selected extension's existing readiness check when one exists. Do not create empty setup ceremony for packages with ordinary JavaScript dependencies and no external runtime.

Then invoke `pi install` with the approved scope. Report the exact source Pi persisted and tell the user that local registration points to the editable checkout, which must remain at that path.

## 6. Verify and hand off

Verify only the installed boundary:

- `pi list` contains the approved source and scope;
- selected package resources resolve from the intended checkout or managed clone;
- no unselected extension lifecycle marker/runtime appeared;
- required extension-local readiness files exist when the package owns them;
- aggregate and individual ownership do not overlap;
- the checkout has no unexpected source diff;
- restart guidance is explicit.

After restart, hand off rather than duplicating extension policy. Re-read effective aggregate and selected extension skill resources, setup documentation, and `SKILL.md` descriptions; invoke the exact extension-owned skill whose declared purpose matches the unresolved machine, project, provider, diagnosis, or repair task. Report that source path and purpose. If no extension-specific onboarding remains, say so. Never infer a skill name from an earlier jeito release.

## 7. Repair or remove without deleting user source

For a prepared local checkout, in-place repair repeats the owning npm preparation/readiness check only after every consumer of that loaded tree is stopped, then restarts adopters. A separately prepared successor follows the live-safe A → B flow below; do not require unrelated sessions to stop or add a duplicate package entry.

Remove the exact registered source through Pi:

```bash
pi remove /absolute/path/to/package
pi remove git:github.com/alehdezp/jeito@<immutable-ref>
```

For project-local registration, run `pi remove /absolute/path/to/package -l --approve` from the same trusted consumer project. Local removal changes Pi registration only; it does not delete the checkout, user edits, `node_modules`, or extension-local generated runtimes. Offer generated-state cleanup separately, name every target, and require explicit approval.

### Move, update, or switch the effective owner (A → B)

Keep runnable owner A until staged successor B is verified. Stage B in a separate directory without touching A — staging and read-only verification need no process stops. Fully prepare path B through its manifest-owned lifecycle and readiness check first.

Before previewing any change, resolve effective ownership: `pi list` plus read-only inspection of both settings scopes, plus automatic-discovery directories and aggregate allowlists. A checkout under automatic discovery can load with no `packages` entry, so `pi remove <oldpath>` alone is not an adequate deactivation plan. When the aggregate stays installed, exclude its overlapping extension/skill resources explicitly so the standalone copy is the sole effective owner; a whole-aggregate switch is the other option. Leave unrelated suite resources and host defaults untouched. Use supported `pi config`, `pi install`, and `pi remove` controls only — never rewrite settings files directly — with backups and explicit confirmation before actual changes.
If the same checkout is both registered and automatically discovered, inspect both activation routes. A top-level autoload exclusion alone does not override an enabled package resource in Pi `>=1.5.0` (`1.6+` recommended). Filter the registered aggregate to retain only the approved non-overlapping resources, account for any remaining automatic route, and re-resolve the effective paths before activation; one disabled checkbox or one removed registration is not proof of a single owner.

Then switch the sole effective owner in this order — the installer only adds B, it never removes A:

```bash
pi remove /absolute/path/A
pi install /absolute/path/B
pi list
```

For project-local scope, run both commands from the approved consumer project with `-l --approve`; never substitute an extension installer that registers globally. Removing A (or disabling its overlapping resources) before registering B prevents duplicate owners. Coordinate the transition as one activation: registration is not atomic, so allow no Pi startup or reload between the two commands. Verify effective discovery and settings resolve to one selected owner, then fully restart adopters and verify their loaded paths and actual tools. Same-path reload retains native handles; fresh-process A/B adoption is the verified operating procedure, not a claim that every unrelated session must stop. Never leave A and B enabled across restart. If B activation fails, remove/exclude B and restore retained verified A in the original scope. Quiesce old-version writers before enabling new-version maintenance of the same store; mixed-version maintenance is unproved. An addon-mapping snapshot is not a complete consumer inventory. In-place replacement is a controlled alternative only when all consumers of that tree are stopped first.

Rollback is available only when path A still exists and passes its preparation/readiness contract. If A is missing, report rollback unavailable instead of recreating a path, symlink, or guessed checkout.

## 8. Host-owned suite configuration

Applying `config/SYSTEM.md`, `config/APPEND_SYSTEM.md`, or `config/tool.yaml` — or enabling `codemode` in `~/.pi/agent/settings.json` — is separate from package installation. Standalone extension installation never applies aggregate defaults, and declining any host edit is a healthy no-op.

### Enabling `codemode` on stock Pi

Stock Pi disables `codemode` by default. Inspect `${PI_CODING_AGENT_DIR:-~/.pi/agent}/settings.json` read-only: if `"codemode": { "mode": "on" }` is missing, propose adding it (after preview, timestamped backup, and explicit confirmation) so `jeito`'s `codemode` bridge activates after restart.

### Seeding vs. preserving `~/.pi/agent/SYSTEM.md` and `APPEND_SYSTEM.md`

- **Fresh machine (no active `~/.pi/agent/SYSTEM.md` or `APPEND_SYSTEM.md`):** read `config/SYSTEM.md` and `config/APPEND_SYSTEM.md`, preview the proposed files, obtain explicit confirmation, and write them atomically while keeping all `<!-- section: <id> -->` markers intact so future updates remain diffable via `/prompt status`, `/prompt diff`, and `/prompt edit`.
- **Existing `~/.pi/agent/SYSTEM.md` or `APPEND_SYSTEM.md`:** never overwrite blindly. Run `/prompt status` and `/prompt diff` (or `node scripts/activate-live.mjs --reconcile-append-system` in default dry-run mode). Preserve every user-owned `<!-- section: user:* -->` and kit-owned `<!-- section: kit:* -->` block and deliberate local customization, then apply only with exact diff preview, timestamped backup, and explicit confirmation (`node scripts/activate-live.mjs --apply --reconcile-append-system`).
- **Tailoring `<!-- section: user:model-routing -->`:** use `config/user-sections.example.md` as the template rather than copying maintainer-specific provider/model names. Inspect the user's actually authenticated providers and available models read-only (`ctx.modelRegistry` / `pi list` / configured provider auth — never print API keys or tokens) and populate `<!-- section: user:model-routing -->` strictly with models the user genuinely has access to.
- **Three Setup Profiles (Previewed, Backed Up, Confirmed):**
  1. **`Core Standalone`:** All 10 MIT first-party extensions (`idle-hibernate` exits in `<0.01ms` outside supervised Herdr TUI panes), zero API keys, zero third-party companions (`ego.*` cards auto-hide when `ego-browser` is absent). Optionally omit `<!-- section: context-hygiene -->` if declining `billion-context`.
  2. **`T3 + Terminal Power`:** Adds the portable `bin/pi` launcher (non-TTY `$SHELL -ilc 'env -0'` env hydration for T3 Code across `zsh`/`fish`/`bash` + V8 memory flags + `pi-sup` idle hibernation), Pi `1.7+` native `"retry": { "enabled": true, "maxRetries": 10, "baseDelayMs": 1000, "maxAgentDelayMs": 450000, "provider": { "maxRetryDelayMs": 450000 } }` (eliminating `@monotykamary/pi-retry`), `billion-context` via its prebuilt release `.tgz` (`npm:billion-context@https://github.com/alehdezp/billion-context/releases/download/v0.1.218-jeito.1/billion-context-0.1.218-jeito.1.tgz`) with `"compaction": { "enabled": false }` in `~/.pi/agent/settings.json` (while `extensions/shell/context-usage-guard.ts` protects T3 `get_session_stats` in memory with zero `node_modules/` edits), and `/skill:port-session-to-t3` + `/skill:continue-session-in-worktree`.
  3. **`Full Cofounder Replica`:** Adds `ego-browser` (detected dynamically with 0% nerf), `pi-cache-optimizer`, `pi-context-view`, `pi-herdr-agents`, optional `OPENROUTER_API_KEY` for `s1.*`, `egm-*` skills, and `/skill:jeito-upstream-sync` (`scripts/upstream-sync.mjs`).

### Standard host-file transaction (both `APPEND_SYSTEM.md` and `tool.yaml`)

For each requested file:

1. read the shipped and active current files;
2. show the complete proposed change (or section-ID diff) and explain behavior affected;
3. create an exact timestamped backup when modifying an existing file;
4. obtain explicit confirmation;
5. write atomically with appropriate permissions;
6. verify current bytes and report rollback.

For tooltap work, a change to `config/tool.yaml`, its routing contract, or runtime configuration semantics always includes reconciling the active `~/.pi/agent/tool.yaml` in the same delivery. Repository/template validation alone is not live completion. If the user declines the exact host edit, report the implementation as not yet active; otherwise verify it after restart before calling the migration complete.

## Completion report

```text
journey and scope:
checkout or managed source:
selected packages:
preparation command and exit:
registration command and persisted source:
resources/runtime verified:
overlap check:
configuration changed or untouched:
extension skill handoff:
restart required:
rollback/removal command:
remaining unverified platform or release boundary:
```
