# Dependency-Verification Harness

A golden-baseline harness that verifies markdown fidelity and the non-editor
seams (frontmatter parsing, file search ranking, table column widths, list keymap,
slash insertion, find/replace, link editing, table alignment, image width,
placeholder rendering, @-mention insertion) across dependency changes. It exists so a maintainer can run one command before and after any
dependency bump and attribute a fidelity regression to one specific version
change instead of a vague suspicion. Introduced for the upgrade sweep in
issue #64 (harness tickets: #65, #66), and intended to outlive it.

## How to run

```bash
npm run roundtrip            # check: run the corpus, diff against goldens
npm run roundtrip:update     # re-capture goldens (do this only deliberately)
npm run verify:vscode-floor  # run the extension on the engines.vscode floor
```

The check exits non-zero on any diff, missing golden, or error, so it can
gate a commit or CI job. The runner rebuilds itself from current source each
time (`esbuild.harness.config.js` → `out/harness/roundtrip.js`, a transient
build artifact), so it always measures the tree you are on.

## What the harness observes

One seam: the public string-in / string-out boundary. Each corpus document
goes through exactly the load/save path the webview uses:

1. `parseContent()` splits frontmatter from the body
   (`src/utils/frontmatter-parser.ts`).
2. The body is handed to a Tiptap editor built with the markdown-relevant
   extension set from `initEditor()` in `src/webview/main.ts`, via
   `new Editor({ content, contentType: 'markdown' })`, followed by the same
   post-parse `transformTableCellsAfterParse()` call the webview makes.
3. The document is serialized back with `editor.getMarkdown()` and frontmatter
   is reattached with `reconstructContent()`.

Assertions never touch editor internals, node structures, decoration sets or
plugin state. Those are exactly the things a dependency upgrade is expected to
rearrange; a test that breaks while the markdown stays identical is a false
alarm and would be deleted rather than trusted. The only thing compared is
the serialized string against `harness/golden/`.

## The corpus

Two sources, combined:

- `fixtures/synthetic/` — one feature per file: headings, multi-line table
  cells, tables containing lists, nested task lists, alert blocks, mermaid
  diagrams, code blocks with language annotations, frontmatter in its
  supported forms (standard, implicit, empty, comment-only), wiki links,
  file mentions, images with awkward paths, link and image destinations
  that need escaping, and page breaks.
- Real repository documents — every top-level `*.md`, enumerated at run
  time (`docs/internals/` was part of the corpus until the internals docs
  were retired in favour of comments at the code site). Long-form documents catch
  cross-feature interactions that single-feature fixtures cannot. A new repo
  document appears as a `MISSING` golden until you capture it.

Goldens live in `harness/golden/` mirroring the corpus layout. The committed
baseline was captured on the pre-upgrade dependency tree, before any version
in the sweep moved. Add a fixture by dropping a `.md` file into
`fixtures/synthetic/` and running `roundtrip:update`.

**Defect fixtures record broken output on purpose.** The four fixtures
`list-continuation-underindented.md`, `heading-after-list.md`,
`table-cell-code-span-pipe.md` and `table-column-widths.md` exist to pin the
four markdown defects that the Tiptap upgrade in issue #67 must fix. Their
goldens were captured on Tiptap 3.26.0 and are expected to contain the
broken output (lost continuation characters, an absorbed heading, a split
table column). Do not "repair" those goldens. When #67 moves the version,
these fixtures should diff, and each diff is classified there as an
intended fix.

`table-column-widths.md` is the exception in that group: it never diffs,
because GFM has no width syntax and the serialized string cannot express
whether widths parsed. It stays as a corpus document, and the actual width
question is answered by the table column-width seam described below.

## The seams

Besides the corpus, `npm run roundtrip` runs one golden per seam:

