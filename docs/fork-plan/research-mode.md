# Research Paper mode: design (synthesis)

This design merges three independent drafts: learning-science, minimal-reuse and researcher-UX (`docs/fork-plan/designs/`).

**Goal (the user's words):** teach the person every concept in the paper, what was done, and why it would have worked.

## What "understood a paper" means

The learner can answer these without the text:

1. What problem was open, and why the obvious approaches failed (the gap).
2. The one-sentence insight.
3. What was built: each component, its inputs and outputs, and what it is for. The learner should be able to re-derive it.
4. **Why it should work**: the mechanism, not the result.
5. What evidence supports each claim, and what each experiment would have shown if the idea were wrong. This includes ablations, i.e. what breaks without each component.
6. Where it breaks: limitations, and assumptions the authors did not state.
7. The prerequisite concepts the paper takes for granted.

Expert readers do not read in section order. Keshav's three passes go problem → claim → evidence → method-as-needed → falsifiers. The repo's own doctrine ("how could I have discovered this?", predict → teach → check) is the same stance. Paper mode specialises it rather than replacing it.

Learning-science levers this design uses:

- Generation and prediction, before each reveal.
- Self-explanation, through "why does this component exist?"
- Free-recall retrieval and spaced re-checks of earlier components.
- Worked examples with fading, for equations.
- Contrasting cases, via ablations.
- Teach-back at the end.

## Structure decision: a teach session stamped with a paper (not a new ChatKind)

The record gets `ChatRecord.paper?: { id: string; title: string }`. `kind` stays teach.

Why a stamp:

- Kind checks are spread across many files: `chat-handler.ts` in four places, plus auto-extraction eligibility, `session-progress`, `phases`, the sidebar filter, new-session, home, and the `chats` route whitelist. A new kind would silently lose knowledge-graph extraction, the coverage ring and the plan UI, which are all keyed on teach. It would also collide with upstream's `feature/session-kinds` rewrite.
- With a stamp, every teach path keeps working, and the stamp switches on the paper-specific parts.
- The sidebar and home show a "Paper" badge when `record.paper` is set.

Why not a separate app area: the value of the app is the prober → plan → predict/check → graph loop. Paper mode needs that loop with paper grounding.

## Data pipeline: the paper dossier

Storage: `<data>/papers/<paperId>/`. `paperId` is the first 16 hex characters of sha256(bytes), so re-adding the same paper reuses it. The directory holds:

| File | Contents |
| --- | --- |
| `paper.pdf` | A copy of the bytes. Import does not keep the bytes today. |
| `paper.md` | Page-marked Markdown from the existing `convertPdf` / `documentToMarkdown`. Deterministic. |
| `pages/p-001.png` … | Every page rendered with the existing `renderPdfPages` (`renderDir` already exists and has no callers). Sized for `show_image` limits: ≤1600 px, <1 MiB. |
| `index.json` | Deterministic. Heading outline with pages, plus a regex index of `Figure/Fig./Table/Eq./Algorithm N` → page with caption text. |
| `dossier.json` | Built by the model. Ids are stable and every item cites a page. |

`dossier.json` fields:

- `meta`: title, authors, year, venue, arXiv id.
- `problem`: `{ gap, priorApproaches[], whyTheyFail }`.
- `insight`: one sentence.
- `claims[]`: ids `C1…`, `{ text, kind: main|supporting, evidence: [E…|A…], page, quote? }`.
- `components[]`: ids `M1…`, `{ name, does, inputs, outputs, whyNeeded, alternatives, equations: [Q…], page }`.
- `equations[]`: ids `Q1…`, `{ latex, page, role, symbols: [{ sym, meaning, shape? }], confidence }`.
- `figures[]`: ids `F1…` and tables `T1…`, `{ label, caption, page, image: "pages/p-005.png", showsWhat, howToRead }`.
- `experiments[]`: ids `E1…`, `{ setup, baselines, metric, headlineNumbers, supports: [C…], page }`.
- `ablations[]`: ids `A1…`, `{ removed, effect, mechanism, page }`.
- `limitations[]`: ids `L1…`, `{ text, stated: boolean, page? }`.
- `prerequisites[]`: ids `P1…`, `{ concept, whyNeeded, depth }`.
- `glossary[]`.
- `status`: `building | ready | partial | failed`.
- `notices[]`, `builtAt`.

The builder is `src/server/paper-dossier.ts`. It is triggered when a paper is added and reports progress through the activity/events bus.

1. **Deterministic stage, in process.** Copy the PDF, convert it, render the pages, and build the index.
2. **Model stage.** Three passes, run in parallel through the existing PDF reader agent (`runPdfReaderAgent`, which has `pdf_info`, `pdf_extract`, `pdf_render` and `pdf_search`). Each pass is given fixed structured questions and returns JSON:
   - Skeleton: problem, insight, claims, prerequisites, the figure list with `showsWhat`.
   - Method: components and equations. Symbol tables are written *after viewing rendered pages*, because pdfjs text mangles math.
   - Evidence: experiments, ablations, limitations.
3. **Lint (deterministic).**
   - Every `Figure/Table/Eq N` in `index.json` must appear in the dossier.
   - Every cited page must exist.
   - Every equation must have a symbol table.
   - Numbers in claims should appear in the text layer; flag any that don't.
   - Any miss is recorded in `notices` and marks the dossier `partial`.

Failure modes:

- An all-image (scanned) PDF gets `failed` with "OCR not supported (v1)". A mixed PDF continues as `partial`, using the page images.
- Two-column misordering is caught by the lint and by the vision passes.
- Over 1000 pages or 25 MiB is refused before any work starts.
- If the model stage fails, the dossier is `failed`/`partial` and the session still runs degraded on `paper.md` plus the `pdf` job, with a visible notice.
- While the dossier is still building, the session simply starts with the prober, which only needs prerequisites. It reads `dossier.json` status every turn.

## Agent side

**Prompt.** A segment called `paperSegment(paperId)`, appended through the existing per-chat `courseSegmentFor(chatId)` hook. That hook feeds both the prober and teacher prompts and the token estimate. The segment contains:

- Doctrine from `src/agent/prompts/paper/{10-probe,20-plan,30-moves,40-fidelity}.md`.
- A per-turn status line (dossier status, the id list, and the coverage report below).

**Tools.** Teach-only, and active only when `record.paper` is set:

- `paper_outline()`: the dossier summary, with ids and one line per item. The prompt also carries a compact version.
- `paper_item(id)`: the full item, with its quote and page.
- `paper_section(page|heading)`: text from `paper.md`.
- `paper_figure(id|page, caption?)`: shows the page image as an ImageCard, reusing `saveImageSnapshot` / ShowImageDetails. It reads only from the dossier dir, so the learner file-access policy is never loosened.

Coverage uses the plan node ids. The teacher prefixes plan node ids with the dossier id, e.g. `m2-attention-scores`. The pure function `paperCoverage(tree, messages, dossier)` lists which C, M, E, A and L ids had at least one tagged `quiz`/`explain` call.

**Prober.** Probes the dossier's prerequisites and the learner's goal: understand, reproduce, or critique. It does not probe the paper itself.

**Plan shape.** This is a DAG, not section order:

1. Missing prerequisites.
2. Problem and gap.
3. Insight.
4. One node per method component, paired with its equation.
5. Training or objective.
6. "Why it works" (mechanism).
7. One node per headline experiment, then ablations.
8. Limitations and counterfactuals.
9. The sink: teach-back.

**Teaching moves.** One question per turn, using the existing `quiz`/`explain` tools with `type` and `nodeId`:

- Gap first: "What goes wrong with approach X here?"
- Predict the method: "Given these constraints, sketch your fix." Then reveal the authors' design and compare it with the learner's sketch.
- Equation walkthrough: `paper_figure` of the equation's page, then one symbol per step. Then a toy numeric instance, a shape/units check and a limiting case. Fade: the learner does the next instance.
- Figure reading: show the figure, have the learner predict the trend or the axes' meaning, then reveal.
- Ablation prediction: "Rank these removals by how much they hurt, and why." Then the table. A miss is repaired at the mechanism, not at the number.
- Mechanism: "Remove component M. Which result drops, and why?"
- Counterfactual and falsifier: "What result would have falsified C1?" and "On what data would this fail?"
- Interleaved retrieval: every few checks, re-test an earlier component.
- Prerequisite repair: a miss that traces back to a prerequisite triggers a `plan_init` rewrite that inserts the missing node.
- Fidelity:
  - Cite pages.
  - Mark inferences the authors did not state.
  - Never invent numbers; use `paper_item`.
  - Use the `research` tool for outside facts and related work.
- Teach-back (sink): the learner explains the problem, insight, method, and why it worked in their own words. The teacher checks it against the C, M and E ids.

**Question mechanic.** Prefer `explain` (free recall) for mechanism, prediction and teach-back. MCQ `quiz` remains allowed for quick discriminations. The prompt asks for `explain` where generation matters, and the free-recall setting still applies.

**Conclusion.** Reuse U5's `conclude_session({ summary, skippedNodeIds?, weakItems? })`. For paper sessions the tool runs a structural check:

- Each main claim, component, headline experiment and stated limitation needs at least one tagged call, or must be listed in `skippedNodeIds` with the learner's agreement.
- If items are uncovered, the tool returns them, and the teacher must cover them or ask the learner. The learner can always end the session from the UI or with `/end`. That path skips the check and marks the remaining items skipped.

## UI

**Entry.**

- New-session gets a "Paper" mode with three inputs:
  - choose an existing PDF source, or drop or pick a PDF file;
  - an optional arXiv URL or id (fetched server-side, then the same pipeline);
  - an optional goal.
- `?mode=paper` works.
- PDF source rows get a "Study this paper" action.
- On submit, the app creates the paper entry (dossier build starts), then the chat with `paper` set, then sends the opening message.

**In session.**

- A "Paper" header chip opens a read-only panel in the existing overlay or popover shell. It has four tabs:
  - Outline: sections → page.
  - Figures: thumbnails. Clicking one sends "Walk me through Figure 3".
  - Equations: rendered LaTeX plus symbol table.
  - Claims: each claim → its evidence ids → coverage tick.
- The panel also shows a dossier-building progress line, and a page viewer for persisted page PNGs.
- There is no PDF viewer in v1.

**Progress.** For paper sessions, `sessionProgress` uses `paperCoverage`: items touched out of required items, plus the concluded state from U5.

## End-of-paper artifacts (with U1 handouts)

On conclusion the app offers:

- A paper handout: a handouts template whose sections come from the dossier plus the transcript. It covers problem, insight, method with its equations, why it works, results, limits, and "what I got wrong" from wrong or don't-know answers and `weakItems`.
- A glossary: symbols and concepts that were actually taught.
- A concept map: a Mermaid diagram of components → motivating failure → evidence.

## Work units (in build order)

- **R1: Dossier pipeline.** `src/core/contracts/paper.ts`, `src/store/papers.ts`, `src/server/paper-dossier.ts`, prompts for the three passes, `app/api/papers/*` (add from source, file, or arXiv; get; status), and events.
  - Acceptance on real arXiv PDFs:
    - 1706.03762v7 is ready.
    - A two-column, equation-heavy paper is ready or partial with notices.
    - A rasterized copy fails cleanly.
    - Figure count equals caption count.
    - Every cited page exists.
- **R2: Paper tools, prompt and conclusion check.** `src/agent/tools/paper.ts`, registration only when `record.paper` is set, `prompts/paper/*.md`, `paperSegment`, `paperCoverage`, and the structural check in `conclude_session`. The chat route accepts `paper`.
  - Acceptance:
    - A prompt-composition test.
    - Tool tests: ids resolve, unknown ids error, `paper_figure` renders an ImageCard.
    - Coverage tests.
    - A conclude rejection with uncovered items, then success.
- **R3: UI.** New-session Paper mode, the "Study this paper" action, the paper chip and panel, the page viewer, the progress branch, and the sidebar badge.
  - Acceptance: render tests.
- **R4: E2E.** Run the real app on an isolated data dir with a real model and drive a paper session. The chat JSON must show:
  - `paper` set;
  - node ids prefixed with dossier ids;
  - at least one `paper_figure` card;
  - a predict turn before the method reveal;
  - an ablation prediction;
  - a teach-back;
  - a rejected early conclude, then an accepted one;
  - progress at 100%.

## Non-goals for v1

- OCR for scanned PDFs.
- An in-app PDF viewer or annotations.
- Region-cropped figures (whole-page images only).
- Multi-paper literature reviews and citation graphs; a course of several papers works as separate sessions in one course.
- Reproducing code or experiments.
- Per-node mastery ledgers.
- Plugin packaging.
