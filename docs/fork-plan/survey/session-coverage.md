# Session lifecycle, lesson plan and topic coverage (LearnHarness)

Repo: /Volumes/1700 APFS/PERSONAL_PROGRAMMING_PROJECTS/lh-personal (read only). Paths below are relative to it.

## TL;DR root cause

"14 / 15 topics covered · 93%" is `sessionProgress()` (src/core/session-progress.ts:68-79), rendered by components/session-progress.tsx (label + dropdown, "In progress" at :19), mounted at components/chat.tsx:1782.

Topic status is NOT stored and NOT settable. It is derived on every render from the transcript, using only `quiz`/`explain` tool calls that carry a `nodeId` (src/core/contracts/plan.ts:82-103 `derivePlanStatuses`; native twin :135-155 `derivePlanStatusesLh`):
- `current` = nodeId of the LAST tagged quiz/explain call
- `visited` = every earlier run, i.e. `runs.slice(0,-1)` (:101), consecutive duplicates collapsed
- Everything else is `upcoming`.

session-progress.ts:69-76 maps `current` to "current" ("In progress"), `visited` to "covered", the rest to "remaining". Covered is counted only from `visited` (:77); label at :78.

Consequences:
1. The node of the last tagged question is always "In progress" and can never be "covered". Once any tagged question exists, the maximum is (N-1)/N, so 15/15 / 100% is unreachable. 14/15 = 93% is exactly that ceiling. The row that stays In progress ("Chapter 1: learning-paradigm map") is simply the node the last quiz/explain was tagged with.
2. There is no tool, field or record that marks a node covered. The design deliberately removed it (contracts/plan.ts:36-40: "There is no done ledger of any kind"; prompts/teacher/10-planning.md: "A tag is a position, not a verdict — nodes are never marked finished"). The only teacher plan tool is `plan_init`, which rewrites structure only (src/agent/tools/plan.ts:62-109).
3. So the agent's reply "Chapter 1 topics marked as covered." can only have been prose (inferred, see Open questions): no tool exists that could have recorded it. The one write a teacher can do is a `plan_init` rewrite, which only changes structure. No prompt text tells the teacher how to answer "mark everything covered", and no prompt tells it how to finish a lesson.
4. The session never concludes because the teaching session has no end concept at all (see below). The teacher registry has no `conclude`/`end_session`. The `conclude` tool exists only for kind:"practice" (src/agent/tools/practice.ts:168-190, registry practiceTools :194) and means "conclude the active practice problem".

## Data storage / shapes

- One JSON file per session: `<LH_DATA_DIR>/chats/<id>.json` (docs/architecture.md:151; default data dir = repo `data/`). Shape `ChatRecord` (src/core/contracts/chat.ts:25-60): `id, title, createdAt, updatedAt, messages: LhMessage[]` (native pi messages), `kind?: "teach"|"practice"|"notes"` (absent = teach), `practiceTarget?`, `tree?: PlanTree`, `turns?`, `extractions?`, `settings?`, `sideChats?`, `version` (CURRENT_CHAT_VERSION = 2). There is NO status/ended/completed/archived field on a chat; chat.ts:319 notes busy flags are "not persisted status".
- `PlanTree` (src/core/contracts/plan.ts:13-34): `{ nodes: {id, title, summary?}[], edges: {from,to}[], version }`. Structure only. `saveTree()` (src/store/chats.ts:223) overwrites `record.tree` wholesale (no updatedAt bump). Tree validation (DAG, unique ids) in src/core/plan-tree.ts (`createTree`, `PlanTreeError`); its header comment still mentions setCurrent/markDone (stale; those ops are gone).
- The tree is a flat DAG; there are no parent/leaf or summary/root semantics in coverage. Every node counts equally in `total = tree.nodes.length`. "Chapter 1: ..." is just a node title the agent chose. Each node is checked independently by nodeId, so a parent-vs-leaf issue does not exist.
- Plan popup/UI reads the latest `plan_init` tool output `details.tree` from the transcript (`latestTree`, components/plan-block.tsx:715-728) plus derived statuses (plan-block.tsx:751-756, components/plan-window.tsx:40-52). Plan-block markers snapshot statuses at plan_init time (src/core/plan-blocks.ts). compaction.ts:371-385 `planTreeToText` renders `[current]/[visited]/[upcoming]` into the compaction summary.

