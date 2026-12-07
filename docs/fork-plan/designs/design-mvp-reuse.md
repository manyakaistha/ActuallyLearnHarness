# Research Paper mode — minimal-change design

Basis: I read `/tmp/lh-plan/sources.md` and `session-coverage.md`, then spot-checked `chat-handler.ts`, `teacher-agent.ts`, `prompts/README.md`, `show-image.ts`, `headless.ts`, `file-access.ts` and the teacher planning/prediction prompts in `lh-personal`.

## 0. Thesis

A paper session is an ordinary teach session. It has three extras:
1. A stamped `paper` field on the chat record.
2. A prepared paper dossier on disk.
3. A "paper doctrine" prompt segment.

There is no new `ChatKind`, no new panel, no new store and no new tool in v1. The teacher already has the loop this needs. The prober finds prerequisites. `plan_init` writes a DAG. `quiz`/`explain` run the predict then check cycle. `show_image` and the `pdf` job cover figures and math. The only real gaps are these four:
- Figures never reach the learner.
- The teacher plans before it has read the paper.
- Nothing says what "understood a paper" means.
- Nothing ends a session.

## 1. Pedagogy

Understanding a paper means answering these six questions without the text:
1. What problem was open, and why did the obvious approaches fail?
2. What is the one-sentence insight?
3. What exactly was built? You should be able to reconstruct it.
4. Why should it work? This is the mechanism, not the result.
5. What evidence supports it, and what would each experiment have looked like if the idea were wrong?
6. Where does it break, and what was assumed?

Evidence from learning science:
- **Generation and prediction effects.** Predicting before the reveal makes the reveal land. The repo's `28-predictions.md` already encodes this.
- **Self-explanation** (Chi). Explaining why each step follows beats re-reading.
- **Retrieval practice and teach-back.** Free recall (the `explain` mechanic) is the strongest consolidation move.
- **Worked examples with fading.** Do one equation with numbers, then have the learner do the next.
- **Contrasting cases.** Compare the method with its ablated variants.

How expert researchers read:
- Keshav's three passes: skim the structure, grasp the content, then re-derive.
- They read problem, claim and evidence before the method.
- They read the method only as far as the claim needs.
- They always ask what would falsify the claim.

The repo's own doctrine ("How could I have discovered this?", unconditional foundations first, "the click") is the same stance. The paper doctrine specialises it and does not replace it. The plan runs backwards from the claim: problem, then insight, then method components, then why it works, then evidence. It does not follow section order. The paper's section order is the author's rhetoric, not the learner's derivation.

## 2. Structure decision: stamp, not kind

**Chosen:** `ChatRecord.paper?: { dir: string; title: string }`, an optional additive field set at creation. `kind` stays absent or `"teach"`. This mirrors how `practiceTarget` rides along.

Why not a new `ChatKind "paper"`:
- Kind checks are duplicated. They appear at `chat-handler.ts:401`, `:428`, `:766-830` and `:969-975`, and in `auto-extraction.ts` `eligible` (`!kind || "teach"`), `session-progress.ts`, `phases.ts`, the sidebar filter, `new-session.tsx`, `home.tsx` and `chats/route.ts`.
- A new kind would silently lose knowledge-graph extraction, the CoverageRing and the plan UI. All of these are keyed on teach.
- The upstream `feature/session-kinds` branch rewrites those same files, so a native kind would add merge conflict.
- A stamp keeps every teach path unchanged. If session-kinds lands later, `paper` becomes a plugin kind and the migration is a field read.

Why not a separate area: the whole value is the prober, plan, predict/check and graph loop.

The single injection point is `courseSegmentFor(chatId)` (`chat-handler.ts:190`). It is appended last to the prober and teacher prompts (`teacher-agent.ts:90-98`). It also feeds the `systemPromptTokens` estimates at `:401` and `:975`, so token accounting stays correct. When `record.paper` is set, it appends `paperSegment(dir)`. That is:
- the doctrine text, loaded from new numbered files in `src/agent/prompts/paper/` (see section 4);
- a per-turn status line read from `<dir>/dossier.json`. The prompt is recomposed every turn, so "dossier: building / ready / partial" is always current.

