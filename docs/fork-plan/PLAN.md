# Personal-fork feature batch (2026-12)

This plan covers the personal fork only (`personal` = github.com/manyakaistha/ActuallyLearnHarness).
The base for all work is `personal/main` (60af69d4). The upstream 0.8.0 merge runs in parallel on `merge/upstream-0.8`.
Survey notes with file:line evidence are in `docs/fork-plan/survey/*.md`. Read the ones your unit names.

## Integration model

- Each unit has its own branch `fork/<unit>` cut from `personal/main` (or from `merge/upstream-0.8` once it lands, if stated).
  Each branch is pushed to `personal`.
- One serializer (the parent) merges `merge/upstream-0.8` and then every unit into `fork/integration`.
  It runs the full gate on the result (typecheck, lint, test, build, real-app smoke) and only then fast-forwards `personal/main`.
- Units must not edit this plan or any shared progress file. Report results in your final message.
- Keep diffs focused. Don't reformat unrelated code. Avoid editing the upstream-conflict hot spots
  (`components/sidebar.tsx`, `src/agent/subagents/extraction.ts`, `src/server/plugin-host.ts`, the model-catalog files) unless your unit needs them.
- Commit messages follow repo convention (`feat(scope): …`, `fix(scope): …`). No AI/Claude co-author trailers.

## Units

### U5: session conclusion (bug). Branch `fork/session-conclusion`

Root cause (see `survey/session-coverage.md`):
- Teach-plan status is derived, not stored. `derivePlanStatuses` (`src/core/contracts/plan.ts`) marks the node of the latest tagged quiz/explain as `current` ("In progress"). So a session can show at most N-1/N covered (14/15 = 93%).
- The teacher has no tool to conclude a session. When the agent said "Chapter 1 topics marked as covered" it was only prose.
- `ChatRecord` has no concluded state.

Fix:
1. Add `ChatRecord.conclusion?: { at: string; by: "teacher" | "learner"; summary?: string }`. It is optional and back-compatible.
2. Add a teacher tool `conclude_session({ summary, skippedNodeIds? })`, modelled on `probe_done`:
   - It refuses while a question is pending, and refuses a second call.
   - It persists `conclusion`.
   - Its prompt doc says to call it when the plan is done, or when the learner asks to stop or to mark everything covered.
3. Add an API route `POST /api/chats/:id/conclude` (learner-driven, no model turn) and a matching `DELETE` to reopen.
   Add an "End session" control in the plan popup and in the session-progress UI.
4. When a session is concluded, `derivePlanStatuses` / `derivePlanStatusesLh` / `sessionProgress` mark every non-skipped node `covered`.
   Progress shows 100% with a "Session complete" label. Skipped nodes show as skipped.
5. Prompt changes (`src/agent/prompts/teacher/*`):
   - When to conclude.
   - Never claim to have marked nodes covered without a tool call.
   - Honour a learner request to stop or wrap up by calling `conclude_session`.
6. After conclusion the chat shows a "Session complete" card with next actions. A "Make handout" hook is left for U1.
   The learner can still keep chatting: a new teaching turn after conclusion is allowed, but conclusion persists until reopened.

Tests:
- Unit tests for status derivation (concluded leads to 100%, skipped stays skipped).
- Tool refusal rules.
- Route.
- A render test for the progress label.

### U7: number keys for options. Branch `fork/option-number-keys`

In `components/question-dock.tsx`:
- Keys `1`..`9` toggle or select the option row with that 1-based visible index. That's radio for single-select and checkbox toggle for multi-select.
- The "I don't know" and "Other…" rows count as visible rows in on-screen order.
- Show a small key hint (`1`, `2`…) on each row.
- Ignore the keys when focus is in any text-entry element: the "YOUR THINKING" textarea, reading-thinking, the Other input, contentEditable, input, textarea or select. Also ignore them with modifier keys, and when the dock isn't the active layer (an open dialog or menu).
- Plugin question types that render their own options should be unaffected unless they opt in.
- Update `docs/keyboard.md` and the `src/core/keyboard.ts` registry if it lists dock keys.