## Phases (and what "end" would be)

src/core/phases.ts: `Phase3 = "probe" | "plan" | "teach"` derived from transcript: probe -> plan on a successful `probe_done`; plan -> teach on the first nodeId-tagged quiz/explain CALL. No fourth "done/concluded" phase exists. PhaseChip (components/chat.tsx:1777) only shows probe/plan/teach. grep for "session complete/ended/all topics" in components, src, app: no hits. The only "terminal condition" is prose doctrine (prompts/teacher/05-method.md:5, docs/teaching-methodology.md:16): "goal understanding feels obviously true" - no machine-readable signal.

Other "coverage" in the repo is unrelated: src/core/coverage.ts + CoverageRing = graph-extraction coverage (which teacher prose messages were fingerprinted for knowledge-graph extraction), not lesson topics.

Practice sessions DO have an end-ish concept: `sessionProgress` practice branch (session-progress.ts:48-62) counts `tool-conclude` results; `practiceTarget` fills "remaining" slots; reaches 100% when all problems concluded. Notes sessions: "Complete" when not busy. Only teach lacks any completion path.

## Sessions: lifecycle
1. kind:"teach" starts with the PROBER (createProberAgent; tools probe/recall, ask_user_question, read/ls/find/grep, research, pdf, probe_done, optional list_sessions/list_propositions).
2. `probe_done` (src/agent/tools/probe.ts) records the assessment and queues a handoff steer; from that result on every request builds the TEACHER (teacher-agent.ts:360 `createTeacherAgent`).
3. Teacher calls `plan_init` and presents the plan, ends turn, learner confirms, then quiz/explain calls tagged with nodeId drive position.
4. Nothing ever ends it; the learner just stops.

## Teaching-session agent tools (teacher; src/agent/tools.ts `createTeacherTools` :437-472, teacher-agent.ts)
- `quiz` (multiple choice, graded, requires `type` predict|check and `nodeId` validated against live tree; terminates the turn; client grades) - tools.ts:378 `teachQuizToolFor`. Replaced by:
- `explain` (free-recall variant, same nodeId) when settings `tools.explain === true` (`quizMechanics`, tools.ts:425). Exactly one of quiz/explain per session mechanic.
- `ask_user_question` (ungraded preference/fork question; no nodeId; does not move the map) - tools.ts:81.
- `plan_init` (mermaid graph TD -> PlanTree; rewrite; the ONLY plan tool; 5-15+ nodes) - tools/plan.ts.
- `read`, `ls`, `find`, `grep` (read-only learner file access) - tools/read.ts, ls.ts, find.ts, grep.ts.
- `show_image` (display a learner image) - tools/show-image.ts.
- `research` (web research sub-agent job), `demo` (interactive demo job), `visual` (image/visual job), `pdf` (read learner PDF job) - tools/jobs.ts:143-185; user-toggleable (`TOGGLEABLE_TOOLS` core/pending.ts:87).
- `send_to_user` (verbatim learner-facing prose channel; only added for Claude-family models, kind prober/teacher; tools/send-to-user.ts, teacher-agent.ts:236).
- Plugin contributions (additive, via pluginContributions; teacher-agent.ts:241): plugin question types (e.g. coding-questions, drawing-pad) that act as `teach`-variant questions and also tag nodeId (derivePlanStatuses handles `pluginQuestion` snapshots, plan.ts:88-92); plugin instructions appended to prompt. Plugins in repo: coding-questions, drawing-pad, flashcards, rich-code-blocks, ui-showcase.
- Prober-only: `probe`, `recall`, `probe_done`, `list_sessions`, `list_propositions`. Practice-only: `problem`, `conclude`. Notes agent: read/ls/find/grep/show_image/pdf only.
- Web tools (src/agent/tools/web.ts) are for the researcher sub-agent only, not the teacher.
- NOT present anywhere in teacher registry: mark_covered / mark_done / set_current / conclude / end_session / complete_session. Reserved name list CONVERSATION_TOOL_NAMES (teacher-agent.ts:61-64) confirms the set.

