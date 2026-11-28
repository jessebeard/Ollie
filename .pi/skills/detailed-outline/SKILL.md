---
name: detailed-outline
description: Build and maintain src/specs/detailed-outline/detailed-outline.xml — a structured, function-level XML map of the Ollie source tree (line-numbered, broken-down lists, no raw code). Use when asked to generate / refresh the detailed outline, or when .agents/outline/ or detailed-outline.xml is stale.
---

# Detailed-outline pipeline

Use this skill when working on `src/specs/detailed-outline/detailed-outline.xml`. It is not a generic "generate docs" skill — it is a specific pipeline with a hard contract: prose-only XML, no code samples, no source edits.

## Inputs / orientation (read first)
1. Read `src/specs/outline.xml` — the file-level spec map. The detailed outline covers exactly the same 84 files (84 entries; app/ is intentionally excluded).
2. Read `scripts/outline/partition.mjs` (batching policy) and `scripts/outline/assemble.mjs` (final assembly) to understand the contract.
3. Check `git log` for commits touching `src/` since the last successful assembly — the outline is only valid for the commit it was built from.
4. Check freshness: `npm run outline:check` — exit 0 means the committed XML matches the current sources. Exit 1 means it is STALE — refresh it.

## Pipeline (in order)
1. `npm run outline:partition` — re-reads outline.xml, verifies drift (missing-on-disk / not-in-outline), re-packs files into ≤2-file batches, writes `src/specs/detailed-outline/manifest.json` (committed) + one work-order per batch under `.agents/outline/`.
2. Dispatch `outline-mapper` (via the `outline-dispatch` tool, project agents) — ONE task per call, one agent at a time (single-GPU host). The mapper writes `.agents/outline/segments/<batch-id>.xml`.
3. `npm run outline:validate -- .agents/outline/segments/<batch-id>.xml` — per-segment validator. Non-zero exit = do NOT proceed; fix (re-dispatch that batch once or twice) then re-validate.
4. Repeat for every batch. Keep a running count of segment status; the validator is the only gate that decides "done".
5. `npm run outline:assemble` — validates + freshness-checks all segments, then writes `src/specs/detailed-outline/detailed-outline.xml` with a provenance block.

## XML schema (assembly-time line numbers)
Segments (`.agents/outline/segments/<batch-id>.xml`) carry the content; the assembler injects `loc="N"` (source line count) on `<file>` and `line="N"` (1-based declaration line) on each `<function>` — mappers never write those attributes (the validator warns if they do).

Per-file structure (`<file name path>` in work-order order):
- `<module-summary>` — prose-only paragraph.
- `<imports>` — one `<import from="...">named imports + one-word description</import>` per import statement (may be empty, must be present).
- `<variables>` — `<variable name="ID">prose</variable>` per module-level variable (name required).
- `<functions>` — one `<function name kind signature returns>` per top-level exported function/class/const plus every named internal function, with `<description>`, `<algorithm>`, `<internal-variables>` (`<variable name="ID">prose</variable>` per real local, name required), and `<api-notes>` (all prose). `kind` = export|internal|constant|class|async. `signature`/`returns` single-line, XML-escaped.
- `<invariants>` — one `<invariant>prose</invariant>` per true structural invariant.
- `<exports>` — one self-closing `<export name="ID"/>` per exported symbol (name required, no prose).

The validator (`scripts/outline/lib/segment-validator.mjs`) rejects prose paragraphs instead of structured children: bare `<variables>`/`<invariants>`/`<exports>`/`<internal-variables>` text is an error. Barrels (`index.js`) get one `<function>` documenting the file.

## Rules
- **Concurrency is 1.** The host has a single GPU and the user's standing instruction is one agent at a time. Never issue more than one task per `outline-dispatch` call. Do not raise the cap via `OUTLINE_MAX_CONCURRENCY` without explicit user approval.
- **Never read `src/vendor/argon2/wasm-binaries.js` or `src/vendor/argon2/LICENSE` in full** — they are summary-only entries. `partition.mjs` already excludes them from the read set.
- **Subagent output goes to disk, not through the channel.** Agents write segments; tools never parse large output. Validate via the filesystem, not by reading the XML.
- **Prose only, no raw code.** Segments must not contain source excerpts or code blocks. Structured lists (`<variable>`, `<invariant>`, `<export>`, `<import>`) are required everywhere prose paragraphs were allowed before; signatures are XML attributes, single-line, XML-escaped.
- **Do NOT edit any file under `src/` during the pipeline.** Source edits belong to other tasks. The pipeline only reads.
- **Do NOT commit without human approval** — the XML is a review artifact.

## Maintenance
- Stale detection: `npm run outline:check` (hash-compares every batch file against manifest.json). Re-run the pipeline if stale. CI runs `npm run outline:check:ci` — same hash comparison plus artifact XML, no local segments needed.
- New source files: add to `outline.xml` first (anchor-based insertion, see the existing entries), then re-run the pipeline.
- The manifest (`src/specs/detailed-outline/manifest.json`) is committed with the artifact (provenance: per-file sha256, build commit); only segments and work-orders are gitignored (`.agents/outline/`). Committed: the XML, the manifest, and the directory README.
