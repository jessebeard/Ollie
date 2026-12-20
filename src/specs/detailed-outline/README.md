# Detailed outline — `detailed-outline.xml`

This directory holds the **detailed outline**: a function-level, structured map of the
Ollie source tree, generated from per-batch segments and assembled into one
line-numbered XML artifact. It is a review artifact — it is never a source of truth for
the code (read the source; the outline describes it).

```
src/specs/detailed-outline/
├── detailed-outline.xml   # the artifact (committed)
├── manifest.json          # batch manifest — provenance, per-file sha256 (committed)
└── README.md              # this document (committed)
```

Everything derived except the manifest — segments and work-orders — lives gitignored under
`.agents/outline/` and is never committed. The batch manifest (`manifest.json`) is committed
here alongside the artifact as its provenance record: per-file sha256 hashes, the build
commit, and the batching policy. `npm run outline:check:ci` works from any fresh checkout
(because the manifest it verifies against is itself committed) — this is the gate CI runs.
The full `npm run outline:check` additionally re-validates the local gitignored segments.

## Purpose

- `src/specs/outline.xml` is the **file-level** map: one entry per source file.
- `detailed-outline.xml` is the **function-level** map: every exported and internal
  function, class, constant, import, module-level variable, internal variable, and
  structural invariant — each with its source declaration line, all in prose.
- The two together let a reviewer, agent, or tool answer "what does this file do and
  how?" without reading the file, and let the pipeline detect when the map no longer
  matches the sources.
- Coverage matches `outline.xml` exactly: 84 files (82 documented + 2 summary-only),
  `app/` intentionally excluded, `src/vendor/argon2/LICENSE` and
  `src/vendor/argon2/wasm-binaries.js` never read or fully documented.

## Schema

Prose-only XML. No raw code samples, no source excerpts, no `<code>`/`<pre>`/`<script>`
tags. Signatures are single-line XML **attributes**; prose lives in character data.

### Root

```xml
<detailed-outline version="2.0" generated-at="..." commit="..." sources="src/specs/outline.xml" policy="target=... max=... files=...">
```

carries a `<provenance>` block: `<generated-at>`, `<commit>`, `<source>`, `<policy>`,
`<files>`, `<loc>`, `<exports>`. The provenance records the commit the outline was
built from; a commit mismatch or stale source hash = stale artifact.

### `<file>`

One per documented file, in `outline.xml` order.

```xml
<file name="file.js" path="src/relative/path/file.js" loc="N">
```

- `loc="N"` — source line count. **Assembly-derived**: the assembler computes it from
  the source. Mappers must not write it (the validator warns).
- Summary-only files (the two vendor resources) instead carry
  `summary-only="true"` and only `<module-summary>` — never read in full, never
  documented as code.
- `<file>` comments (`<!-- batch-NN · layer · N file(s) -->`) separate batches for
  readability.

### File children (all required, in this order)

1. `<module-summary>` — prose-only paragraph: what the module is for.
2. `<imports>` — one `<import from="...">named imports + one-word description</import>`
   per import statement. May be empty but must be present.
3. `<variables>` — `<variable name="ID">prose</variable>` per module-level variable.
   `name` is required. `<none/>` for a module-level list with no variables
   (honest-empty marker, never mixed with real children).
4. `<functions>` — one `<function>` per top-level exported function/class/const plus
   every named internal function. Barrel files (`index.js`) document the barrel file
   itself as one `<function>`.
5. `<invariants>` — one `<invariant>prose</invariant>` per true structural invariant.
   Must contain at least one `<invariant>` — no `<none/>` marker here.
6. `<exports>` — self-closing `<export name="ID"/>` per exported symbol (name required,
   no prose). `<none/>` allowed for empty export lists only (e.g. a file with no named
   exports); never mixed with real `<export>` children.

### `<function>`

```xml
<function name="idctPureRef" kind="export" signature="export function idctPureRef(coefficients)" returns="[Float32Array, null] | [null, Error]" line="37">
```

- `name` (required) — identifier as written in source. Class members use
  `ClassName.member` dotted names; class-declaring files use `kind="class"`.
- `kind` — one of `export | internal | constant | class | async`.
- `signature` — exact source signature, single-line, XML-escaped.
- `returns` — the return shape, single-line, XML-escaped.
- `line="N"` — assembly-derived 1-based declaration line. The assembler computes it
  from the source (dotted class-member names resolve by basename scoped to the
  class declaration). Unresolvable names (unnamed inline callbacks, barrel
  pseudo-functions) carry no `line` attribute and produce an assembly note. Mappers
  must not write `line` (the validator warns).
- `<description>` — prose.
- `<algorithm>` — prose: what the function does and why (not step-by-step code).
- `<internal-variables>` — `<variable name="ID">prose</variable>` per real local
  variable; `<none/>` when the body has no meaningful local variables.
- `<api-notes>` — prose: call-site conventions, constraints, gotchas.

### The `<none/>` marker

A single self-closing `<none/>`, alone in the list, honestly meaning "this list is
genuinely empty". Rules: no attributes, no prose, never mixed with real children,
only valid in `<variables>`, `<internal-variables>`, and `<exports>` — never in
`<invariants>` (must always have ≥1 item) or the prose-only sections.

