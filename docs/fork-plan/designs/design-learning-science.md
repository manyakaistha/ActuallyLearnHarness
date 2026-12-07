# Research Paper mode: design

Repo root: /Volumes/1700 APFS/PERSONAL_PROGRAMMING_PROJECTS/lh-personal (HEAD 60af69d4); paths below are relative to it. "(verify)" marks things not confirmed in code.

## 1. Pedagogy

A paper is understood when the learner can:
- (a) state the problem and why prior approaches fail;
- (b) regenerate the method from the problem;
- (c) say what each component is for and what breaks without it;
- (d) read each equation as a statement about mechanism;
- (e) map every claim to its evidence and say what the evidence does not show.

Expert readers do not read linearly (Keshav's three passes; abstract, figures, then method). They ask: what is the gap, what is the one new idea, which result would falsify it, is the baseline fair. The mode follows that order, not the paper's section order.

Learning-science levers, each tied to an agent behaviour:
- **Generation and pretesting** (Slamecka and Graf; Kornell; productive failure): the learner proposes a method before seeing it and predicts ablation outcomes before the table.
- **Retrieval practice** (Roediger and Karpicke): checks are free recall, not recognition. Later checks re-test earlier components, spaced and interleaved.
- **Self-explanation** (Chi): "why does this component exist" and "what happens if removed".
- **Worked examples with fading** (Sweller, Renkl): equations run first on a toy numeric instance, then the learner does the next.
- **Prerequisite gaps and expertise reversal** (Kalyuga): the prober measures the dossier's prerequisites. Teaching skips what is held and scaffolds what is not.

## 2. Structure decision

Chosen: a new native `ChatKind` `"paper"` (src/core/contracts/chat.ts:19). It is teaching-shaped (prober, then teacher) and reuses `plan_init`, node-tagged `quiz`/`explain`, `show_image` cards and the plan UI.

Rejected:
- **Plain teach plus a course segment.** No dossier gating, no paper tools, no paper completion. Teacher doctrine ("scope from your own knowledge", teacher/10-planning.md) also pulls against a fixed source.
- **Separate area.** Duplicates transcript, plan, graph and course machinery.
- **Plugin session kind.** Exists only on upstream/feature/session-kinds, not HEAD, and can only remove native tools.

Doctrine reconciliation. docs/teaching-methodology.md 7b says "coverage is not the goal". Here the goal is "the whole paper". So the tree is minimal against what the learner holds (held prerequisites pruned) but must span every paper-specific claim, component and headline experiment. Plan node ids reuse dossier item ids (`m2`, `c1`, `x3`; prefixed slugs for synthetic nodes), so tagged calls map to dossier items.

Quiz mechanics. `quizMechanics()` (src/agent/tools.ts ~:425) yields `quiz` (MCQ) or `explain` (free recall). Paper kind forces `explain`, because generation, teach-back and mechanism questions need free text. Discrete ablation predictions are posed as committed free text. (verify) the `explain` result carries the learner's text to the teacher.

Kind persistence. app/api/chats/route.ts:41 coerces unknown kinds to `undefined`, so a new kind silently becomes teach. The whitelist and `createChat` must change together. Prompt-token estimation is duplicated at chat-handler.ts:401 and :975 (agent branch :773), so factor one helper.

## 3. Data pipeline: the paper dossier

**Storage.** `<data>/papers/<paperId>/{paper.pdf, dossier.json, pages/pN.png, figures/<id>.png}`; `paperId` is the sha256 of the bytes. Import does not keep bytes, so the PDF is copied at paper-add time. The teacher reads it only through dedicated tools, since file tools are home-anchored and sensitive-path-guarded. Whether the app data dir is reachable is unverified; the design does not depend on it.

**Builder.** A server pipeline modelled on `createExtractionPipeline` (src/agent/subagents/extraction.ts:845), not a tool-dispatched job. It is a precondition of teaching and runs at paper-add time with progress events.
- **Stage A, deterministic.**
  - Reuse `convertPdf`/`documentToMarkdown` (pdf-ops.ts, pdf-markdown.ts). Add block-geometry exports; today only `documentToMarkdown` and `joinPages` are exported.
  - Output: sections by heading level, references cut, "Figure N"/"Table N" caption detection, and persisted page renders via `renderPdfPages` (headless.ts:562; `renderDir` is unused).
- **Stage B, model.** Per-section extractor agents submit via the existing submit-agent pattern. A vision pass over equation and figure pages yields LaTeX and figure descriptions.
- **Stage C, audit.**
  - Every claim, component and number carries a quote anchor, matched after normalising ligatures, hyphenation and column order.
  - Unanchored items are kept but flagged, never silently dropped.
  - Equations cannot be text-verified. Each stores page and `confidence`, and the teacher must show the page crop beside any equation it teaches.

**Schema.** `meta`; `sections[]`; `problem` (gap, prior approaches); `claims[]` (main or supporting, evidence ids); `components[]` (does, inputs, outputs, why needed, alternatives); `equations[]` (latex, page, symbols[{sym, meaning, shape}], role); `figures[]` (label, caption, page, kind, image path, crop page or region, how to read it); `experiments[]` (setup, baselines, metric, numbers, supported claims); `ablations[]` (removed, delta, mechanism claim); `limitations[]` (stated or inferred); `prerequisites[]` (concept, why, depth); `stageStatus`.

**Failure modes.**
- **Scanned PDF.** pdf-ops skips image-only pages and refuses all-image PDFs. v1 says so plainly (OCR is a non-goal).
- **Two-column.** `splitColumns` can misorder around full-width figures, tables and the abstract. Anchor normalisation tolerates it and unanchored items are flagged.
- **Math-heavy.** pdfjs text is garbled, so LaTeX comes from the vision pass with `confidence`. Low-confidence equations are taught only with the page on screen.
- **Figures.** Full-page render is the guaranteed baseline; region crops are best-effort.
- **Stage B fails.** The session runs degraded on text plus the existing `pdf` tool, with a visible banner.

**Readiness gate.** The opening message is stashed in sessionStorage and sent as turn 1. The turn endpoint returns 409 `paper-not-ready` (like upstream's `session-kind-unavailable`) while the build runs. The chat shows "Reading the paper (stage n/3)" and re-sends on a `paper-ready` event.

## 4. Lesson plan and teaching moves

New prompt dir `src/agent/prompts/paper/` (numbered fragments), composed after teacher fragments and before `shared/`. It needs a `PromptAgent` extension (src/core/prompt-segments.ts:23, src/agent/prompt-segments.ts) and a paper-prober fragment.

**Prober.** Goal via `ask_user_question` (understand, reproduce, critique?). Then free-recall probes for each dossier prerequisite, bracketing floor and ceiling. `probe_done` strands become pre-teach nodes.

**Plan shape** (generative order):
1. Problem and gap.
2. Core idea.
3. One node per method component, paired with its equation.
4. Objective or training.
5. One node per headline experiment.
6. Ablations.
7. Limits and transfer.
8. Teach-back.

Prerequisite strands precede the nodes needing them.

**Moves, as (tool, type, nodeId).** One question per turn: predict, then teach, then check.

| Move | Turn mechanics |
|---|---|
| Gap first | `explain` predict @problem: "given this task, what goes wrong with standard approach X?" Next turn resolves with the paper's failure evidence. |
| Predict the method | `explain` predict @idea: "sketch your fix." Reveal compares his sketch with the real design. |
| Worked example | Teach with a toy numeric instance of the equation, then `explain` check on the next instance (faded). |
| Equation walkthrough | `paper_figure` shows the equation page; one sentence per symbol. Check: "what happens to this term as X goes to 0?" |
| Figure reading | `paper_figure`; `explain` predict "what trend do you expect?" before interpretation; check: read a comparison off the figure. |
| Ablation prediction | `explain` predict @ablation: "rank these removals by drop, and why" before `paper_item` reveals the table. A miss is repaired at the mechanism, not the number. |
| Why would this work | `explain` check: "remove component M; which result drops and why?" Graded on mechanism. |
| Counterfactual | `explain` check @limits: "on what data would this fail?", then compare to stated limitations. |
| Interleaved retrieval | Every third check re-tests an earlier component, tagged to the node it tests (revisits make that node "current" again, per tests/session-progress.test.ts:12-18; pin it). |
| Prerequisite repair | A miss traced to a prerequisite triggers a `plan_init` rewrite inserting one node; repair before continuing. |
| Teach-back | Final `explain` check: "explain the paper to a colleague in five sentences, including one weakness." |

**Coverage and conclusion.** There is no per-node done ledger (owner ruling, contracts/plan.ts:36-40). Completion is one terminal call, `conclude_paper`, in `probe_done` style (src/agent/tools/probe.ts):
- It refuses while a question is unresolved or the session is already concluded.
- The server checks that each required dossier item (main claims, components, headline experiments, ablations, stated limitations) has at least one tagged call. This is a structural check only. Untouched items must be listed `skipped` with the learner's agreement.
- Input is `{summary, weakItems[], skipped[]}`. The understanding verdict is the teacher's, and `weakItems` feed the handout and flashcards.
- It is the same mechanism as the `conclude_lesson` fix in /tmp/lh-plan/session-coverage.md. Without it progress caps at (N-1)/N, because the last tagged node stays "current". Build it once.

## 5. UI

- **Entry.** The `components/new-session.tsx` mode select (~:414) gains "Paper", with a picker of paper sources (course, or upload through the existing import). Also `start-session.ts`, `app/chat/new/page.tsx` (`?mode=paper`), home and sidebar filters.
- **In session.** Reuse `plan-block`/`plan-window` and `ImageCard`. One new Paper popover modelled on `PlanWindow`: outline (section to page), figure gallery (click re-shows the card), glossary so far, and a viewer for persisted page PNGs. No PDF viewer in v1.
- **Progress.** A `sessionProgress` paper branch counts dossier items touched and concluded.

## 6. End-of-paper artifacts

At conclusion offer:
- a one-page handout (problem, idea, components with equations, results, "what you found hard" from `weakItems`);
- a glossary (dossier symbols plus concepts taught);
- a concept map (plan DAG plus dossier links as Mermaid).

The planned handouts feature generates these from transcript plus dossier. Until then a Quick Notes session seeded with the dossier is the stopgap. `weakItems` also seed the flashcards plugin. Paper sessions join `auto-extraction.ts` `eligible`.

## 7. Work units

1. **Dossier pipeline.** Files: src/core/contracts/paper.ts, src/store/papers.ts, src/server/paper-dossier.ts, src/agent/subagents/paper-extract.ts, pdf-markdown geometry, `app/api/papers/*`. Acceptance on fixtures:
   - the dossier validates;
   - every numeric claim is in the normalised text layer or flagged;
   - figure count equals caption count;
   - an image-only PDF refuses;
   - a Stage B failure yields degraded status.
2. **Paper tools.** src/agent/tools/paper.ts: `paper_outline`, `paper_item`, `paper_section`, `paper_figure` (reuses `saveImageSnapshot`/`ShowImageDetails`; shows the image to the model once), `paper_coverage`. Register in tools.ts and `CONVERSATION_TOOL_NAMES`. Acceptance: card renders, ids resolve, unknown ids error.
3. **Kind plumbing and prompts.** Files: chat contract, route whitelist plus `paperId`, `createChat`, token helper, agent branches, `PromptAgent`, `prompts/paper/*.md`, forced `explain`, extraction eligibility, readiness 409. Acceptance: POST then the chat JSON has `kind:"paper"`; prompt-composition test; a not-ready turn returns 409.
4. **Conclusion and progress.** `conclude_paper`, derive extension, `sessionProgress` branch. Acceptance: a conclude with an untouched claim is rejected; a valid one reaches 100%.
5. **UI.** Mode, picker, banner, Paper popover, page viewer. Acceptance: render tests plus the recipe.

Units 1 and 2 are independent; 3 needs only the schema; 4 and 5 follow.

**End-to-end recipe.**
1. Fetch version-pinned PDFs into a fresh directory: `arxiv.org/pdf/1706.03762v7` (happy path), `arxiv.org/pdf/1502.03167v3` (expected two-column with equations; confirm via `pdf_info`), and a rasterized copy (render pages to PNG, reassemble).
2. Derive expectations from each PDF's text layer (`pdftotext`): caption counts and headline result numbers.
3. Add each paper, build the dossier, and assert the unit 1 checks. The rasterized copy must refuse.
4. Run the real app, create a paper session, and drive it end to end. In the chat JSON observe:
   - `kind:"paper"`;
   - node ids matching dossier ids;
   - at least one `paper_figure` card;
   - a predict turn before the method reveal and before the ablation table;
   - one interleaved check and a teach-back;
   - a rejected premature `conclude_paper`, then an accepted one.
5. Open the page viewer and compare a persisted equation page with the source.

## 8. Non-goals for v1

OCR for scanned PDFs; an in-app PDF viewer or annotation; multi-paper reviews and citation graphs; reproducing code or experiments; surveys and books (refused above a page cap); the handouts feature itself; per-node mastery ledgers; plugin packaging.