Trade-off: these fragments are not user-overridable in Settings in v1. That matches `practiceTarget`.

## 3. Data pipeline: the paper dossier

**Location:** `<data>/papers/<sha256-12>/`, keyed by PDF hash. Re-opening a paper reuses it. Files only, with no JSONL or registry:
- `paper.pdf`: a copy of the bytes. Import does not store bytes today, so the copy is required.
- `paper.md`: the page-marked Markdown from the existing `convertPdf`/`documentToMarkdown`. It is deterministic and free.
- `pages/p-007.png`: every page rendered at about 130 dpi with the existing `renderPdfPages`, sized to fit the `show_image` caps (at most 1600 px, under 1 MiB).
- `index.md`: deterministic. It lists the heading outline with pages and a regex index of `Figure|Fig.|Table|Equation|Algorithm N` to page. Each caption gives the figure number, its page and the caption text.
- `dossier/*.md`: the model-built passes (below).
- `dossier.json`: `{sha256, status: building|ready|partial|failed, passes:{…}, builtAt, notices[]}`.

**Who builds it:** a new server module, `src/server/paper-dossier.ts`, called from the create route. The deterministic stage runs in-process. The model stage reuses `runPdfReaderAgent` (`pdf-reader.ts:168`) three times, with fixed structured questions, in parallel. It already has `pdf_info`, `pdf_extract`, `pdf_render` and `pdf_search`, and it already does image-in-the-loop for math. It writes into the existing job runner's concurrency gate and adds no new job kind. Each pass writes a Markdown file with ids and `(p. N)` citations:
- **Skeleton.** Problem and gap. Claims, as `C1..`. Contributions. Prerequisite concepts, as `P1..`. A figure and table list with what each is supposed to show.
- **Method.** Components, as `M1..`. Each has its purpose, inputs and outputs. Equations, as `Eq n`, each with a symbol table (symbol, meaning, shape) written after viewing the rendered page, because pdfjs text mangles math.
- **Evidence.** Experiments, as `E1..`, with setup, baselines and the claim each supports. Ablations, as `A1..`. Stated limitations, plus assumptions the authors did not state.

**Deterministic lint of the model output.** Every `Figure|Table|Eq N` in `index.md` must appear in some pass. Every cited page must exist. Any miss is recorded in `notices` and downgrades the status to `partial`. The teacher is told to fall back to the `pdf` job for anything missing.

**Failure modes:**
- *Scanned or image-only PDF.* `convertPdf` refuses an all-image file, so the dossier fails with "OCR not supported". A mix of text and image pages continues with notices. The page PNGs still exist, so the vision pass can read them. Mark `partial` and say so.
- *Two-column layout.* `splitColumns` exists. The vision pass and the lint catch gaps.
- *Math.* The text is garbled, so the Method pass must render math pages. The lint requires a symbol table for every equation id found.
- *Over 1000 pages or 25 MiB.* Refused up front.
- *Build still running.* The status line tells the teacher to keep probing, and the first lesson turn comes after a prober dialogue. That usually takes minutes, and the build takes one to three.

**File access (the one risky seam).** The `read`, `grep` and `show_image` tools obey `resolvePolicyForChat(chatId)`. The policy provider is already chat-scoped, so it should add `record.paper.dir` as an extra read root. Add a restricted-policy acceptance test. Do not add a `paper_*` tool unless this test shows the seam cannot work.

## 4. Lesson plan shape and teaching moves

The doctrine files in `src/agent/prompts/paper/` are `10-paper-probe.md`, `20-paper-plan.md` and `30-paper-moves.md`. The probe fragment goes to the prober. Both are appended through the same segment, with a short `## For the prober` / `## For the teacher` split.

