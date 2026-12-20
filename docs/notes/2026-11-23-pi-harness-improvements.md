# pi harness — improvements for Ollie audit work

Context: this repo is 21,745 lines of src/ + app/ + scripts/ in a strict-dependency-layered, Result-tuple-typed, browser-target codebase with a 149-file test suite and 6 prior audit docs. The audit workflow (via `.pi/skills/ollie-audit/SKILL.md`) runs in ~5 stages. This file lists concrete pi-harness gaps and fixes, ranked.

All facts verified against `docs/` in the installed pi release (v1.6.0). Each recommendation is actionable; the first three are the highest value.

---

## Highest-value recommendations

### 1. No persistent memory store — curated knowledge vanishes between sessions
**Gap:** pi has skills, prompt templates, context files (AGENTS.md/SYSTEM.md), extensions, sessions, themes — but **no explicit, curated, appendable memory file**. The nearest things (AGENTS.md) are read once at context-build time and are expected to stay current; session JSONL is opaque and unindexed. My `AGENTS.md` + `docs/notes/2026-11-23-architecture-map.md` + `.pi/skills/ollie-audit/SKILL.md` are three hand-maintained files that must be kept in sync manually. There is nothing that says "the repo has changed since the notes were written — re-verify."

**Suggested fix (pi-side):** a `.pi/memory/` directory (or a small extension hooking `session_start`) that loads a curated `MEMORY.md` into context, with frontmatter (`last-verified: <date>`, `source-commit: <sha>`), plus a documented "memory review" slash command (`/audit-notes`) that lists staleness (commits since `last-verified`, files changed since). Fallback: extend the existing AGENTS.md convention with a `## Staleness` section updated by the audit skill.

**What pi already does right:** context files are discovered up the parent chain and applied on every run; `.pi/` is project-scoped and trust-gated; extensions can inject instructions at session start. The gap is purely the *memory artifact*, not the plumbing.

### 2. Skills are discovered but not *verified* — and the audit skill has no "freshness" or "baseline" gate
**Gap:** skills load lazily (name + description advertised at startup, full instructions loaded on demand). The audit skill I wrote (`.pi/skills/ollie-audit/SKILL.md`) instructs the model to run baseline commands, but pi itself gives the model no way to know whether the audit skill was loaded, what it was invoked with, or whether the baseline it ran matches the current HEAD (`git rev-parse HEAD` is not recorded anywhere).

**Suggested fix (pi-side):**
- `/skill:name` force-loads the skill — already supported; the skill description should state "run `git rev-parse HEAD` first and record it in the audit report" so findings are anchored to a commit.
- Add a session-start diagnostic that warns when the current HEAD differs from the `last-verified` SHA recorded in the audit notes / skill frontmatter — i.e., a "stale audit notes" warning akin to `/reload` diagnostics. This is a real, small, useful pi feature: context files + skills are *not* auto-invalidated, so audit work silently anchors to stale notes.

### 3. No project-level slash command surface for the audit workflow
**Gap:** the audit is a 5-stage, sequential, gated workflow (baseline → trust-boundary → wires → concurrency → UI → tests). pi's slash commands are either built-ins (`/session`, `/compact`, `/share`…), extension-registered, or prompt-template expansions — none of which gives the model a clean "run the audit against this branch and write the ranked report" invocation. Skills carry instructions but not *arguments* in a structured, type-safe way.

**Suggested fix:** add a prompt template `ollie-audit` (`.pi/prompts/ollie-audit.md`) whose frontmatter declares a typed argument (`branch`, `since-date`, `focus: crypto|ui|tests|all`) and whose body says "run the `ollie-audit` skill with these inputs and produce the ranked report." That turns the skill into a callable, argument-driven workflow — the current setup has the skill but no way to *invoke it with parameters* without writing a long user message each time.

---

## Medium-value

### 4. No deterministic replay / seed control for audit baselines
**Gap:** `npm test` uses `PBT_SEED=20260823` in CI (deterministic) but a plain `npm test` uses `Math.random()`/`Date.now()` defaults (`scripts/fuzz.mjs:61`, `app/vault.js:148`, and 71 test files). Audit work wants to re-run baselines identically; pi has no `--seed`-style session-scoped env injection. The skill must tell the model what the baseline env is.

