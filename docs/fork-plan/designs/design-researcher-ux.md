# Research Paper Mode: Design

Paths are relative to `/Volumes/1700 APFS/PERSONAL_PROGRAMMING_PROJECTS/lh-personal` (HEAD 60af69d4, `fork/integration`). I read these myself: `chat-handler.ts` 755-830, `teacher-agent.ts` 395-431, `prompt-segments.ts`, `session-progress.ts` 50-90, `auto-extraction.ts` 18-22, `learner-image.ts`, `jobs.ts` contracts, `pdf-reader.ts` 85-200, `55-images.md` and `10-planning.md`. Everything else is marked "per survey".

## 1. Pedagogy

How experts read, and what each habit asks of the app:

- **Keshav's three passes.** Pass 1 is 5 to 10 minutes on title, abstract, headings, figures and conclusion, to answer "what is this, is it for me". Pass 2 follows the argument with figures and equations but skips proofs. Pass 3 mentally re-derives the paper to find its hidden assumptions.
- **Reproduce the key figure.** Experts ask what the experiment would have to show, and what each axis and baseline is.
- **Critique.** They ask what the ablation proves, what it doesn't, and what the failure cases are.

Learning-science grounding:

- **Pretesting and prediction** (Kornell, Richland): guessing before reveal improves retention even when the guess is wrong. The repo already runs a predict-then-check cycle (`teacher/28-predictions.md`).
- **Self-explanation** (Chi): "why does this term exist" beats re-reading.
- **Worked-example fading and retrieval practice.**
- **Expert blind spot.** Papers compress. They state results without the dead ends, so the teacher must rebuild the motivation the authors left out.

Four things the learner needs, in order:

1. The problem and the gap the paper fills.
2. The mechanism: how each component answers one failure of the naive approach.
3. The evidence: what each experiment rules out.
4. The limits.

The test of understanding is a teach-back: re-derive the method from the problem, and predict an ablation's outcome. This matches the repo's own terminal condition, that "the goal feels obviously true" (`docs/teaching-methodology.md` section 2).

**Scope tension.** The methodology says "minimal tree; coverage is not the goal". The user wants all the paper's concepts taught. Resolution: the dossier's claims and method components define the goal set. The probe prunes only prerequisites, never paper content.

## 2. Structure decision

**A native `ChatKind = "paper"` that reuses the teaching shape.** It runs the same prober, then `probe_done`, then teacher, `plan_init` and `quiz`/`explain` machinery. It is not a flag on `teach`, and not a separate area.

- **Why not plain `teach` with a course segment.**
  - `courseSegment` (`chat-handler.ts` 764) can inject text. But a paper needs dedicated tools (outline, section, figure), a different planning doctrine, a different opening, and a visible UI mode.
  - `eligible()` in `auto-extraction.ts` 21 admits only teach or absent kind. A new kind is therefore silently excluded from graph extraction, which is the decision I want (see non-goals).
- **Why not a practice-style registry.** Practice is a single agent with only problem and conclude (`createPracticeAgent`, `teacher-agent.ts` 414-421). Papers need plan, quiz and probe.
- **Why not a plugin kind.** The upstream `feature/session-kinds` branch is not merged into HEAD (per survey), and plugin kinds can only remove native tools. A native kind mirrors how `notes` landed (commit cc6da105, per survey).
- **Cost and risk.**
  - Kind checks are scattered across `chat-handler.ts` at 401, 428, 766-830 and 969-975 (per survey), so every touchpoint needs a `paper` branch.
  - This will conflict with the upstream session-kinds rewrite. Keep the diff small and funnel the branching through one helper, `isTeachingShaped(kind)`.
  - Progress needs no new code. `sessionProgress` has no `paper` branch, so it falls through to the plan-tree branch (checked), which is the behavior I want.
- **Multi-paper.** A Course is the reading list, and a paper session belongs to a course like any other. A "related work" session is a normal teach or paper session over several dossiers, exposed through the course segment and `paper_outline(paperId)`.

## 3. Data pipeline: the paper dossier