**Prober.** Read `dossier/01-skeleton.md`. Probe the P-prerequisite strands and the goal. Do not probe the paper itself.

**Plan.** Use the existing `plan_init`. Node slugs are prefixed with dossier ids so coverage is checkable, for example `m2-attention-scores`. The shape is a DAG: the prerequisites the probe found missing, then problem and gap, then insight, then one node per method component, then mechanism ("why it works"), then one node per experiment and ablation, then limits and counterfactuals. The sink is a teach-back node.

**Moves** (all use existing `quiz`/`explain` with `type` and `nodeId`):
- *Predict the method.* Teach the problem and the gap. Then pose a `predict`: "design the fix given these constraints". Reveal the authors' design and compare.
- *Equation walkthrough.* One symbol-table step per turn. Do a shape and units check, then a limiting case. Offer a `demo` job when a quantity is dynamic.
- *Figure reading.* `show_image` of the page PNG with a caption such as "Figure 3, page 5". Ask the learner first what the axes and trend say (predict), then reveal. It is a whole page in v1, not a crop.
- *Ablation predictions.* "Which removed component hurts most, and by how much?" Then show the table.
- *Mechanism question.* "Why would removing X hurt?" The question must be answerable by reasoning, not recall.
- *Counterfactual.* "What result would have falsified the claim?" and "what if assumption Y fails?"
- *Teach-back.* The sink node. The learner explains in their own words the problem, insight, method and why it worked. The teacher checks it against C/M/E ids.
- *Fidelity checks.* Cite pages. Say plainly when the teacher is inferring something the authors did not state. Use `research` to verify outside facts.

**Coverage and conclusion.** The repo deliberately has no done-ledger, and a teach session can never reach 100% (the 14/15 ceiling in `session-coverage.md`). Do not change that in v1. Instead, add one pure function, `paperCoverage(tree, messages, dossierIds)`. It reuses `derivePlanStatuses` and reports which C, M, E and A ids had at least one tagged question. The doctrine says to close only after the teach-back node, and to tell the learner which ids were not covered. It is a report, not a mastery verdict. The proposed `conclude_session` tool is the right long-term "done" signal. It is separate work, and paper mode benefits from it without depending on it.

## 5. UI

Reuse only, with no new panel.
- **Entry 1.** `components/new-session.tsx` gets a "Paper" tab in the existing mode selector. It uses the existing file-chip picker, and `app/chat/new/page.tsx` accepts `?mode=paper&path=…`. The POST body is `{paper:{path}}` with no `kind`, so it creates a teach chat.
- **Entry 2.** A "Study as paper" action on a PDF source row in the Sources UI. It opens `/chat/new?mode=paper&source=…`.
- **In-session.** Figures arrive as `ImageCard`s through `show_image`. Navigation is the existing plan map and `session-progress`. A figure gallery, a paper panel and a section navigator are non-goals. If needed later, the dossier's `pages/` and `index.md` already support a read-only gallery.
- A sidebar badge, derived from `record.paper`, is optional polish.

## 6. End-of-paper artifacts

- **Handout and glossary.** On a request for notes or at the teach-back node, the teacher calls the planned handouts feature, passing the dossier ids, `index.md` and `paperCoverage`. Until that feature lands, the teacher writes the handout inline from the dossier. Handout template: one-sentence claim, problem and gap, method pipeline, equations with symbol tables, key figures as page references, evidence and what each result supports, limits, uncovered ids.
- **Concept map.** The `plan_init` DAG is already the concept map.
- **Knowledge graph.** Teach auto-extraction runs unchanged on the teacher's prose, so concepts enter the graph with no work.

## 7. Work units

Each unit is independently buildable and shippable, in this order.

