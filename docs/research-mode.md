# Research papers: dossier pipeline

Adding a PDF creates a durable, page-grounded dossier for paper teaching. Paper mode remains a teaching session; this pipeline prepares the source material independently of a chat.

`POST /api/papers` accepts one of:

- JSON `{ "sourceId": "src_…", "courseId"?: "crs_…", "chatId"?: "…" }`, or an existing imported source's `path`. Source reads apply the current learner file-access policy and the supplied course/chat scope. Arbitrary server paths are not imported through this endpoint.
- Multipart form data with a PDF in `file` (also accepts `files`).
- JSON `{ "arxivId": "1706.03762v7" }`. The value may also be an `https://arxiv.org/abs/…` or `/pdf/…` URL; `arxiv` is an alias. Fetching happens server-side with redirects, a timeout and streamed size enforcement.

The response is `{ id, paper, status, reused }`: a new build returns 202 immediately; reused bytes return 200. Poll `GET /api/papers/:id` for `{ paper, dossier, status, index }`. `GET /api/papers` returns `{ papers }`. `GET /api/papers/:id/pages/:n` serves a persisted PNG by physical PDF page number. IDs are exactly 16 lowercase hexadecimal characters; page numbers are 1–1000. A bad request or unavailable source is 400, a data-folder change in progress is 409. Responses use `Cache-Control: no-store` because rebuilds can replace the artifacts.

The ID is the first 16 hexadecimal characters of SHA-256 over the original bytes. Re-adding the same bytes reuses a `ready` or `partial` dossier; a `failed` one is built again. `POST /api/papers?rebuild=1` rebuilds regardless, and concurrent additions share one build. A `building` record that no running process owns (the app quit mid-build) reads as `failed` and is rebuilt on the next add.

Adding from a source needs the original PDF to still exist at its imported path, because import keeps no copy of the bytes. Upload the file otherwise.

## Storage

Each `<data>/papers/<id>/` contains `paper.pdf`, page-marked `paper.md`, `index.json`, `dossier.json`, and `pages/p-001.png` onwards. The store resolves the active data directory lazily. Paper builds hold the existing data-activity lock, preventing a directory switch during a build, and data-folder moves include the `papers` tree. PDFs and page PNGs make this the largest part of the data folder (about 9 MB for a 15-page paper); GitHub data sync, where present, commits it with everything else.

## Deterministic stage

Files above 25 MiB and documents above 1000 pages are refused. Conversion and rendering use the existing pdfjs Markdown converter and native renderer. Every persisted PNG has a longest edge at most 1600 pixels and is smaller than 1 MiB. The index holds the heading outline and every figure, table, equation and algorithm label. `captioned` is true when a caption line (or numbered display equation) was found and false when the label is only mentioned in running text; mentions of another paper's figures ("Figure 3 of [12]") are skipped. An entirely image-only PDF fails with `OCR not supported (v1)` before any page is rendered or any model is called.

## Model stage

Three PDF-reader passes build the dossier. The skeleton pass (problem, insight, claims, prerequisites, figures) runs first; the method and evidence passes then run in parallel. This differs from the design's "three in parallel": the evidence pass needs the claim ids, otherwise the links between claims and experiments are guesses. The skeleton is saved as soon as it lands, still marked `building`, so probing can start. Claim `evidence` and figure `image` paths are filled in by the builder.

Each pass uses the `pdfReader` role (the vision model slot, respecting role overrides), the existing request admission gate, and a `submit_dossier` tool with a validated schema. Pass prompts live in `src/agent/prompts/paper-dossier/`. A transiently failed model request is resent twice; quota and model refusals are not. A failed pass leaves the others usable and adds a notice.

Before accepting an answer the builder:

- requires the page of every submitted equation to have been viewed as an image, with a symbol table for each;
- requires any cited results-table page to have been viewed, then sends the first otherwise acceptable evidence answer back once to re-check each quoted row;
- returns the lint findings below to the model, at most twice. After that the answer is kept and the findings become notices.

## Lint and status

Lint checks: every indexed figure, table and numbered equation is present; no figure or table lacks a caption in the text; figure pages and caption openings match the paper; cited pages exist; quotes appear on their page; numbers in claims, experiment results and ablation effects appear in the text layer; results are cited to the page that holds them; powers of ten are not flattened (`·1019`); equations have symbol tables; cross-item ids resolve.

`ready` means no findings, `partial` means some notices (including image-only pages or a failed pass), `failed` means no pass produced anything.

**`ready` does not certify interpretation.** The text layer cannot show which column or row a table value belongs to, so a setting can be paired with the wrong result while every number checks out. Descriptions, mechanisms and symbol meanings are model readings. Teaching that quotes a table should show the page image beside it.

Items carry ids (`C*`, `M*`, `Q*`, `F*`/`T*`, `E*`, `A*`, `L*`, `P*`) and a physical page number; an inferred limitation may omit the page. Equation `label` preserves a printed equation number independently of its id.

## Progress

`GET /api/activity` lists builds under `papers` (`paperId`, `phase`, `startedAt`). The event bus emits `papers-changed` and `activity-changed`; clients should refetch records after events and on reconnect. The PDF reader gets a single-file grant for the app-owned copy; no learner source policy is widened.

OCR, figure-region crops and an embedded PDF viewer are outside v1. Table captions numbered with Roman numerals (`TABLE II`) are not indexed, so such tables produce a notice. When extraction or model reading is incomplete, the copied PDF, Markdown and page images remain available for a degraded teaching path.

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