| Seam | Golden | Observes |
| --- | --- | --- |
| `frontmatter-seam.ts` | `seams/frontmatter.txt` | Frontmatter parse/reconstruct fidelity and `validateYaml` verdicts |
| `filesearch-seam.ts` | `seams/file-search.txt` | File search ranking; diacritic ordering is a recorded measurement, not a verdict |
| `table-colwidth-seam.ts` | `seams/table-colwidth.txt` | `<colgroup>`/`<col width>` and cell `colwidth` parsing |
| `placeholder-seam.ts` | `seams/placeholder.txt` | Placeholder DOM writes per keystroke (the flicker measurement) |
| `filemention-seam.ts` | `seams/file-mention.txt` | `insertFileMention()`: the @-mention insert stays inline, and escaping happens on save |
| `crlf-seam.ts` | `seams/crlf.txt` | `normalizeLineEndings()`: the document's own line endings survive a save |
| `list-keys-seam.ts` | `seams/list-keys.txt` | `ListKeymapExtension`: Tab/Shift-Tab on list items, sub-list type, typed-marker absorption, table-cell fallthrough. Five of its eight cases change if the extension is removed; the other three are regression guards over upstream behaviour |
| `slash-seam.ts` | `seams/slash.txt` | `executeSlashCommand()`: the node and markdown each of the 17 menu entries produces on an empty document. All 17 lines change if the insert command is broken (#114) |
| `replace-seam.ts` | `seams/replace.txt` | `replaceCurrent()` / `replaceAllMatches()` / `setCaseSensitivity()`: document text after each. Breaking replace moves 16 lines; breaking only the case toggle still moves one, so the toggle is pinned in its own right (#115) |
| `link-edit-seam.ts` | `seams/link-edit.txt` | `applyLinkEdit()`: the markdown the inline link editor writes back, including a path with spaces wrapped in `<...>`, an empty href unlinking, and a linked image. 14 of 51 lines on a broken `applyLinkEdit` (#117) |
| `table-align-seam.ts` | `seams/table-align.txt` | `setTableColumnAlignment()`: the separator row produced for left / center / right / none, on a header table and on a body-row-aligned table. 16 of 63 lines when the function is neutered (#118) |
| `img-width-seam.ts` | `seams/img-width.txt` | How an `<img>` with `width`/`height` parses and serializes now that `MarkdownImage` owns those attributes, and how `align` still does not. Includes the #124 case, a link wrapped around such an image, which was silently dropped before #120 (#120, #124) |
| `math-footnote-seam.ts` | `seams/math-footnote.txt` | Math and footnote nodes: the LaTeX each holds as an ATTRIBUTE, and the markdown it serializes back to. An attribute is not text, which is why the escaper never reaches inside `$...$` (#131) |
| `html-render-seam.ts` | `seams/html-render.txt` | `<details>`/`<summary>` as nodes and `<kbd>`/`<sub>`/`<sup>` as MARKS, plus what each serializes to. Marks are what let a link wrap them, which an atom can never allow (#132) |
| `emoji-insert-seam.ts` | `seams/emoji-insert.txt` | What the picker writes for a `:shortcode:` and that a unicode character already in the file is never rewritten back into one. Verdicts, not measurements (#133) |
| `codeblock-seam.ts` | `seams/codeblock.txt` | Line numbers and wrap are view state, so the fenced block on disk is unchanged by either (#134) |
| `content-sync-seam.ts` | `seams/content-sync.txt` | Which edits the view posts to the host and which it does not: the #111 pair (a keystroke undone inside the debounce window, a document ending in an alert at load), baseline re-anchoring, debounce coalescing, and the extension-update latch read at three moments (#148, #150) |
| `image-path-seam.ts` | `seams/image-path.txt` | What the FILE gets for an image the view displays: a host map change, a rename driven by the plugin, and two nodes pointing at one image. The stale reverse cache that wrote a `vscode-resource` URL into a user's file is case three (#142, #147) |
| `image-insert-seam.ts` | `seams/image-insert.txt` | `image-insert.ts`: the markdown for a picked image (a path with a space wrapped in `<...>` and translated back, an anchor that moves with text typed before it, a cancelled pick) and for downloaded remote images (failed ones keep their URL, duplicates both replaced, prefix-only matches untouched) (#173, #174) |
| `block-keys-seam.ts` | `seams/block-keys.txt` | `BlockKeysExtension`: markdown and caret after Alt+Up/Down and Mod+(Shift+)Enter across paragraphs, headings, code blocks, blockquotes, lists, task lists and tables, plus the two upstream bindings it leaves alone (code-block `exitCode`, `Shift+Enter` hard break). Making a list item move as a top-level block turns the seam red (#178) |

A seam's `run` may return a promise, and the runner awaits it (#150).
`content-sync-seam.ts` is the one that needs it: it reads the extension-update
latch one microtask after the call that raised it, and a microtask cannot be
drained from synchronous code. Two consequences for anyone touching
`roundtrip.ts`: `main()` sets `process.exitCode = 1` on entry, so a seam whose
promise never settles cannot exit 0 having checked nothing, and a seam that
measures a POST COUNT alone will not see a broken latch or a broken debounce,
because `postEdit`'s baseline gate absorbs the extra post. Read the state.

The wave-7 seams (`list-keys` through `img-width`) were committed as SKELETONS,
with their registration lines in `roundtrip.ts`, before the worktrees were cut;
`content-sync` and `image-path` were cut the same way for wave 10. That is the pattern to
repeat: a parallel wave that needs several seams should have them registered up
front, one owner each, so that no branch has to edit the shared seam list. The
same reason is why `esbuild.harness.config.js` reads `test/*.test.ts` from disk
rather than listing entry points.

The file-mention seam is the one seam whose lines are verdicts rather than
measurements: every `yes` in its golden is an assertion, so a `NO` appearing
there is a regression, not a behaviour change to classify.

## Reading a diff after a dependency change

A diff is not automatically a failure; some diffs are the point of an
upgrade. Classify every diff, in the commit message of the bump that caused
it, as exactly one of:

- **Intended fix** — the upgrade repairs known-broken behaviour (the golden
  was recording a bug).
- **Accepted change** — behaviour differs, review concluded it is tolerable
  or desirable; say why.
- **Regression** — fidelity got worse; revert or compensate before landing.

If goldens must move, regenerate them in the same commit as the bump, so each
commit stays self-consistent and revertible.

## Classification record: Tiptap 3.26.0 → 3.30.1 (issue #67)

Recorded when the fourteen directly-used `@tiptap/*` packages moved to
3.30.1. Baseline before the bump: 33 fixtures + 2 seams = 35 passed. After
the bump: 4 diffs, all in the markdown seam; both non-editor seams stayed at
zero diffs. Each diff is classified below.

| Fixture | Diff | Classification | Evidence |
| --- | --- | --- | --- |
| `synthetic/table-cell-code-span-pipe.md` | Cell containing a backtick code span with a pipe split into two columns on 3.26.0 (golden shows the escaped backtick fragments as separate cells and the table widened to 3 columns); on 3.30.1 the pipe stays inside the code span and the row matches the source | **Intended fix** | Golden vs source diff shows the split; new output matches the source row byte for byte |
| `synthetic/heading-after-list.md` | Heading immediately after an ordered list gained blank lines around it | **Intended fix** | 3.26.0 golden emitted `# Top Level Heading...` flush against `2. another ordered item`, unlike the same pattern after bullet lists which already had blank lines; 3.30.1 emits blank lines on both sides, consistent with the other headings in the same document |
| `synthetic/list-continuation-underindented.md` | Continuation line under the two-digit `10.` marker serializes with 1 leading space instead of 2 | **Accepted change** | Upstream changed how it indents continuation paragraphs of ordered-list items. Semantics are unchanged: both `2 spaces` and `1 space` re-parse as a lazy continuation of the same paragraph, and no text is lost. Measured convergence: round 1 → `1 space`, round 2 → `0 spaces`, round 3 identical (fixed point). The other continuation lines in this fixture are byte-identical to the 3.26.0 golden. Note: neither version preserves the original 4-space indent; the upgrade changes the normalization step, not fidelity |
| `repo/AGENTS.md` | One blank line added at end of file after the final table | **Intended fix** | Source `AGENTS.md` ends with table row + blank line (`\|\n\n`); the 3.26.0 golden swallowed that blank line (`\|\n`), while 3.30.1 preserves it, matching the source. Pre-existing normalizations unrelated to this bump (HTML-entity escaping of `&`, one swallowed mid-file blank line) were already recorded in the old golden and did not change |
| `synthetic/table-column-widths.md` | No diff: byte-identical output before and after the bump | **Not evidenced by this harness** | GFM table markdown has no syntax for column widths. The 3.29+ upstream fix parses `<colgroup>/<col width>` from HTML into the editor's DOM/attributes, but that is a rendering concern: both the custom serializer and the upstream one emit plain GFM tables with no width information, so the serialized markdown string cannot change whether widths were parsed or dropped. The string-in/string-out seam is structurally blind to this fix. Issue #67's column-width acceptance box is therefore NOT evidenced here and is deferred to the manual verification checklist in issue #73, as is the placeholder-flicker box (flicker is a rendering/perf behaviour, equally invisible to a jsdom harness with no layout) |

Why the `@tiptap/*` specifiers moved from caret ranges (`^3.26.0`) to exact
pins (`3.30.1`): this repository has no CI and no automated tests beyond
this harness, and the `@tiptap/*` family is the one dependency group that
governs markdown fidelity. Pinning it exactly means a plain `npm install`
can never silently drift onto a newer patch the goldens were never run
against. This is a deliberate decision, not an accident; relax it only
together with a harness run that re-baselines the goldens.

Custom table serializer check (issue #67 acceptance): the
`MarkdownRendererHelpers` type in `@tiptap/core` 3.30.1
(`node_modules/@tiptap/core/dist/index.d.ts`) is byte-identical to the
3.26.0 declaration (24/24 lines, `renderChildren` / `renderChild` /
`wrapInBlock` / `indent`), and `@tiptap/markdown` 3.30.1 still resolves the
hook via `getExtensionField(extension, "renderMarkdown")` and calls it with
`(node, helpers, context)`. The `Table.extend({ renderMarkdown })` wiring in
`src/webview/main.ts` therefore needs no adaptation, and the custom
serializer is retained deliberately (see issue #64: the upstream serializer
flattens lists inside table cells).

## Classification record: js-yaml 4.1.1 → 5.3.0 (issue #69)

Recorded when js-yaml moved to 5.3.0 (exact-pinned, same rationale as the
`@tiptap/*` family above), `@types/js-yaml` was removed from devDependencies
(the package now bundles its own type declarations), both consumers
(`src/utils/frontmatter-parser.ts`, `src/webview/frontmatter.ts`) switched
to namespace imports (`import * as yaml from "js-yaml"` — the package no
longer provides a default export, and that failure is invisible to `tsc`
under `esModuleInterop` and surfaces only at bundle time, hence the
mandatory `npm run build`), and a guard was added that treats frontmatter
consisting only of comment lines and blank lines as valid empty frontmatter
without invoking the loader (js-yaml 5's default YAML 1.2 core schema throws
on an empty document where 4.x returned a null value). The guard works by
stripping comment and blank lines (`isBlankOrCommentOnly`), never by matching
library error text. Baseline before the bump: 33 fixtures + 2 seams = 35
passed. After the bump + guard: 1 seam diff, classified below; all 33
markdown fixtures byte-identical, `npm run lint` and `npm run build` green.

| Fixture | Diff | Classification | Evidence |
| --- | --- | --- | --- |
| `seams/frontmatter.txt` (invalid-yaml case only) | Error position moved: parse error string `(3:1)` → `(2:16)`, `validateYaml` reportedLine `2` → `1` | **Accepted change** | js-yaml 5 anchors the "unexpected end of the stream within a flow collection" error at the end-of-input position of the offending line (line 2, `tags: [unclosed`) instead of advancing to the following line. The mark still identifies the offending line for genuinely malformed YAML: spot-checked further malformed inputs (bad mapping entry, duplicated mapping key) all report the line carrying the mistake. Every other seam line is unchanged: comment-only and blank-line-only still report `isValid=true` (via the guard, confirmed to flip to `false` without it), and all byte-for-byte verdicts match the old golden |

Pre-existing finding carried to issue #73: three byte-for-byte failures in
the frontmatter seam (implicit, empty-delimiters, blank-line-only
reconstructs) predate this bump — they are present in the js-yaml 4.1.1
golden and unchanged here. "Untouched frontmatter round-trips byte for
byte" is already false today for the implicit and empty frontmatter forms:
`reconstructContent` drops the blank line before an implicit separator and
drops empty delimiters entirely. Fixing `reconstructContent` is out of
scope for #69.

## Classification record: fuzzysort 3.1.0 → 4.0.2 (issue #70)

Recorded when fuzzysort moved to 4.0.2 (exact-pinned, same rationale as the
`@tiptap/*` family: this package governs the file-search golden). Two source
changes rode along in `src/webview/file-search-utils.ts`:

- **Threshold corrected from `-1000` to `0`.** fuzzysort 4 defines
  `threshold` as a minimum score on a 0..1 scale ("defaults to .5; 0 = any
  match", per the package's own `index.d.ts` and README), replacing the
  v1/v2-era scale where higher-is-better scores made negative thresholds
  meaningful and `-Infinity` the no-filter default. The old `-1000` has no
  defined meaning on the new scale; `0` is the documented value that admits
  every match, i.e. exactly today's behaviour with filtering off. The
  option now means what it says: measured on the seam fixture list, query
  `d` returns 5 results under the v4 default (`.5`) and 9 under `0`, so the
  knob demonstrably filters when not neutralised.
- **The manual diacritic-normalisation second pass is deleted.** fuzzysort
  4 automatically remaps common lookalike characters (the changelog line
  "Automatically remaps common lookalike characters", plus the new
  `fuzzysort.remap()` API), which is a superset of what the removed
  `normalizeText` + second `go()` pass did. One ranking path remains, so
  the class of results that used to be discovered only by the second pass
  and therefore rendered without match indices can no longer occur.

**Diacritic ordering: the premise in issues #64/#70 did not hold.** Both
issues state that today the accented filename ranks first and that
fuzzysort 4 will reverse this. The pre-upgrade golden (captured on
fuzzysort 3.1.0) already shows the opposite, and the post-bump run is
byte-identical:

| Measurement (query `café`, currentDocFolder=docs) | fuzzysort 3.1.0 (golden) | fuzzysort 4.0.2 (this bump) |
| --- | --- | --- |
| 1st result | `docs/cafe.md` nameIndexes=[0,1,2,3] pathIndexes=[5,6,7,8] | identical |
| 2nd result | `docs/café.md` nameIndexes=[0,1,2,3] pathIndexes=[5,6,7,8] | identical |
| Scores | (not recorded in golden) | tie at 0.9552 |

The unaccented file already ranked first before the bump, both majors
return match indices for both files, and v4 scores them equally. The
"accepted reversal" therefore never materialised on this fixture; nothing
was compensated and nothing needed to be. This finding carries forward to
the declined-upgrade record in issue #73.

**Breadth and proximity: unchanged where the seam measures them.** Empty
query: 12 of 12 files, indices null on all (no query, nothing to
highlight, expected). Query `ma` + currentDocFolder=docs: 2 of 12, both
with name and path indices. Query `readme` + currentDocFolder=tests:
`tests/README.md` above `README.md`; without the folder the order flips.
Ad-hoc probes beyond the seam's cases found breadth only growing, never
shrinking: `road map` and `MY PHOTO` (space vs hyphen) previously returned
nothing (the old normalisation pass only ran when the query carried
diacritics or hyphens itself, and the primary pass could not match a space
against a hyphen) and now match `plans/road-map.md` / `assets/my-photo.png`;
`cafe` now also returns `docs/café.md`, highlighted.

**Harness outcome: zero diffs, no golden re-captured.** 33 fixtures + 2
seams = 35 passed, 0 failed before and after; the file-search seam output
is byte-identical, so `harness/golden/seams/file-search.txt` still
represents the 3.1.0 baseline and also the 4.0.2 present. `npm run lint`
and `npm run build` green.

The threshold rationale now lives as a comment at the call site in
`src/webview/file-search-utils.ts`.

## Classification record: remaining in-range bumps (issue #71)

Recorded when the last six packages moved to the latest version within
their existing semver ranges (caret floors raised, lockfile pins the
resolution):

| Package | Before | After | Constraint honoured |
| --- | --- | --- | --- |
| `mermaid` | 11.12.2 | 11.17.2 | within `^11` |
| `@mermaid-js/layout-elk` | 0.2.1 | 0.2.3 | within `^0.2` |
| `prosemirror-search` | 1.1.0 | removed | dropped as a direct dependency by #72 (search now runs on `@tiptap/extension-find-and-replace` 3.30.1, added there) |
| `puppeteer-core` | 24.42.0 | 24.43.1 | **major 24 held**: 25.x requires Node ≥ 22.12, the declared VS Code floor `^1.85.0` runs an extension host on Node 18 |
| `@types/node` | 25.6.0 | 25.9.5 | **major 25 held** (26.x exists, out of range) |
| `@types/vscode` | 1.108.1 | 1.134.0 | within `^1.85` (type-level only; no code changes, so no API above the 1.85 floor is called) |

**Harness outcome: zero diffs, no golden re-captured.** 33 fixtures + 2
seams = 35 passed, 0 failed before and after the bump; `npm run lint` and
`npm run build` green. Mermaid markdown roundtrip (the synthetic mermaid
fixture) is byte-identical: the codeBlock passes through the Tiptap
markdown layer, which this bump does not touch. The typed API surface the
plugins use (`mermaid.initialize` / `mermaid.render` /
`mermaid.registerLayoutLoaders(elkLayouts)` from layout-elk 0.2.3) still
typechecks under the new declarations; actual SVG rendering needs a real
DOM and is deferred to the #73 manual checklist.

**Production bundle sizes** (minified, before → after):

| Bundle | Before | After | Delta |
| --- | --- | --- | --- |
| `out/extension.js` | 176,434 B | 176,434 B | 0 |
| `out/webview/main.js` | 5,023,289 B | 9,246,656 B | **+4,223,367 B (+84%)** |
| `out/markdown-ast.js` | 154,219 B | 154,219 B | 0 |
| `out/export-docx.js` | 464,029 B | 464,029 B | 0 |
| `out/export-pdf.js` | 2,583,511 B | 2,595,481 B | +11,970 B |

The webview growth is mermaid itself, not a bundling regression: the
package's unpacked dist grew from 66,174,471 B / 793 files (11.12.2) to
83,995,446 B / 1,183 files (11.17.2), adding new diagram types (verified
dist chunks: `treemap`, `radar`, `packet`, `vennDiagram`, plus new deps
`@upsetjs/venn.js`, `fastdom`, `es-toolkit` replacing `lodash-es`). The
plugin imports the full `mermaid` entry, so every registered diagram is
bundled. Slimming that (selective diagram registration) is future work,
not part of #71.

**Export verification (PDF/DOCX "output unchanged" boxes).** Method: the
real lazy bundles `out/export-docx.js` and `out/export-pdf.js` were run
under plain Node against a fixed sample document (headings, emphasis,
inline code, link, nested/task lists, blockquote, table, two fenced code
blocks; no images, no mermaid substitution), with a shimmed `vscode`
module providing the dialogs/progress/FS surface; same document and same
installed Chrome before and after the bump.

- **PDF**: zip-level byte comparison is impossible by construction
  (creation timestamps, object ids, font subset tags), so page count and
  the extracted text layer were compared with pypdf: 2 pages before and
  after, text layer identical on both pages (616 + 94 chars).
- **DOCX**: the extracted zip trees were compared part by part.
  16 of 18 parts byte-identical (styles, numbering, settings, fontTable,
  comments, footnotes, endnotes, `[Content_Types].xml`, …);
  `docProps/core.xml` excluded (carries creation/modification timestamps).
  `word/document.xml` and `word/_rels/document.xml.rels` differ **only**
  in the hyperlink relationship id the `docx` library randomizes per run
  (`rId5qcwfwzvd3jwejdbzl9y3` vs `rIdbdf4spt3ltqemh5085dzd`, same 12,617
  and 1,243 byte lengths). Control: two exports on the *same* post-bump
  tree differ from each other the same way; after normalizing that one
  id, before vs after is byte-identical. The DOCX dependency chain
  (`mdast2docx`, `@m2d/*`, `docx`, `image-size`) did not move in this
  bump; the diff is per-run nondeterminism, not a version effect.

**Deferred to the #73 manual checklist** (not verifiable here): mermaid
diagram rendering in the running extension, and the extension loading on
the VS Code version declared in `engines`.

## Follow-up to #71: mermaid lazy-loading + @types/vscode floor pin

Two coordinator-approved changes landed on top of #71 (one commit,
Refs #71).

**Mermaid is now a separate, on-demand artifact.** The webview bundle is
IIFE, so a dynamic `import()` cannot split a chunk (and an initial
mis-build without `bundle: true` on the new entry confirmed how silently
that fails: the "artifact" was 1,570 B of bare `require()` stubs). The
working design: `src/webview/mermaid-loader.ts` is its own esbuild entry
(IIFE, `out/webview/mermaid-loader.js`) that imports mermaid +
`@mermaid-js/layout-elk` eagerly and registers them on
`window.__tuiMermaidBundle`. `src/webview/mermaid-bridge.ts` (in
main.js) injects that file as a `<script nonce=…>` on first render. The
nonce and artifact URI come from a nonce-bearing inline bootstrap script
the provider emits before main.js (`window.__tuiMermaidBootstrap`);
browsers hide the nonce attribute from the DOM, so the page cannot
recover it otherwise. **The CSP is byte-for-byte unchanged** (still
`default-src 'none'; script-src 'nonce-…'; …`): a nonce-bearing script
element may load the artifact without any relaxation. Loading is
idempotent and race-safe: one in-flight promise shared by all callers,
one `<script>` element, one ELK registration, one `mermaid.initialize`;
failed loads clear the in-flight promise so the next render retries.
Theme changes before first load are a no-op (nothing rendered to
re-theme; first render initializes with the current body theme class).
During the first load the user sees the existing `Rendering…`
placeholder — the code block stays hidden in view mode, so there is no
flash of raw code.

| Bundle (production) | #71 (eager) | Follow-up (lazy) | Delta |
| --- | --- | --- | --- |
| `out/webview/main.js` | 9,246,656 B | **783,157 B** | **−8,463,499 B (−91.5%)** |
| `out/webview/mermaid-loader.js` (new) | — | 8,457,219 B | loaded only when a diagram renders |

`main.js` is now also 84% below the pre-sweep 5,023,289 B baseline;
documents without diagrams never fetch the 8.46 MB artifact at all.
Verified `cytoscape`/mermaid runtime symbols absent from main.js
(the only remaining "dagre" hit is the plugin's own fallback warning
string). jsdom smoke test of the real artifact: executes, registers
`__tuiMermaidBundle`, ELK registration OK, `initialize` OK;
`mermaid.render` rejects with `getBBox is not a function`, the known
jsdom no-layout limit. **Deferred to #73 manual checklist**: actual
diagram rendering, view/edit toggle, copy-as-PNG, lightbox, and CSP
enforcement of the nonce-bearing injection in the real webview.

**@types/vscode pinned back to the declared floor.** `~1.85.0`
(installed 1.85.0; #71 had raised it to ^1.134.0 while `engines.vscode`
stays `^1.85.0`, letting tsc bless APIs the minimum runtime lacks).
`npm run lint` is GREEN on the 1.85.0 type surface: no production code
calls an API newer than the floor, so no call sites to report.
`@types/node` stays at 25.9.5.

**Verification (after final edit):** `npm run lint` clean;
`npm run build` and `npm run build:dev` both complete; harness 33
fixtures + 2 seams = 35 passed / 0 failed (zero diffs, no golden
re-captured — the harness editor never loaded the mermaid preview
plugin, so the lazy-loading change is invisible to it by design).

## Classification record: frontmatter round-trip fixes (issue #74)

Recorded across the two #74 commits on `fix/harness-findings`. Root cause of
every diff: `parseContent()` did not carry enough information for
`reconstructContent()` to rebuild an untouched frontmatter block, so the
corpus seam was recording lossy output as the baseline. The fix adds
`rawBlock` (exact block bytes plus the original blank-line gap to the body)
to `ParseResult`; reconstruction replays it verbatim under a consistency
check that still rejects the block after a metadata-panel edit, and the
edited-frontmatter fallback keeps emitting the canonical `\n\n` template.
`harness/editor.ts` now passes `rawBlock` too, closing the mirror drift the
maintenance notes warn about.

| Fixture | Diff | Classification | Evidence |
| --- | --- | --- | --- |
| `synthetic/frontmatter-empty.md` | The `---` / `---` delimiter pair, previously dropped from the round-tripped output, is now preserved with its blank-line gap | **Intended fix** | Old golden started directly at `# Body under an empty frontmatter block` (the seam had already proven the delimiters were destroyed); new output is byte-identical to the fixture source |
| `synthetic/frontmatter-implicit.md` | The blank line between `created: 2024-01-15` and the `---` separator, previously collapsed by the template's `trim()`, is restored | **Intended fix** | Old golden shows `created:` flush against `---`; new output is byte-identical to the fixture source |
| `seams/frontmatter.txt` | Three previously-lossy cases flip to byte-for-byte (`implicit`, `empty-delimiters`, `blank-line-only`); five cases added (`trailing-space-delimiters`, `no-blank-line-after-fm`, `no-blank-line-after-empty-delims`, `two-blank-lines-after-fm` from the follow-up, all `yes`); parse/validate lines unchanged on every pre-existing case | **Intended fix** | The `parse:` and `validateYaml(...)` lines are byte-identical to the old golden, proving validity did not move; only the reconstruct verdicts and new cases changed |

## Classification record: Tiptap 3.30.1 → 3.35.2, js-yaml 5.4.3, image-size 2.1.0

Recorded when the eighteen directly-used `@tiptap/*` packages moved to 3.35.2
(still exact pins). The bump is a security sweep: it pulls `prosemirror-view`
1.44.2 (paste XSS, GHSA-c8x8-7fp4-3x9w) and clears GHSA-j95f-988m-3j2f and
GHSA-cp6q-959q-f8rh in `@tiptap/core`. In the same commit, `js-yaml` 5.3.0 →
5.4.3 (GHSA-r3ph-w7gj-g6xm), `image-size` `^2.0.2` → `~2.1.0` (2.2 needs Node 22),
and `dompurify` refreshed to 3.5.1 in the lockfile only. Baseline before:
46 fixtures + 21 seams = 67 passed, webview bundle 1,035,518 B. After: 6 diffs,
classified below; the bundle is 1,063,312 B of the 1,100,000 B budget.

| Fixture | Diff | Classification | Evidence |
| --- | --- | --- | --- |
| `synthetic/html-entities.md` | `&#169;` and `&#xa9;` are saved as `©`; named references (`&copy;`, `&nbsp;`) are unchanged, and the table column narrows to fit | **Accepted change** | Upstream `decodeHtmlEntities` now decodes numeric references on parse (`@tiptap/core/src/utilities/htmlEntities.ts`), so the editor shows `©` where it used to show the literal `&#169;`. Same meaning, fixed point from the first save, so Normalized per `CONTEXT.md`. Cost: `&#160;`, `&#8203;`, `&#9;` are saved as invisible characters. Decided by the owner, not re-encoded |
| `synthetic/nested-task-lists.md`, `synthetic/ordered-task-list.md`, `seams/list-keys.txt` | A list nested under `1. ` is indented 3 spaces, not 2 | **Intended fix** | CommonMark nests under `1. ` only from column 3; the old 2-space output was a sibling list to GitHub and only nested here because of `CustomOrderedList` (#109). Measured: stable on the second save with `listIndent` default, 4 and tab; the 4 and tab outputs are byte-identical to 3.30.1 |
| `synthetic/underline.md` | `++text++` is no longer parsed as underline, so it is kept verbatim instead of being rewritten to `<ins>text</ins>` | **Accepted change** | Upstream replaced the `++` tokenizer with a `<u>` one. `++` is neither CommonMark nor GFM (#106), so the file is now left as written; Ctrl/Cmd+U, `<u>` and `<ins>` still underline. Decided by the owner |
| `repo/CHANGELOG.md` | Two code spans that contain backticks (```` ``` ```` and `` `git log …` ``) are written back correctly | **Intended fix** | The 3.30.1 golden wrote a run of five backticks for the first and dropped the inner backticks of the second, which changed the rendered text; the new output reparses to the same code span text as the source |

Two new upstream escape rules sit outside `installMarkdownTextEscape`, and
both were measured against the 3.30.1 tree in a scratch worktree:

- A literal `!` directly before a link is written `\!`. On 3.30.1,
  `Wow\![l](u)` was saved as `Wow![l](u)`, which reopens as an image: an
  intended fix, kept upstream.
- A paragraph starting with 4 spaces is protected with `&#32;` only when its
  first content carries a mark. Plain text was not covered, on either
  version, and 3.35's numeric decoding made it worse: `&#32;   x` in a file,
  kept verbatim on 3.30.1, became an indented code block on the next open.
  Rule 5 of `installMarkdownTextEscape` covers plain text now;
  `synthetic/paragraph-leading-whitespace.md` is the new fixture and was
  confirmed red with the rule disabled.

`docs/upstream/tiptap-markdown-mark-around-atom.md` was re-measured on 3.35.2:
byte-identical to 3.30.1 for every case.

Floor check (Linux, `xvfb-run`): 71/73 on both `develop` and the bump. The
two reds are PDF export on both trees (no Chromium in that environment), not
this bump. The first run of the bump was 66/73: `prosemirror-view` 1.44 now
puts its `img.ProseMirror-separator` BEFORE an inline atom at the start of a
textblock, too, so the lightbox probe's `querySelector('img')` found the
zero-size separator. The bubble-menu-at-zoom and three scroll-end checks that
run after it were red in the same run and green once it was fixed; the
mechanism of that knock-on was not isolated. The same bare selector in the image
double-click handler (`image-edit-plugin.ts`) would have opened the rename on
the separator; both now skip `.ProseMirror-separator`.

## The non-markdown seams

Besides the markdown corpus, the same single command runs two pure,
no-DOM seams against their own goldens (`harness/golden/seams/`):

- **Frontmatter seam** (`frontmatter-seam.ts`) exercises
  `parseContent` / `reconstructContent` from
  `src/utils/frontmatter-parser.ts` and the webview's `validateYaml` from
  `src/webview/frontmatter.ts`, through their existing exported signatures.
  It records each supported frontmatter form (standard, implicit, empty
  delimiters, comment-only, blank-line-only, none, plus the
  block-to-body gap and delimiter whitespace variants), whether
  comment-only and blank-line-only blocks validate, the reported line of a
  YAML error, and whether untouched frontmatter reconstructs byte for
  byte. Every case in the current golden reconstructs byte for byte; if a
  future change breaks one, the reconstructed output is recorded next to
  the input so the diff shows exactly what changed.

- **File search seam** (`filesearch-seam.ts`) exercises `searchFiles` from
  `src/webview/file-search-utils.ts` with a fixed twelve-file fixture list.
  It records candidate breadth, proximity ordering with and without a
  `currentDocFolder`, and whether every result carries match indices.

  The **diacritic ordering block is a recorded measurement, not a pass/fail
  assertion**: it shows how a diacritic-bearing query ranks accented versus
  unaccented filenames today. The upcoming search library major is expected
  to change that ordering; the change was accepted in advance, and this
  measurement exists so the decision can be revisited against data rather
  than recollection.

- **Table column-width seam** (`table-colwidth-seam.ts`) feeds HTML tables
  into the same extension set and records the `colwidth` attribute of every
  cell from `editor.getJSON()`, plus the `<col>` tags the editor renders
  back. It covers both branches of the upstream `parseColwidth`:
  `<colgroup><col width="…">` (what a pasted HTML table carries — reading it
  is the fix that landed in the Tiptap 3.29 line) and `colwidth="…"` on the
  cell (what Tiptap emits after a column resize). This is the one issue #67
  acceptance box the markdown seam is structurally blind to: GFM has no
  width syntax, so the serialized string is identical whether the widths
  parsed or were dropped. The golden records that serialized string next to
  the attributes, so the blindness is visible rather than asserted.

- **Placeholder seam** (`placeholder-seam.ts`) types character by character
  into a 300-paragraph document and counts, with a MutationObserver, what
  the DOM does between keystrokes: writes inside the paragraph being typed
  into, writes anywhere else, and how often the `data-placeholder` /
  `is-empty` markers change. It exists because "the placeholder flickers on
  large documents" is a temporal behaviour that was previously deferred to a
  human — but its mechanism is countable: a flickering placeholder writes
  the DOM more often than its state changes, and a placeholder implementation
  that rebuilds decorations across the whole document rewrites paragraphs
  nobody touched. Today's numbers: zero writes outside the typed paragraph,
  and the markers change exactly once, when the empty paragraph stops being
  empty. Limit worth stating: this shows the DOM is not being rewritten, not
  that an eye sees no flash — a purely CSS or compositing flicker would not
  appear in these counts.

- **CRLF seam** (`crlf-seam.ts`) exercises `normalizeLineEndings` from
  `src/markdownEditorProvider.ts`: for a CRLF, LF and mixed-ending document it
  records the ending the function emits for each `vscode.EndOfLine` target and
  whether the content is otherwise byte-identical. This is host-side code, so
  the harness build stubs the `vscode` module (the `vscode-mock` esbuild plugin
  in `esbuild.harness.config.js`, which exposes only `EndOfLine` and a few empty
  shapes). The stub is what makes a pure host-side function seam-testable at
  all; anything needing real editor behaviour belongs in the floor check, not
  here.

All seam reports are plain deterministic text: whatever the current
dependency tree produces is what lands in the golden.

## Stated limitation: no layout, no coordinates, no measurement

The harness runs on Node with **jsdom** supplying the DOM. jsdom has no
layout engine: there is no box model, no fonts, no rendering. Anything that
depends on `getBoundingClientRect`, `posAtCoords`, scroll positions, CSS
computed layout, canvas, or actual painting is **invisible to this harness
and is not verified by it**. In particular, these areas require manual
verification in the running extension:

- image lightbox (zoom controls, positioning),
- table context menu (positioning at cursor),
- heading collapse toggles (positioned overlays),
- mermaid SVG preview rendering and its fullscreen viewer,
- search highlight scrolling and theme legibility.

The harness is adequate for schema and string logic, which is what the
markdown roundtrip seam exercises, and inadequate for anything positional.
The limit is stated here rather than papered over.

Two qualifications, both learned by trying:

- **"Temporal" is not the same as "invisible".** The placeholder seam counts
  DOM writes per keystroke and settles a rendering question without any
  layout engine. Before deferring a behaviour to a human, ask what it
  *writes*, and whether that is countable.
- **The list above is what jsdom cannot see, not what cannot be automated.**
  `npm run verify:vscode-floor` (see the next section) exercises several of
  these items in a real VS Code, including mermaid preview rendering.

### Reading a FAIL line

`FAIL  repo/CLAUDE.md (+1 -1 lines)` counts lines in the unified diff below it.
It used to count `newLines.length - oldLines.length` and its negation, which is
neither addition nor deletion: a one-line replacement printed `(+0 -0 lines)` on a
real failure, and a three-line addition printed `(+3 --3 lines)`. Both were misread
during the 2.17 wave, the first as "the golden did not really move".

## Running the extension on the VS Code floor

`npm run verify:vscode-floor` answers a question no amount of type checking
can: does the extension actually work on the oldest VS Code that
`engines.vscode` promises? A green lint against a pinned `@types/vscode`
only proves that no API above the floor is *referenced*.

What it does:

1. Downloads (and caches under `~/.cache/tui-markdown-vscode-floor/`) the
   exact version named by `engines.vscode`, or by `--version`.
2. Launches it as an Extension Development Host on a throwaway user-data
   dir, with `--extensionTestsPath` pointing at
   `harness/vscode-floor/extension-tests.ts` (compiled). Those checks run
   inside the extension host: the extension resolves and activates, both
   contributed commands register, `vscode.openWith` opens the sample in the
   custom editor, and the document stays unmodified while the editor is open.
3. Attaches to the same window over the DevTools protocol and inspects the
   live webview: the editor mounted, the document rendered (heading, bold,
   table rows, task items, code blocks, alert), the lazily injected mermaid
   artifact loaded and rendered with no stuck placeholder, toolbar and
   metadata panel present, and no CSP violation in the console.
4. Drives that webview and lets the extension host assert what the driving
   produced: a typed sentinel reaches the document, it does not bounce back as
   a second update, and a click on `#btn-source` opens the raw markdown in a
   text editor. This exists because `resolveCustomTextEditor` carries the whole
   per-document contract and the markdown roundtrip harness measures a string
   through an editor, not a provider through VS Code (#88).

   It drives the UI rather than posting host messages: `main.ts` calls
   `acquireVsCodeApi()` at module scope and does not publish the handle, and
   adding a hook to the shipped bundle to create one would be test scaffolding
   in production. Driving the UI also covers the webview side of each path.

   Steps 1 to 3 are read-only and two of their checks assert the document is
   NOT dirty; step 4 deliberately makes it dirty. The two processes therefore
   rendezvous on marker files in the per-run base — the host writes
   `phase-interact` after its read-only checks, the runner drives, the runner
   writes `phase-driven`, the host asserts — and step 4 sits between the probe
   loop and the exit race that SIGKILLs the host.

   Measured teeth for step 4: stubbing out `case "edit"` in the provider turns
   the typed-character check red, and stubbing out `case "viewSource"` turns
   the view-source check red. The no-bounce check is weaker and should be read as
   such: it is an invariant over four layered guards (`!pendingEdit` in
   `onDidChangeTextDocument`, `pendingEdit || isDisposed` in `updateWebview`,
   the `queueMicrotask` reset in `applyEdit`, and `lastSentState` in the
   webview), and removing any ONE of them does not turn it red.

5. Drives each 2.17 editing surface and reads back a fact about the result:
   the slash menu after typing `/`, find-and-replace replacing a word, the
   bubble menu over a selection, an image resized by its drag handle, the
   lightbox opening and closing on Escape, the copy-anchor button appearing on
   heading hover, and the reading time next to the word count. These exist
   because that release closed ten issues against fourteen hand-test criteria.
   Teeth were measured in two batches, exactly 3 and exactly 4 red against the
   corresponding code removed.

   Three of these probes reported working code as broken before they were
   right, and the corrections are worth more than the probes: an image NodeView
   writes `style.width`, not a `width` attribute; a hover overlay needs a
   `mousemove` whose coordinates fall inside the target's rect, not a
   `mouseover` on the element; and `defaultPrevented` on a `contextmenu` is not
   evidence, because the VS Code webview cancels that event itself. A scripted
   selection range does not reach ProseMirror either, so anything that reads
   the editor selection has to be driven through the editor.

   Two criteria are named rather than automated: Git Graph's diff view (#48: a different path in VS Code, and the
   extension is not in the floor workspace) and how the menus look.

6. Asserts that `workbench.editorAssociations` decides which editor opens
   `.md`, which is what #122 shipped a command for and what its unit tests
   could not show: they prove the command writes the right JSON, not that VS
   Code honours it. The sample is opened the ordinary way, with no viewType,
   under three states of the setting. Teeth: `contributes.customEditors` at
   `priority: "option"` turns it red on exactly the first state. This runs last
   because it changes workspace settings and reopens the document.

   Backticks are banned inside the `Runtime.evaluate` template literals in
   `run.mjs`; that has cost two syntax errors. Use string concatenation.

7. Opens the dedicated `vscode-floor/pdf-math.md` through the real custom editor.
   A workspace `markdown.math.macros` update, scoped to that document's URI, must
   turn an undefined macro into a rendered double-struck R in the live DOM without
   changing the document version, dirty flag, text or disk bytes. The toolbar then
   exports a real PDF: `inspect-pdf.py` reads its H1–H3 bookmark hierarchy (including
   sibling destinations), inline/block fraction and macro glyphs exactly once,
   and nonempty embedded KaTeX font programs. This checks CSS hiding the parallel
   MathML output as well as the fonts. Save-dialog UI is stubbed, not export or
   configuration messages. The original workspace macro setting is restored.

   Negative controls: removing `outline: true` fails the hierarchy assertion;
   disabling the webview config macro handler leaves the formula undefined and
   fails the live-update assertion. These are automated file/DOM checks, not
   visual inspection in a PDF viewer.

PDF readback requires **Python with `pypdf`** (verified with 6.21.1). Set
`PDF_TEST_PYTHON` to that interpreter; it defaults to `python3`. A missing reader
fails before VS Code launches, with an instruction to set `PDF_TEST_PYTHON`;
there is no silent skip. A current Chromium that supports PDF outlines is required
for the bookmark assertion (the product still gracefully degrades on older browsers).
On Linux, provide a display or use `xvfb-run`; point `PUPPETEER_EXECUTABLE_PATH` at
Chromium if auto-discovery cannot find it. For example:

```bash
PDF_TEST_PYTHON=/path/to/venv/bin/python \
PUPPETEER_EXECUTABLE_PATH=/path/to/chromium \
xvfb-run -a -s '-screen 0 1920x1080x24' npm run verify:vscode-floor
```

```bash
npm run verify:vscode-floor                  # the floor from engines.vscode
npm run verify:vscode-floor -- --version 1.95.0
npm run verify:vscode-floor -- --keep        # keep the temp dirs for inspection
```

Two runs may go at once. (Concurrent runs used to miss the lazy mermaid render inside the probe window. That was read as load and it was not: a covered window gets no animation frame, and the initial render was scheduled inside one. See #112.) Every directory a run writes hangs off its own
`fs.mkdtempSync` base, and every write into the shared 120 MB download cache
is staged under a pid-private name and renamed into place, so a half-written
`app/` never becomes visible. Before #110 all of it came off one fixed
`/tmp/tuimd-floor`, and the collision read as flakiness under machine load.
A passing run deletes its base; a failing one keeps it for inspection, and a
base left behind by a failed or interrupted run is reaped on the next run
once it is a day old.

The floor build is launched with the `ELECTRON_*` and `VSCODE_*` variables
stripped from its environment. Without that, running this command from inside
VS Code (its integrated terminal, or an extension host) hands the downloaded
build an inherited `ELECTRON_RUN_AS_NODE`, so it runs as plain Node, rejects
every flag with `bad option: --extensionDevelopmentPath=...` and exits without
a window; `VSCODE_IPC_HOOK` would instead forward the launch into the editor
that is already running. Either way the checks would describe the wrong
process, which is why `floor VS Code build launched` is reported first and
separately.

The cached build is checked before every run, because it is not read-only to
the rest of the machine. On macOS the floor build shares the bundle id
`com.microsoft.VSCode` with the user's own VS Code, and Squirrel's ShipIt log
shows two installs into the cached tree even with `--disable-updates` passed;
it read 1.138.0 where the floor is 1.85.0, and three runs passed on it.
`ensureVsCode` reads the version from the tree's `product.json` and unpacks
the archive again when it is not the floor, and the check
`vscode version is the floor` compares `vscode.version` inside the host with
`TUI_FLOOR_EXPECT_VERSION`. It used to record `true` whatever it read, which
is how those three runs passed.

It needs a display (VS Code opens a real window and closes it again) and
about 120 MB of download the first time per version, which is why it is a
separate command rather than part of `npm run roundtrip`. Run it when a
change can affect extension-host or webview runtime behaviour — dependency
bumps, the webview HTML, CSP, or anything lazily injected.

Where it has been run: **VS Code 1.85.0, darwin-arm64, 15/15 checks passing**,
repeatedly. It is deliberately **not** wired into `.github/workflows/ci.yml`:
on a Linux runner it would need `xvfb-run -a` plus the usual Electron
libraries, and that combination has not been verified from here, so putting
an unverified job in front of every pull request would trade one unknown for
a redder one. Wiring it up is a good follow-up for whoever can watch the
first CI run.

## Maintenance notes

- `harness/editor.ts` mirrors the markdown-relevant parts of
  `initEditor()` in `src/webview/main.ts`, including duplicated definitions
  of `EscapeToken`, `BlankLineHandler` and the `Blockquote` / `Document` /
  `Paragraph` extends (main.ts cannot be imported from Node: it calls
  `acquireVsCodeApi()` at module scope). If you edit those in main.ts, update
  the mirrors in the same change, or the harness stops representing the real
  editor.
- UI-only extensions (line highlight, heading collapse, code block
  toolbar, table context menu, search, file mention and wiki link
  autocomplete popups, mermaid preview) are deliberately not loaded into the
  markdown corpus run: they have no effect on markdown parsing or
  serialization. A seam that needs one loads it explicitly through
  `createHarnessEditor({ extraExtensions })` — the placeholder seam is the
  example — rather than widening the shared set.
- The webview's image path rewriting (`transformForDisplay` /
  `transformForSave`) is identity when the image map is empty, so the
  harness exercises markdown fidelity without the webview-URI layer.
- jsdom requires a recent Node (≥ 20 recommended). The harness is a
  development tool and is never shipped in the extension bundle.