**U1: stamp and doctrine (smallest, ships alone).** Value: a paper session that uses the existing `pdf` job.
- Files: `src/core/contracts/chat.ts` (`paper?` field), `src/store/chats.ts` (check that unknown optional fields round-trip), `app/api/chats/route.ts` (accept and validate `paper`), `src/server/chats.ts`, `src/server/chat-handler.ts` (`courseSegmentFor` + paper segment), new `src/agent/prompts/paper/*.md` and `src/agent/paper-segment.ts`. Also the `scripts/build-server.mjs` asset list.
- Acceptance tests:
  - Prompt composition for a stamped chat includes the doctrine for both the prober and the teacher.
  - A non-stamped chat's prompt is byte-identical to before.
  - The `systemPromptTokens` estimate includes the segment.
  - The existing chat-flow, prompt-overrides and extraction tests pass unchanged.

**U2: deterministic artifacts.** `src/server/paper-dossier.ts` (stage 1), `paper-dossier.test.ts`, and the policy-provider hook so the paper dir is a readable root.
- Output: `paper.md`, `pages/*.png`, `index.md` and `dossier.json`, built from a fixture PDF.
- Acceptance tests:
  - An index regex test over a fixture with known figures and tables.
  - A scanned-PDF fixture ends in a `failed` status with a notice.
  - The restricted-policy test: `read` and `show_image` of `pages/p-001.png` succeed for the stamped chat and fail for another chat.

**U3: model dossier passes.** Stage 2 of `paper-dossier.ts`: the three `runPdfReaderAgent` passes, the lint, the status transitions, and the status line in the segment. Rebuild when the sha256 changes.
- Acceptance tests:
  - A fake reader-agent seam returns Markdown with and without the required `Eq` ids.
  - The lint yields `ready` versus `partial`.
  - The status line changes between turns.
  - A build failure leaves the session usable with the `pdf` fallback.

**U4: entry UI.** `components/new-session.tsx`, `app/chat/new/page.tsx`, `components/start-session.ts`, the Sources row action, and the existing `render-new-session` test.
- Acceptance tests: the Paper tab renders, a PDF chip is required, and the POST body is correct (no `kind` field).

**U5: coverage report and handout hook.** `src/core/paper-coverage.ts` (a pure function with unit tests), a doctrine closing fragment, and a handout call once that feature exists.
- Acceptance test: a synthetic tree and transcript produce the expected covered and uncovered id lists.

## 7b. End-to-end verification recipe

1. Download "Attention Is All You Need" (arXiv 1706.03762) into an empty directory outside the repo. It is two-column, equation-heavy, has figures, and has an ablation table.
2. Run the app (Electron or `next dev`) with `LH_DATA_DIR` set to a fresh directory. Start a paper session from that PDF.
3. Check `<data>/papers/<hash>/`:
   - `pages/` has 15 PNGs.
   - `index.md` lists Figures 1–5 and Tables 1–4.
   - `dossier/` contains Eq ids for scaled dot-product attention.
   - `dossier.json` says `ready`.
4. Answer the prober. Confirm the plan map has slugs prefixed `m*`, `e*` and `a*`.
5. In the lesson, confirm each of these:
   - a predict-the-method question appears before the Transformer is revealed;
   - Figure 1 shows as a page `ImageCard`;
   - the scaled-dot-product walkthrough has a symbol table and a shape check;
   - Table 3 (ablations) is asked as a prediction first.
6. Finish with a teach-back. Run `paperCoverage` and confirm it lists the uncovered ids.
7. Regression: open an ordinary teach chat and diff its composed prompt against `main`.
8. Negative: repeat with a scanned PDF and with a restricted file-access policy.

## 8. Non-goals for v1

- No new `ChatKind` or plugin kind.
- No in-app PDF viewer, figure cropping, gallery or paper panel.
- No OCR.
- No arXiv or DOI URL import. The user supplies a PDF.
- No multi-paper comparison or citation-graph tracing.
- No per-node mastery ledger and no changes to `session-progress`.
- No `paper_*` tools, unless the file-access test shows the readable-root hook cannot work.
- No settings-editable paper prompts.
- No formula typesetting or LaTeX reconstruction.
- No rebuild UI.