### What the validator rejects

Structural errors (fail assembly): prose paragraphs instead of structured children;
missing `<imports>`/`<variables>`/`<functions>`/`<invariants>`/`<exports>` sections;
`<variable>`/`<internal-variables>`/`<export>` children missing `name`; `<export>`
carrying prose; raw `<code>`/`<pre>`/`<script>` tags; malformed XML; a file present
in the segment but not in its batch (or vice versa); an exported symbol appearing
as neither `<function>` nor `<export>`; a barrel file with no `<function>`.
Warnings (non-fatal): `line`/`loc` attributes hand-written by the mapper; an export
documented via `<export>` only (barrels expect this; others are flagged).

## How to update it

The artifact is a rebuild of the mapper's per-batch output, and it can only be
regenerated through the pipeline below. Never hand-edit the XML.

1. **Refresh the manifest.** `npm run outline:partition` — re-reads
   `src/specs/outline.xml`, verifies no drift (missing-on-disk / not-in-outline),
   re-packs files into ≤2-file batches, writes `manifest.json` (here, committed) and
   one work-order per batch under `.agents/outline/`.
2. **Regenerate the segments.** Dispatch `outline-mapper` (via the
   `outline-dispatch` tool, project agents) — one batch per call, one agent at a
   time. Each mapper writes `.agents/outline/segments/<batch-id>.xml`.
3. **Validate each batch.**
   `npm run outline:validate -- .agents/outline/segments/<batch-id>.xml` — non-zero
   exit means do not proceed; re-dispatch or fix (one pass at most) and re-validate.
4. **Assemble.** `npm run outline:assemble` — freshness-checks every batch against
   the manifest hashes, validates all segments, injects assembly-derived line
   numbers, and writes `detailed-outline.xml` with a provenance block.
5. **Verify freshness.** `npm run outline:check` — hash-compares every batch file
   against `manifest.json` and re-validates. Exit 0 = current; exit 1 = stale.
   CI runs `npm run outline:check:ci`, which does the same hash comparison plus
   artifact XML well-formedness without needing the local segments.

Rules of the pipeline:

- Never read or fully document `src/vendor/argon2/LICENSE` or
  `src/vendor/argon2/wasm-binaries.js` — they are summary-only. `partition.mjs`
  already excludes them from the read set.
- Never edit any source file under the pipeline. Source edits belong to other tasks.
- Never hand-write `line`/`loc` — the assembler computes them.
- Barrels: at least one `<function>` per barrel file (the barrel itself).
- New source files: add the entry to `src/specs/outline.xml` first, then re-run the
  whole pipeline.
- The artifact is only valid for the commit it was built from — the provenance block
  records it; a changed commit or hash mismatch means stale.

## Checking tools

All tools are zero-dependency Node scripts under `scripts/outline/`.

| Tool | What it does |
| --- | --- |
| `scripts/outline/partition.mjs` | CLI (`npm run outline:partition`). Parses `outline.xml`, checks drift, re-packs the 82 documented files into batches, writes `manifest.json` (committed, in this directory) + work-orders. |
| `scripts/outline/lib/sources.mjs` | Shared facts: parses `outline.xml`, computes per-file LOC / named exports / sha256, enumerates `.js` files on disk. |
| `scripts/outline/lib/xml-check.mjs` | Hand-rolled XML well-formedness check (tag pairing, quotes, entity shape) — no XML parser dependency. |
| `scripts/outline/lib/segment-validator.mjs` | Structural validator: requires every file section, every structured child, `<none/>` contract, export cross-check against source, barrel rule. Never mutates anything. |
| `scripts/outline/validate-segment.mjs` | CLI wrapper for the validator (`npm run outline:validate -- <segment>`). |
| `scripts/outline/lib/line-numbers.mjs` | `resolveFunctionLines()` — finds declaration lines for a function name (dotted class members scoped to the class, generators, static fields, named IIFEs); `injectLineNumbers()` — adds `line`/`loc` to a file body, warns on unresolvable names (unnamed inline callbacks, barrels). Never writes attributes the mapper didn't earn. |
| `scripts/outline/assemble.mjs` | CLI (`npm run outline:assemble` / `outline:check` / `outline:check:ci`). Freshness (sha256 manifest vs disk), per-batch validation, line-number injection, provenance block, atomic-ish write. `check` is read-only and needs local segments; `check-ci` is the fresh-checkout gate (manifest hashes + artifact XML). |

The full check is one command:

```bash
npm run outline:check
```

Exit 0 = the committed artifact matches the current sources and is well-formed.
Exit 1 = stale or invalid — rebuild via the pipeline above.

## What is committed

| Path | Committed |
| --- | --- |
| `src/specs/detailed-outline/detailed-outline.xml` | yes — the artifact |
| `src/specs/detailed-outline/manifest.json` | yes — the batch manifest (provenance: per-file sha256, build commit) |
| `src/specs/detailed-outline/README.md` | yes — this document |
| `.agents/outline/` (segments, work-orders) | no — gitignored, rebuilt per pipeline run |