Tests: render tests that a keypress selects the right row, does nothing while typing in the thinking field, and does nothing with modifiers.

### U2: MCP server for external agents. Branch `fork/mcp-server`

Expose the LearnHarness data dir to external agents (Claude Desktop/Code, Gemini CLI, ChatGPT, etc.) over MCP.

- New module `src/mcp/` with a stdio server built on `@modelcontextprotocol/sdk` (already a dependency). Add an optional Streamable-HTTP mode (`--http --port`) for clients like ChatGPT connectors. It binds to 127.0.0.1 by default and requires a bearer token.
- Entry: `scripts/lh-mcp.mjs`, plus an npm script `mcp`. It runs with `tsx` from the repo.
- It resolves the data dir exactly like the app: `config.ts` pointer `data-location.json`, then `LH_DATA_DIR`, then default. It also accepts `--data-dir`.
- It never reads `auth.json` or credentials.
- Tools (read-only by default):
  - `list_courses`
  - `get_course` (sources and sessions)
  - `list_sessions` (filter by course, kind, date, text)
  - `get_session` (Markdown transcript via `sessionMarkdown`, or a structured summary of questions/answers/correctness)
  - `get_session_results` (every graded question with correct, dontKnow and confidence, plus practice outcomes)
  - `search_sessions` (full-text)
  - `list_sources`
  - `read_source` (text with paging)
  - `graph_search` / `get_graph_node`
  - `list_notes` / `get_note` (notes-kind sessions and handouts once U1 lands)
- Resources: `learnharness://session/{id}`, `learnharness://course/{id}`.
- Optional write tool, behind a `--allow-write` flag and off by default: `add_note_to_course`, which creates a notes-kind chat. Skip it if it's risky.
- Add a Settings → Integrations section that shows copy-paste config snippets for Claude Desktop, Claude Code (`claude mcp add`), Gemini CLI and Codex, with the absolute paths filled in.
- Docs: `docs/mcp-server.md`.

Tests:
- Spawn the stdio server against a temp data dir with fixture chats and courses.
- Use the SDK client to list tools and call each read tool.
- Assert that secrets are never returned and that path traversal on `read_source` is rejected.

### U6: GitHub data sync. Branch `fork/data-sync`

Keep the data dir in a git repo synced to a private GitHub repo.

- Settings → Sync:
  - Remote URL.
  - Enable sync.
  - "Pull on startup" (default on).
  - "Push after changes" (debounced, e.g. 2 min idle, plus on quit).
  - "Sync now".
  - Status, last sync and last error.
- Server module `src/server/data-sync.ts`. It uses the `git` CLI and the user's existing credentials (gh/osxkeychain).
  - `init`: `git init`, write a `.gitignore` (`*.tmp-*`, `debug/`, `jobs/`, `graph/positions.json`, `plugins/*/dist`, `node_modules/`) and `.gitattributes` (`*.jsonl merge=union`).
  - Initial commit and set the remote.
  - `pull`: `git fetch` then `git merge`. Pull runs only while idle (reuse `assertNotBusy`-style checks), at startup before auto-extraction, and on "Sync now".
  - `push`: add, commit and push.
- Conflict handling:
  - JSONL files union-merge automatically.
  - For each remaining conflicted file, run a merge agent with the app's configured model (reuse the existing subagent/job infra). The agent receives base, ours and theirs and writes the merged file.
  - Validate the result: it must parse as JSON and satisfy the ChatRecord/CourseState shape.
  - If the agent fails or validation fails, fall back to keeping ours and saving theirs as `<name>.conflict-<timestamp>.json` next to it. Never leave conflict markers on disk.
  - Abort the merge cleanly on fatal errors.
- After a pull, emit the same refresh events as `broadcastDataDirSwitch` so open windows refetch.
- Startup hook: `instrumentation.ts` `register()` before auto-extraction. It is non-blocking with a timeout so the app always opens.
- Secrets (`auth.json`, credentials) live outside the data dir. Assert this and refuse to sync if any are found inside it.
- Docs: `docs/data-sync.md`.