## Evidence it is "by design", and tests that pin the ceiling
- tests/session-progress.test.ts:12-18: calls a,a,b,a over tree {a,b} gives covered=1, section a "current", percent 50. A node revisited later becomes current again.
- tests/session-progress.test.ts:39-47: native a,b gives covered 1 of 2.
- No test asserts 100% for teach. (Practice test :31 asserts 100%.)

## Proposed fixes (pick per desired semantics)

Minimal / honest-label fix (low risk):
- In `sessionProgress` teach branch (session-progress.ts:68-79) the arithmetic should stay but UI/label should be truthful: stop calling the current node a failure state. Add a `concluded` signal (below) so that when the session is concluded, `current` counts as `covered` and percent = 100.

Recommended structural fix (two parts):
1. Add a real, server-side `conclude_session` (name e.g. `conclude_lesson`) tool to `createTeacherTools` (tools.ts:437), plus its name in CONVERSATION_TOOL_NAMES (teacher-agent.ts:61) and the 4-tool toggle list if needed. Model it on `probe_done` (tools/probe.ts): refuse while a question is unresolved (`hasUnresolvedQuestion`), refuse if already concluded, return slim ack with `details:{ok:true}`. Optional input `{summary, coveredNodeIds?: string[]}`. The call itself is the persisted marker (no new ChatRecord field needed - same pattern as probe_done / phases.ts).
2. Teach derivation: extend `derivePlanStatuses`/`derivePlanStatusesLh` (contracts/plan.ts:82,135) with `concluded: boolean` (any successful conclude_session result). When concluded: `current = null`, `visited = all runs incl. last` (or all nodes if the learner/agent asserts full coverage). Update `sessionProgress` (state "covered", label e.g. "15 / 15 topics covered · 100% · Session complete"), PlanPopup glow, compaction `planTreeToText`, and add phase "done" to phases.ts/PhaseChip if a visible end state is wanted. Mirror practice's treatment of `tool-conclude`.
3. Prompt: add to prompts/teacher (e.g. 10-planning.md or a new 60-closing.md) when and how to conclude (terminal condition: goal understanding verified, learner agrees, or learner asks to finish / mark all covered), and forbid claiming statuses were changed without a tool ("you cannot mark nodes; call conclude_session").
4. Optional: let `conclude_session` accept `skippedNodeIds` so "mark all as covered" request is honest (skipped vs covered) - mirrors practice's "skipped" state (ProgressSection.state already includes "skipped").

Alternative without a new tool: in derive*, treat the last tagged node as visited once the learner's answer to that quiz has a result (result-aware), contradicting the documented "calls only, results feed nothing" doctrine (contracts/plan.ts:47-60) - not recommended; it would still never reach 100% for nodes not tagged, and "make all covered" would still be unfulfillable.

Not recommended: a mark_covered tool per node (re-introduces the done ledger the owner removed, 2026-09-11 pivot, docs/archive/probe-teach-split.md).

## Open questions / assumptions
- The real session record was NOT found (grep of data/chats and Application Support for `learning-paradigm` returned nothing; no data/ dir in the checkout). The diagnosis is from code + the observed 14/15 symptom, not from the record. To confirm: in `chats/<id>.json` the last tagged quiz/explain `arguments.nodeId` should be the 'Chapter 1: learning-paradigm map' node, and no later successful tool call changes status.
- Progress bar tree source: chat.tsx:1307 `planTree = latestTree(messages)` (latest plan_init tool output in the transcript) - same source as the popup, NOT `record.tree` (record.tree is used server-side by nodeId validation, tools.ts:~361 `nodeIdProblem`).
- All `conclude` hits in components/session-core.ts, components/chat.tsx, app/api/chats/[id]/markdown/route.ts are practice-only comments about the practice `conclude` tool (verified).
- I did not have the user's actual chat JSON; the 14/15 + last-row-In-progress observation is fully explained by the derivation (last tagged node is always "current"). Verify with a real record: last tagged quiz/explain nodeId in `chats/<id>.json` should equal the In-progress node.
- Plugin teach-question snapshots also count as tagged calls; a plugin question tagged with the last node has the same effect.