**Source of truth.** `PATHS.data` is defined in `config.ts` at the repo root (not `src/config.ts`). Import does not keep PDF bytes (per survey). Paper mode therefore copies the PDF to `<data>/papers/<paperId>/paper.pdf`, in the same style as `course-files/<courseId>/`. Without this the dossier cannot be rebuilt or re-cropped. `paperId` = `pap_` + the first 12 hex characters of the SHA-256 of the bytes.

**Layout.**

```
papers/<paperId>/
  dossier.json     # structured, schema-versioned
  figures/fig-3.png
  pages/p004.png   # fallback crops
  build.json       # status, per-stage notices
```

**Dossier fields:**

- `meta`: title, authors, venue, arXiv id, page count.
- `sections[]`: heading, page range, markdown. Deterministic, from `pdf-markdown.ts` heading levels and page markers.
- `figures[]`: id, caption, page, bbox, PNG path. Tables are included.
- `equations[]`: display equations with page and number. Symbols are defined by the nearest "where ..." prose. LaTeX is transcribed by a vision pass on the rendered crop.
- `claims[]`: each with a section anchor.
- `method[]`: components, each with the failure it answers.
- `experiments[]`: setup, baselines, metric, the claim each supports.
- `ablations[]`: variable removed, result, interpretation.
- `limitations[]`.
- `prereqs[]`: concepts the paper assumes without defining.
- `refs[]`: the 5 to 10 most load-bearing references.

**Builder.** This is not a job kind. `JobRecord` requires `chatId` and `toolCallId` and delivers a steer into a chat (`contracts/jobs.ts`), so an import-time build cannot use it. Model it on the source-scoped extraction scheduler (per survey: `auto-extraction.ts`, `extraction-scheduler.ts`), with three stages:

1. **Deterministic.** Reuse `convertPdf` and `documentToMarkdown` (`pdf-ops.ts` 244, `pdf-markdown.ts` 264). Add figure detection.
2. **Vision.** Render pages with `renderPdfPages` (`headless.ts` 562) and crop figures to PNG. A model pass then transcribes equation LaTeX and reads captions and tables. It runs under the pdf-reader's role and engine slot, with `pdf_render` in-loop.
3. **Synthesis.** A model pass fills claims, method, experiments, ablations and prereqs. It must cite a section id or page for every entry, and entries with no anchor are dropped.

**Failure modes.**

| Failure | Behavior |
|---|---|
| Scanned PDF (image-only pages, "OCR is not supported") | Refuse paper mode with the existing message, unless at least 60% of pages have text. Otherwise warn that figure/equation fidelity is lower. |
| Two-column layout | `splitColumns` exists. Verify on a real paper, and fall back to vision reading of the page when a section's text looks interleaved. |
| Vector figures | `image_count` and `drawsImage` (per survey) miss arXiv's vector plots. Crop from the caption position ("Figure N" or "Table N" text bbox, taking the whitespace-bounded region above or below it). Fall back to a full-page render, flagged `crop: "page"`. |
| Math garbled by pdfjs | The vision transcription is authoritative. Flag `equations[].confidence: "low"` and let the teacher say so. |
| Build partial | The dossier carries per-stage status. The session still starts, and the tools return "not available, use `pdf`". |

## 4. Lesson plan shape and teaching moves

**Phase 0, orientation (Keshav pass 1), before the probe.** The prober receives the dossier skeleton: title, abstract, headings, figure captions and conclusion. It asks the learner's goal ("use it", "reproduce it", "critique it"), then binary-searches the `prereqs[]`. The probe's strands are those prerequisites. `probe_done` still hands off as it does today.

**Plan (pass 2).** A prompt doctrine in `prompts/paper/10-paper-planning.md` fixes the skeleton, and `plan_init` is reused as is:

`problem-gap` → `prereq-*` (only those the probe found weak) → one `method-*` node per dossier component → `why-it-works` → `evidence-*` (one node per experiment cluster) → `ablation-*` → `limits-critique`

Nodes stay as coarse landmarks, as `10-planning.md` requires.

**Moves, by node type:**