Tests:
- Against two temp clones sharing a bare repo: pull, push, union-merge of JSONL, an agent-merge path with a stubbed agent, fallback when the agent output is invalid, and no conflict markers ever left.

### U1+U3: handouts and session notes. Branch `fork/handouts` (cut from `merge/upstream-0.8` when ready)

U1 (handouts) and U3 (session notes, mistakes, focus areas) are built as one feature.
- Scope: one session, a hand-picked set of sessions, or a whole course (subject).
- Pipeline:
  - A pure reducer `src/core/session-digest.ts` reads the chats and produces a compact digest. It covers:
    - plan nodes and coverage
    - every graded question: text, chosen and correct options, correct/wrong/don't-know, confidence, the teacher's explanation and the learner's thinking
    - practice outcomes and verdicts
    - prober misconceptions
    - side-chat questions
  - A model then writes the handout from the digest plus relevant source excerpts. The handout is a `notes`-kind chat with `notesSource: { kind: "sessions", chatIds, courseId? }`, so it renders, exports to Markdown and gets "Quiz me on this" for free.
- Handout templates (the user picks one):
  - Revision handout: key ideas, definitions, worked examples and a summary diagram.
  - Mistakes and focus areas: what I got wrong, why, the correct idea, and what to practise next.
  - Session notes: a chronological summary of what was covered.
  - Cheat sheet.
- UI:
  - A "Make handout" button on concluded sessions and in the session menu.
  - A "Notes and handouts" view per course, with multi-select over the course's sessions and "all sessions in subject". It lists existing handouts.
  - A sidebar entry.
- Confidence-weighted: wrong answers with high confidence are flagged as misconceptions.
- Tests: digest reducer on fixture chats, creation API, and a render test of the selection UI. E2E: generate a handout from a real session with a real model.

### U8: slash commands. Branch `fork/slash-commands` (after U5 and U1 land, or with stubs)

A `/` popup in the composer: type `/` at the start of an empty composer, then filter, arrow-select, and press Enter or Tab to run.
- The registry lives in `src/core/slash-commands.ts`, with name, aliases, description, availability predicate (session kind and state) and a run handler. The handlers are bound inside `Chat`.
- Commands:

  | Command | Action |
  | --- | --- |
  | `/plan` | Open the plan popup |
  | `/progress` | Open the progress popup |
  | `/next` | Next problem, next question, or "continue" |
  | `/skip [topic]` | Skip ahead |
  | `/hint` | Ask for a hint without revealing the answer |
  | `/explain [x]` | Explain differently |
  | `/example` | Ask for a worked example |
  | `/quiz [topic]` | Ask to be quizzed now |
  | `/recap` | Recap what we've covered |
  | `/end` | Conclude the session (U5) |
  | `/handout` | Make a handout (U1) |
  | `/notes` | Start a notes session |
  | `/export` | Export Markdown |
  | `/side [q]` | Open a side chat |
  | `/model` | Open the model picker |
  | `/think <level>` | Set the thinking level |
  | `/rename <title>` | Rename the session |
  | `/new` | New session |
  | `/stop` | Stop the current turn |
  | `/retry` | Retry the last turn |
  | `/find` | Find in the session |
  | `/course` | Course picker |
  | `/shortcuts` | Show the keyboard shortcuts |
  | `/help` | List the commands |

- Unknown `/foo` is sent as plain text. Typing `//` escapes to a literal `/`.
- The popup is keyboard-first and accessible, and is reused from the existing hand-rolled menu shell (no cmdk needed).
- Tests: registry filtering and availability, parse, a popup render test, and each handler wired to the right action (with a mocked send).

### U4+U9: research paper mode. Branch `fork/research-mode` (cut from `merge/upstream-0.8`)

The design is in `docs/fork-plan/research-mode.md`, written after a 3-lens design panel. Goal: teach every concept in a paper, what was done, and why it works.