**Suggested fix:** a `.pi/skills/ollie-audit/baseline.sh` (or documented env note in the skill) that pins `PBT_SEED=20260823`, `CI=1`, and logs `node --version` + `git rev-parse HEAD` to the report header. Pi-side: a `--env VAR=value` passthrough (or a session-scoped env injection in the extension API) would make this first-class instead of a manual prompt.

### 5. Session export/share is manual and unscoped
**Gap:** `/export` and `/share` exist (HTML/JSONL, via Radius or private gist). For audit reports — which contain secrets-adjacent metadata (file names, severities, commit SHAs) — there is no scoping guidance from pi itself; the user is expected to review before exporting.

**Suggested fix:** pi could surface a `/audit-report` slash command that writes the findings to `docs/audits/<date>-audit.md` (repo-local, git-committed, non-public) instead of a gist — a vault-adjacent repo should not push audit output to a public gist by default. This is a settings/workflow guidance gap, not a missing feature: recommend `sessionShareDestination: gist` is never used for this repo, and prefer repo-local report files.

### 6. Context-file discovery has no staleness marker (see #2, restated as a pi extension)
**Gap:** `AGENTS.md` and context files are read every run but never re-evaluated. A 21k-line repo's notes (`docs/notes/…`) go stale silently.

**Suggested fix:** pi extension on `session_start` that (a) warns when the repo HEAD differs from the `last-verified` SHA recorded in `docs/notes/*.md` frontmatter, (b) optionally re-prompts for a fresh baseline run. Cheap, high-leverage for audit work.

---

## Nice-to-have

- **Tool-output budgets for big reports.** pi's `codemode`/`searchTools` BM25 caps results at 8 (limit configurable); audit work reads 100–200KB of context files. A `searchTools(query, { limit: 20 })` default for audit mode would reduce back-and-forth.
- **`--print` mode for headless CI runs.** `pi --print` runs one-shot; the audit is a good candidate for `pi --print --mode json "run ollie-audit on this branch"` in CI so results can be archived as JSONL. Not documented anywhere — recommend adding to the skill.
- **Structured finding output.** pi has no "emit a structured artifact" mode (e.g. `[{severity, file, line, fix}]`); the audit skill currently asks for a ranked markdown list, which is hard to diff/compare. A JSON schema template in the skill (or a small `scripts/` helper) would make before/after audits scriptable.
- **`enableSkillCommands: false` for the audit skill.** Keep the audit skill visible-but-force-invocation only (`disable-model-invocation: true`)? Actually the opposite: leave it loadable by the model but add an explicit `/ollie-audit` command gate (prompt template) so an accidental auto-load doesn't run a slow 40-minute baseline mid-session.

---

## What pi does well for this workflow (do NOT re-report)

- **Lazy skill loading** keeps the audit skill's 100+ lines out of every turn's context until it's needed (only name + description advertised).
- **Project trust gating** on `.pi/` resources — audit skills that instruct the model to run scripts are correctly gated behind project trust; `/trust` is documented.
- **Context-file parent-chain discovery** — my `AGENTS.md` + `docs/notes/` are discovered from anywhere below the repo root.
- **Extensions + session events** (`session_start`, `session_before_switch`) give a real hook point for the staleness warning (#2/#6).
- **Sessions are persistent + exportable** without secrets — the session log is JSONL, grep-able, and `/export` produces HTML for sharing.

## Concrete starter checklist for this repo
1. Add the prompt template at `.pi/prompts/ollie-audit.md` (see #3) — 15 minutes.
2. Add `last-verified`/`source-commit` frontmatter to `AGENTS.md` and `docs/notes/…` (see #1) — 10 minutes.
3. Pin `PBT_SEED=20260823` in the `ollie-audit` skill (see #4) — 5 minutes.
4. Recommend the repo owner never use `/share` on sessions that touch audit reports (see #5) — no code change.
5. File an issue/suggestion for a `/memory` or audit-staleness command (see #1/#6) — pi-side feature request.