- **Predict the method.** State the problem and the naive baseline, then ask the learner what they would try, before revealing the paper's approach. The result is resolved explicitly, as `28-predictions.md` already requires.
- **Equation walkthrough.** Show the equation (equation crop or `$$` from the dossier). Ask the learner to name each symbol's role, then ask what the loss does if a term is deleted, or what a limit case gives (for example, "what happens as the temperature goes to 0").
- **Figure reading.** Show the figure with `paper_figure`. Ask the learner to read the axes and predict the headline trend before the caption's claim is revealed. Reproduce-the-figure is offered through the existing `demo` job: "build a toy that produces this curve".
- **Mechanism ("why would this work").** One question per method component: "which failure of the naive approach does this term prevent". The wrong-answer-names-the-wrong-model rule from `30-question-principles` applies.
- **Ablation prediction.** Show the table with the numbers hidden and ask which row drops most. Then reveal and interpret.
- **Counterfactuals.** "If the authors had used X, what would break?"
- **Critique and teach-back (pass 3).** Ask for the paper's weakest assumption, then ask the learner to explain the paper to a colleague in 5 sentences (`explain`, free recall).
- **Claim ledger.** The teacher is told to say which dossier claims are covered, and to name any not yet touched.

**Conclusion.** Teach has no end state, and its progress tops out at (N-1)/N, because the last tagged node is always "current" (survey `session-coverage.md`: `derivePlanStatuses`, `session-progress.ts` 68-79). This blocks "how coverage is judged". The design therefore depends on a `conclude_session` tool, built as the survey proposes and modeled on `probe_done`. It refuses while a question is unresolved and takes `{summary, skippedNodeIds?}`. The paper prompt adds a closing rule: call it only after every dossier claim and method component has had a check, a teach-back has been attempted, and the learner agrees. If that tool ships separately (it is a prerequisite in its own right), paper mode uses it unchanged. If it doesn't, paper mode stays shippable. Without the tool, completion becomes the claim ledger in the final message plus the handout.

## 5. UI entry points and in-session affordances

- **Entry.**
  - `components/new-session.tsx`: a fourth mode, "Paper". It takes a PDF drop or an existing paper source, and opens as a draft.
  - The mode is also selectable from `home.tsx` and `app/chat/new/page.tsx` (`?mode=paper`). The sidebar kind filter and the kind whitelist in `app/api/chats/route.ts` also need updating (all per survey).
  - Add a "Study this paper" action on source rows that are PDFs.
  - An arXiv URL input is a stretch goal. The researcher already fetches arXiv PDFs (`web_fetch_pdf`, per survey), so v1 may just accept a local file.
- **In-session, reuse first.**
  - **Figure display.** `show_image` goes through `loadLearnerImage`, which calls `resolveSourcePath(rawPath, resolvePolicyForChat(chatId))`. So a PNG under `<data>/papers/` is readable only if the file-access policy allows it. That is unverified, and the safe route is a dedicated `paper_figure(id, caption?)` tool. It reads from the dossier, bypasses the learner file-access policy by construction, and reuses `saveImageSnapshot`/ImageCard. It cannot be asked to read arbitrary paths.
  - **Annotation.** `visual` with `image` set annotates a picture (`55-images.md`), but only for local image paths. Annotating a figure is therefore a stretch, not a v1 promise.
  - **Section navigation.** `session-progress.tsx` and `plan-block.tsx` already provide the plan sidebar and jump-to-message, so the plan map is the section navigator. Add a paper header chip linking to a "Paper" panel.
  - **Paper panel.** A new small read-only component listing the dossier outline, figure thumbnails (clicking sends "walk me through Figure 3" as a user message), the equations, and the claim ledger. It reuses the existing session overlay shell (`session-overlay.tsx`). No PDF viewer is added in v1 (none exists in `components/`, per survey).
  - **Stats and cost.** Dossier builds count as worker usage like extraction.

## 6. End-of-paper artifacts

All derive from the dossier plus the session transcript, with no new storage kind:

- **One-page paper handout.** Problem, key idea, method in 5 bullets, results, limits, "what I got wrong during the session". Produced by the planned handouts feature, which takes a session plus a template. Paper mode supplies a template whose sections are the dossier fields and the claim ledger. If handouts aren't ready, the fallback is a `kind: "notes"` session started with the dossier as its source, since notes already ground themselves in attached sources.
- **Glossary.** Taken from `equations[].symbols` and `prereqs[]`, restricted to what the session actually taught.
- **Concept map.** A mermaid diagram of method components and their motivating failures, from `method[]`. The existing mermaid renderer handles it.

## 7. Implementation breakdown

| # | Unit | Files | Acceptance test |
|---|---|---|---|
| 1 | Dossier builder | new `src/agent/subagents/paper-dossier.ts`, `src/store/papers.ts`, `src/core/contracts/papers.ts`, `src/server/paper-builder.ts`, route `app/api/papers/route.ts`; touches `pdf-ops.ts` and `headless.ts` (crop helper) | On a single-column and a two-column arXiv paper, `dossier.figures.length` equals the number of "Figure N" captions in the text. Each figure PNG is non-empty, and every claim has a section anchor that exists. A scanned PDF gives a refusal with the "OCR is not supported" text. A killed build resumes without a duplicate paperId. |
| 2 | Paper tools | new `src/agent/tools/paper.ts` (`paper_outline`, `paper_section`, `paper_figure`, `paper_equation`), `src/agent/tools.ts`, `teacher-agent.ts` | `paper_figure` returns a snapshot for a real figure, and an unknown id returns a clear error. The tool cannot read outside `papers/`. |
| 3 | Kind plumbing and prompts | `src/core/contracts/chat.ts:19`, `chat-handler.ts`, `app/api/chats/route.ts`, `src/server/chats.ts`, `src/agent/prompt-segments.ts`, `src/core/prompt-segments.ts`, new `src/agent/prompts/paper/{10-planning,20-teaching,30-closing}.md` | A paper chat gets prober, then `probe_done`, then teacher, and the system prompt includes the paper fragments. It is excluded from auto-extraction. Existing teach and notes tests pass unchanged. |
| 4 | UI | `components/new-session.tsx`, `home.tsx`, `sidebar.tsx`, `start-session.ts`, new `components/paper-panel.tsx`, `chat.tsx` | The new-session render test shows the Paper mode. The panel lists outline and figures from a fixture dossier, and clicking a figure inserts the walk-through message. |
| 5 | Closing and handout (optional) | `conclude_session` tool, handout template | Concluding is refused while a question is unresolved, and the claim ledger appears in the final message. |

Units 1 and 2 are independent of unit 3 and can be built in parallel. Unit 4 needs units 1 to 3.

**End-to-end recipe.**

1. Download one single-column and one two-column arXiv PDF into a new empty directory. "Attention Is All You Need" (1706.03762) is a good two-column case with equations and ablation tables.
2. Run the app, start a Paper session, and drop the file.
3. Confirm the build finishes, then count the figure PNGs against the captions in the PDF.
4. Confirm the probe asks about the prerequisites, and that the plan has a node per method component and per ablation.
5. In the session, check that the scaled dot-product equation shows up with the right symbols, that Figure 1 (the architecture) displays via `paper_figure`, and that a predict-the-ablation question uses the real table.
6. Finish, and check that the claim ledger and handout match the paper. Then open a scanned PDF and confirm it refuses with the expected message.

## 8. Non-goals for v1

- No in-app PDF viewer or highlight-on-click annotation.
- No OCR for scanned papers.
- No automatic graph extraction from paper sessions. A paper's claims are attributed and contestable, but graph nodes are meant to be one true proposition. Attribution-aware nodes are future work.
- No citation-graph crawling or automatic related-work sessions. Multi-paper work is manual, through a Course.
- No reproducing experiments or running code, other than the optional toy `demo`.
- No figure annotation through `visual`.
- No migration onto the upstream plugin session-kinds registry, though the isolated helper keeps that path open.

**Assumptions to confirm.** (1) The vision model can transcribe LaTeX reliably enough for the equation pass. (2) The file-access policy question for `show_image`, which `paper_figure` avoids. (3) That `conclude_session` is built, which the closing rule needs.