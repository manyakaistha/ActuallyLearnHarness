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
