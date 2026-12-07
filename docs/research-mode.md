# Research papers: dossier pipeline

Adding a PDF creates a durable, page-grounded dossier for paper teaching. Paper mode remains a teaching session; this pipeline prepares the source material independently of a chat.

`POST /api/papers` accepts one of:

- JSON `{ "sourceId": "src_…", "courseId"?: "crs_…", "chatId"?: "…" }`, or an existing imported source's `path`. Source reads apply the current learner file-access policy and the supplied course/chat scope. Arbitrary server paths are not imported through this endpoint.
- Multipart form data with a PDF in `file` (also accepts `files`).
- JSON `{ "arxivId": "1706.03762v7" }`. The value may also be an `https://arxiv.org/abs/…` or `/pdf/…` URL; `arxiv` is an alias. Fetching happens server-side with redirects, a timeout and streamed size enforcement.

The response is `{ id, paper, status, reused }`: a new build returns 202 immediately; reused bytes return 200. Poll `GET /api/papers/:id` for `{ paper, dossier, status, index }`. `GET /api/papers` returns `{ papers }`. `GET /api/papers/:id/pages/:n` serves a persisted PNG by physical PDF page number. IDs are exactly 16 lowercase hexadecimal characters; page numbers are 1–1000. Responses use `Cache-Control: no-store` because rebuilds can replace the artifacts.

The ID is the first 16 hexadecimal characters of SHA-256 over the original bytes. Re-adding the bytes reuses a settled dossier, including a failed dossier. `POST /api/papers?rebuild=1` rebuilds it; concurrent additions share one build. An interrupted `building` record is rebuilt on re-add.

Each `<data>/papers/<id>/` contains `paper.pdf`, page-marked `paper.md`, `index.json`, `dossier.json`, and `pages/p-001.png` onwards. The store resolves the active data directory lazily. Paper builds hold the existing data-activity lock, preventing a directory switch during a build. Directory copying and validation include the complete papers tree. Page PNGs remain included in GitHub data sync because teaching needs them; their disk and repository size can be substantial.

The deterministic stage rejects files above 25 MiB and documents above 1000 pages. It uses the existing pdfjs Markdown converter and native renderer, including the merged wasm image decoders. Every persisted PNG has a longest edge at most 1600 pixels and is smaller than 1 MiB. The index contains heading/page pairs and deduplicated figure, table, equation and algorithm references, preferring caption paragraphs over prose mentions. Display equation numbers are indexed where text extraction preserves them.

Three concurrent PDF-reader passes build the skeleton, method, and evidence. Each uses the configured `pdfReader` role (the vision model slot, respecting role overrides), the existing worker request admission gate, and a `submit_dossier` tool with a runtime-validated JSON schema. The method pass cannot submit an equation until the reader has actually received an image of its cited page. Failed passes preserve successful results and produce visible notices. Pass prompts live in `src/agent/prompts/paper-dossier/`.

The dossier includes metadata, problem, insight, claims (`C*`), components (`M*`), equations (`Q*`, with symbol tables), figures and tables (`F*`/`T*`), experiments (`E*`), ablations (`A*`), limitations (`L*`), prerequisites (`P*`), and a glossary. Item IDs follow printed numbering or paper order; each item includes a physical page citation. Equation confidence is `high`, `medium`, or `low`. `label` preserves a printed equation number independently of its internal ID.

Deterministic lint checks indexed figure/table/equation coverage, citation page bounds, page-image identity, symbol tables, cross-item references, and numeric text-layer support in claims and experiment headline numbers. A miss gives status `partial` with notices. An entirely image-only PDF gives `failed` with exactly `OCR not supported (v1)`; mixed image/text papers continue with a notice and `partial` status. Parsing failures and unavailable models fail cleanly; successful passes remain usable when another pass fails. `ready` means structural and text checks passed, not that model interpretation has been independently proven correct.

Progress is available in `GET /api/activity` under `papers` (`paperId`, `phase`, `startedAt`). The existing event bus emits `papers-changed` with `paperId`/`phase` and `activity-changed`; clients should refetch authoritative records after events and on reconnect. No source access policy is widened to let the PDF reader read the stored copy: it receives a narrow single-file grant for that app-owned PDF.

OCR, figure-region crops and an embedded PDF viewer are outside v1. When extraction or model reading is incomplete, the copied PDF, Markdown and page images remain available for a degraded teaching path.

## Teaching a paper

`POST /api/chats` accepts `{ "paper": { "id": "<16 hex characters>" } }` for a teaching session. The route validates the id and stored dossier. It stamps `ChatRecord.paper` with the canonical title. Practice and notes sessions reject this field. Existing teaching chats remain compatible.

Each prober and teacher turn receives the paper doctrine, current dossier status, a bounded item outline, and coverage counts. Token estimates include the same segment. The prober assesses P* prerequisites and asks whether the learner wants to understand, reproduce, or critique the paper. It never probes knowledge of the paper itself. While the dossier builds, the prober stays with prerequisites.

The teacher plans a dependency DAG in generative order. Missing prerequisites precede the gap and insight. Each method component has a node paired with its equations. Objective, training, mechanism, experiments, ablations, limitations, and counterfactuals lead to a teach-back sink. Each dossier-backed node id starts with the item's lowercase id and a hyphen, such as `m2-attention-scores`.

Teaching asks for predictions before reveals. Equation walkthroughs cover symbols, a toy calculation, shape or units, and a limiting case. The learner then solves the next instance. Figure and ablation predictions, component-removal questions, falsifiers, and interleaved retrieval test the mechanism. Prerequisite gaps trigger a `plan_init` rewrite. Free recall is preferred when enabled. The learner's configured question mechanic remains in effect. Explanations cite physical pages, label inferences, retrieve paper numbers, and use `research` for outside facts.

Paper teachers have four additional tools:

- `paper_outline()` returns the dossier status, problem, insight, notices, and compact item outline.
- `paper_item({id})` returns a complete item with its page and quote when present. Unknown ids fail.
- `paper_section({page})` or `paper_section({heading})` returns bounded Markdown.
- `paper_figure({id})` or `paper_figure({page})` displays a persisted page through the existing image card and snapshot endpoint. An optional `caption` labels the card. The teacher receives a resized image of at most 180 KiB.

The page and section tools accept selectors rather than paths. Canonical containment rejects symlinks outside the dossier. The server supplies narrow paper operations to the agent tools. Learner file-access settings remain unchanged.

`paperCoverage(tree, messages, dossier)` counts tagged `quiz` and `explain` calls. Historical tags survive plan rewrites. Required items are main claims, components, experiments, and stated limitations. All dossier experiments count because the schema has one headline evidence list. Each tag must start with the item's lowercase id and a hyphen. Coverage measures contact rather than mastery. The paper progress ring shows touched items out of required items. A conclusion gives 100% and preserves skipped items.

The conclusion pre-check returns uncovered ids. Teacher `conclude_session` refuses until each item is touched or skipped with the learner's agreement. A skip can name an uncovered dossier id or its prefixed plan node. Learner `POST /api/chats/:id/conclude`, used by the UI and `/end`, bypasses coverage refusal. It records remaining dossier items and untouched plan nodes as skipped. Running turns and compaction still block the mutation. Incomplete dossiers retain their status instead of claiming missing material was verified.
